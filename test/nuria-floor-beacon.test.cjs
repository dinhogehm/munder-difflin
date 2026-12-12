'use strict';
// "Entrar com a Nuria": the session beacon floors read (design rev. 2, §3.5, D6).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const g = loadTs('src/main/nuriaGate.ts');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'nuria-beacon-'));
}

/** Manual interval timers: the test ticks them. */
function manualTimers() {
  const fns = new Set();
  return {
    fns,
    setInterval: (fn) => { fns.add(fn); return fn; },
    clearInterval: (h) => { fns.delete(h); },
    tick: () => { for (const fn of [...fns]) fn(); }
  };
}

test('the beacon carries exactly signedIn, epoch, mainPid, updatedAt; no account data', () => {
  const dir = tmp();
  const w = g.createBeaconWriter({ sharedDir: dir, pid: 4242, now: () => 1000, newEpoch: () => 'e1' });
  w.update(true);
  const raw = JSON.parse(fs.readFileSync(path.join(dir, g.NURIA_BEACON_FILE), 'utf8'));
  assert.deepEqual(Object.keys(raw).sort(), ['epoch', 'mainPid', 'signedIn', 'updatedAt']);
  assert.deepEqual(raw, { signedIn: true, epoch: 'e1', mainPid: 4242, updatedAt: 1000 });
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, g.NURIA_BEACON_FILE)).mode & 0o077, 0, 'owner only');
});

test('the epoch changes on every flip and is kept across a relaunch with the same session', () => {
  const dir = tmp();
  let n = 0;
  const newEpoch = () => `e${++n}`;
  const w1 = g.createBeaconWriter({ sharedDir: dir, pid: 1, newEpoch });
  assert.equal(w1.update(true).epoch, 'e1');
  assert.equal(w1.update(true).epoch, 'e1', 'no flip, no new epoch');
  // A relaunch: a new writer, a new pid, still signed in.
  const w2 = g.createBeaconWriter({ sharedDir: dir, pid: 2, newEpoch });
  const b2 = w2.update(true);
  assert.equal(b2.epoch, 'e1');
  assert.equal(b2.mainPid, 2);
  assert.equal(w2.update(false).epoch, 'e2', 'sign-out flips it');
  assert.equal(w2.update(true).epoch, 'e3', 'sign-in flips it again');
});

test('a floor parks while the beacon is missing, signed out, or main is not alive; it starts when main signs in', () => {
  const dir = tmp();
  const timers = manualTimers();
  let alive = true;
  const events = [];
  const watch = g.watchFloorBeacon({ sharedDir: dir, pidAlive: () => alive, onReady: () => events.push('ready'), onRevoked: () => events.push('revoked'), timers });
  assert.equal(watch.ready(), false, 'no beacon');
  g.writeBeacon(dir, { signedIn: false, epoch: 'a', mainPid: 10, updatedAt: 0 });
  timers.tick();
  assert.equal(watch.ready(), false, 'signed out');
  alive = false;
  g.writeBeacon(dir, { signedIn: true, epoch: 'b', mainPid: 10, updatedAt: 0 });
  timers.tick();
  assert.equal(watch.ready(), false, 'main pid dead');
  alive = true;
  timers.tick();
  assert.equal(watch.ready(), true);
  assert.deepEqual(events, ['ready']);
  watch.stop();
});

test('a running floor quits when the epoch flips, the flag goes off, the beacon is removed, or main died without signing out', () => {
  for (const change of ['epoch', 'flag', 'gone', 'mainDied']) {
    const dir = tmp();
    const timers = manualTimers();
    let alive = true;
    const events = [];
    g.writeBeacon(dir, { signedIn: true, epoch: 'x', mainPid: 10, updatedAt: 0 });
    const watch = g.watchFloorBeacon({ sharedDir: dir, pidAlive: () => alive, onReady: () => events.push('ready'), onRevoked: () => events.push('revoked'), timers });
    assert.equal(watch.ready(), true, 'ready at boot');
    if (change === 'epoch') g.writeBeacon(dir, { signedIn: true, epoch: 'y', mainPid: 11, updatedAt: 1 });
    if (change === 'flag') g.writeBeacon(dir, { signedIn: false, epoch: 'z', mainPid: 10, updatedAt: 1 });
    if (change === 'gone') fs.rmSync(path.join(dir, g.NURIA_BEACON_FILE));
    if (change === 'mainDied') alive = false;
    timers.tick();
    if (change === 'mainDied') assert.deepEqual(events, ['ready'], 'one dead poll is a relaunch gap, not a verdict');
    timers.tick();
    assert.deepEqual(events, ['ready', 'revoked'], `${change}: revoked exactly once`);
    assert.equal(watch.ready(), false);
    assert.equal(timers.fns.size, 0, 'polling stopped');
  }
});

test('a floor stays when main is gone for one poll and a relaunched main writes its pid (same epoch)', () => {
  const dir = tmp();
  const timers = manualTimers();
  let alive = true;
  const events = [];
  g.writeBeacon(dir, { signedIn: true, epoch: 'x', mainPid: 10, updatedAt: 0 });
  const watch = g.watchFloorBeacon({ sharedDir: dir, pidAlive: (pid) => (pid === 10 ? alive : true), onReady: () => events.push('ready'), onRevoked: () => events.push('revoked'), timers });
  alive = false;
  timers.tick();
  g.writeBeacon(dir, { signedIn: true, epoch: 'x', mainPid: 11, updatedAt: 1 });
  timers.tick();
  timers.tick();
  assert.deepEqual(events, ['ready']);
  watch.stop();
});

test('a forged or broken beacon file is ignored (parks)', () => {
  const dir = tmp();
  for (const body of ['not json', '{}', JSON.stringify({ signedIn: 'yes', epoch: 'e', mainPid: 1 }), JSON.stringify({ signedIn: true, epoch: '', mainPid: 1 }), JSON.stringify({ signedIn: true, epoch: 'e', mainPid: -1 })]) {
    fs.writeFileSync(path.join(dir, g.NURIA_BEACON_FILE), body);
    assert.equal(g.readBeacon(dir), null, body);
  }
});

test('a floor is fed by the beacon through the same gate', () => {
  const dir = tmp();
  const timers = manualTimers();
  let ready = false;
  const gate = g.createNuriaGate({ source: () => ready });
  const ran = [];
  const watch = g.watchFloorBeacon({ sharedDir: dir, pidAlive: () => true, timers, onReady: () => { ready = true; gate.poke(); }, onRevoked: () => { ready = false; gate.reset(); ran.push('quit'); } });
  gate.whenReady('hive', () => ran.push('hive'));
  gate.whenReady('slack', () => ran.push('slack'));
  assert.deepEqual(ran, []);
  g.writeBeacon(dir, { signedIn: true, epoch: 'e', mainPid: process.pid, updatedAt: 0 });
  timers.tick();
  assert.deepEqual(ran, ['hive', 'slack']);
  g.writeBeacon(dir, { signedIn: false, epoch: 'f', mainPid: process.pid, updatedAt: 0 });
  timers.tick();
  assert.deepEqual(ran, ['hive', 'slack', 'quit']);
  assert.equal(gate.isReady(), false);
  watch.stop();
});

test('the host wires floors to the beacon, gives them no sign-in and no token, and quits them on revoke', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'src/main/nuriaAuthHost.ts'), 'utf8');
  const floor = src.slice(src.indexOf('function startFloor('));
  assert.match(floor, /watchFloorBeacon\(/);
  assert.match(floor, /hooks\.floorQuit\(\)/);
  assert.doesNotMatch(floor, /createNuriaAuth|getAccessToken|integrations\./, 'a floor holds no session');
  assert.match(floor, /signIn: \(\) => refused/);
  assert.match(src, /if \(isFloorProcess\(\)\) return startFloor\(hooks\);/);
  // Main writes the beacon from the gate, on every state change and at start
  // (createMainSessionLink, nuriaGate.ts).
  assert.match(src, /createMainSessionLink<NuriaPublicState>\(\{[\s\S]*?beacon,/);
  assert.match(src, /emit: link\.onState,/);
  assert.match(src, /link\.afterInit\(\);/);
  const gateSrc = fs.readFileSync(path.join(__dirname, '..', 'src/main/nuriaGate.ts'), 'utf8');
  assert.match(gateSrc, /o\.beacon\.update\(gate\.isReady\(\)\)/);
});
