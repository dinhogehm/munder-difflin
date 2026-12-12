'use strict';
// "Entrar com a Nuria": refresh (single-flight, rotation, generations), error classes, sign-out.
const test = require('node:test');
const assert = require('node:assert/strict');
const { startFakeAs } = require('./helpers/nuria-fake-as.cjs');
const { harness, memorySecrets, shared } = require('./helpers/nuria-harness.cjs');

let as;
test.beforeEach(async () => { as = await startFakeAs(); });
test.afterEach(async () => { await as.close(); });

/** A clock the test moves, and timers it can see and fire. */
function controlled() {
  const c = { skew: 0, timers: [] };
  c.now = () => Date.now() + c.skew;
  c.api = {
    setTimeout: (fn, ms) => { const t = { fn, ms, at: c.now() + ms, cleared: false }; c.timers.push(t); return t; },
    clearTimeout: (t) => { if (t) t.cleared = true; }
  };
  c.live = () => c.timers.filter((t) => !t.cleared && !t.fired);
  c.fireLast = () => { const t = c.live().pop(); t.fired = true; t.fn(); return t; };
  return c;
}

async function signedIn(o = {}) {
  const clock = controlled();
  const secrets = o.secrets ?? memorySecrets();
  const h = harness(as, { secrets, deps: { now: clock.now, timers: clock.api, ...(o.deps ?? {}) } });
  // The sign-in's own wait timer uses the fake timers too; the browser answers at once.
  assert.deepEqual(await h.auth.signIn('en'), { ok: true });
  h.clock = clock;
  h.nearExpiry = () => { clock.skew = (as.opts.expiresIn - 30) * 1000; };
  return h;
}

const refreshCalls = () => as.tokenBodies.filter((b) => b.grant_type === 'refresh_token');

test('a fresh token is returned without a refresh; gen is stable', async () => {
  const h = await signedIn();
  const a = await h.auth.getAccessToken();
  const b = await h.auth.getAccessToken();
  assert.equal(a.ok, true);
  assert.equal(a.token, h.session().accessToken);
  assert.equal(a.gen, b.gen);
  assert.equal(refreshCalls().length, 0);
});

test('single flight: 10 callers near expiry cause exactly one refresh', async () => {
  const h = await signedIn();
  as.opts.refreshDelayMs = 50;
  h.nearExpiry();
  const before = h.session().refreshToken;
  const results = await Promise.all(Array.from({ length: 10 }, () => h.auth.getAccessToken()));
  assert.equal(refreshCalls().length, 1);
  const tokens = new Set(results.map((r) => r.token));
  assert.equal(tokens.size, 1);
  assert.ok(results.every((r) => r.ok && r.gen === results[0].gen));
  assert.notEqual(h.session().refreshToken, before, 'rotated refresh token stored');
});

test('refresh body is exact: grant, refresh_token, client_id, resource; no scope', async () => {
  const h = await signedIn();
  const rt = h.session().refreshToken;
  h.nearExpiry();
  await h.auth.getAccessToken();
  const body = refreshCalls()[0];
  assert.deepEqual(Object.keys(body).sort(), ['client_id', 'grant_type', 'refresh_token', 'resource']);
  assert.equal(body.refresh_token, rt);
  assert.equal(body.client_id, h.session().clientId);
  assert.equal(body.resource, `${as.issuer}/mcp`);
});

test('the rotated refresh token is persisted before the new access token is handed out', async () => {
  const h = await signedIn();
  h.nearExpiry();
  const writesBefore = h.secrets.writes.length;
  const r = await h.auth.getAccessToken();
  const sessionWrites = h.secrets.writes.slice(writesBefore).filter((w) => w.ref === shared.NURIA_SESSION_REF);
  assert.equal(sessionWrites.length, 1);
  const written = JSON.parse(sessionWrites[0].text);
  assert.equal(written.accessToken, r.token);
  assert.ok(as.refresh.get(written.refreshToken).live, 'the stored refresh token is the live one');
  // The same refresh token is never sent twice.
  h.clock.skew += (as.opts.expiresIn) * 1000;
  await h.auth.getAccessToken();
  const sent = refreshCalls().map((b) => b.refresh_token);
  assert.equal(new Set(sent).size, sent.length);
});

test('JSON invalid_grant ends the session: wiped, signedOut{expired}, token calls say reauth_required', async () => {
  const h = await signedIn();
  h.nearExpiry();
  as.failNext('token', 'invalid_grant');
  const r = await h.auth.getAccessToken();
  assert.deepEqual(r, { ok: false, error: 'reauth_required' });
  assert.equal(h.session(), null);
  const st = h.auth.getState();
  assert.equal(st.status, 'signedOut');
  assert.equal(st.reason, 'expired');
  assert.ok(h.logs.includes('session_expired'));
});

test('JSON invalid_client ends the session and marks the client for re-registration (client_rotated)', async () => {
  const h = await signedIn();
  h.nearExpiry();
  as.failNext('token', 'invalid_client');
  await h.auth.getAccessToken();
  assert.equal(h.session(), null);
  assert.equal(h.client().stale, true);
  assert.ok(h.logs.includes('client_rotated'));
});

for (const [kind, code] of [['html', 'not_json'], ['html401', 'not_json'], ['500', 'server'], ['json_invalid_grant_html_ct', 'not_json']]) {
  test(`transient (${kind}): keeps the session, goes offline, backs off`, async () => {
    const h = await signedIn();
    const rec = h.session();
    h.nearExpiry();
    as.failNext('token', kind);
    const r = await h.auth.getAccessToken();
    // Still valid for 30 s: handed out while offline.
    assert.equal(r.ok, true);
    assert.equal(r.token, rec.accessToken);
    assert.deepEqual(h.session(), rec, 'record kept untouched');
    assert.equal(h.auth.getState().offline, true);
    assert.ok(h.logs.includes(`refresh_transient:${code}`), h.logs.join(','));
    const backoff = h.clock.live().pop();
    assert.equal(backoff.ms, shared.NURIA_BACKOFF_MS[0]);
    // The backoff owns retries: more callers do not hammer.
    await h.auth.getAccessToken();
    assert.equal(refreshCalls().length, 1);
  });
}

test('429 honours Retry-After (capped at 10 min)', async () => {
  const h = await signedIn();
  h.nearExpiry();
  as.failNext('token', '429', { retryAfter: 42 });
  await h.auth.getAccessToken();
  assert.equal(h.clock.live().pop().ms, 42_000);
  assert.ok(h.session());
  assert.equal(h.auth.getState().offline, true);
});

test('429 with a huge Retry-After is capped', async () => {
  const h = await signedIn();
  h.nearExpiry();
  as.failNext('token', '429', { retryAfter: 99999 });
  await h.auth.getAccessToken();
  assert.equal(h.clock.live().pop().ms, shared.NURIA_RETRY_AFTER_CAP_MS);
});

test('network error: offline, record kept, expired token is not handed out; recovery when the server returns', async () => {
  const h = await signedIn();
  const rec = h.session();
  const issuer = as.issuer;
  const port = as.port;
  await as.close();
  h.clock.skew = (3600 + 10) * 1000; // past expiry
  const r = await h.auth.getAccessToken();
  assert.deepEqual(r, { ok: false, error: 'offline' });
  assert.deepEqual(h.session(), rec);
  assert.equal(h.auth.getState().status, 'signedIn');
  assert.equal(h.auth.getState().offline, true);
  // Back off 15 s, then 30 s.
  assert.equal(h.clock.live().pop().ms, 15_000);
  h.clock.fireLast();
  await new Promise((ok) => setTimeout(ok, 100));
  assert.equal(h.clock.live().pop().ms, 30_000);
  // The server is back on the same address; the network-online nudge retries now.
  as = await startFakeAs({ port });
  as.counter = 100; // tokens differ from the first server's
  assert.equal(as.issuer, issuer);
  // Carry the live refresh token over to the new fake.
  as.refresh.set(rec.refreshToken, { clientId: rec.clientId, scope: rec.scope, live: true });
  h.auth.nudge();
  await new Promise((ok) => setTimeout(ok, 150));
  assert.equal(h.auth.getState().offline, undefined);
  const ok = await h.auth.getAccessToken();
  assert.equal(ok.ok, true);
  assert.notEqual(ok.token, rec.accessToken);
});

test('gen-tagged 401s: 5 concurrent 401s on the same gen cause 1 refresh; an old gen just gets the new token', async () => {
  const h = await signedIn();
  as.opts.refreshDelayMs = 50;
  const first = await h.auth.getAccessToken();
  const results = await Promise.all(Array.from({ length: 5 }, () => h.auth.handleUnauthorized(first.gen)));
  assert.equal(refreshCalls().length, 1);
  assert.ok(results.every((r) => r.ok && r.gen === first.gen + 1 && r.token !== first.token));
  const late = await h.auth.handleUnauthorized(first.gen);
  assert.equal(refreshCalls().length, 1, 'an old-gen 401 does not refresh again');
  assert.equal(late.token, results[0].token);
});

test('a 401 whose refresh fails transiently reports offline (the route maps it to 503)', async () => {
  const h = await signedIn();
  const first = await h.auth.getAccessToken();
  as.failNext('token', '500');
  assert.deepEqual(await h.auth.handleUnauthorized(first.gen), { ok: false, error: 'offline' });
});

test('proactive timer: due at expiry - max(60 s, 10% of lifetime)', async () => {
  const h = await signedIn();
  const t = h.clock.live().pop();
  const rec = h.session();
  const lifetime = rec.accessExpiresAt - rec.obtainedAt;
  assert.ok(Math.abs(t.at - (rec.accessExpiresAt - Math.max(60_000, lifetime / 10))) < 50, `${t.at} vs expected`);
  // Firing it refreshes and re-arms.
  h.clock.skew = t.at - Date.now();
  h.clock.fireLast();
  await new Promise((ok) => setTimeout(ok, 100));
  assert.equal(refreshCalls().length, 1);
  assert.ok(h.clock.live().length >= 1);
});

test('refreshDueAt math', () => {
  assert.equal(shared.refreshDueAt({ obtainedAt: 0, accessExpiresAt: 3_600_000 }), 3_600_000 - 360_000);
  assert.equal(shared.refreshDueAt({ obtainedAt: 0, accessExpiresAt: 300_000 }), 300_000 - 60_000);
  assert.equal(shared.refreshDueAt({ obtainedAt: 0, lastRefreshAt: 1_000_000, accessExpiresAt: 4_600_000 }), 4_600_000 - 360_000);
});

test('a refresh that finishes after sign-out does not resurrect the session', async () => {
  const h = await signedIn();
  as.opts.refreshDelayMs = 100;
  h.nearExpiry();
  const p = h.auth.getAccessToken();
  await new Promise((ok) => setTimeout(ok, 20));
  await h.auth.signOut();
  const r = await p;
  assert.equal(r.ok, false);
  assert.equal(h.session(), null);
  assert.equal(h.auth.getState().status, 'signedOut');
});

test('sign-out revokes the refresh token (best effort), wipes the session, keeps the client', async () => {
  const h = await signedIn();
  const rec = h.session();
  await h.auth.signOut();
  assert.equal(as.revoked.length, 1);
  assert.equal(as.revoked[0].token, rec.refreshToken);
  assert.equal(as.revoked[0].token_type_hint, 'refresh_token');
  assert.equal(as.revoked[0].client_id, rec.clientId);
  assert.equal(h.session(), null);
  assert.ok(h.client());
  assert.deepEqual(await h.auth.getAccessToken(), { ok: false, error: 'signed_out' });
  const st = h.auth.getState();
  assert.equal(st.status, 'signedOut');
  assert.equal(st.reason, undefined);
  assert.equal(h.clock.live().length, 0, 'no refresh timer left');
});

test('sign-out without a revocation endpoint only wipes; a failing revoke does not block it', async () => {
  as.opts.noRevocation = true;
  const h = await signedIn();
  await h.auth.signOut();
  assert.equal(as.count('/oauth/revoke'), 0);
  assert.equal(h.session(), null);

  as.opts.noRevocation = false;
  const h2 = await signedIn();
  as.failNext('revoke', '500');
  await h2.auth.signOut();
  assert.equal(h2.session(), null);
});

test('setMcpAllowed is stored with the session (opt-in, default off)', async () => {
  const h = await signedIn();
  assert.equal(h.auth.getState().mcpAllowed, false);
  h.auth.setMcpAllowed(true);
  assert.equal(h.session().mcpAllowed, true);
  assert.equal(h.auth.getState().mcpAllowed, true);
});

// ─── Review fixes ───────────────────────────────────────────────────────────

test('turning the MCP off during a slow refresh stays off (the refresh merges onto the current record)', async () => {
  const h = await signedIn();
  h.auth.setMcpAllowed(true, true);
  assert.equal(h.session().mcpAllowed, true);
  as.opts.refreshDelayMs = 120;
  h.nearExpiry();
  const p = h.auth.getAccessToken();
  await new Promise((ok) => setTimeout(ok, 30));
  // The person revokes the consent while the refresh is in the air.
  h.auth.setMcpAllowed(false);
  const r = await p;
  assert.equal(r.ok, true);
  assert.equal(refreshCalls().length, 1, 'the refresh did complete');
  assert.equal(h.session().mcpAllowed, false, 'sealed record keeps the revoked consent');
  assert.equal(h.auth.getState().mcpAllowed, false);
  assert.equal(h.session().scopeAccepted, true, 'and the earlier acceptance is not lost either');
});

test('Retry-After: 0 (or a past date) never becomes a tight loop: the backoff step is the floor', async () => {
  for (const retryAfter of [0, 'Thu, 01 Jan 1970 00:00:00 GMT']) {
    const h = await signedIn();
    h.nearExpiry();
    as.failNext('token', '429', { retryAfter });
    await h.auth.getAccessToken();
    assert.equal(h.clock.live().pop().ms, shared.NURIA_BACKOFF_MS[0], String(retryAfter));
  }
});

test('an agent\'s 401 while backing off does not send another refresh', async () => {
  const h = await signedIn();
  const first = await h.auth.getAccessToken();
  h.nearExpiry();
  as.failNext('token', '429', { retryAfter: 120 });
  await h.auth.getAccessToken();
  assert.equal(h.auth.getState().offline, true);
  const before = refreshCalls().length;
  for (let i = 0; i < 5; i++) assert.deepEqual(await h.auth.handleUnauthorized(first.gen), { ok: false, error: 'offline' });
  assert.equal(refreshCalls().length, before, 'the Retry-After the server asked for is honoured');
});

test('a rotated session that cannot be sealed leaves no stale record on disk', async () => {
  const h = await signedIn();
  assert.ok(h.session());
  h.nearExpiry();
  h.secrets.failWrites = true;
  const r = await h.auth.getAccessToken();
  assert.equal(r.ok, true, 'the run goes on with the new token in memory');
  assert.equal(h.session(), null, 'the old record (its refresh token already spent) is gone');
  assert.ok(h.logs.includes('store_write_failed'));
  assert.equal(h.auth.getState().storeWarning, 'noKeychain');
  // The next start finds nothing and shows the door, instead of opening the gate on a dead token.
  const next = harness(as, { secrets: h.secrets });
  assert.equal(next.auth.init().status, 'signedOut');
});

test('sign-out while a refresh is in the air: the rotated refresh token is revoked too', async () => {
  const h = await signedIn();
  const old = h.session().refreshToken;
  as.opts.refreshDelayMs = 100;
  h.nearExpiry();
  const p = h.auth.getAccessToken();
  await new Promise((ok) => setTimeout(ok, 20));
  await h.auth.signOut();
  await p;
  const revoked = as.revoked.map((x) => x.token);
  assert.ok(revoked.includes(old), 'the stored one');
  const live = [...as.refresh.entries()].filter(([, v]) => v.live);
  assert.deepEqual(live, [], 'no refresh token left live at the server');
  assert.equal(revoked.length, 2);
  assert.equal(h.session(), null);
});

test('a short-lived token (expires_in=30) is not refreshed back to back: the timer and the callers wait for its due time', async () => {
  as.opts.expiresIn = 30;
  const h = await signedIn();
  const rec = h.session();
  const t = h.clock.live().pop();
  // Due at half the lifetime (15 s), not at expiry - 60 s (already past).
  assert.ok(t.at - rec.obtainedAt >= 10_000, `armed ${t.at - rec.obtainedAt} ms after issue`);
  // Callers inside the window get the current token, no refresh.
  for (let i = 0; i < 5; i++) assert.equal((await h.auth.getAccessToken()).ok, true);
  assert.equal(refreshCalls().length, 0);
  // At its due time, exactly one refresh; the re-armed timer is again >= 10 s out.
  h.clock.skew = t.at - Date.now();
  h.clock.fireLast();
  await new Promise((ok) => setTimeout(ok, 100));
  assert.equal(refreshCalls().length, 1);
  const next = h.clock.live().pop();
  assert.ok(next.at - h.clock.now() >= 9_000, `re-armed ${next.at - h.clock.now()} ms out, not at once`);
  for (let i = 0; i < 5; i++) await h.auth.getAccessToken();
  assert.equal(refreshCalls().length, 1, 'no refresh on every call');
  assert.equal(shared.refreshDueAt({ obtainedAt: 0, accessExpiresAt: 30_000 }), 15_000);
  assert.equal(shared.refreshDueAt({ obtainedAt: 0, accessExpiresAt: 5_000 }), 10_000);
});

test('a revocation answered 200 with an empty body (RFC 7009) is logged as revoked, not failed', async () => {
  const h = await signedIn();
  await h.auth.signOut();
  assert.equal(as.revoked.length, 1);
  assert.ok(h.logs.includes('revoked'), h.logs.join(','));
  assert.ok(!h.logs.includes('revoke_failed'));
});

test('a code exchange that ends after the attempt was cancelled revokes the tokens nobody keeps', async () => {
  as.opts.tokenDelayMs = 150;
  const clock = controlled();
  const h = harness(as, { browser: 'manual', deps: { now: clock.now, timers: clock.api } });
  const p = h.auth.signIn('en');
  const { until } = require('./helpers/nuria-harness.cjs');
  await until(() => h.opened.length === 1);
  // The cancel below closes the callback's connection: the browser tab sees it drop.
  const page = h.browse().catch(() => undefined);
  await until(() => h.auth.getState().phase === 'exchanging');
  h.auth.cancel();
  assert.deepEqual(await p, { ok: false, error: 'cancelled' });
  await page;
  await until(() => as.revoked.length === 1);
  const live = [...as.refresh.entries()].filter(([, v]) => v.live);
  assert.deepEqual(live, [], 'no refresh token left live');
  assert.equal(h.session(), null);
});
