/**
 * Teams (stage 1): a team is a name plus a scope, a short text the person
 * writes saying what work the team takes and does not take. Pure module: no fs,
 * no electron, no clock except where a caller passes one in.
 *
 * Storage lives in `<harnessHome>/teams.json`, written only by the main process
 * (src/main/teams.ts). Membership is kept in that file, keyed by agent id, and
 * never on the agent record, so deleting a team is one atomic write.
 *
 * A scope is GUIDANCE in the agents' instructions, not a permission. It changes
 * nothing about folders, tools, MCP servers, mail routing or spawn rights.
 *
 * With zero teams nothing here produces any text: no block is injected and the
 * list keeps its repository grouping.
 */
import { isTempAgentId } from './tempAgent';

export const TEAM_NAME_MAX = 40;
export const TEAM_SCOPE_MAX = 600;
export const TEAMS_MAX = 24;
export const TEAM_MEMBERS_MAX = 1000;
/** Each scope is cut to this length inside the orchestrator's <teams> block. */
export const TEAMS_BLOCK_SCOPE_MAX = 240;
/** Group key for agents on no team (and the localStorage collapse marker). */
export const NO_TEAM_KEY = '__none__';

export interface Team {
  id: string;
  name: string;
  scope: string;
}

export interface TeamsFile {
  version: 1;
  savedAt: string;
  /** Array order is display order. */
  teams: Team[];
  /** agentId -> teamId. At most one team per agent. */
  members: Record<string, string>;
}

export function emptyTeamsFile(savedAt = new Date(0).toISOString()): TeamsFile {
  return { version: 1, savedAt, teams: [], members: {} };
}

/** `tm-` + base36 time + 2 random base36 characters. Never shown, never used as
 *  a path or a mail address. */
export function newTeamId(now: number = Date.now(), rand: () => number = Math.random): string {
  const r = () => Math.floor(rand() * 36).toString(36);
  return `tm-${Math.max(0, Math.floor(now)).toString(36)}${r()}${r()}`;
}

const TEAM_ID_RE = /^tm-[a-z0-9]{1,32}$/;
export function isTeamId(v: unknown): v is string {
  return typeof v === 'string' && TEAM_ID_RE.test(v);
}

/**
 * The name is printed inside the orchestrator's roster line and inside quotes
 * in the member block, so the characters that would break either are removed:
 * `"`, `;`, `<`, `>`, `(`, `)`, `,` (the roster line separates its status bits
 * with commas, so a comma in a name could add a fake bit such as "ON HOLD"),
 * line breaks and every other control character, and the invisible format
 * characters (bidi overrides and isolates, zero-width characters), which could
 * reorder or hide parts of the roster row.
 * Runs of whitespace collapse to one space. Cut to TEAM_NAME_MAX.
 */
/** Zero-width characters, bidi marks, embeddings, overrides and isolates, word
 *  joiner and BOM: they render as nothing but can reorder or hide text. */
const INVISIBLE_RE = /[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

export function sanitizeTeamName(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u2028\u2029]/g, ' ')
    .replace(INVISIBLE_RE, '')
    .replace(/[";<>()]/g, '')
    .replace(/,/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return Array.from(cleaned).slice(0, TEAM_NAME_MAX).join('').trim();
}

/**
 * Plain text, 0 to TEAM_SCOPE_MAX characters. Line breaks and tabs are kept;
 * every other control character and the invisible format characters are
 * removed, and so is anything a model would read as a <team>, <teams> or
 * <goal> tag, opening or closing, with any spacing or short attributes
 * (`</team >`, `</ team>`, `<teams x>`, `</goal\n>`), because the scope is
 * printed inside those blocks. The attribute part stays on one line and is
 * short (only whitespace may break the line before the `>`), so ordinary text
 * such as "<goal setting\nfor leads > 10" is not eaten up to a later `>`; an
 * unterminated tag at the very end (`... </team`) is dropped, since the block's
 * own lines follow it. Repeated until none is left, so a split such as
 * `</te</team>am>` cannot reassemble one.
 */
const SCOPE_TAG_RE = /<\s*\/?\s*(?:teams?|goal)\b[^>\n]{0,40}\s*>/gi;
const SCOPE_TAIL_TAG_RE = /<\s*\/?\s*(?:teams?|goal)\b[^>\n]{0,40}$/i;
export function sanitizeTeamScope(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let s = raw
    .replace(/\r\n?/g, '\n')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .replace(/[\u2028\u2029]/g, '\n')
    .replace(INVISIBLE_RE, '');
  for (;;) {
    const next = s.replace(SCOPE_TAG_RE, '').trimEnd().replace(SCOPE_TAIL_TAG_RE, '');
    if (next === s) break;
    s = next;
  }
  s = s.trim();
  return Array.from(s).slice(0, TEAM_SCOPE_MAX).join('').trim();
}

/** Who may be put on a team: never the orchestrator, the prep assistant or a temp. */
export function canAssign(agent: { id: string; isGod?: boolean; isAssistant?: boolean } | null | undefined): boolean {
  if (!agent || typeof agent.id !== 'string' || !agent.id) return false;
  if (agent.isGod || agent.isAssistant) return false;
  return !isTempAgentId(agent.id);
}

/**
 * Read any value as a TeamsFile. Tolerance rules:
 *  - not an object, or no usable teams: an empty file;
 *  - a team with a bad id or an empty name is dropped; a duplicate id or a name
 *    already used (ignoring case) is dropped, first one wins; at most TEAMS_MAX;
 *  - a member entry pointing at a missing team reads as "no team" and is
 *    dropped here, so the next write prunes it; temp ids are dropped too;
 *  - at most TEAM_MEMBERS_MAX member entries.
 */
export function normalizeTeamsFile(raw: unknown): TeamsFile {
  const out = emptyTeamsFile();
  if (!raw || typeof raw !== 'object') return out;
  const r = raw as { savedAt?: unknown; teams?: unknown; members?: unknown };
  if (typeof r.savedAt === 'string') out.savedAt = r.savedAt;
  const ids = new Set<string>();
  const names = new Set<string>();
  if (Array.isArray(r.teams)) {
    for (const t of r.teams) {
      if (out.teams.length >= TEAMS_MAX) break;
      if (!t || typeof t !== 'object') continue;
      const tt = t as { id?: unknown; name?: unknown; scope?: unknown };
      if (!isTeamId(tt.id) || ids.has(tt.id)) continue;
      const name = sanitizeTeamName(tt.name);
      if (!name || names.has(name.toLocaleLowerCase())) continue;
      ids.add(tt.id);
      names.add(name.toLocaleLowerCase());
      out.teams.push({ id: tt.id, name, scope: sanitizeTeamScope(tt.scope) });
    }
  }
  if (r.members && typeof r.members === 'object' && !Array.isArray(r.members)) {
    let n = 0;
    for (const [agentId, teamId] of Object.entries(r.members as Record<string, unknown>)) {
      if (n >= TEAM_MEMBERS_MAX) break;
      if (!isMemberKey(agentId) || isTempAgentId(agentId)) continue;
      if (typeof teamId !== 'string' || !ids.has(teamId)) continue;
      out.members[agentId] = teamId;
      n += 1;
    }
  }
  return out;
}

/** An agent id usable as a key of `members` (no prototype keys, bounded length). */
export function isMemberKey(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0 && v.length <= 200
    && v !== '__proto__' && v !== 'constructor' && v !== 'prototype';
}

export function findTeam(file: TeamsFile, teamId: string | null | undefined): Team | null {
  if (!teamId) return null;
  return file.teams.find((t) => t.id === teamId) ?? null;
}

/** The agent's team, or null. A member entry pointing at a missing team is null. */
export function teamOf(file: TeamsFile, agentId: string): Team | null {
  if (!Object.prototype.hasOwnProperty.call(file.members, agentId)) return null;
  return findTeam(file, file.members[agentId]);
}

/** True when `name` (after sanitising) is already used by a team other than `exceptId`. */
export function teamNameTaken(file: TeamsFile, name: string, exceptId?: string | null): boolean {
  const key = sanitizeTeamName(name).toLocaleLowerCase();
  if (!key) return false;
  return file.teams.some((t) => t.id !== exceptId && t.name.toLocaleLowerCase() === key);
}

// ─── IPC payloads ───────────────────────────────────────────────────────────

export interface TeamUpsertInput {
  id?: string;
  name: string;
  scope: string;
  /** Agents to put on this team (moved from any other team). */
  add?: string[];
  /** Agents to take off this team (only if they are on it). */
  remove?: string[];
}

function idList(v: unknown): string[] | undefined {
  if (v === undefined || v === null) return undefined;
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  for (const x of v) {
    if (isMemberKey(x) && !out.includes(x)) out.push(x);
    if (out.length >= TEAM_MEMBERS_MAX) break;
  }
  return out;
}

/** Validate an upsert payload from the renderer. Null when unusable. Name and
 *  scope are sanitised here; uniqueness and caps are checked by the store. */
export function parseTeamUpsert(raw: unknown): TeamUpsertInput | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (r.id !== undefined && r.id !== null && !isTeamId(r.id)) return null;
  const name = sanitizeTeamName(r.name);
  if (!name) return null;
  const out: TeamUpsertInput = { name, scope: sanitizeTeamScope(r.scope) };
  if (isTeamId(r.id)) out.id = r.id;
  const add = idList(r.add);
  const remove = idList(r.remove);
  if (add) out.add = add;
  if (remove) out.remove = remove;
  return out;
}

// ─── List grouping ──────────────────────────────────────────────────────────

export interface TeamGroupAgent {
  id: string;
  isGod?: boolean;
}

export interface TeamGroup<A> {
  /** Team id, or NO_TEAM_KEY. */
  key: string;
  team: Team | null;
  agents: A[];
}

/**
 * Group the list by team. Zero teams: `useTeams: false` and nothing else, so
 * the caller keeps its repository grouping. Otherwise orchestrator rows first
 * (no heading), then one group per team in file order, then the no-team group
 * when it has anyone. Order inside a group is the input array's order.
 */
export function groupAgentsByTeam<A extends TeamGroupAgent>(
  agents: readonly A[],
  file: TeamsFile,
  opts: { showEmpty?: boolean } = {}
): { useTeams: boolean; gods: A[]; groups: TeamGroup<A>[] } {
  if (!file.teams.length) return { useTeams: false, gods: [], groups: [] };
  const gods: A[] = [];
  const byTeam = new Map<string, A[]>(file.teams.map((t) => [t.id, []]));
  const none: A[] = [];
  for (const a of agents) {
    if (a.isGod) { gods.push(a); continue; }
    const t = teamOf(file, a.id);
    if (t && !isTempAgentId(a.id)) byTeam.get(t.id)!.push(a);
    else none.push(a);
  }
  const groups: TeamGroup<A>[] = [];
  for (const t of file.teams) {
    const list = byTeam.get(t.id)!;
    if (list.length || opts.showEmpty) groups.push({ key: t.id, team: t, agents: list });
  }
  if (none.length) groups.push({ key: NO_TEAM_KEY, team: null, agents: none });
  return { useTeams: true, gods, groups };
}

// ─── Injected texts ─────────────────────────────────────────────────────────

export const TEAM_REVOKE_TEXT =
  '<team>\n[Changed by the operator. You are no longer on a team. Stop following the previous team scope.]\n</team>';

export const TEAMS_REVOKE_TEXT =
  '<teams>\n[Changed by the operator. There are no teams now. Route by role as before.]\n</teams>';

/** The block a member receives on the hook channel. */
export function teamBlock(team: Team): string {
  const name = sanitizeTeamName(team.name);
  const scope = sanitizeTeamScope(team.scope);
  if (!scope) {
    return '<team>\n'
      + `You are on the team "${name}". No scope of work is written for it yet; work from your role and standing goal as before.\n`
      + '</team>';
  }
  return '<team>\n'
    + `You are on the team "${name}". The person who runs this office wrote its scope of work:\n`
    + `${scope}\n`
    + 'Take work that falls inside this scope. When another agent sends you work outside it, do not do it: '
    + 'reply that it is outside your team\'s scope and send it to "god", who routes it to the right team. '
    + 'A request the person types in your own session always wins over this scope. '
    + 'The scope says which work is yours; it does not change which folders, tools or apps you may use.\n'
    + '</team>';
}

/** One line of the orchestrator's summary: whitespace collapsed, cut at
 *  TEAMS_BLOCK_SCOPE_MAX characters with an ellipsis when cut. */
export function teamsBlockScope(scope: string): string {
  const flat = sanitizeTeamScope(scope).replace(/\s+/g, ' ').trim();
  if (!flat) return 'no scope written yet';
  const chars = Array.from(flat);
  if (chars.length <= TEAMS_BLOCK_SCOPE_MAX) return flat;
  return `${chars.slice(0, TEAMS_BLOCK_SCOPE_MAX).join('').trimEnd()}…`;
}

/** The block the orchestrator receives. Names and scopes only, no member ids,
 *  so it is not re-sent each time an agent moves. Null with zero teams. */
export function teamsBlock(teams: readonly Team[]): string | null {
  if (!teams.length) return null;
  const lines = teams.map((t) => `- ${sanitizeTeamName(t.name)}: ${teamsBlockScope(t.scope)}`);
  return '<teams>\n'
    + 'The person grouped this office into teams, each with a scope of work. '
    + 'The live roster tags each agent with its team ("team {name}").\n'
    + `${lines.join('\n')}\n`
    + 'When you delegate, pick an agent on the team whose scope covers the work, then by role inside the team. '
    + 'If no team covers it, pick by role as before, or ask the person which team should own it. '
    + 'A team is not an address: mail still goes to one agent id, never to a team name. '
    + 'Do not start a temp or add an agent to fill a team.\n'
    + '</teams>';
}

/**
 * The team text for one agent right now, or null. Null for everyone when no
 * team exists. The orchestrator gets <teams>; a member gets its <team>; the
 * prep assistant, temps and agents on no team get nothing.
 */
export function teamContextText(
  file: TeamsFile,
  agent: { id: string; isGod?: boolean; isAssistant?: boolean }
): string | null {
  if (!file.teams.length) return null;
  if (agent.isGod) return teamsBlock(file.teams);
  if (!canAssign(agent)) return null;
  const t = teamOf(file, agent.id);
  return t ? teamBlock(t) : null;
}

// ─── Delivery rule ──────────────────────────────────────────────────────────

export interface TeamDeliveryState {
  sessionId: string | null;
  text: string | null;
}

/**
 * Once per session and again on change, with an explicit revoke when the text
 * goes away. The same rule the standing goal follows (src/core/hookServer.ts,
 * goal block), with one addition: the revoke is also sent when the text went
 * away across a session change. A resumed session can carry the old block in
 * its transcript under a new session id, and the caller may hand in a state
 * persisted before an app restart; one extra revoke in a truly fresh session is
 * harmless, a block left alive is not. `state` is what the caller stores for
 * the next call; `inject` is the text to add, or null.
 */
export function nextTeamDelivery(
  previous: TeamDeliveryState | undefined,
  sessionId: string | null,
  event: string,
  text: string | null
): { state: TeamDeliveryState | undefined; inject: string | null } {
  const newSession = !previous || previous.sessionId !== sessionId;
  const changed = !!previous && previous.sessionId === sessionId && previous.text !== text;
  if (!(event === 'SessionStart' || newSession || changed)) return { state: previous, inject: null };
  const state = { sessionId, text };
  if (text) return { state, inject: text };
  if ((changed || newSession) && previous?.text) {
    // Silence would leave the old block alive in the model's context.
    return { state, inject: previous.text.startsWith('<teams>') ? TEAMS_REVOKE_TEXT : TEAM_REVOKE_TEXT };
  }
  return { state, inject: null };
}
