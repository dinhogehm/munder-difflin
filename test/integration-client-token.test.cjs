'use strict';

/**
 * 'client-token' INTEGRATIONS (CXM PipeRun): a client id + client secret are
 * exchanged in main for a bearer access token (src/main/clientTokenCache.ts),
 * and the broker / Test connection send only that token upstream.
 *
 * Pinned here, with a fake fetch and fake credentials only:
 *   - validation: client id rules, tokenPath confined to the baseUrl origin
 *   - grant order (client_credentials, then password), remembered per record
 *   - in-memory cache, early renewal (refresh_token or fresh exchange)
 *   - single flight, no reuse across a changed secret or address
 *   - one retry on an upstream 401, never more (withClientToken and the broker)
 *   - nothing secret in a thrown error
 *   - the CXM PipeRun preset
 *
 * Run: node --test test/integration-client-token.test.cjs
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const loadTs = require('./load-ts.cjs');

const shared = loadTs('src/shared/integrations.ts');
const cacheMod = loadTs('src/main/clientTokenCache.ts');
const { IntegrationBroker } = loadTs('src/main/integrationBroker.ts');

const SECRET = 'fake-client-secret-0123456789';
const REC = { id: 'piperun-cxm', baseUrl: 'https://acme.cxm.pipe.run/api', authUser: '42', tokenPath: 'oauth/token' };
const TOKEN_URL = 'https://acme.cxm.pipe.run/oauth/token';

/** A fake token endpoint. `answers` is a function of (form, n) => {status, body}. */
function fakeTokenServer(answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    const form = Object.fromEntries(new URLSearchParams(init.body));
    calls.push({ url, init, form });
    const a = await answers(form, calls.length);
    return { status: a.status, text: async () => (typeof a.body === 'string' ? a.body : JSON.stringify(a.body)) };
  };
  return { calls, fetchImpl };
}

const ok = (token, extra = {}) => ({ status: 200, body: { token_type: 'Bearer', expires_in: 86400, access_token: token, ...extra } });

function clock(start = 1_000_000) {
  let t = start;
  return { now: () => t, advance: (ms) => { t += ms; } };
}

// ─── validation ──────────────────────────────────────────────────────────────

const base = { id: 'piperun-cxm', label: 'CXM PipeRun', kind: 'custom-rest', baseUrl: REC.baseUrl, authType: 'client-token', authUser: '42', enabled: true };

test('client-token is a known auth type that needs a secret', () => {
  assert.ok(shared.ALL_AUTH_TYPES.includes('client-token'));
  assert.equal(shared.authTypeNeedsSecret('client-token'), true);
});

test('a valid client-token record keeps the client id, defaults tokenPath, and stores only a secretRef', () => {
  const v = shared.validateIntegrationRecord(base);
  assert.equal(v.ok, true, v.error);
  assert.equal(v.value.authUser, '42');
  assert.equal(v.value.tokenPath, 'oauth/token');
  assert.equal(v.value.secretRef, 'int:piperun-cxm');
  const lead = shared.validateIntegrationRecord({ ...base, tokenPath: '/oauth/token' });
  assert.equal(lead.ok, true);
  assert.equal(lead.value.tokenPath, 'oauth/token');
});

test('the client id is required and limited to [A-Za-z0-9_.-]{1,64}', () => {
  for (const bad of ['', ' ', 'a b', 'a:b', 'x'.repeat(65), 'é']) {
    assert.equal(shared.validateIntegrationRecord({ ...base, authUser: bad }).ok, false, JSON.stringify(bad));
  }
  assert.equal(shared.validateIntegrationRecord({ ...base, authUser: 'abc_1.2-3' }).ok, true);
});

test('tokenPath on another origin, absolute, protocol-relative, ".." or escaped is rejected', () => {
  for (const bad of [
    'https://evil.example/oauth/token', 'http://acme.cxm.pipe.run/oauth/token', '//evil.example/oauth/token',
    '../oauth/token', 'oauth/../../token', 'a/./b', '%2e%2e/token', 'oauth/token?x=1', 'oauth/token#x',
    'oauth\\token', 'evil.example:443/token', 'x'.repeat(201)
  ]) {
    assert.equal(shared.validateIntegrationRecord({ ...base, tokenPath: bad }).ok, false, bad);
    assert.equal(shared.clientTokenUrl(REC.baseUrl, bad), null, bad);
  }
});

test('the preset placeholder host is refused for client-token, so no exchange goes there', async () => {
  const placeholder = 'https://your-domain.cxm.pipe.run/api';
  const v = shared.validateIntegrationRecord({ ...base, baseUrl: placeholder });
  assert.equal(v.ok, false);
  assert.match(v.error, /your-domain/);
  assert.equal(shared.clientTokenUrl(placeholder, 'oauth/token'), null);
  assert.equal(shared.hasPlaceholderHost(placeholder), true);
  assert.equal(shared.hasPlaceholderHost(REC.baseUrl), false);
  // Other auth types keep their old behaviour (Jira / Confluence presets).
  assert.equal(shared.validateIntegrationRecord({ ...base, baseUrl: 'https://your-domain.atlassian.net/rest/api/3', authType: 'basic', authUser: 'me@example.com' }).ok, true);
  const srv = fakeTokenServer(() => ok('nope'));
  const c = cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl });
  await assert.rejects(c.getToken({ ...REC, baseUrl: placeholder }, SECRET));
  assert.equal(srv.calls.length, 0);
});

test('tokenPath resolves against the baseUrl origin, not its path', () => {
  assert.equal(shared.clientTokenUrl(REC.baseUrl, 'oauth/token').toString(), TOKEN_URL);
  assert.equal(shared.clientTokenUrl(REC.baseUrl, undefined).toString(), TOKEN_URL);
});

test('tokenPath is refused on other auth types, and the client-id rule does not leak into basic', () => {
  assert.equal(shared.validateIntegrationRecord({ ...base, authType: 'bearer', authUser: undefined, tokenPath: 'oauth/token' }).ok, false);
  assert.equal(shared.validateIntegrationRecord({ ...base, authType: 'basic', authUser: 'me@example.com' }).ok, true);
});

test('buildAuthRequest never puts the client secret on the wire for client-token', () => {
  const parts = shared.buildAuthRequest({ authType: 'client-token', authUser: '42' }, SECRET);
  assert.deepEqual(parts, { headers: {}, query: {} });
});

test('the CXM PipeRun preset', () => {
  const tpl = shared.INTEGRATION_TEMPLATES.find((x) => x.idSuggestion === 'piperun-cxm');
  assert.ok(tpl);
  assert.equal(tpl.label, 'CXM PipeRun');
  assert.equal(tpl.authType, 'client-token');
  assert.equal(tpl.tokenPath, 'oauth/token');
  assert.equal(tpl.baseUrl, 'https://your-domain.cxm.pipe.run/api');
  assert.equal(tpl.probePath, 'branches');
  const order = shared.INTEGRATION_TEMPLATES.map((x) => x.idSuggestion);
  assert.equal(order.indexOf('piperun-cxm'), order.indexOf('nuria') + 1);
});

// ─── exchange ────────────────────────────────────────────────────────────────

test('client_credentials success: form-encoded POST with Accept json, no redirect follow', async () => {
  const srv = fakeTokenServer(() => ok('tok-1', { refresh_token: 'def502-r1' }));
  const c = cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl, now: clock().now });
  assert.equal(await c.getToken(REC, SECRET), 'tok-1');
  assert.equal(srv.calls.length, 1);
  const { url, init, form } = srv.calls[0];
  assert.equal(url, TOKEN_URL);
  assert.equal(init.method, 'POST');
  assert.equal(init.redirect, 'manual');
  assert.equal(init.headers['content-type'], 'application/x-www-form-urlencoded');
  assert.equal(init.headers.accept, 'application/json');
  assert.deepEqual(form, { grant_type: 'client_credentials', client_id: '42', client_secret: SECRET });
});

test('falls back to the password grant (client id + secret only) and remembers it', async () => {
  const srv = fakeTokenServer((form) => (form.grant_type === 'client_credentials'
    ? { status: 400, body: { error: 'unsupported_grant_type', error_description: 'The authorization grant type is not supported by the authorization server.' } }
    : ok(`tok-${form.grant_type}`)));
  const t = clock();
  const c = cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl, now: t.now });
  assert.equal(await c.getToken(REC, SECRET), 'tok-password');
  assert.deepEqual(srv.calls.map((x) => x.form.grant_type), ['client_credentials', 'password']);
  assert.deepEqual(Object.keys(srv.calls[1].form).sort(), ['client_id', 'client_secret', 'grant_type']);
  // Expired, no refresh token: the next fresh exchange starts with the grant that worked.
  t.advance(86400 * 1000);
  assert.equal(await c.getToken(REC, SECRET), 'tok-password');
  assert.deepEqual(srv.calls.map((x) => x.form.grant_type), ['client_credentials', 'password', 'password']);
});

test('invalid_request naming the grant also falls back; invalid_client does not', async () => {
  const a = fakeTokenServer((form) => (form.grant_type === 'client_credentials'
    ? { status: 400, body: { error: 'invalid_request', message: 'The grant type client_credentials is not enabled.' } }
    : ok('tok-pw')));
  assert.equal(await cacheMod.createClientTokenCache({ fetchImpl: a.fetchImpl }).getToken(REC, SECRET), 'tok-pw');

  const b = fakeTokenServer(() => ({ status: 401, body: { error: 'invalid_client', error_description: 'Client authentication failed', message: 'Client authentication failed' } }));
  await assert.rejects(cacheMod.createClientTokenCache({ fetchImpl: b.fetchImpl }).getToken(REC, SECRET), (e) => {
    assert.equal(e.name, 'ClientTokenError');
    assert.equal(e.status, 401);
    assert.equal(e.code, 'invalid_client');
    assert.match(e.message, /invalid_client/);
    return true;
  });
  assert.equal(b.calls.length, 1);
});

test('a cached token is reused until 60 s before expiry', async () => {
  const srv = fakeTokenServer((_f, n) => ok(`tok-${n}`));
  const t = clock();
  const c = cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl, now: t.now });
  assert.equal(await c.getToken(REC, SECRET), 'tok-1');
  t.advance(86400 * 1000 - 61_000);
  assert.equal(await c.getToken(REC, SECRET), 'tok-1');
  assert.equal(srv.calls.length, 1);
  t.advance(2_000); // now inside the last 60 s
  assert.equal(await c.getToken(REC, SECRET), 'tok-2');
  assert.equal(srv.calls.length, 2);
});

test('renewal uses refresh_token (with client id and secret) when one was given', async () => {
  const srv = fakeTokenServer((form, n) => (form.grant_type === 'refresh_token' ? ok(`tok-r${n}`, { refresh_token: 'def502-r2' }) : ok('tok-1', { refresh_token: 'def502-r1' })));
  const t = clock();
  const c = cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl, now: t.now });
  await c.getToken(REC, SECRET);
  t.advance(86400 * 1000);
  assert.equal(await c.getToken(REC, SECRET), 'tok-r2');
  assert.deepEqual(srv.calls[1].form, { grant_type: 'refresh_token', refresh_token: 'def502-r1', client_id: '42', client_secret: SECRET });
  // The new refresh token replaces the old one.
  t.advance(86400 * 1000);
  await c.getToken(REC, SECRET);
  assert.equal(srv.calls[2].form.refresh_token, 'def502-r2');
});

test('renewal without a refresh_token is a fresh exchange', async () => {
  const srv = fakeTokenServer((_f, n) => ok(`tok-${n}`));
  const t = clock();
  const c = cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl, now: t.now });
  await c.getToken(REC, SECRET);
  t.advance(86400 * 1000);
  assert.equal(await c.getToken(REC, SECRET), 'tok-2');
  assert.deepEqual(srv.calls.map((x) => x.form.grant_type), ['client_credentials', 'client_credentials']);
});

test('a refused refresh falls back to a fresh exchange and the spent refresh token is dropped', async () => {
  const srv = fakeTokenServer((form, n) => (form.grant_type === 'refresh_token'
    ? { status: 401, body: { error: 'invalid_request', message: 'The refresh token is invalid.' } }
    : ok(`tok-${n}`, n === 1 ? { refresh_token: 'def502-old' } : {})));
  const t = clock();
  const c = cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl, now: t.now });
  await c.getToken(REC, SECRET);
  t.advance(86400 * 1000);
  assert.equal(await c.getToken(REC, SECRET), 'tok-3');
  assert.deepEqual(srv.calls.map((x) => x.form.grant_type), ['client_credentials', 'refresh_token', 'client_credentials']);
  t.advance(86400 * 1000);
  await c.getToken(REC, SECRET);
  assert.equal(srv.calls[3].form.grant_type, 'client_credentials');
});

test('a refresh that fails on the network keeps the refresh token for next time', async () => {
  let down = false;
  const srv = fakeTokenServer((form, n) => {
    if (form.grant_type === 'refresh_token' && down) throw new Error('ECONNRESET');
    if (form.grant_type === 'refresh_token') return ok(`tok-r${n}`);
    // Only the first exchange hands out a refresh token.
    return ok(`tok-${n}`, n === 1 ? { refresh_token: 'def502-keep' } : {});
  });
  const t = clock();
  const c = cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl, now: t.now });
  await c.getToken(REC, SECRET);
  t.advance(86400 * 1000);
  down = true;
  // The refresh cannot be sent: a fresh exchange answers instead.
  assert.equal(await c.getToken(REC, SECRET), 'tok-3');
  assert.deepEqual(srv.calls.map((x) => x.form.grant_type), ['client_credentials', 'refresh_token', 'client_credentials']);
  down = false;
  t.advance(86400 * 1000);
  // No server ever refused it, so the same refresh token is used next time.
  assert.equal(await c.getToken(REC, SECRET), 'tok-r4');
  assert.equal(srv.calls[3].form.refresh_token, 'def502-keep');
});

test('a short expires_in renews halfway, not on every request', async () => {
  const srv = fakeTokenServer((_f, n) => ({ status: 200, body: { token_type: 'Bearer', expires_in: 40, access_token: `tok-${n}` } }));
  const t = clock();
  const c = cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl, now: t.now });
  assert.equal(await c.getToken(REC, SECRET), 'tok-1');
  t.advance(19_000);
  assert.equal(await c.getToken(REC, SECRET), 'tok-1');
  assert.equal(srv.calls.length, 1);
  t.advance(2_000);
  assert.equal(await c.getToken(REC, SECRET), 'tok-2');
});

test('one exchange shares a single deadline across refresh and every grant', async () => {
  // Each answer takes 40 ms; the budget is 60 ms: refresh + first grant use it up.
  const srv = fakeTokenServer(async (form, n) => {
    if (n === 1) return ok('tok-1', { refresh_token: 'def502-r' });
    await new Promise((r) => setTimeout(r, 40));
    if (form.grant_type === 'refresh_token') return { status: 400, body: { error: 'invalid_request', message: 'The refresh token is invalid.' } };
    return { status: 400, body: { error: 'unsupported_grant_type' } };
  });
  const t = clock();
  const c = cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl, now: t.now, timeoutMs: 60 });
  await c.getToken(REC, SECRET);
  t.advance(86400 * 1000);
  await assert.rejects(c.getToken(REC, SECRET), /timed out/);
  // refresh + client_credentials were sent; the password grant was never started.
  assert.deepEqual(srv.calls.slice(1).map((x) => x.form.grant_type), ['refresh_token', 'client_credentials']);
});

test('an upstream 401 on a client_credentials token makes the retry use the password grant', async () => {
  // Passport: client_credentials succeeds at /oauth/token, but user-guarded routes refuse it.
  const srv = fakeTokenServer((form, n) => ok(`tok-${form.grant_type}-${n}`));
  const c = cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl });
  const seen = [];
  const r = await cacheMod.withClientToken(c, REC, SECRET, async (h) => {
    seen.push(h.authorization);
    return { status: h.authorization.includes('password') ? 200 : 401 };
  }, (x) => x.status);
  assert.equal(r.status, 200);
  assert.deepEqual(seen, ['Bearer tok-client_credentials-1', 'Bearer tok-password-2']);
  assert.deepEqual(srv.calls.map((x) => x.form.grant_type), ['client_credentials', 'password']);
  // Remembered: a later fresh exchange starts with the password grant.
  c.invalidate(REC, SECRET, 'tok-password-2');
  srv.calls.length = 0;
  await c.getToken(REC, SECRET);
  assert.equal(srv.calls[0].form.grant_type, 'password');
});

test('when the set-aside order fails at the token endpoint, the refused grant is still tried', async () => {
  // password answers invalid_request without naming the grant (e.g. missing username).
  const srv = fakeTokenServer((form, n) => (form.grant_type === 'password'
    ? { status: 400, body: { error: 'invalid_request', message: 'Check the `username` parameter' } }
    : ok(`tok-${n}`)));
  const c = cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl });
  let calls = 0;
  const r = await cacheMod.withClientToken(c, REC, SECRET, async () => { calls += 1; return { status: calls === 1 ? 401 : 200 }; }, (x) => x.status);
  assert.equal(r.status, 200);
  assert.deepEqual(srv.calls.map((x) => x.form.grant_type), ['client_credentials', 'password', 'client_credentials']);
});

test('single flight: concurrent callers share one exchange', async () => {
  let release;
  const gate = new Promise((r) => { release = r; });
  const srv = fakeTokenServer(async (_f, n) => { await gate; return ok(`tok-${n}`); });
  const c = cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl });
  const all = Promise.all(Array.from({ length: 8 }, () => c.getToken(REC, SECRET)));
  release();
  assert.deepEqual(await all, Array(8).fill('tok-1'));
  assert.equal(srv.calls.length, 1);
});

test('a changed secret, baseUrl, client id or tokenPath never reuses the old token', async () => {
  const srv = fakeTokenServer((_f, n) => ok(`tok-${n}`));
  const c = cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl });
  assert.equal(await c.getToken(REC, SECRET), 'tok-1');
  assert.equal(await c.getToken(REC, 'another-fake-secret'), 'tok-2');
  assert.equal(await c.getToken({ ...REC, baseUrl: 'https://other.cxm.pipe.run/api' }, 'another-fake-secret'), 'tok-3');
  assert.equal(srv.calls[2].url, 'https://other.cxm.pipe.run/oauth/token');
  assert.equal(await c.getToken({ ...REC, baseUrl: 'https://other.cxm.pipe.run/api', authUser: '43' }, 'another-fake-secret'), 'tok-4');
  assert.equal(await c.getToken({ ...REC, baseUrl: 'https://other.cxm.pipe.run/api', authUser: '43', tokenPath: 'oauth2/token' }, 'another-fake-secret'), 'tok-5');
  // Back to the first pair: the entry was replaced, so a new exchange, not tok-1.
  assert.equal(await c.getToken(REC, SECRET), 'tok-6');
});

test('a token path off the origin never reaches fetch', async () => {
  const srv = fakeTokenServer(() => ok('nope'));
  const c = cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl });
  await assert.rejects(c.getToken({ ...REC, tokenPath: 'https://evil.example/token' }, SECRET), /not on the connection address/);
  assert.equal(srv.calls.length, 0);
});

test('nothing secret appears in thrown errors', async () => {
  const leaky = [
    { status: 401, body: { error: 'invalid_client', message: `bad secret ${SECRET} for client 42` } },
    { status: 500, body: `<html>${SECRET} access_token=tok-secret refresh_token=def502-secret</html>` },
    { status: 200, body: { token_type: 'mac', access_token: 'tok-secret-mac' } },
    { status: 302, body: '' },
    { status: 401, body: { error: 'invalid_client', message: 'x'.repeat(1000) } }
  ];
  for (const a of leaky) {
    const srv = fakeTokenServer(() => a);
    const c = cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl });
    await assert.rejects(c.getToken(REC, SECRET), (e) => {
      assert.ok(!e.message.includes(SECRET), e.message);
      assert.ok(!/tok-secret|def502-secret/.test(e.message), e.message);
      assert.ok(e.message.length < 300, `too long: ${e.message.length}`);
      return true;
    });
  }
  // An echoed secret in URL-encoded, form-encoded or JSON-escaped form is scrubbed too.
  const odd = 'fake sec/ret+"q"&x=1';
  for (const echoed of [encodeURIComponent(odd), new URLSearchParams({ s: odd }).toString().slice(2), JSON.stringify(odd).slice(1, -1)]) {
    const srv = fakeTokenServer(() => ({ status: 401, body: { error: 'invalid_client', message: `got ${echoed}` } }));
    await assert.rejects(cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl }).getToken(REC, odd), (e) => {
      assert.ok(!e.message.includes(echoed), e.message);
      assert.match(e.message, /\[redacted\]/);
      return true;
    });
  }
  // A network error whose text holds the secret is scrubbed too.
  const c = cacheMod.createClientTokenCache({ fetchImpl: async () => { throw new Error(`connect failed ${SECRET}`); } });
  await assert.rejects(c.getToken(REC, SECRET), (e) => { assert.ok(!e.message.includes(SECRET)); assert.equal(e.status, 0); return true; });
});

// ─── one retry on 401 ────────────────────────────────────────────────────────

test('withClientToken: an upstream 401 invalidates the token and retries once with a new one', async () => {
  const srv = fakeTokenServer((_f, n) => ok(`tok-${n}`));
  const c = cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl });
  const seen = [];
  const r = await cacheMod.withClientToken(c, REC, SECRET, async (h) => { seen.push(h); return { status: seen.length === 1 ? 401 : 200 }; }, (x) => x.status);
  assert.equal(r.status, 200);
  assert.deepEqual(seen.map((h) => h.authorization), ['Bearer tok-1', 'Bearer tok-2']);
  assert.ok(seen.every((h) => h.accept === 'application/json'));
});

test('withClientToken: never more than one retry', async () => {
  const srv = fakeTokenServer((_f, n) => ok(`tok-${n}`));
  const c = cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl });
  let calls = 0;
  const r = await cacheMod.withClientToken(c, REC, SECRET, async () => { calls += 1; return { status: 401 }; }, (x) => x.status);
  assert.equal(r.status, 401);
  assert.equal(calls, 2);
  assert.equal(srv.calls.length, 2);
});

test('invalidate only drops the token that failed, not one renewed meanwhile', async () => {
  const srv = fakeTokenServer((_f, n) => ok(`tok-${n}`));
  const c = cacheMod.createClientTokenCache({ fetchImpl: srv.fetchImpl });
  await c.getToken(REC, SECRET);
  c.invalidate(REC, SECRET, 'tok-1');
  assert.equal(await c.getToken(REC, SECRET), 'tok-2');
  c.invalidate(REC, SECRET, 'tok-1'); // stale: tok-2 survives
  assert.equal(await c.getToken(REC, SECRET), 'tok-2');
  assert.equal(srv.calls.length, 2);
});

// ─── through the broker ──────────────────────────────────────────────────────

function request(port, token, path, accept) {
  const headers = { authorization: `Bearer ${token}` };
  if (accept !== undefined) headers.accept = accept;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      let body = '';
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function brokerWith({ upstreamStatuses, tokenAnswers }) {
  const tokenSrv = fakeTokenServer(tokenAnswers);
  const clientTokens = cacheMod.createClientTokenCache({ fetchImpl: tokenSrv.fetchImpl });
  const upstream = [];
  const fetchImpl = async (url, init) => {
    upstream.push({ url: String(url), headers: init.headers });
    const status = upstreamStatuses[Math.min(upstream.length - 1, upstreamStatuses.length - 1)];
    return new Response(JSON.stringify({ n: upstream.length }), { status, headers: { 'content-type': 'application/json' } });
  };
  const rec = { ...REC, label: 'CXM PipeRun', kind: 'custom-rest', authType: 'client-token', secretRef: 'int:piperun-cxm', enabled: true, createdAt: 0, updatedAt: 0 };
  const broker = new IntegrationBroker({
    getRecord: (id) => (id === rec.id ? rec : undefined),
    getSecret: (ref) => (ref === 'int:piperun-cxm' ? SECRET : undefined),
    clientTokens,
    fetchImpl
  });
  const started = await broker.start(0);
  assert.equal(started.ok, true);
  const cap = broker.grant('w1', [rec.id]);
  return { broker, port: started.port, cap, upstream, tokenSrv };
}

test('broker: injects Bearer + Accept json, never the client secret', async () => {
  const b = await brokerWith({ upstreamStatuses: [200], tokenAnswers: () => ok('tok-a') });
  try {
    const r = await request(b.port, b.cap, '/i/piperun-cxm/branches');
    assert.equal(r.status, 200);
    assert.equal(b.upstream.length, 1);
    assert.equal(b.upstream[0].url, 'https://acme.cxm.pipe.run/api/branches');
    assert.equal(b.upstream[0].headers.authorization, 'Bearer tok-a');
    assert.equal(b.upstream[0].headers.accept, 'application/json');
    assert.ok(!JSON.stringify(b.upstream[0]).includes(SECRET));
    // A second call reuses the token; a bare */* still gets JSON.
    await request(b.port, b.cap, '/i/piperun-cxm/branches', '*/*');
    assert.equal(b.tokenSrv.calls.length, 1);
    assert.equal(b.upstream[1].headers.accept, 'application/json');
    // An agent that asks for a specific media type (a file download) keeps it.
    await request(b.port, b.cap, '/i/piperun-cxm/files/1', 'application/pdf');
    assert.equal(b.upstream[2].headers.accept, 'application/pdf');
    assert.equal(b.upstream[2].headers.authorization, 'Bearer tok-a');
  } finally { b.broker.stop(); }
});

test('broker: an upstream 401 retries once with a new token, never more', async () => {
  const b = await brokerWith({ upstreamStatuses: [401, 200], tokenAnswers: (_f, n) => ok(`tok-${n}`) });
  try {
    const r = await request(b.port, b.cap, '/i/piperun-cxm/branches');
    assert.equal(r.status, 200);
    assert.deepEqual(b.upstream.map((x) => x.headers.authorization), ['Bearer tok-1', 'Bearer tok-2']);
  } finally { b.broker.stop(); }

  const c = await brokerWith({ upstreamStatuses: [401], tokenAnswers: (_f, n) => ok(`tok-${n}`) });
  try {
    const r = await request(c.port, c.cap, '/i/piperun-cxm/branches');
    assert.equal(r.status, 401);
    assert.equal(c.upstream.length, 2);
  } finally { c.broker.stop(); }
});

test('broker: a refused exchange answers 502 token_exchange_failed without the secret', async () => {
  const b = await brokerWith({ upstreamStatuses: [200], tokenAnswers: () => ({ status: 401, body: { error: 'invalid_client', message: `nope ${SECRET}` } }) });
  try {
    const r = await request(b.port, b.cap, '/i/piperun-cxm/branches');
    assert.equal(r.status, 502);
    const body = JSON.parse(r.body);
    assert.equal(body.code, 'token_exchange_failed');
    assert.ok(!r.body.includes(SECRET));
    assert.equal(b.upstream.length, 0);
  } finally { b.broker.stop(); }
});

test('broker: path traversal is still refused before any exchange', async () => {
  const b = await brokerWith({ upstreamStatuses: [200], tokenAnswers: () => ok('tok') });
  try {
    const r = await request(b.port, b.cap, '/i/piperun-cxm/%2e%2e/oauth/token');
    assert.equal(r.status, 400);
    assert.equal(b.tokenSrv.calls.length, 0);
  } finally { b.broker.stop(); }
});
