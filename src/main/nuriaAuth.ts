/**
 * "Entrar com a Nuria": the app's own Nuria session (design rev. 2, stage 1).
 *
 * OAuth 2.1 authorization code + PKCE S256 + state + RFC 9207 `iss`, with the
 * system browser and a one-shot loopback listener on 127.0.0.1 (RFC 8252
 * §7.3). The client registers itself once per install (RFC 7591) and keeps its
 * client_id; it registers again when its port is taken, when the server no
 * longer knows it, after 30 days, or when the person asks for a fresh try.
 *
 * The session lives in main only. It is sealed in the app's secret store for
 * `{kind:'app'}` (never readable as agent env), or kept in memory for the run
 * when the store is not safe to write (Linux basic_text, unreadable keychain).
 * `getAccessToken()` is the only way to a token: it refreshes ahead of expiry,
 * single-flight, persisting the rotated refresh token before anyone sees the
 * new access token. Only a real `invalid_grant` / `invalid_client` ends the
 * session; 429, 5xx, a proxy's HTML or no network keep it (offline).
 *
 * Electron free: main/nuriaAuthHost.ts injects the browser, the store, the
 * store's health, the pages' words and the clock. Nothing here logs a token, a
 * code or a URL that carries one; `deps.log` gets short codes only.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { pkcePair } from './providerLogin';
import { NURIA_MARK_DATA_URI } from './nuriaMarkData';
import {
  NURIA_CLIENT_ID_URL,
  NURIA_CLIENT_REF,
  NURIA_HTTP_TIMEOUT_MS,
  NURIA_LAST_ACCOUNT_REF,
  NURIA_LOOPBACK_HOST,
  NURIA_MCP_OFFERED_REF,
  NURIA_OAUTH_WAIT_MS,
  NURIA_REFRESH_SKEW_MS,
  NURIA_REVOKE_TIMEOUT_MS,
  NURIA_SCOPES_READ,
  NURIA_SESSION_REF,
  backoffMs,
  buildAuthorizeUrl,
  checkCallback,
  checkMetadata,
  classifyTokenError,
  clientUsable,
  defaultMetadata,
  parseClientRecord,
  parseSessionRecord,
  parseTokenResponse,
  redirectUriFor,
  refreshDueAt,
  resourceFor,
  scopeNeedsConfirm,
  sameAccount,
  type NuriaAccount,
  type NuriaClientRecord,
  type NuriaErrorCode,
  type NuriaLang,
  type NuriaPhase,
  type NuriaPublicState,
  type NuriaServerMetadata,
  type NuriaSessionRecord,
  type NuriaStoreWarning
} from '../shared/nuriaAuth';

/** The words of the pages served in the browser tab, in the person's language. */
export interface NuriaPages {
  successTitle: string;
  successBody: string;
  badRequestTitle: string;
  badRequestBody: string;
  deniedTitle: string;
  deniedBody: string;
  failedTitle: string;
  failedBody: string;
}

export interface NuriaSecretsPort {
  get(ref: string): string | undefined;
  set(ref: string, text: string): { ok: boolean; error?: string };
  remove(ref: string): void;
}

interface Timers {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (h: unknown) => void;
}

export interface NuriaAuthDeps {
  /** The pinned issuer (the real one, or a dev-only override). */
  issuer: string;
  /** Dev only: print the authorize address instead of opening the browser. */
  printAuthorizeUrl?: boolean;
  print?: (line: string) => void;
  openExternal: (url: string) => void | Promise<void>;
  fetchImpl?: typeof fetch;
  secrets: NuriaSecretsPort;
  /** Asked at start and at every sign-in. */
  storeHealth: () => { persist: boolean; warning?: NuriaStoreWarning };
  emit?: (s: NuriaPublicState) => void;
  /** Short codes only, never a value. */
  log?: (code: string) => void;
  pages: (lang: NuriaLang) => NuriaPages;
  now?: () => number;
  timers?: Timers;
  waitMs?: number;
  /** A client ID metadata document URL; when set, registration is skipped. */
  clientIdUrl?: string | null;
  scopes?: readonly string[];
  /** After a sign-in: bring the window to the front. */
  onSignedIn?: () => void;
}

export type NuriaTokenResult =
  | { ok: true; token: string; gen: number }
  | { ok: false; error: 'signed_out' | 'reauth_required' | 'offline' };

export type NuriaSignInResult = { ok: true } | { ok: false; error: NuriaErrorCode };

const MAX_TIMER_MS = 2_147_483_647;
const MAX_BODY_BYTES = 256 * 1024;

const b64url = (b: Buffer): string => b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const esc = (s: string): string => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

/**
 * The page the browser tab lands on: the Nuria mark (inlined, nothing is
 * loaded), the brand red, the words. No link, no script; served no-store.
 */
function page(lang: NuriaLang, title: string, text: string, ok = false): string {
  const accent = ok ? '#D9133A' : '#A3A3A3';
  return `<!doctype html><html lang="${esc(lang)}"><head><meta charset="utf-8"><meta name="referrer" content="no-referrer"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>`
    + '<style>html,body{height:100%;margin:0}body{display:grid;place-items:center;background:radial-gradient(120% 80% at 50% -10%,rgba(217,19,58,.16),rgba(217,19,58,0) 55%),#1A1A1A;color:#FAFAFA;font:16px/1.5 Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",system-ui,sans-serif;-webkit-font-smoothing:antialiased}'
    + 'main{text-align:center;max-width:30em;padding:0 16px}img{width:64px;height:64px;border-radius:16px;box-shadow:0 8px 24px rgba(217,19,58,.25)}'
    + 'h1{margin:20px 0 8px;font-size:24px;line-height:32px;font-weight:600;letter-spacing:-.01em}p{margin:0;color:#D4D4D4;text-wrap:balance}'
    + `.bar{width:40px;height:3px;border-radius:2px;margin:16px auto 0;background:${accent}}</style></head>`
    + `<body><main><img src="${NURIA_MARK_DATA_URI}" alt="Nuria"><h1>${esc(title)}</h1><p>${esc(text)}</p><div class="bar"></div></main></body></html>`;
}

class NuriaHttpError extends Error {
  constructor(readonly status: number, readonly contentType: string | null, readonly body: string, readonly retryAfter: string | null) {
    super(`http ${status}`);
  }
}
class NuriaNetworkError extends Error {}

interface Attempt {
  id: number;
  lang: NuriaLang;
  url: string | null;
  server: Server | null;
  timer: unknown;
  done: boolean;
  consumed: boolean;
  finish: (r: NuriaSignInResult, phase: NuriaPhase) => void;
}

export function createNuriaAuth(deps: NuriaAuthDeps) {
  const now = deps.now ?? Date.now;
  // Timers never keep the process alive on their own (unref).
  const T: Timers = deps.timers ?? {
    setTimeout: (fn, ms) => { const h = setTimeout(fn, ms); h.unref?.(); return h; },
    clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>)
  };
  const fetchImpl = deps.fetchImpl ?? fetch;
  const issuer = deps.issuer;
  const resource = resourceFor(issuer);
  const scopes = deps.scopes ?? NURIA_SCOPES_READ;
  const clientIdUrl = deps.clientIdUrl === undefined ? NURIA_CLIENT_ID_URL : deps.clientIdUrl;
  const log = (code: string) => { try { deps.log?.(code); } catch { /* logging never breaks auth */ } };

  let health = deps.storeHealth();
  let session: NuriaSessionRecord | null = null;
  let clientMem: NuriaClientRecord | null = null;
  let meta: NuriaServerMetadata | null = null;
  /** Bumped on every sign-in and sign-out: a late refresh of an older session is dropped. */
  let epoch = 0;
  /** Bumped on every new access token. */
  let gen = 0;
  let flight: Promise<void> | null = null;
  let offline = false;
  let expired = false;
  let backoffAttempt = 0;
  let refreshTimer: unknown = null;
  let attempt: Attempt | null = null;
  let attemptSeq = 0;
  let phase: NuriaPhase = 'idle';
  let lastError: NuriaErrorCode | undefined;
  let waitingSince: number | undefined;
  let waitEndsAt: number | undefined;
  /** The account of a session that ended without a sign-out (§3.4): the
   *  server ended it in this run, or it was gone at start while the store
   *  still named the last account (`nuria:lastAccount`). A new sign-in is
   *  compared with it, by identity key, before anything is swapped. */
  let previousAccount: NuriaAccount | null = null;
  /** previousAccount's identity key; null = unknown, which never matches. */
  let previousKey: string | null = null;
  /** A different account's session, held unsaved until the person chooses. */
  let pendingSwitch: NuriaSessionRecord | null = null;
  /** The account `pendingSwitch` would replace (the ended session's, or the live one's). */
  let switchFrom: NuriaAccount | null = null;
  let previousMcpAllowed = false;

  // ─── State ──────────────────────────────────────────────────────────────

  function publicState(): NuriaPublicState {
    const s: NuriaPublicState = { status: session ? 'signedIn' : 'signedOut', phase };
    if (!session && expired) {
      s.reason = 'expired';
      if (previousAccount) s.previousAccount = { ...previousAccount };
    }
    if (session) {
      s.account = { ...session.account };
      s.scope = session.scope;
      s.scopeNeedsConfirm = scopeNeedsConfirm(session.scope, scopes);
      s.mcpAllowed = session.mcpAllowed;
      if (mcpOfferedFor(session.account)) s.mcpOffered = true;
      if (session.scopeAccepted) s.scopeAccepted = true;
      s.since = session.obtainedAt;
      if (offline) s.offline = true;
    }
    if (pendingSwitch && switchFrom) s.mismatch = { from: { ...switchFrom }, to: { ...pendingSwitch.account } };
    if (lastError && phase === 'error') s.error = lastError;
    if (lastError === 'denied' && phase === 'idle') s.error = 'denied';
    if (health.warning) s.storeWarning = health.warning;
    if (phase === 'waiting' && waitingSince !== undefined) { s.waitingSince = waitingSince; s.waitEndsAt = waitEndsAt; }
    return s;
  }

  function emit(): void {
    try { deps.emit?.(publicState()); } catch { /* a closed window */ }
  }

  function setPhase(p: NuriaPhase, error?: NuriaErrorCode): void {
    phase = p;
    lastError = error;
    if (p !== 'waiting') { waitingSince = undefined; waitEndsAt = undefined; }
    emit();
  }

  // ─── Store ──────────────────────────────────────────────────────────────

  function persistSession(rec: NuriaSessionRecord): void {
    session = rec;
    if (!health.persist) return;
    saveLastAccount(rec);
    let r: { ok: boolean };
    try { r = deps.secrets.set(NURIA_SESSION_REF, JSON.stringify(rec)); } catch { r = { ok: false }; }
    if (!r.ok) {
      // Could not seal: keep it for this run only, and say so. Whatever is on
      // disk is now older than this session (after a rotation its refresh
      // token is already spent at the server), so it goes too: the next start
      // must not open the gate on a record that can only die.
      health = { persist: false, warning: health.warning ?? 'noKeychain' };
      log('store_write_failed');
      try { deps.secrets.remove(NURIA_SESSION_REF); } catch { log('store_remove_failed'); }
    }
  }

  function wipeSession(): void {
    session = null;
    try { deps.secrets.remove(NURIA_SESSION_REF); } catch { log('store_remove_failed'); }
  }

  // ─── The MCP card, once per account (D4) ───────────────────────────────

  /** Accounts that answered the card on this install, as short hashes (no
   *  account data at rest). Sealed when the store allows, else this run only. */
  let offered: Set<string> | null = null;
  const MAX_OFFERED = 64;

  function accountKey(a: NuriaAccount): string {
    return createHash('sha256').update(`${issuer}|${a.sub ?? ''}|${a.workspaceId ?? ''}`).digest('hex').slice(0, 32);
  }

  /** The identity a mismatch check compares (sub + workspace, as sameAccount),
   *  hashed; null when the account has no sub (unknown never matches). */
  function identityKey(a: NuriaAccount): string | null {
    return a.sub ? accountKey(a) : null;
  }

  // ─── The last signed-in account (§3.4 across restarts) ─────────────────

  /**
   * Sealed next to the session, kept when the server ends the session or the
   * app quits, cleared only by an explicit "Sair": a different account signing
   * in at the door after a relaunch is still asked about. It holds the hashed
   * identity, the MCP opt-in and the display name for the dialog: the same
   * account data the sealed session already holds, nothing in any log.
   */
  let lastAccountWritten: string | null = null;
  function saveLastAccount(rec: NuriaSessionRecord): void {
    if (!health.persist) return;
    const display: NuriaAccount = {};
    if (rec.account.name) display.name = rec.account.name;
    if (rec.account.email) display.email = rec.account.email;
    if (rec.account.workspaceName) display.workspaceName = rec.account.workspaceName;
    const text = JSON.stringify({ v: 1, key: identityKey(rec.account), mcpAllowed: rec.mcpAllowed, account: display });
    // A refresh rewrites the session, not who it belongs to: write only on change.
    if (text === lastAccountWritten) return;
    try {
      const r = deps.secrets.set(NURIA_LAST_ACCOUNT_REF, text);
      if (r.ok) lastAccountWritten = text;
      else log('store_write_failed');
    } catch { log('store_write_failed'); }
  }

  function loadLastAccount(): { key: string | null; mcpAllowed: boolean; account: NuriaAccount } | null {
    if (!health.persist) return null;
    try {
      const v = JSON.parse(deps.secrets.get(NURIA_LAST_ACCOUNT_REF) ?? 'null') as { v?: unknown; key?: unknown; mcpAllowed?: unknown; account?: unknown } | null;
      if (!v || v.v !== 1) return null;
      const key = typeof v.key === 'string' && /^[0-9a-f]{32}$/.test(v.key) ? v.key : null;
      const a = v.account && typeof v.account === 'object' ? (v.account as Record<string, unknown>) : {};
      const account: NuriaAccount = {};
      for (const f of ['name', 'email', 'workspaceName'] as const) if (typeof a[f] === 'string' && a[f]) account[f] = (a[f] as string).slice(0, 200);
      return { key, mcpAllowed: v.mcpAllowed === true, account };
    } catch { return null; }
  }

  function clearLastAccount(): void {
    lastAccountWritten = null;
    try { deps.secrets.remove(NURIA_LAST_ACCOUNT_REF); } catch { log('store_remove_failed'); }
  }

  function offeredSet(): Set<string> {
    if (offered) return offered;
    offered = new Set();
    if (health.persist) {
      try {
        const v: unknown = JSON.parse(deps.secrets.get(NURIA_MCP_OFFERED_REF) ?? '[]');
        if (Array.isArray(v)) for (const k of v) if (typeof k === 'string' && /^[0-9a-f]{32}$/.test(k)) offered.add(k);
      } catch { /* none yet */ }
    }
    return offered;
  }

  function mcpOfferedFor(a: NuriaAccount): boolean {
    return offeredSet().has(accountKey(a));
  }

  function markMcpOffered(a: NuriaAccount): void {
    const set = offeredSet();
    const k = accountKey(a);
    if (set.has(k)) return;
    set.add(k);
    while (set.size > MAX_OFFERED) set.delete(set.values().next().value as string);
    if (!health.persist) return;
    try {
      const r = deps.secrets.set(NURIA_MCP_OFFERED_REF, JSON.stringify([...set]));
      if (!r.ok) log('store_write_failed');
    } catch { log('store_write_failed'); }
  }

  function loadClient(): NuriaClientRecord | null {
    if (clientMem) return clientMem;
    if (!health.persist) return null;
    return parseClientRecord(deps.secrets.get(NURIA_CLIENT_REF));
  }

  function saveClient(rec: NuriaClientRecord): void {
    clientMem = rec;
    if (health.persist) {
      const r = deps.secrets.set(NURIA_CLIENT_REF, JSON.stringify(rec));
      if (!r.ok) log('store_write_failed');
    }
  }

  /**
   * The stored registration must not be reused. With `forClientId`, only when
   * the stored record IS that client: a session obtained under an older
   * registration says nothing about a newer one an attempt saved since.
   */
  function markClientStale(forClientId?: string): void {
    const rec = loadClient();
    if (!rec || rec.stale) return;
    if (forClientId !== undefined && rec.clientId !== forClientId) return;
    saveClient({ ...rec, stale: true });
  }

  /** Read the stored session. No network: the gate decides from this alone. */
  function init(): NuriaPublicState {
    health = deps.storeHealth();
    if (health.persist) {
      let text: string | undefined;
      try { text = deps.secrets.get(NURIA_SESSION_REF); } catch { text = undefined; }
      const rec = parseSessionRecord(text, issuer);
      if (rec && (rec.refreshToken || rec.accessExpiresAt > now())) session = rec;
      else if (rec) wipeSession();
      if (!session) {
        // No live session, but the store remembers who used this app last
        // (the server ended it, or it died before a quit): compare with it.
        const last = loadLastAccount();
        if (last) { previousAccount = last.account; previousKey = last.key; previousMcpAllowed = last.mcpAllowed; }
      }
    }
    armRefresh();
    return publicState();
  }

  // ─── HTTP ───────────────────────────────────────────────────────────────

  async function readCapped(r: Response): Promise<string> {
    const text = await r.text();
    return text.length > MAX_BODY_BYTES ? text.slice(0, MAX_BODY_BYTES) : text;
  }

  /** `json: false` (revocation, RFC 7009): any 2xx is success, the body (often empty) is not read as JSON. */
  async function postForm(url: string, form: Record<string, string>, timeoutMs = NURIA_HTTP_TIMEOUT_MS, opts: { json?: boolean } = {}): Promise<unknown> {
    let r: Response;
    try {
      r = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams(form).toString(),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs)
      });
    } catch {
      throw new NuriaNetworkError('network');
    }
    let body: string;
    try { body = await readCapped(r); } catch { throw new NuriaNetworkError('network'); }
    const ct = r.headers.get('content-type');
    if (!r.ok) throw new NuriaHttpError(r.status, ct, body, r.headers.get('retry-after'));
    if (opts.json === false) return null;
    try { return JSON.parse(body); } catch { throw new NuriaHttpError(r.status, ct, body, null); }
  }

  async function discover(): Promise<NuriaServerMetadata> {
    if (meta) return meta;
    let r: Response | null = null;
    try {
      r = await fetchImpl(`${issuer}/.well-known/oauth-authorization-server`, { headers: { accept: 'application/json' }, redirect: 'error', signal: AbortSignal.timeout(NURIA_HTTP_TIMEOUT_MS) });
    } catch {
      r = null;
    }
    if (!r || !r.ok) {
      // Offline or the document is down: the built-in endpoints, not cached.
      log('discovery_fallback');
      return defaultMetadata(issuer);
    }
    let raw: unknown;
    try { raw = JSON.parse(await readCapped(r)); } catch { log('discovery_fallback'); return defaultMetadata(issuer); }
    const checked = checkMetadata(raw, issuer);
    if (!checked) { log('discovery_mismatch'); throw new Error('badResponse'); }
    meta = checked;
    return checked;
  }

  async function register(m: NuriaServerMetadata, port: number): Promise<NuriaClientRecord> {
    if (!m.registration_endpoint) throw new Error('clientRejected');
    let r: Response;
    try {
      r = await fetchImpl(m.registration_endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({
          client_name: 'Nuria Agents',
          redirect_uris: [redirectUriFor(port)],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
          scope: scopes.join(' ')
        }),
        redirect: 'error',
        signal: AbortSignal.timeout(NURIA_HTTP_TIMEOUT_MS)
      });
    } catch {
      throw new Error('network');
    }
    let j: { client_id?: unknown } = {};
    try { j = JSON.parse(await readCapped(r)) as { client_id?: unknown }; } catch { /* checked below */ }
    // The server answered, so it is not the person's network.
    if (!r.ok) throw new Error(r.status >= 500 || r.status === 429 ? 'server' : 'clientRejected');
    if (typeof j.client_id !== 'string' || !j.client_id || j.client_id.length > 512) throw new Error('badResponse');
    log('client_registered');
    return { v: 1, issuer, clientId: j.client_id, registeredPort: port, registeredAt: now() };
  }

  // ─── Loopback ───────────────────────────────────────────────────────────

  function bind(port: number): Promise<Server | null> {
    return new Promise((resolve) => {
      const s = createServer();
      s.headersTimeout = 10_000;
      s.requestTimeout = 30_000;
      const onError = () => { s.close(); resolve(null); };
      s.once('error', onError);
      s.listen(port, NURIA_LOOPBACK_HOST, () => {
        s.off('error', onError);
        s.on('error', () => undefined);
        resolve(s);
      });
    });
  }

  const portOf = (s: Server): number => (s.address() as { port: number }).port;

  function closeServer(s: Server | null): void {
    if (!s) return;
    try { s.close(); } catch { /* closed */ }
    try { s.closeAllConnections(); } catch { /* closed */ }
  }

  function send(res: ServerResponse, status: number, html: string | null): void {
    if (res.headersSent) return;
    res.writeHead(status, html === null
      ? { 'cache-control': 'no-store', 'content-length': '0', connection: 'close' }
      : {
          'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', connection: 'close',
          // The page loads nothing: its mark is a data URI and its style inline; no script, no frame, no form.
          'content-security-policy': "default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
        });
    res.end(html ?? undefined);
  }

  // ─── Sign-in ────────────────────────────────────────────────────────────

  function cancelAttempt(): void {
    const a = attempt;
    if (a && !a.done) a.finish({ ok: false, error: 'cancelled' }, 'idle');
  }

  /**
   * One whole sign-in. Resolves when it ends: signed in, refused, cancelled,
   * timed out or superseded by a newer one. `fresh` registers a new client
   * on a new port (the 25 s "Tentar de novo").
   */
  function signIn(lang: NuriaLang, opts: { fresh?: boolean } = {}): Promise<NuriaSignInResult> {
    cancelAttempt();
    // A new attempt drops any other account's unsaved tokens.
    pendingSwitch = null;
    switchFrom = null;
    const id = ++attemptSeq;
    return new Promise<NuriaSignInResult>((resolve) => {
      const a: Attempt = {
        id, lang, url: null, server: null, timer: null, done: false, consumed: false,
        finish: (r, p) => {
          if (a.done) return;
          a.done = true;
          if (a.timer !== null) T.clearTimeout(a.timer);
          closeServer(a.server);
          if (attempt === a) {
            attempt = null;
            setPhase(p, r.ok ? undefined : r.error);
          }
          log(r.ok ? 'login_succeeded' : `login_failed:${r.error}`);
          resolve(r);
        }
      };
      attempt = a;
      health = deps.storeHealth();
      setPhase('opening');
      log('login_started');
      void run(a, opts.fresh === true).catch((e: Error) => {
        const code = (['network', 'server', 'clientRejected', 'badResponse'] as const).find((c) => c === e.message) ?? 'unknown';
        a.finish({ ok: false, error: code }, 'error');
      });
    });
  }

  async function run(a: Attempt, fresh: boolean): Promise<void> {
    const m = await discover();
    if (a.done) return;

    let clientId: string;
    let server: Server | null = null;
    if (clientIdUrl) {
      clientId = clientIdUrl;
      server = await bind(0);
    } else {
      if (fresh) markClientStale();
      const rec = loadClient();
      if (clientUsable(rec, issuer, now())) {
        server = await bind(rec.registeredPort);
        clientId = rec.clientId;
        if (!server) log('client_port_busy');
      } else clientId = '';
      if (!server) {
        server = await bind(0);
        if (!server) throw new Error('unknown');
        if (a.done) { closeServer(server); return; }
        try {
          const next = await register(m, portOf(server));
          saveClient(next);
          clientId = next.clientId;
        } catch (e) {
          closeServer(server);
          throw e;
        }
      }
    }
    if (!server) throw new Error('unknown');
    a.server = server;
    if (a.done) { closeServer(server); return; }

    const port = portOf(server);
    const redirectUri = redirectUriFor(port);
    const { verifier, challenge } = pkcePair();
    const state = b64url(randomBytes(16));
    const url = buildAuthorizeUrl(m, { clientId, redirectUri, challenge, state, scope: scopes.join(' '), resource });
    a.url = url;
    const pages = deps.pages(a.lang);

    server.on('request', (req: IncomingMessage, res: ServerResponse) => {
      if (a.done || a.consumed) { send(res, 404, null); return; }
      const v = checkCallback({ method: req.method, url: req.url, host: req.headers.host }, { port, state, issuer });
      switch (v.kind) {
        case 'notFound': send(res, 404, null); return;
        case 'badState': send(res, 400, page(a.lang, pages.badRequestTitle, pages.badRequestBody)); log('callback_bad_state'); return;
        case 'badIss':
          a.consumed = true;
          send(res, 400, page(a.lang, pages.badRequestTitle, pages.badRequestBody));
          a.finish({ ok: false, error: 'issMismatch' }, 'error');
          return;
        case 'error':
          a.consumed = true;
          if (v.error === 'access_denied') {
            send(res, 200, page(a.lang, pages.deniedTitle, pages.deniedBody));
            a.finish({ ok: false, error: 'denied' }, 'idle');
          } else {
            send(res, 400, page(a.lang, pages.failedTitle, pages.failedBody));
            a.finish({ ok: false, error: v.error === 'invalid_client' || v.error === 'unauthorized_client' ? 'clientRejected' : 'unknown' }, 'error');
          }
          return;
        case 'code':
          a.consumed = true;
          // One callback only: stop taking connections while the code is traded.
          try { server?.close(); } catch { /* closed */ }
          void exchange(a, m, clientId, redirectUri, verifier, v.code).catch((): NuriaSignInResult => ({ ok: false, error: 'unknown' })).then((r) => {
            if (r.ok) send(res, 200, page(a.lang, pages.successTitle, pages.successBody, true));
            else send(res, 400, page(a.lang, pages.failedTitle, pages.failedBody));
            a.finish(r, r.ok ? 'idle' : 'error');
            if (r.ok) { try { deps.onSignedIn?.(); } catch { /* window gone */ } }
          });
          return;
      }
    });

    const waitMs = deps.waitMs ?? NURIA_OAUTH_WAIT_MS;
    a.timer = T.setTimeout(() => a.finish({ ok: false, error: 'timeout' }, 'error'), waitMs);
    waitingSince = now();
    waitEndsAt = waitingSince + waitMs;
    phase = 'waiting';
    lastError = undefined;
    emit();
    await openBrowser(url);
  }

  async function openBrowser(url: string): Promise<void> {
    if (deps.printAuthorizeUrl) {
      (deps.print ?? ((l: string) => console.info(l)))(`[nuria-auth] dev: open this address to sign in: ${url}`);
      return;
    }
    await deps.openExternal(url);
  }

  async function exchange(a: Attempt, m: NuriaServerMetadata, clientId: string, redirectUri: string, verifier: string, code: string): Promise<NuriaSignInResult> {
    if (attempt === a) { phase = 'exchanging'; emit(); }
    let body: unknown;
    try {
      body = await postForm(m.token_endpoint, {
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        client_id: clientId,
        code_verifier: verifier,
        resource
      });
    } catch (e) {
      if (e instanceof NuriaHttpError) {
        const c = classifyTokenError({ status: e.status, contentType: e.contentType, body: e.body, retryAfter: e.retryAfter });
        if (c.kind === 'dead' && c.code === 'invalid_grant') return { ok: false, error: 'expiredCode' };
        if (c.kind === 'dead' && c.code === 'client_rotated') { markClientStale(clientId); return { ok: false, error: 'clientRejected' }; }
        // Nuria answered with an error: a server problem, not the person's connection.
        return { ok: false, error: e.status >= 500 || e.status === 429 ? 'server' : 'badResponse' };
      }
      return { ok: false, error: 'network' };
    }
    const t = parseTokenResponse(body, now());
    if (a.done) {
      // Cancelled, superseded or timed out while the code was traded: nobody
      // keeps this token set, so it must not stay live at the server.
      if (t) trackRevocation(revokeDropped(t.refreshToken ?? t.accessToken, t.refreshToken ? 'refresh_token' : 'access_token', clientId, m));
      return { ok: false, error: 'cancelled' };
    }
    if (!t) return { ok: false, error: 'badResponse' };
    const rec: NuriaSessionRecord = {
      v: 1,
      issuer,
      clientId,
      accessToken: t.accessToken,
      accessExpiresAt: t.accessExpiresAt,
      ...(t.refreshToken ? { refreshToken: t.refreshToken } : {}),
      scope: t.scope,
      mcpAllowed: false,
      account: t.account,
      obtainedAt: now()
    };
    if (!t.refreshToken) log('no_refresh_token');
    // §3.4: this run was using another session (one the server ended, or one
    // still live when a sign-in was started anyway). When the new one is not
    // provably the same account (unknown counts as different), nothing is
    // swapped: the tokens wait, unsaved, for the person's choice.
    const from = previousAccount ?? (session ? session.account : null);
    const same = previousAccount
      ? previousKey !== null && identityKey(rec.account) === previousKey
      : session ? sameAccount(session.account, rec.account) : true;
    if (from && !same) {
      pendingSwitch = rec;
      switchFrom = { ...from };
      log('account_mismatch');
      return { ok: true };
    }
    // The same account again: its earlier MCP opt-in (and grant acceptance) still holds.
    if (previousAccount && previousMcpAllowed) rec.mcpAllowed = true;
    // The same account over a session that is still live: the old record is
    // replaced, so its refresh token is revoked rather than left live at the
    // server until it expires (as resolveMismatch does for another account).
    const replaced = !previousAccount && session ? session : null;
    if (replaced) {
      rec.mcpAllowed = replaced.mcpAllowed;
      if (replaced.scopeAccepted && rec.scope === replaced.scope) rec.scopeAccepted = true;
    }
    adopt(rec);
    if (replaced) {
      const token = replaced.refreshToken ?? replaced.accessToken;
      if (token !== (rec.refreshToken ?? rec.accessToken)) {
        trackRevocation(revokeDropped(token, replaced.refreshToken ? 'refresh_token' : 'access_token', replaced.clientId, m));
      }
    }
    return { ok: true };
  }

  /** Make `rec` the session: a new epoch and generation, saved, refreshed on time. */
  function adopt(rec: NuriaSessionRecord): void {
    epoch++;
    gen++;
    offline = false;
    expired = false;
    backoffAttempt = 0;
    previousAccount = null;
    previousKey = null;
    previousMcpAllowed = false;
    pendingSwitch = null;
    switchFrom = null;
    persistSession(rec);
    armRefresh();
  }

  /**
   * The person's answer to an account mismatch. 'keepOld' throws the new
   * tokens away unsaved (the app stays signed out, as before). 'useNew' saves
   * the new session; the host then tears down and relaunches.
   */
  function resolveMismatch(choice: 'useNew' | 'keepOld'): { ok: boolean } {
    const p = pendingSwitch;
    if (!p) return { ok: false };
    if (choice === 'keepOld') {
      pendingSwitch = null;
      switchFrom = null;
      log('account_mismatch_kept');
      // B's tokens are thrown away unsaved: revoke them so they do not stay live.
      trackRevocation(revokeDropped(p.refreshToken ?? p.accessToken, p.refreshToken ? 'refresh_token' : 'access_token', p.clientId));
      emit();
      return { ok: true };
    }
    // A's session was still live (a sign-in started anyway): it is replaced,
    // so its refresh token is revoked rather than left live at the server.
    const old = session;
    if (old) trackRevocation(revokeDropped(old.refreshToken ?? old.accessToken, old.refreshToken ? 'refresh_token' : 'access_token', old.clientId));
    adopt(p);
    log('account_switched');
    emit();
    return { ok: true };
  }

  function reopen(): { ok: boolean } {
    const a = attempt;
    if (!a || a.done || !a.url || phase !== 'waiting') return { ok: false };
    void openBrowser(a.url).catch(() => undefined);
    return { ok: true };
  }

  /** The address the waiting attempt opened, for "Copiar link". Main puts it
   *  on the clipboard; it carries no code or token. */
  function authorizeUrl(): string | null {
    return attempt && !attempt.done && phase === 'waiting' ? attempt.url : null;
  }

  function cancel(): { ok: true } {
    cancelAttempt();
    return { ok: true };
  }

  // ─── Refresh ────────────────────────────────────────────────────────────

  function clearRefreshTimer(): void {
    if (refreshTimer !== null) T.clearTimeout(refreshTimer);
    refreshTimer = null;
  }

  function armAt(delay: number): void {
    clearRefreshTimer();
    const d = Math.max(0, delay);
    if (d > MAX_TIMER_MS) { refreshTimer = T.setTimeout(armRefresh, MAX_TIMER_MS); return; }
    refreshTimer = T.setTimeout(() => { refreshTimer = null; void refresh().catch(() => undefined); }, d);
  }

  function armRefresh(): void {
    clearRefreshTimer();
    if (!session || offline) return;
    if (!session.refreshToken) return;
    armAt(refreshDueAt(session) - now());
  }

  function refresh(): Promise<void> {
    if (!flight) flight = doRefresh().finally(() => { flight = null; });
    return flight;
  }

  function goTransient(code: string, retryAfterMs?: number): void {
    offline = true;
    log(`refresh_transient:${code}`);
    // Never sooner than the backoff step: a `Retry-After: 0` (or a date in the
    // past) must not turn into a tight loop against the token endpoint.
    const wait = Math.max(retryAfterMs ?? 0, backoffMs(backoffAttempt));
    backoffAttempt++;
    armAt(wait);
    emit();
  }

  function goDead(code: 'invalid_grant' | 'client_rotated'): void {
    log(code === 'client_rotated' ? 'client_rotated' : 'session_expired');
    if (session) {
      previousAccount = { ...session.account };
      previousKey = identityKey(session.account);
      previousMcpAllowed = session.mcpAllowed;
      // The server ended this session's grant (invalid_grant) or no longer
      // knows its client (invalid_client). Either way the registration it was
      // obtained under is suspect (a server that forgot its clients answers
      // invalid_grant on refresh and "bad client" on authorize), so the next
      // sign-in registers again instead of sending the person to a browser
      // error for 25 s. Only that session's own client is marked.
      markClientStale(session.clientId);
    }
    clearRefreshTimer();
    epoch++;
    gen++;
    wipeSession();
    offline = false;
    expired = true;
    emit();
  }

  async function doRefresh(): Promise<void> {
    const s = session;
    if (!s) return;
    const myEpoch = epoch;
    if (!s.refreshToken) {
      if (s.accessExpiresAt <= now()) goDead('invalid_grant');
      return;
    }
    let m: NuriaServerMetadata;
    try { m = await discover(); } catch { goTransient('discovery'); return; }
    let body: unknown;
    try {
      body = await postForm(m.token_endpoint, {
        grant_type: 'refresh_token',
        refresh_token: s.refreshToken,
        client_id: s.clientId,
        resource
      });
    } catch (e) {
      if (epoch !== myEpoch) return;
      const c = e instanceof NuriaHttpError
        ? classifyTokenError({ status: e.status, contentType: e.contentType, body: e.body, retryAfter: e.retryAfter }, now())
        : classifyTokenError({ network: true });
      if (c.kind === 'dead') goDead(c.code);
      else goTransient(c.code, c.retryAfterMs);
      return;
    }
    if (epoch !== myEpoch || !session) {
      // Signed out (or replaced) while this refresh was in the air: the server
      // has already rotated, and nobody will ever store the new refresh token.
      // Revoke it so it does not stay live until it expires.
      const late = parseTokenResponse(body, now());
      if (late?.refreshToken) await revokeQuietly(m, late.refreshToken, 'refresh_token', s.clientId);
      return;
    }
    const t = parseTokenResponse(body, now());
    if (!t) { goTransient('not_json'); return; }
    // Merge onto the record as it is NOW, not the copy taken before the await:
    // a consent turned off (setMcpAllowed) during the round-trip must stay off.
    const cur = session;
    // Persist the rotated refresh token BEFORE the new access token is handed out.
    persistSession({
      ...cur,
      accessToken: t.accessToken,
      accessExpiresAt: t.accessExpiresAt,
      ...(t.refreshToken ? { refreshToken: t.refreshToken } : {}),
      // An omitted scope on refresh means the same grant (RFC 6749 §5.1).
      scope: t.scope ?? cur.scope,
      // A grant that changed on refresh must be accepted again.
      ...(t.scope !== null && t.scope !== cur.scope ? { scopeAccepted: false } : {}),
      account: { ...cur.account, ...t.account },
      lastRefreshAt: now()
    });
    gen++;
    offline = false;
    backoffAttempt = 0;
    armRefresh();
    emit();
  }

  function currentToken(): NuriaTokenResult {
    if (!session) return { ok: false, error: expired ? 'reauth_required' : 'signed_out' };
    if (session.accessExpiresAt > now()) return { ok: true, token: session.accessToken, gen };
    return { ok: false, error: 'offline' };
  }

  /** THE way to a token, in main only. Refreshes when under 60 s are left. */
  async function getAccessToken(): Promise<NuriaTokenResult> {
    if (!session) return currentToken();
    const left = session.accessExpiresAt - now();
    if (left > NURIA_REFRESH_SKEW_MS) return currentToken();
    // A short-lived token (60 s or less) is used until its refresh is due
    // (refreshDueAt's floor), not refreshed on every call.
    if (left > 0 && now() < refreshDueAt(session)) return currentToken();
    // While offline the backoff timer owns the retries: callers do not hammer.
    if (offline && !flight) return currentToken();
    await refresh();
    return currentToken();
  }

  /**
   * An upstream 401 for a request made with token generation `usedGen`. When
   * that is still the current one, refresh (joining any flight in progress);
   * when a newer token exists, just use it. The caller retries once.
   */
  async function handleUnauthorized(usedGen: number): Promise<NuriaTokenResult> {
    if (!session) return currentToken();
    if (usedGen !== gen) return currentToken();
    // Backing off (offline, or a 429's Retry-After): the timer owns the next
    // try, so an agent's 401 does not send another refresh.
    if (offline && !flight) return { ok: false, error: 'offline' };
    await refresh();
    if (gen === usedGen) return session ? { ok: false, error: 'offline' } : currentToken();
    return currentToken();
  }

  /** The network came back, or the computer woke up. */
  function nudge(): void {
    if (!session) return;
    if (offline) { clearRefreshTimer(); void refresh().catch(() => undefined); return; }
    if (session.refreshToken && refreshDueAt(session) <= now()) { void refresh().catch(() => undefined); return; }
    armRefresh();
  }

  // ─── Sign-out and the rest ──────────────────────────────────────────────

  /**
   * Forget the session here (memory and store at once, so nothing can use it
   * any more), then revoke the refresh token when the server has a revocation
   * endpoint (best effort, 5 s cap). The client registration is kept. The
   * teardown and relaunch around it are the host's.
   */
  /** Best-effort revocation (5 s cap) when the server has an endpoint for it. */
  async function revokeQuietly(m: NuriaServerMetadata, token: string, hint: 'refresh_token' | 'access_token', clientId: string): Promise<void> {
    if (!m.revocation_endpoint) return;
    await postForm(m.revocation_endpoint, { token, token_type_hint: hint, client_id: clientId }, NURIA_REVOKE_TIMEOUT_MS, { json: false }).then(
      () => log('revoked'),
      () => log('revoke_failed')
    );
  }

  /** Revoke a token nobody will keep (best effort, discovery and revocation each capped). */
  async function revokeDropped(token: string, hint: 'refresh_token' | 'access_token', clientId: string, known?: NuriaServerMetadata): Promise<void> {
    try {
      let capTimer: unknown = null;
      const m = known ?? meta ?? await Promise.race([
        discover(),
        new Promise<NuriaServerMetadata>((_, rej) => { capTimer = T.setTimeout(() => rej(new Error('timeout')), NURIA_REVOKE_TIMEOUT_MS); })
      ]).finally(() => { if (capTimer !== null) T.clearTimeout(capTimer); });
      await revokeQuietly(m, token, hint, clientId);
    } catch {
      log('revoke_skipped');
    }
  }

  const revocations = new Set<Promise<void>>();
  function trackRevocation(p: Promise<void>): void {
    const q = p.catch(() => undefined).finally(() => { revocations.delete(q); });
    revocations.add(q);
  }

  /** Wait for the revocations still in the air (the account switch awaits
   *  this before its relaunch cuts them off). Each is capped on its own. */
  async function settleRevocations(): Promise<void> {
    await Promise.all([...revocations]);
  }

  async function signOut(): Promise<{ ok: true }> {
    const s = session;
    const inFlight = flight;
    // The session goes first: cancelling a running attempt emits, and that
    // emit must already say signed out (an emit with the session still in
    // memory would let the host's gate latch open again mid sign-out).
    epoch++;
    gen++;
    clearRefreshTimer();
    wipeSession();
    pendingSwitch = null;
    switchFrom = null;
    offline = false;
    expired = false;
    backoffAttempt = 0;
    previousAccount = null;
    previousKey = null;
    previousMcpAllowed = false;
    // An explicit "Sair" is a deliberate switch: the next sign-in, whoever it
    // is, is not asked about, and no account data stays on this machine.
    clearLastAccount();
    cancelAttempt();
    setPhase('idle');
    log('signed_out');
    const token = s?.refreshToken ?? s?.accessToken;
    if (s && token) await revokeDropped(token, s.refreshToken ? 'refresh_token' : 'access_token', s.clientId);
    // A refresh still in the air rotates the token at the server; its late
    // answer (dropped by the epoch check) revokes the new one. Wait for that,
    // capped, so the relaunch does not cut it off.
    if (inFlight) {
      let capTimer: unknown = null;
      await Promise.race([
        inFlight.catch(() => undefined),
        new Promise<void>((r) => { capTimer = T.setTimeout(r, NURIA_REVOKE_TIMEOUT_MS); })
      ]).finally(() => { if (capTimer !== null) T.clearTimeout(capTimer); });
    }
    return { ok: true };
  }

  /** The D4 opt-in. `acceptScope` records that the person saw and accepted an
   *  unknown or broader-than-asked grant (§1.5); without it such a grant keeps
   *  the MCP off whatever `allowed` says. */
  function setMcpAllowed(allowed: boolean, acceptScope = false): { ok: boolean } {
    if (!session) return { ok: false };
    // Any answer (the card, or Settings) counts: the card is never offered again to this account.
    markMcpOffered(session.account);
    persistSession({ ...session, mcpAllowed: allowed, ...(allowed && acceptScope ? { scopeAccepted: true } : {}) });
    emit();
    return { ok: true };
  }

  function isSignedIn(): boolean { return session !== null; }

  function dispose(): void {
    cancelAttempt();
    clearRefreshTimer();
  }

  return {
    init,
    getState: publicState,
    isSignedIn,
    signIn,
    retryFresh: (lang: NuriaLang) => signIn(lang, { fresh: true }),
    reopen,
    authorizeUrl,
    cancel,
    getAccessToken,
    handleUnauthorized,
    nudge,
    signOut,
    resolveMismatch,
    hasPendingSwitch: () => pendingSwitch !== null,
    settleRevocations,
    setMcpAllowed,
    dispose
  };
}

export type NuriaAuth = ReturnType<typeof createNuriaAuth>;
