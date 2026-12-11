'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const loadTs = require('./load-ts.cjs');
const { agentSandboxBlock, agentSandboxOn } = loadTs('src/shared/agentSandbox.ts');

test('the sandbox is on unless a person turned it off', () => {
  assert.equal(agentSandboxOn(undefined), true);
  assert.equal(agentSandboxOn({}), true);
  assert.equal(agentSandboxOn({ agentSandbox: true }), true);
  assert.equal(agentSandboxOn({ agentSandbox: false }), false);
  // Only the literal false turns it off: a damaged value keeps it on.
  assert.equal(agentSandboxOn({ agentSandbox: 0 }), true);
  assert.equal(agentSandboxOn({ agentSandbox: 'false' }), true);
});

test('on: shell commands may write only the listed folders', () => {
  assert.deepEqual(agentSandboxBlock(true, ['/p/cwd', '/hive/agents/a']), {
    sandbox: {
      enabled: true,
      filesystem: { allowWrite: ['/p/cwd', '/hive/agents/a'] },
      network: { allowLocalBinding: true }
    }
  });
});

test('on, http hooks: the hook listener is the one host let through', () => {
  const block = agentSandboxBlock(true, ['/p/cwd'], '127.0.0.1:4100');
  assert.deepEqual(block.sandbox.network, { allowLocalBinding: true, allowedDomains: ['127.0.0.1:4100'] });
});

test('off: no sandbox block is written at all', () => {
  assert.deepEqual(agentSandboxBlock(false, ['/p/cwd', '/hive/agents/a'], '127.0.0.1:4100'), {});
});

test('no writable folders: no block, as before', () => {
  assert.deepEqual(agentSandboxBlock(true, []), {});
});
