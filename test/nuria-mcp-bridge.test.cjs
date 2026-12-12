'use strict';
// "Entrar com a Nuria" §4: the stdio bridge (resources/md-nuria-mcp.cjs) reads
// $MD_AGENT_DIR/.broker on every request, forwards JSON-RPC to /nuria/mcp with
// the agent's broker token only, and turns JSON or event-stream answers into
// one stdout line per message.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

const BRIDGE = path.resolve(__dirname, '..', 'resources', 'md-nuria-mcp.cjs');

async function fakeBroker(name, answer) {
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      seen.push({ url: req.url, headers: req.headers, body: body ? JSON.parse(body) : null });
      answer(req, res, JSON.parse(body || '{}'), name);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, seen, server, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) };
}

const jsonEcho = (_q, res, msg, name) => {
  res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': `sess-${name}` });
  res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { from: name } }));
};

function writeBrokerFile(dir, url, token) {
  fs.writeFileSync(path.join(dir, '.broker'), JSON.stringify({ url, token, writtenAt: new Date().toISOString() }));
}

function startBridge(dir, env = {}) {
  const child = spawn(process.execPath, [BRIDGE], { env: { PATH: process.env.PATH, MD_AGENT_DIR: dir, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const lines = [];
  let buf = '';
  child.stdout.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { lines.push(JSON.parse(buf.slice(0, i))); buf = buf.slice(i + 1); }
  });
  const send = (msg) => child.stdin.write(JSON.stringify(msg) + '\n');
  const next = async (n) => {
    const end = Date.now() + 4000;
    while (lines.length < n) {
      if (Date.now() > end) throw new Error(`timed out: ${JSON.stringify(lines)}`);
      await new Promise((r) => setTimeout(r, 10));
    }
    return lines[n - 1];
  };
  return { child, send, next, lines, stop: () => child.kill() };
}

test('the bridge re-reads .broker on every request: a new port and token are used at once', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuria-bridge-'));
  const a = await fakeBroker('A', jsonEcho);
  const b = await fakeBroker('B', jsonEcho);
  writeBrokerFile(dir, a.url, 'token-A');
  const br = startBridge(dir);
  try {
    br.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    assert.deepEqual((await br.next(1)).result, { from: 'A' });
    assert.equal(a.seen[0].url, '/nuria/mcp');
    assert.equal(a.seen[0].headers.authorization, 'Bearer token-A');
    // The app restarted its broker on another port with a new token.
    writeBrokerFile(dir, b.url, 'token-B');
    br.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.deepEqual((await br.next(2)).result, { from: 'B' });
    assert.equal(b.seen[0].headers.authorization, 'Bearer token-B');
    // The session id the first answer gave rides along; so does the protocol version.
    assert.equal(b.seen[0].headers['mcp-session-id'], 'sess-A');
    assert.equal(b.seen[0].headers['mcp-protocol-version'], '2025-06-18');
  } finally { br.stop(); await a.close(); await b.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('event-stream answers become one line per message; a notification with 202 writes nothing', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuria-bridge-'));
  const a = await fakeBroker('A', (_q, res, msg) => {
    if (msg.id === undefined) { res.writeHead(202); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"p":1}}\n\n');
    res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { done: true } })}\n\n`);
  });
  writeBrokerFile(dir, a.url, 't');
  const br = startBridge(dir);
  try {
    br.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    br.send({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'x' } });
    assert.equal((await br.next(1)).method, 'notifications/progress');
    assert.deepEqual((await br.next(2)).result, { done: true });
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(br.lines.length, 2);
  } finally { br.stop(); await a.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test("a broker refusal becomes a JSON-RPC error with the broker's sentence; no broker file is an error too", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuria-bridge-'));
  const a = await fakeBroker('A', (_q, res) => {
    res.writeHead(403, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'the Nuria session ended; ask the person to sign in again in the app', code: 'nuria_reauth_required' }));
  });
  const br = startBridge(dir);
  try {
    br.send({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    const first = await br.next(1);
    assert.equal(first.id, 1);
    assert.match(first.error.message, /cannot be reached/);
    writeBrokerFile(dir, a.url, 't');
    br.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const second = await br.next(2);
    assert.equal(second.id, 2);
    assert.match(second.error.message, /sign in again/);
  } finally { br.stop(); await a.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

test('a request that times out is answered once (no second error from the socket hang up)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nuria-bridge-'));
  const held = [];
  // A broker that never answers.
  const a = await fakeBroker('A', (_q, res) => { held.push(res); });
  writeBrokerFile(dir, a.url, 't');
  const br = startBridge(dir, { MD_NURIA_BRIDGE_TIMEOUT_MS: '150' });
  try {
    br.send({ jsonrpc: '2.0', id: 7, method: 'tools/list' });
    const first = await br.next(1);
    assert.equal(first.id, 7);
    assert.match(first.error.message, /too long/);
    // Give the destroyed socket's 'error' time to arrive: nothing more is written.
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(br.lines.length, 1, JSON.stringify(br.lines));
  } finally {
    br.stop();
    for (const r of held) { try { r.destroy(); } catch { /* gone */ } }
    a.server?.closeAllConnections?.();
    await a.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the bridge only talks to a loopback broker and never reads a Nuria token', () => {
  const { cleanUrl, parseSse } = require(BRIDGE);
  assert.equal(cleanUrl('http://127.0.0.1:4100/x'), 'http://127.0.0.1:4100');
  assert.equal(cleanUrl('https://mcp.nuria.run'), null);
  assert.equal(cleanUrl('http://10.0.0.2:80'), null);
  assert.deepEqual(parseSse('data: {"a":1}\n\ndata: nope\n\n'), [{ a: 1 }]);
  // The code, without its header comment (which names the upstream it never calls).
  const src = fs.readFileSync(BRIDGE, 'utf8').split("'use strict';")[1];
  assert.doesNotMatch(src, /mcp\.nuria\.run\/(mcp|oauth)/);
  assert.doesNotMatch(src, /refresh_token|access_token|NURIA_TOKEN/);
});
