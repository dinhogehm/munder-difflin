/**
 * Signing in to model providers from the browser, from Apps → AI providers.
 *
 * OpenRouter: its OAuth PKCE flow for apps (openrouter.ai/docs/use-cases/oauth-pkce).
 * The app opens openrouter.ai/auth with a callback on this computer; the person
 * approves there; OpenRouter sends a one time code back to the callback, and
 * the app trades it, with the verifier only it has, for an API key it stores
 * write only, like a pasted key.
 *
 * Engines: the CLI's own login command (shared/cliSetup.ts LOGIN_ARGS) run in a
 * hidden terminal. What it prints is read with shared/cliLogin.ts, so the
 * screen shows a button for its link (opened only when on that provider's sign
 * in hosts), its one time code, or a field for a code the site asks to paste
 * back. The CLI keeps its own session, as it would in a terminal: the app
 * stores nothing of it.
 *
 * Electron free: main injects how to open a link, store a key and spawn.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AgentProvider } from '../shared/agentProvider';
import { detectLoginOutcome, detectLoginPrompt, loginLinkToOpen, stripAnsi } from '../shared/cliLogin';
import type { EngineLoginState } from '../shared/engineLogin';

// ─── OpenRouter ─────────────────────────────────────────────────────────────
export const OPENROUTER_AUTH = 'https://openrouter.ai/auth';
export const OPENROUTER_KEYS = 'https://openrouter.ai/api/v1/auth/keys';
const OAUTH_WAIT_MS = 5 * 60_000;

const b64url = (b: Buffer): string => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

export function pkcePair(): { verifier: string; challenge: string } {
  const verifier = b64url(randomBytes(32));
  return { verifier, challenge: b64url(createHash('sha256').update(verifier).digest()) };
}

const PAGE = (title: string, text: string): string =>
  `<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font:16px -apple-system,system-ui,sans-serif;display:grid;place-items:center;height:90vh;margin:0;background:#111;color:#eee"><div style="text-align:center"><h2>${title}</h2><p>${text}</p></div></body>`;

export interface OpenRouterDeps {
  openExternal: (url: string) => void | Promise<void>;
  saveKey: (key: string) => { ok: boolean; error?: string };
  fetchImpl?: typeof fetch;
  /** Tests point the flow at a fake OpenRouter. */
  authUrl?: string;
  keysUrl?: string;
  waitMs?: number;
}

let pendingOpenRouter: { cancel: () => void } | null = null;

/** Run the whole flow: resolves when the key is stored, refused or timed out. */
export function connectOpenRouter(deps: OpenRouterDeps): Promise<{ ok: boolean; error?: string }> {
  pendingOpenRouter?.cancel();
  const { verifier, challenge } = pkcePair();
  const state = b64url(randomBytes(16));
  const servers: Server[] = [];
  return new Promise((resolve) => {
    let done = false;
    const finish = (r: { ok: boolean; error?: string }) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      for (const s of servers) s.close();
      if (pendingOpenRouter === handle) pendingOpenRouter = null;
      resolve(r);
    };
    const handle = { cancel: () => finish({ ok: false, error: 'cancelado' }) };
    pendingOpenRouter = handle;
    const timer = setTimeout(() => finish({ ok: false, error: 'o tempo para autorizar acabou' }), deps.waitMs ?? OAUTH_WAIT_MS);

    const onRequest: Parameters<typeof createServer>[1] = async (req, res) => {
      const u = new URL(req.url ?? '/', 'http://localhost');
      if (u.pathname !== '/callback') { res.writeHead(404).end(); return; }
      const send = (status: number, title: string, text: string) => {
        res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
        res.end(PAGE(title, text));
      };
      const code = u.searchParams.get('code');
      if (!code) { send(400, 'Conexão cancelada', 'O OpenRouter não autorizou. Pode fechar esta aba.'); finish({ ok: false, error: 'a autorização foi recusada' }); return; }
      if (u.searchParams.get('state') !== state) { send(400, 'Pedido inválido', 'Este retorno não veio do pedido do Nuria. Pode fechar esta aba.'); return; }
      try {
        const r = await (deps.fetchImpl ?? fetch)(deps.keysUrl ?? OPENROUTER_KEYS, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' }),
          signal: AbortSignal.timeout(20_000)
        });
        const j = (await r.json().catch(() => ({}))) as { key?: unknown };
        if (!r.ok || typeof j.key !== 'string' || !j.key) throw new Error(`o OpenRouter respondeu ${r.status}`);
        const saved = deps.saveKey(j.key);
        if (!saved.ok) throw new Error(saved.error ?? 'não foi possível guardar a chave');
        send(200, 'OpenRouter conectado', 'Pode fechar esta aba e voltar ao Nuria Agents.');
        finish({ ok: true });
      } catch (e) {
        send(500, 'Não deu certo', 'Volte ao Nuria Agents e tente de novo.');
        finish({ ok: false, error: (e as Error).message });
      }
    };

    // Browsers may resolve localhost to either address: listen on both, same port.
    const v4 = createServer(onRequest);
    servers.push(v4);
    v4.on('error', (e) => finish({ ok: false, error: e.message }));
    v4.listen(0, '127.0.0.1', () => {
      const port = (v4.address() as { port: number }).port;
      const v6 = createServer(onRequest);
      v6.on('error', () => undefined);
      v6.listen(port, '::1', () => servers.push(v6));
      const q = new URLSearchParams({
        callback_url: `http://localhost:${port}/callback`,
        code_challenge: challenge,
        code_challenge_method: 'S256',
        state,
        key_label: 'Nuria Agents'
      });
      void Promise.resolve(deps.openExternal(`${deps.authUrl ?? OPENROUTER_AUTH}?${q}`)).catch((e: Error) => finish({ ok: false, error: e.message }));
    });
  });
}

export function cancelOpenRouter(): void { pendingOpenRouter?.cancel(); }

// ─── Engines ────────────────────────────────────────────────────────────────
export type { EngineLoginState };

export interface PtyLike {
  onData(cb: (d: string) => void): void;
  onExit(cb: (e: { exitCode: number }) => void): void;
  write(d: string): void;
  kill(): void;
}

export interface EngineLoginDeps {
  spawn: (file: string, args: string[]) => PtyLike;
  commandPath: (program: string) => string | null;
  openExternal: (url: string) => void;
  emit: (s: EngineLoginState) => void;
  /** After the CLI ends, so the screen reads the new status. */
  onEnded?: (provider: AgentProvider) => void;
}

export function createEngineLogins(deps: EngineLoginDeps) {
  const runs = new Map<AgentProvider, { pty: PtyLike; state: EngineLoginState; text: string }>();

  function start(provider: AgentProvider, program: string, args: string[]): { ok: boolean; error?: string } {
    stop(provider);
    const bin = deps.commandPath(program);
    if (!bin) return { ok: false, error: `${program} não está instalado neste computador` };
    let pty: PtyLike;
    try { pty = deps.spawn(bin, args); } catch (e) { return { ok: false, error: (e as Error).message }; }
    const run = { pty, text: '', state: { provider, phase: 'running', prompt: null, tail: '' } as EngineLoginState };
    runs.set(provider, run);
    pty.onData((d) => {
      if (runs.get(provider) !== run) return;
      run.text = (run.text + d).slice(-64_000);
      const plain = stripAnsi(run.text);
      const prompt = detectLoginPrompt(provider, plain) ?? run.state.prompt;
      const outcome = detectLoginOutcome(plain);
      run.state = {
        ...run.state,
        prompt,
        tail: plain.split('\n').map((l) => l.trimEnd()).filter(Boolean).slice(-6).join('\n'),
        phase: outcome ? outcome.outcome : run.state.phase
      };
      deps.emit(run.state);
    });
    pty.onExit(({ exitCode }) => {
      if (runs.get(provider) !== run) return;
      runs.delete(provider);
      const phase = run.state.phase === 'running' ? (exitCode === 0 ? 'success' : 'failure') : run.state.phase;
      run.state = { ...run.state, phase };
      deps.emit(run.state);
      deps.onEnded?.(provider);
    });
    deps.emit(run.state);
    return { ok: true };
  }

  /** Open the link the CLI printed, only when it is on that provider's sign in hosts. */
  function openLink(provider: AgentProvider): { ok: boolean; error?: string } {
    const run = runs.get(provider);
    const url = run?.state.prompt?.trusted ? loginLinkToOpen(provider, run.state.prompt.url) : null;
    if (!url) return { ok: false, error: 'nenhum link de login confiável para abrir' };
    deps.openExternal(url);
    return { ok: true };
  }

  /** A code the site showed, typed back into the CLI. */
  function paste(provider: AgentProvider, code: string): { ok: boolean; error?: string } {
    const run = runs.get(provider);
    const clean = code.replace(/[\r\n]/g, '').trim();
    if (!run) return { ok: false, error: 'o login não está em andamento' };
    if (!clean || clean.length > 4096) return { ok: false, error: 'código inválido' };
    run.pty.write(`${clean}\r`);
    return { ok: true };
  }

  function stop(provider: AgentProvider): void {
    const run = runs.get(provider);
    if (!run) return;
    runs.delete(provider);
    try { run.pty.kill(); } catch { /* gone */ }
  }

  function stopAll(): void { for (const p of [...runs.keys()]) stop(p); }

  return { start, openLink, paste, stop, stopAll, state: (p: AgentProvider) => runs.get(p)?.state ?? null };
}
