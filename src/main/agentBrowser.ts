/**
 * One Chrome per agent, for the "Browser with vault" MCP (resources/md-browser.cjs).
 *
 * The agent drives it through Playwright MCP connected over CDP; the app
 * fills saved logins and cards into the same browser over the same port
 * (main/vaultFill.ts), so a password goes from the vault to the page and
 * never through the agent.
 *
 * Each agent gets its own profile folder (sign-ins stay apart) and a fixed
 * loopback port, kept in <userData>/browsers/ports.json so an MCP started
 * before an app restart still finds its browser. The browser starts on the
 * first browser tool call, not when the agent does.
 *
 * Electron free.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir } from 'node:os';
import { join } from 'node:path';

const AGENT_RE = /^[A-Za-z0-9._-]{1,128}$/;

export function chromeBinary(): string | null {
  const env = process.env.NURIA_BROWSER;
  if (env && existsSync(env)) return env;
  const candidates: string[] = [];
  if (process.platform === 'darwin') {
    for (const app of ['Google Chrome', 'Chromium', 'Brave Browser', 'Microsoft Edge']) {
      candidates.push(`/Applications/${app}.app/Contents/MacOS/${app}`, join(homedir(), 'Applications', `${app}.app`, 'Contents', 'MacOS', app));
    }
    const pw = join(homedir(), 'Library', 'Caches', 'ms-playwright');
    try {
      for (const d of readdirSync(pw).filter((n) => n.startsWith('chromium-')).sort().reverse()) {
        candidates.push(join(pw, d, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
        candidates.push(join(pw, d, 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
      }
    } catch { /* none */ }
  } else if (process.platform === 'win32') {
    const pf = [process.env['PROGRAMFILES'], process.env['PROGRAMFILES(X86)'], process.env.LOCALAPPDATA].filter(Boolean) as string[];
    for (const base of pf) candidates.push(join(base, 'Google', 'Chrome', 'Application', 'chrome.exe'), join(base, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/usr/bin/chromium', '/usr/bin/chromium-browser');
  }
  return candidates.find((c) => existsSync(c)) ?? null;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

export async function cdpReachable(port: number, timeoutMs = 800): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(timeoutMs) });
    return r.ok;
  } catch { return false; }
}

export interface AgentBrowserDeps {
  /** <userData>/browsers */
  dir: string;
  binary?: () => string | null;
  /** Extra Chrome flags (tests pass --headless=new). */
  extraArgs?: string[];
}

export function createAgentBrowsers(deps: AgentBrowserDeps) {
  const portsFile = join(deps.dir, 'ports.json');
  const running = new Map<string, ChildProcess>();
  const starting = new Map<string, Promise<void>>();

  const readPorts = (): Record<string, number> => {
    try {
      const raw = JSON.parse(readFileSync(portsFile, 'utf8')) as Record<string, unknown>;
      return Object.fromEntries(Object.entries(raw).filter(([k, v]) => AGENT_RE.test(k) && typeof v === 'number' && v > 1024 && v < 65536)) as Record<string, number>;
    } catch { return {}; }
  };

  /** This agent's port, chosen once and kept. */
  async function portFor(agentId: string): Promise<number> {
    if (!AGENT_RE.test(agentId)) throw new Error('bad agent id');
    const ports = readPorts();
    if (ports[agentId]) return ports[agentId];
    const used = new Set(Object.values(ports));
    let port = await freePort();
    while (used.has(port)) port = await freePort();
    ports[agentId] = port;
    mkdirSync(deps.dir, { recursive: true, mode: 0o700 });
    writeFileSync(portsFile, JSON.stringify(ports, null, 2), { mode: 0o600 });
    return port;
  }

  async function start(agentId: string, port: number): Promise<void> {
    const bin = (deps.binary ?? chromeBinary)();
    if (!bin) throw new Error('Nenhum Chrome, Chromium, Brave ou Edge encontrado neste computador.');
    const profile = join(deps.dir, 'profiles', agentId);
    mkdirSync(profile, { recursive: true, mode: 0o700 });
    const child = spawn(bin, [
      `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', `--user-data-dir=${profile}`,
      '--no-first-run', '--no-default-browser-check', '--disable-sync', '--password-store=basic',
      ...(deps.extraArgs ?? []), 'about:blank'
    ], { stdio: 'ignore' });
    running.set(agentId, child);
    child.on('exit', () => { if (running.get(agentId) === child) running.delete(agentId); });
    for (let i = 0; i < 150; i++) {
      if (await cdpReachable(port, 300)) return;
      if (child.exitCode !== null) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('O navegador do agente não abriu.');
  }

  /** The agent's CDP endpoint, starting its browser when `launch` and it is not up. */
  async function ensure(agentId: string, launch: boolean): Promise<{ endpoint: string; port: number; up: boolean }> {
    const port = await portFor(agentId);
    let up = await cdpReachable(port);
    if (!up && launch) {
      let p = starting.get(agentId);
      if (!p) {
        p = start(agentId, port).finally(() => starting.delete(agentId));
        starting.set(agentId, p);
      }
      await p;
      up = true;
    }
    return { endpoint: `http://127.0.0.1:${port}`, port, up };
  }

  /** Close every browser this app started. */
  function stopAll(): void {
    for (const c of running.values()) { try { c.kill(); } catch { /* gone */ } }
    running.clear();
  }

  return { portFor, ensure, stopAll };
}

export type AgentBrowsers = ReturnType<typeof createAgentBrowsers>;
