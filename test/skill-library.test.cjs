'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');
const { listLibrary, installFromLibrary } = loadTs('src/main/skillLibrary.ts');

const LIB = path.join(__dirname, '..', 'resources', 'skill-library');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'md-skilllib-'));

test('the shipped library lists the five skills and the pstack pack, none installed', () => {
  const root = tmp();
  const items = listLibrary(LIB, root);
  const ids = items.map((i) => i.id).sort();
  assert.deepEqual(ids, ['discernment-nudge', 'frontend-design', 'internal-comms', 'pstack', 'security-best-practices', 'security-threat-model']);
  for (const i of items) assert.equal(i.installed, 0);
  assert.equal(items.find((i) => i.id === 'pstack').total, 58);
  for (const i of items) assert.ok(['Apache-2.0', 'MIT'].includes(i.license), i.id);
});

test('every shipped skill carries its license file', () => {
  for (const id of ['security-best-practices', 'security-threat-model', 'frontend-design', 'internal-comms', 'discernment-nudge']) {
    assert.ok(fs.existsSync(path.join(LIB, 'skills', id, 'LICENSE.txt')), id);
  }
  assert.ok(fs.existsSync(path.join(LIB, 'packs', 'pstack', 'LICENSE')));
});

test('installing a skill copies its folder; a second install skips it', () => {
  const root = tmp();
  const r = installFromLibrary(LIB, 'frontend-design', root);
  assert.deepEqual(r, { ok: true, installed: 1, skipped: 0 });
  assert.ok(fs.existsSync(path.join(root, 'frontend-design', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(root, 'frontend-design', 'LICENSE.txt')));
  assert.deepEqual(installFromLibrary(LIB, 'frontend-design', root), { ok: true, installed: 0, skipped: 1 });
  assert.equal(listLibrary(LIB, root).find((i) => i.id === 'frontend-design').installed, 1);
  assert.ok(!fs.existsSync(path.join(root, '.installing')));
});

test('installing the pack copies each skill with a prefix and the pack license', () => {
  const root = tmp();
  const r = installFromLibrary(LIB, 'pstack', root);
  assert.equal(r.ok, true);
  assert.equal(r.installed, 58);
  assert.ok(fs.existsSync(path.join(root, 'pstack-tdd', 'SKILL.md')));
  assert.ok(fs.existsSync(path.join(root, 'pstack-tdd', 'LICENSE')));
  // A script keeps its executable bit.
  const st = fs.statSync(path.join(root, 'pstack-show-me-your-work', 'scripts', 'log.sh'));
  assert.ok(st.mode & 0o100);
});

test('unknown or malformed ids are refused', () => {
  const root = tmp();
  assert.equal(installFromLibrary(LIB, '../etc', root).ok, false);
  assert.equal(installFromLibrary(LIB, 'nope', root).ok, false);
  assert.equal(installFromLibrary(null, 'pstack', root).ok, false);
  assert.deepEqual(fs.readdirSync(root), []);
});
