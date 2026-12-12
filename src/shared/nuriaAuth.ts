/**
 * "Entrar com a Nuria": the constants, types and pure rules of the app's own
 * Nuria sign-in (OAuth 2.1 authorization code + PKCE against mcp.nuria.run,
 * loopback redirect per RFC 8252). No Electron, no network, no file system:
 * main/nuriaAuth.ts does the I/O and asks here for every decision, so each
 * rule is tested on its own.
 *
 * Tokens never leave the main process. What the renderer may see is
 * `NuriaPublicState`, which has no token in it.
 */

// ─── Constants ──────────────────────────────────────────────────────────────

/** The one authorization server a packaged app talks to. */
export const NURIA_ISSUER = 'https://mcp.nuria.run';
/** The protected resource the tokens are for (RFC 8707), sent on authorize and every token call. */
export const NURIA_MCP_PATH = '/mcp';
export const NURIA_MCP_RESOURCE = `${NURIA_ISSUER}${NURIA_MCP_PATH}`;
/** Where "Criar conta na Nuria" goes. Fixed; never taken from the renderer. */
export const NURIA_SIGNUP_URL = 'https://app.nuria.run/signup';

/** Stage 1 asks for read access only. */
export const NURIA_SCOPES_READ = ['nuria:read', 'helpdesk:read', 'knowledge:read', 'catalog:read', 'atendimento:read', 'surveys:read'] as const;
/** For the later "Permitir que agentes escrevam na Nuria" (not requested in stage 1). */
export const NURIA_SCOPES_WRITE = ['helpdesk:write', 'knowledge:write', 'catalog:write'] as const;

/** A Nuria-hosted client ID metadata document. While null, the app registers itself (DCR). */
export const NURIA_CLIENT_ID_URL: string | null = null;
/** Whether the start door can be skipped. A product gate, not licensing (design D10). */
export const NURIA_LOGIN_REQUIRED = true;

/** How long the loopback listener waits for the browser (password reset + MFA fit). */
export const NURIA_OAUTH_WAIT_MS = 10 * 60_000;
/** A dynamically registered client older than this is registered again before use. */
export const NURIA_DCR_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
/** Network caps. */
export const NURIA_HTTP_TIMEOUT_MS = 20_000;
export const NURIA_REVOKE_TIMEOUT_MS = 5_000;
/** An access token with less than this left is refreshed before use. */
export const NURIA_REFRESH_SKEW_MS = 60_000;
/** The shortest time between two refreshes of one session (short-lived tokens). */
export const NURIA_MIN_REFRESH_GAP_MS = 10_000;
/** Lifetime assumed when the server says nothing about it. */
export const NURIA_DEFAULT_LIFETIME_MS = 5 * 60_000;
/** Backoff after a transient refresh failure, then the last step repeats. */
export const NURIA_BACKOFF_MS = [15_000, 30_000, 60_000, 120_000, 300_000] as const;
/** The longest Retry-After honoured on a 429. */
export const NURIA_RETRY_AFTER_CAP_MS = 10 * 60_000;

/** Sealed-store names (sealed for `{kind:'app'}`: never readable as agent env). */
export const NURIA_SESSION_REF = 'nuria:session';
export const NURIA_CLIENT_REF = 'nuria:client';
/** Which accounts already answered the post-login MCP card (D4): hashed keys, no account data. */
export const NURIA_MCP_OFFERED_REF = 'nuria:mcpOffered';
/** The last signed-in account (hashed identity, MCP opt-in, display name), so
 *  the §3.4 account check holds across restarts. Cleared by "Sair". */
export const NURIA_LAST_ACCOUNT_REF = 'nuria:lastAccount';

export const NURIA_CALLBACK_PATH = '/callback';
export const NURIA_LOOPBACK_HOST = '127.0.0.1';

export const NURIA_LANGS = ['pt-BR', 'en', 'es'] as const;
export type NuriaLang = (typeof NURIA_LANGS)[number];
export function nuriaLang(v: unknown): NuriaLang {
  return (NURIA_LANGS as readonly unknown[]).includes(v) ? (v as NuriaLang) : 'pt-BR';
}

/**
 * Main's own words (the paused-automation notice at start) before any window
 * exists: the language the renderer last gave main, else the OS locale's
 * family when it is one the app speaks, else the app default (pt-BR).
 */
export function nuriaLangFromLocale(saved: unknown, locale: string | undefined): NuriaLang {
  if ((NURIA_LANGS as readonly unknown[]).includes(saved)) return saved as NuriaLang;
  const fam = (locale ?? '').toLowerCase().split(/[-_]/)[0];
  if (fam === 'en') return 'en';
  if (fam === 'es') return 'es';
  return 'pt-BR';
}

// ─── Types ──────────────────────────────────────────────────────────────────

export interface NuriaAccount {
  sub?: string;
  email?: string;
  name?: string;
  workspaceId?: string;
  workspaceName?: string;
}

/** The whole session, in main only. */
export interface NuriaSessionRecord {
  v: 1;
  issuer: string;
  clientId: string;
  accessToken: string;
  /** Epoch ms. */
  accessExpiresAt: number;
  refreshToken?: string;
  /** Granted scope; null = the server did not say (unknown, never assumed read-only). */
  scope: string | null;
  /** The owner's opt-in for the Nuria MCP (D4). Off until they say yes. */
  mcpAllowed: boolean;
  /** The person confirmed an unknown or broader-than-asked grant for the MCP (§1.5). */
  scopeAccepted?: boolean;
  account: NuriaAccount;
  obtainedAt: number;
  lastRefreshAt?: number;
}

/** A dynamically registered client, kept per install. */
export interface NuriaClientRecord {
  v: 1;
  issuer: string;
  clientId: string;
  registeredPort: number;
  registeredAt: number;
  /** Set when the server stopped knowing it; the next sign-in registers again. */
  stale?: boolean;
}

export interface NuriaServerMetadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint?: string;
  revocation_endpoint?: string;
}

export type NuriaPhase = 'idle' | 'opening' | 'waiting' | 'exchanging' | 'error';

/** Codes only: the renderer turns them into words (nuriaAuth.error.*). */
export type NuriaErrorCode =
  | 'timeout'
  | 'network'
  /** Nuria answered, with a server error (5xx, 429): not the person's connection. */
  | 'server'
  | 'denied'
  | 'expiredCode'
  | 'clientRejected'
  | 'issMismatch'
  | 'badResponse'
  | 'cancelled'
  | 'unknown';

export type NuriaStoreWarning = 'noKeychain' | 'keychainUnreadable';

/** All the renderer is ever told. No token, no code, no URL with either. */
export interface NuriaPublicState {
  status: 'signedIn' | 'signedOut';
  /** The sign-in attempt, when one is running or just failed. */
  phase: NuriaPhase;
  /** signedOut because the server ended the session (not a first run). */
  reason?: 'expired';
  account?: NuriaAccount;
  scope?: string | null;
  /** Granted scope is unknown or broader than asked: the MCP stays off until confirmed. */
  scopeNeedsConfirm?: boolean;
  /** The person confirmed that grant anyway (Settings). */
  scopeAccepted?: boolean;
  mcpAllowed?: boolean;
  /** This account already answered the post-login MCP card on this install (D4): never offer it again. */
  mcpOffered?: boolean;
  offline?: boolean;
  error?: NuriaErrorCode;
  storeWarning?: NuriaStoreWarning;
  /** Epoch ms when the current wait began (for the 25 s hint and the countdown). */
  waitingSince?: number;
  waitEndsAt?: number;
  /** A floor window: it never signs in itself; it waits for the main window (§3.5). */
  floorWaitMain?: boolean;
  /** Epoch ms of this session's sign-in ("Conectado desde"). */
  since?: number;
  /** A re-sign-in brought a different (or unknown) account than the one this
   *  app was using (§3.4). Nothing was saved yet: the person chooses. */
  mismatch?: { from: NuriaAccount; to: NuriaAccount };
  /** main's gate opened on a session earlier in this run (its per-run latch).
   *  The renderer stays past the door even when it reloaded after the session
   *  ended (§3.4: the hard door comes back only at the next start). */
  gateOpen?: boolean;
  /** signedOut, reason 'expired': who that session belonged to (display
   *  claims only, as `account` carries them), so Settings can say whose
   *  session ended. */
  previousAccount?: NuriaAccount;
}

/** Whether the renderer is past the door (design §3.2, §3.4): signed in; main's
 *  gate already opened this run; the shell was on screen in this renderer; or,
 *  only when the gate is not mandatory (§3.6), the person chose to go on. */
export function pastNuriaDoor(o: { state: Pick<NuriaPublicState, 'status' | 'gateOpen'> | null; shellShown: boolean; required: boolean; skipped: boolean }): boolean {
  if (o.state?.status === 'signedIn' || o.state?.gateOpen === true || o.shellShown) return true;
  return !o.required && o.skipped;
}

/** Who the catalog grant gives the Nuria MCP to now (Settings → Conta Nuria):
 *  every agent (the default), only the orchestrator, some agents, or nobody. */
export type NuriaMcpGrant = 'all' | 'god' | 'some' | 'none';
type McpConsents = Record<string, { enabled: boolean } | undefined>;
export function nuriaMcpGrant(
  cfg: { mcpDefaults?: McpConsents; agentMcp?: Record<string, McpConsents | undefined> } | null | undefined,
  godId: string | undefined
): { grant: NuriaMcpGrant; count: number } {
  if (cfg?.mcpDefaults?.[NURIA_MCP_CATALOG_ID]?.enabled === true) return { grant: 'all', count: 0 };
  const ids = Object.entries(cfg?.agentMcp ?? {}).filter(([, m]) => m?.[NURIA_MCP_CATALOG_ID]?.enabled === true).map(([id]) => id);
  if (ids.length === 0) return { grant: 'none', count: 0 };
  if (ids.length === 1 && godId && ids[0] === godId) return { grant: 'god', count: 1 };
  return { grant: 'some', count: ids.length };
}

/** What the person picked on the post-login Nuria MCP card (D4). */
export const NURIA_MCP_CONSENTS = ['none', 'god', 'all'] as const;
export type NuriaMcpConsent = (typeof NURIA_MCP_CONSENTS)[number];
export function nuriaMcpConsent(v: unknown): NuriaMcpConsent | null {
  return (NURIA_MCP_CONSENTS as readonly unknown[]).includes(v) ? (v as NuriaMcpConsent) : null;
}

/** Whether a session lets agents use the Nuria MCP at all (the catalog grant is per agent, on top). */
export function sessionAllowsMcp(s: Pick<NuriaPublicState, 'status' | 'mcpAllowed' | 'scope' | 'scopeAccepted'> | null | undefined, requested: readonly string[] = NURIA_SCOPES_READ): boolean {
  if (!s || s.status !== 'signedIn' || s.mcpAllowed !== true) return false;
  return !scopeNeedsConfirm(s.scope ?? null, requested) || s.scopeAccepted === true;
}

/**
 * The broker route's gate for one agent (§4). The catalog grant is per agent
 * and always required. Without a live session the agent is let through to the
 * token step, which answers what is true and what to do: 403
 * `nuria_signed_out` or `nuria_reauth_required` (never a 401), instead of a
 * "turn it on in Settings" the person cannot act on. With a session, the
 * person's opt-in and the granted scope decide (sessionAllowsMcp).
 */
export function mcpRouteAllows(s: Pick<NuriaPublicState, 'status' | 'mcpAllowed' | 'scope' | 'scopeAccepted'> | null | undefined, catalogGranted: boolean, requested: readonly string[] = NURIA_SCOPES_READ): boolean {
  if (!catalogGranted) return false;
  if (!s || s.status !== 'signedIn') return true;
  return sessionAllowsMcp(s, requested);
}

/** The catalog id of the Nuria MCP (shared/mcpCatalog.ts), also its consent key. */
export const NURIA_MCP_CATALOG_ID = 'nuria';

/** The words to show for an account: name, else email, else null (the UI says "Conta Nuria"). */
export function accountLabel(a: NuriaAccount | undefined): string | null {
  return a?.name || a?.email || null;
}

// ─── Dev-only overrides ─────────────────────────────────────────────────────

type Env = Readonly<Record<string, string | undefined>>;

export interface NuriaRuntimeConfig {
  issuer: string;
  /** Print the authorize address to the console instead of opening the browser. */
  printAuthorizeUrl: boolean;
}

const LOOPBACK_NAMES = new Set(['127.0.0.1', 'localhost', '[::1]']);

/** An issuer a development run may be pointed at: https anywhere, or http on
 *  this computer only. Bare origin, nothing else. */
function devIssuer(raw: string | undefined): string | null {
  if (!raw) return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.username || u.password || u.search || u.hash) return null;
  if (u.pathname !== '/' && u.pathname !== '') return null;
  if (u.protocol === 'https:' || (u.protocol === 'http:' && LOOPBACK_NAMES.has(u.hostname))) return u.origin;
  return null;
}

/**
 * NURIA_AUTH_ISSUER and NURIA_AUTH_OPEN=print, honoured ONLY by a build that is
 * not packaged. A packaged app always uses the real issuer and the real browser,
 * whatever its environment says.
 */
export function nuriaRuntimeConfig(packaged: boolean, env: Env): NuriaRuntimeConfig {
  if (packaged) return { issuer: NURIA_ISSUER, printAuthorizeUrl: false };
  return {
    issuer: devIssuer(env.NURIA_AUTH_ISSUER) ?? NURIA_ISSUER,
    printAuthorizeUrl: env.NURIA_AUTH_OPEN === 'print'
  };
}

/** The MCP resource for an issuer (the real one, or a dev override). */
export function resourceFor(issuer: string): string {
  return `${issuer}${NURIA_MCP_PATH}`;
}

/** Endpoints when discovery cannot be reached. */
export function defaultMetadata(issuer: string): NuriaServerMetadata {
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`
  };
}

/**
 * Discovery result, checked: the issuer must equal the pinned one exactly and
 * every endpoint must be on the issuer's own origin. Anything else is refused
 * (null), never merged.
 */
export function checkMetadata(raw: unknown, issuer: string): NuriaServerMetadata | null {
  if (!raw || typeof raw !== 'object') return null;
  const m = raw as Record<string, unknown>;
  if (m.issuer !== issuer) return null;
  const origin = new URL(issuer).origin;
  const sameOrigin = (v: unknown): string | undefined | null => {
    if (v === undefined) return undefined;
    if (typeof v !== 'string') return null;
    try { return new URL(v).origin === origin ? v : null; } catch { return null; }
  };
  const authorization = sameOrigin(m.authorization_endpoint);
  const token = sameOrigin(m.token_endpoint);
  const registration = sameOrigin(m.registration_endpoint);
  const revocation = sameOrigin(m.revocation_endpoint);
  if (!authorization || !token || registration === null || revocation === null) return null;
  return {
    issuer,
    authorization_endpoint: authorization,
    token_endpoint: token,
    ...(registration ? { registration_endpoint: registration } : {}),
    ...(revocation ? { revocation_endpoint: revocation } : {})
  };
}

// ─── Authorize and callback ─────────────────────────────────────────────────

export function redirectUriFor(port: number): string {
  return `http://${NURIA_LOOPBACK_HOST}:${port}${NURIA_CALLBACK_PATH}`;
}

export function buildAuthorizeUrl(meta: NuriaServerMetadata, p: { clientId: string; redirectUri: string; challenge: string; state: string; scope: string; resource: string }): string {
  const u = new URL(meta.authorization_endpoint);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('client_id', p.clientId);
  u.searchParams.set('redirect_uri', p.redirectUri);
  u.searchParams.set('code_challenge', p.challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  u.searchParams.set('state', p.state);
  u.searchParams.set('scope', p.scope);
  u.searchParams.set('resource', p.resource);
  return u.toString();
}

export type CallbackVerdict =
  /** Not our route: 404, keep waiting. */
  | { kind: 'notFound' }
  /** Not from our request: 400, keep waiting. */
  | { kind: 'badState' }
  /** From our request but the wrong (or no) issuer: end the attempt. */
  | { kind: 'badIss' }
  | { kind: 'error'; error: string }
  | { kind: 'code'; code: string };

/**
 * One loopback request, judged in the order the design gives: route (method,
 * exact path, exact Host), then state, then iss, then error, then code.
 */
export function checkCallback(req: { method?: string; url?: string; host?: string }, expect: { port: number; state: string; issuer: string }): CallbackVerdict {
  if (req.method !== 'GET') return { kind: 'notFound' };
  if (req.host !== `${NURIA_LOOPBACK_HOST}:${expect.port}`) return { kind: 'notFound' };
  const raw = req.url ?? '';
  if (!raw.startsWith('/')) return { kind: 'notFound' };
  let u: URL;
  try { u = new URL(raw, `http://${NURIA_LOOPBACK_HOST}:${expect.port}`); } catch { return { kind: 'notFound' }; }
  if (u.pathname !== NURIA_CALLBACK_PATH) return { kind: 'notFound' };
  const q = u.searchParams;
  // Every parameter must appear at most once: a repeated one is not ours.
  for (const k of ['state', 'iss', 'code', 'error']) if (q.getAll(k).length > 1) return { kind: 'badState' };
  if (!timingSafeEqualStr(q.get('state') ?? '', expect.state)) return { kind: 'badState' };
  if (q.get('iss') !== expect.issuer) return { kind: 'badIss' };
  const error = q.get('error');
  if (error) return { kind: 'error', error: /^[\x20-\x7e]{1,64}$/.test(error) ? error : 'invalid' };
  const code = q.get('code');
  if (!code) return { kind: 'error', error: 'missing_code' };
  return { kind: 'code', code };
}

function timingSafeEqualStr(a: string, b: string): boolean {
  if (!a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ─── Token responses ────────────────────────────────────────────────────────

/** Display claims from a JWT payload. NOT verified: shown, never trusted. */
export function decodeClaims(token: string): NuriaAccount & { exp?: number } {
  const parts = token.split('.');
  if (parts.length !== 3) return {};
  let p: Record<string, unknown>;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    const json = new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
    const v = JSON.parse(json);
    if (!v || typeof v !== 'object') return {};
    p = v as Record<string, unknown>;
  } catch { return {}; }
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v.length > 0 && v.length <= 256 ? v : undefined);
  const out: NuriaAccount & { exp?: number } = {};
  const sub = str(p.sub); if (sub) out.sub = sub;
  const email = str(p.email); if (email) out.email = email;
  const name = str(p.name); if (name) out.name = name;
  const ws = str(p.workspace_id) ?? str(p.tenant_id) ?? str(p.tenant) ?? str(p.org_id);
  if (ws) out.workspaceId = ws;
  const wsName = str(p.workspace_name) ?? str(p.tenant_name) ?? str(p.org_name);
  if (wsName) out.workspaceName = wsName;
  if (typeof p.exp === 'number' && Number.isFinite(p.exp)) out.exp = p.exp;
  return out;
}

export interface TokenSet {
  accessToken: string;
  accessExpiresAt: number;
  refreshToken?: string;
  scope: string | null;
  account: NuriaAccount;
}

/** A successful token response, checked. Null when it is not one. */
export function parseTokenResponse(body: unknown, now: number): TokenSet | null {
  if (!body || typeof body !== 'object') return null;
  const b = body as Record<string, unknown>;
  if (typeof b.access_token !== 'string' || !b.access_token) return null;
  if (typeof b.token_type !== 'string' || b.token_type.toLowerCase() !== 'bearer') return null;
  const claims = decodeClaims(b.access_token);
  let expiresAt: number;
  if (typeof b.expires_in === 'number' && Number.isFinite(b.expires_in) && b.expires_in > 0) expiresAt = now + b.expires_in * 1000;
  else if (claims.exp && claims.exp * 1000 > now) expiresAt = claims.exp * 1000;
  else expiresAt = now + NURIA_DEFAULT_LIFETIME_MS;
  const { exp: _exp, ...account } = claims;
  return {
    accessToken: b.access_token,
    accessExpiresAt: expiresAt,
    ...(typeof b.refresh_token === 'string' && b.refresh_token ? { refreshToken: b.refresh_token } : {}),
    scope: typeof b.scope === 'string' ? b.scope.trim().split(/\s+/).filter(Boolean).join(' ') : null,
    account
  };
}

/** True when the granted scope is unknown or has anything that was not asked for. */
export function scopeNeedsConfirm(granted: string | null, requested: readonly string[]): boolean {
  if (granted === null) return true;
  const asked = new Set(requested);
  return granted.split(/\s+/).filter(Boolean).some((s) => !asked.has(s));
}

/**
 * When the proactive refresh fires: expiry minus max(60 s, 10% of lifetime),
 * but never before half the lifetime nor sooner than NURIA_MIN_REFRESH_GAP_MS
 * after the token was issued. Without that floor a token that lives 60 s or
 * less would be due the moment it arrives, and every refresh would re-arm at
 * 0: a back-to-back loop rotating the refresh token at the server.
 */
export function refreshDueAt(rec: Pick<NuriaSessionRecord, 'accessExpiresAt' | 'obtainedAt' | 'lastRefreshAt'>): number {
  const issued = rec.lastRefreshAt ?? rec.obtainedAt;
  const lifetime = Math.max(0, rec.accessExpiresAt - issued);
  const byExpiry = rec.accessExpiresAt - Math.max(NURIA_REFRESH_SKEW_MS, Math.floor(lifetime / 10));
  return Math.max(byExpiry, issued + Math.floor(lifetime / 2), issued + NURIA_MIN_REFRESH_GAP_MS);
}

export type TokenErrorClass =
  /** The session cannot be saved: sign out. */
  | { kind: 'dead'; code: 'invalid_grant' | 'client_rotated' }
  /** Keep the session, try again later. */
  | { kind: 'transient'; code: 'rate_limited' | 'server' | 'http' | 'not_json' | 'network'; retryAfterMs?: number };

function retryAfterMs(header: string | null | undefined, now: number): number | undefined {
  if (!header) return undefined;
  const secs = Number(header);
  let ms: number;
  if (Number.isFinite(secs) && /^\s*\d+\s*$/.test(header)) ms = secs * 1000;
  else {
    const at = Date.parse(header);
    if (!Number.isFinite(at)) return undefined;
    ms = at - now;
  }
  return Math.min(Math.max(0, ms), NURIA_RETRY_AFTER_CAP_MS);
}

/**
 * A failed token call. Only an RFC 6749 JSON error body saying invalid_grant
 * (or invalid_client) on 400/401 ends the session; everything else (429, any
 * 5xx, other 4xx, a proxy's HTML, no answer) keeps it.
 */
export function classifyTokenError(r: { status?: number; contentType?: string | null; body?: string; retryAfter?: string | null; network?: boolean }, now = Date.now()): TokenErrorClass {
  if (r.network || r.status === undefined) return { kind: 'transient', code: 'network' };
  if (r.status === 429) {
    const ms = retryAfterMs(r.retryAfter, now);
    return { kind: 'transient', code: 'rate_limited', ...(ms !== undefined ? { retryAfterMs: ms } : {}) };
  }
  if (r.status >= 500) return { kind: 'transient', code: 'server' };
  if (r.status === 400 || r.status === 401) {
    if (!/^application\/(?:[\w.+-]+\+)?json\b/i.test(r.contentType ?? '')) return { kind: 'transient', code: 'not_json' };
    let err: unknown;
    try { err = (JSON.parse(r.body ?? '') as { error?: unknown }).error; } catch { return { kind: 'transient', code: 'not_json' }; }
    if (err === 'invalid_grant') return { kind: 'dead', code: 'invalid_grant' };
    if (err === 'invalid_client') return { kind: 'dead', code: 'client_rotated' };
  }
  return { kind: 'transient', code: 'http' };
}

export function backoffMs(attempt: number): number {
  return NURIA_BACKOFF_MS[Math.min(Math.max(0, attempt), NURIA_BACKOFF_MS.length - 1)];
}

/** Same account? Unknown identity on either side counts as a different one. */
export function sameAccount(a: NuriaAccount | undefined, b: NuriaAccount | undefined): boolean {
  if (!a?.sub || !b?.sub) return false;
  if (a.sub !== b.sub) return false;
  if ((a.workspaceId || b.workspaceId) && a.workspaceId !== b.workspaceId) return false;
  return true;
}

/** Whether a client record may be used now, or must be registered again. */
export function clientUsable(rec: NuriaClientRecord | null, issuer: string, now: number): rec is NuriaClientRecord {
  return !!rec && rec.issuer === issuer && !rec.stale && now - rec.registeredAt < NURIA_DCR_MAX_AGE_MS && now >= rec.registeredAt;
}

/** Read a stored JSON record of the expected shape, or null. */
export function parseSessionRecord(text: string | undefined, issuer: string): NuriaSessionRecord | null {
  if (!text) return null;
  let r: unknown;
  try { r = JSON.parse(text); } catch { return null; }
  if (!r || typeof r !== 'object') return null;
  const s = r as Partial<NuriaSessionRecord>;
  if (s.v !== 1 || s.issuer !== issuer || typeof s.clientId !== 'string' || typeof s.accessToken !== 'string' || typeof s.accessExpiresAt !== 'number' || typeof s.obtainedAt !== 'number') return null;
  return {
    v: 1,
    issuer,
    clientId: s.clientId,
    accessToken: s.accessToken,
    accessExpiresAt: s.accessExpiresAt,
    ...(typeof s.refreshToken === 'string' && s.refreshToken ? { refreshToken: s.refreshToken } : {}),
    scope: typeof s.scope === 'string' ? s.scope : null,
    mcpAllowed: s.mcpAllowed === true,
    ...(s.scopeAccepted === true ? { scopeAccepted: true } : {}),
    account: s.account && typeof s.account === 'object' ? s.account : {},
    obtainedAt: s.obtainedAt,
    ...(typeof s.lastRefreshAt === 'number' ? { lastRefreshAt: s.lastRefreshAt } : {})
  };
}

export function parseClientRecord(text: string | undefined): NuriaClientRecord | null {
  if (!text) return null;
  let r: unknown;
  try { r = JSON.parse(text); } catch { return null; }
  if (!r || typeof r !== 'object') return null;
  const c = r as Partial<NuriaClientRecord>;
  if (c.v !== 1 || typeof c.issuer !== 'string' || typeof c.clientId !== 'string' || !c.clientId || typeof c.registeredPort !== 'number' || typeof c.registeredAt !== 'number') return null;
  return { v: 1, issuer: c.issuer, clientId: c.clientId, registeredPort: c.registeredPort, registeredAt: c.registeredAt, ...(c.stale ? { stale: true } : {}) };
}

// ─── Secret store health ────────────────────────────────────────────────────

/**
 * Whether the session may be written to disk. Linux's `basic_text` backend
 * (a hardcoded key) and `unknown` still say "encryption available", so they
 * are refused here; an unreadable store file is refused too. Either way the
 * session lives in memory for this run and the reason is shown.
 */
export function storeHealth(f: { platform: string; backend?: string | null; encryptionAvailable: boolean; fileState: 'ok' | 'none' | 'unreadable' }): { persist: boolean; warning?: NuriaStoreWarning } {
  if (f.fileState === 'unreadable') return { persist: false, warning: 'keychainUnreadable' };
  if (!f.encryptionAvailable) return { persist: false, warning: 'noKeychain' };
  if (f.platform === 'linux' && (!f.backend || f.backend === 'basic_text' || f.backend === 'unknown')) return { persist: false, warning: 'noKeychain' };
  return { persist: true };
}

// ─── IPC sender ─────────────────────────────────────────────────────────────

/** Whether an IPC call comes from the app's own page: the dev server's origin
 *  in a dev run, the bundled index.html otherwise. */
export function isAppPageUrl(url: string | undefined, devUrl: string | null): boolean {
  if (!url) return false;
  let u: URL;
  try { u = new URL(url); } catch { return false; }
  if (devUrl) {
    try { return u.origin === new URL(devUrl).origin; } catch { return false; }
  }
  return u.protocol === 'file:' && /\/renderer\/index\.html$/.test(u.pathname);
}
