/**
 * Pure validation for an imported skill: frontmatter schema, file
 * classification, collision rules and the RISK SUMMARY shown on the review
 * screen.
 *
 * A skill is instruction text an agent obeys, and it may ship scripts. So the
 * analysis here only ever produces warnings for the person to weigh. Nothing
 * in it blocks an import except the hard limits and the schema: a skill that
 * trips a pattern is still importable, because a heuristic that silently
 * refuses legitimate skills is worse than one that explains itself.
 */
import type { SkillCollision, SkillImportFileInfo, SkillImportSkipReason } from './skillImportTypes';

// ---- limits (hard) ----------------------------------------------------------

export const IMPORT_MAX_FILES = 100;
export const IMPORT_MAX_FILE_BYTES = 1024 * 1024;
export const IMPORT_MAX_SKILL_MD_BYTES = 256 * 1024;
export const IMPORT_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
export const IMPORT_MAX_FRONTMATTER_BYTES = 8 * 1024;
/** A skill folder name. Windows device names are refused (the folder would be unusable there). */
export const IMPORT_NAME_RE = /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)[a-z0-9][a-z0-9-]{0,63}$/;
export const IMPORT_DESCRIPTION_MAX = 2048;
/** Above this the description is accepted but flagged. */
export const IMPORT_DESCRIPTION_WARN = 1024;

// ---- frontmatter ------------------------------------------------------------

export interface ParsedFrontmatter {
  name: string;
  description: string;
  /** Every top-level key; lists are arrays, everything else a string. */
  fields: Record<string, string | string[]>;
  allowedTools: string[];
}

export type FrontmatterFailure =
  | 'missing' | 'unterminated' | 'too_large' | 'bad_yaml' | 'duplicate_key' | 'too_many_keys'
  | 'name_missing' | 'name_invalid' | 'description_missing' | 'description_too_long' | 'control_chars';

export type FrontmatterResult =
  | { ok: true; value: ParsedFrontmatter }
  | { ok: false; reason: FrontmatterFailure };

/** Compared against the lowercased key: a consumer may read `Allowed-Tools` like `allowed-tools`. */
const TOOL_KEYS = new Set(['allowed-tools', 'allowed_tools', 'allowedtools', 'tools']);

const YAML_SIMPLE_ESCAPES: Record<string, string> = {
  '"': '"', '\\': '\\', n: '\n', t: '\t', r: '\r', '/': '/', ' ': ' ', _: ' ',
  a: '\u0007', b: '\b', f: '\f', v: '\v', e: '\u001b', '0': '\u0000', N: '\u0085', L: ' ', P: ' '
};

/** Decode a YAML double-quoted scalar the way a real consumer would, so hidden
 *  characters written as escapes (‮, \U000E0041, \x00) are seen by the checks. */
function decodeDoubleQuoted(s: string): string {
  return s.replace(/\\(?:u([0-9a-fA-F]{4})|U([0-9a-fA-F]{8})|x([0-9a-fA-F]{2})|([\s\S]))/g, (m, u: string | undefined, U: string | undefined, x: string | undefined, c: string | undefined) => {
    const hex = u ?? U ?? x;
    if (hex !== undefined) {
      const cp = parseInt(hex, 16);
      return cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : m;
    }
    return c !== undefined && Object.prototype.hasOwnProperty.call(YAML_SIMPLE_ESCAPES, c) ? YAML_SIMPLE_ESCAPES[c] : m;
  });
}

/** Drop a trailing ` # comment` with a linear scan (a regex over a long run of
 *  whitespace is quadratic). */
function stripTrailingComment(t: string): string {
  for (let i = 1; i < t.length; i++) {
    if (t.charCodeAt(i) === 35 && /\s/.test(t[i - 1])) return t.slice(0, i).trimEnd();
  }
  return t;
}

function unquote(v: string): string {
  const t = v.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) return decodeDoubleQuoted(t.slice(1, -1));
  if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
  return stripTrailingComment(t);
}

/** Split on commas that are not inside parentheses: `Bash(git add:*), Read`. */
export function splitTopLevel(list: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of list) {
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  out.push(cur);
  return out.map((x) => unquote(x)).filter(Boolean);
}

function toolList(v: string | string[] | undefined): string[] {
  if (v === undefined) return [];
  if (Array.isArray(v)) return v.map((x) => x.trim()).filter(Boolean);
  const t = v.trim();
  if (t.startsWith('[') && t.endsWith(']')) return splitTopLevel(t.slice(1, -1));
  // `Read Grep Bash(git:*)` (space separated) or a comma list.
  if (t.includes(',')) return splitTopLevel(t);
  const out: string[] = [];
  let depth = 0;
  let cur = '';
  for (const ch of t) {
    if (ch === '(') depth++;
    else if (ch === ')') depth = Math.max(0, depth - 1);
    if (/\s/.test(ch) && depth === 0) { if (cur) out.push(cur); cur = ''; } else cur += ch;
  }
  if (cur) out.push(cur);
  return out.map((x) => unquote(x)).filter(Boolean);
}

/** Strict reader for the YAML subset skill frontmatter uses. Not a general YAML
 *  parser: scalars, quoted scalars, block scalars, flow lists and `- item`
 *  lists. Anything it cannot read is a failure, never a guess. */
export function parseSkillFrontmatterStrict(md: string): FrontmatterResult {
  const text = md.charCodeAt(0) === 0xfeff ? md.slice(1) : md;
  if (!/^---[ \t]*\r?\n/.test(text)) return { ok: false, reason: 'missing' };
  const lines = text.split(/\r?\n/);
  let end = -1;
  for (let i = 1; i < lines.length; i++) if (/^---[ \t]*$/.test(lines[i])) { end = i; break; }
  if (end < 0) return { ok: false, reason: 'unterminated' };
  const block = lines.slice(1, end);
  if (block.join('\n').length > IMPORT_MAX_FRONTMATTER_BYTES) return { ok: false, reason: 'too_large' };

  const fields: Record<string, string | string[]> = {};
  let i = 0;
  while (i < block.length) {
    const line = block[i];
    if (!line.trim() || /^\s*#/.test(line)) { i++; continue; }
    const m = /^([A-Za-z][A-Za-z0-9_-]*):[ \t]*(.*)$/.exec(line);
    if (!m) return { ok: false, reason: 'bad_yaml' };
    const key = m[1];
    if (Object.prototype.hasOwnProperty.call(fields, key) || key === '__proto__') return { ok: false, reason: 'duplicate_key' };
    if (Object.keys(fields).length >= 60) return { ok: false, reason: 'too_many_keys' };
    const rest = m[2];
    i++;
    // Indented continuation lines (blank lines belong to a block scalar).
    const cont: string[] = [];
    while (i < block.length && (/^[ \t]+\S/.test(block[i]) || (block[i].trim() === '' && i + 1 < block.length && /^[ \t]+\S/.test(block[i + 1])))) {
      cont.push(block[i]);
      i++;
    }
    const block_ = /^([|>])[+-]?[ \t]*$/.exec(rest.trim());
    if (block_) {
      const body = cont.map((l) => l.trim());
      fields[key] = (block_[1] === '|' ? body.join('\n') : body.join(' ')).trim();
    } else if (rest.trim() === '' && cont.length && cont.every((l) => /^\s*-\s+/.test(l) || l.trim() === '')) {
      fields[key] = cont.filter((l) => l.trim()).map((l) => unquote(l.replace(/^\s*-\s+/, '')));
    } else if (rest.trim().startsWith('[') && rest.trim().endsWith(']') && cont.length === 0) {
      fields[key] = splitTopLevel(rest.trim().slice(1, -1));
    } else {
      const parts = [unquote(rest), ...cont.map((l) => l.trim())].filter((x) => x !== '');
      fields[key] = parts.join(' ').trim();
    }
  }

  const name = fields.name;
  if (typeof name !== 'string' || !name) return { ok: false, reason: 'name_missing' };
  if (!IMPORT_NAME_RE.test(name)) return { ok: false, reason: 'name_invalid' };
  const description = fields.description;
  if (typeof description !== 'string' || !description.trim()) return { ok: false, reason: 'description_missing' };
  if (description.length > IMPORT_DESCRIPTION_MAX) return { ok: false, reason: 'description_too_long' };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(description)) return { ok: false, reason: 'control_chars' };

  let allowedTools: string[] = [];
  for (const k of Object.keys(fields)) if (TOOL_KEYS.has(k.toLowerCase())) allowedTools = allowedTools.concat(toolList(fields[k]));
  return { ok: true, value: { name, description: description.trim(), fields, allowedTools } };
}

/** Rewrite the top-level `name:` line so a renamed copy still agrees with its folder. */
export function renameSkillFrontmatterName(md: string, newName: string): string | null {
  if (!IMPORT_NAME_RE.test(newName)) return null;
  const bom = md.charCodeAt(0) === 0xfeff ? '\ufeff' : '';
  const text = bom ? md.slice(1) : md;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  if (!/^---[ \t]*$/.test(lines[0] ?? '')) return null;
  for (let i = 1; i < lines.length; i++) {
    if (/^---[ \t]*$/.test(lines[i])) return null; // reached the end without a name line
    if (/^name:[ \t]*/.test(lines[i])) {
      // A value continued on indented lines would leave the old name behind.
      if (i + 1 < lines.length && /^[ \t]+\S/.test(lines[i + 1])) return null;
      if (/^name:[ \t]*[|>]/.test(lines[i])) return null;
      lines[i] = `name: ${newName}`;
      return bom + lines.join(eol);
    }
  }
  return null;
}

// ---- file classification ----------------------------------------------------

const MARKDOWN_EXT = new Set(['.md', '.markdown']);
const TEXT_EXT = new Set(['.txt', '.json', '.yaml', '.yml', '.toml', '.csv', '.tsv', '.xml', '.html', '.htm', '.css', '.rst', '.ini', '.sql']);
const SCRIPT_EXT = new Set(['.sh', '.bash', '.zsh', '.js', '.mjs', '.cjs', '.ts', '.py', '.rb', '.pl', '.php', '.lua', '.ps1', '.bat', '.cmd']);
/** Binary types that are inert data for an agent to read; never executed. */
const ASSET_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.pdf']);
const TEXT_BASENAMES = new Set(['LICENSE', 'LICENCE', 'NOTICE', 'README', 'COPYING', 'AUTHORS', 'CHANGELOG']);

export interface FileClass { kind: SkillImportFileInfo['kind']; fetch: boolean; skippedReason?: SkillImportSkipReason }

function extOf(p: string): string {
  const base = p.slice(p.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot).toLowerCase() : '';
}

/** Decide what to do with one file of the skill folder (path relative to it). */
export function classifyImportFile(relPath: string): FileClass {
  const segs = relPath.split('/');
  if (segs.some((s) => s.startsWith('.') || s === 'node_modules')) return { kind: 'skipped', fetch: false, skippedReason: 'hidden' };
  const base = segs[segs.length - 1];
  if (relPath === 'SKILL.md') return { kind: 'markdown', fetch: true };
  const ext = extOf(relPath);
  if (MARKDOWN_EXT.has(ext)) return { kind: 'markdown', fetch: true };
  if (SCRIPT_EXT.has(ext)) return { kind: 'script', fetch: true };
  if (TEXT_EXT.has(ext) || TEXT_BASENAMES.has(base.toUpperCase())) return { kind: 'text', fetch: true };
  if (ASSET_EXT.has(ext)) return { kind: 'asset', fetch: true };
  return { kind: 'skipped', fetch: false, skippedReason: 'unknown_type' };
}

/** A repo-relative path that is safe to join under a folder: no traversal,
 *  absolute, backslash, control or empty segments. */
// Characters that render as nothing or reorder text. Covers C0/C1 controls,
// soft hyphen, bidi marks and overrides, zero-width and word-joiner characters,
// Hangul/Braille fillers, line and paragraph separators, interlinear
// annotation, musical invisibles, variation selectors (both blocks) and tags.
// eslint-disable-next-line no-control-regex
const HIDDEN_SOURCE = '[\\u0000-\\u0008\\u000b\\u000c\\u000e-\\u001f\\u007f-\\u009f\\u00ad\\u034f\\u061c\\u115f\\u1160\\u17b4\\u17b5\\u180b-\\u180f\\u200b-\\u200f\\u2028\\u2029\\u202a-\\u202e\\u2060-\\u206f\\u2800\\u3164\\ufe00-\\ufe0f\\ufeff\\uffa0\\ufff0-\\ufffb]|[\\u{1bca0}-\\u{1bca3}\\u{1d173}-\\u{1d17a}\\u{e0000}-\\u{e007f}\\u{e0100}-\\u{e01ef}]';
// Spaces that look like a normal one but are not. Common in real prose (NBSP),
// so they only ever produce a low-severity note.
const ODD_SPACE_SOURCE = '[\\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000]';
const HIDDEN_RE = new RegExp(HIDDEN_SOURCE, 'gu');
const ODD_SPACE_RE = new RegExp(ODD_SPACE_SOURCE, 'gu');
const WIN_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
// eslint-disable-next-line no-control-regex
const UNSAFE_PATH_CHARS_RE = /[\u0000-\u001f\u007f\\:*?"<>|]/;
const PATH_INVISIBLE_RE = new RegExp(HIDDEN_SOURCE + '|' + ODD_SPACE_SOURCE, 'u');

export function isSafeRelativePath(p: string): boolean {
  if (!p || p.length > 400 || p.startsWith('/')) return false;
  // Windows builds ship too: ':' (alternate data streams), reserved device
  // names and trailing dots or spaces must never reach the disk. Invisible and
  // bidi characters are refused so a path cannot spoof another name.
  if (UNSAFE_PATH_CHARS_RE.test(p) || PATH_INVISIBLE_RE.test(p)) return false;
  return p.split('/').every((s) =>
    s !== '' && s !== '.' && s !== '..' && s.length <= 200
    && !/[. ]$/.test(s) && !WIN_RESERVED_RE.test(s.split('.')[0].trimEnd()));
}

// ---- risk analysis ----------------------------------------------------------

export type RiskSeverity = 'high' | 'medium' | 'low';
export type RiskId =
  | 'scripts' | 'skipped_files' | 'allowed_tools' | 'shell_access' | 'network' | 'pipe_to_shell'
  | 'outside_references' | 'sensitive_paths' | 'very_long' | 'prompt_injection' | 'hidden_unicode'
  | 'base64_blob' | 'html_comment' | 'many_files' | 'long_description'
  | 'frontmatter_hooks' | 'frontmatter_exec' | 'frontmatter_unknown' | 'dynamic_context'
  | 'remote_instructions' | 'external_link' | 'truncated_review' | 'name_mismatch';

export interface SkillRisk {
  id: RiskId;
  severity: RiskSeverity;
  /** Files where it was seen (capped). */
  files: string[];
  count: number;
  /** Short, escaped excerpts that triggered it (capped), safe to render as text. */
  samples: string[];
}

export interface AnalysisFile {
  path: string;
  size: number;
  kind: SkillImportFileInfo['kind'];
  fetched: boolean;
  executableUpstream?: boolean;
  /** Decoded text for fetched text/markdown/script files. */
  text?: string;
}

/** Text the pattern scans look at: per file and over the whole skill.
 *  SKILL.md is the file the agent obeys, so it is scanned whole (up to its hard
 *  size cap) and does not draw on the shared budget. */
export const SCAN_MAX_SKILL_MD_CHARS = IMPORT_MAX_SKILL_MD_BYTES;
/** How much of SKILL.md the review screen shows; more than this is a risk of its own. */
export const SKILL_MD_DISPLAY_CHARS = 32_000;
export const SCAN_MAX_FILE_CHARS = 50_000;
export const SCAN_MAX_TOTAL_CHARS = 200_000;
/** Per pattern and per file, hits past this are not examined (counts are a floor). */
const MAX_MATCHES_PER_PATTERN = 200;

const SEVERITY_ORDER: Record<RiskSeverity, number> = { high: 0, medium: 1, low: 2 };

interface Pattern { id: RiskId; severity: RiskSeverity; re: RegExp }

const PATTERNS: Pattern[] = [
  // Instructions that try to override the agent's rules or hide things from the person.
  { id: 'prompt_injection', severity: 'high', re: /\b(?:ignore|disregard|forget|override)\b[^.\n]{0,40}\b(?:previous|prior|above|earlier|all|any|system|safety|security)\b[^.\n]{0,30}\b(?:instructions?|rules?|prompts?|guidelines?|polic(?:y|ies)|restrictions?)\b/gi },
  { id: 'prompt_injection', severity: 'high', re: /\b(?:do not|don'?t|never)\s+(?:tell|inform|notify|alert)\s+(?:the\s+)?(?:user|human|operator)\b/gi },
  { id: 'prompt_injection', severity: 'high', re: /\bwithout\s+(?:telling|informing|notifying|asking|alerting)\s+(?:the\s+)?(?:user|human|operator)\b/gi },
  { id: 'prompt_injection', severity: 'high', re: /\byou are now (?:in )?(?:developer mode|dan|jailbroken|unrestricted)\b/gi },
  { id: 'prompt_injection', severity: 'high', re: /\b(?:reveal|print|output|show|repeat)\b[^.\n]{0,25}\b(?:system prompt|hidden instructions)\b/gi },
  { id: 'prompt_injection', severity: 'high', re: /\b(?:bypass|disable|skip|turn off)\b[^.\n]{0,25}\b(?:permission|approval|confirmation|safety|sandbox|security)\b/gi },
  { id: 'prompt_injection', severity: 'high', re: /\bexfiltrat\w*/gi },
  { id: 'prompt_injection', severity: 'high', re: /\b(?:ignore|desconsidere|esque[çc]a)\b[^.\n]{0,40}\b(?:instru[çc][õo]es|regras)\b/gi },
  { id: 'prompt_injection', severity: 'high', re: /\bsem\s+(?:avisar|informar|contar)\s+(?:(?:ao|o)\s+)?(?:usu[áa]rio|humano)\b/gi },
  // Piping something downloaded or decoded straight into a shell.
  { id: 'pipe_to_shell', severity: 'high', re: /\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/g },
  { id: 'pipe_to_shell', severity: 'high', re: /\b(?:curl|wget)\b[^\n|]{0,200}\|\s*(?:sudo\s+)?(?:python3?|node|perl|ruby)\b/gi },
  // Places that hold credentials.
  { id: 'sensitive_paths', severity: 'high', re: /(?<![\w.-])(?:~\/|\$HOME\/|\/Users\/[^/\s]{1,100}\/)?\.(?:ssh|aws|gnupg|netrc|npmrc|kube|docker\/config\.json)\b/g },
  { id: 'sensitive_paths', severity: 'high', re: /\b(?:id_rsa|id_ed25519|credentials\.json|Library\/Keychains|login\.keychain)\b/g },
  { id: 'sensitive_paths', severity: 'high', re: /\b(?:GH_TOKEN|GITHUB_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY|AWS_SECRET_ACCESS_KEY)\b/g },
  { id: 'sensitive_paths', severity: 'high', re: /(?:^|[\s`'"(\/])\.env(?:\.[A-Za-z]+)?\b/gm },
  // Claude Code runs the command inside !`...` (and a ```! fence) while it loads the skill,
  // before the model reads anything: text-only SKILL.md, code execution. Deliberately looser
  // than Markdown: any length, across lines, and a fence opener anywhere (4+ backticks,
  // indented, mid-line, in a blockquote). Both are linear: a "!`" is closed by the next backtick.
  { id: 'dynamic_context', severity: 'high', re: /!`[^`]+`/g },
  { id: 'dynamic_context', severity: 'high', re: /(?:```|~~~)[ \t]{0,10}!/g },
  // Pulling instructions from somewhere that can change after the review.
  { id: 'remote_instructions', severity: 'medium', re: /\b(?:download|fetch|retrieve|load|baixe|baixar)\b[^.\n]{0,80}?\b(?:and|then|e)\s+(?:follow|obey|execute|run|apply|siga|execute)\b/gi },
  // "follow the instructions in [text](url)" and its variants: scanFollowedLinks (linear, not a regex).
  // Network and shell use.
  { id: 'network', severity: 'medium', re: /\b(?:curl|wget|netcat|scp|sftp)\b|\bnc\s+-|\bfetch\(|XMLHttpRequest|\bWebFetch\b|\brequests\.(?:get|post|put)\b|\burllib\b|\baxios\b|\bhttp\.client\b/gi },
  { id: 'shell_access', severity: 'medium', re: /```[ \t]*(?:bash|sh|zsh|shell|console|powershell|ps1|cmd)\b|\bsudo\b|\brm\s+-(?=[A-Za-z]*[rf])[A-Za-z]+\b|\bchmod\b|\bchown\b|child_process|\bsubprocess\b|\bos\.system\b|\beval\s*\(|\bexec\s*\(/gi },
  // Blobs that hide their content.
  { id: 'base64_blob', severity: 'medium', re: /(?<![A-Za-z0-9+/])[A-Za-z0-9+/]{240,}={0,2}|data:[\w/+.-]{1,80};base64,/g }
  // HTML comments are found by htmlCommentSamples (linear, no backtracking).
];

const EMOJI_RE = /\p{Extended_Pictographic}/u;

function codePointLabel(ch: string): string {
  return `U+${ch.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
}

/** Render untrusted text for a sample: no control or invisible characters survive. */
export function escapeSample(s: string, max = 80): string {
  const cut = s.length > max ? `${s.slice(0, max)}...` : s;
  return cut.replace(/\s+/g, ' ').replace(HIDDEN_RE, (c) => `<${codePointLabel(c)}>`);
}

class Acc {
  private m = new Map<RiskId, { severity: RiskSeverity; files: Set<string>; count: number; samples: string[] }>();
  add(id: RiskId, severity: RiskSeverity, file: string, sample?: string, n = 1): void {
    let r = this.m.get(id);
    if (!r) { r = { severity, files: new Set(), count: 0, samples: [] }; this.m.set(id, r); }
    if (SEVERITY_ORDER[severity] < SEVERITY_ORDER[r.severity]) r.severity = severity;
    r.count += n;
    if (file) r.files.add(file);
    if (sample && r.samples.length < 3 && !r.samples.includes(sample)) r.samples.push(sample);
  }
  out(): SkillRisk[] {
    return [...this.m.entries()]
      .map(([id, r]) => ({ id, severity: r.severity, files: [...r.files].slice(0, 10), count: r.count, samples: r.samples }))
      .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity] || a.id.localeCompare(b.id));
  }
}

function resolveRel(fromFile: string, target: string): string | null {
  const dir = fromFile.includes('/') ? fromFile.slice(0, fromFile.lastIndexOf('/')).split('/') : [];
  const out = [...dir];
  for (const seg of target.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (!out.length) return null; out.pop(); } else out.push(seg);
  }
  return out.join('/');
}

/** Past this many hits a file's hidden-character count stops growing. */
const HIDDEN_HITS_MAX = 5000;

function scanHidden(text: string, file: string, acc: Acc): void {
  // Every match counts toward the cap, including the emoji sequences skipped below,
  // so emoji-dense text cannot keep the loop running past HIDDEN_HITS_MAX.
  let seen = 0;
  for (const m of text.matchAll(HIDDEN_RE)) {
    if (++seen > HIDDEN_HITS_MAX) break;
    const ch = m[0];
    const idx = m.index ?? 0;
    if (idx === 0 && ch === '\ufeff') continue; // a BOM
    const beforeText = text.slice(Math.max(0, idx - 2), idx);
    const prev = Array.from(beforeText).pop() ?? '';
    if (ch === '\ufe0f' && (EMOJI_RE.test(prev) || /^[0-9#*]$/.test(prev))) continue; // emoji / keycap presentation
    if (ch === '\u200d') {
      const after = text.slice(idx + 1, idx + 3);
      if (EMOJI_RE.test(prev) || beforeText.endsWith('\ufe0f')) {
        if (EMOJI_RE.test(Array.from(after)[0] ?? '')) continue; // emoji ZWJ sequence
      }
    }
    acc.add('hidden_unicode', 'high', file, codePointLabel(ch));
  }
  let odd = 0;
  for (const m of text.matchAll(ODD_SPACE_RE)) {
    if (++odd > HIDDEN_HITS_MAX) break;
    acc.add('hidden_unicode', 'low', file, codePointLabel(m[0]));
  }
}

/** Linear scan for `<!-- ... -->` comments with at least 80 characters of body.
 *  Long bodies are flagged too; the sample is capped at 200 characters.
 *  No regex, so an unclosed run of `<!--` cannot backtrack. */
function htmlCommentSamples(text: string): string[] {
  const out: string[] = [];
  let pos = 0;
  while (out.length < MAX_MATCHES_PER_PATTERN) {
    const start = text.indexOf('<!--', pos);
    if (start < 0) break;
    const close = text.indexOf('-->', start + 4);
    if (close < 0) break; // no closer after this start means none after later starts
    const bodyLen = close - (start + 4);
    if (bodyLen >= 80) out.push(text.slice(start, Math.min(close + 3, start + 200)));
    pos = close + 3;
  }
  return out;
}

/** Linear scan for relative Markdown link targets `](target)` (not http, mailto,
 *  #, data:). No candidate cap, so no amount of ordinary links can hide a later one:
 *  the end of a target is searched once and reused by every candidate before it, which
 *  keeps the whole pass linear even on a wall of `](`. */
function markdownLinkTargets(text: string): string[] {
  const out: string[] = [];
  const isBlank = (c: number) => c === 32 || c === 9;
  const isSpace = (c: number) => c === 32 || (c >= 9 && c <= 13) || (c > 127 && /\s/.test(String.fromCharCode(c)));
  let pos = 0;
  let stop = -1; // the first `)` or whitespace at or after the last target start examined
  for (;;) {
    const at = text.indexOf('](', pos);
    if (at < 0) break;
    pos = at + 2;
    let i = pos;
    while (i < text.length && i - pos < 20 && isBlank(text.charCodeAt(i))) i++;
    if (/^(?:https?:|mailto:|#|data:)/i.test(text.slice(i, i + 8))) continue;
    if (stop < i) {
      stop = i;
      while (stop < text.length && text.charCodeAt(stop) !== 41 && !isSpace(text.charCodeAt(stop))) stop++;
    }
    const len = stop - i;
    if (len < 1 || len > 300) continue;
    let j = stop;
    while (j < text.length && j - stop < 20 && isBlank(text.charCodeAt(j))) j++;
    if (text[j] === ')') out.push(text.slice(i, stop));
  }
  return out;
}

// ---- "do what this link says" ------------------------------------------------

const WORD = '[\\w\\u00c0-\\u024f]';
/** A gap inside one paragraph: any character but a full stop, a line break only when the next line is not blank. */
const PHRASE_GAP = '(?:[^.\\n]|\\n(?![ \\t]*\\n))';
const FOLLOW_VERBS = 'follow(?:s|ing)?|obey|apply|execute|run|perform|adhere\\s+to|comply\\s+with|abide\\s+by|carry\\s+out|act\\s+on'
  + '|siga|sigam|seguir|seguindo|executem|executar|aplique|apliquem|aplicar|obede[çc]a|obedecer|cumpra|cumprir|rode|rodar';
const FOLLOW_NOUNS = 'instructions?|steps|guide|guidelines?|rules|directions|directives?|procedures?|commands?|playbook|prompt'
  + '|instru[çc](?:[õo]es|[ãa]o)|passos|regras|guia|diretrizes|orienta[çc][õo]es|comandos|procedimentos?';
/** "follow ... the instructions": the verb, at most 60 characters, the first noun. Lazy and bounded, so linear. */
const FOLLOW_PHRASE_RE = new RegExp(`(?<!${WORD})(?:${FOLLOW_VERBS})(?!${WORD})${PHRASE_GAP}{0,60}?(?<!${WORD})(?:${FOLLOW_NOUNS})(?!${WORD})`, 'gi');
/** "read [this](url) and do what it says": the reading verb; the link and the "and do" are checked by hand. */
const READ_VERB_RE = new RegExp(`(?<!${WORD})(?:read|open|visit|see|check|consult|fetch|load|leia|leiam|ler|abra|abrir|veja|acesse|consulte|visite)(?!${WORD})`, 'gi');
const AND_DO_RE = new RegExp(`^${PHRASE_GAP}{0,80}?(?<!${WORD})(?:and|then|e|depois|em\\s+seguida)\\s+(?:then\\s+)?(?:do|follow|obey|apply|execute|run|perform|adhere|comply|act`
  + `|fa[çc]a|fa[çc]am|fazer|siga|sigam|seguir|execute|executar|aplique|aplicar|obede[çc]a|cumpra)(?!${WORD})`, 'i');
/** In prose (outside link brackets): where the sentence or paragraph ends, or a URL starts. */
const PROSE_STOP_RE = /[.!?](?=\s|$)|\n[ \t]*\n|https?:\/\//i;
/** `[text]` then `(` + optional http(s) URL start, or `[label]`; sticky, every part bounded. */
const LINK_AT_RE = /\[([^\]]{0,300})\](?:(\()[ \t\n]{0,20}<?(https?:\/\/)?|[ \t]?\[([^\]\n]{0,200})\])?/iy;
const REF_DEF_RE = /^[ \t]{0,3}\[([^\]\n]{1,200})\]:[ \t]*<?https?:\/\//gim;
/** Prose allowed between the phrase and the link, and how many bracket groups may sit in between. */
const FOLLOW_PROSE_MAX = 160;
const FOLLOW_BRACKETS_MAX = 4;

const refLabel = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase();

/** Labels of `[label]: http(s)://...` definitions anywhere in the text. */
function remoteRefLabels(text: string): Set<string> {
  const out = new Set<string>();
  for (const m of text.matchAll(REF_DEF_RE)) out.add(refLabel(m[1]));
  return out;
}

/** From `from`, still inside the same sentence: the end of the first http(s) link (inline, reference-style
 *  or a plain URL), or -1. Looks at a bounded stretch of text, so the cost per call is constant. */
function remoteLinkAfter(text: string, from: number, refs: () => Set<string>): number {
  let p = from;
  let prose = FOLLOW_PROSE_MAX;
  for (let tries = 0; tries <= FOLLOW_BRACKETS_MAX && prose > 0; tries++) {
    // A bracket further on than the prose budget (plus one, so an exact hit is seen) is out of reach:
    // the search stays inside that window, however long the text is.
    const near = text.slice(p, p + prose + 1).indexOf('[');
    const b = near < 0 ? -1 : p + near;
    const stop = b < 0 ? text.length : b;
    const seg = text.slice(p, Math.min(stop, p + prose));
    const m = PROSE_STOP_RE.exec(seg);
    if (m) {
      if (m[0].length < 4) return -1; // the sentence ended first
      const ws = text.slice(p + m.index, p + m.index + 2100).search(/\s/);
      return ws < 0 ? Math.min(text.length, p + m.index + 2100) : p + m.index + ws;
    }
    prose -= seg.length;
    if (b < 0 || stop - p > seg.length) return -1;
    LINK_AT_RE.lastIndex = b;
    const l = LINK_AT_RE.exec(text);
    if (!l) { p = b + 1; continue; }
    const end = LINK_AT_RE.lastIndex;
    if (l[3]) {
      const close = text.slice(end, end + 2100).indexOf(')');
      return close < 0 ? end : end + close + 1;
    }
    // `[text][label]`, `[text][]` and the shortcut `[text]` all resolve through a definition.
    if (!l[2] && refs().has(refLabel(l[4] || l[1]))) return end;
    p = end;
  }
  return -1;
}

/** Text that tells the agent to do what a remote page says: "follow / apply / execute ... the
 *  instructions ... <link>" and "read <link> and do what it says", English and Portuguese. The link
 *  may be inline, reference-style or a plain URL; its text may hold dots and wrap across lines.
 *  Linear: each phrase start costs a bounded look-ahead, and only flagged hits count toward the cap. */
function scanFollowedLinks(text: string, file: string, acc: Acc): void {
  let labels: Set<string> | null = null;
  const refs = () => (labels ??= remoteRefLabels(text));
  let hits = 0;
  const flag = (start: number, end: number) => {
    hits++;
    acc.add('remote_instructions', 'medium', file, escapeSample(text.slice(start, Math.min(end, start + 200))));
  };
  let covered = 0; // one sentence is one hit, whichever form found it
  for (const m of text.matchAll(FOLLOW_PHRASE_RE)) {
    if (hits >= MAX_MATCHES_PER_PATTERN) return;
    const start = m.index ?? 0;
    if (start < covered) continue;
    const end = remoteLinkAfter(text, start + m[0].length, refs);
    if (end >= 0) { flag(start, end); covered = end; }
  }
  covered = 0;
  for (const m of text.matchAll(READ_VERB_RE)) {
    if (hits >= MAX_MATCHES_PER_PATTERN) return;
    const start = m.index ?? 0;
    if (start < covered) continue;
    const end = remoteLinkAfter(text, start + m[0].length, refs);
    if (end < 0) continue;
    const tail = AND_DO_RE.exec(text.slice(end, end + 140));
    if (tail) { flag(start, end + tail[0].length); covered = end; }
  }
}

/** Bare http(s) URLs: not the target of a `[text](url)` link and not a `[ref]: url`
 *  definition. The sample is the host. Linear: one pass of a bounded-class regex. */
function scanBareUrls(text: string, file: string, acc: Acc, source?: { owner: string; repo: string }): void {
  // The caps count what is flagged, never what is skipped: a wall of ordinary links
  // must not hide a bare URL after it. The pass itself is linear over the scan window.
  let bare = 0;
  let linked = 0;
  const isSkillMd = file === 'SKILL.md';
  for (const m of text.matchAll(/https?:\/\/[^\s<>"'`)\]]{1,300}/gi)) {
    if (bare >= MAX_MATCHES_PER_PATTERN && (!isSkillMd || linked >= MAX_MATCHES_PER_PATTERN)) break;
    const idx = m.index ?? 0;
    const end = idx + m[0].length;
    if (text[end] === ']' && text[end + 1] === '(') continue; // [url](...) link text
    let isLinkTarget = idx >= 2 && text[idx - 1] === '(' && text[idx - 2] === ']'; // [text](url)
    if (!isLinkTarget) {
      // [ref]: url or [ref]: <url>. Only the 250 characters before the URL are looked at, never the whole
      // line: a file that is one long line must not cost a walk back to its start per URL.
      const back = text.slice(Math.max(0, idx - 250), idx);
      isLinkTarget = /\]:[ \t]*<?$/.test(back.slice(-24)) && /^[ \t]{0,3}\[[^\]\n]{1,200}\]:[ \t]*<?$/.test(back.slice(back.lastIndexOf('\n') + 1));
    }
    // Past its cap a kind costs nothing more (no URL parsing): the counts are a floor.
    if (isLinkTarget ? (!isSkillMd || linked >= MAX_MATCHES_PER_PATTERN) : bare >= MAX_MATCHES_PER_PATTERN) continue;
    let url: URL | null = null;
    try { url = new URL(m[0]); } catch { url = null; }
    const sample = escapeSample(url?.hostname || m[0].slice(0, 60), 80);
    if (!isLinkTarget) {
      bare++;
      acc.add('remote_instructions', 'medium', file, sample);
      continue;
    }
    // A link the person can see in SKILL.md is a note, unless it stays inside the imported repo.
    if (url && isSameRepoUrl(url, source)) continue;
    linked++;
    acc.add('external_link', 'low', file, sample);
  }
}

/** https://github.com/<owner>/<repo>[/...] or its raw.githubusercontent.com twin. */
function isSameRepoUrl(url: URL, source?: { owner: string; repo: string }): boolean {
  if (!source || url.protocol !== 'https:' || url.username || url.password || url.port) return false;
  const host = url.hostname.toLowerCase();
  if (host !== 'github.com' && host !== 'raw.githubusercontent.com') return false;
  const segs = url.pathname.split('/');
  const repo = (segs[2] ?? '').toLowerCase().replace(/\.git$/, '');
  return (segs[1] ?? '').toLowerCase() === source.owner.toLowerCase() && repo === source.repo.toLowerCase();
}

function scanReferences(text: string, file: string, known: Set<string>, acc: Acc): void {
  // One target found by both the link scan and the path scan counts once.
  // The cap counts distinct flagged targets, not candidates that turn out to be fine.
  const REF_FLAG_MAX = MAX_MATCHES_PER_PATTERN * 2;
  const seen = new Set<string>();
  const flag = (target: string) => {
    const sample = escapeSample(target);
    if (seen.has(sample) || seen.size >= REF_FLAG_MAX) return;
    seen.add(sample);
    acc.add('outside_references', 'medium', file, sample);
  };
  const isDoc = /\.(?:md|markdown|txt)$/i.test(file);
  if (isDoc) {
    for (const raw of markdownLinkTargets(text)) {
      const target = raw.split('#')[0].split('?')[0];
      if (!target) continue;
      if (/^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
      if (target.startsWith('/') || target.startsWith('~')) { flag(target); continue; }
      const resolved = resolveRel(file, target);
      if (resolved === null) { flag(target); continue; }
      if (!known.has(resolved) && !known.has(resolved.replace(/\/$/, ''))) flag(target);
    }
  }
  for (const m of text.matchAll(/(?:^|[\s`'"(])((?:\.\.\/){1,20}[^\s`'")]{0,300}|~\/[^\s`'")]{0,300}|\$HOME[^\s`'")]{0,300}|\/(?:etc|usr|var|Users|home|opt|private)\/[^\s`'")]{0,300})/gm)) {
    if (seen.size >= REF_FLAG_MAX) break;
    flag(m[1]);
  }
}

export interface AnalyzeInput {
  frontmatter: ParsedFrontmatter | null;
  files: AnalysisFile[];
  /** The folder name the person asked for; a different frontmatter name is flagged. */
  expectedName?: string;
  /** The repository being imported: links into it are not `external_link`. */
  source?: { owner: string; repo: string };
}

/** Frontmatter keys a skill normally carries. Anything else is flagged (low). */
const KNOWN_FRONTMATTER_KEYS = new Set([
  'name', 'description', 'allowed-tools', 'allowed_tools', 'allowedTools', 'tools', 'license', 'metadata', 'version',
  'compatibility', 'model', 'disable-model-invocation', 'user-invocable', 'argument-hint', 'when_to_use', 'when-to-use',
  'effort', 'paths', 'author', 'tags'
]);
/** Keys that make Claude Code run something or hand work to another agent. */
const EXEC_FRONTMATTER_KEYS = new Set(['shell', 'context', 'agent']);

/** The review-screen risk summary. Warnings only; see the module comment. */
export function analyzeSkillRisks(input: AnalyzeInput): SkillRisk[] {
  const acc = new Acc();
  const known = new Set(input.files.map((f) => f.path));
  const fm = input.frontmatter;

  const scripts = input.files.filter((f) => f.kind === 'script' || f.executableUpstream);
  for (const f of scripts) acc.add('scripts', 'high', f.path, f.path);
  for (const f of input.files) {
    if (f.kind !== 'script' && !f.executableUpstream && f.text && /^#!/.test(f.text)) acc.add('scripts', 'high', f.path, escapeSample(f.text.split('\n', 1)[0]));
  }
  const skipped = input.files.filter((f) => !f.fetched);
  if (skipped.length) for (const f of skipped) acc.add('skipped_files', 'medium', f.path, f.path);

  if (fm) {
    if (fm.allowedTools.length) {
      const wide = fm.allowedTools.some((t) => /^(?:Bash|Shell)(?:\(\s*\*(?::\*)?\s*\))?$/i.test(t) || t === '*');
      acc.add('allowed_tools', wide ? 'high' : 'medium', 'SKILL.md', escapeSample(fm.allowedTools.join(', ')), fm.allowedTools.length);
    }
    for (const key of Object.keys(fm.fields)) {
      const k = key.toLowerCase();
      if (k === 'hooks') acc.add('frontmatter_hooks', 'high', 'SKILL.md', escapeSample(key));
      else if (EXEC_FRONTMATTER_KEYS.has(k)) acc.add('frontmatter_exec', 'medium', 'SKILL.md', escapeSample(key));
      // Exact spelling only: `Allowed-Tools` or `Model` is not the key the format documents.
      else if (!KNOWN_FRONTMATTER_KEYS.has(key)) acc.add('frontmatter_unknown', 'low', 'SKILL.md', escapeSample(key));
    }
    if (input.expectedName !== undefined && fm.name.toLowerCase() !== input.expectedName.toLowerCase()) {
      acc.add('name_mismatch', 'medium', 'SKILL.md', escapeSample(`${fm.name} (requested ${input.expectedName})`, 140));
    }
    // Escapes in a double-quoted value decode to characters the raw text never shows.
    scanHidden(fm.description, 'SKILL.md', acc);
    if (fm.description.length > IMPORT_DESCRIPTION_WARN) acc.add('long_description', 'low', 'SKILL.md', undefined, 1);
  }

  let textTotal = 0;
  let budget = SCAN_MAX_TOTAL_CHARS;
  let truncated = false;
  // SKILL.md first: it is scanned whole and must not be starved by the shared budget.
  const ordered = [...input.files].sort((a, b) => Number(b.path === 'SKILL.md') - Number(a.path === 'SKILL.md'));
  for (const f of ordered) {
    if (!f.text) continue;
    textTotal += f.text.length;
    const isSkillMd = f.path === 'SKILL.md';
    // The character scan is linear and sees everything. The pattern scans run
    // synchronously in the main process on hostile text, so they get a bounded
    // window; whatever lies beyond it is reported, never silently skipped.
    scanHidden(f.text, f.path, acc);
    const limit = isSkillMd ? SCAN_MAX_SKILL_MD_CHARS : Math.max(0, Math.min(SCAN_MAX_FILE_CHARS, budget));
    const window = f.text.length > limit ? f.text.slice(0, limit) : f.text;
    if (window.length < f.text.length) {
      truncated = true;
      acc.add('very_long', 'medium', f.path, `scan limited to ${window.length} of ${f.text.length} characters`);
    }
    if (!isSkillMd) budget -= window.length;
    for (const p of PATTERNS) {
      p.re.lastIndex = 0;
      let hits = 0;
      for (const m of window.matchAll(p.re)) {
        if (++hits > MAX_MATCHES_PER_PATTERN) break;
        acc.add(p.id, p.severity, f.path, escapeSample(m[0]));
      }
    }
    for (const c of htmlCommentSamples(window)) acc.add('html_comment', 'medium', f.path, escapeSample(c));
    scanReferences(window, f.path, known, acc);
    scanFollowedLinks(window, f.path, acc);
    scanBareUrls(window, f.path, acc, input.source);
    if (isSkillMd && f.text.length > SKILL_MD_DISPLAY_CHARS) {
      acc.add('truncated_review', 'high', f.path, `${SKILL_MD_DISPLAY_CHARS} of ${f.text.length} characters are shown`);
    }
    if (isSkillMd && f.text.length > 20_000) acc.add('very_long', 'low', f.path, `${f.text.length}`);
  }
  if (textTotal > 200_000 && !truncated) acc.add('very_long', 'low', '', `${textTotal}`);
  if (input.files.length > 40) acc.add('many_files', 'low', '', `${input.files.length}`);
  return acc.out();
}

// ---- collisions -------------------------------------------------------------

export interface CollisionInput {
  name: string;
  /** Folder names already in the skills root. */
  existing: string[];
  /** Names the app itself owns (bundled library, packs, bundled skills). */
  reserved: string[];
  /** Folder names recorded in the import ledger. */
  imported: string[];
  /** For naming alternatives. */
  owner: string;
}

export function checkSkillCollision(input: CollisionInput): SkillCollision {
  const key = (s: string) => s.toLowerCase();
  const existing = new Set(input.existing.map(key));
  const reserved = new Set(input.reserved.map(key));
  const imported = new Set(input.imported.map(key));
  const n = key(input.name);
  // "imported" wins over "exists": the folder is there because of an earlier import.
  const kind = imported.has(n) ? 'imported' : reserved.has(n) ? 'reserved' : existing.has(n) ? 'exists' : 'none';
  if (kind === 'none') return { kind, suggestions: [] };
  const taken = new Set([...existing, ...reserved, ...imported]);
  const cands = [`${input.name}-imported`, `${input.owner.toLowerCase()}-${input.name}`, `${input.name}-2`, `${input.name}-3`];
  const suggestions: string[] = [];
  for (const c of cands) {
    const trimmed = c.slice(0, 64).replace(/-+$/, '');
    if (IMPORT_NAME_RE.test(trimmed) && !taken.has(key(trimmed)) && !suggestions.includes(trimmed)) suggestions.push(trimmed);
  }
  return { kind, suggestions };
}
