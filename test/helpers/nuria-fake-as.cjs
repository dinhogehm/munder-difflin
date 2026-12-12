'use strict';
/**
 * A LOCAL fake of Nuria's OAuth authorization server, for tests and dev
 * previews. It never talks to mcp.nuria.run.
 *
 *   GET  /.well-known/oauth-authorization-server   metadata (issuer = this server)
 *   POST /oauth/register                           RFC 7591, public clients
 *   GET  /oauth/authorize                          auto-approves: 302 to redirect_uri with code+state+iss
 *   POST /oauth/token                              authorization_code (PKCE S256 checked) and
 *                                                  refresh_token (rotation; reuse = invalid_grant)
 *   POST /oauth/revoke                             RFC 7009
 *
 * Failures on demand: `as.failNext('token', 'invalid_grant' | 'invalid_client' |
 * '429' | '500' | 'html' | 'html401' | 'hang')`, and `as.opts` switches
 * (scopeMode, denyAuthorize, issOverride, omitIss, noRevocation, ...).
 *
 * Standalone: `node test/helpers/nuria-fake-as.cjs [port]` prints its issuer;
 * run the app with NURIA_AUTH_ISSUER=<that> NURIA_AUTH_OPEN=print (dev only).
 */
const http = require('node:http');
const { createHash, randomBytes } = require('node:crypto');

const b64url = (b) => Buffer.from(b).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

function fakeJwt(claims) {
  return `${b64url(JSON.stringify({ alg: 'none', typ: 'JWT' }))}.${b64url(JSON.stringify(claims))}.sig`;
}

function readBody(req) {
  return new Promise((resolve) => {
    let s = '';
    req.on('data', (c) => { s += c; });
    req.on('end', () => resolve(s));
  });
}

async function startFakeAs(options = {}) {
  const as = {
    opts: {
      scopeMode: 'exact', // 'exact' | 'omit' | 'broader'
      expiresIn: 3600,
      issueRefresh: true,
      rotate: true,
      denyAuthorize: false,
      issOverride: null,
      omitIss: false,
      noRevocation: false,
      metadataIssuer: null,
      account: { sub: 'user-1', email: 'person@example.test', name: 'Pessoa Teste', workspace_id: 'ws-1' },
      ...options
    },
    clients: new Map(),
    codes: new Map(),
    refresh: new Map(), // token -> { clientId, scope, live }
    requests: [], // { method, path, body }
    tokenBodies: [],
    registerBodies: [],
    revoked: [],
    failures: { token: [], register: [], authorize: [], metadata: [], revoke: [] },
    issuer: '',
    port: 0,
    counter: 0
  };

  as.failNext = (endpoint, kind, extra = {}) => { as.failures[endpoint].push({ kind, ...extra }); };

  function failWith(res, f) {
    switch (f.kind) {
      case 'invalid_grant':
      case 'invalid_client':
        res.writeHead(f.kind === 'invalid_client' ? 401 : 400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: f.kind }));
        return;
      case '429':
        res.writeHead(429, { 'content-type': 'application/json', ...(f.retryAfter !== undefined ? { 'retry-after': String(f.retryAfter) } : {}) });
        res.end(JSON.stringify({ error: 'slow_down' }));
        return;
      case '500':
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'server_error' }));
        return;
      case 'html':
        res.writeHead(400, { 'content-type': 'text/html' });
        res.end('<html><body>Request blocked by proxy</body></html>');
        return;
      case 'html401':
        res.writeHead(401, { 'content-type': 'text/html' });
        res.end('<html><body>Unauthorized</body></html>');
        return;
      case 'json_invalid_grant_html_ct':
        // An invalid_grant text behind a non-JSON content type is not trusted.
        res.writeHead(400, { 'content-type': 'text/plain' });
        res.end(JSON.stringify({ error: 'invalid_grant' }));
        return;
      case 'hang':
        return; // never answers
      default:
        res.writeHead(500).end();
    }
  }

  const json = (res, status, body) => {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(body));
  };

  function issueTokens(clientId, scope, previousRefresh) {
    as.counter++;
    const now = Math.floor(Date.now() / 1000);
    const access = fakeJwt({ ...as.opts.account, iss: as.issuer, aud: `${as.issuer}/mcp`, exp: now + as.opts.expiresIn, n: as.counter });
    const out = { access_token: access, token_type: 'Bearer', expires_in: as.opts.expiresIn };
    if (as.opts.issueRefresh) {
      if (previousRefresh && !as.opts.rotate) out.refresh_token = previousRefresh;
      else {
        const rt = `rt-${as.counter}-${b64url(randomBytes(12))}`;
        as.refresh.set(rt, { clientId, scope, live: true });
        out.refresh_token = rt;
      }
    }
    if (as.opts.scopeMode === 'exact') out.scope = scope;
    else if (as.opts.scopeMode === 'broader') out.scope = `${scope} helpdesk:write`;
    return out;
  }

  const server = http.createServer(async (req, res) => {
    const u = new URL(req.url, as.issuer || 'http://127.0.0.1');
    const body = req.method === 'POST' ? await readBody(req) : '';
    as.requests.push({ method: req.method, path: u.pathname, body });

    if (req.method === 'GET' && u.pathname === '/.well-known/oauth-authorization-server') {
      const f = as.failures.metadata.shift();
      if (f) return failWith(res, f);
      return json(res, 200, {
        issuer: as.opts.metadataIssuer ?? as.issuer,
        authorization_endpoint: `${as.issuer}/oauth/authorize`,
        token_endpoint: `${as.issuer}/oauth/token`,
        registration_endpoint: `${as.issuer}/oauth/register`,
        ...(as.opts.noRevocation ? {} : { revocation_endpoint: `${as.issuer}/oauth/revoke` }),
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        authorization_response_iss_parameter_supported: true
      });
    }

    if (req.method === 'POST' && u.pathname === '/oauth/register') {
      const f = as.failures.register.shift();
      if (f) return failWith(res, f);
      let j;
      try { j = JSON.parse(body); } catch { return json(res, 400, { error: 'invalid_client_metadata' }); }
      as.registerBodies.push(j);
      if (j.token_endpoint_auth_method !== 'none' || !Array.isArray(j.redirect_uris) || j.redirect_uris.length === 0) return json(res, 400, { error: 'invalid_client_metadata' });
      const clientId = `client-${as.clients.size + 1}-${b64url(randomBytes(6))}`;
      as.clients.set(clientId, { redirectUris: j.redirect_uris });
      return json(res, 201, { client_id: clientId, redirect_uris: j.redirect_uris, token_endpoint_auth_method: 'none' });
    }

    if (req.method === 'GET' && u.pathname === '/oauth/authorize') {
      const q = u.searchParams;
      const f = as.failures.authorize.shift();
      if (f) return failWith(res, f);
      const client = as.clients.get(q.get('client_id'));
      // Exact redirect_uri matching, as a strict AS would do. Errors here are shown in the browser.
      if (!client || !client.redirectUris.includes(q.get('redirect_uri'))) { res.writeHead(400, { 'content-type': 'text/html' }); res.end('bad client'); return; }
      if (q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256' || !q.get('code_challenge')) { res.writeHead(400).end('bad request'); return; }
      const redirect = new URL(q.get('redirect_uri'));
      if (q.get('state') !== null) redirect.searchParams.set('state', q.get('state'));
      if (!as.opts.omitIss) redirect.searchParams.set('iss', as.opts.issOverride ?? as.issuer);
      if (as.opts.denyAuthorize) {
        redirect.searchParams.set('error', 'access_denied');
      } else {
        const code = `code-${b64url(randomBytes(16))}`;
        as.codes.set(code, { clientId: q.get('client_id'), redirectUri: q.get('redirect_uri'), challenge: q.get('code_challenge'), scope: q.get('scope'), resource: q.get('resource'), used: false });
        redirect.searchParams.set('code', code);
      }
      res.writeHead(302, { location: redirect.toString() });
      res.end();
      return;
    }

    if (req.method === 'POST' && u.pathname === '/oauth/token') {
      const p = Object.fromEntries(new URLSearchParams(body));
      as.tokenBodies.push(p);
      const f = as.failures.token.shift();
      if (f) return failWith(res, f);
      if (req.headers['content-type'] !== 'application/x-www-form-urlencoded') return json(res, 400, { error: 'invalid_request' });
      if (p.grant_type === 'authorization_code') {
        const c = as.codes.get(p.code);
        if (!c || c.used) return json(res, 400, { error: 'invalid_grant' });
        c.used = true;
        if (!as.clients.has(p.client_id) || c.clientId !== p.client_id) return json(res, 401, { error: 'invalid_client' });
        if (c.redirectUri !== p.redirect_uri) return json(res, 400, { error: 'invalid_grant' });
        if (b64url(createHash('sha256').update(p.code_verifier || '').digest()) !== c.challenge) return json(res, 400, { error: 'invalid_grant' });
        if (p.resource !== c.resource) return json(res, 400, { error: 'invalid_target' });
        if (as.opts.tokenDelayMs) await new Promise((ok) => setTimeout(ok, as.opts.tokenDelayMs));
        return json(res, 200, issueTokens(p.client_id, c.scope));
      }
      if (p.grant_type === 'refresh_token') {
        const r = as.refresh.get(p.refresh_token);
        if (!r || !r.live || r.clientId !== p.client_id) return json(res, 400, { error: 'invalid_grant' });
        if (as.opts.rotate) r.live = false;
        if (as.opts.refreshDelayMs) await new Promise((ok) => setTimeout(ok, as.opts.refreshDelayMs));
        return json(res, 200, issueTokens(p.client_id, r.scope, p.refresh_token));
      }
      return json(res, 400, { error: 'unsupported_grant_type' });
    }

    if (req.method === 'POST' && u.pathname === '/oauth/revoke') {
      const f = as.failures.revoke.shift();
      if (f) return failWith(res, f);
      const p = Object.fromEntries(new URLSearchParams(body));
      as.revoked.push(p);
      const r = as.refresh.get(p.token);
      if (r) r.live = false;
      res.writeHead(200).end();
      return;
    }

    res.writeHead(404).end();
  });

  await new Promise((ok) => server.listen(options.port ?? 0, '127.0.0.1', ok));
  as.port = server.address().port;
  as.issuer = `http://127.0.0.1:${as.port}`;
  as.count = (path) => as.requests.filter((r) => r.path === path).length;
  as.close = () => new Promise((ok) => { server.closeAllConnections(); server.close(() => ok()); });
  as.server = server;
  return as;
}

/**
 * The person's browser: opens the authorize address, follows the AS's
 * redirect to the loopback callback, and returns that page.
 */
async function browse(authorizeUrl, { mutate } = {}) {
  const r = await fetch(authorizeUrl, { redirect: 'manual' });
  if (r.status !== 302) return { status: r.status, stage: 'authorize', text: await r.text() };
  let loc = new URL(r.headers.get('location'));
  if (mutate) loc = mutate(loc) || loc;
  const page = await fetch(loc);
  return { status: page.status, stage: 'callback', text: await page.text(), location: loc };
}

module.exports = { startFakeAs, browse, fakeJwt };

if (require.main === module) {
  startFakeAs({ port: Number(process.argv[2]) || 0 }).then((as) => {
    console.log(`fake Nuria AS at ${as.issuer} (NURIA_AUTH_ISSUER=${as.issuer} NURIA_AUTH_OPEN=print)`);
  });
}
