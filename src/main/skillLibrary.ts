/**
 * The skill library that ships with the app (resources/skill-library): a few
 * third-party skills copied unchanged under their own licenses, listed by
 * catalog.json. Installing one copies its folder into the user's Claude skills
 * directory (~/.claude/skills), the same place a catalog install lands.
 *
 * A "pack" is several skills shipped together (pstack). Installing it copies
 * each of its skills as `<prefix><name>`, each with the pack's LICENSE beside
 * it, so every installed copy carries its license notice.
 */
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve, sep } from 'node:path';
import { randomBytes } from 'node:crypto';

export type LibraryKind = 'skill' | 'pack';

export interface LibraryEntry {
  kind: LibraryKind;
  id: string;
  name: string;
  description: string;
  category: string;
  source: string;
  license: string;
  upstream: string;
  /** Packs only: the folder-name prefix each installed skill gets. */
  prefix?: string;
}

export interface LibraryItem extends LibraryEntry {
  /** Skills in the entry (1 for a skill). */
  total: number;
  /** How many of them are already in the skills directory. */
  installed: number;
}

const ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

function readCatalog(dir: string): LibraryEntry[] {
  try {
    const raw = JSON.parse(readFileSync(join(dir, 'catalog.json'), 'utf8')) as { entries?: unknown };
    if (!Array.isArray(raw.entries)) return [];
    return raw.entries.filter((e): e is LibraryEntry => {
      const x = e as Partial<LibraryEntry>;
      return (x.kind === 'skill' || x.kind === 'pack')
        && typeof x.id === 'string' && ID_RE.test(x.id)
        && typeof x.name === 'string' && typeof x.description === 'string'
        && (x.kind === 'skill' || (typeof x.prefix === 'string' && ID_RE.test(x.prefix.replace(/-$/, ''))));
    });
  } catch { return []; }
}

function isSkillDir(dir: string): boolean {
  try { return statSync(dir).isDirectory() && existsSync(join(dir, 'SKILL.md')); } catch { return false; }
}

/** The (source folder, installed folder name) pairs an entry installs. */
function plan(dir: string, e: LibraryEntry): Array<{ from: string; to: string }> {
  if (e.kind === 'skill') {
    const from = join(dir, 'skills', e.id);
    return isSkillDir(from) ? [{ from, to: e.id }] : [];
  }
  const base = join(dir, 'packs', e.id, 'skills');
  let names: string[] = [];
  try { names = readdirSync(base).sort(); } catch { return []; }
  return names
    .filter((n) => ID_RE.test(n) && isSkillDir(join(base, n)))
    .map((n) => ({ from: join(base, n), to: `${e.prefix}${n}` }));
}

export function skillsRoot(): string {
  return join(homedir(), '.claude', 'skills');
}

export function listLibrary(dir: string | null, root: string = skillsRoot()): LibraryItem[] {
  if (!dir) return [];
  return readCatalog(dir).map((e) => {
    const steps = plan(dir, e);
    return { ...e, total: steps.length, installed: steps.filter((s) => existsSync(join(root, s.to))).length };
  }).filter((x) => x.total > 0);
}

/**
 * Copy an entry's skills into `root`. Skills already there are left alone, so
 * a pack installed halfway is completed rather than refused. Each folder is
 * staged and moved into place whole, so an agent never reads a half copy.
 */
export function installFromLibrary(
  dir: string | null,
  id: string,
  root: string = skillsRoot()
): { ok: true; installed: number; skipped: number } | { ok: false; error: string } {
  if (!dir) return { ok: false, error: 'The skill library is not available in this build.' };
  if (typeof id !== 'string' || !ID_RE.test(id)) return { ok: false, error: 'Unknown skill.' };
  const entry = readCatalog(dir).find((e) => e.id === id);
  if (!entry) return { ok: false, error: 'Unknown skill.' };
  const steps = plan(dir, entry);
  if (steps.length === 0) return { ok: false, error: 'That entry has no skills in this build.' };
  const license = entry.kind === 'pack' ? join(dir, 'packs', entry.id, 'LICENSE') : null;

  mkdirSync(root, { recursive: true });
  const staging = join(root, '.installing');
  let installed = 0;
  let skipped = 0;
  for (const step of steps) {
    const dest = resolve(root, step.to);
    if (!dest.startsWith(resolve(root) + sep)) return { ok: false, error: `Refusing to write outside the skills folder: ${step.to}` };
    if (existsSync(dest)) { skipped++; continue; }
    const tmp = join(staging, `${step.to}-${randomBytes(6).toString('hex')}`);
    try {
      mkdirSync(staging, { recursive: true });
      cpSync(step.from, tmp, { recursive: true, dereference: false, errorOnExist: true });
      if (license && existsSync(license) && !existsSync(join(tmp, 'LICENSE'))) cpSync(license, join(tmp, 'LICENSE'));
      renameSync(tmp, dest);
      installed++;
    } catch (e) {
      try { rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
      return { ok: false, error: `Could not install ${step.to}: ${(e as Error).message}` };
    }
  }
  try { rmdirSync(staging); } catch { /* not empty or gone */ }
  return { ok: true, installed, skipped };
}
