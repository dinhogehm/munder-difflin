/**
 * Address parsing for "import a skill from skills.sh / GitHub".
 *
 * skills.sh is only a directory: every skill there lives in a GitHub repo, and
 * GitHub is the source of truth the importer reads. So this parser turns
 * whatever the person pasted into a (owner, repo, skill?, ref?, path?) target
 * and nothing else. It is pure: no network, no filesystem.
 *
 * Accepted shapes:
 *   https://skills.sh/<owner>/<repo>/<skill>
 *   https://skills.sh/<owner>/<repo>                 (skill chosen later)
 *   https://github.com/<owner>/<repo>[/tree/<ref>/<path>]
 *   https://github.com/<owner>/<repo>/blob/<ref>/<path>/SKILL.md
 *   <owner>/<repo>
 *   any of the above + `--skill <name>` (the `npx skills add` form) or `#<name>`
 *
 * Strict by design: https only, two hosts, no credentials, no port, tight
 * charsets per segment. Anything else is refused, never "best effort" fetched.
 * Packs (skills.sh/p/<id>) are recognised only to say they are not supported.
 */

export type SkillImportHost = 'skills.sh' | 'github.com';

export interface SkillImportTarget {
  /** The host the person pasted (decides the provenance label). */
  host: SkillImportHost;
  owner: string;
  repo: string;
  /** Skill folder name to look for; null = "the only skill in the repo/path". */
  skill: string | null;
  /** Branch, tag or commit from a github.com /tree/ URL; null = default branch. */
  ref: string | null;
  /** Directory inside the repo from a /tree/ or /blob/ URL; null = search. */
  path: string | null;
}

export type SkillImportParseReason =
  | 'empty' | 'too_long' | 'bad_chars' | 'scheme' | 'host_not_allowed' | 'credentials' | 'port'
  | 'bad_owner' | 'bad_repo' | 'bad_skill' | 'bad_ref' | 'bad_path' | 'unrecognized' | 'conflict' | 'pack';

export type SkillImportParse =
  | { ok: true; target: SkillImportTarget }
  | { ok: false; code: 'invalid_address' | 'pack_unsupported'; reason: SkillImportParseReason };

export const SKILL_IMPORT_ADDRESS_MAX = 2048;
/** GitHub logins: alphanumerics and single hyphens, at most 39 characters. */
export const OWNER_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
export const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
export const SKILL_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PATH_SEGMENT_RE = /^[A-Za-z0-9._-]{1,100}$/;
const REF_RE = /^[A-Za-z0-9._\/-]{1,200}$/;
const MAX_PATH_DEPTH = 8;
/** skills.sh routes that are not owners (and, for api/search, that robots.txt disallows). */
const SKILLS_SH_RESERVED = new Set(['api', 'search', 'p']);

const ALLOWED_HOSTS: Record<string, SkillImportHost> = {
  'skills.sh': 'skills.sh',
  'www.skills.sh': 'skills.sh',
  'github.com': 'github.com',
  'www.github.com': 'github.com'
};

const fail = (reason: SkillImportParseReason, code: 'invalid_address' | 'pack_unsupported' = 'invalid_address'): SkillImportParse =>
  ({ ok: false, code, reason });

function isDotOnly(s: string): boolean { return s === '.' || s === '..'; }
export function isValidOwner(s: string): boolean { return OWNER_RE.test(s); }
export function isValidRepo(s: string): boolean { return REPO_RE.test(s) && !isDotOnly(s) && !s.includes('..'); }
export function isValidSkillSegment(s: string): boolean { return SKILL_SEGMENT_RE.test(s) && !s.includes('..'); }
export function isValidRef(s: string): boolean {
  return REF_RE.test(s) && !s.includes('..') && !s.startsWith('/') && !s.endsWith('/') && !s.includes('//')
    && !s.startsWith('-') && !s.endsWith('.lock');
}
export function isValidRepoPath(s: string): boolean {
  const segs = s.split('/');
  return segs.length >= 1 && segs.length <= MAX_PATH_DEPTH && segs.every((x) => PATH_SEGMENT_RE.test(x) && !isDotOnly(x));
}

function decodeSegments(pathname: string): string[] | null {
  const raw = pathname.split('/');
  raw.shift(); // leading ''
  if (raw.length && raw[raw.length - 1] === '') raw.pop(); // one trailing slash
  const out: string[] = [];
  for (const r of raw) {
    if (r === '') return null; // "//" inside the path
    let d: string;
    try { d = decodeURIComponent(r); } catch { return null; }
    if (d.includes('/') || d.includes('\\') || d.includes('%')) return null;
    out.push(d);
  }
  return out;
}

/** The public skills.sh page for a skill, built only from validated parts. A link
 *  for the person to open; the app never fetches it. */
export function skillsShPageUrl(owner: string, repo: string, skill: string): string | null {
  if (!isValidOwner(owner) || !isValidRepo(repo) || !isValidSkillSegment(skill)) return null;
  return `https://skills.sh/${owner}/${repo}/${skill}`;
}

export function parseSkillImportAddress(input: unknown): SkillImportParse {
  if (typeof input !== 'string') return fail('empty');
  let s = input.trim();
  if (!s) return fail('empty');
  if (s.length > SKILL_IMPORT_ADDRESS_MAX) return fail('too_long');
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f-\u009f​-‏‪-‮⁠-⁯﻿]/.test(s)) return fail('bad_chars');

  // The copy-paste form of the install command: only the address part matters.
  s = s.replace(/^npx\s+skills(?:@[A-Za-z0-9._-]+)?\s+add\s+/i, '');

  // `--skill <name>` / `--skill=<name>`
  let flagSkill: string | null = null;
  const flagRe = /(?:^|\s)--skill(?:=|\s+)(?:"([^"\s]*)"|'([^'\s]*)'|(\S+))/;
  const fm = flagRe.exec(s);
  if (fm) {
    flagSkill = fm[1] ?? fm[2] ?? fm[3] ?? '';
    s = (s.slice(0, fm.index) + ' ' + s.slice(fm.index + fm[0].length)).trim();
  }
  if (/\s/.test(s)) return fail('unrecognized'); // one address token only; unknown flags land here

  // `#<skill>` fragment
  let fragSkill: string | null = null;
  const hash = s.indexOf('#');
  if (hash >= 0) { fragSkill = s.slice(hash + 1); s = s.slice(0, hash); }
  if (!s) return fail('unrecognized');

  // The `#<skill>` fragment only means a skill on a bare owner/repo or a
  // github.com repo/tree URL. On a skills.sh page or a github blob URL it is a
  // page anchor (`#L10`, `#section`) and is ignored.
  const pickSkill = (useFragment: boolean): { skill: string | null } | { err: SkillImportParse } => {
    let picked: string | null = null;
    for (const cand of [flagSkill, useFragment ? fragSkill : null]) {
      if (cand === null) continue;
      let c = cand;
      try { c = decodeURIComponent(cand); } catch { return { err: fail('bad_skill') }; }
      if (!isValidSkillSegment(c)) return { err: fail('bad_skill') };
      if (picked !== null && picked !== c) return { err: fail('conflict') };
      picked = c;
    }
    return { skill: picked };
  };
  let skill: string | null = null;

  // Bare `owner/repo`
  if (!/^[A-Za-z][A-Za-z0-9+.-]*:/.test(s)) {
    const bare = /^(?:www\.)?(skills\.sh|github\.com)\//i.exec(s);
    if (!bare) {
      const parts = s.split('/');
      if (parts.length !== 2) return fail('unrecognized');
      const [owner, repoRaw] = parts;
      const repo = repoRaw.replace(/\.git$/i, '');
      if (!isValidOwner(owner)) return fail('bad_owner');
      if (!isValidRepo(repo)) return fail('bad_repo');
      const bareSkill = pickSkill(true);
      if ('err' in bareSkill) return bareSkill.err;
      return { ok: true, target: { host: 'github.com', owner, repo, skill: bareSkill.skill, ref: null, path: null } };
    }
    s = `https://${s}`;
  }

  let url: URL;
  try { url = new URL(s); } catch { return fail('unrecognized'); }
  if (url.protocol !== 'https:') return fail('scheme');
  if (url.username || url.password) return fail('credentials');
  if (url.port) return fail('port');
  const host = ALLOWED_HOSTS[url.hostname.toLowerCase()];
  if (!host) return fail('host_not_allowed');
  const segs = decodeSegments(url.pathname);
  if (!segs || segs.length < 2) return fail('unrecognized');

  if (host === 'skills.sh') {
    if (segs[0] === 'p') return fail('pack', 'pack_unsupported');
    if (SKILLS_SH_RESERVED.has(segs[0].toLowerCase())) return fail('bad_owner');
    if (segs.length > 3) return fail('unrecognized');
    const shSkill = pickSkill(false);
    if ('err' in shSkill) return shSkill.err;
    skill = shSkill.skill;
    const [owner, repo, pageSkill] = segs;
    if (!isValidOwner(owner)) return fail('bad_owner');
    if (!isValidRepo(repo)) return fail('bad_repo');
    if (pageSkill !== undefined) {
      if (!isValidSkillSegment(pageSkill)) return fail('bad_skill');
      if (skill !== null && skill !== pageSkill) return fail('conflict');
      skill = pageSkill;
    }
    return { ok: true, target: { host, owner, repo, skill, ref: null, path: null } };
  }

  // github.com
  const owner = segs[0];
  const repo = segs[1].replace(/\.git$/i, '');
  if (!isValidOwner(owner)) return fail('bad_owner');
  if (!isValidRepo(repo)) return fail('bad_repo');
  const ghSkill = pickSkill(segs[2] !== 'blob');
  if ('err' in ghSkill) return ghSkill.err;
  skill = ghSkill.skill;
  if (segs.length === 2) return { ok: true, target: { host, owner, repo, skill, ref: null, path: null } };
  const kind = segs[2];
  if ((kind !== 'tree' && kind !== 'blob') || segs.length < 4) return fail('unrecognized');
  const ref = segs[3];
  if (!isValidRef(ref)) return fail('bad_ref');
  let rest = segs.slice(4);
  if (kind === 'blob') {
    // .../blob/<ref>/<dir>/SKILL.md names the folder; any other file is not a skill address.
    if (rest.length === 0 || rest[rest.length - 1] !== 'SKILL.md') return fail('unrecognized');
    rest = rest.slice(0, -1);
  }
  let path: string | null = null;
  if (rest.length) {
    path = rest.join('/');
    if (!isValidRepoPath(path)) return fail('bad_path');
  }
  return { ok: true, target: { host, owner, repo, skill, ref, path } };
}
