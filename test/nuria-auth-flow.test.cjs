'use strict';
// "Entrar com a Nuria": the loopback sign-in flow against a LOCAL fake AS.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { createHash } = require('node:crypto');
const { startFakeAs } = require('./helpers/nuria-fake-as.cjs');
const { harness, until, shared } = require('./helpers/nuria-harness.cjs');

const b64url = (b) => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const READ = shared.NURIA_SCOPES_READ.join(' ');

let as;
test.beforeEach(async () => { as = await startFakeAs(); });
test.afterEach(async () => { await as.close(); });

test('happy path: register, authorize, exchange; the session is sealed and the state has no token', async () => {
  const h = harness(as);
  const r = await h.auth.signIn('pt-BR');
  assert.deepEqual(r, { ok: true });

  const url = new URL(h.opened[0]);
  assert.equal(url.origin + url.pathname, `${as.issuer}/oauth/authorize`);
  assert.equal(url.searchParams.get('response_type'), 'code');
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(url.searchParams.get('scope'), READ);
  assert.equal(url.searchParams.get('resource'), `${as.issuer}/mcp`);
  assert.match(url.searchParams.get('state'), /^[A-Za-z0-9_-]{22}$/);
  assert.match(url.searchParams.get('redirect_uri'), /^http:\/\/127\.0\.0\.1:\d+\/callback$/);

  // Exchange body: exactly these fields, verifier matching the challenge.
  const ex = as.tokenBodies[0];
  assert.deepEqual(Object.keys(ex).sort(), ['client_id', 'code', 'code_verifier', 'grant_type', 'redirect_uri', 'resource']);
  assert.equal(ex.grant_type, 'authorization_code');
  assert.equal(ex.redirect_uri, url.searchParams.get('redirect_uri'));
  assert.equal(ex.resource, `${as.issuer}/mcp`);
  assert.equal(b64url(createHash('sha256').update(ex.code_verifier).digest()), url.searchParams.get('code_challenge'));

  const rec = h.session();
  assert.equal(rec.v, 1);
  assert.equal(rec.issuer, as.issuer);
  assert.equal(rec.scope, READ);
  assert.equal(rec.mcpAllowed, false);
  assert.ok(rec.refreshToken.startsWith('rt-'));
  assert.equal(rec.account.sub, 'user-1');
  assert.equal(rec.account.workspaceId, 'ws-1');

  const st = h.auth.getState();
  assert.equal(st.status, 'signedIn');
  assert.equal(st.scopeNeedsConfirm, false);
  const all = JSON.stringify(h.states);
  assert.ok(!all.includes(rec.accessToken) && !all.includes(rec.refreshToken), 'no token in any emitted state');
  assert.ok(!/eyJ|rt-|code-/.test(all));

  const page = await h.lastPage();
  assert.equal(page.status, 200);
  assert.match(page.text, /Pronto!/);
  assert.match(page.text, /lang="pt-BR"/);
});

test('the result page follows the language passed by the renderer', async () => {
  const h = harness(as);
  assert.deepEqual(await h.auth.signIn('es'), { ok: true });
  assert.match((await h.lastPage()).text, /¡Listo!/);
});

test('a callback with the wrong state gets 400 and the wait goes on; the real one still works', async () => {
  const h = harness(as, { browser: 'manual' });
  const pending = h.auth.signIn('en');
  await until(() => h.opened.length === 1);
  const forged = await h.browse(undefined, { mutate: (loc) => { loc.searchParams.set('state', 'forged-state-forged-st'); return loc; } });
  assert.equal(forged.status, 400);
  assert.equal(h.auth.getState().phase, 'waiting');
  const real = await h.browse();
  assert.equal(real.status, 200);
  assert.deepEqual(await pending, { ok: true });
});

test('a wrong iss ends the attempt without trading the code', async () => {
  as.opts.issOverride = 'https://evil.example';
  const h = harness(as);
  assert.deepEqual(await h.auth.signIn('en'), { ok: false, error: 'issMismatch' });
  assert.equal(as.tokenBodies.length, 0);
  assert.equal(h.session(), null);
  assert.equal(h.auth.getState().error, 'issMismatch');
});

test('a missing iss is refused too', async () => {
  as.opts.omitIss = true;
  const h = harness(as);
  assert.deepEqual(await h.auth.signIn('en'), { ok: false, error: 'issMismatch' });
  assert.equal(as.tokenBodies.length, 0);
});

test('access_denied goes back to idle with "denied"', async () => {
  as.opts.denyAuthorize = true;
  const h = harness(as);
  assert.deepEqual(await h.auth.signIn('pt-BR'), { ok: false, error: 'denied' });
  const st = h.auth.getState();
  assert.equal(st.phase, 'idle');
  assert.equal(st.error, 'denied');
  assert.match((await h.lastPage()).text, /Login cancelado/);
});

test('the wait times out', async () => {
  const h = harness(as, { browser: 'manual', deps: { waitMs: 150 } });
  assert.deepEqual(await h.auth.signIn('en'), { ok: false, error: 'timeout' });
  assert.equal(h.auth.getState().phase, 'error');
});

test('waiting state carries the 10-minute window', async () => {
  const h = harness(as, { browser: 'manual' });
  const p = h.auth.signIn('en');
  await until(() => h.auth.getState().phase === 'waiting');
  const st = h.auth.getState();
  assert.equal(st.waitEndsAt - st.waitingSince, shared.NURIA_OAUTH_WAIT_MS);
  h.auth.cancel();
  await p;
});

test('cancel closes the listener and returns to idle', async () => {
  const h = harness(as, { browser: 'manual' });
  const p = h.auth.signIn('en');
  await until(() => h.opened.length === 1);
  const port = Number(new URL(new URL(h.opened[0]).searchParams.get('redirect_uri')).port);
  h.auth.cancel();
  assert.deepEqual(await p, { ok: false, error: 'cancelled' });
  assert.equal(h.auth.getState().phase, 'idle');
  await assert.rejects(fetch(`http://127.0.0.1:${port}/callback`));
});

test('a second signIn cancels the first', async () => {
  const h = harness(as, { browser: 'manual' });
  const first = h.auth.signIn('en');
  await until(() => h.opened.length === 1);
  const second = h.auth.signIn('en');
  assert.deepEqual(await first, { ok: false, error: 'cancelled' });
  await until(() => h.opened.length === 2);
  assert.equal((await h.browse()).status, 200);
  assert.deepEqual(await second, { ok: true });
});

test('"Abrir de novo" reopens the same address; "Copiar link" gives it to main', async () => {
  const h = harness(as, { browser: 'manual' });
  const p = h.auth.signIn('en');
  await until(() => h.opened.length === 1);
  assert.deepEqual(h.auth.reopen(), { ok: true });
  assert.equal(h.opened[1], h.opened[0]);
  assert.equal(h.auth.authorizeUrl(), h.opened[0]);
  await h.browse();
  await p;
  assert.equal(h.auth.authorizeUrl(), null);
  assert.deepEqual(h.auth.reopen(), { ok: false });
});

test('listener: 127.0.0.1 only, exact path, GET only, exact Host; closes after the code', async () => {
  const h = harness(as, { browser: 'manual' });
  const p = h.auth.signIn('en');
  await until(() => h.opened.length === 1);
  const port = Number(new URL(new URL(h.opened[0]).searchParams.get('redirect_uri')).port);
  const base = `http://127.0.0.1:${port}`;

  assert.equal((await fetch(`${base}/`)).status, 404);
  assert.equal((await fetch(`${base}/favicon.ico`)).status, 404);
  assert.equal((await fetch(`${base}/callback/`)).status, 404);
  assert.equal((await fetch(`${base}/callback`, { method: 'POST' })).status, 404);
  // DNS rebinding: a Host other than 127.0.0.1:<port>.
  const rebinding = await new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(`GET /callback?state=x HTTP/1.1\r\nHost: evil.example:${port}\r\nConnection: close\r\n\r\n`));
    let d = ''; s.on('data', (c) => { d += c; }); s.on('end', () => resolve(d));
  });
  assert.match(rebinding, /^HTTP\/1\.1 404/);
  // Not on ::1 / other interfaces.
  await assert.rejects(new Promise((ok, no) => { const s = net.connect(port, '::1', () => { s.destroy(); ok(); }); s.on('error', no); }));

  const done = await h.browse();
  assert.equal(done.status, 200);
  assert.equal((await done).status, 200);
  assert.deepEqual(await p, { ok: true });
  await assert.rejects(fetch(`${base}/callback?code=again`));
});

test('the code is used once: a replay of the same callback never reaches the token endpoint', async () => {
  const h = harness(as, { browser: 'manual' });
  const p = h.auth.signIn('en');
  await until(() => h.opened.length === 1);
  const first = await h.browse();
  await p;
  await assert.rejects(fetch(first.location));
  assert.equal(as.tokenBodies.length, 1);
});

test('missing scope in the token response is recorded as unknown (null) and needs confirmation', async () => {
  as.opts.scopeMode = 'omit';
  const h = harness(as);
  await h.auth.signIn('en');
  assert.equal(h.session().scope, null);
  const st = h.auth.getState();
  assert.equal(st.scope, null);
  assert.equal(st.scopeNeedsConfirm, true);
});

test('a broader grant than asked keeps the MCP off until confirmed', async () => {
  as.opts.scopeMode = 'broader';
  const h = harness(as);
  await h.auth.signIn('en');
  const st = h.auth.getState();
  assert.equal(st.scopeNeedsConfirm, true);
  assert.equal(st.mcpAllowed, false);
});

test('invalid_grant at the exchange says the code expired', async () => {
  as.failNext('token', 'invalid_grant');
  const h = harness(as);
  assert.deepEqual(await h.auth.signIn('en'), { ok: false, error: 'expiredCode' });
  assert.equal(h.session(), null);
});

test('5xx or a proxy page at the exchange is a server/bad-response error, not a crash (and never blamed on the network)', async () => {
  as.failNext('token', '500');
  const h = harness(as);
  assert.deepEqual(await h.auth.signIn('en'), { ok: false, error: 'server' });
  as.failNext('token', '429');
  assert.deepEqual(await h.auth.signIn('en'), { ok: false, error: 'server' });
  as.failNext('token', 'html');
  assert.deepEqual(await h.auth.signIn('en'), { ok: false, error: 'badResponse' });
});

test('discovery with a different issuer is refused (mix-up)', async () => {
  as.opts.metadataIssuer = 'https://mcp.nuria.run';
  const h = harness(as);
  assert.deepEqual(await h.auth.signIn('en'), { ok: false, error: 'badResponse' });
  assert.equal(h.opened.length, 0);
});

test('discovery down falls back to the built-in endpoints', async () => {
  as.failNext('metadata', '500');
  const h = harness(as);
  assert.deepEqual(await h.auth.signIn('en'), { ok: true });
});

test('dev print mode logs the address instead of opening the browser', async () => {
  const printed = [];
  const h = harness(as, { deps: { printAuthorizeUrl: true, print: (l) => printed.push(l) } });
  const p = h.auth.signIn('en');
  await until(() => printed.length === 1);
  assert.equal(h.opened.length, 0);
  const url = printed[0].match(/(http:\/\/\S+)/)[1];
  assert.equal((await h.browse(url)).status, 200);
  assert.deepEqual(await p, { ok: true });
});

test('onSignedIn brings the window to the front after a sign-in', async () => {
  let focused = 0;
  const h = harness(as, { deps: { onSignedIn: () => { focused++; } } });
  await h.auth.signIn('en');
  assert.equal(focused, 1);
});

test('the result page carries the Nuria mark (inlined) and the red accent, loads nothing, has no link', async () => {
  // Fetch the callback directly to see the headers too.
  const h = harness(as, { browser: 'manual' });
  const pending = h.auth.signIn('en');
  await until(() => h.opened.length === 1);
  const r = await fetch(h.opened[0], { redirect: 'manual' });
  const page = await fetch(r.headers.get('location'));
  const text = await page.text();
  assert.equal(page.status, 200);
  assert.match(text, /<img src="data:image\/png;base64,[A-Za-z0-9+/=]+" alt="Nuria">/);
  assert.match(text, /#D9133A/);
  assert.doesNotMatch(text, /<a |href=|<script|https?:\/\//);
  assert.equal(page.headers.get('cache-control'), 'no-store');
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'; img-src data:; style-src 'unsafe-inline'/);
  assert.deepEqual(await pending, { ok: true });
});
