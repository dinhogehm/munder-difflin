/**
 * Wire types for importing a skill from skills.sh / GitHub (main <-> renderer).
 * Messages are deliberately codes plus small details: the UI maps them to
 * translated text, the main process never sends user-facing prose.
 */
import type { SkillRisk } from './skillImportValidate';

export type SkillImportErrorCode =
  | 'invalid_address' | 'pack_unsupported' | 'not_found' | 'rate_limited' | 'too_large'
  | 'ambiguous' | 'invalid_skill' | 'offline' | 'changed' | 'collision' | 'unsafe_path'
  | 'busy' | 'expired' | 'modified' | 'internal';

export interface SkillImportFailure {
  ok: false;
  code: SkillImportErrorCode;
  /** Developer-facing English; not for display. */
  message: string;
  /** Small structured context (reason, candidate folders, reset time...). */
  detail?: Record<string, string | number | string[]>;
}

export type SkillImportFileKind = 'markdown' | 'text' | 'script' | 'asset' | 'skipped';
export type SkillImportSkipReason = 'hidden' | 'unknown_type' | 'not_text';

export interface SkillImportFileInfo {
  path: string;
  size: number;
  kind: SkillImportFileKind;
  /** True when the bytes were downloaded (and will be written on install). */
  fetched: boolean;
  skippedReason?: SkillImportSkipReason;
  /** The file had the executable bit upstream. It is written 0644 regardless. */
  executableUpstream?: boolean;
}

export type SkillCollisionKind = 'none' | 'exists' | 'reserved' | 'imported';
export interface SkillCollision {
  kind: SkillCollisionKind;
  /** Free folder names the person could choose instead. */
  suggestions: string[];
}

export interface SkillImportSource {
  /** Where the address pointed: shown as "imported from skills.sh". */
  origin: SkillImportHostLabel;
  owner: string;
  repo: string;
  /** The ref the person asked for; null = the repository's default branch. */
  requestedRef: string | null;
  /** Skill folder inside the repo ('' = repo root). */
  skillPath: string;
  /** github.com URL of the skill folder at the pinned commit. */
  sourceUrl: string;
  /** Public skills.sh page for the skill (a link to open, never fetched), or null. */
  auditUrl: string | null;
}
export type SkillImportHostLabel = 'skills.sh' | 'github.com';

export interface SkillImportFrontmatter {
  name: string;
  description: string;
  allowedTools: string[];
}

export interface SkillImportPreview {
  ok: true;
  token: string;
  /** Epoch ms after which install refuses the token. */
  expiresAt: number;
  source: SkillImportSource;
  commitSha: string;
  /** Git tree SHA of the skill folder (what the update check compares). */
  skillTreeSha: string;
  files: SkillImportFileInfo[];
  totalBytes: number;
  skillMdText: string;
  /** True when `skillMdText` is only the first part of SKILL.md (a high `truncated_review` risk accompanies it). */
  skillMdTruncated: boolean;
  /** Length of the whole SKILL.md in characters. */
  skillMdTotalChars: number;
  /** The frontmatter name differs from the skill/folder that was asked for; null when they agree. */
  nameMismatch: { expected: string; actual: string } | null;
  frontmatter: SkillImportFrontmatter;
  risks: SkillRisk[];
  collision: SkillCollision;
  /** Folder the skill will be installed as (the frontmatter name). */
  installName: string;
  contentHash: string;
}

export interface SkillImportInstalled {
  ok: true;
  name: string;
  path: string;
  commitSha: string;
  fileCount: number;
}

/** One row of the provenance ledger. */
export interface SkillImportRecord {
  /** Folder name under ~/.claude/skills. */
  id: string;
  /** Upstream frontmatter name (differs from `id` only when renamed on import). */
  upstreamName: string;
  renamed: boolean;
  origin: SkillImportHostLabel;
  sourceUrl: string;
  owner: string;
  repo: string;
  requestedRef: string | null;
  skillPath: string;
  commitSha: string;
  skillTreeSha: string;
  importedAt: string;
  /** Hash of the upstream bytes the preview showed. */
  contentHash: string;
  /** Hash of the files as written to disk (differs from contentHash when renamed). Absent in old rows. */
  installedHash?: string;
  fileCount: number;
  totalBytes: number;
  hasScripts: boolean;
}

export interface SkillImportListed extends SkillImportRecord {
  /** The folder is still on disk. */
  present: boolean;
}

export type SkillImportUpdateCheck =
  | { ok: true; state: 'current'; pinnedSha: string; headSha: string }
  | { ok: true; state: 'newer'; pinnedSha: string; headSha: string }
  | { ok: true; state: 'removed_upstream'; pinnedSha: string; headSha: string };
