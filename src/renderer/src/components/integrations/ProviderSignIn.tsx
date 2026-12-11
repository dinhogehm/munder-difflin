/**
 * "Entrar pelo navegador" on an AI provider's page (main/providerLogin.ts).
 *
 *   OpenRouter  its OAuth: the browser opens, the person approves, the key is
 *               stored write only, as a pasted key would be.
 *   Anthropic   Claude Code's own login (claude auth login).
 *   OpenAI      Codex's own login (codex login, with the ChatGPT account).
 *   Google      Gemini CLI signs in on its first run: said, nothing to press.
 *
 * An engine's login runs hidden in main; this shows its link as a button, its
 * one time code with Copy, or a field for a code the site asks to paste back.
 * The engine keeps its own session; no value comes here.
 */
import { useEffect, useState, type CSSProperties } from 'react';
import type { EngineLoginState, EngineRow } from '@shared/engineLogin';
import type { AgentProvider } from '@shared/agentProvider';
import { PixelButton } from '../PixelButton';

const BOX: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 10, padding: 14, marginBottom: 18, borderRadius: 10, boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', background: 'var(--cth-paper-200, transparent)' };
const HEAD: CSSProperties = { margin: 0, fontSize: 13, fontWeight: 600, color: 'var(--cth-ink-900)' };
const LINE: CSSProperties = { margin: 0, fontSize: 13, lineHeight: '19px', color: 'var(--cth-ink-700)' };
const QUIET: CSSProperties = { margin: 0, fontSize: 12, lineHeight: '17px', color: 'var(--cth-ink-500)' };
const ROW: CSSProperties = { display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' };
const INPUT: CSSProperties = { flex: 1, minWidth: 180, maxWidth: 360, height: 32, padding: '0 10px', borderRadius: 8, border: 'none', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', background: 'transparent', color: 'var(--cth-ink-900)', font: 'inherit', fontSize: 13 };

/** The engine whose own login stands for this provider's account. */
const ENGINE_FOR: Record<string, { provider: AgentProvider; label: string; account: string }> = {
  anthropic: { provider: 'claude', label: 'Claude Code', account: 'sua conta Claude (Pro, Max ou Console)' },
  openai: { provider: 'codex', label: 'Codex', account: 'sua conta ChatGPT' },
  google: { provider: 'gemini', label: 'Gemini CLI', account: 'sua conta Google' }
};

function Status({ s }: { s: EngineRow }) {
  const [text, color] = !s.installed ? ['não instalado', 'var(--cth-ink-500)']
    : s.signedIn === 'signed-in' ? ['conectado', 'var(--cth-status-success)']
    : s.signedIn === 'signed-out' ? ['não conectado', 'var(--cth-status-blocked)']
    : ['estado desconhecido', 'var(--cth-ink-500)'];
  return <span style={{ fontSize: 12, fontWeight: 600, color }} data-engine-status={s.signedIn}>{text}</span>;
}

function OpenRouterConnect({ hasKey, onConnected }: { hasKey: boolean; onConnected: () => void }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const go = async () => {
    setBusy(true);
    setNote(null);
    const r = await window.cth.openRouterConnect().catch((e: Error) => ({ ok: false, error: e.message }));
    setBusy(false);
    if (r.ok) { setNote({ ok: true, text: 'OpenRouter conectado. A chave foi guardada criptografada.' }); onConnected(); }
    else if (r.error !== 'cancelado') setNote({ ok: false, text: `Não conectou: ${r.error ?? 'erro desconhecido'}` });
  };
  return (
    <div style={BOX} data-provider-signin="openrouter">
      <p style={HEAD}>Entrar pelo navegador</p>
      <p style={LINE}>
        O navegador abre o OpenRouter; você entra, autoriza o Nuria Agents e o OpenRouter devolve uma chave, que fica guardada aqui
        criptografada. Dá para limitar o gasto dela na própria página de autorização.
      </p>
      {hasKey && !note && <p style={QUIET}>Já existe uma chave salva; conectar de novo troca por uma nova.</p>}
      <span style={ROW}>
        <PixelButton size="sm" variant="primary" disabled={busy} onClick={() => { void go(); }} dataAttrs={{ 'data-openrouter-connect': '' }}>
          {busy ? 'Esperando a autorização…' : hasKey ? 'Conectar de novo' : 'Conectar com OpenRouter'}
        </PixelButton>
        {busy && <PixelButton size="sm" variant="ghost" onClick={() => { void window.cth.openRouterCancel(); }}>Cancelar</PixelButton>}
      </span>
      {note && <p style={{ ...QUIET, color: note.ok ? 'var(--cth-status-success)' : 'var(--cth-status-blocked)' }} data-openrouter-note>{note.text}</p>}
    </div>
  );
}

function EngineConnect({ backend }: { backend: string }) {
  const e = ENGINE_FOR[backend];
  const [row, setRow] = useState<EngineRow | null>(null);
  const [login, setLogin] = useState<EngineLoginState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [copied, setCopied] = useState(false);

  const read = async (fresh = false) => {
    if (!e) return;
    if (fresh) await window.cth.enginesRefresh(e.provider);
    const rows = await window.cth.enginesList().catch(() => [] as EngineRow[]);
    setRow(rows.find((r) => r.provider === e.provider) ?? null);
  };
  useEffect(() => { void read(); }, [backend]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (!e) return undefined;
    return window.cth.onEngineLogin((s) => {
      if (s.provider !== e.provider) return;
      setLogin(s);
      if (s.phase !== 'running') void read(true);
    });
  }, [backend]); // eslint-disable-line react-hooks/exhaustive-deps
  if (!e) return null;

  const running = login?.phase === 'running';
  const start = async () => {
    setError(null);
    setCode('');
    setLogin(null);
    const r = await window.cth.engineLogin(e.provider);
    if (!r.ok) setError(r.error ?? 'não foi possível começar o login');
  };
  const p = login?.prompt ?? null;

  return (
    <div style={BOX} data-provider-signin={e.provider}>
      <span style={{ ...ROW, justifyContent: 'space-between' }}>
        <p style={HEAD}>Entrar pelo navegador com o {e.label}</p>
        {row && <Status s={row} />}
      </span>
      <p style={LINE}>
        O {e.label} usa {e.account}, sem chave. O login é o do próprio {e.label}: o app só abre a página e mostra o código.
        A chave abaixo serve para os outros motores (OpenCode, Crush, pi.dev, Qwen).
      </p>
      {row && !row.installed && <p style={QUIET}>Instale o {e.label} primeiro: o app oferece a instalação quando você contrata um agente com ele.</p>}
      {row?.installed && !row.canSignIn && (
        <p style={QUIET}>O {e.label} pede o login na primeira vez que um agente o usa: escolha a conta no terminal do agente.</p>
      )}
      {row?.installed && row.canSignIn && !running && (
        <span style={ROW}>
          <PixelButton size="sm" variant={row.signedIn === 'signed-in' ? 'secondary' : 'primary'} onClick={() => { void start(); }} dataAttrs={{ 'data-engine-login': e.provider }}>
            {row.signedIn === 'signed-in' ? 'Entrar com outra conta' : 'Entrar pelo navegador'}
          </PixelButton>
        </span>
      )}
      {running && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }} data-engine-login-running>
          {!p && <p style={QUIET}>Começando o login do {e.label}…</p>}
          {p?.url && p.trusted && (
            <span style={ROW}>
              <PixelButton size="sm" variant="primary" onClick={() => { void window.cth.engineLoginOpen(e.provider); }} dataAttrs={{ 'data-engine-login-open': '' }}>Abrir a página de login</PixelButton>
              <span style={QUIET}>{(() => { try { return new URL(p.url).host; } catch { return ''; } })()}</span>
            </span>
          )}
          {p?.url && !p.trusted && <p style={QUIET}>O {e.label} mostrou um link que não é de login conhecido; ele não será aberto.</p>}
          {p?.code && (
            <span style={ROW}>
              <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 22, letterSpacing: 2, color: 'var(--cth-ink-900)' }} data-engine-login-code>{p.code}</span>
              <PixelButton size="sm" variant="secondary" onClick={() => { void navigator.clipboard.writeText(p.code ?? ''); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>{copied ? 'Copiado' : 'Copiar'}</PixelButton>
              <span style={QUIET}>Digite este código na página de login.</span>
            </span>
          )}
          {p?.kind === 'paste-code' && (
            <form style={ROW} onSubmit={(ev) => { ev.preventDefault(); void window.cth.engineLoginPaste(e.provider, code).then((r) => { if (r.ok) setCode(''); else setError(r.error ?? 'não foi possível enviar o código'); }); }}>
              <input value={code} onChange={(ev) => setCode(ev.target.value)} placeholder="cole aqui o código que a página mostrou" aria-label="Código da página de login" autoComplete="off" spellCheck={false} style={INPUT} />
              <PixelButton size="sm" variant="primary" disabled={!code.trim()} dataAttrs={{ 'data-engine-login-paste': '' }}>Enviar</PixelButton>
            </form>
          )}
          <span style={ROW}>
            <PixelButton size="sm" variant="ghost" onClick={() => { void window.cth.engineLoginStop(e.provider); setLogin(null); }}>Cancelar</PixelButton>
          </span>
        </div>
      )}
      {login?.phase === 'success' && <p style={{ ...QUIET, color: 'var(--cth-status-success)' }} data-engine-login-done>Login concluído no {e.label}.</p>}
      {login && (login.phase === 'failure' || login.phase === 'ended') && (
        <p style={{ ...QUIET, color: 'var(--cth-status-blocked)', whiteSpace: 'pre-wrap' }}>O login não terminou.{login.tail ? `\n${login.tail}` : ''}</p>
      )}
      {error && <p style={{ ...QUIET, color: 'var(--cth-status-blocked)' }}>{error}</p>}
    </div>
  );
}

/** What goes above a provider's key field. Nothing for a provider with no browser sign in (Groq). */
export function ProviderSignIn({ backend, hasKey, onConnected }: { backend: string; hasKey: boolean; onConnected: () => void }) {
  if (backend === 'openrouter') return <OpenRouterConnect hasKey={hasKey} onConnected={onConnected} />;
  if (ENGINE_FOR[backend]) return <EngineConnect backend={backend} />;
  return null;
}
