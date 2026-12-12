/**
 * The broker's Nuria MCP route (design rev. 2, §4): `POST|GET|DELETE
 * /nuria/mcp` on the existing 127.0.0.1 integration broker, reached by the
 * bundled stdio bridge (resources/md-nuria-mcp.cjs).
 *
 * The agent authenticates with its own per-run broker token only. Main looks
 * up the Nuria access token per request and injects it upstream; the agent
 * never sees it, and nothing here logs it.
 *
 * NEVER A 401 TO AN AGENT. Under the MCP authorization spec an HTTP MCP client
 * reads a 401 (above all with `WWW-Authenticate: Bearer resource_metadata=…`)
 * as "go run OAuth yourself", which could leave a Nuria token in the agent
 * CLI's own credential store. So: signed out ⇒ 403 `nuria_signed_out`; the
 * session ended ⇒ 403 `nuria_reauth_required`; offline ⇒ 503 `nuria_offline`;
 * an upstream 401 is retried once (generation-tagged, so concurrent 401s cost
 * one refresh) and then mapped to 503 `nuria_upstream_auth`;
 * `WWW-Authenticate` is stripped from every upstream answer; and the broker
 * serves no `/.well-known/oauth-*` path.
 *
 * Streams `text/event-stream` unbuffered, with a 30 s connect/first-byte cap
 * and a 5 min idle cap instead of one cap on the whole body.
 *
 * Electron free; the broker passes the deps main gives it.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';

export type NuriaMcpToken =
  | { ok: true; token: string; gen: number }
  | { ok: false; error: 'signed_out' | 'reauth_required' | 'offline' };

export interface NuriaMcpRouteDeps {
  /** The upstream MCP endpoint (https://mcp.nuria.run/mcp, or a dev override). */
  upstream: string;
  /** May this worker use the Nuria MCP? (session opt-in + the catalog grant). */
  allowed: (workerId: string) => boolean;
  /** main/nuriaAuth.ts getAccessToken. */
  token: () => Promise<NuriaMcpToken>;
  /** main/nuriaAuth.ts handleUnauthorized: a 401 on generation `gen`. */
  unauthorized: (gen: number) => Promise<NuriaMcpToken>;
  fetchImpl?: typeof fetch;
  firstByteMs?: number;
  idleMs?: number;
}

export const NURIA_MCP_ROUTE = /^\/nuria\/mcp\/?(?:\?[^#]*)?$/;
/** Paths an HTTP MCP client probes to start its own OAuth. Always 404 here. */
export const OAUTH_DISCOVERY_PATH = /^\/\.well-known\/oauth-/;

const MAX_BODY_BYTES = 4 * 1024 * 1024;
const FIRST_BYTE_MS = 30_000;
const IDLE_MS = 5 * 60_000;

/** Request headers the bridge may pass upstream. Nothing else (no cookie, no auth). */
const PASS_REQUEST = ['accept', 'content-type', 'mcp-session-id', 'mcp-protocol-version', 'last-event-id'];
/** Response headers never passed back. `www-authenticate` above all (see top). */
const STRIP_RESPONSE = new Set([
  'www-authenticate', 'set-cookie', 'content-encoding', 'content-length',
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'
]);

export function sendNuriaError(res: ServerResponse, status: 403 | 404 | 405 | 413 | 503 | 400, code: string, message: string): void {
  if (res.headersSent) { try { res.end(); } catch { /* closed */ } return; }
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(JSON.stringify({ error: message, code }));
}

function tokenError(res: ServerResponse, error: 'signed_out' | 'reauth_required' | 'offline'): void {
  if (error === 'signed_out') return sendNuriaError(res, 403, 'nuria_signed_out', 'nobody is signed in to Nuria in this app; ask the person to sign in');
  if (error === 'reauth_required') return sendNuriaError(res, 403, 'nuria_reauth_required', 'the Nuria session ended; ask the person to sign in again in the app');
  return sendNuriaError(res, 503, 'nuria_offline', 'Nuria cannot be reached right now; try again later');
}

function readBody(req: IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) { reject(new Error('too_large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

/** One agent request to the Nuria MCP. `workerId` is the one its broker token resolved to. */
export async function handleNuriaMcp(req: IncomingMessage, res: ServerResponse, workerId: string, d: NuriaMcpRouteDeps): Promise<void> {
  const method = (req.method ?? 'GET').toUpperCase();
  if (method !== 'POST' && method !== 'GET' && method !== 'DELETE') return sendNuriaError(res, 405, 'method_not_allowed', 'POST, GET or DELETE /nuria/mcp');
  let allowed = false;
  try { allowed = d.allowed(workerId); } catch { allowed = false; }
  if (!allowed) return sendNuriaError(res, 403, 'nuria_mcp_not_granted', 'this agent may not use the Nuria MCP; the person turns it on in Settings, MCP Servers');

  let body: Buffer | undefined;
  if (method === 'POST') {
    try { body = await readBody(req); } catch (e) {
      if ((e as Error).message === 'too_large') return sendNuriaError(res, 413, 'payload_too_large', 'request body too large');
      return sendNuriaError(res, 400, 'bad_request', 'the request body could not be read');
    }
  }
  const headers: Record<string, string> = {};
  for (const h of PASS_REQUEST) {
    const v = req.headers[h];
    if (typeof v === 'string' && v.length <= 1024) headers[h] = v;
  }
  if (method === 'POST' && !headers['content-type']) headers['content-type'] = 'application/json';
  if (!headers.accept) headers.accept = 'application/json, text/event-stream';

  // The agent left: stop the upstream call too.
  const gone = new AbortController();
  res.once('close', () => { if (!res.writableFinished) gone.abort(); });

  const fetchImpl = d.fetchImpl ?? fetch;
  const call = async (token: string): Promise<Response | null> => {
    const ac = new AbortController();
    const onGone = () => ac.abort();
    gone.signal.addEventListener('abort', onGone, { once: true });
    const t = setTimeout(() => ac.abort(), d.firstByteMs ?? FIRST_BYTE_MS);
    try {
      const r = await fetchImpl(d.upstream, {
        method,
        headers: { ...headers, authorization: `Bearer ${token}` },
        ...(body && body.length ? { body: new Uint8Array(body) } : {}),
        redirect: 'error',
        signal: ac.signal
      });
      (r as Response & { _abort?: AbortController })._abort = ac;
      return r;
    } catch {
      return null;
    } finally {
      clearTimeout(t);
    }
  };

  let tok = await d.token().catch((): NuriaMcpToken => ({ ok: false, error: 'offline' }));
  if (!tok.ok) return tokenError(res, tok.error);
  let r = await call(tok.token);
  if (r && r.status === 401) {
    // One retry: refresh when this generation is still current, else just
    // use the newer token another request already got.
    try { await r.body?.cancel(); } catch { /* drained */ }
    tok = await d.unauthorized(tok.gen).catch((): NuriaMcpToken => ({ ok: false, error: 'offline' }));
    if (!tok.ok) return tokenError(res, tok.error);
    r = await call(tok.token);
    if (r && r.status === 401) {
      try { await r.body?.cancel(); } catch { /* drained */ }
      return sendNuriaError(res, 503, 'nuria_upstream_auth', 'Nuria did not accept the app session; ask the person to sign in again');
    }
  }
  if (!r) {
    if (gone.signal.aborted) return;
    return sendNuriaError(res, 503, 'nuria_offline', 'Nuria cannot be reached right now; try again later');
  }
  await pipeBack(r, res, d.idleMs ?? IDLE_MS);
}

async function pipeBack(r: Response, res: ServerResponse, idleMs: number): Promise<void> {
  const out: Record<string, string> = {};
  r.headers.forEach((v, k) => { if (!STRIP_RESPONSE.has(k.toLowerCase())) out[k] = v; });
  out['cache-control'] = 'no-store';
  // A 401 never reaches here; any other upstream status passes as is.
  res.writeHead(r.status, out);
  res.flushHeaders?.();
  if (!r.body) { res.end(); return; }
  const ac = (r as Response & { _abort?: AbortController })._abort;
  const reader = r.body.getReader();
  let idle: ReturnType<typeof setTimeout> | null = null;
  const arm = () => {
    if (idle) clearTimeout(idle);
    idle = setTimeout(() => { try { ac?.abort(); } catch { /* gone */ } void reader.cancel().catch(() => undefined); }, idleMs);
  };
  arm();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      arm();
      if (value && value.length) res.write(Buffer.from(value));
    }
  } catch {
    /* upstream cut or idle cap: end what was sent */
  } finally {
    if (idle) clearTimeout(idle);
    try { res.end(); } catch { /* closed */ }
  }
}
