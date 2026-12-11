'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');
const { AGENT_TEMPLATES, TEMPLATE_CATEGORY_ORDER, TEMPLATE_CATEGORY_LABEL, templateManifest } = loadTs('src/shared/agentTemplates.ts');
const { validateHireManifest } = loadTs('src/shared/hire.ts');

const library = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'resources', 'skill-library', 'catalog.json'), 'utf8'));
const libraryIds = new Set(library.entries.map((e) => e.id));

const LOCALES = ['pt-BR', 'en', 'es'];
const localeTemplates = (loc) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/i18n/locales', `${loc}.json`), 'utf8')).agentTemplates;
// The built-in sprites a template may wear (BuiltinCharacterName in castRoster.ts).
// An unknown one would pass the manifest check and fall back silently in the UI.
// 'michael' is left out on purpose: it is the orchestrator's face.
const TEMPLATE_CHARACTERS = new Set(['jim', 'pam', 'dwight', 'kevin', 'angela', 'oscar', 'stanley', 'phyllis', 'andy', 'kelly', 'ryan', 'toby', 'creed', 'meredith']);
const ACCENTS = new Set(['coral', 'mint', 'sky', 'lemon', 'lilac', 'peach']);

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

test('every template wears a built-in character and a known accent', () => {
  const roster = fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/scene/office/castRoster.ts'), 'utf8');
  for (const c of TEMPLATE_CHARACTERS) assert.ok(roster.includes(`'${c}'`), `castRoster.ts no longer lists ${c}`);
  for (const t of AGENT_TEMPLATES) {
    assert.ok(TEMPLATE_CHARACTERS.has(t.character), `${t.id}: unknown character ${t.character}`);
    assert.ok(ACCENTS.has(t.accent), `${t.id}: unknown accent ${t.accent}`);
  }
});

test('every template sits in a listed category and every category is labelled', () => {
  assert.equal(new Set(TEMPLATE_CATEGORY_ORDER).size, TEMPLATE_CATEGORY_ORDER.length, 'a category is listed twice');
  assert.deepEqual([...TEMPLATE_CATEGORY_ORDER].sort(), Object.keys(TEMPLATE_CATEGORY_LABEL).sort());
  for (const t of AGENT_TEMPLATES) {
    assert.ok(TEMPLATE_CATEGORY_ORDER.includes(t.category), `${t.id}: category ${t.category} is not in TEMPLATE_CATEGORY_ORDER`);
    // 'category' holds the labels inside the agentTemplates namespace.
    assert.notEqual(t.id, 'category');
  }
  for (const cat of TEMPLATE_CATEGORY_ORDER) {
    assert.ok(AGENT_TEMPLATES.some((t) => t.category === cat), `category ${cat} has no template`);
  }
  for (const loc of LOCALES) {
    const d = localeTemplates(loc);
    for (const cat of TEMPLATE_CATEGORY_ORDER) assert.ok(d.category[cat], `${loc}: category ${cat} has no label`);
    assert.deepEqual(Object.keys(d.category).sort(), [...TEMPLATE_CATEGORY_ORDER].sort(), `${loc}: category labels differ from the listed categories`);
    const ids = AGENT_TEMPLATES.map((t) => t.id).sort();
    assert.deepEqual(Object.keys(d).filter((k) => k !== 'category').sort(), ids, `${loc}: template texts differ from the templates in the data file`);
  }
  assert.equal(localeTemplates('pt-BR').category.operations, TEMPLATE_CATEGORY_LABEL.operations);
});

test('card texts fit the card in the three languages and open as a valid manifest', () => {
  for (const loc of LOCALES) {
    const d = localeTemplates(loc);
    for (const t of AGENT_TEMPLATES) {
      const x = d[t.id];
      assert.ok([...x.role].length <= 60, `${loc}: ${t.id}.role has ${[...x.role].length} characters (max 60)`);
      assert.ok([...x.result].length <= 110, `${loc}: ${t.id}.result has ${[...x.result].length} characters (max 110)`);
      // The renderer passes the translated text into the manifest, so its limits apply per language.
      const v = validateHireManifest(templateManifest(t, { name: x.name, role: x.role, goal: x.goal }));
      assert.equal(v.ok, true, `${loc}: ${t.id}: ${v.errors.join('; ')}`);
    }
  }
});

test('every goal is a full standing instruction in the three languages', () => {
  for (const loc of LOCALES) {
    const d = localeTemplates(loc);
    for (const t of AGENT_TEMPLATES) {
      const n = [...d[t.id].goal].length;
      assert.ok(n >= 350 && n <= 650, `${loc}: ${t.id}.goal has ${n} characters (350 to 650)`);
    }
  }
});
