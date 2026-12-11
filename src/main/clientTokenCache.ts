/**
 * Client-credential token exchange for 'client-token' integrations (main only).
 *
 * A 'client-token' record keeps a NON-secret client id (authUser) and a client
 * secret in the encrypted secret store. Before a call upstream, the main process
 * exchanges the pair at the record's token endpoint (shared clientTokenUrl: the
 * ORIGIN of baseUrl + tokenPath, never another host) for an access token, and
 * the caller sends `Authorization: Bearer <access token>`.
 *
 * Built for CXM PipeRun (a Laravel Passport server) but generic OAuth 2:
 *   - grant order: client_credentials first; when the server names that grant
 *     as unsupported, grant_type=password with only client_id + client_secret
 *     (the account owner confirmed this works there). The grant that worked is
 *     remembered per record. A grant whose fresh token the UPSTREAM refuses
 *     (401) is set aside, so the one retry tries the next grant: on Passport,
 *     client_credentials can succeed at the token endpoint while user-guarded
 *     API routes refuse its tokens.
 *   - tokens live ONLY in memory, keyed by record id + a hash of (baseUrl,
 *     tokenPath, clientId, secret), so a changed secret or address never reuses
 *     an old token.
 *   - renewal 60 s (at most half the lifetime) before expires_in runs out:
 *     refresh_token first when one was given, else (or on failure) a fresh
 *     exchange. A refresh token is dropped only when the server refuses it
 *     (4xx), never on a network error or timeout.
 *   - one overall deadline per exchange (refresh + every grant tried).
 *   - single flight: concurrent callers for one record share one exchange.
 *   - errors carry only the server's `error` / `message` fields, truncated to
 *     200 chars, with the secret scrubbed: never a token, secret or raw body.
 *
 * Dependency-free of electron: fetch and the clock are injected, so this module
 * is unit-testable under plain node (test/integration-client-token.test.cjs).
 */
import { createHash } from 'node:crypto';
import { clientTokenUrl, type IntegrationRecord } from '../shared/integrations';

/** Same budget as the broker's other upstream calls: the WHOLE of one exchange
 *  (refresh and every grant tried) shares it. */
const TOKEN_TIMEOUT_MS = 30_000;
/** Renew this long before the server's expiry, at most half the token's lifetime. */
const RENEW_EARLY_MS = 60_000;
/** When a token answer names no expires_in. */
const DEFAULT_EXPIRES_S = 3600;
/** The longest piece of a server message an error carries. */
const MAX_ERROR_CHARS = 200;

export type ClientGrant = 'client_credentials' | 'password';

/** The subset of fetch this module uses. */
export type TokenFetch = (url: string, init: {
  method: string;
  headers: Record<string, string>;
  body: string;
  redirect: 'manual';
  signal: AbortSignal;
}) => Promise<{ status: number; text(): Promise<string> }>;

export type ClientTokenRecord = Pick<IntegrationRecord, 'id' | 'baseUrl' | 'authUser' | 'tokenPath'>;

/** A failed exchange. `status` is the token endpoint's HTTP status (0 when it
 *  could not be reached); `code` the server's `error` field when it sent one.
 *  The message never holds a secret, a token or a raw response body. */
export class ClientTokenError extends Error {
  readonly status: number;
  readonly code: string | undefined;
  constructor(message: string, status: number, code?: string) {
    super(message);
    this.name = 'ClientTokenError';
    this.status = status;
    this.code = code;
  }
}

interface Entry {
  /** Hash of (baseUrl, tokenPath, clientId, secret). */
  hash: string;
  accessToken?: string;
  refreshToken?: string;
  /** epoch ms when the server said the access token expires. */
  expiresAt: number;
  /** epoch ms from which the access token is renewed (before expiresAt). */
  renewAt: number;
  /** The grant that worked last time. */
  grant?: ClientGrant;
  /** The grant that minted the cached access token (a refresh keeps it). */
  tokenGrant?: ClientGrant;
  /** Grants whose freshly minted token the upstream refused (401). */
  upstreamRefused: Set<ClientGrant>;
  /** The exchange in flight, shared by every concurrent caller. */
  pending?: Promise<string>;
}

export interface ClientTokenCacheDeps {
  fetchImpl?: TokenFetch;
  now?: () => number;
  timeoutMs?: number;
}

export interface ClientTokenCache {
  /** An access token for the record, from memory when still fresh, else from
   *  one (shared) exchange. Throws ClientTokenError. */
  getToken(rec: ClientTokenRecord, secret: string): Promise<string>;
  /** Drop the cached token after the upstream refused it (401). Only when it is
   *  still the one cached, so a token another caller just renewed survives. The
   *  grant that minted it is tried last on the next exchange. */
  invalidate(rec: ClientTokenRecord, secret: string, staleToken: string): void;
  /** Forget a record entirely (removed, or its secret changed). */
  forget(id: string): void;
}

function credentialHash(rec: ClientTokenRecord, secret: string): string {
  const h = createHash('sha256');
  for (const part of [rec.baseUrl.trim(), (rec.tokenPath ?? '').trim(), (rec.authUser ?? '').trim(), secret]) {
    h.update(String(part.length));
    h.update(':');
    h.update(part);
    h.update('\u0000');
  }
  return h.digest('hex');
}

/** A server-supplied string, made safe to show: the secret scrubbed (raw,
 *  URL-encoded, form-encoded and JSON-escaped, in case a server echoes it),
 *  then truncated. The client id is not a secret and is left as is. */
function safeText(value: unknown, secret: string): string {
  if (typeof value !== 'string') return '';
  let s = value;
  if (secret) {
    const forms = new Set([
      secret,
      encodeURIComponent(secret),
      new URLSearchParams({ s: secret }).toString().slice(2),
      JSON.stringify(secret).slice(1, -1)
    ]);
    // Longest first, so a form that contains another is scrubbed whole.
    for (const f of [...forms].sort((a, b) => b.length - a.length)) if (f) s = s.split(f).join('[redacted]');
  }
  s = s.replace(/[\r\n\t]+/g, ' ').trim();
  return s.length > MAX_ERROR_CHARS ? s.slice(0, MAX_ERROR_CHARS) + '…' : s;
}

interface TokenAnswer {
  status: number;
  json: Record<string, unknown> | null;
}

/** True when an error answer says the grant type itself is not accepted, so
 *  the next grant in the order is worth trying. */
function namesTheGrant(a: TokenAnswer): boolean {
  if (a.status !== 400 && a.status !== 401) return false;
  const err = typeof a.json?.error === 'string' ? a.json.error : '';
  if (err === 'unsupported_grant_type') return true;
  if (err !== 'invalid_grant' && err !== 'invalid_request') return false;
  const words = [a.json?.message, a.json?.error_description, a.json?.hint]
    .filter((x): x is string => typeof x === 'string')
    .join(' ');
  return /grant/i.test(words);
}

export function createClientTokenCache(deps: ClientTokenCacheDeps = {}): ClientTokenCache {
  const fetchImpl: TokenFetch = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const now = deps.now ?? (() => Date.now());
  const timeoutMs = deps.timeoutMs ?? TOKEN_TIMEOUT_MS;
  const entries = new Map<string, Entry>();

  /** One POST to the token endpoint, form-encoded. Never follows a redirect:
   *  a 307/308 would resend the client secret wherever it points. */
  async function post(url: URL, form: Record<string, string>, secret: string, deadline: number): Promise<TokenAnswer> {
    // Real time, like the timer: the injected clock is only for token expiry.
    const left = deadline - Date.now();
    if (left <= 0) throw new ClientTokenError('token endpoint timed out', 0);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), left);
    try {
      const res = await fetchImpl(url.toString(), {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
          'user-agent': 'munder-difflin-broker/1'
        },
        body: new URLSearchParams(form).toString(),
        redirect: 'manual',
        signal: ac.signal
      });
      let json: Record<string, unknown> | null = null;
      try {
        const parsed: unknown = JSON.parse(await res.text());
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) json = parsed as Record<string, unknown>;
      } catch { json = null; }
      return { status: res.status, json };
    } catch (e) {
      const aborted = (e as Error)?.name === 'AbortError';
      throw new ClientTokenError(aborted ? 'token endpoint timed out' : `token endpoint unreachable: ${safeText((e as Error)?.message, secret) || 'network error'}`, 0);
    } finally {
      clearTimeout(timer);
    }
  }

  function failure(a: TokenAnswer, secret: string): ClientTokenError {
    const code = safeText(a.json?.error, secret) || undefined;
    const msg = safeText(a.json?.message, secret) || safeText(a.json?.error_description, secret);
    if (a.status >= 300 && a.status < 400) {
      return new ClientTokenError(`token endpoint redirected (${a.status}); check the address`, a.status, code);
    }
    const detail = [code, msg].filter(Boolean).join(': ');
    return new ClientTokenError(`token request refused (${a.status})${detail ? `: ${detail}` : ''}`, a.status, code);
  }

  /** Store a good answer in the entry and return the access token. */
  function accept(entry: Entry, a: TokenAnswer, grant: ClientGrant | undefined): string {
    const j = a.json;
    const token = typeof j?.access_token === 'string' ? j.access_token : '';
    const type = typeof j?.token_type === 'string' ? j.token_type : 'Bearer';
    if (!token || !/^bearer$/i.test(type)) {
      throw new ClientTokenError('token endpoint answered without a bearer access token', a.status);
    }
    const raw = Number(j?.expires_in);
    const expiresS = Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_EXPIRES_S;
    const lifeMs = expiresS * 1000;
    entry.accessToken = token;
    entry.expiresAt = now() + lifeMs;
    // A short-lived token is renewed halfway, not on every request.
    entry.renewAt = entry.expiresAt - Math.min(RENEW_EARLY_MS, lifeMs / 2);
    entry.tokenGrant = grant;
    // A server that issues no new refresh token keeps the old one valid (RFC 6749 §6).
    if (typeof j?.refresh_token === 'string' && j.refresh_token) entry.refreshToken = j.refresh_token;
    return token;
  }

  async function freshExchange(entry: Entry, url: URL, clientId: string, secret: string, deadline: number): Promise<string> {
    let order: ClientGrant[] = entry.grant === 'password' ? ['password', 'client_credentials'] : ['client_credentials', 'password'];
    // A grant whose token the upstream refused goes last; once every grant has
    // been refused, start over in the usual order (the 401 may have been a revocation).
    if (order.every((g) => entry.upstreamRefused.has(g))) entry.upstreamRefused.clear();
    order = [...order.filter((g) => !entry.upstreamRefused.has(g)), ...order.filter((g) => entry.upstreamRefused.has(g))];
    let last: TokenAnswer | null = null;
    for (const [i, grant] of order.entries()) {
      const a = await post(url, { grant_type: grant, client_id: clientId, client_secret: secret }, secret, deadline);
      if (a.status >= 200 && a.status < 300) {
        const token = accept(entry, a, grant);
        entry.grant = grant;
        return token;
      }
      last = a;
      // Go on when the server named the grant as not accepted, or when the next
      // grant is one set aside above: it is known to work at the token endpoint.
      const next = order[i + 1];
      if (!namesTheGrant(a) && !(next && entry.upstreamRefused.has(next))) break;
    }
    throw failure(last as TokenAnswer, secret);
  }

  async function obtain(entry: Entry, rec: ClientTokenRecord, secret: string): Promise<string> {
    const url = clientTokenUrl(rec.baseUrl, rec.tokenPath);
    if (!url) throw new ClientTokenError('the token endpoint is not on the connection address', 0, 'bad_token_path');
    const clientId = (rec.authUser ?? '').trim();
    if (!clientId) throw new ClientTokenError('no client id is set for this connection', 0, 'no_client_id');
    // One budget for the whole exchange: refresh plus every grant tried.
    const deadline = Date.now() + timeoutMs;
    if (entry.refreshToken) {
      const refreshToken = entry.refreshToken;
      let refused = false;
      try {
        const a = await post(url, { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: clientId, client_secret: secret }, secret, deadline);
        if (a.status >= 200 && a.status < 300) return accept(entry, a, entry.tokenGrant);
        refused = a.status >= 400 && a.status < 500;
      } catch { /* unreachable or timed out: the server never refused it */ }
      // A refresh token the server refused is spent: never try it again. One
      // that could not be sent (network error, timeout) stays for next time.
      if (refused && entry.refreshToken === refreshToken) entry.refreshToken = undefined;
    }
    return freshExchange(entry, url, clientId, secret, deadline);
  }

  function entryFor(rec: ClientTokenRecord, secret: string): Entry {
    const hash = credentialHash(rec, secret);
    let entry = entries.get(rec.id);
    if (!entry || entry.hash !== hash) {
      // Another secret or address: nothing from before carries over.
      entry = { hash, expiresAt: 0, renewAt: 0, upstreamRefused: new Set() };
      entries.set(rec.id, entry);
    }
    return entry;
  }

  return {
    getToken(rec, secret) {
      const entry = entryFor(rec, secret);
      if (entry.accessToken && now() < entry.renewAt) return Promise.resolve(entry.accessToken);
      if (entry.pending) return entry.pending;
      entry.accessToken = undefined;
      const p = obtain(entry, rec, secret).finally(() => {
        if (entry.pending === p) entry.pending = undefined;
      });
      entry.pending = p;
      return p;
    },
    invalidate(rec, secret, staleToken) {
      const entry = entries.get(rec.id);
      if (!entry || entry.hash !== credentialHash(rec, secret)) return;
      if (entry.accessToken === staleToken) {
        // The upstream refused a token this grant minted: the retry tries the
        // next grant, and the refresh token (which would mint the same kind) goes.
        if (entry.tokenGrant) {
          entry.upstreamRefused.add(entry.tokenGrant);
          entry.refreshToken = undefined;
        }
        entry.accessToken = undefined;
        entry.expiresAt = 0;
        entry.renewAt = 0;
      }
    },
    forget(id) {
      entries.delete(id);
    }
  };
}

/** The headers a 'client-token' call carries. Accept is required by CXM
 *  PipeRun: without it the server answers 302 to /login instead of 401. */
export function clientTokenHeaders(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}`, accept: 'application/json' };
}

/**
 * One upstream call with a client token, retried ONCE with a fresh token when
 * the upstream answers 401 (the cached token was revoked or expired early).
 * `call` gets the headers to inject; `discard` releases a response that will
 * not be used. Never more than two upstream calls.
 */
export async function withClientToken<R>(
  cache: ClientTokenCache,
  rec: ClientTokenRecord,
  secret: string,
  call: (headers: Record<string, string>) => Promise<R>,
  statusOf: (r: R) => number | undefined,
  discard?: (r: R) => void
): Promise<R> {
  const first = await cache.getToken(rec, secret);
  const r1 = await call(clientTokenHeaders(first));
  if (statusOf(r1) !== 401) return r1;
  cache.invalidate(rec, secret, first);
  let second: string;
  try {
    second = await cache.getToken(rec, secret);
  } catch {
    // The exchange itself now fails: the upstream's own 401 is the truer answer.
    return r1;
  }
  try { discard?.(r1); } catch { /* best effort */ }
  return call(clientTokenHeaders(second));
}
