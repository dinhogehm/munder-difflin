/**
 * Integrations registry — shared schema (Phase 2 foundation).
 *
 * A dependency-free, importable-by-both (main + renderer) module declaring the
 * integration record/template types, their validation, and the v1 reference
 * templates. Mirrors the posture of `src/shared/mcpCatalog.ts`: NO electron / node /
 * UI imports so it can be pulled into the main process, the preload bridge, and the
 * renderer alike.
 *
 * An *integration* is a labeled REST endpoint a user registers ("label it and it's
 * available"). The record carries METADATA ONLY — never the secret value, only a
 * `secretRef` handle into the encrypted secret store (see src/main/integrations.ts).
 * The loopback secret broker (src/main/integrationBroker.ts) is the ONLY place a real
 * secret is materialized, and only at forward-time inside the main process.
 *
 * Relationship to mcpCatalog.ts: that catalog declares STDIO MCP servers; this
 * registry declares HTTP REST endpoints reached through the loopback broker — a
 * complementary transport, not a competing catalog. Where a service overlaps
 * (github/db/email/search) the labels are kept aligned.
 *
 * Full contract: hive/docs/integrations-spec.md.
 */


export type IntegrationKind = 'github' | 'custom-rest';

/** How the broker injects credentials when forwarding to the integration's baseUrl.
 *  This is the ONLY auth-injection vocabulary; the secret is supplied by the broker
 *  at forward-time, never stored here. */
export type IntegrationAuthType =
  | 'none'    // public API — inject nothing
  | 'bearer'  // Authorization: Bearer <secret>
  | 'header'  // <authHeader>: <secret>   (authHeader required)
  | 'prefix'  // <authHeader>: <authPrefix> <secret>   (both required)
  | 'query'   // ?<authQuery>=<secret>   (authQuery required)
  | 'basic'   // Authorization: Basic base64(<authUser>:<secret>)   (authUser required)
  | 'github'  // Authorization: Bearer <secret> + GitHub API headers
  // Authorization: Bearer <access token>, the token obtained in the main process
  // by exchanging the client id (authUser, not a secret) and the client secret
  // (the stored secret) at <origin of baseUrl>/<tokenPath>. See
  // src/main/clientTokenCache.ts. The secret itself never goes upstream as a header.
  | 'client-token';

/** A header name: letters, digits and hyphens. */
export const HEADER_NAME_RE = /^[A-Za-z0-9-]{1,64}$/;
/** The word sent before the secret in a prefix header ("Token", "Key"). */
const AUTH_PREFIX_RE = /^[A-Za-z0-9-]{1,32}$/;
/** A query parameter name. */
const QUERY_PARAM_RE = /^[A-Za-z0-9_.-]{1,64}$/;
/** A Basic user: printable characters, no space and no colon. */
const BASIC_USER_RE = /^[\x21-\x39\x3b-\x7e]{1,128}$/;
/** An OAuth client id for 'client-token': not a secret, kept in authUser. */
export const CLIENT_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
/** The token endpoint path used when a 'client-token' record names none. */
export const DEFAULT_TOKEN_PATH = 'oauth/token';
/** A token endpoint path: plain path characters only, no query, no percent
 *  escapes (so nothing can be decoded into a traversal later). */
const TOKEN_PATH_RE = /^[A-Za-z0-9._~\/-]{1,200}$/;
/** The host label a preset puts where the person's own subdomain goes. */
export const PLACEHOLDER_HOST_LABEL = 'your-domain';

/** True when baseUrl's host still carries the preset placeholder label
 *  ("your-domain"). Such a host is someone else's possible tenant, so a
 *  'client-token' record never sends its client secret there. */
export function hasPlaceholderHost(baseUrl: string): boolean {
  let host: string;
  try { host = new URL(baseUrl.trim()).hostname.toLowerCase(); } catch { return baseUrl.toLowerCase().includes(PLACEHOLDER_HOST_LABEL); }
  return host.split('.').includes(PLACEHOLDER_HOST_LABEL);
}

/** One auth shape, put back together from a record's flattened columns. */
type ApiAuth =
  | { mode: 'none' }
  | { mode: 'bearer' }
  | { mode: 'github' }
  | { mode: 'header'; header: string }
  | { mode: 'prefix'; header: string; prefix: string }
  | { mode: 'query'; param: string }
  | { mode: 'basic'; user: string }
  | { mode: 'client-token'; clientId: string };

/** What the broker adds to an upstream request: headers (lowercased keys) and
 *  query parameters. */
export interface ApiAuthParts { headers: Record<string, string>; query: Record<string, string> }

/** Turn a shape plus a secret into request pieces. No secret, or a shape with a
 *  missing name, adds nothing but GitHub's own API headers. */
function apiAuthParts(auth: ApiAuth, secret: string | undefined): ApiAuthParts {
  const headers: Record<string, string> = {};
  const query: Record<string, string> = {};
  switch (auth.mode) {
    case 'bearer':
      if (secret) headers.authorization = `Bearer ${secret}`;
      break;
    case 'github':
      if (secret) headers.authorization = `Bearer ${secret}`;
      headers.accept = 'application/vnd.github+json';
      headers['x-github-api-version'] = '2022-11-28';
      break;
    case 'header':
      if (secret && auth.header) headers[auth.header.toLowerCase()] = secret;
      break;
    case 'prefix':
      if (secret && auth.header && auth.prefix) headers[auth.header.toLowerCase()] = `${auth.prefix} ${secret}`;
      break;
    case 'query':
      if (secret && auth.param) query[auth.param] = secret;
      break;
    case 'basic':
      if (secret && auth.user) headers.authorization = `Basic ${btoa(`${auth.user}:${secret}`)}`;
      break;
    case 'client-token':
      // Never put the client secret on the wire as a header: the caller in main
      // exchanges it for an access token first (src/main/clientTokenCache.ts).
      break;
    default:
      break;
  }
  return { headers, query };
}

/** A registered integration. METADATA ONLY — carries NO secret value, only a
 *  `secretRef` handle. Safe to persist in config.json and cross IPC to the renderer. */
export interface IntegrationRecord {
  /** Stable slug, unique. See SLUG_RE. Also seeds the secretRef (`int:<id>`). */
  id: string;
  /** Human label for the UI (<= 60 chars). */
  label: string;
  /** Preset family — drives default headers and UI affordances. */
  kind: IntegrationKind;
  /** https origin (+ optional base path). The broker forwards <baseUrl>/<path>. A
   *  loopback http origin is allowed only for explicit local custom-rest targets. */
  baseUrl: string;
  /** How the broker injects auth when forwarding upstream. */
  authType: IntegrationAuthType;
  /** REQUIRED iff authType is 'header' or 'prefix' — the header NAME to inject
   *  the secret under. */
  authHeader?: string;
  /** REQUIRED iff authType === 'prefix' — the word in front of the secret
   *  ('Token', 'ApiKey', 'SSWS'). The separating space is added at forward-time. */
  authPrefix?: string;
  /** REQUIRED iff authType === 'query' — the query parameter NAME. */
  authQuery?: string;
  /** REQUIRED iff authType === 'basic' — the user half of the pair. NOT a
   *  secret: the secret is the password half and lives in the secret store. */
  authUser?: string;
  /** 'client-token' only: the token endpoint path, resolved against the ORIGIN
   *  of baseUrl (never another host). Default DEFAULT_TOKEN_PATH. */
  tokenPath?: string;
  /** HANDLE into the encrypted secret store; NEVER the secret. Present iff
   *  the auth type stores one (not 'none'). Convention: `int:<id>`. */
  secretRef?: string;
  /** Which template seeded this record (`IntegrationTemplate.idSuggestion`).
   *  Seven shipped templates share the custom-rest KIND, so a record that
   *  remembers only its kind cannot be told from any other custom REST API,
   *  and the editor shows the wrong provider's help. Optional: records written
   *  before v0.4.9 phase 6b do not carry it (see resolveTemplate). */
  templateId?: string;
  /** 0.5.5: a read only path under baseUrl that Test connection GETs, e.g.
   *  `plans?count=1`. The bare baseUrl is often a 404 whatever the key (it is
   *  for Razorpay), so Test could never tell a good key from a bad one. */
  probePath?: string;
  /** Consent gate. A worker can reach an integration ONLY when enabled. */
  enabled: boolean;
  /** epoch ms. */
  createdAt: number;
  /** epoch ms. */
  updatedAt: number;
}

/** A preset that seeds an IntegrationRecord. Dwight extends the catalog by appending
 *  to INTEGRATION_TEMPLATES — no broker or registry changes needed. */
export interface IntegrationTemplate {
  kind: IntegrationKind;
  /** Default label (user-editable). */
  label: string;
  /** Default origin. Empty for custom-rest (the user supplies it). */
  baseUrl: string;
  authType: IntegrationAuthType;
  /** For authType 'header' and 'prefix'. */
  authHeader?: string;
  /** For authType 'prefix'. */
  authPrefix?: string;
  /** For authType 'query'. */
  authQuery?: string;
  /** For authType 'basic'. The user half, never the secret. */
  authUser?: string;
  /** For authType 'client-token': the token endpoint path (see IntegrationRecord.tokenPath). */
  tokenPath?: string;
  /** UI prompt for the secret field, e.g. "GitHub personal access token". */
  secretLabel?: string;
  /** One line: where to get the secret / what scopes it needs. */
  secretHelp?: string;
  /** https link for the UI. */
  docsUrl?: string;
  /** Default slug seed. */
  idSuggestion: string;
  /** Read only path Test connection GETs (see IntegrationRecord.probePath). */
  probePath?: string;
  /** 0.5.6: a read only GraphQL query Test connection POSTs to baseUrl
   *  instead of a GET. monday.com's docs send every query as a JSON POST and
   *  name 400 for a query sent any other way, so a GET could not confirm a
   *  good token. */
  probeQuery?: string;
}

/** Integration id: lowercase slug, 2–40 chars, no leading/trailing hyphen. */
export const INTEGRATION_SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
export const ALL_AUTH_TYPES: readonly IntegrationAuthType[] = ['none', 'bearer', 'header', 'prefix', 'query', 'basic', 'github', 'client-token'];
export const ALL_KINDS: readonly IntegrationKind[] = ['github', 'custom-rest'];

/** The secretRef handle for an integration id (1:1). */
export function secretRefFor(id: string): string {
  return `int:${id}`;
}

/** True iff this auth type needs a stored secret. */
export function authTypeNeedsSecret(t: IntegrationAuthType): boolean {
  return t !== 'none';
}

/**
 * Validate an integration record (the upsert gate). Mirrors validateHireManifest's
 * style: returns { ok:true } or { ok:false, error }. Fail closed — anything not
 * explicitly allowed is rejected. `createdAt`/`updatedAt` are stamped by the
 * registry, so they are not required on input.
 */
export function validateIntegrationRecord(
  rec: unknown
): { ok: true; value: Omit<IntegrationRecord, 'createdAt' | 'updatedAt'> } | { ok: false; error: string } {
  if (!rec || typeof rec !== 'object') return { ok: false, error: 'record must be an object' };
  const r = rec as Record<string, unknown>;

  const id = typeof r.id === 'string' ? r.id.trim() : '';
  if (!INTEGRATION_SLUG_RE.test(id)) {
    return { ok: false, error: 'id must be a lowercase slug (2–40 chars, a–z 0–9 -, no leading/trailing hyphen)' };
  }
  const label = typeof r.label === 'string' ? r.label.trim() : '';
  if (!label || label.length > 60) return { ok: false, error: 'label is required and must be <= 60 chars' };

  const kind = r.kind as IntegrationKind;
  if (!ALL_KINDS.includes(kind)) return { ok: false, error: `kind must be one of ${ALL_KINDS.join(', ')}` };

  const authType = r.authType as IntegrationAuthType;
  if (!ALL_AUTH_TYPES.includes(authType)) {
    return { ok: false, error: `authType must be one of ${ALL_AUTH_TYPES.join(', ')}` };
  }

  const baseUrl = typeof r.baseUrl === 'string' ? r.baseUrl.trim() : '';
  const urlCheck = validateBaseUrl(baseUrl);
  if (!urlCheck.ok) return { ok: false, error: urlCheck.error };

  // One rule per auth field: it is REQUIRED by the shapes that send it and
  // REFUSED by the ones that do not, so a record cannot carry a header name
  // left over from a shape the user moved away from.
  const field = (key: 'authHeader' | 'authPrefix' | 'authQuery' | 'authUser', wanted: boolean, re: RegExp, what: string):
    { ok: true; value: string | undefined } | { ok: false; error: string } => {
    const raw = typeof r[key] === 'string' ? (r[key] as string).trim() : '';
    if (!wanted) {
      return raw === ''
        ? { ok: true, value: undefined }
        : { ok: false, error: `${key} is not valid for authType '${authType}'` };
    }
    return re.test(raw) ? { ok: true, value: raw } : { ok: false, error: `authType '${authType}' requires ${key} matching ${what}` };
  };

  const h = field('authHeader', authType === 'header' || authType === 'prefix', HEADER_NAME_RE, '[A-Za-z0-9-]{1,64}');
  if (!h.ok) return h;
  const p = field('authPrefix', authType === 'prefix', AUTH_PREFIX_RE, '[A-Za-z0-9-]{1,32}');
  if (!p.ok) return p;
  const q = field('authQuery', authType === 'query', QUERY_PARAM_RE, '[A-Za-z0-9_.-]{1,64}');
  if (!q.ok) return q;
  // authUser is the Basic user for 'basic' and the OAuth client id for
  // 'client-token'; each shape has its own rule.
  const u = authType === 'client-token'
    ? field('authUser', true, CLIENT_ID_RE, 'a client id of [A-Za-z0-9_.-]{1,64}')
    : field('authUser', authType === 'basic', BASIC_USER_RE, 'a printable name without a colon');
  if (!u.ok) return u;

  // tokenPath: only for 'client-token', and only ever on baseUrl's own origin,
  // so a record can never send the client secret to another host.
  let tokenPath: string | undefined;
  const rawTokenPath = typeof r.tokenPath === 'string' ? r.tokenPath.trim() : '';
  if (authType === 'client-token') {
    // The preset's placeholder address is a real tenant name someone else
    // could hold: refuse it before the client secret could ever go there.
    if (hasPlaceholderHost(baseUrl)) {
      return { ok: false, error: `baseUrl still names the placeholder host '${PLACEHOLDER_HOST_LABEL}'; replace it with your account's subdomain` };
    }
    tokenPath = rawTokenPath || DEFAULT_TOKEN_PATH;
    if (!clientTokenUrl(baseUrl, tokenPath)) {
      return { ok: false, error: 'tokenPath must be a plain path on the baseUrl origin (no scheme, host, query, "..", or percent escapes), at most 200 chars' };
    }
    tokenPath = tokenPath.replace(/^\/+/, '');
  } else if (rawTokenPath) {
    return { ok: false, error: `tokenPath is not valid for authType '${authType}'` };
  }

  const templateId = typeof r.templateId === 'string' && INTEGRATION_SLUG_RE.test(r.templateId.trim())
    ? r.templateId.trim()
    : undefined;

  const rawProbe = typeof r.probePath === 'string' ? r.probePath.trim().replace(/^\/+/, '') : '';
  if (rawProbe && (rawProbe.length > 200 || !resolveUpstreamUrl(baseUrl, rawProbe))) {
    return { ok: false, error: 'probePath must be a path under baseUrl, at most 200 chars' };
  }
  const probePath = rawProbe || undefined;

  const needsSecret = authTypeNeedsSecret(authType);
  const secretRef = needsSecret ? secretRefFor(id) : undefined;
  const enabled = r.enabled === true;

  return {
    ok: true,
    value: {
      id, label, kind, baseUrl, authType,
      authHeader: h.value, authPrefix: p.value, authQuery: q.value, authUser: u.value,
      tokenPath, secretRef, templateId, probePath, enabled
    }
  };
}

/** Validate a baseUrl: https origin (+ optional path), no userinfo, no traversal.
 *  A loopback http origin (127.0.0.1 / [::1] / localhost) is permitted for explicit
 *  local custom-rest targets the user registers. */
export function validateBaseUrl(baseUrl: string): { ok: true; url: URL } | { ok: false; error: string } {
  if (!baseUrl) return { ok: false, error: 'baseUrl is required' };
  let u: URL;
  try {
    u = new URL(baseUrl);
  } catch {
    return { ok: false, error: 'baseUrl must be a valid URL' };
  }
  if (u.username || u.password) return { ok: false, error: 'baseUrl must not contain userinfo' };
  if (u.search || u.hash) return { ok: false, error: 'baseUrl must not contain a query or fragment' };
  if (baseUrl.includes('..')) return { ok: false, error: 'baseUrl must not contain ".."' };
  const isLoopbackHost =
    u.hostname === '127.0.0.1' || u.hostname === '::1' || u.hostname === '[::1]' || u.hostname === 'localhost';
  if (u.protocol === 'https:') return { ok: true, url: u };
  if (u.protocol === 'http:' && isLoopbackHost) return { ok: true, url: u };
  return { ok: false, error: 'baseUrl must be https (http allowed only for 127.0.0.1/localhost)' };
}

/**
 * The token endpoint of a 'client-token' record: `tokenPath` resolved against
 * the ORIGIN of `baseUrl` (not its path, as an OAuth server usually sits at the
 * site root, e.g. https://acme.cxm.pipe.run/oauth/token for a baseUrl of
 * https://acme.cxm.pipe.run/api). Null for anything that is not a plain path
 * on that same origin: an absolute URL, a protocol-relative host, a '..'
 * segment, a query or fragment, a percent escape or a backslash. Null too while
 * the host is still the preset placeholder ('your-domain').
 */
export function clientTokenUrl(baseUrl: string, tokenPath: string | undefined): URL | null {
  const checked = validateBaseUrl(baseUrl);
  if (!checked.ok) return null;
  // Never a token endpoint on the preset's placeholder host (see hasPlaceholderHost).
  if (hasPlaceholderHost(baseUrl)) return null;
  const raw = (tokenPath ?? '').trim() || DEFAULT_TOKEN_PATH;
  if (!TOKEN_PATH_RE.test(raw)) return null;
  if (raw.startsWith('//')) return null;
  const rel = raw.replace(/^\/+/, '');
  if (!rel || rel.split('/').some((seg) => seg === '..' || seg === '.')) return null;
  let url: URL;
  try { url = new URL('/' + rel, checked.url.origin); } catch { return null; }
  return url.origin === checked.url.origin ? url : null;
}

/** The record's auth shape. A record stores the
 *  shape flattened over optional columns; this puts it back together so there
 *  is exactly one description of each shape in the app. */
export function apiAuthOf(rec: Pick<IntegrationRecord, 'authType' | 'authHeader' | 'authPrefix' | 'authQuery' | 'authUser'>): ApiAuth {
  switch (rec.authType) {
    case 'bearer': return { mode: 'bearer' };
    case 'github': return { mode: 'github' };
    case 'header': return { mode: 'header', header: rec.authHeader ?? '' };
    case 'prefix': return { mode: 'prefix', header: rec.authHeader ?? '', prefix: rec.authPrefix ?? '' };
    case 'query': return { mode: 'query', param: rec.authQuery ?? '' };
    case 'basic': return { mode: 'basic', user: rec.authUser ?? '' };
    // The access token is obtained and injected by the main process
    // (src/main/clientTokenCache.ts), never built from the stored secret here.
    case 'client-token': return { mode: 'client-token', clientId: rec.authUser ?? '' };
    default: return { mode: 'none' };
  }
}

/**
 * Build the upstream request pieces the broker injects when forwarding. Pure — the
 * caller (the broker, in main) passes the already-decrypted secret; this function
 * never reads any store and never logs.
 *
 * Returns BOTH halves: headers to merge (lowercased keys) and query parameters to
 * set on the upstream URL. A caller that merges only the headers silently drops
 * the credential of every query-parameter API, which is a 401 nobody can see.
 */
export function buildAuthRequest(
  rec: Pick<IntegrationRecord, 'authType' | 'authHeader' | 'authPrefix' | 'authQuery' | 'authUser'>,
  secret: string | undefined
): ApiAuthParts {
  return apiAuthParts(apiAuthOf(rec), secret);
}

/**
 * The template a record came from, for the label and the provider's own secret
 * help. NOT a lookup by kind: seven shipped templates share the custom-rest
 * kind, so `templates.find((x) => x.kind === rec.kind)` answers "Custom REST
 * API" for Stripe, Linear, Notion, Jira, Sentry, Confluence and HubSpot alike.
 *
 * Three steps, most specific first, so a record written before templateId
 * existed still finds its provider:
 *   1. the stored templateId
 *   2. an exact baseUrl match inside the same kind
 *   3. the kind, but ONLY when one template claims it, never a guess
 */
export function resolveTemplate(
  templates: readonly IntegrationTemplate[],
  rec: Pick<IntegrationRecord, 'kind' | 'baseUrl'> & { templateId?: string }
): IntegrationTemplate | undefined {
  if (rec.templateId) {
    const byId = templates.find((x) => x.idSuggestion === rec.templateId);
    if (byId) return byId;
  }
  const sameKind = templates.filter((x) => x.kind === rec.kind);
  const byUrl = sameKind.find((x) => x.baseUrl !== '' && x.baseUrl === rec.baseUrl.trim());
  if (byUrl) return byUrl;
  return sameKind.length === 1 ? sameKind[0] : undefined;
}

/** The path Test connection GETs: the record's own, else its template's, else
 *  the bare baseUrl. The template fallback is what fixes a record saved before
 *  0.5.5 without an edit. */
export function probePathFor(
  templates: readonly IntegrationTemplate[],
  rec: Pick<IntegrationRecord, 'kind' | 'baseUrl' | 'probePath'> & { templateId?: string }
): string {
  if (rec.probePath) return rec.probePath;
  return resolveTemplate(templates, rec)?.probePath || '';
}

/** The GraphQL query Test connection POSTs, or '' to GET as before. Only a
 *  template names one, and only a `query` operation counts, so Test can never
 *  send a mutation. A record with its own probePath asked for a GET there. */
export function probeQueryFor(
  templates: readonly IntegrationTemplate[],
  rec: Pick<IntegrationRecord, 'kind' | 'baseUrl' | 'probePath'> & { templateId?: string }
): string {
  if (rec.probePath) return '';
  const q = resolveTemplate(templates, rec)?.probeQuery?.trim() ?? '';
  return /^query\b/.test(q) && !/\bmutation\b/i.test(q) ? q : '';
}

/** What a Test connection status means, so a rejected key and a missing path
 *  stop reading as the same cross. */
export type TestVerdict = 'ok' | 'key_rejected' | 'not_found' | 'failed';
export function testVerdict(status: number | undefined): TestVerdict {
  if (status === undefined) return 'failed';
  if (status >= 200 && status < 300) return 'ok';
  if (status === 401 || status === 403) return 'key_rejected';
  if (status === 404) return 'not_found';
  return 'failed';
}

/**
 * Join an integration baseUrl with a worker-supplied path, confining the result
 * under the baseUrl origin (NOT an open proxy). Returns null if the path would
 * escape the origin (absolute URL, host override, or traversal above the base path).
 * `pathAndQuery` is the part after `/i/<integrationId>/` including any query string.
 */
export function resolveUpstreamUrl(baseUrl: string, pathAndQuery: string): URL | null {
  let base: URL;
  try {
    base = new URL(baseUrl);
  } catch {
    return null;
  }
  // Reject anything that smells like an absolute target or traversal.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(pathAndQuery)) return null; // scheme://...
  if (pathAndQuery.startsWith('//')) return null; // protocol-relative host override
  // Decode the path before the traversal check so an encoded `%2e%2e` is caught too.
  const pathOnly = pathAndQuery.split(/[?#]/)[0];
  let decodedPath: string;
  try { decodedPath = decodeURIComponent(pathOnly); } catch { return null; }
  if (decodedPath.split('/').some((seg) => seg === '..')) return null;

  // Normalize the base path to a directory prefix, then append the worker path.
  const basePath = base.pathname.endsWith('/') ? base.pathname : base.pathname + '/';
  const rel = pathAndQuery.replace(/^\/+/, '');
  let resolved: URL;
  try {
    resolved = new URL(basePath + rel, base.origin);
  } catch {
    return null;
  }
  // Confine: same origin AND the resolved path stays under the base path prefix.
  if (resolved.origin !== base.origin) return null;
  const confinePrefix = base.pathname.endsWith('/') ? base.pathname : base.pathname + '/';
  if (confinePrefix !== '/' && !(resolved.pathname + '/').startsWith(confinePrefix) && resolved.pathname !== base.pathname) {
    return null;
  }
  return resolved;
}

/** v1 reference templates — the two end-to-end references. Dwight appends more here. */
export const INTEGRATION_TEMPLATES: IntegrationTemplate[] = [
  {
    kind: 'github',
    label: 'GitHub',
    baseUrl: 'https://api.github.com',
    authType: 'github',
    secretLabel: 'GitHub personal access token',
    secretHelp: 'Create a fine-grained or classic PAT at github.com/settings/tokens with the scopes your workers need.',
    docsUrl: 'https://docs.github.com/rest',
    idSuggestion: 'github'
  },
  {
    kind: 'custom-rest',
    label: 'Custom REST API',
    baseUrl: '',
    authType: 'bearer',
    secretLabel: 'API key / token',
    secretHelp: 'Point baseUrl at any REST API, then pick how it wants the key: a bearer token, a header you name, a header with a prefix word, a query parameter, HTTP basic, or none.',
    idSuggestion: 'my-api'
  },

  // ─── First-wave YC tools (Dwight, P2) ───────────────────────────────────────
  // Per-tool auth model + high-value endpoint catalog: hive/docs/integration-templates.md.
  // Gmail / Google Calendar / Salesforce are intentionally NOT registered yet: they
  // authenticate via OAuth, and IntegrationAuthType has no `oauth2` (OAuth refresh is a
  // v1 non-goal — spec §8). They are documented under "Pending: OAuth broker".
  {
    kind: 'custom-rest',
    label: 'Linear',
    baseUrl: 'https://api.linear.app/graphql',
    authType: 'header',
    authHeader: 'Authorization',
    secretLabel: 'Linear API key',
    secretHelp: 'Linear → Settings → Security & access → Personal API keys. Sent verbatim in Authorization (no "Bearer"). Every call POSTs to /graphql.',
    docsUrl: 'https://developers.linear.app/docs/graphql/working-with-the-graphql-api',
    idSuggestion: 'linear',
    // 0.5.6: a GET to /graphql is refused with 400 whatever the key, so Test
    // could never pass. A read only query in a POST, like monday.com's.
    probeQuery: 'query { viewer { id } }'
  },
  {
    // 0.5.6 (founder, 16 Oct 2026): "Monday.com is not there in the default
    // connections". A GraphQL API like Linear's, raw token in Authorization.
    // Without an API-Version header monday answers with its current version.
    kind: 'custom-rest',
    label: 'monday.com',
    baseUrl: 'https://api.monday.com/v2',
    authType: 'header',
    authHeader: 'Authorization',
    secretLabel: 'monday.com personal API token',
    secretHelp: 'monday.com → your profile picture → Developers → API token → Show. Admins also find it under Administration → Connections → Personal API token. Sent verbatim in Authorization (no "Bearer"). Every call POSTs a GraphQL query to /v2.',
    docsUrl: 'https://developer.monday.com/api-reference/docs/authentication',
    idSuggestion: 'monday',
    probeQuery: 'query { me { id } }'
  },
  {
    kind: 'custom-rest',
    label: 'Jira',
    baseUrl: 'https://your-domain.atlassian.net/rest/api/3',
    authType: 'header',
    authHeader: 'Authorization',
    secretLabel: 'Authorization header (Basic …)',
    secretHelp: 'Basic auth: paste "Basic " + base64("<email>:<api-token>"). Token at id.atlassian.com → Security → API tokens. Replace your-domain with your Atlassian site.',
    docsUrl: 'https://developer.atlassian.com/cloud/jira/platform/rest/v3/intro/',
    idSuggestion: 'jira'
  },
  {
    kind: 'custom-rest',
    label: 'Notion',
    baseUrl: 'https://api.notion.com/v1',
    authType: 'bearer',
    secretLabel: 'Notion internal integration token',
    secretHelp: 'notion.so/my-integrations → Internal Integration Secret; share target pages/DBs with it. Every request also needs header "Notion-Version: 2022-06-28" (worker sends it per request).',
    docsUrl: 'https://developers.notion.com/reference/intro',
    idSuggestion: 'notion'
  },
  {
    kind: 'custom-rest',
    label: 'Stripe',
    baseUrl: 'https://api.stripe.com/v1',
    authType: 'bearer',
    secretLabel: 'Stripe secret key',
    secretHelp: 'dashboard.stripe.com → Developers → API keys → Secret key (sk_live_/sk_test_). Restricted keys recommended. Bodies are form-encoded, not JSON.',
    docsUrl: 'https://stripe.com/docs/api',
    idSuggestion: 'stripe'
  },
  {
    kind: 'custom-rest',
    label: 'Confluence',
    baseUrl: 'https://your-domain.atlassian.net/wiki/api/v2',
    authType: 'header',
    authHeader: 'Authorization',
    secretLabel: 'Authorization header (Basic …)',
    secretHelp: 'Basic auth: paste "Basic " + base64("<email>:<api-token>") (same Atlassian token as Jira). Replace your-domain with your site.',
    docsUrl: 'https://developer.atlassian.com/cloud/confluence/rest/v2/intro/',
    idSuggestion: 'confluence'
  },
  {
    kind: 'custom-rest',
    label: 'Sentry',
    baseUrl: 'https://sentry.io/api/0',
    authType: 'bearer',
    secretLabel: 'Sentry auth token',
    secretHelp: 'sentry.io → Settings → Auth Tokens. Org-scoped routes carry your org slug in the path, e.g. /organizations/<org>/issues/.',
    docsUrl: 'https://docs.sentry.io/api/',
    idSuggestion: 'sentry'
  },
  {
    kind: 'custom-rest',
    label: 'HubSpot',
    baseUrl: 'https://api.hubapi.com',
    authType: 'bearer',
    secretLabel: 'HubSpot private app token',
    secretHelp: 'HubSpot → Settings → Integrations → Private Apps → create app → Access token (scopes crm.objects.*).',
    docsUrl: 'https://developers.hubspot.com/docs/api/crm/understanding-the-crm',
    idSuggestion: 'hubspot'
  },
  {
    // 0.5.5: Razorpay takes a Key Id and Key Secret as HTTP basic. Without a
    // preset the founder was told to hand build `Basic <base64>` into a header.
    kind: 'custom-rest',
    label: 'Razorpay',
    baseUrl: 'https://api.razorpay.com/v1',
    authType: 'basic',
    secretLabel: 'Key Secret',
    secretHelp: 'Razorpay Dashboard → Account & Settings → API Keys. Put the Key Id (rzp_live_…) in User and the Key Secret here, on its own.',
    docsUrl: 'https://razorpay.com/docs/api/',
    idSuggestion: 'razorpay',
    probePath: 'plans?count=1'
  },
  {
    // PipeRun CRM: the raw user token in a header literally named `token`
    // (no "Bearer"). GET /me is the docs' own auth example; an unknown or
    // missing token answers 401.
    kind: 'custom-rest',
    label: 'PipeRun CRM',
    baseUrl: 'https://api.pipe.run/v1',
    authType: 'header',
    authHeader: 'token',
    secretLabel: 'PipeRun CRM user token',
    secretHelp: 'PipeRun CRM → Meus Dados (the token sits under your photo) or the Integrações screen, top right. One token per user, with that user\'s permissions. Sent verbatim in a header named "token" (no "Bearer"). Limit: 120 requests per 30 seconds.',
    docsUrl: 'https://developers.pipe.run',
    idSuggestion: 'piperun-crm',
    probePath: 'me'
  },
  {
    // Nuria: a workspace API key (nsk_…) as a bearer token. Routes are
    // /v1/{service}/{path}; "current workspace" takes no parameters and
    // answers 401 "Invalid API key" for a bad key.
    kind: 'custom-rest',
    label: 'Nuria',
    baseUrl: 'https://api.nuria.run/v1',
    authType: 'bearer',
    secretLabel: 'Nuria API key (nsk_…)',
    secretHelp: 'Nuria → Desenvolvedor → API Keys → Nova API Key (app.nuria.run/api-keys). The key is shown once. Routes are /v1/{service}/{path}, e.g. core/workspaces/current.',
    docsUrl: 'https://api.nuria.run/docs',
    idSuggestion: 'nuria',
    probePath: 'core/workspaces/current'
  },
  {
    // CXM PipeRun (PipeRun's customer service product): per account at
    // https://<subdomain>.cxm.pipe.run/api, Laravel Passport behind it. The
    // client id and secret are exchanged at /oauth/token for a 24-hour bearer
    // token (src/main/clientTokenCache.ts). Every call needs
    // "Accept: application/json", or the server answers 302 to /login.
    kind: 'custom-rest',
    label: 'CXM PipeRun',
    baseUrl: 'https://your-domain.cxm.pipe.run/api',
    authType: 'client-token',
    tokenPath: 'oauth/token',
    secretLabel: 'CXM PipeRun client secret',
    secretHelp: 'CXM PipeRun → Painel administrativo → Controle de acesso → Usuários → edit the API user (Permite acesso à API) → Gerar nova chave de API. Copy the client_id into Client ID and the client_secret here; they are shown once, and generating a new key revokes the old one. Replace your-domain with your account\'s subdomain. The app exchanges them for a 24-hour token and renews it.',
    docsUrl: 'https://piperun-atendimentos.readme.io',
    idSuggestion: 'piperun-cxm',
    probePath: 'branches'
  }
];
