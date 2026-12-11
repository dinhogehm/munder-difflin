'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const loadTs = require('./load-ts.cjs');
const { totpCode, siteMismatch } = loadTs('src/main/vaultCodes.ts');
const { createVault } = loadTs('src/main/vault.ts');
const { vaultRoute } = loadTs('src/main/vaultFill.ts');
const { createAgentBrowsers, chromeBinary } = loadTs('src/main/agentBrowser.ts');

test('TOTP matches the RFC 6238 vectors', () => {
  // The RFC's SHA-1 key "12345678901234567890", in base32, 8 digits.
  const key = 'otpauth://totp/x?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&digits=8';
  assert.equal(totpCode(key, 59 * 1000), '94287082');
  assert.equal(totpCode(key, 1111111109 * 1000), '07081804');
  assert.equal(totpCode(key, 2000000000 * 1000), '69279037');
  assert.equal(totpCode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ', 59 * 1000), '287082');
});

test('a login fills only on its own site or a subdomain of it, over https', () => {
  assert.equal(siteMismatch('example.com', 'https://example.com'), null);
  assert.equal(siteMismatch('https://example.com/login', 'https://app.example.com'), null);
  assert.notEqual(siteMismatch('app.example.com', 'https://example.com'), null);
  assert.notEqual(siteMismatch('example.com', 'https://example.com.evil.net'), null);
  assert.notEqual(siteMismatch('example.com', 'https://notexample.com'), null);
  assert.notEqual(siteMismatch('example.com', 'http://example.com'), null);
  assert.equal(siteMismatch('http://intranet.local', 'http://intranet.local'), null);
  assert.equal(siteMismatch('http://localhost:5173', 'http://localhost:5173'), null);
  assert.notEqual(siteMismatch('http://localhost:5173', 'http://localhost:9999'), null);
});

function memStore() {
  const m = new Map();
  let n = 0;
  const key = (use) => JSON.stringify(use);
  return {
    listRefs: () => [...m.keys()],
    get: (ref, use) => (m.has(ref) && m.get(ref).use === key(use) ? m.get(ref).value : undefined),
    set: (ref, use, value) => { m.set(ref, { use: key(use), value }); return { ok: true }; },
    remove: (ref) => { m.delete(ref); },
    newId: () => `item-${String(++n).padStart(4, '0')}`
  };
}

test('an agent sees items given to it, never a secret', async () => {
  const v = createVault(memStore());
  v.save({ kind: 'login', site: 'example.com', username: 'ana', password: 'pw', agents: ['a1'] });
  v.save({ kind: 'card', label: 'Empresa', number: '4111111111111111', expMonth: '12', expYear: '29', cvc: '123' });
  const deps = { vault: v, browsers: { ensure: async () => ({ endpoint: 'http://127.0.0.1:1', up: false }) }, askCard: async () => 'deny', log: () => {} };
  const a1 = (await vaultRoute('a1', 'list', {}, deps)).body.items;
  const a2 = (await vaultRoute('a2', 'list', {}, deps)).body.items;
  assert.equal(a1.length, 2);
  assert.equal(a2.length, 1);
  const text = JSON.stringify(a1);
  for (const secret of ['"pw"', '4111111111111111', '"123"']) assert.equal(text.includes(secret), false, secret);
  const logins = (await vaultRoute('a1', 'logins', { url: 'https://evil.net' }, deps)).body.items;
  assert.deepEqual(logins, []);
});

// ─── End to end with a real browser ─────────────────────────────────────────
const LOGIN_PAGE = `<!doctype html><title>login</title>
<form method="post" action="/done"><input name="email" type="email" autocomplete="username">
<input name="pass" type="password" autocomplete="current-password"><button>Entrar</button></form>`;
const OTP_PAGE = `<!doctype html><form method="post" action="/otp-done"><input name="code" autocomplete="one-time-code"></form>`;
const CARD_PAGE = `<!doctype html><form><input id="n" autocomplete="cc-number"><input id="h" autocomplete="cc-name">
<input id="e" autocomplete="cc-exp"><input id="c" autocomplete="cc-csc"></form>`;

test('end to end: sign-in, two-step code and card fill a real page', { skip: !chromeBinary() && 'no Chrome here', timeout: 90_000 }, async () => {
  const got = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.method === 'POST') got.push({ path: req.url, body: Object.fromEntries(new URLSearchParams(body)) });
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(req.url === '/otp' ? OTP_PAGE : req.url === '/card' ? CARD_PAGE : req.method === 'POST' ? '<p>ok</p>' : LOGIN_PAGE);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = `http://localhost:${port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuria-browser-'));
  const browsers = createAgentBrowsers({ dir, extraArgs: ['--headless=new'] });
  try {
    const v = createVault(memStore());
    const login = v.save({ kind: 'login', site: base, username: 'ana@example.com', password: 's3cr3t!', totpKey: 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ' }).value;
    const card = v.save({ kind: 'card', label: 'Empresa', holder: 'Ana Lima', number: '4111111111111111', expMonth: '07', expYear: '2031', cvc: '321' }).value;
    const asked = [];
    const deps = { vault: v, browsers, log: () => {}, clearAfterMs: 50, now: () => 59 * 1000, askCard: async (q) => { asked.push(q); return 'once'; } };
    const { endpoint } = await browsers.ensure('agent-1', true);

    const open = async (url) => {
      const r = await fetch(`${endpoint}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' });
      const t = await r.json();
      await new Promise((r2) => setTimeout(r2, 700));
      return t;
    };

    await open(`${base}/login`);
    const r1 = await vaultRoute('agent-1', 'sign-in', { loginId: login, pageUrl: `${base}/login` }, deps);
    assert.equal(r1.status, 200, JSON.stringify(r1.body));
    assert.deepEqual(r1.body.filled, ['username', 'password']);
    assert.equal(JSON.stringify(r1.body).includes('s3cr3t'), false);
    for (let i = 0; i < 30 && !got.some((g) => g.path === '/done'); i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(got.find((g) => g.path === '/done').body, { email: 'ana@example.com', pass: 's3cr3t!' });

    // The wrong site is refused before anything is typed.
    const other = v.save({ kind: 'login', site: 'https://example.com', username: 'x', password: 'y' }).value;
    await open(`${base}/login?again`);
    const r2 = await vaultRoute('agent-1', 'sign-in', { loginId: other, pageUrl: `${base}/login?again` }, deps);
    assert.equal(r2.status, 403);

    await open(`${base}/otp`);
    const r3 = await vaultRoute('agent-1', 'two-step', { loginId: login, pageUrl: `${base}/otp` }, deps);
    assert.equal(r3.status, 200, JSON.stringify(r3.body));
    for (let i = 0; i < 30 && !got.some((g) => g.path === '/otp-done'); i++) await new Promise((r) => setTimeout(r, 100));
    assert.equal(got.find((g) => g.path === '/otp-done').body.code, '287082');

    await open(`${base}/card`);
    const r4 = await vaultRoute('agent-1', 'card', { cardId: card, pageUrl: `${base}/card` }, deps);
    assert.equal(r4.status, 200, JSON.stringify(r4.body));
    assert.deepEqual(r4.body.filled.sort(), ['cvc', 'exp', 'name', 'number']);
    assert.equal(asked.length, 1);
    assert.equal(asked[0].last4, '1111');
  } finally {
    browsers.stopAll();
    server.close();
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
