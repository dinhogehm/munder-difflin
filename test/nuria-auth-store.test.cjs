'use strict';
// "Entrar com a Nuria": the sealed session store, memory-only mode, and no secret in any output.
const test = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const loadTs = require('./load-ts.cjs');
const { startFakeAs } = require('./helpers/nuria-fake-as.cjs');
const { harness, memorySecrets, shared } = require('./helpers/nuria-harness.cjs');

const { createKeyCipher } = loadTs('src/core/secrets.ts');
const { sealSecret, openSealed } = loadTs('src/core/sealedSecrets.ts');

let as;
test.beforeEach(async () => { as = await startFakeAs(); });
test.afterEach(async () => { await as.close(); });

test('a stored session is read back at start with no network (the gate decides offline)', async () => {
  const secrets = memorySecrets();
  const h = harness(as, { secrets });
  await h.auth.signIn('en');
  const before = as.requests.length;
  const h2 = harness(as, { secrets });
  const st = h2.auth.init();
  assert.equal(st.status, 'signedIn');
  assert.equal(st.account.sub, 'user-1');
  assert.equal(as.requests.length, before, 'init made no request');
  h2.auth.dispose();
});

test('an expired stored session without a refresh token is wiped; one with a refresh token is kept', async () => {
  const issuer = as.issuer;
  const base = { v: 1, issuer, clientId: 'c', accessToken: 'a', accessExpiresAt: Date.now() - 1000, scope: null, mcpAllowed: false, account: {}, obtainedAt: Date.now() - 10_000 };
  const s1 = memorySecrets({ [shared.NURIA_SESSION_REF]: JSON.stringify(base) });
  assert.equal(harness(as, { secrets: s1 }).auth.init().status, 'signedOut');
  assert.equal(s1.map.has(shared.NURIA_SESSION_REF), false);
  const s2 = memorySecrets({ [shared.NURIA_SESSION_REF]: JSON.stringify({ ...base, refreshToken: 'r' }) });
  const h2 = harness(as, { secrets: s2 });
  assert.equal(h2.auth.init().status, 'signedIn');
  h2.auth.dispose();
});

test('a session stored for another issuer or of the wrong shape is ignored', () => {
  const rec = { v: 1, issuer: 'https://mcp.nuria.run', clientId: 'c', accessToken: 'a', accessExpiresAt: Date.now() + 60_000_000, scope: null, mcpAllowed: false, account: {}, obtainedAt: Date.now() };
  assert.equal(shared.parseSessionRecord(JSON.stringify(rec), as.issuer), null);
  assert.equal(shared.parseSessionRecord('{"v":2}', as.issuer), null);
  assert.equal(shared.parseSessionRecord('not json', as.issuer), null);
  assert.ok(shared.parseSessionRecord(JSON.stringify(rec), 'https://mcp.nuria.run'));
});

test('memory-only (basic_text / unreadable keychain): sign-in works, nothing is written, the warning is shown', async () => {
  for (const warning of ['noKeychain', 'keychainUnreadable']) {
    const secrets = memorySecrets();
    const h = harness(as, { secrets, storeHealth: () => ({ persist: false, warning }) });
    h.auth.init();
    assert.deepEqual(await h.auth.signIn('en'), { ok: true });
    assert.equal(secrets.writes.length, 0);
    const st = h.auth.getState();
    assert.equal(st.status, 'signedIn');
    assert.equal(st.storeWarning, warning);
    const t = await h.auth.getAccessToken();
    assert.equal(t.ok, true);
    // A new run does not find it.
    assert.equal(harness(as, { secrets, storeHealth: () => ({ persist: true }) }).auth.init().status, 'signedOut');
    await h.auth.signOut();
  }
});

test('a failed seal falls back to memory for the run and says so', async () => {
  const secrets = memorySecrets();
  secrets.failWrites = true;
  const h = harness(as, { secrets });
  assert.deepEqual(await h.auth.signIn('en'), { ok: true });
  assert.equal(h.auth.getState().status, 'signedIn');
  assert.equal(h.auth.getState().storeWarning, 'noKeychain');
  assert.ok(h.logs.includes('store_write_failed'));
});

test('a value sealed for {kind:"app"} cannot be opened as agent env (or http)', () => {
  const cipher = createKeyCipher(randomBytes(32));
  const blob = sealSecret(cipher, shared.NURIA_SESSION_REF, { kind: 'app' }, '{"accessToken":"x"}');
  assert.equal(openSealed(cipher, shared.NURIA_SESSION_REF, { kind: 'app' }, blob), '{"accessToken":"x"}');
  assert.equal(openSealed(cipher, shared.NURIA_SESSION_REF, { kind: 'env' }, blob), undefined);
  assert.equal(openSealed(cipher, shared.NURIA_SESSION_REF, { kind: 'http', url: 'https://mcp.nuria.run' }, blob), undefined);
});

test('redaction: a whole sign-in, refresh, 401 and sign-out never print or log a token, code or verifier', async () => {
  const out = [];
  // Console only: the test runner itself talks over stdout.
  const orig = { log: console.log, info: console.info, warn: console.warn, error: console.error, debug: console.debug };
  const cap = (...a) => { out.push(a.map(String).join(' ')); };
  console.log = console.info = console.warn = console.error = console.debug = cap;
  let h;
  let skew = 0;
  try {
    h = harness(as, { deps: { now: () => Date.now() + skew } });
    await h.auth.signIn('en');
    skew = (as.opts.expiresIn - 10) * 1000;
    await h.auth.getAccessToken();
    const g = await h.auth.getAccessToken();
    await h.auth.handleUnauthorized(g.gen);
    as.failNext('token', 'html');
    skew += as.opts.expiresIn * 1000;
    await h.auth.getAccessToken();
    await h.auth.signOut();
  } finally {
    console.log = orig.log; console.info = orig.info; console.warn = orig.warn; console.error = orig.error; console.debug = orig.debug;
  }
  const secrets = [];
  for (const b of as.tokenBodies) for (const k of ['code', 'code_verifier', 'refresh_token']) if (b[k]) secrets.push(b[k]);
  for (const w of h.secrets.writes) { const j = JSON.parse(w.text); if (j.accessToken) secrets.push(j.accessToken); if (j.refreshToken) secrets.push(j.refreshToken); }
  assert.ok(secrets.length >= 5);
  const text = [...out, ...h.logs, JSON.stringify(h.states)].join('\n');
  for (const v of secrets) assert.ok(!text.includes(v), 'a secret value reached output');
  assert.doesNotMatch(text, /eyJ|code=|rt-\d/);
  // No account data in logs (D8); the renderer state may show it, the logs never.
  assert.doesNotMatch([...out, ...h.logs].join('\n'), /person@example|user-1|ws-1|Pessoa/);
  // Logs are short codes only.
  for (const l of h.logs) assert.match(l, /^[a-z_]+(?::[a-zA-Z_]+)?$/, l);
});
