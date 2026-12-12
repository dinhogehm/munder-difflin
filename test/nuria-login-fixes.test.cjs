'use strict';
// "Entrar com a Nuria", review round 3: the order of emits around a sign-out
// and an account switch, revocation of a replaced session, which client a
// dead session marks stale, and the `online` nudge. Everything runs against
// the local fake authorization server (test/helpers/nuria-fake-as.cjs).
const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');
const { startFakeAs, browse } = require('./helpers/nuria-fake-as.cjs');
const { harness, memorySecrets, until, shared } = require('./helpers/nuria-harness.cjs');

const { createMainSessionLink, createNuriaGate } = loadTs('src/main/nuriaGate.ts');
const { registerNuriaAuthIpc, NURIA_IPC_CHANNELS } = loadTs('src/main/nuriaAuthIpc.ts');

let as;
test.beforeEach(async () => { as = await startFakeAs(); });
test.afterEach(async () => { await as.close(); });

const ACCOUNT_B = { sub: 'user-2', email: 'outra@example.test', name: 'Outra Pessoa', workspace_id: 'ws-2' };

/**
 * A start whose stored session died before the shell appeared: the store
 * still names account A, no session is live. The host's link (gate, beacon,
 * windows) is wired to the core's emits, and a hive start waits in the gate.
 */
async function doorWithDeadSession() {
  const secrets = memorySecrets();
  const first = harness(as, { secrets });
  assert.deepEqual(await first.auth.signIn('en'), { ok: true });
  first.auth.dispose();
  secrets.map.delete(shared.NURIA_SESSION_REF);

  const beacon = [];
  const broadcasts = [];
  let h = null;
  const link = createMainSessionLink({
    isSignedIn: () => h?.auth.isSignedIn() ?? false,
    beacon: { update: (v) => { beacon.push(v); } },
    broadcast: (s) => broadcasts.push(s)
  });
  h = harness(as, { secrets, deps: { emit: (s) => link.onState(s) } });
  h.auth.init();
  link.afterInit();
  const started = [];
  assert.equal(link.gate.whenReady('hive', () => started.push('hive')), 'queued');
  assert.equal(link.gate.whenReady('webhook', () => started.push('webhook')), 'queued');
  as.opts.account = ACCOUNT_B;
  assert.deepEqual(await h.auth.signIn('en'), { ok: true });
  assert.ok(h.auth.getState().mismatch, 'a different account is held for the person');
  assert.deepEqual(started, [], 'nothing started while the choice is open');
  return { h, link, beacon, broadcasts, started };
}

test('mismatch at the door → "Usar B e reiniciar": no pending start runs, the beacon never says signed in', async () => {
  const { h, link, beacon, broadcasts, started } = await doorWithDeadSession();
  try {
    const beaconBefore = beacon.length;
    const broadcastsBefore = broadcasts.length;
    // The host's switch: shut the gate first, then save B.
    link.beginRelaunch();
    assert.deepEqual(h.auth.resolveMismatch('useNew'), { ok: true });
    await h.auth.settleRevocations();
    assert.equal(h.auth.isSignedIn(), true, 'B is saved for the relaunch');
    assert.ok(h.session(), 'B is sealed');
    assert.deepEqual(started, [], 'no hive, no Slack, no webhook tunnel on a path that relaunches');
    assert.deepEqual(link.gate.pendingKeys(), [], 'and nothing is left to start later in this run');
    assert.equal(link.gate.isReady(), false, 'every start guard refuses until the relaunch');
    assert.deepEqual(beacon.slice(beaconBefore), [], 'floors never see a signed-in flicker');
    assert.equal(broadcasts.length, broadcastsBefore, 'no state goes to the windows');
  } finally {
    h.auth.dispose();
  }
});

test('control: the same switch without beginRelaunch would run every pending start (what the link prevents)', async () => {
  const { h, link, started } = await doorWithDeadSession();
  try {
    h.auth.resolveMismatch('useNew');
    await h.auth.settleRevocations();
    assert.deepEqual(started, ['hive', 'webhook']);
    assert.equal(link.gate.isReady(), true);
  } finally {
    h.auth.dispose();
  }
});

test('sign-out with a sign-in attempt running: every emit already says signed out, the gate cannot latch again', async () => {
  let n = 0;
  const h = harness(as, { browser: (url) => { if (n++ === 0) void browse(url); } });
  try {
    assert.deepEqual(await h.auth.signIn('en'), { ok: true });
    const gate = createNuriaGate({ source: () => h.auth.isSignedIn() });
    assert.equal(gate.isReady(), true);
    // A second attempt, left waiting in the browser.
    const second = h.auth.signIn('en');
    await until(() => h.auth.getState().phase === 'waiting');
    const from = h.states.length;
    // The host's old order: reset the gate, then the core signs out. Each emit
    // re-reads the gate, as the host's emit handler does.
    gate.reset();
    const seen = [];
    const origPush = h.states.push.bind(h.states);
    h.states.push = (s) => { seen.push({ status: s.status, ready: gate.isReady() }); return origPush(s); };
    await h.auth.signOut();
    assert.deepEqual(await second, { ok: false, error: 'cancelled' });
    assert.ok(h.states.length > from, 'the cancel and the sign-out emitted');
    assert.ok(seen.length > 0);
    for (const s of seen) {
      assert.equal(s.status, 'signedOut', 'no emit carries the session being wiped');
      assert.equal(s.ready, false, 'the gate never latches again during the sign-out');
    }
    assert.equal(gate.isReady(), false);
  } finally {
    h.auth.dispose();
  }
});

test('the same account signing in over a live session: the replaced refresh token is revoked', async () => {
  const h = harness(as);
  try {
    assert.deepEqual(await h.auth.signIn('en'), { ok: true });
    const old = h.session().refreshToken;
    assert.ok(old);
    assert.deepEqual(await h.auth.signIn('en'), { ok: true });
    await h.auth.settleRevocations();
    const now = h.session().refreshToken;
    assert.notEqual(now, old);
    assert.ok(as.revoked.some((p) => p.token === old && p.token_type_hint === 'refresh_token'), 'old refresh token revoked');
    assert.ok(!as.revoked.some((p) => p.token === now), 'the new one is kept');
    assert.equal(h.auth.getState().mismatch, undefined);
  } finally {
    h.auth.dispose();
  }
});

/** Signed in, then the refresh is forced (the token is near expiry). */
function refreshSoon(h, setSkew) {
  setSkew((as.opts.expiresIn - 30) * 1000);
  return h.auth.getAccessToken();
}

test('invalid_client on refresh marks stale only the client the session belongs to', async () => {
  let skew = 0;
  const h = harness(as, { browser: 'manual', deps: { now: () => Date.now() + skew } });
  try {
    const p = h.auth.signIn('en');
    await until(() => h.opened.length === 1);
    await h.browse();
    assert.deepEqual(await p, { ok: true });
    const sessionClient = h.session().clientId;
    // A later "Tentar de novo" registered a newer client, then was cancelled.
    const fresh = h.auth.retryFresh('en');
    await until(() => h.auth.getState().phase === 'waiting');
    h.auth.cancel();
    await fresh;
    const newer = h.client();
    assert.notEqual(newer.clientId, sessionClient);
    assert.ok(!newer.stale);
    as.failNext('token', 'invalid_client');
    await refreshSoon(h, (v) => { skew = v; });
    assert.equal(h.auth.isSignedIn(), false);
    assert.equal(h.client().clientId, newer.clientId);
    assert.ok(!h.client().stale, 'a valid newer registration is not thrown away');
  } finally {
    h.auth.dispose();
  }
});

test('a session the server ends (invalid_grant) marks its own client stale: the next sign-in registers again', async () => {
  let skew = 0;
  const h = harness(as, { deps: { now: () => Date.now() + skew } });
  try {
    assert.deepEqual(await h.auth.signIn('en'), { ok: true });
    const first = h.client().clientId;
    as.failNext('token', 'invalid_grant');
    await refreshSoon(h, (v) => { skew = v; });
    skew = 0;
    const s = h.auth.getState();
    assert.equal(s.reason, 'expired');
    assert.equal(h.client().stale, true);
    // Settings → Conta Nuria can say whose session ended (display claims only).
    assert.equal(s.previousAccount.email, 'person@example.test');
    assert.ok(!JSON.stringify(s).includes('eyJ'), 'no token in the public state');
    assert.deepEqual(await h.auth.signIn('en'), { ok: true });
    assert.notEqual(h.client().clientId, first, 'registered again, no "bad client" page');
    assert.equal(h.auth.getState().previousAccount, undefined);
  } finally {
    h.auth.dispose();
  }
});

test('nuriaAuth:online is sender-checked, takes no argument and nudges the refresh', async () => {
  assert.ok(NURIA_IPC_CHANNELS.includes('nuriaAuth:online'));
  const handlers = new Map();
  let nudges = 0;
  registerNuriaAuthIpc({ handle: (ch, fn) => handlers.set(ch, fn) }, {
    auth: { getState: () => ({ status: 'signedIn', phase: 'idle' }) },
    isTrustedSender: (e) => e.trusted === true,
    writeClipboard: () => undefined,
    openExternal: () => undefined,
    online: (...args) => { assert.equal(args.length, 0); nudges++; }
  });
  assert.deepEqual(await handlers.get('nuriaAuth:online')({ trusted: false }), { ok: false, error: 'forbidden' });
  assert.equal(nudges, 0);
  assert.deepEqual(await handlers.get('nuriaAuth:online')({ trusted: true }, 'https://evil.example', { token: 'x' }), { ok: true });
  assert.equal(nudges, 1);
});

test('an offline session retries at once when nudged (the online event), not at the next backoff step', async () => {
  let skew = 0;
  const h = harness(as, { deps: { now: () => Date.now() + skew } });
  try {
    assert.deepEqual(await h.auth.signIn('en'), { ok: true });
    as.failNext('token', '500');
    await refreshSoon(h, (v) => { skew = v; });
    assert.equal(h.auth.getState().offline, true);
    h.auth.nudge();
    await until(() => h.auth.getState().offline !== true);
    assert.equal(h.auth.getState().status, 'signedIn');
  } finally {
    h.auth.dispose();
  }
});

test('the host wires the online nudge and shuts the gate before the switch and the sign-out', () => {
  const fs = require('node:fs');
  const path = require('node:path');
  const host = fs.readFileSync(path.join(__dirname, '..', 'src/main/nuriaAuthHost.ts'), 'utf8');
  assert.match(host, /online: \(\) => \{ a\.nudge\(\); \}/);
  assert.match(host, /wipeSession: async \(\) => \{ link\.beginRelaunch\(\); a\.resolveMismatch\('useNew'\);/);
  assert.match(host, /wipeSession: async \(\) => \{ link\.beginRelaunch\(\); await a\.signOut\(\); \}/);
  const store = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/components/nuria/useNuriaAuth.ts'), 'utf8');
  assert.match(store, /window\.addEventListener\('online', \(\) => \{ void api\.online\?\.\(\)/);
});
