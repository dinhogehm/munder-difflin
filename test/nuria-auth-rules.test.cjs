'use strict';
// "Entrar com a Nuria": the pure rules in src/shared/nuriaAuth.ts, the dev-only overrides, IPC and i18n.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');
const { fakeJwt } = require('./helpers/nuria-fake-as.cjs');

const s = loadTs('src/shared/nuriaAuth.ts');
const { registerNuriaAuthIpc, NURIA_IPC_CHANNELS } = loadTs('src/main/nuriaAuthIpc.ts');

// ─── Dev-only overrides ─────────────────────────────────────────────────────

test('a packaged build ignores NURIA_AUTH_ISSUER and NURIA_AUTH_OPEN', () => {
  const env = { NURIA_AUTH_ISSUER: 'http://127.0.0.1:4555', NURIA_AUTH_OPEN: 'print' };
  assert.deepEqual(s.nuriaRuntimeConfig(true, env), { issuer: 'https://mcp.nuria.run', printAuthorizeUrl: false });
});

test('a dev build honours the overrides', () => {
  assert.deepEqual(s.nuriaRuntimeConfig(false, { NURIA_AUTH_ISSUER: 'http://127.0.0.1:4555', NURIA_AUTH_OPEN: 'print' }), { issuer: 'http://127.0.0.1:4555', printAuthorizeUrl: true });
  assert.deepEqual(s.nuriaRuntimeConfig(false, {}), { issuer: 'https://mcp.nuria.run', printAuthorizeUrl: false });
  assert.equal(s.nuriaRuntimeConfig(false, { NURIA_AUTH_ISSUER: 'https://staging.example.test' }).issuer, 'https://staging.example.test');
});

test('a dev override that is not a bare https origin or local http is ignored', () => {
  for (const bad of ['http://evil.example', 'http://127.0.0.1:1/path', 'https://u:p@x.test', 'javascript:alert(1)', 'file:///etc', 'not a url', 'https://x.test/?a=1']) {
    assert.equal(s.nuriaRuntimeConfig(false, { NURIA_AUTH_ISSUER: bad }).issuer, 'https://mcp.nuria.run', bad);
  }
});

test('the host reads the overrides only through nuriaRuntimeConfig(app.isPackaged, …)', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/nuriaAuthHost.ts'), 'utf8');
  assert.match(src, /nuriaRuntimeConfig\(app\.isPackaged, process\.env\)/);
  assert.doesNotMatch(src, /process\.env\.NURIA_AUTH/);
  const core = fs.readFileSync(path.join(__dirname, '..', 'src/main/nuriaAuth.ts'), 'utf8');
  assert.doesNotMatch(core, /process\.env/);
});

test('production constants', () => {
  assert.equal(s.NURIA_ISSUER, 'https://mcp.nuria.run');
  assert.equal(s.NURIA_MCP_RESOURCE, 'https://mcp.nuria.run/mcp');
  assert.equal(s.NURIA_OAUTH_WAIT_MS, 600_000);
  assert.deepEqual([...s.NURIA_SCOPES_READ], ['nuria:read', 'helpdesk:read', 'knowledge:read', 'catalog:read', 'atendimento:read', 'surveys:read']);
  assert.ok(s.NURIA_SCOPES_READ.every((x) => x.endsWith(':read')));
});

// ─── Discovery ──────────────────────────────────────────────────────────────

test('metadata must name the pinned issuer and keep endpoints on its origin', () => {
  const iss = 'https://mcp.nuria.run';
  const good = { issuer: iss, authorization_endpoint: `${iss}/oauth/authorize`, token_endpoint: `${iss}/oauth/token`, registration_endpoint: `${iss}/oauth/register` };
  assert.deepEqual(s.checkMetadata(good, iss), good);
  assert.equal(s.checkMetadata({ ...good, issuer: 'https://mcp.nuria.run/' }, iss), null);
  assert.equal(s.checkMetadata({ ...good, token_endpoint: 'https://evil.example/token' }, iss), null);
  assert.equal(s.checkMetadata({ ...good, revocation_endpoint: 'https://evil.example/revoke' }, iss), null);
  assert.equal(s.checkMetadata({ ...good, authorization_endpoint: undefined }, iss), null);
  assert.equal(s.checkMetadata('x', iss), null);
});

// ─── Callback ───────────────────────────────────────────────────────────────

test('callback checks in order: route, state, iss, error, code', () => {
  const ex = { port: 5000, state: 'S'.repeat(22), issuer: 'https://mcp.nuria.run' };
  const host = '127.0.0.1:5000';
  const q = (o) => '/callback?' + new URLSearchParams(o).toString();
  const iss = ex.issuer;
  const st = ex.state;
  assert.deepEqual(s.checkCallback({ method: 'POST', url: q({ state: st, iss, code: 'c' }), host }, ex), { kind: 'notFound' });
  assert.deepEqual(s.checkCallback({ method: 'GET', url: q({ state: st, iss, code: 'c' }), host: 'localhost:5000' }, ex), { kind: 'notFound' });
  assert.deepEqual(s.checkCallback({ method: 'GET', url: '/other', host }, ex), { kind: 'notFound' });
  assert.deepEqual(s.checkCallback({ method: 'GET', url: 'http://evil/callback', host }, ex), { kind: 'notFound' });
  assert.deepEqual(s.checkCallback({ method: 'GET', url: q({ state: 'nope', iss: 'https://evil', code: 'c' }), host }, ex), { kind: 'badState' });
  assert.deepEqual(s.checkCallback({ method: 'GET', url: q({ code: 'c' }), host }, ex), { kind: 'badState' });
  assert.deepEqual(s.checkCallback({ method: 'GET', url: q({ state: st, code: 'c' }), host }, ex), { kind: 'badIss' });
  assert.deepEqual(s.checkCallback({ method: 'GET', url: q({ state: st, iss: 'https://evil', error: 'access_denied' }), host }, ex), { kind: 'badIss' });
  assert.deepEqual(s.checkCallback({ method: 'GET', url: q({ state: st, iss, error: 'access_denied' }), host }, ex), { kind: 'error', error: 'access_denied' });
  assert.deepEqual(s.checkCallback({ method: 'GET', url: q({ state: st, iss }), host }, ex), { kind: 'error', error: 'missing_code' });
  assert.deepEqual(s.checkCallback({ method: 'GET', url: q({ state: st, iss, code: 'abc' }), host }, ex), { kind: 'code', code: 'abc' });
  // A repeated parameter is not ours.
  assert.deepEqual(s.checkCallback({ method: 'GET', url: `/callback?state=${st}&state=${st}&iss=${encodeURIComponent(iss)}&code=a`, host }, ex), { kind: 'badState' });
});

test('authorize URL has every required parameter', () => {
  const u = new URL(s.buildAuthorizeUrl(s.defaultMetadata('https://mcp.nuria.run'), { clientId: 'c1', redirectUri: 'http://127.0.0.1:1/callback', challenge: 'ch', state: 'st', scope: 'a b', resource: 'https://mcp.nuria.run/mcp' }));
  assert.equal(u.origin + u.pathname, 'https://mcp.nuria.run/oauth/authorize');
  assert.deepEqual(Object.fromEntries(u.searchParams), { response_type: 'code', client_id: 'c1', redirect_uri: 'http://127.0.0.1:1/callback', code_challenge: 'ch', code_challenge_method: 'S256', state: 'st', scope: 'a b', resource: 'https://mcp.nuria.run/mcp' });
});

// ─── Tokens ─────────────────────────────────────────────────────────────────

test('token responses: bearer required; expiry from expires_in, else JWT exp, else 5 min', () => {
  const now = 1_000_000_000_000;
  const jwt = fakeJwt({ sub: 'u', email: 'e@x.test', exp: now / 1000 + 120, tenant_id: 't1' });
  assert.equal(s.parseTokenResponse({ access_token: jwt }, now), null);
  assert.equal(s.parseTokenResponse({ access_token: jwt, token_type: 'mac' }, now), null);
  assert.equal(s.parseTokenResponse({ access_token: '', token_type: 'Bearer' }, now), null);
  const a = s.parseTokenResponse({ access_token: jwt, token_type: 'bearer', expires_in: 60, refresh_token: 'r', scope: ' a  b ' }, now);
  assert.equal(a.accessExpiresAt, now + 60_000);
  assert.equal(a.refreshToken, 'r');
  assert.equal(a.scope, 'a b');
  assert.deepEqual(a.account, { sub: 'u', email: 'e@x.test', workspaceId: 't1' });
  assert.equal(s.parseTokenResponse({ access_token: jwt, token_type: 'Bearer' }, now).accessExpiresAt, now + 120_000);
  const opaque = s.parseTokenResponse({ access_token: 'opaque', token_type: 'Bearer' }, now);
  assert.equal(opaque.accessExpiresAt, now + 5 * 60_000);
  assert.equal(opaque.scope, null);
  assert.deepEqual(opaque.account, {});
});

test('display claims are decoded defensively', () => {
  assert.deepEqual(s.decodeClaims('x.y'), {});
  assert.deepEqual(s.decodeClaims('a.!!!.c'), {});
  assert.deepEqual(s.decodeClaims(fakeJwt({ sub: 5, email: 'x'.repeat(300) })), {});
  assert.equal(s.decodeClaims(fakeJwt({ name: 'Conceição' })).name, 'Conceição');
});

test('scope needs confirmation when unknown or broader', () => {
  const read = s.NURIA_SCOPES_READ;
  assert.equal(s.scopeNeedsConfirm(null, read), true);
  assert.equal(s.scopeNeedsConfirm('nuria:read helpdesk:read', read), false);
  assert.equal(s.scopeNeedsConfirm('nuria:read helpdesk:write', read), true);
  assert.equal(s.scopeNeedsConfirm('', read), false);
});

test('token error classes: only JSON invalid_grant/invalid_client on 400/401 are fatal', () => {
  const J = 'application/json';
  const c = (o) => s.classifyTokenError(o, 0);
  assert.deepEqual(c({ status: 400, contentType: J, body: '{"error":"invalid_grant"}' }), { kind: 'dead', code: 'invalid_grant' });
  assert.deepEqual(c({ status: 401, contentType: 'application/json; charset=utf-8', body: '{"error":"invalid_grant"}' }), { kind: 'dead', code: 'invalid_grant' });
  assert.deepEqual(c({ status: 401, contentType: J, body: '{"error":"invalid_client"}' }), { kind: 'dead', code: 'client_rotated' });
  assert.deepEqual(c({ status: 400, contentType: 'text/html', body: '{"error":"invalid_grant"}' }), { kind: 'transient', code: 'not_json' });
  assert.deepEqual(c({ status: 400, contentType: J, body: '<html>' }), { kind: 'transient', code: 'not_json' });
  assert.deepEqual(c({ status: 401, contentType: 'text/html', body: '<html>' }), { kind: 'transient', code: 'not_json' });
  assert.deepEqual(c({ status: 400, contentType: J, body: '{"error":"invalid_request"}' }), { kind: 'transient', code: 'http' });
  assert.deepEqual(c({ status: 403, contentType: J, body: '{"error":"invalid_grant"}' }), { kind: 'transient', code: 'http' });
  assert.deepEqual(c({ status: 503 }), { kind: 'transient', code: 'server' });
  assert.deepEqual(c({ network: true }), { kind: 'transient', code: 'network' });
  assert.deepEqual(c({ status: 429, retryAfter: '7' }), { kind: 'transient', code: 'rate_limited', retryAfterMs: 7000 });
  assert.deepEqual(c({ status: 429, retryAfter: '100000' }), { kind: 'transient', code: 'rate_limited', retryAfterMs: 600_000 });
  assert.deepEqual(c({ status: 429 }), { kind: 'transient', code: 'rate_limited' });
  assert.deepEqual(s.classifyTokenError({ status: 429, retryAfter: new Date(30_000).toUTCString() }, 0), { kind: 'transient', code: 'rate_limited', retryAfterMs: 30_000 });
});

test('backoff steps 15 s → 30 s → 1 m → 2 m → 5 m max', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 50].map(s.backoffMs), [15_000, 30_000, 60_000, 120_000, 300_000, 300_000, 300_000]);
});

test('same account: unknown identity counts as different', () => {
  assert.equal(s.sameAccount({ sub: 'a' }, { sub: 'a' }), true);
  assert.equal(s.sameAccount({ sub: 'a', workspaceId: 'w1' }, { sub: 'a', workspaceId: 'w2' }), false);
  assert.equal(s.sameAccount({}, {}), false);
  assert.equal(s.sameAccount({ email: 'x' }, { email: 'x' }), false);
  assert.equal(s.sameAccount(undefined, { sub: 'a' }), false);
});

test('client usable: same issuer, not stale, under 30 days', () => {
  const now = 10 * s.NURIA_DCR_MAX_AGE_MS;
  const rec = { v: 1, issuer: 'i', clientId: 'c', registeredPort: 1, registeredAt: now - 1000 };
  assert.equal(s.clientUsable(rec, 'i', now), true);
  assert.equal(s.clientUsable({ ...rec, stale: true }, 'i', now), false);
  assert.equal(s.clientUsable(rec, 'other', now), false);
  assert.equal(s.clientUsable({ ...rec, registeredAt: now - s.NURIA_DCR_MAX_AGE_MS }, 'i', now), false);
  assert.equal(s.clientUsable({ ...rec, registeredAt: now + 10_000 }, 'i', now), false);
  assert.equal(s.clientUsable(null, 'i', now), false);
});

// ─── Store health ───────────────────────────────────────────────────────────

test('store health: basic_text/unknown on Linux, no encryption, or an unreadable file ⇒ memory only', () => {
  const ok = { platform: 'darwin', backend: null, encryptionAvailable: true, fileState: 'ok' };
  assert.deepEqual(s.storeHealth(ok), { persist: true });
  assert.deepEqual(s.storeHealth({ ...ok, fileState: 'none' }), { persist: true });
  assert.deepEqual(s.storeHealth({ ...ok, platform: 'linux', backend: 'gnome_libsecret' }), { persist: true });
  assert.deepEqual(s.storeHealth({ ...ok, platform: 'linux', backend: 'basic_text' }), { persist: false, warning: 'noKeychain' });
  assert.deepEqual(s.storeHealth({ ...ok, platform: 'linux', backend: 'unknown' }), { persist: false, warning: 'noKeychain' });
  assert.deepEqual(s.storeHealth({ ...ok, encryptionAvailable: false }), { persist: false, warning: 'noKeychain' });
  assert.deepEqual(s.storeHealth({ ...ok, fileState: 'unreadable' }), { persist: false, warning: 'keychainUnreadable' });
});

// ─── IPC ────────────────────────────────────────────────────────────────────

test('app page URL: the dev server origin in dev, the bundled index.html otherwise', () => {
  assert.equal(s.isAppPageUrl('http://localhost:5173/#/x', 'http://localhost:5173'), true);
  assert.equal(s.isAppPageUrl('http://localhost:5174/', 'http://localhost:5173'), false);
  assert.equal(s.isAppPageUrl('file:///Applications/X.app/Contents/Resources/app.asar/out/renderer/index.html', null), true);
  assert.equal(s.isAppPageUrl('https://evil.example/renderer/index.html', null), false);
  assert.equal(s.isAppPageUrl('file:///tmp/evil.html', null), false);
  assert.equal(s.isAppPageUrl(undefined, null), false);
});

function fakeIpc() {
  const handlers = new Map();
  return { handlers, handle: (ch, fn) => handlers.set(ch, fn), call: (ch, evt, ...a) => handlers.get(ch)(evt, ...a) };
}

test('every nuriaAuth:* handler refuses an untrusted sender and does nothing', async () => {
  const calls = [];
  const auth = new Proxy({}, { get: (_, k) => (...a) => { calls.push([k, ...a]); return { ok: true }; } });
  const ipc = fakeIpc();
  const clip = [];
  registerNuriaAuthIpc(ipc, { auth, isTrustedSender: (e) => e.trusted === true, writeClipboard: (t) => clip.push(t), openExternal: (u) => calls.push(['open', u]) });
  assert.deepEqual([...ipc.handlers.keys()].sort(), [...NURIA_IPC_CHANNELS].sort());
  for (const ch of NURIA_IPC_CHANNELS) {
    const r = await ipc.call(ch, { trusted: false }, { lang: 'en' });
    assert.ok(r === null || (r.ok === false && r.error === 'forbidden'), ch);
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(clip, []);
});

test('trusted IPC: language coerced to the enum; signup opens the fixed URL; copyLink writes the clipboard in main', async () => {
  const calls = [];
  const auth = {
    signIn: (l) => { calls.push(['signIn', l]); return { ok: true }; },
    retryFresh: (l) => { calls.push(['retryFresh', l]); return { ok: true }; },
    authorizeUrl: () => 'https://mcp.nuria.run/oauth/authorize?x=1',
    getState: () => ({ status: 'signedOut', phase: 'idle' })
  };
  const ipc = fakeIpc();
  const clip = [];
  const opened = [];
  registerNuriaAuthIpc(ipc, { auth, isTrustedSender: () => true, writeClipboard: (t) => clip.push(t), openExternal: (u) => opened.push(u) });
  await ipc.call('nuriaAuth:signIn', {}, { lang: 'es' });
  await ipc.call('nuriaAuth:signIn', {}, { lang: 'https://evil' });
  await ipc.call('nuriaAuth:retryFresh', {}, 'en');
  assert.deepEqual(calls, [['signIn', 'es'], ['signIn', 'pt-BR'], ['retryFresh', 'pt-BR']]);
  assert.deepEqual(await ipc.call('nuriaAuth:copyLink', {}), { ok: true });
  assert.deepEqual(clip, ['https://mcp.nuria.run/oauth/authorize?x=1']);
  await ipc.call('nuriaAuth:openSignup', {}, 'https://evil.example');
  assert.deepEqual(opened, [s.NURIA_SIGNUP_URL]);
});

// ─── i18n ───────────────────────────────────────────────────────────────────

test('nuriaAuth strings exist with the same keys in pt-BR, en and es; pt-BR keeps its accents', () => {
  const dir = path.join(__dirname, '..', 'src/renderer/src/i18n/locales');
  const load = (l) => JSON.parse(fs.readFileSync(path.join(dir, `${l}.json`), 'utf8')).nuriaAuth;
  const keys = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (v && typeof v === 'object' ? keys(v, `${p}${k}.`) : [`${p}${k}`])).sort();
  const pt = load('pt-BR');
  const en = load('en');
  const es = load('es');
  assert.deepEqual(keys(en), keys(pt));
  assert.deepEqual(keys(es), keys(pt));
  for (const l of [pt, en, es]) for (const k of keys(l)) assert.ok(k.split('.').reduce((o, x) => o[x], l).trim().length > 0, k);
  // Every page string the main process renders, and every error code the core emits.
  for (const k of ['successTitle', 'successBody', 'badRequestTitle', 'badRequestBody', 'deniedTitle', 'deniedBody', 'failedTitle', 'failedBody']) assert.ok(pt.page[k], k);
  for (const k of ['timeout', 'network', 'denied', 'expiredCode', 'clientRejected', 'issMismatch', 'badResponse', 'cancelled', 'unknown', 'noKeychain', 'keychainUnreadable']) assert.ok(pt.error[k], k);
  assert.match(pt.page.badRequestTitle, /inválido/);
  assert.match(pt.error.network, /Não foi possível/);
  assert.match(pt.error.noKeychain, /não ficará/);
});

test('main\'s own words before any window: the remembered language, else the OS locale family, else pt-BR', () => {
  assert.equal(s.nuriaLangFromLocale('es', 'en-US'), 'es');
  assert.equal(s.nuriaLangFromLocale(undefined, 'en-GB'), 'en');
  assert.equal(s.nuriaLangFromLocale(undefined, 'es-419'), 'es');
  assert.equal(s.nuriaLangFromLocale(undefined, 'pt-PT'), 'pt-BR');
  assert.equal(s.nuriaLangFromLocale('klingon', 'de-DE'), 'pt-BR');
  const host = fs.readFileSync(path.join(__dirname, '..', 'src/main/nuriaAuthHost.ts'), 'utf8');
  assert.match(host, /export function nuriaPausedNotice\(lang: NuriaLang = nuriaNoticeLang\(\)\)/);
  assert.match(host, /onLang: rememberLang/);
  const idx = fs.readFileSync(path.join(__dirname, '..', 'src/main/index.ts'), 'utf8');
  assert.match(idx, /const n = nuriaPausedNotice\(\);/);
});

test('IPC passes the language the renderer gave (signIn, retryFresh, signOut) to onLang, coerced', async () => {
  const handlers = new Map();
  const langs = [];
  registerNuriaAuthIpc({ handle: (ch, fn) => handlers.set(ch, fn) }, {
    auth: { getState: () => ({}), signIn: () => ({ ok: true }), retryFresh: () => ({ ok: true }), reopen() {}, authorizeUrl: () => null, cancel() {} },
    isTrustedSender: (e) => e.trusted === true,
    writeClipboard() {}, openExternal() {},
    signOut: async () => ({ ok: true }),
    onLang: (l) => langs.push(l)
  });
  await handlers.get('nuriaAuth:signIn')({ trusted: false }, { lang: 'es' });
  await handlers.get('nuriaAuth:signIn')({ trusted: true }, { lang: 'es' });
  await handlers.get('nuriaAuth:retryFresh')({ trusted: true }, { lang: 'en' });
  await handlers.get('nuriaAuth:signOut')({ trusted: true }, { lang: '../x' });
  assert.deepEqual(langs, ['es', 'en', 'pt-BR']);
});

test('the broker route gate: the catalog grant always; without a live session the token step answers', () => {
  const live = { status: 'signedIn', mcpAllowed: true, scope: 'nuria:read' };
  assert.equal(s.mcpRouteAllows(live, true), true);
  assert.equal(s.mcpRouteAllows(live, false), false);
  assert.equal(s.mcpRouteAllows({ ...live, mcpAllowed: false }, true), false);
  assert.equal(s.mcpRouteAllows({ ...live, scope: null }, true), false);
  assert.equal(s.mcpRouteAllows({ status: 'signedOut', reason: 'expired' }, true), true, 'reaches nuria_reauth_required');
  assert.equal(s.mcpRouteAllows({ status: 'signedOut' }, true), true, 'reaches nuria_signed_out');
  assert.equal(s.mcpRouteAllows({ status: 'signedOut' }, false), false);
});

test('the sign-out confirmation is the async sheet: main is never frozen while it is open', () => {
  const host = fs.readFileSync(path.join(__dirname, '..', 'src/main/nuriaAuthHost.ts'), 'utf8');
  assert.doesNotMatch(host, /showMessageBoxSync/);
  assert.match(host, /await dialog\.showMessageBox\(win, opts\)/);
  const so = fs.readFileSync(path.join(__dirname, '..', 'src/main/nuriaSignOut.ts'), 'utf8');
  assert.match(so, /if \(!\(await d\.confirm\(\)\)\) return \{ ok: false, error: 'cancelled' \};/);
});

test('error codes: a Nuria server error has its own words, not "check your connection"', () => {
  for (const l of ['pt-BR', 'en', 'es']) {
    const j = JSON.parse(fs.readFileSync(path.join(__dirname, '..', `src/renderer/src/i18n/locales/${l}.json`), 'utf8')).nuriaAuth.error;
    assert.ok(j.server && j.server !== j.network, l);
  }
  const pt = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/i18n/locales/pt-BR.json'), 'utf8')).nuriaAuth;
  assert.equal(pt.error.server, 'A Nuria não respondeu como esperado. Tente de novo em instantes.');
  // Shown only after a copy: plain, not conditional.
  assert.equal(pt.door.copyLinkHint, 'Abra o link em um navegador neste computador.');
  const { telemetryFor } = loadTs('src/main/nuriaTelemetry.ts');
  assert.deepEqual(telemetryFor('login_failed:server'), { event: 'nuria_login_failed', props: { code: 'server' } });
});
