#!/usr/bin/env node
/**
 * md-browser.cjs: the "Browser with vault" MCP server for a Nuria agent.
 *
 * It is Playwright MCP (started as a child, connected over CDP to the agent's
 * own Chrome, which the app starts on the first browser call) plus a few
 * vault tools. The vault tools ask the app, over the agent's broker token, to
 * fill a saved login, two-step code or card into the open page: the app types
 * the value into the browser, so the agent never sees it.
 *
 * stdio, newline-delimited JSON-RPC (MCP). No dependencies: plain Node.
 */
'use strict';

const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const readline = require('node:readline');
const { spawn } = require('node:child_process');

const PLAYWRIGHT_MCP = '@playwright/mcp@0.0.83';

/* ---- the broker (same rules as md-secret.cjs) ---------------------------- */
function cleanUrl(raw) {
  try {
    const u = new URL(String(raw || ''));
    if (u.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]'].includes(u.hostname) || !u.port) return null;
    return `http://${u.hostname}:${u.port}`;
  } catch { return null; }
}
function brokerAccess() {
  const env = cleanUrl(process.env.MD_BROKER_URL);
  // The file is rewritten by the app, so it wins over env vars that may be stale.
  const dir = process.env.MD_AGENT_DIR || process.env.AGENT_DIR;
  if (dir) {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(dir, '.broker'), 'utf8'));
      const url = cleanUrl(j && j.url);
      if (url && typeof j.token === 'string' && j.token) return { url, token: j.token };
    } catch { /* fall back */ }
  }
  if (env && process.env.MD_BROKER_TOKEN) return { url: env, token: process.env.MD_BROKER_TOKEN };
  return null;
}
function vault(action, body, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const access = brokerAccess();
    if (!access) return resolve({ ok: false, error: 'o app Nuria não está acessível deste agente' });
    const data = Buffer.from(JSON.stringify(body || {}));
    const req = http.request(`${access.url}/vault/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': data.length, authorization: `Bearer ${access.token}` },
      timeout: timeoutMs
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
        catch { resolve({ ok: false, error: `resposta inválida do app (${res.statusCode})` }); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve({ ok: false, error: 'o app demorou para responder' }); });
    req.on('error', (e) => resolve({ ok: false, error: `o app não respondeu: ${e.message}` }));
    req.end(data);
  });
}

/* ---- the vault tools ----------------------------------------------------- */
const PAGE_URL = { type: 'string', description: 'The full URL of the open tab to fill (as the browser snapshot shows it).' };
const TOOLS = [
  {
    name: 'vault_list_logins',
    description: 'Saved logins you may use. Pass the page URL to get only the logins for that site. Returns id, site, username and whether a two-step key is saved; never a password. Call this before any sign-in, and never ask the person for a password that is saved here.',
    inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'The page URL, to match logins to the site.' } } }
  },
  {
    name: 'vault_sign_in',
    description: 'Fill a saved login into the open page and submit it. The app types the username and password into the browser; you never see them. Only fills where the login\'s site matches the page. On a username-first page it fills the username; call it again on the password page. Optional CSS selectors if the fields are not found.',
    inputSchema: {
      type: 'object', required: ['loginId', 'pageUrl'],
      properties: {
        loginId: { type: 'string' }, pageUrl: PAGE_URL,
        submit: { type: 'boolean', description: 'Press Enter after filling (default true).' },
        selectors: { type: 'object', properties: { username: { type: 'string' }, password: { type: 'string' } } }
      }
    }
  },
  {
    name: 'vault_fill_two_step_code',
    description: 'When a sign-in asks for an authenticator code, the app generates it from the saved two-step key and types it in. If the login has no two-step key saved, ask the person for the code.',
    inputSchema: {
      type: 'object', required: ['loginId', 'pageUrl'],
      properties: {
        loginId: { type: 'string' }, pageUrl: PAGE_URL,
        submit: { type: 'boolean', description: 'Press Enter after filling (default true).' },
        selectors: { type: 'object', properties: { otp: { type: 'string' } } }
      }
    }
  },
  {
    name: 'vault_list_items',
    description: 'Saved contact details (type them yourself into address and contact forms), and cards by label and last four digits. Never a card number or security code.',
    inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: ['contact', 'card', 'login'] } } }
  },
  {
    name: 'vault_fill_card',
    description: 'Fill a saved card into the checkout form of the open page. The first time on a site the app asks the person to allow it; they may refuse. You never see the number or security code. It does not submit: confirm the order total with the person before you place it.',
    inputSchema: { type: 'object', required: ['cardId', 'pageUrl'], properties: { cardId: { type: 'string' }, pageUrl: PAGE_URL } }
  }
];
const ACTION = { vault_list_logins: 'logins', vault_sign_in: 'sign-in', vault_fill_two_step_code: 'two-step', vault_list_items: 'list', vault_fill_card: 'card' };

async function callVaultTool(name, args) {
  const a = args || {};
  // A fill reaches the page through the browser, which must be up.
  if (name !== 'vault_list_logins' && name !== 'vault_list_items') await vault('browser', { launch: true }, 30000);
  const r = await vault(ACTION[name], a, name === 'vault_fill_card' ? 600000 : 60000);
  return { content: [{ type: 'text', text: JSON.stringify(r) }], isError: !r || r.ok !== true };
}

/* ---- the proxy ----------------------------------------------------------- */
const send = (msg) => process.stdout.write(`${JSON.stringify(msg)}\n`);
let child = null;
let browserReady = false;
const listIds = new Set();
const pendingToChild = [];

async function startChild() {
  const r = await vault('browser', { launch: false }, 15000);
  if (!r || r.ok !== true) {
    process.stderr.write(`md-browser: ${r && r.error ? r.error : 'sem acesso ao app'}\n`);
    return null;
  }
  const npx = process.platform === 'win32' ? 'npx.cmd' : 'npx';
  const c = spawn(npx, ['-y', PLAYWRIGHT_MCP, '--cdp-endpoint', r.endpoint], { stdio: ['pipe', 'pipe', 'inherit'], env: process.env });
  c.on('exit', (code) => { process.stderr.write(`md-browser: Playwright MCP saiu (${code})\n`); child = null; });
  readline.createInterface({ input: c.stdout }).on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { process.stdout.write(`${line}\n`); return; }
    if (msg && msg.id !== undefined && listIds.has(msg.id) && msg.result && Array.isArray(msg.result.tools)) {
      listIds.delete(msg.id);
      msg.result.tools = [...msg.result.tools, ...TOOLS];
    }
    send(msg);
  });
  return c;
}

const childReady = startChild().then((c) => {
  child = c;
  for (const line of pendingToChild.splice(0)) toChild(line);
  return c;
});

function toChild(msg) {
  if (!child) { if (msg.id !== undefined) send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'O navegador do agente não está disponível (o app Nuria está aberto?).' } }); return; }
  child.stdin.write(`${JSON.stringify(msg)}\n`);
}

readline.createInterface({ input: process.stdin }).on('line', async (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  if (msg.method === 'tools/call' && msg.params && Object.prototype.hasOwnProperty.call(ACTION, msg.params.name)) {
    try { send({ jsonrpc: '2.0', id: msg.id, result: await callVaultTool(msg.params.name, msg.params.arguments) }); }
    catch (e) { send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: String(e && e.message || e) }], isError: true } }); }
    return;
  }
  if (msg.method === 'tools/list' && msg.id !== undefined) listIds.add(msg.id);
  if (msg.method === 'tools/call' && !browserReady) {
    // The first browser call starts the agent's Chrome.
    const r = await vault('browser', { launch: true }, 30000);
    browserReady = !!(r && r.ok);
    if (!browserReady && msg.id !== undefined) {
      send({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: `O navegador do agente não abriu: ${r && r.error ? r.error : 'erro desconhecido'}` }], isError: true } });
      return;
    }
  }
  await childReady;
  toChild(msg);
});

process.stdin.on('end', () => { if (child) child.kill(); process.exit(0); });
