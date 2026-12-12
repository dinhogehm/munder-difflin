'use strict';
// "Entrar com a Nuria": the per-install client (dynamic registration) and when it is registered again.
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const { startFakeAs } = require('./helpers/nuria-fake-as.cjs');
const { harness, memorySecrets, until, shared } = require('./helpers/nuria-harness.cjs');

let as;
test.beforeEach(async () => { as = await startFakeAs(); });
test.afterEach(async () => { await as.close(); });

const portOf = (url) => Number(new URL(new URL(url).searchParams.get('redirect_uri')).port);

test('registers once, stores the client sealed, and reuses it (same port) on the next sign-in', async () => {
  const secrets = memorySecrets();
  const h = harness(as, { secrets });
  assert.deepEqual(await h.auth.signIn('en'), { ok: true });
  assert.equal(as.count('/oauth/register'), 1);
  const reg = as.registerBodies[0];
  assert.equal(reg.token_endpoint_auth_method, 'none');
  assert.deepEqual(reg.grant_types, ['authorization_code', 'refresh_token']);
  assert.deepEqual(reg.response_types, ['code']);
  assert.equal(reg.redirect_uris.length, 1);
  assert.match(reg.redirect_uris[0], /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
  const client = h.client();
  assert.equal(client.issuer, as.issuer);
  assert.equal(client.registeredPort, portOf(h.opened[0]));

  await h.auth.signOut();
  // A new process: reads the client from the store.
  const h2 = harness(as, { secrets });
  h2.auth.init();
  assert.deepEqual(await h2.auth.signIn('en'), { ok: true });
  assert.equal(as.count('/oauth/register'), 1, 'no second registration');
  assert.equal(portOf(h2.opened[0]), client.registeredPort);
  assert.equal(new URL(h2.opened[0]).searchParams.get('client_id'), client.clientId);
});

test('registers again when the registered port is busy', async () => {
  const secrets = memorySecrets();
  const h = harness(as, { secrets });
  await h.auth.signIn('en');
  await h.auth.signOut();
  const busyPort = h.client().registeredPort;
  const squatter = net.createServer();
  await new Promise((ok) => squatter.listen(busyPort, '127.0.0.1', ok));
  try {
    const h2 = harness(as, { secrets });
    assert.deepEqual(await h2.auth.signIn('en'), { ok: true });
    assert.equal(as.count('/oauth/register'), 2);
    assert.notEqual(portOf(h2.opened[0]), busyPort);
    assert.equal(h2.client().registeredPort, portOf(h2.opened[0]));
    assert.ok(h2.logs.includes('client_port_busy'));
  } finally {
    squatter.close();
  }
});

test('registers again when the record is older than 30 days', async () => {
  const secrets = memorySecrets();
  const h = harness(as, { secrets });
  await h.auth.signIn('en');
  await h.auth.signOut();
  const rec = h.client();
  rec.registeredAt = Date.now() - shared.NURIA_DCR_MAX_AGE_MS - 1000;
  secrets.map.set(shared.NURIA_CLIENT_REF, JSON.stringify(rec));
  const h2 = harness(as, { secrets });
  await h2.auth.signIn('en');
  assert.equal(as.count('/oauth/register'), 2);
});

test('invalid_client at the exchange marks the client stale; the next sign-in registers again', async () => {
  const secrets = memorySecrets();
  const h = harness(as, { secrets });
  as.failNext('token', 'invalid_client');
  assert.deepEqual(await h.auth.signIn('en'), { ok: false, error: 'clientRejected' });
  assert.equal(h.client().stale, true);
  assert.deepEqual(await h.auth.signIn('en'), { ok: true });
  assert.equal(as.count('/oauth/register'), 2);
});

test('"Tentar de novo" (retryFresh) forces a new registration on a new port', async () => {
  const secrets = memorySecrets();
  const h = harness(as, { secrets, browser: 'manual' });
  const first = h.auth.signIn('en');
  await until(() => h.opened.length === 1);
  const fresh = h.auth.retryFresh('en');
  assert.deepEqual(await first, { ok: false, error: 'cancelled' });
  await until(() => h.opened.length === 2);
  assert.equal(as.count('/oauth/register'), 2);
  assert.notEqual(new URL(h.opened[1]).searchParams.get('client_id'), new URL(h.opened[0]).searchParams.get('client_id'));
  assert.equal((await h.browse()).status, 200);
  assert.deepEqual(await fresh, { ok: true });
});

test('a registration the server refuses is clientRejected; a 5xx or 429 is server (not the person\'s network); no answer is network', async () => {
  const h = harness(as);
  as.failNext('register', 'html');
  assert.deepEqual(await h.auth.signIn('en'), { ok: false, error: 'clientRejected' });
  as.failNext('register', '500');
  assert.deepEqual(await h.auth.signIn('en'), { ok: false, error: 'server' });
  as.failNext('register', '429');
  assert.deepEqual(await h.auth.signIn('en'), { ok: false, error: 'server' });
  // Nothing answers at all: that one is the network.
  await as.close();
  assert.deepEqual(await h.auth.signIn('en'), { ok: false, error: 'network' });
});

test('with a client ID metadata document URL, registration is skipped', async () => {
  const cimd = `${as.issuer}/clients/nuria-agents.json`;
  as.clients.set(cimd, { redirectUris: [] });
  const h = harness(as, { browser: 'manual', deps: { clientIdUrl: cimd } });
  const p = h.auth.signIn('en');
  await until(() => h.opened.length === 1);
  assert.equal(new URL(h.opened[0]).searchParams.get('client_id'), cimd);
  assert.equal(as.count('/oauth/register'), 0);
  h.auth.cancel();
  await p;
});

test('memory-only store: the client is kept for the run, never written', async () => {
  const secrets = memorySecrets();
  const h = harness(as, { secrets, storeHealth: () => ({ persist: false, warning: 'noKeychain' }) });
  await h.auth.signIn('en');
  await h.auth.signIn('en');
  assert.equal(as.count('/oauth/register'), 1);
  assert.equal(secrets.writes.length, 0);
});
