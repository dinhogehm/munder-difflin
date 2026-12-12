#!/usr/bin/env node
/**
 * md-nuria-mcp.cjs: the Nuria MCP for a Nuria Agents agent, as a stdio server.
 *
 * It forwards every MCP JSON-RPC message the agent's client writes on stdin to
 * the app's loopback broker (`/nuria/mcp`), which adds the person's Nuria
 * session and calls https://mcp.nuria.run/mcp. The agent only ever holds its
 * own per-run broker token; it never sees a Nuria token. The broker address
 * and token are read from `$MD_AGENT_DIR/.broker` on EVERY request, so a
 * broker restart or a new port does not break a running agent.
 *
 * stdio, newline-delimited JSON-RPC (MCP). Answers that come back as JSON or
 * as an event stream are written to stdout one message per line. When the
 * broker refuses (not granted, signed out, offline), a request gets a JSON-RPC
 * error with the broker's sentence; nothing here ever starts an OAuth flow.
 *
 * No dependencies: plain Node.
 */
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const readline = require('node:readline');

function cleanUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || !u.port) return null;
    return `http://${u.hostname}:${u.port}`;
  } catch { return null; }
}

/** The broker's address and this agent's token, read fresh each time. */
function brokerAccess() {
  const dir = process.env.MD_AGENT_DIR || process.env.AGENT_DIR;
  if (dir) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, '.broker'), 'utf8'));
      const url = cleanUrl(j && j.url);
      if (url && typeof j.token === 'string' && j.token) return { url, token: j.token };
    } catch { /* fall back */ }
  }
  const env = cleanUrl(process.env.MD_BROKER_URL);
  if (env && process.env.MD_BROKER_TOKEN) return { url: env, token: process.env.MD_BROKER_TOKEN };
  return null;
}

let sessionId = null;
let protocolVersion = null;

function writeOut(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function rpcError(id, message, code = -32000) {
  if (id === undefined || id === null) return;
  writeOut({ jsonrpc: '2.0', id, error: { code, message } });
}

/** Messages in an event stream body: every `data:` block that parses. */
function parseSse(text) {
  const out = [];
  for (const block of text.split(/\r?\n\r?\n/)) {
    const data = block.split(/\r?\n/).filter((l) => l.startsWith('data:')).map((l) => l.slice(5).replace(/^ /, '')).join('\n');
    if (!data) continue;
    try { out.push(JSON.parse(data)); } catch { /* not a message */ }
  }
  return out;
}

/** The idle timeout of one request: 5 min. MD_NURIA_BRIDGE_TIMEOUT_MS may
 *  only shorten it (tests); anything else is ignored. */
function idleTimeoutMs() {
  const v = Number(process.env.MD_NURIA_BRIDGE_TIMEOUT_MS);
  return Number.isFinite(v) && v >= 50 && v < 5 * 60_000 ? v : 5 * 60_000;
}

function forward(line) {
  let msg;
  try { msg = JSON.parse(line); } catch { rpcError(null, 'parse error', -32700); return; }
  const id = msg && typeof msg === 'object' && !Array.isArray(msg) ? msg.id : undefined;
  if (msg && msg.method === 'initialize' && msg.params && typeof msg.params.protocolVersion === 'string') protocolVersion = msg.params.protocolVersion;
  const access = brokerAccess();
  if (!access) { rpcError(id, 'the Nuria Agents app cannot be reached from this agent'); return; }
  const body = Buffer.from(JSON.stringify(msg));
  const headers = {
    'content-type': 'application/json',
    accept: 'application/json, text/event-stream',
    'content-length': body.length,
    authorization: `Bearer ${access.token}`
  };
  if (sessionId) headers['mcp-session-id'] = sessionId;
  if (protocolVersion) headers['mcp-protocol-version'] = protocolVersion;
  // Each request is answered at most once: a timeout destroys the request, and
  // Node then also emits 'error' (socket hang up) for it; a second JSON-RPC
  // error with the same id would confuse the agent's MCP client.
  let failed = false;
  const fail = (text) => { if (failed) return; failed = true; rpcError(id, text); };
  const req = http.request(`${access.url}/nuria/mcp`, { method: 'POST', headers, timeout: idleTimeoutMs() }, (res) => {
    const sid = res.headers['mcp-session-id'];
    if (typeof sid === 'string' && sid) sessionId = sid;
    const ct = String(res.headers['content-type'] || '');
    const status = res.statusCode || 0;
    if (ct.includes('text/event-stream')) {
      // Unbuffered: each complete event is written as soon as it arrives.
      res.setEncoding('utf8');
      let buf = '';
      res.on('data', (chunk) => {
        buf += chunk;
        const cut = buf.lastIndexOf('\n\n');
        if (cut < 0) return;
        for (const m of parseSse(buf.slice(0, cut))) writeOut(m);
        buf = buf.slice(cut + 2);
      });
      res.on('end', () => { failed = true; for (const m of parseSse(buf)) writeOut(m); });
      return;
    }
    const chunks = [];
    res.on('data', (c) => chunks.push(c));
    res.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      if (status === 202 || status === 204 || !text.trim()) {
        if (status >= 400) fail(`Nuria answered ${status}`);
        return;
      }
      let parsed;
      try { parsed = JSON.parse(text); } catch { fail(`Nuria answered something unexpected (${status})`); return; }
      if (status >= 400 && parsed && typeof parsed === 'object' && !parsed.jsonrpc) {
        // The broker's own refusal: {error, code}.
        if (status === 404 && sessionId) sessionId = null;
        fail(typeof parsed.error === 'string' ? parsed.error : `Nuria answered ${status}`);
        return;
      }
      failed = true;
      for (const m of Array.isArray(parsed) ? parsed : [parsed]) writeOut(m);
    });
  });
  req.on('timeout', () => { fail('Nuria took too long to answer'); req.destroy(); });
  req.on('error', (e) => fail(`the Nuria Agents app did not answer: ${e.message}`));
  req.end(body);
}

if (require.main === module) {
  const rl = readline.createInterface({ input: process.stdin });
  rl.on('line', (line) => { if (line.trim()) forward(line); });
}

module.exports = { brokerAccess, parseSse, cleanUrl };
