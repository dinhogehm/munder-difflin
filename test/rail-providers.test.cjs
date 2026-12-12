'use strict';

/**
 * Rail providers view model: which providers are linked, the ring figure and
 * tone, stale and missing data (never shown as zero), credit never invented,
 * and local spend per provider.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');

const m = loadTs('src/renderer/src/components/shell/providerRingModel.ts');

const NOW = 1_800_000_000_000;
const eng = (engine, over = {}) => ({
  engine, state: 'ok', windows: [], asOf: NOW - 60_000, plan: null, apiKey: false, fromAgent: null, source: 'status-line', failed: false, ...over
});
const win = (kind, usedPercent, resetsAt = NOW + 3_600_000) => ({ kind, usedPercent, resetsAt });
const snap = (...engines) => ({ engines, readAt: NOW });
const row = (provider, signedIn) => ({ provider, installed: true, signedIn });
const build = (over) => m.buildRailProviders({ limits: null, engines: null, keys: {}, now: NOW, ...over });

test('unlinked providers are left out', () => {
  assert.deepEqual(build({}), []);
  const out = build({ limits: snap(eng('claude', { state: 'not-installed' })), engines: [row('claude', 'signed-out'), row('grok', 'unknown')] });
  assert.deepEqual(out, []);
});

test('ring follows the fullest live window; tone calm, warn, critical', () => {
  const at = (pct) => build({ limits: snap(eng('claude', { plan: 'max', windows: [win('5h', pct), win('weekly', 10)] })), engines: [row('claude', 'signed-in')] })[0];
  assert.equal(at(42).ringPct, 42);
  assert.equal(at(42).tone, 'calm');
  assert.equal(at(79.6).tone, 'warn');
  assert.equal(at(80).tone, 'warn');
  assert.equal(at(99.2).tone, 'warn');
  assert.equal(at(100).tone, 'critical');
  assert.equal(at(100).status, 'ok');
  assert.equal(at(42).plan, 'Claude Max');
});

test('a window that already reset does not drive the ring', () => {
  const p = build({
    limits: snap(eng('codex', { windows: [win('5h', 95, NOW - 1000), win('weekly', 30)] })),
    engines: [row('codex', 'signed-in')]
  })[0];
  assert.equal(p.ringPct, 30);
  assert.equal(p.windows.find((w) => w.kind === '5h').live, false);
  const all = build({ limits: snap(eng('codex', { windows: [win('5h', 95, NOW - 1000)] })), engines: [row('codex', 'signed-in')] })[0];
  assert.equal(all.ringPct, null);
  assert.equal(all.status, 'reset');
  assert.equal(all.tone, 'none');
});

test('missing data is never zero: linked without a reading has no ring figure', () => {
  const p = build({ limits: snap(eng('claude', { state: 'no-reading', asOf: null })), engines: [row('claude', 'signed-in')] })[0];
  assert.equal(p.ringPct, null);
  assert.equal(p.tone, 'none');
  assert.equal(p.status, 'no-reading');
  assert.equal(p.updatedAt, null);
  assert.equal(p.spend, null);
});

test('stale reading and failed ask', () => {
  const old = build({ limits: snap(eng('codex', { windows: [win('5h', 20)], asOf: NOW - 20 * 60_000 })), engines: [row('codex', 'signed-in')] })[0];
  assert.equal(old.stale, true);
  assert.equal(old.ringPct, 20);
  const fresh = build({ limits: snap(eng('codex', { windows: [win('5h', 20)], asOf: NOW - 5 * 60_000 })), engines: [row('codex', 'signed-in')] })[0];
  assert.equal(fresh.stale, false);
  const failed = build({ limits: snap(eng('claude', { state: 'no-reading', failed: true, asOf: null })), engines: [row('claude', 'signed-in')] })[0];
  assert.equal(failed.status, 'failed');
  assert.equal(failed.stale, true);
});

test('an API key links its provider and has no limits, no plan and no balance', () => {
  const p = build({ limits: snap(eng('codex', { state: 'not-available', apiKey: true, windows: [] })), engines: [row('codex', 'unknown')], keys: { openai: true } })[0];
  assert.equal(p.id, 'codex');
  assert.equal(p.status, 'no-limits');
  assert.equal(p.apiKey, true);
  assert.equal(p.plan, null);
  assert.deepEqual(p.credit, { available: false, reason: 'api-key' });
  const keyOnly = build({ keys: { openrouter: true, groq: false } });
  assert.deepEqual(keyOnly.map((x) => x.id), ['openrouter']);
  assert.equal(keyOnly[0].ringPct, null);
  assert.equal(keyOnly[0].credit.available, false);
});

test('credit is never available: no provider gives the app a balance', () => {
  const out = build({
    limits: snap(eng('claude', { windows: [win('5h', 1)] }), eng('grok', { windows: [win('weekly', 5)], source: 'grok-log' })),
    engines: [row('claude', 'signed-in')], keys: { anthropic: true, google: true }
  });
  assert.ok(out.length >= 3);
  for (const p of out) assert.equal(p.credit.available, false);
});

test('a real reading links an engine whose sign in is unknown; order is stable', () => {
  const out = build({
    limits: snap(eng('grok', { plan: 'SuperGrok', windows: [win('weekly', 12)] }), eng('claude', { windows: [win('5h', 3)] })),
    engines: [row('claude', 'signed-in'), row('grok', 'unknown')]
  });
  assert.deepEqual(out.map((p) => p.id), ['claude', 'grok']);
  assert.equal(out[1].plan, 'SuperGrok');
  assert.deepEqual(out[1].linkedBy, ['reading']);
});

const sample = (usd, input, output = 10) => ({ usd, input, output, cacheRead: 0, cacheCreation: 0 });

test('spendByProvider sums the latest sample of each agent by provider', () => {
  const out = m.spendByProvider(
    { a: sample(1.5, 100), b: sample(0.5, 50), c: sample(9, 1), d: sample(2, 5) },
    { a: { provider: 'claude' }, b: {}, c: { provider: 'qwen' }, d: { provider: 'codex' } }
  );
  assert.equal(out.claude.usd, 2);
  assert.equal(out.claude.tokens, 170);
  assert.equal(out.codex.usd, 2);
  assert.equal(out.grok, undefined);
  assert.equal(Object.keys(out).length, 2);
});

test('spend: a provider with no price (usd 0) has tokens and no dollars, never $0', () => {
  const out = m.spendByProvider({ x: sample(0, 1000), y: sample(0, 500) }, { x: { provider: 'codex' }, y: { provider: 'antigravity' } });
  assert.equal(out.codex.usd, null);
  assert.equal(out.codex.tokens, 1010);
  assert.equal(out.antigravity.usd, null);
  // One unpriced agent makes the provider's dollars unknown rather than an understated sum.
  const mixed = m.spendByProvider({ a: sample(3, 10), b: sample(0, 10) }, { a: { provider: 'claude' }, b: { provider: 'claude' } });
  assert.equal(mixed.claude.usd, null);
  assert.equal(mixed.claude.tokens, 40);
});

test('spend: an agent missing from the registry is not Claude, and nothing is attributed before the registry answers', () => {
  const samples = { ghost: sample(4, 100), known: sample(1, 10) };
  const out = m.spendByProvider(samples, { known: { provider: 'codex' } });
  assert.equal(out.claude, undefined);
  assert.equal(out.codex.tokens, 20);
  assert.deepEqual(m.spendByProvider(samples, null), {});
});

test('spend: an agent hired after the registry was read is found by unknownAgentIds and counted once the registry has it', () => {
  const samples = { old: sample(1, 10), fresh: sample(2, 20) };
  const first = { old: { provider: 'claude' } };
  assert.deepEqual(m.unknownAgentIds(samples, first), ['fresh']);
  assert.equal(m.spendByProvider(samples, first).claude.tokens, 20);
  // The re-read registry now knows it: nothing is unknown and the total is complete.
  const second = { ...first, fresh: { provider: 'claude' } };
  assert.deepEqual(m.unknownAgentIds(samples, second), []);
  assert.equal(m.spendByProvider(samples, second).claude.tokens, 50);
  // Before the first answer there is nothing to compare against.
  assert.deepEqual(m.unknownAgentIds(samples, null), []);
});

test('a window above 100 is clamped in the figures, not only in the ring', () => {
  const p = build({ limits: snap(eng('claude', { windows: [win('5h', 104)] })), engines: [row('claude', 'signed-in')] })[0];
  assert.equal(p.windows[0].usedPct, 100);
  assert.equal(p.ringPct, 100);
});

test('spend: a sample with no tokens is no measurement', () => {
  const zero = { usd: 0, input: 0, output: 0, cacheRead: 0, cacheCreation: 0 };
  assert.deepEqual(m.spendByProvider({ a: zero }, { a: { provider: 'claude' } }), {});
});

test('credit reason (hypothetical signed-in row: main reports none for OpenCode today): a subscription is claimed only when a plan or a reading says so', () => {
  const signedInOnly = build({ engines: [row('opencode', 'signed-in')] })[0];
  assert.equal(signedInOnly.credit.reason, 'no-endpoint');
  const planned = build({ limits: snap(eng('claude', { plan: 'max', windows: [win('5h', 5)] })), engines: [row('claude', 'signed-in')] })[0];
  assert.equal(planned.credit.reason, 'subscription');
});

test('ring and popover row share one tone function: 99.7% is warn in both, only 100 is critical', () => {
  assert.equal(m.toneOf(99.7), 'warn');
  assert.equal(m.toneOf(100), 'critical');
  assert.equal(m.toneOf(0), 'calm');
  assert.equal(m.toneOf(null), 'none');
});

test('the connection link points at the AI providers page, OpenCode (should it ever link) at Agents & Models', () => {
  const out = build({ limits: snap(eng('claude', { windows: [win('5h', 1)] })), engines: [row('claude', 'signed-in'), row('opencode', 'signed-in')] });
  assert.equal(out.find((p) => p.id === 'claude').settings, 'providers');
  assert.equal(out.find((p) => p.id === 'opencode').settings, 'Agents & Models');
});

const fs = require('node:fs');
const path = require('node:path');
const read = (f) => fs.readFileSync(path.join(__dirname, '..', f), 'utf8');

test('RailProviders source (string checks only, not a behaviour test): no engines poll, hooks present, Escape only swallowed when owned', () => {
  const src = read('src/renderer/src/components/shell/RailProviders.tsx');
  // engines:list is read on mount, a click and a sign in event, never inside a setInterval callback.
  const tick = src.slice(src.indexOf('setInterval('), src.indexOf('}, TICK_MS)'));
  assert.ok(!/enginesList|readEngines/.test(tick));
  assert.ok(src.includes('ENGINES_DELAY_MS') && src.includes('unknownAgentIds'));
  assert.ok(src.includes('const mine ='));
  assert.ok(src.includes('aria-controls'));
  assert.ok(src.includes('onBlur'));
  assert.ok(src.includes("'Escape'"));
});

test('providers i18n keys are the same in pt-BR, en and es', () => {
  const keys = (l) => Object.keys(JSON.parse(read(`src/renderer/src/i18n/locales/${l}.json`)).shell.providers).sort();
  assert.deepEqual(keys('en'), keys('pt-BR'));
  assert.deepEqual(keys('es'), keys('pt-BR'));
});
