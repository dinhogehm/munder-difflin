'use strict';

// Teams (stage 1): TeamsStore in src/main/teams.ts — teams.json beside the
// roster, atomic writes with a .bak, damaged-file quarantine, membership deltas.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const { TeamsStore, teamsPath, teamsDeliveredPath } = loadTs('src/main/teams.ts');

// Every temp home made here is removed when the file's tests end.
const homes = [];
test.after(() => {
  for (const home of homes) {
    try { fs.chmodSync(teamsPath(home), 0o644); } catch { /* not there */ }
    fs.rmSync(home, { recursive: true, force: true });
  }
});
function tmpHome() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-teams-'));
  homes.push(home);
  return home;
}
function quiet(fn) {
  const warn = console.warn;
  console.warn = () => {};
  try { return fn(); } finally { console.warn = warn; }
}
// chmod 000 does not stop root from reading.
const canChmodBlock = typeof process.getuid !== 'function' || process.getuid() !== 0;
function storeAt(home, opts) {
  return new TeamsStore(() => home, opts);
}
function onDisk(home) {
  return JSON.parse(fs.readFileSync(teamsPath(home), 'utf8'));
}

test('a missing file reads as empty, and no home is refused', () => {
  const home = tmpHome();
  const f = storeAt(home).read();
  assert.deepEqual(f.teams, []);
  assert.deepEqual(f.members, {});
  assert.equal(fs.existsSync(teamsPath(home)), false);
  const none = new TeamsStore(() => null);
  assert.deepEqual(none.read().teams, []);
  assert.equal(none.upsert({ name: 'A' }).error, 'no-home');
});

test('teams round-trip through the file, beside roster.json', () => {
  const home = tmpHome();
  const store = storeAt(home);
  const r = store.upsert({ name: 'Vendas', scope: 'Leads.', add: ['ana', 'bia'] });
  assert.equal(r.ok, true);
  assert.match(r.id, /^tm-/);
  assert.equal(teamsPath(home), path.join(home, 'teams.json'));
  const disk = onDisk(home);
  assert.equal(disk.version, 1);
  assert.deepEqual(disk.teams, [{ id: r.id, name: 'Vendas', scope: 'Leads.' }]);
  assert.deepEqual(disk.members, { ana: r.id, bia: r.id });
  // A fresh instance (a restart) reads the same thing.
  assert.deepEqual(storeAt(home).read().members, { ana: r.id, bia: r.id });
  // Edit keeps the id.
  const e = store.upsert({ id: r.id, name: 'Vendas B2B', scope: '' });
  assert.equal(e.ok, true);
  assert.equal(e.id, r.id);
  assert.equal(store.read().teams[0].name, 'Vendas B2B');
  // No temp file is left behind (each write uses its own temp name).
  assert.deepEqual(fs.readdirSync(home).filter((n) => n.endsWith('.tmp')), []);
});

test('names are unique ignoring case, edits of unknown teams fail, and teams are capped', () => {
  const home = tmpHome();
  const store = storeAt(home);
  const a = store.upsert({ name: 'Vendas', scope: '' });
  assert.equal(store.upsert({ name: 'VENDAS', scope: '' }).error, 'name-taken');
  assert.equal(store.upsert({ id: a.id, name: 'vendas', scope: 'x' }).ok, true); // its own name
  assert.equal(store.upsert({ id: 'tm-nope', name: 'X', scope: '' }).error, 'not-found');
  assert.equal(store.upsert({ name: '();' }).error, 'invalid');
  for (let i = 0; i < 23; i += 1) assert.equal(store.upsert({ name: `T${i}`, scope: '' }).ok, true);
  const over = store.upsert({ name: 'One too many', scope: '' });
  assert.equal(over.ok, false);
  assert.equal(over.error, 'too-many-teams');
  assert.equal(store.read().teams.length, 24);
});

test('every write keeps the previous file as teams.json.bak', () => {
  const home = tmpHome();
  const store = storeAt(home);
  store.upsert({ name: 'Vendas', scope: '' });
  assert.equal(fs.existsSync(`${teamsPath(home)}.bak`), false); // nothing to back up yet
  store.upsert({ name: 'Suporte', scope: '' });
  const bak = JSON.parse(fs.readFileSync(`${teamsPath(home)}.bak`, 'utf8'));
  assert.deepEqual(bak.teams.map((t) => t.name), ['Vendas']);
});

test('deleting a team clears its members in the same write', () => {
  const home = tmpHome();
  const store = storeAt(home);
  const a = store.upsert({ name: 'Vendas', scope: '', add: ['ana', 'bia'] });
  const b = store.upsert({ name: 'Suporte', scope: '', add: ['cid'] });
  const r = store.remove(a.id);
  assert.equal(r.ok, true);
  assert.deepEqual(onDisk(home).members, { cid: b.id });
  assert.deepEqual(onDisk(home).teams.map((t) => t.id), [b.id]);
  assert.equal(store.remove(a.id).error, 'not-found');
});

test('add and remove deltas leave other members alone; add moves an agent between teams', () => {
  const home = tmpHome();
  const store = storeAt(home);
  const a = store.upsert({ name: 'Vendas', scope: '', add: ['ana', 'bia'] });
  const b = store.upsert({ name: 'Suporte', scope: '', add: ['cid', 'dan'] });
  // Window 2 edits Vendas knowing only about ana: bia must survive.
  store.upsert({ id: a.id, name: 'Vendas', scope: '', remove: ['ana'] });
  assert.deepEqual(onDisk(home).members, { bia: a.id, cid: b.id, dan: b.id });
  // A remove for an agent on another team does nothing.
  store.upsert({ id: a.id, name: 'Vendas', scope: '', remove: ['cid'] });
  assert.equal(onDisk(home).members.cid, b.id);
  // Adding cid to Vendas moves it; dan stays.
  store.upsert({ id: a.id, name: 'Vendas', scope: '', add: ['cid'] });
  assert.deepEqual(onDisk(home).members, { bia: a.id, cid: a.id, dan: b.id });
});

test('interleaved assigns from two stores on one home do not lose each other', () => {
  const home = tmpHome();
  const one = storeAt(home);
  const two = storeAt(home);
  const a = one.upsert({ name: 'Vendas', scope: '' });
  // Warm both caches, then write alternately.
  one.read(); two.read();
  assert.equal(one.assign('ana', a.id).ok, true);
  assert.equal(two.assign('bia', a.id).ok, true);
  assert.equal(one.assign('cid', a.id).ok, true);
  assert.equal(two.assign('ana', null).ok, true);
  assert.deepEqual(onDisk(home).members, { bia: a.id, cid: a.id });
  assert.deepEqual(one.read().members, { bia: a.id, cid: a.id });
  assert.equal(one.assign('ana', 'tm-nope').error, 'not-found');
  assert.equal(one.assign(42, a.id).error, 'invalid');
});

test('the orchestrator, the prep assistant and temps cannot be assigned', () => {
  const home = tmpHome();
  const store = storeAt(home, { canAssignId: (id) => id !== 'god' && id !== 'prep' });
  const a = store.upsert({ name: 'Vendas', scope: '' });
  assert.equal(store.assign('god', a.id).error, 'not-assignable');
  assert.equal(store.assign('worker-1', a.id).error, 'not-assignable');
  assert.equal(store.upsert({ id: a.id, name: 'Vendas', scope: '', add: ['ana', 'prep'] }).error, 'not-assignable');
  assert.deepEqual(onDisk(home).members, {});
  // Taking someone off a team is always allowed.
  assert.equal(store.assign('god', null).ok, true);
});

test('a member pointing at a missing team is pruned on the next write', () => {
  const home = tmpHome();
  fs.writeFileSync(teamsPath(home), JSON.stringify({
    version: 1, savedAt: 'x',
    teams: [{ id: 'tm-a1', name: 'Vendas', scope: '' }],
    members: { ana: 'tm-a1', bia: 'tm-gone' }
  }));
  const store = storeAt(home);
  assert.deepEqual(store.read().members, { ana: 'tm-a1' });
  store.assign('cid', 'tm-a1');
  assert.deepEqual(onDisk(home).members, { ana: 'tm-a1', cid: 'tm-a1' });
});

test('a damaged file is copied aside once, reads as empty, and the next write succeeds', () => {
  const home = tmpHome();
  fs.writeFileSync(teamsPath(home), '{ not json');
  const store = storeAt(home);
  const warn = console.warn;
  console.warn = () => {};
  try {
    assert.deepEqual(store.read().teams, []);
    store.read(); // cached: no second copy
    const damaged = fs.readdirSync(home).filter((n) => n.startsWith('teams.json.damaged-'));
    assert.equal(damaged.length, 1);
    assert.equal(fs.readFileSync(path.join(home, damaged[0]), 'utf8'), '{ not json');
    const r = store.upsert({ name: 'Vendas', scope: '' });
    assert.equal(r.ok, true);
    assert.deepEqual(onDisk(home).teams.map((t) => t.name), ['Vendas']);
  } finally {
    console.warn = warn;
  }
});

test('read is cached on inode, mtime and size and picks up an outside change', () => {
  const home = tmpHome();
  const store = storeAt(home);
  store.upsert({ name: 'Vendas', scope: '' });
  const first = store.read();
  assert.equal(store.read(), first); // same object: served from the cache
  const disk = onDisk(home);
  disk.teams.push({ id: 'tm-zz9', name: 'Suporte longo', scope: 'outro texto' });
  fs.writeFileSync(teamsPath(home), JSON.stringify(disk));
  assert.deepEqual(store.read().teams.map((t) => t.name), ['Vendas', 'Suporte longo']);
});

test('reset sets teams.json aside so re-picking the folder brings back no teams', () => {
  const home = tmpHome();
  const store = storeAt(home, { now: () => Date.UTC(2026, 0, 2, 3, 4, 5) });
  store.upsert({ name: 'Vendas', scope: '', add: ['ana'] });
  const moved = store.retire();
  assert.equal(moved, `${teamsPath(home)}.reset-2026-01-02T03-04-05-000Z`);
  assert.equal(fs.existsSync(teamsPath(home)), false);
  assert.equal(JSON.parse(fs.readFileSync(moved, 'utf8')).teams[0].name, 'Vendas');
  assert.deepEqual(store.read().teams, []);
  assert.deepEqual(storeAt(home).read().teams, []);
  // Nothing to retire: null, no throw.
  assert.equal(store.retire(), null);
});

test('reset also sets aside the backup and the delivery log, so a damaged file cannot bring old teams back', () => {
  const home = tmpHome();
  const store = storeAt(home, { now: () => Date.UTC(2026, 0, 2, 3, 4, 5) });
  store.upsert({ name: 'Vendas', scope: '', add: ['ana'] });
  store.upsert({ name: 'Suporte', scope: '', add: ['bia'] }); // second write leaves a .bak
  fs.writeFileSync(teamsDeliveredPath(home), '{}');
  assert.ok(fs.existsSync(`${teamsPath(home)}.bak`));
  const moved = store.retire();
  assert.equal(fs.existsSync(`${teamsPath(home)}.bak`), false);
  assert.equal(fs.existsSync(teamsDeliveredPath(home)), false);
  assert.ok(fs.existsSync(`${moved}.bak`));
  assert.ok(fs.existsSync(`${moved}.delivered`));
  // A damaged teams.json written after the reset falls back to empty, not the old teams.
  fs.writeFileSync(teamsPath(home), '{not json');
  const fresh = storeAt(home, { now: () => Date.UTC(2026, 0, 2, 3, 4, 6) });
  assert.deepEqual(quiet(() => fresh.read()).teams, []);
});

test('moving the home folder copies the teams files with the roster', () => {
  const { HOME_MOVE_ENTRIES } = loadTs('src/main/homeMove.ts');
  for (const name of ['hive', 'palace', 'roster.json', 'roster-backups', 'teams.json', 'teams.json.bak', 'teams.delivered.json']) {
    assert.ok(HOME_MOVE_ENTRIES.includes(name), name);
  }
  // The same copy index.ts runs (cpSync over HOME_MOVE_ENTRIES), between two temp homes.
  const oldHome = tmpHome();
  const newHome = tmpHome();
  const store = storeAt(oldHome);
  store.upsert({ name: 'Vendas', scope: 'Leads.', add: ['ana'] });
  store.upsert({ name: 'Suporte', scope: '', add: ['bia'] });
  fs.writeFileSync(teamsDeliveredPath(oldHome), '{}');
  for (const sub of HOME_MOVE_ENTRIES) {
    const src = path.join(oldHome, sub);
    if (!fs.existsSync(src)) continue;
    fs.cpSync(src, path.join(newHome, sub), { recursive: true, force: true, dereference: false });
  }
  for (const name of ['teams.json', 'teams.json.bak', 'teams.delivered.json']) {
    assert.ok(fs.existsSync(path.join(newHome, name)), name);
  }
  assert.deepEqual(storeAt(newHome).read().teams.map((t) => t.name), ['Vendas', 'Suporte']);
  const index = fs.readFileSync(path.resolve(__dirname, '..', 'src/main/index.ts'), 'utf8');
  assert.match(index, /for \(const sub of HOME_MOVE_ENTRIES\)/);
  assert.match(index, /teams\.retire\(\)/);
});

test('an unreadable file refuses every write and keeps every team and member', { skip: !canChmodBlock && 'running as root' }, () => {
  const home = tmpHome();
  const store = storeAt(home);
  const a = store.upsert({ name: 'Vendas', scope: 'Leads.', add: ['ana', 'bia'] });
  const b = store.upsert({ name: 'Suporte', scope: '', add: ['cid'] });
  const before = fs.readFileSync(teamsPath(home), 'utf8');
  const bakBefore = fs.readFileSync(`${teamsPath(home)}.bak`, 'utf8');
  fs.chmodSync(teamsPath(home), 0o000);
  try {
    const writes = [
      store.upsert({ name: 'Novo', scope: '' }),
      store.assign('dan', a.id),
      store.remove(b.id),
      storeAt(home).upsert({ name: 'Outro', scope: '' })
    ];
    for (const r of writes) {
      assert.equal(r.ok, false);
      assert.equal(r.error, 'unreadable');
    }
    // A store that already read the file keeps serving the last good file.
    assert.deepEqual(store.read().teams.map((t) => t.name), ['Vendas', 'Suporte']);
    assert.deepEqual(store.read().members, { ana: a.id, bia: a.id, cid: b.id });
  } finally {
    fs.chmodSync(teamsPath(home), 0o644);
  }
  assert.equal(fs.readFileSync(teamsPath(home), 'utf8'), before);
  assert.equal(fs.readFileSync(`${teamsPath(home)}.bak`, 'utf8'), bakBefore);
  assert.deepEqual(fs.readdirSync(home).filter((n) => n.includes('.damaged-')), []);
  // Readable again: writes go through and nothing was lost.
  assert.equal(store.assign('dan', a.id).ok, true);
  assert.deepEqual(onDisk(home).members, { ana: a.id, bia: a.id, cid: b.id, dan: a.id });
});

test('a transient read error is not cached: the next read sees the file again', () => {
  const home = tmpHome();
  const store = storeAt(home);
  const a = store.upsert({ name: 'Vendas', scope: '', add: ['ana'] });
  // A cold store (a restart) that hits EMFILE on its first read.
  const cold = storeAt(home);
  const real = fs.readFileSync;
  fs.readFileSync = (p, ...rest) => {
    if (String(p) === teamsPath(home)) { const e = new Error('EMFILE'); e.code = 'EMFILE'; throw e; }
    return real(p, ...rest);
  };
  try {
    assert.deepEqual(cold.read().teams, []); // nothing good known yet
    assert.equal(cold.upsert({ name: 'Novo', scope: '' }).error, 'unreadable');
    assert.deepEqual(store.read().members, { ana: a.id }); // warm store: last good
  } finally {
    fs.readFileSync = real;
  }
  // Same stat key as before the error, yet the file is read for real now.
  assert.deepEqual(cold.read().teams.map((t) => t.name), ['Vendas']);
  assert.deepEqual(cold.read().members, { ana: a.id });
  assert.deepEqual(onDisk(home).teams.map((t) => t.name), ['Vendas']);
});

test('a damaged file falls back to teams.json.bak, and a write never backs up damaged bytes', () => {
  const home = tmpHome();
  const store = storeAt(home);
  const a = store.upsert({ name: 'Vendas', scope: '', add: ['ana'] });
  store.upsert({ name: 'Suporte', scope: '' }); // .bak now holds [Vendas]
  fs.writeFileSync(teamsPath(home), '{ broken');
  quiet(() => {
    assert.deepEqual(store.read().teams.map((t) => t.name), ['Vendas']);
    const r = store.assign('bia', a.id);
    assert.equal(r.ok, true);
  });
  // The write started from the .bak, and the .bak still holds the good copy.
  assert.deepEqual(onDisk(home).members, { ana: a.id, bia: a.id });
  const bak = JSON.parse(fs.readFileSync(`${teamsPath(home)}.bak`, 'utf8'));
  assert.deepEqual(bak.teams.map((t) => t.name), ['Vendas']);
  const damaged = fs.readdirSync(home).filter((n) => n.startsWith('teams.json.damaged-'));
  assert.equal(damaged.length, 1);
  assert.equal(fs.readFileSync(path.join(home, damaged[0]), 'utf8'), '{ broken');
});
