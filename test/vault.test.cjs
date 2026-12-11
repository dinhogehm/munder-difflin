'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');
const { createVault } = loadTs('src/main/vault.ts');
const { parseCsv, parseLoginCsv } = loadTs('src/shared/vaultCsv.ts');
const { vaultAgentAllowed, cardNumberProblem, totpKeyProblem } = loadTs('src/shared/vault.ts');

// An in-memory stand-in for the sealed store: a value opens only for the use it was sealed for.
function memStore() {
  const m = new Map();
  let n = 0;
  const key = (use) => JSON.stringify(use);
  return {
    m,
    listRefs: () => [...m.keys()],
    get: (ref, use) => (m.has(ref) && m.get(ref).use === key(use) ? m.get(ref).value : undefined),
    set: (ref, use, value) => { m.set(ref, { use: key(use), value }); return { ok: true }; },
    remove: (ref) => { m.delete(ref); },
    newId: () => `item-${String(++n).padStart(4, '0')}`,
    now: () => 1000 + n
  };
}

const VISA = '4111 1111 1111 1111';

test('a login is saved sealed for the app, listed and viewed without its secrets', () => {
  const s = memStore();
  const v = createVault(s);
  const r = v.save({ kind: 'login', site: 'https://app.example.com', username: 'ana', password: 'p4ss', totpKey: 'JBSWY3DPEHPK3PXP' });
  assert.equal(r.ok, true);
  const [row] = v.list();
  assert.equal(row.kind, 'login');
  assert.equal(row.subtitle, 'ana');
  assert.equal(JSON.stringify(v.list()).includes('p4ss'), false);
  const view = v.view(r.value);
  assert.equal(view.hasPassword, true);
  assert.equal(view.hasTotp, true);
  assert.equal('password' in view, false);
  assert.equal('totpKey' in view, false);
  // Sealed for the app only: not readable as an agent's environment.
  assert.equal(s.get(`vault:${r.value}`, { kind: 'env' }), undefined);
});

test('saving with a blank password keeps the saved one', () => {
  const s = memStore();
  const v = createVault(s);
  const { value: id } = v.save({ kind: 'login', site: 'example.com', username: 'a', password: 'secret1' });
  assert.equal(v.save({ kind: 'login', id, site: 'example.com', username: 'b', password: '' }).ok, true);
  const raw = JSON.parse(s.get(`vault:${id}`, { kind: 'app' }));
  assert.equal(raw.password, 'secret1');
  assert.equal(raw.username, 'b');
});

test('a card checks its number and expiry and shows only the last four', () => {
  const v = createVault(memStore());
  assert.equal(v.save({ kind: 'card', label: 'Empresa', number: '4111 1111 1111 1112', expMonth: '12', expYear: '29' }).ok, false);
  assert.equal(v.save({ kind: 'card', label: 'Empresa', number: VISA, expMonth: '13', expYear: '29' }).ok, false);
  const r = v.save({ kind: 'card', label: 'Empresa', holder: 'Ana', number: VISA, expMonth: '12', expYear: '29', cvc: '123' });
  assert.equal(r.ok, true);
  const view = v.view(r.value);
  assert.equal(view.last4, '1111');
  assert.equal(view.expYear, '2029');
  assert.equal('number' in view || 'cvc' in view, false);
  assert.match(v.list()[0].subtitle, /•••• 1111/);
});

test('a card billing contact must be a saved contact', () => {
  const v = createVault(memStore());
  assert.equal(v.save({ kind: 'card', number: VISA, expMonth: '01', expYear: '30', billingContactId: 'item-9999' }).ok, false);
  const c = v.save({ kind: 'contact', label: 'Casa', fullName: 'Ana', city: 'Recife', country: 'BR', email: 'ana@example.com' });
  assert.equal(v.save({ kind: 'card', number: VISA, expMonth: '01', expYear: '30', billingContactId: c.value }).ok, true);
});

test('API keys keep the env: ref agents read, with their agents and notes beside', () => {
  const s = memStore();
  const v = createVault(s);
  const r = v.save({ kind: 'apiKey', name: 'SENDGRID_API_KEY', value: 'sk-1', notes: 'conta X', agents: ['a1'] });
  assert.equal(r.ok, true);
  assert.equal(r.value, 'env:SENDGRID_API_KEY');
  assert.equal(s.get('env:SENDGRID_API_KEY', { kind: 'env' }), 'sk-1');
  assert.equal(v.keyAllowed('SENDGRID_API_KEY', 'a1'), true);
  assert.equal(v.keyAllowed('SENDGRID_API_KEY', 'a2'), false);
  // A key saved before the vault (no meta) is every agent's.
  s.set('env:LEGACY_TOKEN', { kind: 'env' }, 'x');
  assert.equal(v.keyAllowed('LEGACY_TOKEN', 'anyone'), true);
  // Renaming moves the value and drops the old refs.
  assert.equal(v.save({ kind: 'apiKey', id: 'env:SENDGRID_API_KEY', name: 'SENDGRID_KEY', value: '' }).ok, true);
  assert.equal(s.get('env:SENDGRID_KEY', { kind: 'env' }), 'sk-1');
  assert.equal(s.m.has('env:SENDGRID_API_KEY') || s.m.has('vaultmeta:SENDGRID_API_KEY'), false);
  // A reserved or malformed name is refused.
  assert.equal(v.save({ kind: 'apiKey', name: 'lower', value: 'x' }).ok, false);
});

test('remove deletes the item and an API key with its meta', () => {
  const s = memStore();
  const v = createVault(s);
  const { value: id } = v.save({ kind: 'contact', label: 'Casa', city: 'Recife' });
  v.save({ kind: 'apiKey', name: 'TOKEN_A', value: 'x', agents: ['a1'] });
  assert.equal(v.remove(id).ok, true);
  assert.equal(v.remove('env:TOKEN_A').ok, true);
  assert.deepEqual(v.list(), []);
  assert.equal(s.m.size, 0);
  assert.equal(v.remove('../x').ok, false);
});

test('agent scope: no list means every agent', () => {
  assert.equal(vaultAgentAllowed(null, 'x'), true);
  assert.equal(vaultAgentAllowed(['a'], 'a'), true);
  assert.equal(vaultAgentAllowed(['a'], 'b'), false);
});

test('validators', () => {
  assert.equal(cardNumberProblem(VISA), null);
  assert.notEqual(cardNumberProblem('1234'), null);
  assert.equal(totpKeyProblem('JBSW Y3DP EHPK 3PXP'), null);
  assert.equal(totpKeyProblem('otpauth://totp/x?secret=JBSWY3DPEHPK3PXP&issuer=x'), null);
  assert.notEqual(totpKeyProblem('not-a-key!'), null);
});

test('CSV: quoted fields, escaped quotes, CRLF and a BOM', () => {
  const rows = parseCsv('﻿a,b\r\n"x, y","say ""hi"""\r\n"multi\nline",z\n');
  assert.deepEqual(rows, [['a', 'b'], ['x, y', 'say "hi"'], ['multi\nline', 'z']]);
});

test('CSV: Chrome, Bitwarden and 1Password exports are read by their headers', () => {
  const chrome = 'name,url,username,password,note\nEx,https://ex.com/login,ana,pw1,\n';
  assert.deepEqual(parseLoginCsv(chrome).value.rows, [{ site: 'https://ex.com/login', username: 'ana', password: 'pw1', totpKey: '', notes: '' }]);

  const bitwarden = 'folder,favorite,type,name,notes,fields,reprompt,login_uri,login_username,login_password,login_totp\n'
    + ',,login,Ex,nota,,0,https://ex.com,bia,pw2,JBSWY3DPEHPK3PXP\n'
    + ',,note,Secure note,texto,,0,,,,\n';
  const bw = parseLoginCsv(bitwarden).value;
  assert.equal(bw.rows.length, 1);
  assert.equal(bw.skipped, 1);
  assert.equal(bw.rows[0].totpKey, 'JBSWY3DPEHPK3PXP');
  assert.equal(bw.rows[0].notes, 'nota');

  const onePassword = 'Title,Url,Username,Password,OTPAuth,Notes\nEx,ex.com,cris,pw3,,\n';
  assert.equal(parseLoginCsv(onePassword).value.rows[0].username, 'cris');

  assert.equal(parseLoginCsv('a,b\n1,2\n').ok, false);
});

test('CSV import skips duplicates and rows with a bad two-step key', () => {
  const v = createVault(memStore());
  v.save({ kind: 'login', site: 'https://ex.com', username: 'ana', password: 'pw1' });
  const csv = 'url,username,password,totp\nhttps://ex.com/login,ana,pw1,\nhttps://other.com,ana,pw9,\nhttps://bad.com,ana,pw8,!!\n';
  const r = v.importCsv(csv, ['a1']);
  assert.deepEqual(r.value, { added: 1, skipped: 2, total: 3 });
  const added = v.list().find((x) => x.title === 'https://other.com');
  assert.deepEqual(added.agents, ['a1']);
});

test('an agent only gets and reads the API keys the vault gives it', () => {
  const { apiKeyAllowed } = loadTs('src/main/vault.ts');
  const { agentSecretsRoute } = loadTs('src/main/agentSecrets.ts');
  const s = memStore();
  const v = createVault(s);
  v.save({ kind: 'apiKey', name: 'ONLY_A1', value: 'v1', agents: ['a1'] });
  v.save({ kind: 'apiKey', name: 'EVERYONE', value: 'v2' });
  const deps = (agent) => ({
    providers: [],
    listRefs: s.listRefs,
    getSecret: (ref) => s.get(ref, { kind: 'env' }),
    log: () => {},
    customAllowed: (name) => apiKeyAllowed(name, agent, (ref) => s.get(ref, { kind: 'app' }), (ref) => s.listRefs().includes(ref))
  });
  const names = (agent) => agentSecretsRoute(agent, 'list', {}, deps(agent)).body.secrets.map((x) => x.name).sort();
  assert.deepEqual(names('a1'), ['EVERYONE', 'ONLY_A1']);
  assert.deepEqual(names('a2'), ['EVERYONE']);
  assert.equal(agentSecretsRoute('a2', 'read', { name: 'ONLY_A1' }, deps('a2')).status, 404);
  assert.equal(agentSecretsRoute('a1', 'read', { name: 'ONLY_A1' }, deps('a1')).body.value, 'v1');
  // Meta that exists but cannot be opened lets no one.
  s.m.set('vaultmeta:EVERYONE', { use: 'garbled', value: 'x' });
  assert.equal(apiKeyAllowed('EVERYONE', 'a1', (ref) => s.get(ref, { kind: 'app' }), (ref) => s.listRefs().includes(ref)), false);
});
