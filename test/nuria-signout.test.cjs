'use strict';
// "Entrar com a Nuria": "Sair" (design rev. 2, §2.4). Confirm, wipe, close the
// floors, stop everything as a quit does, drain with caps, relaunch.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');
const { startFakeAs } = require('./helpers/nuria-fake-as.cjs');
const { harness } = require('./helpers/nuria-harness.cjs');

const { createNuriaSignOut } = loadTs('src/main/nuriaSignOut.ts');
const { createNuriaGate } = loadTs('src/main/nuriaGate.ts');
const { registerNuriaAuthIpc } = loadTs('src/main/nuriaAuthIpc.ts');

function recorder(over = {}) {
  const order = [];
  const deps = {
    confirmIdeEdits: () => { order.push('ideCheck'); return true; },
    confirm: () => { order.push('dialog'); return true; },
    wipeSession: async () => { order.push('wipe'); },
    flipBeacon: () => order.push('floors'),
    allowQuit: () => order.push('allowQuit'),
    killAll: () => order.push('killAll'),
    teardownServices: () => order.push('teardownServices'),
    quitSideEffects: () => order.push('quitSideEffects'),
    drainForQuit: async ({ capMs }) => { order.push(`drain:${capMs}`); },
    relaunch: () => order.push('relaunch'),
    exit: (c) => order.push(`exit:${c}`),
    ...over
  };
  return { order, deps };
}

test('teardown order: IDE check → dialog → wipe → floors → killAll → teardownServices → quit side effects → drain (capped) → relaunch → exit', async () => {
  const { order, deps } = recorder();
  const r = await createNuriaSignOut(deps)();
  assert.deepEqual(r, { ok: true });
  assert.deepEqual(order, ['ideCheck', 'dialog', 'wipe', 'floors', 'allowQuit', 'killAll', 'teardownServices', 'quitSideEffects', 'drain:5000', 'relaunch', 'exit:0']);
});

test('cancel at the IDE check aborts before anything changes', async () => {
  const { order, deps } = recorder({ confirmIdeEdits: () => { order.push('ideCheck'); return false; } });
  const so = createNuriaSignOut(deps);
  assert.deepEqual(await so(), { ok: false, error: 'cancelled' });
  assert.deepEqual(order, ['ideCheck']);
  // Not stuck: a later sign-out still works.
  deps.confirmIdeEdits = () => { order.push('ideCheck'); return true; };
  assert.deepEqual(await so(), { ok: true });
});

test('cancel at the dialog aborts before the wipe', async () => {
  const { order, deps } = recorder({ confirm: () => { order.push('dialog'); return false; } });
  assert.deepEqual(await createNuriaSignOut(deps)(), { ok: false, error: 'cancelled' });
  assert.deepEqual(order, ['ideCheck', 'dialog']);
});

test('a throwing step is logged and the sign-out goes on; a hanging drain or wipe is capped', async () => {
  const logs = [];
  const { order, deps } = recorder({
    killAll: () => { order.push('killAll'); throw new Error('pty gone'); },
    wipeSession: () => { order.push('wipe'); return new Promise(() => undefined); },
    wipeCapMs: 30,
    drainForQuit: () => { order.push('drain'); return new Promise(() => undefined); },
    drainCapMs: 30,
    log: (l) => logs.push(l)
  });
  const t0 = Date.now();
  assert.deepEqual(await createNuriaSignOut(deps)(), { ok: true });
  assert.ok(Date.now() - t0 < 2_000);
  assert.deepEqual(order, ['ideCheck', 'dialog', 'wipe', 'floors', 'allowQuit', 'killAll', 'teardownServices', 'quitSideEffects', 'drain', 'relaunch', 'exit:0']);
  assert.ok(logs.some((l) => /killAll: pty gone/.test(l)));
});

test('a second sign-out while one is running is refused (busy)', async () => {
  let release;
  const { deps } = recorder({ drainForQuit: () => new Promise((r) => { release = r; }) });
  const so = createNuriaSignOut(deps);
  const first = so();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(await so(), { ok: false, error: 'busy' });
  release();
  assert.deepEqual(await first, { ok: true });
});

test('with the real core: the session is wiped from memory and store, the gate closes, the client is kept', async () => {
  const as = await startFakeAs();
  const h = harness(as);
  try {
    h.auth.init();
    await h.auth.signIn('en');
    const gate = createNuriaGate({ source: () => h.auth.isSignedIn() });
    assert.equal(gate.isReady(), true);
    let beacon = true;
    const { order, deps } = recorder({
      wipeSession: async () => { order.push('wipe'); gate.reset(); await h.auth.signOut(); },
      flipBeacon: () => { order.push('floors'); beacon = gate.isReady(); }
    });
    assert.deepEqual(await createNuriaSignOut(deps)(), { ok: true });
    assert.equal(h.auth.isSignedIn(), false);
    assert.equal(h.session(), null, 'nuria:session wiped');
    assert.ok(h.client(), 'nuria:client kept for the next login');
    assert.equal(gate.isReady(), false);
    assert.equal(beacon, false, 'floors are told');
    assert.deepEqual((await h.auth.getAccessToken()), { ok: false, error: 'signed_out' });
  } finally {
    h.auth.dispose();
    await as.close();
  }
});

test('IPC: nuriaAuth:signOut is sender-checked and passes only the language enum', async () => {
  const handlers = new Map();
  const ipc = { handle: (ch, fn) => handlers.set(ch, fn) };
  const calls = [];
  registerNuriaAuthIpc(ipc, {
    auth: { getState: () => ({ status: 'signedIn', phase: 'idle' }) },
    isTrustedSender: (e) => e.trusted === true,
    writeClipboard: () => undefined,
    openExternal: () => undefined,
    signOut: async (lang) => { calls.push(lang); return { ok: true }; }
  });
  assert.deepEqual(await handlers.get('nuriaAuth:signOut')({ trusted: false }, { lang: 'en' }), { ok: false, error: 'forbidden' });
  assert.deepEqual(calls, []);
  assert.deepEqual(await handlers.get('nuriaAuth:signOut')({ trusted: true }, { lang: 'es' }), { ok: true });
  await handlers.get('nuriaAuth:signOut')({ trusted: true }, { lang: 'rm -rf /' });
  assert.deepEqual(calls, ['es', 'pt-BR']);
});

test('index.ts: teardownAndQuit is teardownServices + killAll + quit; will-quit and sign-out share drainForQuit', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/index.ts'), 'utf8');
  const body = (name) => {
    const s = src.search(new RegExp(`^function ${name}\\(`, 'm'));
    assert.ok(s >= 0, name);
    return src.slice(s, src.indexOf('\n}\n', s));
  };
  const tq = body('teardownAndQuit');
  assert.ok(tq.indexOf('teardownServices()') < tq.indexOf('ptyManager.killAll()') && tq.indexOf('ptyManager.killAll()') < tq.indexOf('app.quit()'));
  const ts = body('teardownServices');
  for (const step of ['stopAutomationArming()', 'clearMissionTimers()', 'stopEphemeralWorkerWatcher()', 'integrationBroker.stop()', 'hive.stopRouter()', 'hookServer.stop()', 'stopSlackIngestion()', 'stopWebhookServer()', 'memory.stop()', 'persist.close()']) {
    assert.ok(ts.includes(step), step);
  }
  assert.doesNotMatch(ts, /app\.quit\(\)/);
  const drain = body('drainForQuit');
  assert.match(drain, /hive\.drainCommitsForQuit\(\)/);
  assert.match(drain, /codexDaemons\.stopAll\(/);
  const wq = src.slice(src.indexOf("app.on('will-quit', (e) => {"));
  assert.match(wq.slice(0, 1200), /drainForQuit\(\{ capMs: 6_000 \}\)/);
  // The host hands the same functions to the sign-out.
  const boot = src.slice(src.indexOf('startNuriaAuth({'), src.indexOf('startNuriaAuth({') + 1500);
  for (const k of ['confirmIdeEdits: () => confirmLosingIdeEdits(mainWindow, ideDirtyByWindow.total())', 'teardownServices,', 'drainForQuit,', 'floorQuit: teardownAndQuit']) assert.ok(boot.includes(k), k);
  const host = fs.readFileSync(path.join(__dirname, '..', 'src/main/nuriaAuthHost.ts'), 'utf8');
  assert.equal((host.match(/quitSideEffects: hooks\.quitSideEffects/g) ?? []).length, 2, 'sign-out and account switch both run them');
  assert.match(host, /relaunch: \(\) => app\.relaunch\(\)/);
  assert.match(host, /exit: \(code\) => app\.exit\(code\)/);
});

test('index.ts: the will-quit steps app.exit() skips are one list, run by will-quit and by the sign-out', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/index.ts'), 'utf8');
  assert.match(src, /app\.on\('will-quit', \(\) => quitSideEffects\.runAll\(\)\);/);
  for (const [name, call] of [
    ['agentBrowsers', 'agentBrowsers.stopAll()'],
    ['engineLogins', 'engineLogins.stopAll()'],
    ['tokenUsage', 'tokenUsage.flush(Date.now(), true)'],
    ['officeNumber', 'releaseFloorNumber(sharedDataDir(), process.pid)']
  ]) {
    const at = src.indexOf(`quitSideEffects.add('${name}'`);
    assert.ok(at > 0, name);
    assert.ok(src.slice(at, at + 200).includes(call), call);
  }
  assert.match(src, /registerFloorIpc\(floorGateDeps\(\), \(fn\) => quitSideEffects\.add\('floorLock', fn\)\)/);
  // None of them is a bare will-quit listener any more (those app.exit() skips).
  assert.doesNotMatch(src, /app\.on\('will-quit', \(\) => (agentBrowsers|engineLogins)\.stopAll\(\)\)/);
  assert.doesNotMatch(src, /app\.on\('will-quit', \(\) => \{ try \{ tokenUsage\.flush/);
  const boot = src.slice(src.indexOf('startNuriaAuth({'), src.indexOf('startNuriaAuth({') + 1500);
  assert.ok(boot.includes('quitSideEffects: () => quitSideEffects.runAll()'));
  const floorGate = fs.readFileSync(path.join(__dirname, '..', 'src/main/floorGate.ts'), 'utf8');
  assert.match(floorGate, /onQuit\(\(\) => \{\s*const root = deps\.hiveRoot\(\);/);
});

test('quitSideEffects: in order, once each, a throwing step does not stop the rest', () => {
  const { createQuitSideEffects } = loadTs('src/main/quitSideEffects.ts');
  const ran = [];
  const logs = [];
  const q = createQuitSideEffects((l) => logs.push(l));
  q.add('a', () => ran.push('a'));
  q.add('b', () => { ran.push('b'); throw new Error('boom'); });
  q.add('c', () => ran.push('c'));
  q.runAll();
  q.runAll(); // will-quit after the sign-out already ran them: nothing twice
  assert.deepEqual(ran, ['a', 'b', 'c']);
  assert.deepEqual(q.names(), ['a', 'b', 'c']);
  assert.ok(logs.some((l) => /b: boom/.test(l)));
});

test('the confirmation may be async (the non-blocking sheet): its answer is awaited', async () => {
  const no = recorder({ confirm: async () => { no.order.push('dialog'); return false; } });
  assert.deepEqual(await createNuriaSignOut(no.deps)(), { ok: false, error: 'cancelled' });
  assert.deepEqual(no.order, ['ideCheck', 'dialog']);
  const yes = recorder({ confirm: async () => { yes.order.push('dialog'); return true; } });
  assert.deepEqual(await createNuriaSignOut(yes.deps)(), { ok: true });
  assert.ok(yes.order.includes('relaunch'));
});
