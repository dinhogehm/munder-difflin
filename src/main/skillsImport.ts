/**
 * Importing a skill from skills.sh / GitHub: resolve, preview, install, check
 * for updates, remove.
 *
 * skills.sh is only a directory. Every skill there is a folder with a SKILL.md
 * in a GitHub repo, and that repo is the source of truth, so the importer
 * talks to GitHub only: the REST API for the commit and the tree, and
 * raw.githubusercontent.com for file bytes. It never contacts skills.sh, never
 * clones, never runs npm/npx, and never executes anything from the skill:
 * files are copied as inert data (0644 files, 0755 folders, no symlinks).
 *
 * The flow is two steps with nothing written in the first:
 *   preview(address)  resolve the branch HEAD to a COMMIT SHA, read the tree at
 *                     that SHA, locate the skill folder, fetch its files pinned
 *                     to the SHA, validate, return what the person must review.
 *   install(token)    re-download the same pinned files, refuse unless the
 *                     bytes hash to exactly what was previewed, then stage and
 *                     rename into the skills folder and record provenance.
 *
 * Network access is an injected `fetch` plus two base URLs, which is how the
 * tests run against a fake GitHub on localhost. No Electron imports here (the
 * tests load this file directly); the IPC glue lives in skillsImportIpc.ts.
 * The GitHub token integration is deliberately not read: every request is
 * anonymous, so a private or missing repo reads as "not found".
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync,
  rmdirSync, writeFileSync
} from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { parseSkillImportAddress, skillsShPageUrl, isValidOwner, isValidRepo } from '../shared/skillImportAddress';
import type { SkillImportTarget } from '../shared/skillImportAddress';
import {
  IMPORT_MAX_FILES, IMPORT_MAX_FILE_BYTES, IMPORT_MAX_SKILL_MD_BYTES, IMPORT_MAX_TOTAL_BYTES, IMPORT_NAME_RE,
  SKILL_MD_DISPLAY_CHARS, analyzeSkillRisks, checkSkillCollision, classifyImportFile, escapeSample, isSafeRelativePath, parseSkillFrontmatterStrict,
  renameSkillFrontmatterName
} from '../shared/skillImportValidate';
import type { AnalysisFile } from '../shared/skillImportValidate';
import type {
  SkillImportErrorCode, SkillImportFailure, SkillImportFileInfo, SkillImportInstalled, SkillImportListed,
  SkillImportPreview, SkillImportRecord, SkillImportSource, SkillImportUpdateCheck
} from '../shared/skillImportTypes';

// ---- environment ------------------------------------------------------------

export interface SkillImportEnv {
  fetch: typeof fetch;
  /** e.g. https://api.github.com (tests: http://127.0.0.1:PORT/api). */
  apiBase: string;
  /** e.g. https://raw.githubusercontent.com (tests: http://127.0.0.1:PORT/raw). */
  rawBase: string;
  /** Plain http is accepted only for loopback hosts and only when this is set (tests). */
  allowInsecureLocalhost?: boolean;
  /** ~/.claude/skills */
  skillsRoot: string;
  /** <userData>/skill-imports.json */
  ledgerPath: string;
  /** Folder names the app itself owns; an import may not take them. */
  reservedNames: () => string[];
  now: () => number;
  requestTimeoutMs?: number;
  totalTimeoutMs?: number;
  tokenTtlMs?: number;
  /** Live previews one window may hold (default 8); its oldest is dropped past that. */
  maxLiveTokens?: number;
  /** Live previews across all windows (default 32). */
  maxLiveTokensGlobal?: number;
  /** Test hook: replaces the git blob sha check on downloaded bytes (the contentHash check still runs). */
  verifyBlobSha?: (bytes: Uint8Array, expectedSha: string) => boolean;
}

export const GITHUB_API_BASE = 'https://api.github.com';
export const GITHUB_RAW_BASE = 'https://raw.githubusercontent.com';
const SKILL_MD_PREVIEW_CHARS = SKILL_MD_DISPLAY_CHARS;
/** Error bodies are only read for a rate-limit hint; never the size cap of a file. */
const ERROR_BODY_CAP = 4096;
/** Walking a repo whose recursive listing was truncated: one request per folder. */
const TREE_WALK_MAX_REQUESTS = 60;
const TREE_WALK_MAX_ENTRIES = 5000;
const TREE_WALK_MAX_DEPTH = 10;
const TREE_MAX_BYTES = 16 * 1024 * 1024;
const REPO_JSON_MAX_BYTES = 1024 * 1024;
const MAX_REDIRECTS = 4;
const FETCH_CONCURRENCY = 4;
const USER_AGENT = 'nuria-agents-skill-import';

export function createDefaultSkillImportEnv(p: Pick<SkillImportEnv, 'skillsRoot' | 'ledgerPath' | 'reservedNames'>): SkillImportEnv {
  return {
    fetch: (...a) => globalThis.fetch(...a),
    apiBase: GITHUB_API_BASE,
    rawBase: GITHUB_RAW_BASE,
    now: () => Date.now(),
    ...p
  };
}

/** Folder names the app owns: bundled library skills, pack skills (prefixed),
 *  pack ids, and the skills bundled with every agent. */
export function collectReservedSkillNames(libraryDir: string | null, bundledSkillsDir: string | null): string[] {
  const out = new Set<string>();
  const dirs = (d: string): string[] => { try { return readdirSync(d); } catch { return []; } };
  if (libraryDir) {
    try {
      const raw = JSON.parse(readFileSync(join(libraryDir, 'catalog.json'), 'utf8')) as { entries?: Array<Record<string, unknown>> };
      for (const e of Array.isArray(raw.entries) ? raw.entries : []) {
        if (typeof e.id !== 'string') continue;
        out.add(e.id);
        if (e.kind === 'pack' && typeof e.prefix === 'string') {
          for (const n of dirs(join(libraryDir, 'packs', e.id, 'skills'))) out.add(`${e.prefix}${n}`);
        }
      }
    } catch { /* no library in this build */ }
  }
  if (bundledSkillsDir) for (const n of dirs(bundledSkillsDir)) out.add(n);
  return [...out];
}

// ---- errors -----------------------------------------------------------------

class ImportFail extends Error {
  constructor(readonly code: SkillImportErrorCode, message: string, readonly detail?: SkillImportFailure['detail']) {
    super(message);
  }
}

function failure(e: unknown): SkillImportFailure {
  if (e instanceof ImportFail) return { ok: false, code: e.code, message: e.message, ...(e.detail ? { detail: e.detail } : {}) };
  // Node errors embed absolute local paths: log them here, send only a constant and the errno code.
  console.error('[skills-import] unexpected error:', e);
  const code = isObj(e) && typeof e.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(e.code) ? e.code : null;
  return { ok: false, code: 'internal', message: 'internal error', ...(code ? { detail: { errno: code } } : {}) };
}

// ---- HTTP (GitHub only, anonymous, pinned redirects) ------------------------

interface Deadline { signal: AbortSignal; done(): void }

function makeDeadline(ms: number): Deadline {
  const ctl = new AbortController();
  const t = setTimeout(() => ctl.abort(), ms);
  return { signal: ctl.signal, done: () => clearTimeout(t) };
}

function allowedOrigins(env: SkillImportEnv): Set<string> {
  return new Set([new URL(env.apiBase).origin, new URL(env.rawBase).origin]);
}

function assertAllowedUrl(env: SkillImportEnv, url: string): void {
  let u: URL;
  try { u = new URL(url); } catch { throw new ImportFail('not_found', 'bad url', { reason: 'bad_url' }); }
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  const okProto = u.protocol === 'https:' || (u.protocol === 'http:' && env.allowInsecureLocalhost === true && loopback);
  if (!okProto || u.username || u.password || !allowedOrigins(env).has(u.origin)) {
    throw new ImportFail('not_found', 'blocked url', { reason: 'host_not_allowed' });
  }
}

/** Read a body up to `cap` bytes. Past it: refuse (`too_large`), or with `truncate` keep the first `cap` bytes. */
async function readCapped(res: Response, cap: number, truncate = false): Promise<Uint8Array> {
  const declared = Number(res.headers.get('content-length'));
  if (!truncate && Number.isFinite(declared) && declared > cap) {
    try { await res.body?.cancel(); } catch { /* ignore */ }
    throw new ImportFail('too_large', 'response too large', { limit: 'response' });
  }
  if (!res.body) {
    const b = new Uint8Array(await res.arrayBuffer());
    if (truncate) return b.subarray(0, cap);
    if (b.length > cap) throw new ImportFail('too_large', 'response too large', { limit: 'response' });
    return b;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let n = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (truncate && n + value.length >= cap) {
      chunks.push(value.subarray(0, cap - n));
      try { await reader.cancel(); } catch { /* ignore */ }
      return Buffer.concat(chunks);
    }
    n += value.length;
    if (n > cap) { try { await reader.cancel(); } catch { /* ignore */ } throw new ImportFail('too_large', 'response too large', { limit: 'response' }); }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

interface HttpResult { status: number; headers: Headers; body: Uint8Array }

async function httpGet(env: SkillImportEnv, dl: Deadline, url: string, accept: string, cap: number): Promise<HttpResult> {
  let current = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    assertAllowedUrl(env, current);
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    dl.signal.addEventListener('abort', onAbort, { once: true });
    if (dl.signal.aborted) ctl.abort();
    const timer = setTimeout(() => ctl.abort(), env.requestTimeoutMs ?? 10_000);
    try {
      const res = await env.fetch(current, {
        method: 'GET',
        redirect: 'manual',
        // Anonymous on purpose: no Authorization header is ever built here.
        headers: { Accept: accept, 'User-Agent': USER_AGENT, 'X-GitHub-Api-Version': '2022-11-28' },
        signal: ctl.signal
      });
      if (res.status >= 300 && res.status < 400 && res.status !== 304) {
        const loc = res.headers.get('location');
        try { await res.body?.cancel(); } catch { /* ignore */ }
        if (!loc) throw new ImportFail('internal', 'redirect without location');
        current = new URL(loc, current).toString();
        continue;
      }
      // The size cap is for the payload of a 200. An error body (a 404 or 429 page) is only
      // read for a hint, so a tiny file's error cannot read as "too large".
      const body = res.status === 200 ? await readCapped(res, cap) : await readCapped(res, ERROR_BODY_CAP, true);
      return { status: res.status, headers: res.headers, body };
    } catch (e) {
      if (e instanceof ImportFail) throw e;
      throw new ImportFail('offline', e instanceof Error ? e.message : 'network error', { reason: ctl.signal.aborted ? 'timeout' : 'network' });
    } finally {
      clearTimeout(timer);
      dl.signal.removeEventListener('abort', onAbort);
    }
  }
  throw new ImportFail('not_found', 'too many redirects', { reason: 'redirect_blocked' });
}

function textOf(b: Uint8Array, max = 4000): string {
  return new TextDecoder().decode(b.length > max ? b.subarray(0, max) : b);
}

/** Turn a non-2xx GitHub answer into the typed error the UI understands. */
function statusError(r: HttpResult, what: string): ImportFail {
  const remaining = r.headers.get('x-ratelimit-remaining');
  const msg = textOf(r.body);
  if (r.status === 429 || ((r.status === 403 || r.status === 401) && (remaining === '0' || /rate limit/i.test(msg)))) {
    const reset = Number(r.headers.get('x-ratelimit-reset'));
    return new ImportFail('rate_limited', 'GitHub rate limit reached', Number.isFinite(reset) && reset > 0 ? { resetAt: reset * 1000 } : undefined);
  }
  if (r.status === 404 || r.status === 403 || r.status === 401 || r.status === 409 || r.status === 422) {
    return new ImportFail('not_found', `${what} not found`, { status: r.status });
  }
  if (r.status >= 500) return new ImportFail('offline', `GitHub unavailable (${r.status})`, { status: r.status });
  return new ImportFail('internal', `unexpected status ${r.status} for ${what}`);
}

const encPath = (p: string) => p.split('/').map(encodeURIComponent).join('/');
const SHA_RE = /^[0-9a-f]{40}$/;

async function apiJson(env: SkillImportEnv, dl: Deadline, path: string, what: string, cap: number): Promise<unknown> {
  const r = await httpGet(env, dl, `${env.apiBase.replace(/\/$/, '')}${path}`, 'application/vnd.github+json', cap);
  if (r.status !== 200) throw statusError(r, what);
  try { return JSON.parse(new TextDecoder().decode(r.body)); } catch { throw new ImportFail('internal', `${what}: bad JSON`); }
}

// ---- resolving ---------------------------------------------------------------

export interface TreeEntry { path: string; mode: string; type: 'blob' | 'tree' | 'commit'; sha: string; size?: number }

interface Resolved {
  owner: string;
  repo: string;
  commitSha: string;
  rootTreeSha: string;
  entries: TreeEntry[];
  /** GitHub cut the recursive listing short: `entries` is empty until walked (see discoverTruncated). */
  truncated: boolean;
}

function isObj(v: unknown): v is Record<string, unknown> { return typeof v === 'object' && v !== null && !Array.isArray(v); }

async function resolveRepo(env: SkillImportEnv, dl: Deadline, ownerIn: string, repoIn: string, ref: string | null): Promise<Resolved> {
  const base = `/repos/${encodeURIComponent(ownerIn)}/${encodeURIComponent(repoIn)}`;
  // 1. repository (canonical name, default branch). Anonymous, so private = not found.
  const repoJson = await apiJson(env, dl, base, 'repository', REPO_JSON_MAX_BYTES);
  if (!isObj(repoJson)) throw new ImportFail('internal', 'repository: bad shape');
  if (repoJson.private === true) throw new ImportFail('not_found', 'repository is private', { status: 404 });
  const full = typeof repoJson.full_name === 'string' ? repoJson.full_name.split('/') : [];
  const owner = full.length === 2 && isValidOwner(full[0]) ? full[0] : ownerIn;
  const repo = full.length === 2 && isValidRepo(full[1]) ? full[1] : repoIn;
  // From here on talk to the canonical name, so a renamed or moved repo is followed once.
  const canon = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const branch = ref ?? (typeof repoJson.default_branch === 'string' ? repoJson.default_branch : '');
  if (!branch) throw new ImportFail('not_found', 'no default branch');

  // 2. resolve the ref to a commit SHA (everything after this is pinned to it).
  const cr = await httpGet(env, dl, `${env.apiBase.replace(/\/$/, '')}${canon}/commits/${encPath(branch)}`, 'application/vnd.github.sha', 4096);
  if (cr.status !== 200) throw statusError(cr, 'ref');
  let commitSha = textOf(cr.body, 200).trim();
  if (commitSha.startsWith('{')) {
    try { const j = JSON.parse(commitSha) as { sha?: unknown }; commitSha = typeof j.sha === 'string' ? j.sha : ''; } catch { commitSha = ''; }
  }
  if (!SHA_RE.test(commitSha)) throw new ImportFail('internal', 'ref did not resolve to a commit sha');

  // 3. the whole tree at that commit.
  const tree = await apiJson(env, dl, `${canon}/git/trees/${commitSha}?recursive=1`, 'tree', TREE_MAX_BYTES);
  if (!isObj(tree) || !Array.isArray(tree.tree) || typeof tree.sha !== 'string' || !SHA_RE.test(tree.sha)) {
    throw new ImportFail('internal', 'tree: bad shape');
  }
  if (tree.truncated === true) return { owner, repo, commitSha, rootTreeSha: tree.sha, entries: [], truncated: true };
  return { owner, repo, commitSha, rootTreeSha: tree.sha, entries: parseTreeEntries(tree.tree), truncated: false };
}

function parseTreeEntries(list: unknown[], prefix = ''): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const raw of list) {
    if (!isObj(raw) || typeof raw.path !== 'string' || typeof raw.mode !== 'string' || typeof raw.sha !== 'string') continue;
    if (raw.type !== 'blob' && raw.type !== 'tree' && raw.type !== 'commit') continue;
    entries.push({ path: prefix ? `${prefix}/${raw.path}` : raw.path, mode: raw.mode, type: raw.type, sha: raw.sha, ...(typeof raw.size === 'number' ? { size: raw.size } : {}) });
  }
  return entries;
}

// ---- repositories whose recursive tree is truncated ---------------------------
//
// GitHub cuts a recursive listing at ~100k entries. Instead of refusing those
// repos, walk only what the request needs, one folder per request (non-recursive
// tree calls) under a hard budget. Discovery looks at the same conventional
// places locateSkillDir prefers; the deep "any folder named <n>" search cannot
// be done on a repo this big and ends in `too_large` / reason `tree_search_unavailable`.

interface Walk { used: number; entries: number }
const repoBase = (res: Pick<Resolved, 'owner' | 'repo'>) => `/repos/${encodeURIComponent(res.owner)}/${encodeURIComponent(res.repo)}`;

async function listTree(env: SkillImportEnv, dl: Deadline, res: Resolved, sha: string, prefix: string, w: Walk): Promise<{ sha: string; entries: TreeEntry[] }> {
  // The sha goes into a request path: only ever a real object id, never text from a response.
  if (!SHA_RE.test(sha)) throw new ImportFail('internal', 'tree: bad sha');
  if (++w.used > TREE_WALK_MAX_REQUESTS) throw new ImportFail('too_large', 'repository is too large to walk', { limit: 'tree', reason: 'walk_budget' });
  const j = await apiJson(env, dl, `${repoBase(res)}/git/trees/${sha}`, 'tree', TREE_MAX_BYTES);
  if (!isObj(j) || !Array.isArray(j.tree) || typeof j.sha !== 'string' || !SHA_RE.test(j.sha)) throw new ImportFail('internal', 'tree: bad shape');
  if (j.truncated === true) throw new ImportFail('too_large', 'a folder is too large to list', { limit: 'tree', reason: 'folder_truncated' });
  const entries = parseTreeEntries(j.tree, prefix);
  w.entries += entries.length;
  if (w.entries > TREE_WALK_MAX_ENTRIES) throw new ImportFail('too_large', 'repository is too large to walk', { limit: 'tree', reason: 'walk_budget' });
  return { sha: j.sha, entries };
}

/** Phase A: the root listing plus the conventional candidate folders, one level each. */
async function discoverTruncated(env: SkillImportEnv, dl: Deadline, res: Resolved, q: { skill: string | null; path: string | null }): Promise<void> {
  const w: Walk = { used: 0, entries: 0 };
  const root = await listTree(env, dl, res, res.commitSha, '', w);
  res.rootTreeSha = root.sha;
  const out: TreeEntry[] = [...root.entries];
  const listed = new Map<string, TreeEntry[]>([['', root.entries]]);
  const have = new Set(out.map((e) => e.path));
  const descend = async (path: string): Promise<void> => {
    let cur = '';
    for (const seg of path.split('/')) {
      const next = cur ? `${cur}/${seg}` : seg;
      const entry = (listed.get(cur) ?? []).find((e) => e.type === 'tree' && e.path === next);
      if (!entry) return;
      if (!listed.has(next)) {
        const l = await listTree(env, dl, res, entry.sha, next, w);
        listed.set(next, l.entries);
        for (const e of l.entries) if (!have.has(e.path)) { have.add(e.path); out.push(e); }
      }
      cur = next;
    }
  };
  const base = q.path ?? '';
  const rel = (p: string) => (base ? `${base}/${p}` : p);
  const cands: string[] = [];
  if (q.path) cands.push(q.path);
  if (q.skill) cands.push(rel(`skills/${q.skill}`), rel(`.claude/skills/${q.skill}`), rel(`.agents/skills/${q.skill}`), rel(q.skill));
  for (const c of cands) await descend(c);
  res.entries = out;
}

/** Phase B: every file under the chosen skill folder (or a root skill's conventional folders). */
async function completeTruncated(env: SkillImportEnv, dl: Deadline, res: Resolved, dir: string): Promise<void> {
  const w: Walk = { used: 0, entries: 0 };
  const treeAt = (path: string) => res.entries.find((e) => e.type === 'tree' && e.path === path);
  const walk = async (path: string, sha: string, depth: number): Promise<TreeEntry[]> => {
    if (depth > TREE_WALK_MAX_DEPTH) throw new ImportFail('too_large', 'skill folder is nested too deep', { limit: 'tree', reason: 'walk_budget' });
    const l = await listTree(env, dl, res, sha, path, w);
    const out = [...l.entries];
    for (const e of l.entries) if (e.type === 'tree') out.push(...await walk(e.path, e.sha, depth + 1));
    return out;
  };
  const roots = dir ? [treeAt(dir)] : [...ROOT_SKILL_FOLDERS].map((n) => treeAt(n));
  const fresh: TreeEntry[] = [];
  for (const t of roots) if (t) fresh.push(...await walk(t.path, t.sha, 0));
  const covered = new Set(fresh.map((e) => e.path));
  res.entries = [...res.entries.filter((e) => !covered.has(e.path)), ...fresh];
}

export type Located =
  | { ok: true; dir: string }
  | { ok: false; code: 'not_found' | 'ambiguous'; candidates: string[]; rootNeedsName?: boolean };

/**
 * Find the skill folder in a tree. A folder counts when it holds a SKILL.md.
 * With a name, the first level below that has any match decides (exactly one
 * wins; more than one at the same level is `ambiguous`):
 *   1 skills/<n>   2 .claude/skills/<n>   3 .agents/skills/<n>   4 <n>/ at root
 *   5 skills/<group>/<n>  (the .curated layout)   6 any folder named <n>, depth <= 4
 * A repo whose root SKILL.md is the skill matches when the repo is named <n>,
 * or, last, when the caller confirms the root skill's frontmatter name.
 * Without a name, the repo (or `path`) must hold exactly one skill.
 */
export function locateSkillDir(entries: TreeEntry[], q: { skill: string | null; path: string | null; repo: string }): Located {
  const cands = new Set<string>();
  for (const e of entries) {
    if (e.type !== 'blob') continue;
    const i = e.path.lastIndexOf('/');
    const base = i < 0 ? e.path : e.path.slice(i + 1);
    if (base === 'SKILL.md') cands.add(i < 0 ? '' : e.path.slice(0, i));
  }
  const all = [...cands].sort();
  const show = (xs: string[]) => xs.map((x) => escapeSample(x || '.', 120)).slice(0, 20);

  let pool = all;
  let prefix = '';
  if (q.path) {
    if (cands.has(q.path)) return { ok: true, dir: q.path };
    prefix = `${q.path}/`;
    pool = all.filter((d) => d.startsWith(prefix));
    if (!pool.length) return { ok: false, code: 'not_found', candidates: [] };
  }
  if (q.skill === null) {
    if (pool.length === 1) return { ok: true, dir: pool[0] };
    return { ok: false, code: pool.length ? 'ambiguous' : 'not_found', candidates: show(pool) };
  }
  const n = q.skill;
  const rel = (d: string) => d.slice(prefix.length);
  const levels: Array<(d: string) => boolean> = [
    (d) => d === '' && !q.path && q.repo.toLowerCase() === n.toLowerCase(),
    (d) => rel(d) === `skills/${n}`,
    (d) => rel(d) === `.claude/skills/${n}`,
    (d) => rel(d) === `.agents/skills/${n}`,
    (d) => rel(d) === n,
    (d) => { const p = rel(d).split('/'); return p.length === 3 && p[0] === 'skills' && p[2] === n; },
    (d) => { const p = rel(d).split('/'); return d !== '' && p.length <= 4 && p[p.length - 1] === n; }
  ];
  for (let li = 0; li < levels.length; li++) {
    const hit = pool.filter(levels[li]);
    if (hit.length === 1 && li === 0) {
      // A root skill named like the repo must not silently shadow a same-named folder.
      const others = pool.filter((d) => d !== '' && levels.slice(1).some((f) => f(d)));
      if (others.length) return { ok: false, code: 'ambiguous', candidates: show([...hit, ...others]) };
    }
    if (hit.length === 1) return { ok: true, dir: hit[0] };
    if (hit.length > 1) return { ok: false, code: 'ambiguous', candidates: show(hit) };
  }
  return { ok: false, code: 'not_found', candidates: show(pool), ...(!q.path && cands.has('') ? { rootNeedsName: true } : {}) };
}

// ---- file plan + fetch -------------------------------------------------------

interface PlanFile extends SkillImportFileInfo {
  /** Path inside the repo. */
  repoPath: string;
  blobSha: string;
  mode: string;
}

/** Top-level folders taken along with a root-level SKILL.md. */
const ROOT_SKILL_FOLDERS = new Set(['references', 'scripts', 'assets', 'templates', 'examples']);

const gitBlobSha = (b: Uint8Array) => createHash('sha1').update(`blob ${b.length}\0`).update(b).digest('hex');
const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/** Identity of the skill folder at a commit: its git tree sha, or for a root skill a
 *  digest of just the entries that belong to it, so unrelated repo changes do not read as an update. */
function skillFolderSig(entries: TreeEntry[], dir: string, rootTreeSha: string): string {
  if (dir) return entries.find((e) => e.type === 'tree' && e.path === dir)?.sha ?? '';
  const lines = entries
    .filter((e) => e.type !== 'tree' && (e.path === 'SKILL.md' || ROOT_SKILL_FOLDERS.has(e.path.split('/')[0])))
    .map((e) => `${e.path}:${e.mode}:${e.sha}`).sort();
  return lines.length ? createHash('sha1').update(`root-skill\n${lines.join('\n')}`).digest('hex') : rootTreeSha;
}

/** A hostile repo path made safe to put in an error detail the UI renders. */
const shown = (p: string) => escapeSample(p, 120);

/** At preview time the first download is the first look: bytes that do not match the tree's blob
 *  (Git LFS pointers, a filtered checkout) are a file this importer cannot verify, not a change.
 *  Only at install time does a mismatch mean the content changed since the preview. */
function unsupportedFile(path: string): ImportFail {
  return new ImportFail('invalid_skill', 'file bytes do not match the tree and cannot be verified (Git LFS?)', { reason: 'unsupported_file', path: shown(path) });
}

function planFiles(entries: TreeEntry[], dir: string): PlanFile[] {
  const prefix = dir ? `${dir}/` : '';
  const out: PlanFile[] = [];
  const seen = new Set<string>();
  for (const e of entries) {
    if (e.type === 'tree') continue;
    if (!e.path.startsWith(prefix)) continue;
    const rel = e.path.slice(prefix.length);
    // A skill at the repo root is only SKILL.md plus its conventional folders;
    // the rest of the repository is not part of the skill.
    if (!dir && rel !== 'SKILL.md' && !ROOT_SKILL_FOLDERS.has(rel.split('/')[0])) continue;
    if (!isSafeRelativePath(rel)) throw new ImportFail('unsafe_path', 'unsafe path in skill folder', { path: shown(rel) });
    if (e.type === 'commit' || e.mode === '160000') throw new ImportFail('unsafe_path', 'submodule inside skill folder', { path: shown(rel) });
    if (e.mode === '120000') throw new ImportFail('unsafe_path', 'symlink inside skill folder', { path: shown(rel) });
    if (e.mode !== '100644' && e.mode !== '100755') throw new ImportFail('unsafe_path', 'unsupported file mode', { path: shown(rel), mode: escapeSample(e.mode, 12) });
    const fold = rel.normalize('NFC').toLowerCase();
    if (seen.has(fold)) throw new ImportFail('unsafe_path', 'paths differ only by case', { path: shown(rel) });
    seen.add(fold);
    if (typeof e.size !== 'number' || !SHA_RE.test(e.sha)) throw new ImportFail('internal', 'tree entry without size or sha');
    const cls = classifyImportFile(rel);
    out.push({
      path: rel, repoPath: e.path, size: e.size, blobSha: e.sha, mode: e.mode,
      kind: cls.kind, fetched: cls.fetch,
      ...(cls.skippedReason ? { skippedReason: cls.skippedReason } : {}),
      ...(e.mode === '100755' ? { executableUpstream: true } : {})
    });
    if (out.length > IMPORT_MAX_FILES) throw new ImportFail('too_large', 'too many files', { limit: 'files', max: IMPORT_MAX_FILES });
  }
  out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  if (!out.some((f) => f.path === 'SKILL.md')) throw new ImportFail('not_found', 'SKILL.md missing in folder');
  let total = 0;
  for (const f of out) {
    if (!f.fetched) continue;
    const cap = f.path === 'SKILL.md' ? IMPORT_MAX_SKILL_MD_BYTES : IMPORT_MAX_FILE_BYTES;
    if (f.size > cap) throw new ImportFail('too_large', 'file too large', { limit: f.path === 'SKILL.md' ? 'skill_md' : 'file', path: shown(f.path), max: cap });
    total += f.size;
    if (total > IMPORT_MAX_TOTAL_BYTES) throw new ImportFail('too_large', 'skill too large', { limit: 'total', max: IMPORT_MAX_TOTAL_BYTES });
  }
  return out;
}

async function fetchRaw(env: SkillImportEnv, dl: Deadline, r: { owner: string; repo: string; commitSha: string }, f: PlanFile, onMismatch: ImportFail): Promise<Uint8Array> {
  const url = `${env.rawBase.replace(/\/$/, '')}/${encodeURIComponent(r.owner)}/${encodeURIComponent(r.repo)}/${r.commitSha}/${encPath(f.repoPath)}`;
  let res: HttpResult;
  try {
    res = await httpGet(env, dl, url, 'application/octet-stream', f.size + 1);
  } catch (e) {
    // A body longer than the tree's size for this blob (a real Git LFS object is bigger than its
    // pointer) is the same finding as wrong bytes: not this file. The download still stops at the cap.
    if (e instanceof ImportFail && e.code === 'too_large' && e.detail?.limit === 'response') throw onMismatch;
    throw e;
  }
  if (res.status !== 200) throw statusError(res, f.path);
  const blobOk = env.verifyBlobSha ?? ((b: Uint8Array, sha: string) => gitBlobSha(b) === sha);
  if (res.body.length !== f.size || !blobOk(res.body, f.blobSha)) throw onMismatch;
  return res.body;
}

async function pool<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let i = 0;
  let failed: unknown = null;
  const worker = async () => {
    while (failed === null && i < items.length) {
      const item = items[i++];
      try { await fn(item); } catch (e) { failed = e; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, worker));
  if (failed !== null) throw failed;
}

/** sha256 over sorted `path size digest` lines; non-downloaded files count by git blob sha. */
function contentHashOf(files: PlanFile[], digest: Map<string, string>): string {
  const h = createHash('sha256');
  for (const f of files) h.update(`${f.path}\n${f.size}\n${f.fetched ? (digest.get(f.path) ?? '?') : `git:${f.blobSha}`}\n`);
  return h.digest('hex');
}

// ---- ledger ------------------------------------------------------------------

function isRecord(v: unknown): v is SkillImportRecord {
  if (!isObj(v)) return false;
  const s = (k: string) => typeof v[k] === 'string';
  return s('id') && IMPORT_NAME_RE.test(v.id as string) && s('upstreamName') && s('origin') && s('sourceUrl') && s('owner')
    && s('repo') && s('skillPath') && s('commitSha') && s('skillTreeSha') && s('importedAt') && s('contentHash')
    && typeof v.fileCount === 'number' && typeof v.totalBytes === 'number';
}

/** `corrupt`: the file is there but not a ledger this build reads (set aside before the next write).
 *  `unreadable`: it could not be read at all (permissions, a folder in its place...): never overwrite it. */
function readLedger(path: string): { rows: SkillImportRecord[]; corrupt: boolean; unreadable: boolean } {
  let raw: string;
  try { raw = readFileSync(path, 'utf8'); } catch (e) {
    const missing = isObj(e) && e.code === 'ENOENT';
    return { rows: [], corrupt: false, unreadable: !missing };
  }
  try {
    const j = JSON.parse(raw) as { imports?: unknown };
    if (!Array.isArray(j.imports)) return { rows: [], corrupt: true, unreadable: false };
    const rows = j.imports.filter(isRecord);
    // Rows this build cannot read are kept in a set-aside copy (writeLedger renames the file first).
    return { rows, corrupt: rows.length !== j.imports.length, unreadable: false };
  } catch { return { rows: [], corrupt: true, unreadable: false }; }
}

function writeLedger(path: string, rows: SkillImportRecord[], before: { corrupt: boolean; unreadable: boolean }): void {
  if (before.unreadable) throw new ImportFail('internal', 'the import ledger cannot be read');
  const corruptBefore = before.corrupt;
  mkdirSync(dirname(path), { recursive: true });
  if (corruptBefore && existsSync(path)) {
    // Writing over a ledger that could not be set aside would destroy the rows this build cannot read.
    try { renameSync(path, `${path}.corrupt-${Date.now()}`); } catch (e) {
      console.error('[skills-import] could not set the corrupt ledger aside:', e);
      throw new ImportFail('internal', 'the corrupt import ledger could not be set aside', { reason: 'ledger_set_aside_failed' });
    }
  }
  const tmp = `${path}.tmp-${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, JSON.stringify({ version: 1, imports: rows }, null, 2), { mode: 0o600 });
  renameSync(tmp, path);
}

// ---- the importer ------------------------------------------------------------

interface Staged {
  ownerId: number;
  expiresAt: number;
  source: SkillImportSource;
  resolved: { owner: string; repo: string; commitSha: string };
  skillTreeSha: string;
  files: PlanFile[];
  contentHash: string;
  frontmatterName: string;
  totalBytes: number;
  hasScripts: boolean;
}

export interface SkillImporter {
  preview(address: unknown, ownerId: number): Promise<SkillImportPreview | SkillImportFailure>;
  install(token: unknown, ownerId: number, opts?: { asName?: string }): Promise<SkillImportInstalled | SkillImportFailure>;
  cancel(token: unknown, ownerId: number): void;
  list(): SkillImportListed[];
  checkUpdate(name: unknown): Promise<SkillImportUpdateCheck | SkillImportFailure>;
  /** Refuses with `modified` when the folder is no longer what was imported, unless `force`; `keepFolder` only forgets the row. */
  remove(name: unknown, opts?: { force?: boolean; keepFolder?: boolean }): Promise<{ ok: true; removedFolder: boolean } | SkillImportFailure>;
  /** Drop every staged preview of a window (it closed). */
  dropOwner(ownerId: number): void;
}

export function createSkillImporter(env: SkillImportEnv): SkillImporter {
  const staged = new Map<string, Staged>();
  const ttl = env.tokenTtlMs ?? 10 * 60_000;
  const maxLive = env.maxLiveTokens ?? 8;
  const maxLiveGlobal = Math.max(maxLive, env.maxLiveTokensGlobal ?? 32);
  let chain: Promise<unknown> = Promise.resolve();
  const locked = <T,>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => undefined);
    return run;
  };

  const sweep = () => { const t = env.now(); for (const [k, v] of staged) if (v.expiresAt <= t) staged.delete(k); };
  const freeNames = (): { existing: string[]; imported: string[] } => {
    let existing: string[] = [];
    try { existing = readdirSync(env.skillsRoot).filter((n) => n !== '.installing'); } catch { /* no root yet */ }
    // A row whose folder is gone is stale: it must not block a new import.
    const imported = readLedger(env.ledgerPath).rows.filter((r) => existing.includes(r.id)).map((r) => r.id);
    return { existing, imported };
  };
  const collisionFor = (name: string, owner: string) => {
    const { existing, imported } = freeNames();
    return checkSkillCollision({ name, existing, reserved: env.reservedNames(), imported, owner });
  };

  async function preview(address: unknown, ownerId: number): Promise<SkillImportPreview | SkillImportFailure> {
    const dl = makeDeadline(env.totalTimeoutMs ?? 60_000);
    try {
      sweep();
      const parsed = parseSkillImportAddress(address);
      if (!parsed.ok) return { ok: false, code: parsed.code, message: 'address not accepted', detail: { reason: parsed.reason } };
      const target: SkillImportTarget = parsed.target;
      const res = await resolveRepo(env, dl, target.owner, target.repo, target.ref);
      if (res.truncated) await discoverTruncated(env, dl, res, { skill: target.skill, path: target.path });

      let loc = locateSkillDir(res.entries, { skill: target.skill, path: target.path, repo: res.repo });
      if (!loc.ok && loc.rootNeedsName && target.skill) {
        // A repo whose root SKILL.md is the skill, named differently from the repo.
        const rootEntry = res.entries.find((e) => e.path === 'SKILL.md' && e.type === 'blob');
        if (rootEntry && rootEntry.mode !== '120000' && typeof rootEntry.size === 'number' && rootEntry.size <= IMPORT_MAX_SKILL_MD_BYTES) {
          const pf: PlanFile = { path: 'SKILL.md', repoPath: 'SKILL.md', size: rootEntry.size, blobSha: rootEntry.sha, mode: rootEntry.mode, kind: 'markdown', fetched: true };
          const bytes = await fetchRaw(env, dl, res, pf, unsupportedFile('SKILL.md'));
          let fm: ReturnType<typeof parseSkillFrontmatterStrict> | null = null;
          try { fm = parseSkillFrontmatterStrict(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)); } catch { fm = null; }
          if (fm && fm.ok && fm.value.name === target.skill) loc = { ok: true, dir: '' };
        }
      }
      if (!loc.ok) {
        // On a repo this big only the conventional places were looked at: say so instead of "not found".
        if (res.truncated && loc.code === 'not_found') throw new ImportFail('too_large', 'repository is too large to search for the skill', { limit: 'tree', reason: 'tree_search_unavailable' });
        throw new ImportFail(loc.code, loc.code === 'ambiguous' ? 'several skills match' : 'skill not found in repository', { candidates: loc.candidates });
      }
      const dir = loc.dir;
      // The folder path comes from the repo tree: it must be as safe as the paths below it.
      if (dir && !isSafeRelativePath(dir)) throw new ImportFail('unsafe_path', 'unsafe skill folder path', { path: shown(dir) });

      if (res.truncated) await completeTruncated(env, dl, res, dir);
      const files = planFiles(res.entries, dir);
      const bytesByPath = new Map<string, Uint8Array>();
      await pool(files.filter((f) => f.fetched), FETCH_CONCURRENCY, async (f) => {
        bytesByPath.set(f.path, await fetchRaw(env, dl, res, f, unsupportedFile(f.path)));
      });

      // Decode text. A file that is not UTF-8 stops being a text file: it is listed, not kept.
      const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
      const texts = new Map<string, string>();
      for (const f of files) {
        if (!f.fetched || f.kind === 'asset') continue;
        try { texts.set(f.path, decoder.decode(bytesByPath.get(f.path)!)); } catch {
          if (f.path === 'SKILL.md') throw new ImportFail('invalid_skill', 'SKILL.md is not valid UTF-8', { reason: 'not_utf8' });
          f.fetched = false; f.skippedReason = 'not_text'; f.kind = 'skipped'; bytesByPath.delete(f.path);
        }
      }
      const skillMd = texts.get('SKILL.md')!;
      const fm = parseSkillFrontmatterStrict(skillMd);
      if (!fm.ok) throw new ImportFail('invalid_skill', 'SKILL.md frontmatter rejected', { reason: fm.reason });

      const digest = new Map<string, string>();
      for (const [p, b] of bytesByPath) digest.set(p, sha256(b));
      const contentHash = contentHashOf(files, digest);
      const totalBytes = files.reduce((n, f) => n + (f.fetched ? f.size : 0), 0);

      const analysisFiles: AnalysisFile[] = files.map((f) => ({
        path: f.path, size: f.size, kind: f.kind, fetched: f.fetched,
        ...(f.executableUpstream ? { executableUpstream: true } : {}),
        ...(texts.has(f.path) ? { text: texts.get(f.path) } : {})
      }));
      // The folder installed is the frontmatter name, which may not be the skill that was asked for.
      const folderBase = dir ? dir.slice(dir.lastIndexOf('/') + 1) : res.repo;
      const expectedName = target.skill ?? folderBase;
      const nameMismatch = fm.value.name.toLowerCase() === expectedName.toLowerCase() ? null : { expected: expectedName, actual: fm.value.name };
      const risks = analyzeSkillRisks({ frontmatter: fm.value, files: analysisFiles, expectedName, source: { owner: res.owner, repo: res.repo } });
      const collision = collisionFor(fm.value.name, res.owner);

      const skillTreeSha = skillFolderSig(res.entries, dir, res.rootTreeSha);
      if (!SHA_RE.test(skillTreeSha)) throw new ImportFail('internal', 'skill folder has no tree sha');
      const baseName = folderBase;
      const source: SkillImportSource = {
        origin: target.host, owner: res.owner, repo: res.repo, requestedRef: target.ref, skillPath: dir,
        sourceUrl: `https://github.com/${res.owner}/${res.repo}/tree/${res.commitSha}${dir ? `/${encPath(dir)}` : ''}`,
        auditUrl: skillsShPageUrl(res.owner, res.repo, baseName)
      };

      // A window may hold `maxLive` previews and the app a small global ceiling, so one
      // window cannot push another window's preview out.
      const evictOldest = (own: boolean) => {
        const oldest = [...staged.entries()].filter(([, v]) => !own || v.ownerId === ownerId).sort((a, b) => a[1].expiresAt - b[1].expiresAt)[0];
        if (oldest) staged.delete(oldest[0]);
      };
      while ([...staged.values()].filter((v) => v.ownerId === ownerId).length >= maxLive) evictOldest(true);
      while (staged.size >= maxLiveGlobal) evictOldest(false);
      const token = randomBytes(24).toString('hex');
      const expiresAt = env.now() + ttl;
      staged.set(token, {
        ownerId, expiresAt, source, resolved: { owner: res.owner, repo: res.repo, commitSha: res.commitSha },
        skillTreeSha, files, contentHash, frontmatterName: fm.value.name, totalBytes,
        hasScripts: risks.some((r) => r.id === 'scripts')
      });
      return {
        ok: true, token, expiresAt, source, commitSha: res.commitSha, skillTreeSha,
        files: files.map(({ repoPath: _r, blobSha: _b, mode: _m, ...info }) => info),
        totalBytes,
        skillMdText: skillMd.slice(0, SKILL_MD_PREVIEW_CHARS),
        skillMdTruncated: skillMd.length > SKILL_MD_PREVIEW_CHARS,
        skillMdTotalChars: skillMd.length,
        nameMismatch,
        frontmatter: { name: fm.value.name, description: fm.value.description, allowedTools: fm.value.allowedTools },
        risks, collision, installName: fm.value.name, contentHash
      };
    } catch (e) {
      return failure(e);
    } finally {
      dl.done();
    }
  }

  async function install(tokenIn: unknown, ownerId: number, opts?: { asName?: string }): Promise<SkillImportInstalled | SkillImportFailure> {
    sweep();
    const token = typeof tokenIn === 'string' ? tokenIn : '';
    const st = staged.get(token);
    if (!st || st.ownerId !== ownerId) return { ok: false, code: 'expired', message: 'preview expired or unknown' };
    const name = opts?.asName ?? st.frontmatterName;
    if (!IMPORT_NAME_RE.test(name)) return { ok: false, code: 'invalid_skill', message: 'name rejected', detail: { reason: 'name_invalid' } };
    return locked(async () => {
      const dl = makeDeadline(env.totalTimeoutMs ?? 60_000);
      let dest = '';
      let placed = false;
      try {
        if (readLedger(env.ledgerPath).unreadable) throw new ImportFail('internal', 'the import ledger cannot be read');
        const collision = collisionFor(name, st.resolved.owner);
        if (collision.kind !== 'none') {
          // Recoverable: the token stays so the person can pick another name.
          return { ok: false as const, code: 'collision' as const, message: 'name is taken', detail: { kind: collision.kind, suggestions: collision.suggestions } };
        }
        // Re-download the pinned bytes and demand the exact previewed content.
        const bytes = new Map<string, Uint8Array>();
        await pool(st.files.filter((f) => f.fetched), FETCH_CONCURRENCY, async (f) => {
          bytes.set(f.path, await fetchRaw(env, dl, st.resolved, f, new ImportFail('changed', 'content changed since the preview', { path: f.path })));
        });
        const digest = new Map<string, string>();
        for (const [p, b] of bytes) digest.set(p, sha256(b));
        if (contentHashOf(st.files, digest) !== st.contentHash) throw new ImportFail('changed', 'content changed since the preview');

        const renamed = name !== st.frontmatterName;
        if (renamed) {
          const original = new TextDecoder().decode(bytes.get('SKILL.md')!);
          const md = renameSkillFrontmatterName(original, name);
          // The rewritten file must still parse, carry exactly the new name, and keep its description.
          const before = parseSkillFrontmatterStrict(original);
          const after = md === null ? null : parseSkillFrontmatterStrict(md);
          if (md === null || !before.ok || !after || !after.ok || after.value.name !== name || after.value.description !== before.value.description) {
            throw new ImportFail('invalid_skill', 'could not rename the skill', { reason: 'rename_failed' });
          }
          bytes.set('SKILL.md', Buffer.from(md, 'utf8'));
        }
        const installedHash = folderHashOf([...bytes.entries()].map(([path, data]) => ({ path, size: data.length, digest: sha256(data) })));

        dest = writeSkillFolder(env.skillsRoot, name, [...bytes.entries()].map(([path, data]) => ({ path, data })));
        placed = true;

        const ledger = readLedger(env.ledgerPath);
        const row: SkillImportRecord = {
          id: name, upstreamName: st.frontmatterName, renamed, origin: st.source.origin, sourceUrl: st.source.sourceUrl,
          owner: st.source.owner, repo: st.source.repo, requestedRef: st.source.requestedRef, skillPath: st.source.skillPath,
          commitSha: st.resolved.commitSha, skillTreeSha: st.skillTreeSha, importedAt: new Date(env.now()).toISOString(),
          contentHash: st.contentHash, installedHash, fileCount: bytes.size, totalBytes: st.totalBytes, hasScripts: st.hasScripts
        };
        writeLedger(env.ledgerPath, [...ledger.rows.filter((r) => r.id !== name), row], ledger);
        staged.delete(token);
        return { ok: true as const, name, path: dest, commitSha: st.resolved.commitSha, fileCount: bytes.size };
      } catch (e) {
        if (placed && dest) { try { rmSync(dest, { recursive: true, force: true }); } catch { /* best effort */ } }
        // A refused install is over (a fresh preview is the way back); a network
        // hiccup or rate limit leaves the preview alive for a retry.
        const transient = e instanceof ImportFail && (e.code === 'offline' || e.code === 'rate_limited');
        if (!transient) staged.delete(token);
        return failure(e);
      } finally {
        dl.done();
      }
    });
  }

  function cancel(tokenIn: unknown, ownerId: number): void {
    const st = typeof tokenIn === 'string' ? staged.get(tokenIn) : undefined;
    if (st && st.ownerId === ownerId) staged.delete(tokenIn as string);
  }

  function list(): SkillImportListed[] {
    return readLedger(env.ledgerPath).rows.map((r) => ({ ...r, present: existsSync(join(env.skillsRoot, r.id)) }));
  }

  async function checkUpdate(nameIn: unknown): Promise<SkillImportUpdateCheck | SkillImportFailure> {
    const dl = makeDeadline(env.totalTimeoutMs ?? 60_000);
    try {
      const name = typeof nameIn === 'string' ? nameIn : '';
      const row = IMPORT_NAME_RE.test(name) ? readLedger(env.ledgerPath).rows.find((r) => r.id === name) : undefined;
      if (!row) throw new ImportFail('not_found', 'not an imported skill');
      const res = await resolveRepo(env, dl, row.owner, row.repo, row.requestedRef);
      if (res.commitSha === row.commitSha) return { ok: true, state: 'current', pinnedSha: row.commitSha, headSha: res.commitSha };
      // HEAD moved. Only a change inside the skill folder counts as a new version.
      if (res.truncated) {
        await discoverTruncated(env, dl, res, { skill: null, path: row.skillPath || null });
        await completeTruncated(env, dl, res, row.skillPath);
      }
      const dirSha = skillFolderSig(res.entries, row.skillPath, res.rootTreeSha);
      if (!dirSha || !res.entries.some((e) => e.type === 'blob' && e.path === (row.skillPath ? `${row.skillPath}/SKILL.md` : 'SKILL.md'))) {
        return { ok: true, state: 'removed_upstream', pinnedSha: row.commitSha, headSha: res.commitSha };
      }
      return { ok: true, state: dirSha === row.skillTreeSha ? 'current' : 'newer', pinnedSha: row.commitSha, headSha: res.commitSha };
    } catch (e) {
      return failure(e);
    } finally {
      dl.done();
    }
  }

  function remove(nameIn: unknown, opts?: { force?: boolean; keepFolder?: boolean }): Promise<{ ok: true; removedFolder: boolean } | SkillImportFailure> {
    return locked(async () => {
      try {
        const name = typeof nameIn === 'string' ? nameIn : '';
        const ledger = readLedger(env.ledgerPath);
        const row = IMPORT_NAME_RE.test(name) ? ledger.rows.find((r) => r.id === name) : undefined;
        if (!row) throw new ImportFail('not_found', 'not an imported skill');
        // Forgetting the row must be possible before the folder is deleted.
        if (ledger.unreadable) throw new ImportFail('internal', 'the import ledger cannot be read');
        const root = resolve(env.skillsRoot);
        const target = resolve(root, row.id);
        if (!target.startsWith(root + sep)) throw new ImportFail('unsafe_path', 'outside the skills folder');
        let removedFolder = false;
        let ledgerState: { corrupt: boolean; unreadable: boolean } = ledger;
        let st: ReturnType<typeof lstatSync> | null = null;
        try { st = lstatSync(target); } catch { st = null; }
        if (st) {
          if (st.isSymbolicLink() || !st.isDirectory()) throw new ImportFail('unsafe_path', 'not a plain folder');
          if (!opts?.keepFolder) {
            // The row only proves a skill with this name was imported once. Delete the folder
            // only while it still holds exactly what was written; anything else is the
            // person's own work and needs an explicit confirmation (force).
            const same = row.installedHash !== undefined && diskHashOf(target) === row.installedHash;
            if (!same && !opts?.force) throw new ImportFail('modified', 'folder differs from what was imported', { reason: row.installedHash === undefined ? 'unverifiable' : 'changed' });
            // Prove the ledger can be written before anything is deleted: a corrupt ledger is set
            // aside and rewritten with the rows this build reads (this one included). If that
            // fails the call fails here, with the folder and the ledger exactly as they were.
            writeLedger(env.ledgerPath, ledger.rows, ledger);
            ledgerState = { corrupt: false, unreadable: false };
            rmSync(target, { recursive: true, force: true });
            removedFolder = true;
          }
        }
        writeLedger(env.ledgerPath, ledger.rows.filter((r) => r.id !== row.id), ledgerState);
        return { ok: true as const, removedFolder };
      } catch (e) {
        return failure(e);
      }
    });
  }

  function dropOwner(ownerId: number): void {
    for (const [k, v] of staged) if (v.ownerId === ownerId) staged.delete(k);
  }

  return { preview, install, cancel, list, checkUpdate, remove, dropOwner };
}

// ---- folder hashing ------------------------------------------------------------

/** sha256 over sorted `path size digest` lines. Same format for written bytes and for the disk. */
function folderHashOf(files: Array<{ path: string; size: number; digest: string }>): string {
  const h = createHash('sha256');
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) h.update(`${f.path}\n${f.size}\n${f.digest}\n`);
  return h.digest('hex');
}

/** Hash what is on disk under `dir`. Symlinks, special files or unreadable entries make it a hash that never matches. */
function diskHashOf(dir: string): string {
  const files: Array<{ path: string; size: number; digest: string }> = [];
  const walk = (abs: string, rel: string): void => {
    for (const name of readdirSync(abs)) {
      const a = join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(a);
      if (st.isDirectory()) walk(a, r);
      else if (st.isFile()) { const b = readFileSync(a); files.push({ path: r, size: b.length, digest: sha256(b) }); }
      else throw new Error('not a plain file');
    }
  };
  try { walk(dir, ''); } catch { return 'unreadable'; }
  return folderHashOf(files);
}

// ---- writing -----------------------------------------------------------------

/** Stage the folder next to its destination, verify what hit the disk, then
 *  rename it into place whole. Files 0644, folders 0755, nothing executable. */
function writeSkillFolder(root: string, name: string, files: Array<{ path: string; data: Uint8Array }>): string {
  const rootAbs = resolve(root);
  mkdirSync(rootAbs, { recursive: true });
  const staging = join(rootAbs, '.installing');
  mkdirSync(staging, { recursive: true });
  const tmp = join(staging, `${name}-${randomBytes(6).toString('hex')}`);
  const dest = join(rootAbs, name);
  try {
    mkdirSync(tmp, { mode: 0o755 });
    chmodSync(tmp, 0o755);
    const dirs = new Set<string>();
    for (const f of files) {
      if (!isSafeRelativePath(f.path)) throw new ImportFail('unsafe_path', 'unsafe path', { path: shown(f.path) });
      const full = resolve(tmp, f.path);
      if (!full.startsWith(tmp + sep)) throw new ImportFail('unsafe_path', 'path escapes the folder', { path: shown(f.path) });
      const parent = dirname(full);
      if (!dirs.has(parent)) {
        mkdirSync(parent, { recursive: true, mode: 0o755 });
        for (let d = parent; d !== tmp && d.startsWith(tmp + sep); d = dirname(d)) dirs.add(d);
      }
      writeFileSync(full, f.data, { flag: 'wx', mode: 0o644 });
      chmodSync(full, 0o644);
    }
    for (const d of dirs) chmodSync(d, 0o755);
    for (const f of files) {
      if (sha256(readFileSync(join(tmp, f.path))) !== sha256(f.data)) throw new ImportFail('internal', 'written file does not match', { path: f.path });
    }
    let taken = true;
    try { lstatSync(dest); } catch { taken = false; }
    if (taken) throw new ImportFail('collision', 'name is taken', { kind: 'exists', suggestions: [] });
    renameSync(tmp, dest);
    return dest;
  } catch (e) {
    try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
    throw e;
  } finally {
    try { rmdirSync(staging); } catch { /* not empty or gone */ }
  }
}
