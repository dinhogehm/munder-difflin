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

test('every template has its text in the three languages', () => {
  for (const loc of ['pt-BR', 'en', 'es']) {
    const d = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/i18n/locales', `${loc}.json`), 'utf8')).agentTemplates;
    for (const t of AGENT_TEMPLATES) {
      for (const f of ['name', 'role', 'result', 'goal']) assert.ok(d[t.id] && d[t.id][f], `${loc}: ${t.id}.${f}`);
      assert.ok(d.category[t.category], `${loc}: category ${t.category}`);
    }
  }
  const pt = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/i18n/locales/pt-BR.json'), 'utf8')).agentTemplates;
  for (const t of AGENT_TEMPLATES) assert.equal(pt[t.id].goal, t.goal, `${t.id}: pt-BR drifted from the data file`);
});
