/**
 * Teams on disk: `<harnessHome>/teams.json`, beside roster.json and outside the
 * hive folder. Only the main process writes it; windows get the new file through
 * a `teams:changed` broadcast. Pure rules (sanitising, caps, tolerance, block
 * texts) live in src/shared/teams.ts.
 *
 * Why its own file: roster.json is rebuilt from a fixed key list (roster.ts), so
 * a `teams` key there would be erased by any build that does not know it, and
 * dev and packaged builds share one hive. Older builds neither read nor erase
 * this file; rollback is deleting it.
 *
 * Durability:
 *  - every write is temp file + rename, and the previous file is kept as
 *    `teams.json.bak`;
 *  - a file that does not parse is copied to `teams.json.damaged-<time>` and
 *    read from `teams.json.bak` (or as empty), so the next write succeeds; the
 *    damaged bytes never replace the .bak;
 *  - a file that exists but cannot be read (EACCES, EMFILE, EBUSY) refuses
 *    every write with `unreadable`, and reads keep the last good file;
 *  - membership changes arrive as add/remove deltas, never a full member list:
 *    a window sees only its own agents, so a full list from it would drop the
 *    members of another window and archived agents.
 *
 * No electron import, so tests construct it directly.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isTempAgentId } from '../shared/tempAgent';
import {
  TEAMS_MAX,
  isMemberKey,
  TEAM_MEMBERS_MAX,
  emptyTeamsFile,
  findTeam,
  newTeamId,
  normalizeTeamsFile,
  parseTeamUpsert,
  teamNameTaken,
  type TeamDeliveryState,
  type TeamsFile
} from '../shared/teams';

export function teamsPath(home: string): string {
  return join(home, 'teams.json');
}

/** The <team>/<teams> text last delivered to each agent (TeamDeliveryLog). */
export function teamsDeliveredPath(home: string): string {
  return join(home, 'teams.delivered.json');
}

export type TeamsError = 'no-home' | 'invalid' | 'not-found' | 'name-taken' | 'too-many-teams' | 'too-many-members' | 'not-assignable' | 'write-failed' | 'unreadable';

export interface TeamsResult {
  ok: boolean;
  /** The file after the call (unchanged on failure). */
  file: TeamsFile;
  /** The team created or edited, on upsert. */
  id?: string;
  error?: TeamsError;
}

export interface TeamsStoreOptions {
  /** Extra assignability check main supplies from the registry (orchestrator,
   *  prep assistant). Temps are refused by the shared rules regardless. */
  canAssignId?: (agentId: string) => boolean;
  now?: () => number;
}

/** How the file on disk was found. Only `unreadable` blocks a write. */
type LoadStatus = 'ok' | 'missing' | 'damaged' | 'unreadable';
interface LoadResult { status: LoadStatus; file: TeamsFile }

function isMissing(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function statKey(st: { ino: number; mtimeMs: number; size: number }): string {
  return `${st.ino}:${st.mtimeMs}:${st.size}`;
}

export class TeamsStore {
  private cache: { home: string; key: string; file: TeamsFile } | null = null;
  /** The last damaged content set aside, so a hot read loop copies it once. */
  private quarantinedKey: string | null = null;

  constructor(private readonly getHome: () => string | null, private readonly opts: TeamsStoreOptions = {}) {}

  private home(): string | null {
    try { return this.getHome() || null; } catch { return null; }
  }

  private now(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }

  /**
   * The current file, or an empty one when missing. Cached on the file's inode,
   * mtime and size, because the hook server reads it on every turn. Every write
   * is a rename onto a new inode, so a same-size rewrite on a filesystem with
   * coarse mtimes still changes the key.
   *
   * A file that exists but cannot be read right now (EACCES, EMFILE, EBUSY, an
   * antivirus lock) is not "no teams": the last good file for this home is
   * returned and nothing is cached, so the next read tries the disk again.
   */
  read(): TeamsFile {
    const home = this.home();
    if (!home) return emptyTeamsFile();
    const p = teamsPath(home);
    const lastGood = this.cache && this.cache.home === home ? this.cache.file : null;
    let key: string;
    try {
      key = statKey(statSync(p));
    } catch (err) {
      if (isMissing(err)) {
        this.cache = null;
        return emptyTeamsFile();
      }
      return lastGood ?? emptyTeamsFile();
    }
    if (this.cache && this.cache.home === home && this.cache.key === key) return this.cache.file;
    const loaded = this.load(p, key);
    if (loaded.status === 'unreadable') return lastGood ?? emptyTeamsFile();
    this.cache = { home, key, file: loaded.file };
    return loaded.file;
  }

  /** Read from disk with no cache: the start of every read-modify-write. */
  private fresh(home: string): LoadResult {
    const p = teamsPath(home);
    let key: string;
    try {
      key = statKey(statSync(p));
    } catch (err) {
      if (isMissing(err)) return { status: 'missing', file: emptyTeamsFile() };
      return { status: 'unreadable', file: emptyTeamsFile() };
    }
    return this.load(p, key);
  }

  /**
   * `unreadable` (the read itself threw) is kept apart from `damaged` (read
   * fine, did not parse): only a damaged file may be replaced by a write. A
   * damaged file falls back to `teams.json.bak` when that one parses.
   */
  private load(p: string, key: string): LoadResult {
    let text: string;
    try { text = readFileSync(p, 'utf8'); } catch (err) {
      return isMissing(err) ? { status: 'missing', file: emptyTeamsFile() } : { status: 'unreadable', file: emptyTeamsFile() };
    }
    try {
      return { status: 'ok', file: normalizeTeamsFile(JSON.parse(text)) };
    } catch {
      this.quarantine(p, key);
      return { status: 'damaged', file: this.fromBackup(p) ?? emptyTeamsFile() };
    }
  }

  private fromBackup(p: string): TeamsFile | null {
    try { return normalizeTeamsFile(JSON.parse(readFileSync(`${p}.bak`, 'utf8'))); } catch { return null; }
  }

  private quarantine(p: string, key: string): void {
    if (this.quarantinedKey === `${p}|${key}`) return;
    this.quarantinedKey = `${p}|${key}`;
    try {
      const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
      let target = `${p}.damaged-${stamp}`;
      for (let i = 1; existsSync(target); i += 1) target = `${p}.damaged-${stamp}-${i}`;
      copyFileSync(p, target);
      console.warn(`[teams] ${p} did not parse; copied to ${target} and read from teams.json.bak or as empty`);
    } catch { /* setting it aside must never block a read */ }
  }

  private assignable(agentId: string): boolean {
    // Temps are dropped by normalizeTeamsFile; the registry rule comes from main.
    if (isTempAgentId(agentId)) return false;
    try { return this.opts.canAssignId ? this.opts.canAssignId(agentId) : true; } catch { return false; }
  }

  /** Read-modify-write. `mutate` returns an error to abort with no write. */
  private change(mutate: (file: TeamsFile) => TeamsError | { id?: string } | void): TeamsResult {
    const home = this.home();
    if (!home) return { ok: false, file: emptyTeamsFile(), error: 'no-home' };
    const loaded = this.fresh(home);
    // Never build a write from a file that exists but could not be read: the
    // rename would replace every team and member with this one mutation.
    if (loaded.status === 'unreadable') return { ok: false, file: this.read(), error: 'unreadable' };
    const current = loaded.file;
    const draft: TeamsFile = {
      version: 1,
      savedAt: current.savedAt,
      teams: current.teams.map((t) => ({ ...t })),
      members: { ...current.members }
    };
    const out = mutate(draft);
    if (typeof out === 'string') return { ok: false, file: current, error: out };
    if (Object.keys(draft.members).length > TEAM_MEMBERS_MAX) return { ok: false, file: current, error: 'too-many-members' };
    draft.savedAt = new Date(this.now()).toISOString();
    // Normalising again prunes members that point at a team that is gone.
    const next = normalizeTeamsFile(draft);
    const p = teamsPath(home);
    // A temp name per write: dev and packaged builds share one home, and two
    // processes writing one fixed temp name would rename each other's file.
    const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
    try {
      mkdirSync(home, { recursive: true });
      // A damaged file is not backed up: its bytes are already in
      // .damaged-*, and copying them would replace the last good .bak.
      if (loaded.status === 'ok') {
        try { copyFileSync(p, `${p}.bak`); } catch { /* a failed backup must never block the write */ }
      }
      writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
      renameSync(tmp, p);
    } catch {
      try { rmSync(tmp, { force: true }); } catch { /* noop */ }
      return { ok: false, file: current, error: 'write-failed' };
    }
    try {
      const st = statSync(p);
      this.cache = { home, key: statKey(st), file: next };
    } catch { this.cache = null; }
    return { ok: true, file: next, ...(out && typeof out === 'object' && out.id ? { id: out.id } : {}) };
  }

  /**
   * Create a team (no id) or edit one (id). `add` puts agents on this team,
   * moving them from any other; `remove` takes agents off this team only.
   * Accepts the raw IPC payload; it is validated here.
   */
  upsert(raw: unknown): TeamsResult {
    const input = parseTeamUpsert(raw);
    if (!input) return { ok: false, file: this.read(), error: 'invalid' };
    for (const id of input.add ?? []) {
      if (!this.assignable(id)) return { ok: false, file: this.read(), error: 'not-assignable' };
    }
    return this.change((file) => {
      let team = input.id ? findTeam(file, input.id) : null;
      if (input.id && !team) return 'not-found';
      if (teamNameTaken(file, input.name, team?.id ?? null)) return 'name-taken';
      if (!team) {
        if (file.teams.length >= TEAMS_MAX) return 'too-many-teams';
        let id = newTeamId(this.now());
        while (findTeam(file, id)) id = newTeamId(this.now());
        team = { id, name: input.name, scope: input.scope };
        file.teams.push(team);
      } else {
        team.name = input.name;
        team.scope = input.scope;
      }
      for (const agentId of input.remove ?? []) {
        if (file.members[agentId] === team.id) delete file.members[agentId];
      }
      for (const agentId of input.add ?? []) file.members[agentId] = team.id;
      return { id: team.id };
    });
  }

  /**
   * Reset (Settings): set teams.json aside as `teams.json.reset-<time>` so that
   * picking this folder again does not bring back old teams, while the file is
   * still there to recover by hand. Returns the new path, or null when there
   * was no file. The roster is archived the same way beside it.
   */
  retire(): string | null {
    const home = this.home();
    this.cache = null;
    if (!home) return null;
    const p = teamsPath(home);
    if (!existsSync(p)) return null;
    const stamp = new Date(this.now()).toISOString().replace(/[:.]/g, '-');
    let target = `${p}.reset-${stamp}`;
    for (let i = 1; existsSync(target); i += 1) target = `${p}.reset-${stamp}-${i}`;
    renameSync(p, target);
    // The backup and the delivery log go aside with it: a stale .bak would
    // otherwise bring the old teams back if a post-reset teams.json is damaged.
    for (const [from, suffix] of [[`${p}.bak`, '.bak'], [teamsDeliveredPath(home), '.delivered']] as const) {
      try { if (existsSync(from)) renameSync(from, `${target}${suffix}`); } catch { /* best effort */ }
    }
    return target;
  }

  /** Delete a team; its members go to no team in the same write. */
  remove(teamId: unknown): TeamsResult {
    if (typeof teamId !== 'string' || !teamId) return { ok: false, file: this.read(), error: 'invalid' };
    return this.change((file) => {
      const i = file.teams.findIndex((t) => t.id === teamId);
      if (i < 0) return 'not-found';
      file.teams.splice(i, 1);
      for (const [agentId, tid] of Object.entries(file.members)) {
        if (tid === teamId) delete file.members[agentId];
      }
    });
  }

  /** Put one agent on a team, or on none (`null`). */
  assign(agentId: unknown, teamId: unknown): TeamsResult {
    if (!isMemberKey(agentId)) return { ok: false, file: this.read(), error: 'invalid' };
    if (teamId !== null && typeof teamId !== 'string') return { ok: false, file: this.read(), error: 'invalid' };
    if (teamId !== null && !this.assignable(agentId)) return { ok: false, file: this.read(), error: 'not-assignable' };
    return this.change((file) => {
      if (teamId === null) {
        delete file.members[agentId];
        return;
      }
      if (!findTeam(file, teamId)) return 'not-found';
      file.members[agentId] = teamId;
    });
  }
}

/** At most this many agents are remembered in teams.delivered.json. */
const DELIVERED_MAX = 2000;

/**
 * The team text last delivered to each agent and the session it went to, kept
 * on disk so a revoke survives an app restart: an agent taken off a team (or
 * the last team deleted) while the app was closed still gets the revoke on the
 * first prompt of its resumed session. The hook server keeps its own map in
 * memory and asks here only for an agent it has not seen since start.
 *
 * Only agents holding a delivered block are stored; an entry is removed once
 * its revoke went out. With zero teams nothing is ever delivered, so the file
 * is never created. Best effort: a read or write error only loses the revoke.
 */
export class TeamDeliveryLog {
  private loaded: { home: string; agents: Record<string, TeamDeliveryState> } | null = null;

  constructor(private readonly getHome: () => string | null) {}

  private home(): string | null {
    try { return this.getHome() || null; } catch { return null; }
  }

  private agents(home: string): Record<string, TeamDeliveryState> {
    if (this.loaded && this.loaded.home === home) return this.loaded.agents;
    const agents: Record<string, TeamDeliveryState> = Object.create(null);
    try {
      const raw = JSON.parse(readFileSync(teamsDeliveredPath(home), 'utf8')) as { agents?: unknown };
      if (raw && raw.agents && typeof raw.agents === 'object') {
        for (const [id, v] of Object.entries(raw.agents as Record<string, unknown>)) {
          const st = v as { sessionId?: unknown; text?: unknown } | null;
          if (!isMemberKey(id) || !st || typeof st.text !== 'string' || !st.text) continue;
          agents[id] = { sessionId: typeof st.sessionId === 'string' ? st.sessionId : null, text: st.text };
        }
      }
    } catch { /* missing or unreadable: nothing remembered */ }
    this.loaded = { home, agents };
    return agents;
  }

  get(agentId: string): TeamDeliveryState | undefined {
    const home = this.home();
    if (!home || !isMemberKey(agentId)) return undefined;
    const st = this.agents(home)[agentId];
    return st ? { ...st } : undefined;
  }

  /** Remember a delivered text, or forget the agent (`undefined`, or no text). */
  set(agentId: string, state: TeamDeliveryState | undefined): void {
    const home = this.home();
    if (!home || !isMemberKey(agentId)) return;
    const agents = this.agents(home);
    const prev = agents[agentId];
    const keep = state && state.text ? { sessionId: state.sessionId, text: state.text } : undefined;
    if (!prev && !keep) return;
    if (prev && keep && prev.sessionId === keep.sessionId && prev.text === keep.text) return;
    if (keep) agents[agentId] = keep; else delete agents[agentId];
    const ids = Object.keys(agents);
    for (let i = 0; ids.length - i > DELIVERED_MAX; i += 1) delete agents[ids[i]];
    const p = teamsDeliveredPath(home);
    const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2, 10)}.tmp`;
    try {
      writeFileSync(tmp, JSON.stringify({ version: 1, agents }), 'utf8');
      renameSync(tmp, p);
    } catch {
      try { rmSync(tmp, { force: true }); } catch { /* noop */ }
    }
  }
}
