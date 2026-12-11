'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');
const { MCP_CATALOG, mcpCatalogEntry, isRemoteMcpSpec, mcpServerConfig, defaultMcpDefaults } = loadTs('src/shared/mcpCatalog.ts');

// The hosted apps the office uses: each is a server at an address, not a
// command on this machine.
const REMOTE = {
  cloudflare: 'https://mcp.cloudflare.com/mcp',
  sentry: 'https://mcp.sentry.dev/mcp',
  clickhouse: 'https://mcp.clickhouse.cloud/mcp',
  cobrain: 'https://cobrain.space/mcp',
  posthog: 'https://mcp.posthog.com/mcp'
};

test('the five hosted apps are in the catalog at their own https addresses', () => {
  for (const [id, url] of Object.entries(REMOTE)) {
    const entry = mcpCatalogEntry(id);
    assert.ok(entry, `${id} is in the catalog`);
    assert.equal(isRemoteMcpSpec(entry.spec), true, `${id} is a remote server`);
    assert.equal(entry.spec.url, url);
    assert.equal(new URL(entry.spec.url).protocol, 'https:');
  }
});

test('a hosted app is never on without a person saying so', () => {
  const seeded = defaultMcpDefaults();
  for (const id of Object.keys(REMOTE)) {
    const entry = mcpCatalogEntry(id);
    assert.notEqual(entry.tier, 'safe-readonly', `${id} acts for the person somewhere else`);
    assert.equal(entry.defaultEnabled, false);
    assert.equal(seeded[id].enabled, false);
  }
});

test('an app that signs in through the browser is written with no header', () => {
  for (const id of ['cloudflare', 'sentry', 'clickhouse', 'cobrain']) {
    const entry = mcpCatalogEntry(id);
    assert.equal(entry.tier, 'write');
    assert.deepEqual(mcpServerConfig(entry, '/agent/cwd'), { type: 'http', url: REMOTE[id] });
  }
});

test('PostHog names its key and never holds a value', () => {
  const entry = mcpCatalogEntry('posthog');
  assert.equal(entry.tier, 'secret');
  assert.deepEqual(entry.spec.env, { POSTHOG_API_KEY: '' });
  // The header points at the agent's environment: the CLI fills it in, so the
  // key itself is never written to the agent's settings file.
  assert.deepEqual(mcpServerConfig(entry, '/agent/cwd'), {
    type: 'http',
    url: REMOTE.posthog,
    headers: { Authorization: 'Bearer ${POSTHOG_API_KEY}' }
  });
});

test('a header of a hosted app only ever points at a secret the entry names', () => {
  for (const entry of MCP_CATALOG) {
    if (!isRemoteMcpSpec(entry.spec)) continue;
    const named = Object.keys(entry.spec.env ?? {});
    for (const value of Object.values(entry.spec.headers ?? {})) {
      const refs = [...value.matchAll(/\$\{([^}]*)\}/g)].map((m) => m[1]);
      assert.ok(refs.length > 0, `${entry.id}: a header with no reference would hold a literal value`);
      for (const ref of refs) assert.ok(named.includes(ref), `${entry.id}: \${${ref}} is not in env`);
    }
  }
});

test('a local server is still written as a command, scoped to the agent folder', () => {
  assert.deepEqual(mcpServerConfig(mcpCatalogEntry('filesystem'), '/agent/cwd'), {
    command: 'npx',
    args: ['-y', '@modelcontextprotocol/server-filesystem@1.0.0', '/agent/cwd']
  });
  // No env: the block is names with empty values, and written out it would
  // hand the server an empty key over the one in the agent's environment.
  assert.equal('env' in mcpServerConfig(mcpCatalogEntry('github'), '/agent/cwd'), false);
});

// The second batch (2026-12-11): every address answered with an OAuth
// challenge whose sign-in server registers clients dynamically, except the two
// public ones, which answered without signing in.
const OAUTH_APPS = {
  linear: 'https://mcp.linear.app/mcp',
  notion: 'https://mcp.notion.com/mcp',
  atlassian: 'https://mcp.atlassian.com/v1/mcp',
  vercel: 'https://mcp.vercel.com',
  supabase: 'https://mcp.supabase.com/mcp',
  neon: 'https://mcp.neon.tech/mcp',
  stripe: 'https://mcp.stripe.com',
  paypal: 'https://mcp.paypal.com/mcp',
  square: 'https://mcp.squareup.com/mcp',
  figma: 'https://mcp.figma.com/mcp',
  canva: 'https://mcp.canva.com/mcp',
  webflow: 'https://mcp.webflow.com/mcp',
  intercom: 'https://mcp.intercom.com/mcp',
  monday: 'https://mcp.monday.com/mcp',
  zapier: 'https://mcp.zapier.com/api/mcp/mcp',
  piperun: 'https://api.pipe.run/v1/mcp'
};
const PUBLIC_APPS = { huggingface: 'https://huggingface.co/mcp', exa: 'https://mcp.exa.ai/mcp' };

test('the OAuth apps sign in through the browser, act for the person and ship off', () => {
  const seeded = defaultMcpDefaults();
  for (const [id, url] of Object.entries(OAUTH_APPS)) {
    const entry = mcpCatalogEntry(id);
    assert.ok(entry, `${id} is in the catalog`);
    assert.equal(entry.tier, 'write', id);
    assert.equal(entry.defaultEnabled, false, id);
    assert.equal(seeded[id].enabled, false, id);
    assert.deepEqual(mcpServerConfig(entry, '/agent/cwd'), { type: 'http', url }, id);
  }
});

test('the public apps need no sign-in and still ship off', () => {
  const seeded = defaultMcpDefaults();
  for (const [id, url] of Object.entries(PUBLIC_APPS)) {
    const entry = mcpCatalogEntry(id);
    assert.ok(entry, `${id} is in the catalog`);
    assert.equal(entry.defaultEnabled, false, id);
    assert.equal(seeded[id].enabled, false, id);
    assert.deepEqual(mcpServerConfig(entry, '/agent/cwd'), { type: 'http', url }, id);
  }
});

test('catalog ids are unique', () => {
  const ids = MCP_CATALOG.map((e) => e.id);
  assert.equal(new Set(ids).size, ids.length);
});
