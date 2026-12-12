'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');
const { AGENT_TEMPLATES, templateManifest } = loadTs('src/shared/agentTemplates.ts');
const { validateHireManifest } = loadTs('src/shared/hire.ts');
const { characterLabel, importErrorFile, isDraftForApproval, manifestSummary, templateSummary, safeHttpsUrl } = loadTs('src/shared/storeDetails.ts');

const locale = (loc) => JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'src/renderer/src/i18n/locales', `${loc}.json`), 'utf8'));

test('draft notice follows the goal text, in any of the three languages', () => {
  assert.equal(isDraftForApproval('Tudo é rascunho para eu aprovar'), true);
  assert.equal(isDraftForApproval('Everything is a draft for me to approve'), true);
  assert.equal(isDraftForApproval('Todo es un borrador que usted aprueba'), true);
  assert.equal(isDraftForApproval('Resume the thread'), false);
  assert.equal(isDraftForApproval('Escreva um rascunho e não publique'), false, 'a draft word alone does not promise approval');
  assert.equal(isDraftForApproval('A draft, which I approve'), true);
  assert.equal(isDraftForApproval(undefined), false);
});

test('the draft notice appears on exactly these templates (a goal change must be reviewed here)', () => {
  const ids = AGENT_TEMPLATES.filter((t) => isDraftForApproval(t.goal)).map((t) => t.id).sort();
  assert.deepEqual(ids, ['account-manager', 'billing-questions', 'case-study-writer', 'churn-rescuer', 'collections-agent', 'content-writer', 'customer-onboarding', 'debt-renegotiator', 'email-marketer', 'employee-onboarding', 'incident-communicator', 'invoice-copy', 'nps-follow-up', 'outbound-prospector', 'plan-change', 'process-documenter', 'proposal-writer', 'refund-cancellation', 'renewal-manager', 'sales-follow-up', 'social-media', 'status-reporter', 'support-replier', 'technical-diagnostician']);
});

test('importErrorFile keeps only the file name of a main-process error', () => {
  assert.equal(importErrorFile('bad.json: could not read manifest: SyntaxError: x'), 'bad.json');
  assert.equal(importErrorFile('bad.json'), 'bad.json');
});

test('manifestSummary lists what a validated manifest will set up', () => {
  const v = validateHireManifest({
    spec: 'munder-difflin/hire@1', name: 'Docs', goal: 'g', provider: 'claude', model: 'claude-sonnet-4-6',
    commandFlags: ['--verbose'], skills: ['md-audit'], mcpServers: ['fetch'], author: 'Ana', homepage: 'https://example.com/x'
  });
  assert.equal(v.ok, true, v.errors.join('; '));
  const rows = manifestSummary({ ...v.manifest, tokenCap: 5000, capabilities: ['web'], accent: '#ff0000' }, v.consentRequired);
  const keys = rows.map((r) => r.key);
  for (const k of ['engine', 'model', 'flags', 'skills', 'mcp', 'author', 'homepage', 'tokenCap', 'capabilities', 'accent']) assert.ok(keys.includes(k), k);
  assert.deepEqual(rows.find((r) => r.key === 'flags').items.map((i) => i.text), ['--verbose']);
});

test('manifestSummary flags servers that need consent and skips empty fields', () => {
  const rows = manifestSummary({ spec: 'munder-difflin/hire@1', name: 'X', mcpServers: ['a', 'b'] }, ['b']);
  assert.deepEqual(rows.find((r) => r.key === 'mcp').items, [{ text: 'a', consent: false }, { text: 'b', consent: true }]);
  assert.deepEqual(manifestSummary({ spec: 'munder-difflin/hire@1', name: 'X' }), []);
});

test('templateSummary gives character and suggested skills', () => {
  const tpl = AGENT_TEMPLATES.find((t) => t.skills.length > 0);
  const rows = templateSummary(tpl);
  assert.equal(rows[0].key, 'character');
  assert.equal(rows[1].key, 'skillsSuggested', 'template skills are suggestions, not enabled on import');
  assert.ok(!rows.some((r) => r.key === 'skills'));
  assert.deepEqual(rows[1].items.map((i) => i.text), tpl.skills);
  assert.equal(validateHireManifest(templateManifest(tpl)).ok, true);
});

test('character shows as a display name and isolation uses an i18n value', () => {
  assert.equal(characterLabel('dwight'), 'Dwight');
  const rows = manifestSummary({ spec: 'munder-difflin/hire@1', name: 'X', character: 'pam', isolate: true });
  assert.equal(rows.find((r) => r.key === 'character').items[0].text, 'Pam');
  assert.equal(rows.find((r) => r.key === 'isolate').valueKey, 'isolateValue');
});

test('only https links open from a details view', () => {
  assert.equal(safeHttpsUrl('https://example.com/a'), 'https://example.com/a');
  for (const u of ['http://example.com', 'javascript:alert(1)', 'file:///etc/passwd', 'nope', '', undefined]) assert.equal(safeHttpsUrl(u), null, String(u));
});

test('the details strings exist in all three languages with the same keys', () => {
  const flat = (o, p = '') => Object.entries(o).flatMap(([k, v]) => (typeof v === 'object' ? flat(v, `${p}${k}.`) : [`${p}${k}`]));
  const ref = flat(locale('pt-BR').shell).sort();
  assert.ok(ref.includes('detailsView.goal') && ref.includes('importFromFile'));
  for (const loc of ['en', 'es']) assert.deepEqual(flat(locale(loc).shell).sort(), ref, loc);
  // Every row label the helpers can emit has a label.
  const labels = Object.keys(locale('pt-BR').shell.detailsView);
  for (const k of ['engine', 'model', 'flags', 'skills', 'mcp', 'author', 'homepage', 'character', 'isolate', 'tokenCap', 'capabilities', 'accent', 'skillsSuggested', 'isolateValue']) assert.ok(labels.includes(k), k);
});

test('the template skills row is labelled as suggestions in every language', () => {
  for (const loc of ['pt-BR', 'en', 'es']) {
    const d = locale(loc).shell.detailsView;
    assert.ok(d.skillsSuggested, `${loc}: skillsSuggested`);
    assert.notEqual(d.skillsSuggested, d.skills, `${loc}: suggested label must differ from the installed-skills label`);
  }
  assert.equal(locale('en').shell.detailsView.skillsSuggested, 'Suggested skills');
  assert.equal(locale('pt-BR').shell.detailsView.skillsSuggested, 'Habilidades sugeridas');
  assert.ok(locale('en').shell.closeCancelsBatch && locale('pt-BR').shell.closeCancelsBatch && locale('es').shell.closeCancelsBatch);
});
