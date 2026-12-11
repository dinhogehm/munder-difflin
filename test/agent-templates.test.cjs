'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');
const { AGENT_TEMPLATES, templateManifest } = loadTs('src/shared/agentTemplates.ts');
const { validateHireManifest } = loadTs('src/shared/hire.ts');

const library = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'resources', 'skill-library', 'catalog.json'), 'utf8'));
const libraryIds = new Set(library.entries.map((e) => e.id));

test('every template opens as a valid hire manifest', () => {
  for (const t of AGENT_TEMPLATES) {
    const v = validateHireManifest(templateManifest(t));
    assert.equal(v.ok, true, `${t.id}: ${v.errors.join('; ')}`);
  }
});

test('template ids are unique and suggested skills exist in the library', () => {
  const ids = AGENT_TEMPLATES.map((t) => t.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const t of AGENT_TEMPLATES) {
    for (const s of t.skills) assert.ok(libraryIds.has(s), `${t.id} suggests unknown skill ${s}`);
  }
});
