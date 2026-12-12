'use strict';
// "Entrar com a Nuria": the main-process gate (design rev. 2, §3.2). Nothing
// hive-bound starts without a session; a keyed queue starts it once one appears.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const loadTs = require('./load-ts.cjs');
const { startFakeAs } = require('./helpers/nuria-fake-as.cjs');
const { harness } = require('./helpers/nuria-harness.cjs');

const { createNuriaGate, NURIA_SIGNED_OUT } = loadTs('src/main/nuriaGate.ts');
const { IntegrationBroker } = loadTs('src/main/integrationBroker.ts');

const ROOT = path.join(__dirname, '..');
const INDEX = fs.readFileSync(path.join(ROOT, 'src/main/index.ts'), 'utf8');

/** The body of a top-level function in index.ts (up to the next top-level `}`). */
function fnBody(name) {
  const start = INDEX.search(new RegExp(`^(?:async )?function ${name}\\(`, 'm'));
  assert.ok(start >= 0, `function ${name} not found`);
  const end = INDEX.indexOf('\n}\n', start);
  return INDEX.slice(start, end + 2);
}

/** The app.whenReady() block that boots the main install. */
function bootBlock() {
  const start = INDEX.indexOf('app.whenReady().then(() => {\n  // GPU and utility deaths');
  assert.ok(start >= 0, 'boot block not found');
  return INDEX.slice(start, INDEX.indexOf('\n});\n', start));
}

// ─── The gate itself ────────────────────────────────────────────────────────

test('keyed pending calls: a second call under the same key replaces the first; order is first-asked', () => {
  let signedIn = false;
  const g = createNuriaGate({ source: () => signedIn });
  const ran = [];
  assert.equal(g.whenReady('hive', () => ran.push('hive-1')), 'queued');
  assert.equal(g.whenReady('slack', () => ran.push('slack')), 'queued');
  assert.equal(g.whenReady('hive', () => ran.push('hive-2')), 'queued');
  assert.deepEqual(g.pendingKeys(), ['hive', 'slack']);
  g.poke();
  assert.deepEqual(ran, [], 'nothing runs while signed out');
  signedIn = true;
  g.poke();
  assert.deepEqual(ran, ['hive-2', 'slack']);
  assert.deepEqual(g.pendingKeys(), []);
  g.poke();
  assert.deepEqual(ran, ['hive-2', 'slack'], 'a pending call runs once');
});

test('a valid stored session runs at once; a throwing start does not stop the others', () => {
  const logs = [];
  const g = createNuriaGate({ source: () => true, log: (l) => logs.push(l) });
  const ran = [];
  assert.equal(g.whenReady('a', () => { throw new Error('boom'); }), 'ran');
  assert.equal(g.whenReady('b', () => ran.push('b')), 'ran');
  assert.deepEqual(ran, ['b']);
  assert.ok(logs.some((l) => /a failed: boom/.test(l)));
});

test('no once-latch: fresh install → sign in → onboarding → the hive bootstrap runs both times', () => {
  // index.ts calls whenNuriaReady('hive', bootstrapHiveServices) at launch and
  // again after onboarding; the second must run even though the first did.
  let signedIn = false;
  let hiveEnabled = false; // a fresh install has no harnessHome yet
  const g = createNuriaGate({ source: () => signedIn });
  const calls = [];
  const bootstrap = () => { calls.push(hiveEnabled ? 'bootstrapped' : 'early-return'); };
  g.whenReady('hive', bootstrap); // launch
  assert.deepEqual(calls, []);
  signedIn = true;
  g.poke(); // the door's sign-in
  assert.deepEqual(calls, ['early-return']);
  hiveEnabled = true; // onboarding sets harnessHome
  g.whenReady('hive', bootstrap); // updateLocalConfig's null → set transition
  assert.deepEqual(calls, ['early-return', 'bootstrapped']);
});

test('ready is latched for the run: a session that expires keeps the hive; an explicit sign-out clears it', () => {
  let signedIn = true;
  const g = createNuriaGate({ source: () => signedIn });
  assert.equal(g.isReady(), true);
  signedIn = false; // invalid_grant mid-run
  assert.equal(g.isReady(), true, 'expiry while the shell is up does not stop the hive (§3.4)');
  g.whenReady('x', () => undefined);
  g.reset();
  assert.equal(g.isReady(), false);
  assert.equal(g.whenReady('slack', () => undefined), 'queued');
  g.reset();
  assert.deepEqual(g.pendingKeys(), [], 'reset drops what was pending');
});

test('NURIA_LOGIN_REQUIRED=false (the fallback): the gate is open', () => {
  const g = createNuriaGate({ source: () => false, required: false });
  assert.equal(g.isReady(), true);
  assert.equal(g.whenReady('hive', () => undefined), 'ran');
});

// ─── With the real auth core against the fake authorization server ─────────

function portFree(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)));
  });
}

test('signed out ⇒ the integration broker binds nothing (nuria_signed_out); after sign-in the queue starts it', async () => {
  const as = await startFakeAs();
  const h = harness(as);
  const g = createNuriaGate({ source: () => h.auth.isSignedIn() });
  const broker = new IntegrationBroker({ getRecord: () => undefined, getSecret: () => undefined, mayStart: () => g.isReady() });
  try {
    h.auth.init();
    const refused = await broker.start(0);
    assert.deepEqual(refused, { ok: false, error: NURIA_SIGNED_OUT });
    let started = null;
    g.whenReady('hive', () => { started = broker.start(0); });
    assert.equal(started, null, 'queued while signed out');
    const r = await h.auth.signIn('en');
    assert.equal(r.ok, true);
    g.poke(); // the host pokes from every state emit
    const up = await started;
    assert.equal(up.ok, true);
    assert.ok(up.port > 0);
    assert.equal(await portFree(up.port), false, 'the broker now listens');
  } finally {
    broker.stop();
    h.auth.dispose();
    await as.close();
  }
});

test('a broker without the gate dep starts as it always did', async () => {
  const broker = new IntegrationBroker({ getRecord: () => undefined, getSecret: () => undefined });
  try {
    const r = await broker.start(0);
    assert.equal(r.ok, true);
  } finally { broker.stop(); }
});

// ─── index.ts wiring (static: index.ts cannot load outside Electron) ───────

/** A port nobody holds right now. */
async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, r));
  const port = s.address().port;
  await new Promise((r) => s.close(r));
  return port;
}

/** True when `port` can be bound the way these servers bind (all interfaces). */
async function portFreeAnyHost(port) {
  const s = net.createServer();
  const ok = await new Promise((r) => { s.once('error', () => r(false)); s.listen(port, () => r(true)); });
  if (ok) await new Promise((r) => s.close(r));
  return ok;
}

test('signed out ⇒ the webhook server binds no port and opens no tunnel; signed in it starts', async () => {
  const { WebhookServer } = loadTs('src/main/webhook.ts');
  let ready = false;
  const tunnels = [];
  const port = await freePort();
  const server = new WebhookServer({
    mayStart: () => ready,
    port,
    endpoints: [{ id: 'alpha', name: 'Alpha', secret: 'a'.repeat(64) }],
    onMessage: () => ({ token: 't', pending: true }),
    lookupStatus: () => null,
    openTunnel: async (p) => { tunnels.push(p); return 'https://example.test'; }
  });
  try {
    const r = await server.start();
    assert.deepEqual(r, { ok: false, error: NURIA_SIGNED_OUT });
    assert.equal(server.listening(), false);
    assert.equal(await portFreeAnyHost(port), true, 'nothing bound');
    assert.deepEqual(tunnels, [], 'no tunnel spawned');
    ready = true;
    const ok = await server.start();
    assert.equal(ok.ok, true);
    assert.equal(server.listening(), true);
    assert.equal(tunnels.length, 1);
  } finally { server.stop(); }
});

test('signed out ⇒ the Slack webhook server binds no port and opens no tunnel; signed in it starts', async () => {
  const { SlackWebhookServer } = loadTs('src/main/slack.ts');
  let ready = false;
  const tunnels = [];
  const port = await freePort();
  const server = new SlackWebhookServer({
    mayStart: () => ready,
    port,
    signingSecret: 's'.repeat(32),
    onMessage: () => undefined,
    openTunnel: async (p) => { tunnels.push(p); return 'https://example.test'; }
  });
  try {
    assert.deepEqual(await server.start(), { ok: false, error: NURIA_SIGNED_OUT });
    assert.equal(await portFreeAnyHost(port), true, 'nothing bound');
    assert.deepEqual(tunnels, [], 'no tunnel spawned');
    ready = true;
    const ok = await server.start();
    assert.equal(ok.ok, true);
    assert.equal(await portFreeAnyHost(ok.port ?? port), false, 'bound once signed in');
  } finally { server.stop(); }
});

test('signed out ⇒ the Slack socket and poller transports make no Slack call', async () => {
  const { SlackSocketClient } = loadTs('src/main/slackSocket.ts');
  const { SlackPollerSet } = loadTs('src/main/slackPoller.ts');
  const calls = [];
  const api = async (method) => { calls.push(method); return { ok: false, error: 'invalid_auth' }; };
  const os = require('node:os');
  const stateFile = path.join(os.tmpdir(), `nuria-gate-slack-${process.pid}.json`);
  const common = { mayStart: () => false, botToken: 'xoxb-test', stateFile, onMessage: () => undefined, api };
  const poller = new SlackPollerSet({ ...common, channelIds: ['C1'], intervalMs: 60_000 });
  assert.deepEqual(await poller.start(), { ok: false, error: NURIA_SIGNED_OUT });
  const socket = new SlackSocketClient({ ...common, appToken: 'xapp-test', channelId: ['C1'], catchupMs: 0, wsFactory: () => { calls.push('ws'); throw new Error('no'); } });
  assert.deepEqual(await socket.start(), { ok: false, error: NURIA_SIGNED_OUT });
  assert.deepEqual(calls, [], 'no Slack API call, no socket');
  try { poller.stop(); socket.stop(); } catch { /* never started */ }
});

test('index.ts: the start functions refuse first, and every server/transport they build carries the gate', () => {
  for (const name of ['startSlackIngestion', 'startWebhookServer']) {
    const body = fnBody(name);
    // The guard is the first statement: nothing (a port, a tunnel, a retry) before it.
    const firstStatement = body.slice(body.indexOf('{\n') + 2).split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('//'));
    assert.equal(firstStatement, 'if (!isNuriaReady()) return { ok: false, error: NURIA_SIGNED_OUT };', name);
  }
  // Behaviour above: these constructors refuse to bind or call while mayStart() is false.
  assert.match(fnBody('startWebhookServer'), /new WebhookServer\(\{[^]*?mayStart: \(\) => isNuriaReady\(\)/);
  assert.match(fnBody('startSlackServer'), /new SlackWebhookServer\(\{[^]*?mayStart: \(\) => isNuriaReady\(\)/);
  const way = fnBody('startSlackWay');
  assert.match(way, /const common = \{[^]*?mayStart: \(\) => isNuriaReady\(\)/);
  assert.match(way, /new SlackPollerSet\(\{ \.\.\.common/);
  assert.match(way, /new SlackSocketClient\(\{ \.\.\.common/);
  // Every construction in index.ts is one of the gated ones.
  for (const cls of ['WebhookServer', 'SlackWebhookServer', 'SlackPollerSet', 'SlackSocketClient']) {
    const n = (INDEX.match(new RegExp(`new ${cls}\\(`, 'g')) ?? []).length;
    assert.equal(n, 1, `${cls} is built in one gated place`);
  }
  const boot = fnBody('bootstrapHiveServices');
  assert.match(boot, /if \(!isNuriaReady\(\)\) \{ whenNuriaReady\('hive', bootstrapHiveServices\); return; \}/);
  assert.ok(boot.indexOf('isNuriaReady') < boot.indexOf('acquireFloorAtBoot'), 'the gate comes before anything the bootstrap starts');
  assert.ok(boot.indexOf('isNuriaReady') < boot.indexOf('integrationBroker.start'));
  assert.match(fnBody('syncMissions'), /if \(!isNuriaReady\(\)\) return;/);
  assert.match(INDEX, /new IntegrationBroker\(\{\n[^]*?mayStart: \(\) => isNuriaReady\(\)/);
});

test('every boot-time start goes through whenNuriaReady (hive, Slack, webhook), after startNuriaAuth and before the window', () => {
  const b = bootBlock();
  const at = (s) => { const i = b.indexOf(s); assert.ok(i >= 0, `missing: ${s}`); return i; };
  const start = at('startNuriaAuth({');
  const sweep = at('sweepCodexOrphans()');
  const hive = at("whenNuriaReady('hive', bootstrapHiveServices)");
  const slack = at("whenNuriaReady('slack', () => {");
  const webhook = at("whenNuriaReady('webhook', () => {");
  const win = at('createWindow();');
  assert.ok(at('persist.open()') < start, 'the store opens first');
  assert.ok(start < win, 'nuriaAuth:* IPC is registered before the first window');
  assert.ok(start < sweep && sweep < hive, 'the Codex orphan sweep runs before the gate');
  assert.ok(start < hive && hive < slack && slack < webhook);
  // No bare start left in the boot block.
  assert.doesNotMatch(b.replace("whenNuriaReady('hive', bootstrapHiveServices)", ''), /\bbootstrapHiveServices\(\)/);
  // Top-level statements of the block are indented two spaces; a start there would be ungated.
  assert.doesNotMatch(b, /^  (?:void )?start(?:SlackIngestion|WebhookServer)\(/m);
  const slackBody = b.slice(slack, webhook);
  assert.match(slackBody, /startSlackIngestion\(\)/, 'Slack starts inside its gate callback');
  assert.match(b.slice(webhook), /startWebhookServer\(\)/, 'the webhook starts inside its gate callback');
});

test('after onboarding and in the home-move recovery the starts are gated too', () => {
  const cfg = fnBody('updateLocalConfig');
  assert.match(cfg, /whenNuriaReady\('hive', bootstrapHiveServices\)/);
  assert.doesNotMatch(cfg, /try \{ bootstrapHiveServices\(\); \}/);
  const i = INDEX.indexOf("ipcMain.handle('config:changeHome'");
  const changeHome = INDEX.slice(i, INDEX.indexOf('\n});\n', i));
  assert.match(changeHome, /whenNuriaReady\('hive', bootstrapHiveServices\);/);
  assert.match(changeHome, /whenNuriaReady\('slack', \(\) => \{ void startSlackIngestion\(\); \}\)/);
  assert.match(changeHome, /whenNuriaReady\('webhook', reconcileWebhookServer\)/);
  assert.doesNotMatch(changeHome, /^\s*bootstrapHiveServices\(\);/m);
});

test('a wake while signed out starts nothing hive-bound; hire links wait for a session', () => {
  const resume = fnBody('onSystemResume');
  const guard = resume.indexOf('if (!isNuriaReady()) {');
  assert.ok(guard > 0);
  assert.ok(guard < resume.indexOf('syncMissions()') && guard < resume.indexOf('hive.startRouter()') && guard < resume.indexOf('slackRetry.tryNow()'));
  assert.ok(resume.indexOf('nuriaAuth()?.nudge()') < guard, 'the session refresh is re-armed on wake');
  const deep = fnBody('handleDeepLink');
  assert.match(deep, /if \(isNuriaReady\(\)\) \{ void handleHireLink\(link\); return; \}/);
  assert.match(deep, /whenNuriaReady\('hireLinks'/);
});

test('the Codex orphan sweep is its own once-per-hive step, reached from the boot (pre-gate) and the bootstrap', () => {
  const sweep = fnBody('sweepCodexOrphans');
  assert.match(sweep, /codexSweptRoots\.has\(root\)/);
  assert.match(sweep, /codexDaemons\.sweep\(/);
  assert.doesNotMatch(sweep, /isNuriaReady/, 'the sweep needs no session');
  assert.match(fnBody('bootstrapHiveServices'), /sweepCodexOrphans\(\);/);
  assert.match(bootBlock(), /if \(hive\.enabled\(\) && acquireFloorAtBoot\(floorGateDeps\(\)\)\) sweepCodexOrphans\(\);/);
});
