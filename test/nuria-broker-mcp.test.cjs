'use strict';
// "Entrar com a Nuria" §4: the broker's /nuria/mcp route. The app's token is
// injected per request; the route never answers 401 nor passes WWW-Authenticate
// (an MCP client would start its own OAuth), and serves no /.well-known/oauth-*.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const loadTs = require('./load-ts.cjs');

const { IntegrationBroker } = loadTs('src/main/integrationBroker.ts');

/** A fake upstream MCP endpoint whose answers the test scripts. */
async function upstream(handler) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => { seen.push({ method: req.method, url: req.url, headers: req.headers, body }); handler(req, res, seen.length); });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, seen, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

async function broker(nuriaMcp) {
  const b = new IntegrationBroker({ getRecord: () => undefined, getSecret: () => undefined, nuriaMcp });
  const r = await b.start(0);
  assert.equal(r.ok, true);
  const token = b.grant('pty-1', []);
  return { b, token, base: b.url() };
}

function req(base, path, { method = 'POST', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request(`${base}${path}`, { method, headers }, (res) => {
      let text = '';
      res.on('data', (c) => { text += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() }));
    });
    r.on('error', reject);
    r.end(body);
  });
}

const okToken = (gen = 1, token = 'tok-A') => async () => ({ ok: true, token, gen });
const RPC = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });

test('bearer injected upstream; the agent token never goes upstream; Mcp-Session-Id passes both ways', async () => {
  const up = await upstream((_q, res) => { res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-9', 'www-authenticate': 'Bearer resource_metadata="x"', 'set-cookie': 'a=b' }); res.end('{"jsonrpc":"2.0","id":1,"result":{}}'); });
  const { b, token, base } = await broker({ upstream: up.url, allowed: () => true, token: okToken(), unauthorized: okToken(2, 'tok-B') });
  try {
    const r = await req(base, '/nuria/mcp', { headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'mcp-session-id': 'sess-1', 'mcp-protocol-version': '2025-06-18', cookie: 'x=y' }, body: RPC });
    assert.equal(r.status, 200);
    assert.equal(r.headers['mcp-session-id'], 'sess-9');
    assert.equal(r.headers['www-authenticate'], undefined, 'WWW-Authenticate stripped');
    assert.equal(r.headers['set-cookie'], undefined);
    const s = up.seen[0];
    assert.equal(s.headers.authorization, 'Bearer tok-A');
    assert.equal(s.headers['mcp-session-id'], 'sess-1');
    assert.equal(s.headers['mcp-protocol-version'], '2025-06-18');
    assert.equal(s.headers.cookie, undefined);
    assert.ok(!JSON.stringify(s.headers).includes(token), 'the broker token stays local');
    assert.equal(s.body, RPC);
  } finally { b.stop(); await up.close(); }
});

test('no broker token ⇒ 403, never 401; /.well-known/oauth-* ⇒ 404 even with a token', async () => {
  const up = await upstream((_q, res) => { res.end('{}'); });
  const { b, token, base } = await broker({ upstream: up.url, allowed: () => true, token: okToken(), unauthorized: okToken() });
  try {
    const none = await req(base, '/nuria/mcp', { body: RPC });
    assert.equal(none.status, 403);
    const bad = await req(base, '/nuria/mcp', { headers: { authorization: 'Bearer nope' }, body: RPC });
    assert.equal(bad.status, 403);
    for (const p of ['/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/nuria/mcp']) {
      const w = await req(base, p, { method: 'GET', headers: { authorization: `Bearer ${token}` } });
      assert.equal(w.status, 404, p);
      const anon = await req(base, p, { method: 'GET' });
      assert.equal(anon.status, 404, `${p} anonymous`);
    }
    assert.equal(up.seen.length, 0);
  } finally { b.stop(); await up.close(); }
});

test('an agent without the grant gets 403 nuria_mcp_not_granted; nothing goes upstream', async () => {
  const up = await upstream((_q, res) => { res.end('{}'); });
  const asked = [];
  const { b, token, base } = await broker({ upstream: up.url, allowed: (w) => { asked.push(w); return false; }, token: okToken(), unauthorized: okToken() });
  try {
    const r = await req(base, '/nuria/mcp', { headers: { authorization: `Bearer ${token}` }, body: RPC });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'nuria_mcp_not_granted');
    assert.deepEqual(asked, ['pty-1'], 'the worker the token resolved to');
    assert.equal(up.seen.length, 0);
  } finally { b.stop(); await up.close(); }
});

test('signed out ⇒ 403 nuria_signed_out; ended ⇒ 403 nuria_reauth_required; offline ⇒ 503 nuria_offline', async () => {
  const up = await upstream((_q, res) => { res.end('{}'); });
  for (const [error, status, code] of [['signed_out', 403, 'nuria_signed_out'], ['reauth_required', 403, 'nuria_reauth_required'], ['offline', 503, 'nuria_offline']]) {
    const { b, token, base } = await broker({ upstream: up.url, allowed: () => true, token: async () => ({ ok: false, error }), unauthorized: okToken() });
    try {
      const r = await req(base, '/nuria/mcp', { headers: { authorization: `Bearer ${token}` }, body: RPC });
      assert.equal(r.status, status, error);
      assert.equal(r.json.code, code);
      assert.equal(r.headers['www-authenticate'], undefined);
    } finally { b.stop(); }
  }
  assert.equal(up.seen.length, 0);
  await up.close();
});

test('an upstream 401 is retried once with the token handleUnauthorized gives (gen passed); a second 401 ⇒ 503', async () => {
  let n = 0;
  const up = await upstream((q, res) => {
    n++;
    if (q.headers.authorization === 'Bearer tok-A') { res.writeHead(401, { 'www-authenticate': 'Bearer resource_metadata="https://mcp.nuria.run/.well-known/oauth-protected-resource"' }); res.end(); return; }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"jsonrpc":"2.0","id":1,"result":{"ok":true}}');
  });
  const gens = [];
  const { b, token, base } = await broker({ upstream: up.url, allowed: () => true, token: okToken(7, 'tok-A'), unauthorized: async (g) => { gens.push(g); return { ok: true, token: 'tok-B', gen: 8 }; } });
  try {
    const r = await req(base, '/nuria/mcp', { headers: { authorization: `Bearer ${token}` }, body: RPC });
    assert.equal(r.status, 200);
    assert.deepEqual(gens, [7]);
    assert.equal(n, 2);
  } finally { b.stop(); }

  const { b: b2, token: t2, base: base2 } = await broker({ upstream: up.url, allowed: () => true, token: okToken(1, 'tok-A'), unauthorized: okToken(2, 'tok-A') });
  try {
    const r = await req(base2, '/nuria/mcp', { headers: { authorization: `Bearer ${t2}` }, body: RPC });
    assert.equal(r.status, 503);
    assert.equal(r.json.code, 'nuria_upstream_auth');
    assert.equal(r.headers['www-authenticate'], undefined);
  } finally { b2.stop(); await up.close(); }
});

test('a 401 whose refresh says the session ended ⇒ 403 nuria_reauth_required (still never 401)', async () => {
  const up = await upstream((_q, res) => { res.writeHead(401); res.end(); });
  const { b, token, base } = await broker({ upstream: up.url, allowed: () => true, token: okToken(), unauthorized: async () => ({ ok: false, error: 'reauth_required' }) });
  try {
    const r = await req(base, '/nuria/mcp', { headers: { authorization: `Bearer ${token}` }, body: RPC });
    assert.equal(r.status, 403);
    assert.equal(r.json.code, 'nuria_reauth_required');
  } finally { b.stop(); await up.close(); }
});

test('upstream unreachable ⇒ 503 nuria_offline', async () => {
  const { b, token, base } = await broker({ upstream: 'http://127.0.0.1:9/mcp', allowed: () => true, token: okToken(), unauthorized: okToken() });
  try {
    const r = await req(base, '/nuria/mcp', { headers: { authorization: `Bearer ${token}` }, body: RPC });
    assert.equal(r.status, 503);
    assert.equal(r.json.code, 'nuria_offline');
  } finally { b.stop(); }
});

test('an event stream is passed unbuffered: the first event arrives before the stream ends; idle cap is per chunk', async () => {
  let finish;
  const up = await upstream((_q, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n');
    finish = () => { res.write('data: {"jsonrpc":"2.0","id":1,"result":{}}\n\n'); res.end(); };
  });
  // firstByteMs small: the stream outlives it (it caps only the headers).
  const { b, token, base } = await broker({ upstream: up.url, allowed: () => true, token: okToken(), unauthorized: okToken(), firstByteMs: 200, idleMs: 2_000 });
  try {
    const got = await new Promise((resolve, reject) => {
      const r = http.request(`${base}/nuria/mcp`, { method: 'POST', headers: { authorization: `Bearer ${token}` } }, (res) => {
        assert.equal(res.headers['content-type'], 'text/event-stream');
        let text = '';
        let first = null;
        res.on('data', (c) => {
          text += c;
          if (first === null) { first = text; setTimeout(() => finish(), 400); }
        });
        res.on('end', () => resolve({ first, text }));
      });
      r.on('error', reject);
      r.end(RPC);
    });
    assert.match(got.first, /notifications\/progress/);
    assert.doesNotMatch(got.first, /"id":1/);
    assert.match(got.text, /"id":1/);
  } finally { b.stop(); await up.close(); }
});

test('methods: POST, GET, DELETE only; DELETE passes the session id', async () => {
  const up = await upstream((_q, res) => { res.writeHead(204); res.end(); });
  const { b, token, base } = await broker({ upstream: up.url, allowed: () => true, token: okToken(), unauthorized: okToken() });
  try {
    const put = await req(base, '/nuria/mcp', { method: 'PUT', headers: { authorization: `Bearer ${token}` }, body: RPC });
    assert.equal(put.status, 405);
    const del = await req(base, '/nuria/mcp', { method: 'DELETE', headers: { authorization: `Bearer ${token}`, 'mcp-session-id': 'sess-1' } });
    assert.equal(del.status, 204);
    assert.equal(up.seen[0].method, 'DELETE');
    assert.equal(up.seen[0].headers['mcp-session-id'], 'sess-1');
  } finally { b.stop(); await up.close(); }
});

test('without the nuriaMcp dep the route is 404, and the other routes are unchanged (401 without a token)', async () => {
  const b = new IntegrationBroker({ getRecord: () => undefined, getSecret: () => undefined });
  await b.start(0);
  const token = b.grant('pty-1', []);
  try {
    assert.equal((await req(b.url(), '/nuria/mcp', { headers: { authorization: `Bearer ${token}` }, body: RPC })).status, 404);
    assert.equal((await req(b.url(), '/i', { method: 'GET' })).status, 401);
  } finally { b.stop(); }
});

test('index.ts wires the route to the session (opt-in + catalog grant per agent) and hive.ts reaches it only through the bridge', () => {
  const fs = require('node:fs');
  const idx = fs.readFileSync('src/main/index.ts', 'utf8');
  assert.match(idx, /nuriaMcp:\s*\{[\s\S]*?allowed: \(workerId\) => \{[\s\S]*?nuriaMcpRouteAllows\(mcpEnabledFor\(entry, cfg\.mcpDefaults, cfg\.agentMcp, ptyToAgent\.get\(workerId\) \?\? workerId\)\)/);
  const host = fs.readFileSync('src/main/nuriaAuthHost.ts', 'utf8');
  assert.match(host, /return mcpRouteAllows\(auth\?\.getState\(\) \?\? null, catalogGranted\);/);
  assert.match(idx, /token: \(\) => nuriaAuth\(\)\?\.getAccessToken\(\)/);
  const hive = fs.readFileSync('src/main/hive.ts', 'utf8');
  assert.match(hive, /bundled\('md-nuria-mcp\.cjs'\)/);
  assert.match(hive, /env: \{ MD_AGENT_DIR: agentDir \}/);
  const cat = loadTs('src/shared/mcpCatalog.ts').MCP_CATALOG.find((e) => e.id === 'nuria');
  assert.ok(cat, 'catalog entry');
  assert.notEqual(cat.tier, 'safe-readonly');
  assert.equal(cat.defaultEnabled, false);
  assert.ok(!JSON.stringify(cat).match(/https?:\/\//), 'no http entry with a baked address');
  const builder = fs.readFileSync('electron-builder.yml', 'utf8');
  assert.match(builder, /from: resources\/md-nuria-mcp\.cjs/);
});

test('the Nuria MCP is off for every agent until an explicit yes, and its description is localized', () => {
  const fs = require('node:fs');
  const { effectiveMcp, mcpEnabledFor } = loadTs('src/shared/agentMcp.ts');
  const cat = loadTs('src/shared/mcpCatalog.ts').MCP_CATALOG.find((e) => e.id === 'nuria');
  // Default: off on the floor and for any agent.
  assert.equal(effectiveMcp(undefined, undefined, 'a1').nuria.enabled, false);
  assert.equal(mcpEnabledFor(cat, {}, {}, 'a1'), false);
  // The floor says yes; one agent says no; that agent stays off.
  assert.equal(mcpEnabledFor(cat, { nuria: { enabled: true } }, { a2: { nuria: { enabled: false } } }, 'a2'), false);
  assert.equal(mcpEnabledFor(cat, { nuria: { enabled: true } }, {}, 'a1'), true);
  // The Settings list shows the localized description.
  const ui = fs.readFileSync('src/renderer/src/components/McpDefaultsSettings.tsx', 'utf8');
  assert.match(ui, /t\(`mcpCatalog\.\$\{entry\.id\}\.description`/);
  for (const l of ['pt-BR', 'en', 'es']) {
    const j = JSON.parse(fs.readFileSync(`src/renderer/src/i18n/locales/${l}.json`, 'utf8'));
    assert.ok(j.mcpCatalog?.nuria?.description, `${l} mcpCatalog.nuria.description`);
  }
});

test('real wiring (mcpRouteAllows + the core\'s own state): an ended session reaches 403 nuria_reauth_required, a fresh one nuria_signed_out; no grant stays nuria_mcp_not_granted', async () => {
  const { mcpRouteAllows } = loadTs('src/shared/nuriaAuth.ts');
  const { startFakeAs } = require('./helpers/nuria-fake-as.cjs');
  const { harness } = require('./helpers/nuria-harness.cjs');
  const as = await startFakeAs();
  let skew = 0;
  const h = harness(as, { deps: { now: () => Date.now() + skew, timers: { setTimeout: () => null, clearTimeout: () => undefined } } });
  const up = await upstream((_q, res) => { res.end('{}'); });
  try {
    h.auth.init();
    let granted = true;
    const wiring = {
      upstream: up.url,
      allowed: () => mcpRouteAllows(h.auth.getState(), granted),
      token: () => h.auth.getAccessToken(),
      unauthorized: (g) => h.auth.handleUnauthorized(g)
    };
    // Never signed in.
    let { b, token, base } = await broker(wiring);
    try {
      const r = await req(base, '/nuria/mcp', { headers: { authorization: `Bearer ${token}` }, body: RPC });
      assert.equal(r.status, 403);
      assert.equal(r.json.code, 'nuria_signed_out');
    } finally { b.stop(); }
    // Signed in with the opt-in, then the server ends the session.
    await h.auth.signIn('en');
    h.auth.setMcpAllowed(true, true);
    as.failNext('token', 'invalid_grant');
    skew = (as.opts.expiresIn - 30) * 1000;
    await h.auth.getAccessToken();
    assert.equal(h.auth.getState().reason, 'expired');
    ({ b, token, base } = await broker(wiring));
    try {
      const r = await req(base, '/nuria/mcp', { headers: { authorization: `Bearer ${token}` }, body: RPC });
      assert.equal(r.status, 403);
      assert.equal(r.json.code, 'nuria_reauth_required');
      assert.notEqual(r.status, 401);
      granted = false;
      const n = await req(base, '/nuria/mcp', { headers: { authorization: `Bearer ${token}` }, body: RPC });
      assert.equal(n.json.code, 'nuria_mcp_not_granted');
    } finally { b.stop(); }
    assert.equal(up.seen.length, 0);
  } finally { h.auth.dispose(); await as.close(); await up.close(); }
});
