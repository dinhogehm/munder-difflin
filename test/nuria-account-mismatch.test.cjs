'use strict';
// "Entrar com a Nuria" §3.4: a re-sign-in after the session ended is compared
// with the account this app was using before anything is swapped.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startFakeAs } = require('./helpers/nuria-fake-as.cjs');
const { harness, memorySecrets, shared } = require('./helpers/nuria-harness.cjs');

let as;
test.beforeEach(async () => { as = await startFakeAs(); });
test.afterEach(async () => { await as.close(); });

/** Signed in as the fake AS's account, then the server ends the session. */
async function expiredRun() {
  let skew = 0;
  const secrets = memorySecrets();
  const h = harness(as, { secrets, deps: { now: () => Date.now() + skew } });
  assert.deepEqual(await h.auth.signIn('en'), { ok: true });
  h.auth.setMcpAllowed(true);
  skew = (as.opts.expiresIn - 30) * 1000;
  as.failNext('token', 'invalid_grant');
  await h.auth.getAccessToken();
  skew = 0;
  const s = h.auth.getState();
  assert.equal(s.status, 'signedOut');
  assert.equal(s.reason, 'expired');
  return h;
}

test('the same account signing in again is adopted at once, and keeps its MCP opt-in', async () => {
  const h = await expiredRun();
  assert.deepEqual(await h.auth.signIn('en'), { ok: true });
  const s = h.auth.getState();
  assert.equal(s.status, 'signedIn');
  assert.equal(s.mismatch, undefined);
  assert.equal(s.mcpAllowed, true);
  assert.ok(h.session(), 'sealed');
});

test('a different account is held unsaved; "keepOld" throws it away', async () => {
  const h = await expiredRun();
  as.opts.account = { sub: 'user-2', email: 'outra@example.test', name: 'Outra Pessoa', workspace_id: 'ws-2' };
  assert.deepEqual(await h.auth.signIn('en'), { ok: true });
  let s = h.auth.getState();
  assert.equal(s.status, 'signedOut', 'nothing swapped yet');
  assert.equal(s.mismatch.from.email, 'person@example.test');
  assert.equal(s.mismatch.to.email, 'outra@example.test');
  assert.equal(h.session(), null, 'the new tokens were not sealed');
  assert.ok(h.logs.includes('account_mismatch'));
  // No token in the public state, mismatch included.
  assert.ok(!JSON.stringify(s).includes('eyJ'));
  assert.deepEqual(h.auth.resolveMismatch('keepOld'), { ok: true });
  s = h.auth.getState();
  assert.equal(s.mismatch, undefined);
  assert.equal(s.status, 'signedOut');
  assert.equal(h.session(), null);
  assert.equal(h.auth.isSignedIn(), false);
});

test('"useNew" adopts the other account (sealed, MCP opt-in back to off)', async () => {
  const h = await expiredRun();
  as.opts.account = { sub: 'user-2', email: 'outra@example.test' };
  await h.auth.signIn('en');
  assert.ok(h.auth.hasPendingSwitch());
  assert.deepEqual(h.auth.resolveMismatch('useNew'), { ok: true });
  const s = h.auth.getState();
  assert.equal(s.status, 'signedIn');
  assert.equal(s.account.sub, 'user-2');
  assert.equal(s.mcpAllowed, false);
  assert.equal(h.session().account.sub, 'user-2');
  assert.equal(h.auth.hasPendingSwitch(), false);
});

test('unknown identity on either side counts as a different account', async () => {
  const h = await expiredRun();
  // Same person, but the new token carries no sub: cannot be proven the same.
  as.opts.account = { email: 'person@example.test' };
  await h.auth.signIn('en');
  assert.ok(h.auth.getState().mismatch, 'held for the person to decide');
  assert.equal(shared.sameAccount({ sub: 'a' }, {}), false);
  assert.equal(shared.sameAccount({ sub: 'a', workspaceId: 'w1' }, { sub: 'a', workspaceId: 'w2' }), false);
});

test('a first sign-in (nothing before it this run) never asks', async () => {
  const h = harness(as, {});
  as.opts.account = { email: 'x@example.test' };
  assert.deepEqual(await h.auth.signIn('en'), { ok: true });
  assert.equal(h.auth.getState().status, 'signedIn');
  assert.equal(h.auth.getState().mismatch, undefined);
});

test('a new sign-in attempt drops a held account; resolveMismatch without one is refused', async () => {
  const h = await expiredRun();
  as.opts.account = { sub: 'user-2' };
  await h.auth.signIn('en');
  assert.ok(h.auth.hasPendingSwitch());
  h.auth.signIn('en', {}).catch(() => undefined);
  assert.equal(h.auth.hasPendingSwitch(), false);
  h.auth.cancel();
  assert.deepEqual(h.auth.resolveMismatch('useNew'), { ok: false });
});

test('IPC: resolveMismatch takes only useNew/keepOld; setMcpConsent only the enum and a boolean', async () => {
  const { loadTs } = { loadTs: require('./load-ts.cjs') };
  const { registerNuriaAuthIpc } = loadTs('src/main/nuriaAuthIpc.ts');
  const handlers = new Map();
  const calls = [];
  registerNuriaAuthIpc({ handle: (c, fn) => handlers.set(c, fn) }, {
    auth: { getState: () => ({ status: 'signedOut', phase: 'idle' }), signIn: () => ({}), retryFresh: () => ({}), reopen: () => ({}), authorizeUrl: () => null, cancel: () => ({}) },
    isTrustedSender: (e) => e.trusted === true,
    writeClipboard: () => undefined,
    openExternal: () => undefined,
    resolveMismatch: (c) => { calls.push(['mismatch', c]); return { ok: true }; },
    setMcpConsent: (c, accept) => { calls.push(['consent', c, accept]); return { ok: true }; }
  });
  const trusted = { trusted: true };
  assert.deepEqual(await handlers.get('nuriaAuth:resolveMismatch')(trusted, 'useNew'), { ok: true });
  assert.deepEqual(await handlers.get('nuriaAuth:resolveMismatch')(trusted, 'drop table'), { ok: false, error: 'invalid' });
  assert.deepEqual(await handlers.get('nuriaAuth:resolveMismatch')({ trusted: false }, 'useNew'), { ok: false, error: 'forbidden' });
  assert.deepEqual(await handlers.get('nuriaAuth:setMcpConsent')(trusted, { choice: 'god', acceptScope: 'yes' }), { ok: true });
  assert.deepEqual(await handlers.get('nuriaAuth:setMcpConsent')(trusted, { choice: 'everyone' }), { ok: false, error: 'invalid' });
  assert.deepEqual(await handlers.get('nuriaAuth:setMcpConsent')({ trusted: false }, { choice: 'all' }), { ok: false, error: 'forbidden' });
  // A non-boolean acceptScope is false.
  assert.deepEqual(calls, [['mismatch', 'useNew'], ['consent', 'god', false]]);
});

test('a sign-in started while a session is live is compared too: another account is held, the live one stays', async () => {
  const h = harness(as);
  assert.deepEqual(await h.auth.signIn('en'), { ok: true });
  h.auth.setMcpAllowed(true);
  const live = h.session();
  as.opts.account = { sub: 'user-2', email: 'outra@example.test', name: 'Outra Pessoa', workspace_id: 'ws-2' };
  assert.deepEqual(await h.auth.signIn('en'), { ok: true });
  const s = h.auth.getState();
  assert.equal(s.status, 'signedIn', 'the running session is untouched');
  assert.equal(s.account.email, 'person@example.test');
  assert.equal(s.mismatch.from.email, 'person@example.test');
  assert.equal(s.mismatch.to.email, 'outra@example.test');
  assert.deepEqual(h.session(), live, 'nothing sealed over it');
  assert.deepEqual(h.auth.resolveMismatch('keepOld'), { ok: true });
  assert.equal(h.auth.getState().account.email, 'person@example.test');
  assert.equal(h.auth.getState().mismatch, undefined);
});

test('the same account signing in again while live is adopted and keeps its opt-in', async () => {
  const h = harness(as);
  assert.deepEqual(await h.auth.signIn('en'), { ok: true });
  h.auth.setMcpAllowed(true);
  assert.deepEqual(await h.auth.signIn('en'), { ok: true });
  const s = h.auth.getState();
  assert.equal(s.mismatch, undefined);
  assert.equal(s.mcpAllowed, true);
});

test('the MCP card is offered once per account: remembered across sign-out and restart, hashed, not for a new account', async () => {
  const secrets = memorySecrets();
  const h = harness(as, { secrets });
  await h.auth.signIn('en');
  assert.equal(h.auth.getState().mcpOffered, undefined, 'not answered yet');
  // "Agora não".
  h.auth.setMcpAllowed(false);
  assert.equal(h.auth.getState().mcpOffered, true);
  await h.auth.signOut();
  // Relaunch, same account.
  const h2 = harness(as, { secrets });
  h2.auth.init();
  await h2.auth.signIn('en');
  assert.equal(h2.auth.getState().mcpOffered, true, 'never offered again to this account');
  const stored = secrets.map.get(shared.NURIA_MCP_OFFERED_REF);
  assert.ok(stored && !/person@|user-1|ws-1|Pessoa/.test(stored), 'no account data at rest');
  await h2.auth.signOut();
  // Another account on the same install is asked.
  as.opts.account = { sub: 'user-2', email: 'outra@example.test', workspace_id: 'ws-2' };
  const h3 = harness(as, { secrets });
  h3.auth.init();
  await h3.auth.signIn('en');
  assert.equal(h3.auth.getState().mcpOffered, undefined);
});

test('across a relaunch: a different account at the door is still asked about (the last account is remembered, sealed)', async () => {
  const h = await expiredRun();
  // Quit and start again: a new core on the same store, nothing in memory.
  const next = harness(as, { secrets: h.secrets });
  assert.equal(next.auth.init().status, 'signedOut');
  const stored = h.secrets.map.get(shared.NURIA_LAST_ACCOUNT_REF);
  assert.ok(stored, 'the last account is remembered');
  const parsed = JSON.parse(stored);
  assert.match(parsed.key, /^[0-9a-f]{32}$/, 'identity hashed');
  assert.ok(!stored.includes('user-1') && !stored.includes('ws-1'), 'no sub or workspace id at rest');
  assert.ok(!stored.includes('eyJ'), 'no token');
  as.opts.account = { sub: 'user-2', email: 'outra@example.test', workspace_id: 'ws-2' };
  assert.deepEqual(await next.auth.signIn('en'), { ok: true });
  const s = next.auth.getState();
  assert.equal(s.status, 'signedOut', 'B is not adopted silently');
  assert.equal(s.mismatch.from.email, 'person@example.test');
  assert.equal(s.mismatch.to.email, 'outra@example.test');
  assert.equal(next.session(), null);
});

test('across a relaunch: the same account is adopted at once and keeps its MCP opt-in', async () => {
  const h = await expiredRun();
  const next = harness(as, { secrets: h.secrets });
  next.auth.init();
  assert.deepEqual(await next.auth.signIn('en'), { ok: true });
  const s = next.auth.getState();
  assert.equal(s.status, 'signedIn');
  assert.equal(s.mismatch, undefined);
  assert.equal(s.mcpAllowed, true);
});

test('across a relaunch: an account with no identity counts as different', async () => {
  const h = await expiredRun();
  const next = harness(as, { secrets: h.secrets });
  next.auth.init();
  as.opts.account = { email: 'person@example.test' };
  await next.auth.signIn('en');
  assert.ok(next.auth.getState().mismatch);
});

test('an explicit "Sair" forgets the last account: the next sign-in, whoever it is, is not asked about', async () => {
  const h = harness(as);
  await h.auth.signIn('en');
  await h.auth.signOut();
  assert.equal(h.secrets.map.get(shared.NURIA_LAST_ACCOUNT_REF), undefined);
  const next = harness(as, { secrets: h.secrets });
  next.auth.init();
  as.opts.account = { sub: 'user-2', email: 'outra@example.test' };
  assert.deepEqual(await next.auth.signIn('en'), { ok: true });
  assert.equal(next.auth.getState().status, 'signedIn');
  assert.equal(next.auth.getState().mismatch, undefined);
});

test('tokens that are dropped are revoked: "keepOld" revokes B; "useNew" over a live A revokes A', async () => {
  const h = harness(as);
  await h.auth.signIn('en');
  const a = h.session().refreshToken;
  as.opts.account = { sub: 'user-2', email: 'outra@example.test' };
  await h.auth.signIn('en');
  assert.ok(h.auth.hasPendingSwitch());
  const liveBefore = new Set([...as.refresh.entries()].filter(([, v]) => v.live).map(([k]) => k));
  assert.equal(liveBefore.size, 2, 'A and B are both live at the server');
  h.auth.resolveMismatch('keepOld');
  await h.auth.settleRevocations();
  const b = [...liveBefore].find((k) => k !== a);
  assert.deepEqual(as.revoked.map((x) => x.token), [b], 'B revoked, A untouched');
  assert.equal(h.session().refreshToken, a);

  await h.auth.signIn('en');
  const c = [...as.refresh.entries()].filter(([k, v]) => v.live && k !== a).map(([k]) => k)[0];
  assert.deepEqual(h.auth.resolveMismatch('useNew'), { ok: true });
  await h.auth.settleRevocations();
  assert.ok(as.revoked.map((x) => x.token).includes(a), 'A revoked when replaced');
  assert.equal(h.session().refreshToken, c);
  const live = [...as.refresh.entries()].filter(([, v]) => v.live).map(([k]) => k);
  assert.deepEqual(live, [c], 'only the adopted session stays live');
});
