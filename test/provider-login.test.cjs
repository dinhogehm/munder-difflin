'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const loadTs = require('./load-ts.cjs');
const { connectOpenRouter, pkcePair, createEngineLogins } = loadTs('src/main/providerLogin.ts');

const b64url = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

test('PKCE: the challenge is the base64url SHA-256 of the verifier', () => {
  const { verifier, challenge } = pkcePair();
  assert.match(verifier, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(challenge, b64url(createHash('sha256').update(verifier).digest()));
});

test('OpenRouter: the callback code is traded for a key with the verifier, and stored', async () => {
  let opened;
  let traded;
  const saved = [];
  const r = await connectOpenRouter({
    openExternal: async (url) => {
      opened = new URL(url);
      const cb = new URL(opened.searchParams.get('callback_url'));
      // The person approves; OpenRouter sends the browser back.
      const page = await fetch(`http://127.0.0.1:${cb.port}${cb.pathname}?code=abc&state=${opened.searchParams.get('state')}`);
      assert.equal(page.status, 200);
    },
    fetchImpl: async (url, init) => { traded = { url, body: JSON.parse(init.body) }; return new Response(JSON.stringify({ key: 'sk-or-test' }), { status: 200 }); },
    saveKey: (k) => { saved.push(k); return { ok: true }; }
  });
  assert.deepEqual(r, { ok: true });
  assert.equal(opened.origin + opened.pathname, 'https://openrouter.ai/auth');
  assert.equal(opened.searchParams.get('code_challenge_method'), 'S256');
  assert.match(opened.searchParams.get('callback_url'), /^http:\/\/localhost:\d+\/callback$/);
  assert.equal(traded.url, 'https://openrouter.ai/api/v1/auth/keys');
  assert.equal(traded.body.code, 'abc');
  assert.equal(b64url(createHash('sha256').update(traded.body.code_verifier).digest()), opened.searchParams.get('code_challenge'));
  assert.deepEqual(saved, ['sk-or-test']);
});

test('OpenRouter: a callback with the wrong state is ignored, and the wait times out', async () => {
  const saved = [];
  const r = await connectOpenRouter({
    waitMs: 600,
    openExternal: async (url) => {
      const cb = new URL(new URL(url).searchParams.get('callback_url'));
      const page = await fetch(`http://127.0.0.1:${cb.port}/callback?code=abc&state=forged`);
      assert.equal(page.status, 400);
    },
    fetchImpl: async () => { throw new Error('must not trade'); },
    saveKey: (k) => { saved.push(k); return { ok: true }; }
  });
  assert.equal(r.ok, false);
  assert.deepEqual(saved, []);
});

function fakePty() {
  const p = { written: [], killed: false, data: null, exit: null };
  return Object.assign(p, {
    onData: (cb) => { p.data = cb; },
    onExit: (cb) => { p.exit = cb; },
    write: (d) => { p.written.push(d); },
    kill: () => { p.killed = true; }
  });
}

test('engine login: a trusted link opens, a pasted code reaches the CLI, the end is reported', () => {
  const pty = fakePty();
  const events = [];
  const opened = [];
  const ended = [];
  const logins = createEngineLogins({
    spawn: (file, args) => { assert.equal(file, '/bin/claude'); assert.deepEqual(args, ['auth', 'login']); return pty; },
    commandPath: () => '/bin/claude',
    openExternal: (u) => opened.push(u),
    emit: (s) => events.push(s),
    onEnded: (p) => ended.push(p)
  });
  assert.deepEqual(logins.start('claude', 'claude', ['auth', 'login']), { ok: true });
  pty.data('Browser didn\'t open? Use the url below to sign in:\n\nhttps://claude.ai/oauth/authorize?code=true&client_id=x&state=y\n\nPaste code here if prompted > ');
  const last = events[events.length - 1];
  assert.equal(last.phase, 'running');
  assert.ok(last.prompt && last.prompt.trusted, JSON.stringify(last.prompt));
  assert.deepEqual(logins.openLink('claude'), { ok: true });
  assert.match(opened[0], /^https:\/\/claude\.ai\//);
  assert.deepEqual(logins.paste('claude', ' 1234#abcd \n'), { ok: true });
  assert.deepEqual(pty.written, ['1234#abcd\r']);
  pty.exit({ exitCode: 0 });
  assert.equal(events[events.length - 1].phase, 'success');
  assert.deepEqual(ended, ['claude']);
});

test('engine login: a link to another host is never opened', () => {
  const pty = fakePty();
  const opened = [];
  const logins = createEngineLogins({ spawn: () => pty, commandPath: () => '/bin/codex', openExternal: (u) => opened.push(u), emit: () => {} });
  logins.start('codex', 'codex', ['login']);
  pty.data('Open this link to sign in: https://evil.example.com/login\n');
  assert.equal(logins.openLink('codex').ok, false);
  assert.deepEqual(opened, []);
});

test('engine login: a CLI that is not installed is said', () => {
  const logins = createEngineLogins({ spawn: () => { throw new Error('no'); }, commandPath: () => null, openExternal: () => {}, emit: () => {} });
  const r = logins.start('codex', 'codex', ['login']);
  assert.equal(r.ok, false);
  assert.match(r.error, /não está instalado/);
});
