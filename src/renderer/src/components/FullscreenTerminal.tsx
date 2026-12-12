import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { PixelBadge, labelKeyByStatus } from './PixelBadge';
import { PixelButton } from './PixelButton';
import { PtyTerminalView } from './PtyTerminalView';
import { terminalInstanceKey } from './terminalRecovery';
import { MessageQueueComposer, requestComposerFocus } from './MessageQueueComposer';
import { AgentControlStrip } from './AgentControlStrip';
import { CommandCenterPanel } from './CommandCenterPanel';
import { EditAgentModal } from './EditAgentModal';
import { Icon } from './Icon';
import { SpritePortrait } from './SpritePortrait';
import { PORTRAIT_W } from '@/scene/office/portraitArt';
import { RealtimeMichaelToggle } from './RealtimeMichaelToggle';
import { CostHud } from '@/realtime/CostHud';
import { useStore, type Agent } from '@/store/store';
import { useAgent } from '@/store/useAgent';
import { NotepadGlyph } from './agentRow/NotepadGlyph';
import { agentSliceHook } from '@/store/agentSlices';
import { ticketOf, useTaskLedger } from '@/store/taskLedger';
import { actionWords } from '@shared/floorActionWord';
import { Ago } from './agentRow/Ago';
import { contextPercent, percentColor } from './agentRow/ContextGauge';
import { useAgentMenu } from './agentRow/AgentContextMenu';
import { usePtyParser } from '@/hooks/usePtyParser';
import { useRestoreTeam } from '@/hooks/useRestoreTeam';
import { useTerminalFontSize } from './terminalFontSize';
import { useHasTerminalDraft, disposeTerminal, reflowTerminal, notifyThemeChangeAll } from './terminalPool';
import { useAppTheme, toggleAppTheme } from '@/design/theme';
import type { HarnessConfig } from '@/store/config';
import { useRtl } from '@/i18n/useDirection';
import { windowBarRef } from '@/design/windowChrome';
import { IconRail, LIST_COLUMN_STYLE, SearchBar, FilterTabs, SectionLabel, statusColor, type ShellView, type StoreSection } from './shell/NuriaShell';
import { StoreNav, StoreScreen } from './shell/StoreScreen';
import { TeamModal } from './TeamModal';
import { useTeams } from '@/store/teams';
import { NO_TEAM_KEY, groupAgentsByTeam, teamOf, type Team, type TeamsFile } from '@shared/teams';
import { isTempAgentId } from '@shared/tempAgent';

/** Roster rail width. A fixed 232px is right on a 14" laptop but reads as a
 *  sliver on a 27" display, where names truncate for no reason — so it tracks
 *  the viewport between those two ends. */
const SIDEBAR_WIDTH = 'clamp(232px, 14vw, 340px)';
/** Remembers the roster collapse across fullscreen sessions and app restarts. */
const ROSTER_COLLAPSED_KEY = 'cth.fullscreen.rosterCollapsed';
/** Collapsed team sections (teams, stage 1): a JSON array of team ids and
 *  NO_TEAM_KEY. A view preference of this window only. */
const TEAMS_COLLAPSED_KEY = 'cth.roster.collapsedTeams';

function readCollapsedTeams(): Set<string> {
  try {
    const raw = JSON.parse(localStorage.getItem(TEAMS_COLLAPSED_KEY) ?? '[]');
    return new Set(Array.isArray(raw) ? raw.filter((x): x is string => typeof x === 'string') : []);
  } catch { return new Set(); }
}

/** Roster type scale, derived from the shared terminal zoom so Cmd +/- resizes
 *  the whole roster along with the terminal — one knob for the whole view
 *  instead of a size that only looked right on the display it was tuned on.
 *  Each is clamped: names are a pixel display face that turns to mush when it
 *  strays too far from its native size, and the bullets have to stay subordinate
 *  to the name however far the terminal is zoomed. */
function rosterScale(zoom: number) {
  const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, Math.round(n)));
  // The portrait is sized in SPRITE steps, not free pixels. The art is an 18×28
  // pixel stamp: widening the tile alone just pads it (which is what the old
  // `clamp(zoom * 1.2, 18, 40)` did past 18px — a bigger frame around the same
  // small figure), and a scale like 1.37× renders some pixel rows one device
  // pixel tall and others two. Half-steps double every other row cleanly, so
  // that is the grid the size moves on. Floor is 1.5× — 1× was too small to
  // tell two hires apart at a glance, which is the tile's whole job.
  const portraitScale = Math.min(2.5, Math.max(1.5, Math.round(zoom * 0.11 * 2) / 2));
  return {
    name: clamp(zoom * 0.48, 7, 14),
    group: clamp(zoom * 0.45, 7, 13),
    note: clamp(zoom * 0.68, 10, 20),
    portraitScale,
    portrait: Math.round(PORTRAIT_W * portraitScale)
  };
}

/** A team heading's tooltip: its scope, or a short note when none is written. */
function teamTooltip(team: Team, noScope: string): string {
  return team.scope.trim() ? team.scope : noScope;
}

function basename(path: string): string {
  // Split on BOTH separators: `git:mainRepo` hands back whatever the platform
  // uses, and a Windows `C:\work\repo` contains no '/' at all — so a '/'-only
  // split returned the whole absolute path as the group's "name".
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

/** cwd → main-repo basename, resolved once per path and shared by every mount.
 *  An isolated agent's cwd is its own git worktree (`…/worktrees/<agent-id>`),
 *  so naming the group after that path buckets each such agent under its own id
 *  instead of the repository the user actually picked. `git:mainRepo` follows a
 *  linked worktree back to its main checkout. */
const repoRootByCwd = new Map<string, string | null>();
/** cwds with a lookup in flight, so a re-render can't start a second one. */
const repoLookupsInFlight = new Set<string>();

/** Which repository an agent belongs to — the ABSOLUTE root, so it is a real
 *  identity. Two unrelated checkouts can share a basename (`~/client-a/app` and
 *  `~/client-b/app`); keying groups on the name merged them into one section and
 *  let agents be dragged between two different repositories.
 *
 *  Falls back to the cwd itself until the async resolution lands, and for
 *  directories that aren't git repos at all. */
/** What the roster itself needs of an agent to group and order it (0.5.3,
 *  F25 groundwork, Pam's audit): the rows read their own records. */
type RosterAgent = Pick<Agent, 'id' | 'isGod' | 'isAssistant' | 'cwd' | 'project' | 'name' | 'ptyId' | 'status'>;
const useRosterAgents = agentSliceHook(['isGod', 'isAssistant', 'cwd', 'project', 'name', 'ptyId', 'status'] as const);
function repoKeyOf(agent: RosterAgent): string {
  return repoRootByCwd.get(agent.cwd) || agent.cwd || 'unknown';
}

/** What that group is CALLED — the basename, or the project the user picked. */
function repoLabelOf(agent: RosterAgent): string {
  const root = repoRootByCwd.get(agent.cwd);
  if (root) return basename(root);
  const project = agent.project?.trim();
  if (project) return project;
  return basename(agent.cwd) || 'unknown';
}

/** Resolve every distinct cwd's repository root, then re-render. Exactly one git
 *  call per distinct path, ever. */
function useResolvedRepoNames(agents: readonly RosterAgent[]): number {
  const [version, setVersion] = useState(0);
  useEffect(() => {
    let cancelled = false;
    const pending = [...new Set(agents.map(a => a.cwd).filter(Boolean))]
      // `has` (not a truthiness check) so a resolved-to-null path — a cwd that
      // is not a git repo — counts as answered. Caching only successes meant
      // every agent outside a repo re-asked on each pass, and this effect
      // depends on `agents`, which the pty parser replaces on every chunk of
      // terminal output: one such agent spawned `git rev-parse` continuously
      // for as long as it was talking. In-flight paths are skipped too, so a
      // re-render mid-lookup doesn't stack a second round of subprocesses.
      .filter(cwd => !repoRootByCwd.has(cwd) && !repoLookupsInFlight.has(cwd));
    if (pending.length === 0) return;
    pending.forEach(cwd => repoLookupsInFlight.add(cwd));
    void Promise.all(pending.map(async (cwd) => {
      try {
        repoRootByCwd.set(cwd, (await window.cth.gitMainRepo(cwd)) || null);
      } catch {
        // Record the failure as answered as well — retrying a path that throws
        // is what the unbounded-subprocess bug was made of.
        repoRootByCwd.set(cwd, null);
      } finally {
        repoLookupsInFlight.delete(cwd);
      }
    })).then(() => { if (!cancelled) setVersion(v => v + 1); });
    return () => { cancelled = true; };
  }, [agents]);
  return version;
}

/** The roster section an agent lives in — god agents share one ungrouped
 *  section, everyone else groups by repository. */
function groupKey(agent: RosterAgent): string {
  return agent.isGod ? '__god__' : repoKeyOf(agent);
}

/** The section an agent lives in once at least one team exists: the
 *  orchestrator's, its team's id, or NO_TEAM_KEY. Same rule as
 *  `groupAgentsByTeam`, so a drop is allowed exactly inside one drawn section. */
function sectionKey(agent: RosterAgent, teams: TeamsFile): string {
  if (!teams.teams.length) return groupKey(agent);
  if (agent.isGod) return '__god__';
  const team = isTempAgentId(agent.id) ? null : teamOf(teams, agent.id);
  return team ? team.id : NO_TEAM_KEY;
}

/** Drag-reorder wiring handed down to each row. */
interface RowDrag {
  start: (id: string) => void;
  over: (id: string) => void;
  leave: (id: string) => void;
  drop: (id: string) => void;
  end: () => void;
}

export interface FullscreenTerminalProps {
  /** Only needed to rebuild a spawn command for a restorable agent saved before
   *  the `command` field existed — same role as in AgentStrip. */
  config?: HarnessConfig | null;
}

export function FullscreenTerminal({ config }: FullscreenTerminalProps) {
  const { t } = useTranslation();
  // The roster lists by five fields; a pty chunk never renders it. The
  // focused agent is read whole, by id, for the terminal and the header.
  const agents = useRosterAgents();
  const restorableAgents = useStore(s => s.restorableAgents);
  const fullscreenAgentId = useStore(s => s.fullscreenAgentId);
  const setFullscreen = useStore(s => s.setFullscreen);
  const select = useStore(s => s.select);
  const setAddAgentOpen = useStore(s => s.setAddAgentOpen);
  const addAgentOpen = useStore(s => s.addAgentOpen);
  // Owned HERE, not in Header, purely so the Esc handler below can see it:
  // Esc closing the dialog must not also throw you out of focus mode.
  const [editAgentOpen, setEditAgentOpen] = useState(false);
  const updateAgent = useStore(s => s.updateAgent);
  // The floor strip (and with it the restore button) is hidden behind the
  // overlay, so the roster carries restore too.
  const { restoring, autoRestoring, restoreTeam } = useRestoreTeam(config);
  const appThemeNow = useAppTheme();

  const agent = useAgent(fullscreenAgentId ?? '');
  const parser = usePtyParser(agent?.id ?? '__none__');

  const repoVersion = useResolvedRepoNames(agents);
  // The shell: which column the rail shows, the Store's section, the list's
  // search and filter. View state only, so none of it is persisted.
  const [view, setView] = useState<ShellView>('agents');
  const [storeSection, setStoreSection] = useState<StoreSection>('apps');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<'all' | 'active'>('all');
  const scale = rosterScale(useTerminalFontSize());

  // Drag-to-reorder, same as the floor strip (native HTML5 DnD, no dep). A plain
  // click still selects — a drag only starts on movement. Drops are confined to
  // the dragged agent's OWN group: the repo header comes from its cwd, so a
  // cross-group drop would reorder the array and then snap the row straight back
  // under its own header, which just reads as "reordering is broken".
  const reorderAgents = useStore(s => s.reorderAgents);
  // Teams (stage 1). With zero teams none of this changes what is drawn.
  const teamsFile = useTeams(s => s.file);
  const teamsFileRef = useRef(teamsFile);
  teamsFileRef.current = teamsFile;
  const [collapsedTeams, setCollapsedTeams] = useState<Set<string>>(readCollapsedTeams);
  const toggleTeamSection = (key: string): void => {
    setCollapsedTeams((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      try { localStorage.setItem(TEAMS_COLLAPSED_KEY, JSON.stringify([...next])); } catch { /* private mode */ }
      return next;
    });
  };
  // The team dialog: null closed, `{ teamId: null }` create, else edit.
  const [teamModal, setTeamModal] = useState<{ teamId: string | null } | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  // Roster collapse. Persisted because it is a working preference, not a mode:
  // someone who hides the rail to read wide terminal output wants it still hidden
  // the next time they go fullscreen, not to re-hide it every single time.
  const [rosterCollapsed, setRosterCollapsed] = useState<boolean>(() => {
    try { return localStorage.getItem(ROSTER_COLLAPSED_KEY) === '1'; } catch { return false; }
  });
  const toggleRoster = (): void => {
    setRosterCollapsed((v) => {
      const next = !v;
      try { localStorage.setItem(ROSTER_COLLAPSED_KEY, next ? '1' : '0'); } catch { /* private mode */ }
      return next;
    });
  };
  // One function each for the life of the screen (the rows are memoised):
  // the drop reads the dragged id off a ref rather than closing over state.
  const dragIdRef = useRef<string | null>(null);
  dragIdRef.current = dragId;
  const agentsRef = useRef(agents);
  agentsRef.current = agents;
  const drag = useMemo<RowDrag>(() => ({
    start: (id) => setDragId(id),
    over: (id) => setOverId((prev) => (prev === id ? prev : id)),
    leave: (id) => setOverId((prev) => (prev === id ? null : prev)),
    drop: (id) => {
      const dragging = dragIdRef.current;
      if (dragging && dragging !== id) {
        const from = agentsRef.current.find(a => a.id === dragging);
        const to = agentsRef.current.find(a => a.id === id);
        // Teams read through a ref so this object stays the same for the rows.
        const teams = teamsFileRef.current;
        if (from && to && sectionKey(from, teams) === sectionKey(to, teams)) reorderAgents(dragging, id);
      }
      setDragId(null);
      setOverId(null);
    },
    end: () => { setDragId(null); setOverId(null); }
  }), [reorderAgents]);
  // Open, Message, Rename, Add or Edit note from the right click menu (0.5.3,
  // F25). Rename and note are requests the row answers: a counter per id.
  const openAgent = useCallback((id: string) => { select(id); setFullscreen(id); }, [select, setFullscreen]);
  const [renameReq, setRenameReq] = useState<{ id: string; n: number }>({ id: '', n: 0 });
  const [noteReq, setNoteReq] = useState<{ id: string; n: number }>({ id: '', n: 0 });
  const menu = useAgentMenu({
    onOpen: openAgent,
    onMessage: (id) => { openAgent(id); requestComposerFocus(id); },
    onRename: (id) => setRenameReq((r) => ({ id, n: r.n + 1 })),
    onEditNote: (id) => setNoteReq((r) => ({ id, n: r.n + 1 }))
  });
  const rowFor = (a: RosterAgent) => (
    <SidebarRow
      key={a.id}
      id={a.id}
      active={a.id === agent?.id}
      dragging={dragId === a.id}
      over={overId === a.id && !!dragId && dragId !== a.id}
      dragActive={!!dragId}
      onOpen={openAgent}
      onContextMenu={menu.open}
      renameRequest={renameReq.id === a.id ? renameReq.n : 0}
      noteRequest={noteReq.id === a.id ? noteReq.n : 0}
      drag={drag}
      scale={scale}
    />
  );
  // Roster: god agents first and ungrouped, everyone else bucketed by repo.
  // Insertion order is preserved inside each bucket (it's the user's own
  // drag-reorder from the floor strip) and buckets appear in first-seen order,
  // so the list doesn't reshuffle as statuses change.
  const isActive = (a: RosterAgent) => a.status !== 'idle' && a.status !== 'sleeping' && a.status !== 'ghost' && a.status !== 'success';
  const activeCount = agents.filter(isActive).length;
  const searching = query.trim().length > 0;
  const { gods, groups, teamGroups } = useMemo(() => {
    const q = query.trim().toLowerCase();
    const hasTeams = teamsFile.teams.length > 0;
    const shown = agents.filter((a) =>
      (filter === 'all' || isActive(a)) &&
      (!q || a.name.toLowerCase().includes(q) || (a.project ?? '').toLowerCase().includes(q)
        || (hasTeams && (teamOf(teamsFile, a.id)?.name ?? '').toLowerCase().includes(q))));
    // At least one team: the list groups by team only (orchestrator first, no
    // heading; one section per team in creation order; then "No team"). Empty
    // teams keep their heading on "All" with no query, so a new team is seen.
    if (hasTeams) {
      const byTeam = groupAgentsByTeam(shown, teamsFile, { showEmpty: filter === 'all' && !q });
      return { gods: byTeam.gods, groups: [] as [string, { label: string; members: RosterAgent[] }][], teamGroups: byTeam.groups };
    }
    const godList: RosterAgent[] = [];
    // Keyed by absolute repo root (identity); the label is carried alongside so
    // two same-named repos stay two groups but still read by name.
    const byRepo = new Map<string, { label: string; members: RosterAgent[] }>();
    for (const a of shown) {
      if (a.isGod) { godList.push(a); continue; }
      const key = repoKeyOf(a);
      const bucket = byRepo.get(key);
      if (bucket) bucket.members.push(a);
      else byRepo.set(key, { label: repoLabelOf(a), members: [a] });
    }
    return { gods: godList, groups: [...byRepo.entries()], teamGroups: null };
    // repoVersion: rebucket once the async main-repo lookups land.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agents, repoVersion, query, filter, teamsFile]);

  // Focus mode: adding (or removing) an agent changes the layout around the
  // focused terminal, but nothing re-fits it, so the grid stays wrong until the
  // user switches agent and back (a remount, hence a fresh fit). Re-fit on
  // every roster change. reflowTerminal only pokes the pty when cols/rows
  // actually moved and never scrolls, so a no-op roster change costs nothing.
  // Two passes: one after layout settles, one after the roster row has painted.
  const rosterKey = agents.map(a => a.id).join('\n');
  const focusedPtyId = agent?.ptyId;
  useEffect(() => {
    if (!focusedPtyId) return;
    const raf = requestAnimationFrame(() => requestAnimationFrame(() => reflowTerminal(focusedPtyId)));
    const late = setTimeout(() => reflowTerminal(focusedPtyId), 240);
    return () => { cancelAnimationFrame(raf); clearTimeout(late); };
  }, [rosterKey, focusedPtyId]);


  // Focus mode is pointing at something we cannot render. Re-home to another live
  // agent rather than dropping the user out; leave only when nothing is left.
  // In an effect, not in render: setState during render is a React anti-pattern,
  // and hard-nulling here defeated the store's re-homing the same way onKill did.
  // `refocusFullscreen`, NOT `setFullscreen`: this is the app following the user,
  // not the user telling the app what they want. Going through the explicit
  // toggle here wrote `prefersFocusMode = false` every time an agent went away,
  // which is the same "fix the store, then overwrite it from a call site" trap
  // that broke closing an agent in focus mode.
  useEffect(() => {
    if (agent && agent.ptyId) return;
    const s = useStore.getState();
    const next = s.agents.find((a) => a.id !== agent?.id && a.ptyId);
    s.refocusFullscreen(next?.id ?? null);
  }, [agent]);

  if (!agent || !agent.ptyId) return null;

  // No kill button here on purpose. Killing an agent is a destructive action
  // that belongs with the rest of its lifecycle controls in the docked panel;
  // sitting inches from the tab you click to switch agents, it was only ever a
  // mis-click waiting to happen. Exiting fullscreen is likewise already covered
  // twice over (Esc, and the terminal toolbar's own fullscreen toggle).
  const dark = appThemeNow === 'dark';
  const flipTheme = () => {
    const next = toggleAppTheme();
    void window.cth.updateConfig({ terminalTheme: next });
    // Every theme door tells the running TUIs, or a flip made here never reaches them.
    notifyThemeChangeAll(next === 'dark' ? 'dark' : 'light');
  };
  const openFromStore = (id: string) => { openAgent(id); setView('agents'); };
  return (
    <div style={{
      position: 'fixed', inset: 0,
      background: 'var(--cth-cream-100)',
      zIndex: 250,
      display: 'flex',
      flexDirection: 'column',
      paddingTop: 36  // leave room for macOS traffic lights / drag region
    }}>
      {/* The window's drag strip: plain, the same surface as the rail. */}
      <div
        ref={windowBarRef}
        className="cth-titlebar-drag cth-window-bar cth-window-bar-flat"
        data-window-bar-color="var(--cth-cream-200)"
        style={{
          position: 'absolute', top: 0, left: 0, right: 0, height: 36,
          background: 'var(--cth-cream-200)',
          userSelect: 'none'
        }}
      />

      <div style={{ flex: 1, minHeight: 0, display: 'flex', background: 'var(--cth-cream-200)' }}>
        <IconRail
          view={view}
          onView={setView}
          dark={dark}
          onToggleTheme={flipTheme}
          onSettings={() => window.dispatchEvent(new CustomEvent('cth:open-settings'))}
          listHidden={rosterCollapsed}
          onToggleList={toggleRoster}
        />
        {view === 'store' && <StoreNav section={storeSection} onSection={setStoreSection} />}
        {/* Unmounted rather than width:0 when collapsed — the roster renders a row
            per agent with live status, and keeping a hidden copy mounted would go
            on doing that work for a column nobody can see. */}
        {view === 'agents' && !rosterCollapsed && (
        <aside style={LIST_COLUMN_STYLE}>
          <SearchBar value={query} onChange={setQuery} onAdd={() => setAddAgentOpen(true)} addLabel={t('fullscreenTerminal.addAgent')} />
          <FilterTabs
            tabs={[
              { key: 'all', label: t('shell.all', 'Todos'), count: agents.length },
              { key: 'active', label: t('shell.active', 'Ativos'), count: activeCount }
            ]}
            value={filter}
            onChange={setFilter}
          />

          {menu.element}
          {teamModal && (
            <TeamModal teamId={teamModal.teamId} agents={agents} onClose={() => setTeamModal(null)} />
          )}
          <div className="cth-scroll-hidden" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: '4px 0 8px' }}>
            {/* The orchestrator runs the floor rather than a checkout: no repository section. */}
            {gods.map(rowFor)}
            {groups.map(([repoKey, { label, members }]) => (
              <div key={repoKey} title={repoKey}>
                <SectionLabel count={members.length}>{label}</SectionLabel>
                {members.map(rowFor)}
              </div>
            ))}
            {teamGroups?.map(({ key, team, agents: members }) => {
              // A query ignores collapse, so a match is never hidden; the
              // toggle is off meanwhile, so a click cannot flip the saved
              // state the person cannot see. An empty team has nothing to fold.
              const collapsed = !searching && members.length > 0 && collapsedTeams.has(key);
              return (
                <div key={key}>
                  <SectionLabel
                    count={members.length}
                    collapsed={collapsed}
                    toggleDisabled={searching}
                    onToggle={() => toggleTeamSection(key)}
                    title={team ? teamTooltip(team, t('teams.noScope')) : undefined}
                    actions={team ? (
                      <button
                        type="button"
                        onClick={() => setTeamModal({ teamId: team.id })}
                        title={t('teams.edit')}
                        aria-label={t('teams.editNamed', { name: team.name })}
                        style={{
                          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                          width: 20, height: 20, padding: 0, border: 'none', background: 'transparent',
                          color: 'var(--cth-ink-500)', cursor: 'pointer'
                        }}
                      ><Icon name="edit" /></button>
                    ) : undefined}
                  >{team ? team.name : t('teams.noTeam')}</SectionLabel>
                  {!collapsed && members.map(rowFor)}
                </div>
              );
            })}
            {gods.length === 0 && groups.length === 0 && !teamGroups?.length && (
              <div style={{ padding: '24px 16px', fontFamily: 'var(--cth-font-ui)', fontSize: 13, color: 'var(--cth-ink-500)', textAlign: 'center' }}>
                {t('shell.noMatch', 'Nenhum agente encontrado.')}
              </div>
            )}
            {/* Teams (stage 1): the one way in to create a team. Quiet, at the
                end of the list; the '+' beside the search still adds an agent.
                Hidden while a query filters the list. Colors in global.css.
                With zero teams this row is the one visible change to the list.
                The gap above is a margin outside the button and the padding is
                symmetric, so the hover band centres the label. */}
            {!searching && (
              <button
                type="button"
                data-team-new=""
                onClick={() => setTeamModal({ teamId: null })}
                style={{
                  display: 'flex', alignItems: 'center', gap: 6, width: '100%',
                  marginTop: 6, padding: '8px 14px', border: 'none', cursor: 'pointer',
                  fontFamily: 'var(--cth-font-ui)', fontSize: 12, textAlign: 'start'
                }}
              >{t('teams.newTeam')}</button>
            )}
          </div>

          {/* Last session's team, same as the floor strip — pinned to the bottom
              so it can't be scrolled out of reach behind a long roster. */}
          {(restorableAgents.length > 0 || autoRestoring) && (
            <div style={{
              flexShrink: 0, padding: 8, display: 'flex', flexDirection: 'column', gap: 6,
              borderTop: '1px solid var(--cth-ink-300)'
            }}>
              {autoRestoring && (
                // Same banner as the floor strip: terminals that open by
                // themselves need to say why.
                <div style={{
                  display: 'flex', alignItems: 'center', gap: 6,
                  padding: '4px 8px',
                  fontFamily: 'var(--cth-font-ui)', fontSize: 11,
                  color: 'var(--cth-ink-900)',
                  background: 'var(--cth-status-working)',
                  boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
                }}>
                  <Icon name="play" /> restoring your team…
                </div>
              )}
              {!autoRestoring && restorableAgents.length > 0 && (
                <PixelButton
                  variant="primary"
                  size="sm"
                  onClick={restoreTeam}
                  disabled={restoring}
                  style={{ width: '100%' }}
                  title={t('fullscreenTerminal.respawnTitle', { names: restorableAgents.map((a: Agent) => a.name).join(', ') })}
                >
                  <span style={{ display: 'inline-flex', gap: 6, alignItems: 'center' }}>
                    <Icon name="play" /> {restoring ? t('agentStrip.restoringTeam') : t('agentStrip.restoreTeam', { count: restorableAgents.length })}
                  </span>
                </PixelButton>
              )}
              {!autoRestoring && restorableAgents.length > 0 && (
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                  {restorableAgents.map((a: Agent) => (
                    <span
                      key={a.id}
                      title={`${a.name} — restorable from last session`}
                      style={{
                        display: 'inline-flex', alignItems: 'center', gap: 2,
                        height: 20, padding: '0 2px 0 6px',
                        fontFamily: 'var(--cth-font-ui)', fontSize: 11,
                        color: 'var(--cth-ink-700)', background: 'var(--cth-paper-100)',
                        boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)'
                      }}
                    >
                      {a.name}
                      <button
                        onClick={() => useStore.getState().removeRestorableAgent(a.id)}
                        title={`Dismiss ${a.name} — remove permanently from the restore list`}
                        aria-label={`Dismiss ${a.name}`}
                        style={{
                          display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
                          width: 14, height: 14, padding: 0, lineHeight: 1,
                          fontFamily: 'var(--cth-font-ui)', fontSize: 11,
                          color: 'var(--cth-ink-500)', background: 'transparent',
                          border: 'none', cursor: 'pointer'
                        }}
                      >✕</button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </aside>
        )}

        <div style={{
          flex: 1, minWidth: 0, minHeight: 0,
          display: 'flex', flexDirection: 'column',
          padding: view === 'store' ? 0 : 12, gap: 10,
          background: 'var(--cth-cream-100)'
        }}>
          {view === 'store' ? (
            <StoreScreen section={storeSection} config={config} onOpenAgent={openFromStore} />
          ) : agent.isGod ? (
            // Michael runs the floor from the command center — its tabs (tasks,
            // ask me, triggers, memory, graph…) are the whole point of selecting
            // him, and fullscreen used to drop them for a bare terminal.
            // Column so the panel's `height: 100%` resolves against a definite
            // height and `align-items: stretch` gives it the full width.
            <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
              <CommandCenterPanel agent={agent} fullscreen />
            </div>
          ) : (
            <>
              <Header agent={agent} onEdit={() => setEditAgentOpen(true)} />
              {editAgentOpen && (
                <EditAgentModal agent={agent} onClose={() => setEditAgentOpen(false)} />
              )}

              {/* #7C — pause / halt / steer. These only existed in the docked
                  sidebar, so going fullscreen took the operator controls away. */}
              <AgentControlStrip key={agent.id} agentId={agent.id} />

              <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
                <div style={{ flex: 1, minHeight: 0, display: 'flex' }}>
                  <PtyTerminalView
                    key={terminalInstanceKey(agent.ptyId, agent.terminalGeneration)}
                    ptyId={agent.ptyId}
                    provider={agent.provider}
                    onStreamData={parser}
                    onUserPrompt={(t) => {
                      updateAgent(agent.id, { lastPrompt: t });
                      if (t.trim().toLowerCase() === '/clear') {
                        updateAgent(agent.id, { contextTokens: 0, contextLimit: undefined, progress: 0 });
                      }
                      void window.cth.historyAdd({ agentId: agent.id, cwd: agent.cwd, text: t });
                    }}
                    fullscreen
                  />
                </div>
                <MessageQueueComposer agent={agent} />
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** THE ROSTER ROW, 0.5.3 (Pam's Classic cards, hive/shared/design/sidebar-free/
 *  final, card 1). Line 1: the name in the display face, BOSS, 1:1, the status
 *  chip. Line 2: the engine tile, the model, the context percent. Line 3: the
 *  eight segment gauge. Line 4: the ticket id and title. Line 5: the live
 *  action with its age. A CRASHED strip when the process died. Then the note,
 *  a paper block with the notepad glyph and one bullet per line, which opens
 *  the editor beside the row; a row with no note shows the add control on
 *  hover only.
 *
 *  Memoised and its own subscriber: it takes an id and reads the agent
 *  through `useAgent`, so a hook event on another agent never reaches this
 *  function; the ticket comes from the shared ledger and the age from the
 *  activity digest, each by id. */
export const SidebarRow = memo(function SidebarRow({
  id,
  active,
  dragging,
  over,
  dragActive,
  onOpen,
  onContextMenu,
  renameRequest,
  noteRequest,
  drag,
  scale
}: {
  id: string;
  active: boolean;
  dragging: boolean;
  over: boolean;
  dragActive: boolean;
  onOpen: (id: string) => void;
  onContextMenu: (e: React.MouseEvent, id: string) => void;
  /** A counter; a new value opens the name editor (the menu's Rename). */
  renameRequest: number;
  /** A counter; a new value opens the note editor (the menu's note item). */
  noteRequest: number;
  drag: RowDrag;
  scale: ReturnType<typeof rosterScale>;
}) {
  const { t } = useTranslation();
  const rtl = useRtl();
  const agent = useAgent(id);
  const setAgentNote = useStore(s => s.setAgentNote);
  const renameAgent = useStore(s => s.renameAgent);
  const openTaskDetail = useStore(s => s.openTaskDetail);
  const { tasks } = useTaskLedger(10_000);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const noteRef = useRef<HTMLDivElement>(null);
  const [notePosition, setNotePosition] = useState<{ left: number; top: number } | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [draft, setDraft] = useState('');

  // The editor rides the terminal's zoom, capped — it's a short note, not a
  // reading pane, and following the terminal all the way up turned it into a
  // banner wider than the roster itself.
  const noteFontSize = Math.min(useTerminalFontSize(), 14);
  const noteLabelSize = Math.max(8, Math.round(noteFontSize * 0.6));
  const noteWidth = Math.min(300, Math.round(noteFontSize * 20));
  const noteHeight = Math.round(noteFontSize * 9);
  const popoverHeight = noteHeight + noteLabelSize * 2 + 40;

  const typing = useHasTerminalDraft(agent?.ptyId);

  /** The ✎ button opens the editor beside the row — the bullets on the row are
   *  the summary, this is where you write them. EXPLICIT open only (v0.3.4). */
  const toggleEditor = useCallback(() => {
    if (notePosition) { setNotePosition(null); return; }
    if (dragActive) return;
    const rect = buttonRef.current?.getBoundingClientRect();
    if (!rect) return;
    setNotePosition({
      left: Math.min(rect.right + 6, window.innerWidth - noteWidth - 8),
      top: Math.max(8, Math.min(rect.top, window.innerHeight - popoverHeight - 8))
    });
  }, [notePosition, dragActive, noteWidth, popoverHeight]);
  // The menu's requests: each new count is one open.
  const seenNote = useRef(noteRequest);
  useEffect(() => {
    if (noteRequest === seenNote.current) return;
    seenNote.current = noteRequest;
    if (!notePosition) toggleEditor();
  }, [noteRequest, notePosition, toggleEditor]);
  const seenRename = useRef(renameRequest);
  const name = agent?.name ?? '';
  useEffect(() => {
    if (renameRequest === seenRename.current) return;
    seenRename.current = renameRequest;
    setDraft(name);
    setRenaming(true);
  }, [renameRequest, name]);

  if (!agent) return null;
  const bullets = (agent.note ?? '').split('\n').map(x => x.trim()).filter(Boolean);
  const pct = contextPercent(agent.contextTokens, agent.contextLimit);
  const ticket = ticketOf(tasks, agent.id);
  const crashed = agent.exit?.verdict === 'crashed';
  // What the agent says it is doing, else its status word: a waiting agent
  // with nothing to say is waiting, not idle (Pam's review of #36).
  const liveText = agent.action ? actionWords(agent.action, t) : t(labelKeyByStatus[agent.status]);
  // The row's second line: how it ended, your held draft, else the last thing
  // it said, else what it is doing.
  const lastSaid = (agent.recentAssistantText ?? '').split('\n').map(x => x.trim()).filter(Boolean).pop();
  const preview = agent.exit
    ? `${crashed ? t('agentRow.crashed') : agent.exit.verdict === 'finished' ? t('agentRow.finished') : t('agentRow.stopped')}${agent.exit.exitCode !== undefined ? ` · exit ${agent.exit.exitCode}` : agent.exit.signal !== undefined ? ` · signal ${agent.exit.signal}` : ''}`
    : typing ? t(labelKeyByStatus.typing) : (lastSaid || liveText);
  /** The add control for a row with no note: only while the row is hovered
   *  (global.css), so a control with nothing to edit never floats as a stray
   *  mark. The orchestrator has no note control, as before. */
  const noteAdd = !agent.isGod && bullets.length === 0 ? (
    <span
      data-note-add={agent.id}
      data-open={notePosition ? '' : undefined}
      role="button"
      tabIndex={0}
      onClick={(e) => { e.stopPropagation(); toggleEditor(); }}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); e.preventDefault(); toggleEditor(); }
      }}
      title={t('agentCard.addNote')}
      aria-label={t('agentCard.editNoteAria', { name: agent.name })}
      style={{ flexShrink: 0, display: 'inline-flex', color: 'var(--cth-ink-500)', cursor: 'pointer' }}
    ><NotepadGlyph size={12} /></span>
  ) : null;
  const commitRename = async () => {
    const next = draft.trim();
    setRenaming(false);
    if (!next || next === agent.name) return;
    await renameAgent(agent.id, next).catch(() => ({ ok: false }));
  };

  return (
    <>
      <button
        ref={buttonRef}
        draggable
        data-roster-row={agent.id}
        onDragStart={(e) => { drag.start(agent.id); e.dataTransfer.effectAllowed = 'move'; }}
        onDragOver={(e) => {
          if (!dragActive || dragging) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = 'move';
          drag.over(agent.id);
        }}
        onDragLeave={() => drag.leave(agent.id)}
        onDrop={(e) => { e.preventDefault(); drag.drop(agent.id); }}
        onDragEnd={drag.end}
        onClick={() => onOpen(agent.id)}
        onContextMenu={(e) => onContextMenu(e, agent.id)}
        aria-label={`${agent.name} · ${agent.project}`}
        aria-current={active ? 'true' : undefined}
        style={{
          width: '100%',
          padding: '9px 12px',
          background: active ? 'var(--cth-cream-200)' : 'transparent',
          border: 'none',
          borderRadius: 0,
          // Insertion cue on the hovered drop target.
          boxShadow: over ? 'inset 0 2px 0 var(--cth-accent)' : 'none',
          opacity: dragging ? 0.4 : 1,
          display: 'flex', alignItems: 'flex-start', gap: 12,
          cursor: dragActive ? 'grabbing' : 'pointer',
          position: 'relative',
          textAlign: 'left',
          fontFamily: 'var(--cth-font-ui)', fontSize: 13,
          color: 'var(--cth-ink-900)',
          transition: 'opacity 120ms ease'
        }}
      >
        {/* The creature, with the live state as a dot on its corner. */}
        <span style={{ position: 'relative', width: 42, height: 42, flexShrink: 0, display: 'inline-flex' }}>
          <SpritePortrait character={agent.character} size={42} />
          <span
            title={t(labelKeyByStatus[typing ? 'typing' : agent.status])}
            style={{
              position: 'absolute', right: 0, bottom: 1, width: 11, height: 11, borderRadius: 999,
              background: statusColor(typing ? 'typing' : agent.status),
              boxShadow: `0 0 0 2px ${active ? 'var(--cth-cream-200)' : 'var(--cth-cream-100)'}`
            }}
          />
        </span>
        <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
          {/* Line 1: name, role chip, age */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
            {renaming ? (
              <input
                autoFocus
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onClick={(e) => e.stopPropagation()}
                onBlur={() => { void commitRename(); }}
                onKeyDown={(e) => {
                  e.stopPropagation();
                  if (e.key === 'Enter') void commitRename();
                  if (e.key === 'Escape') setRenaming(false);
                }}
                aria-label={t('agentMenu.rename')}
                style={{
                  flex: 1, minWidth: 0, height: 22, padding: '1px 6px', boxSizing: 'border-box',
                  border: 'none', outline: 'none', background: 'var(--cth-paper-100)',
                  boxShadow: 'inset 0 0 0 1px var(--cth-accent)',
                  fontFamily: 'var(--cth-font-ui)', fontSize: 14, fontWeight: 600, color: 'var(--cth-ink-900)'
                }}
              />
            ) : (
              <span style={{
                flexShrink: 1, minWidth: 0,
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                fontSize: 14, fontWeight: 600, lineHeight: '20px'
              }}>{agent.name}</span>
            )}
            {!renaming && (agent.isGod || agent.description || agent.project) && (
              <span data-boss={agent.isGod ? '' : undefined} title={agent.description || agent.project} style={{
                flexShrink: 1, minWidth: 0, maxWidth: '55%',
                whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
                fontSize: 11, lineHeight: '18px', padding: '0 6px', borderRadius: 'var(--cth-radius-sm)',
                background: agent.isGod ? 'var(--cth-accent-soft)' : 'var(--cth-cream-200)',
                boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
                color: agent.isGod ? 'var(--cth-ink-900)' : 'var(--cth-ink-500)'
              }}>{agent.isGod ? t('shell.orchestrator', 'Orquestrador') : (agent.description || agent.project)}</span>
            )}
            {agent.onHold && (
              <span data-hold title={t('agentRow.oneOnOne')} style={{
                fontSize: 10, lineHeight: '16px', padding: '0 4px', flexShrink: 0, borderRadius: 'var(--cth-radius-sm)',
                background: 'var(--cth-cream-200)', color: 'var(--cth-ink-500)'
              }}>1:1</span>
            )}
            <span style={{ flex: 1 }} />
            <Ago ts={agent.exit ? agent.exit.at : agent.recentTextTs} style={{ flexShrink: 0, fontSize: 12, color: 'var(--cth-ink-500)' }} />
          </div>
          {/* Line 2: what it last said or is doing; a dead agent says how it ended */}
          <div data-live-line={agent.id} title={preview} style={{
            display: 'flex', alignItems: 'center', gap: 6, minWidth: 0,
            fontSize: 13, lineHeight: '18px',
            color: agent.exit && crashed ? 'var(--cth-coral)' : 'var(--cth-ink-500)'
          }}>
            {pct !== null && pct >= 70 && (
              <span data-context-pct title={t('agentRow.contextTitle', { pct })} style={{ flexShrink: 0, fontVariantNumeric: 'tabular-nums', fontWeight: 500, color: percentColor(pct) }}>{pct}%</span>
            )}
            <span style={{ flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{preview}</span>
            {noteAdd}
          </div>
          {/* Its ticket, when it has one */}
          {ticket && (
            <div data-ticket={ticket.id} style={{ display: 'flex', alignItems: 'center', gap: 6, minWidth: 0, fontSize: 12, lineHeight: '16px', color: 'var(--cth-ink-700)' }}>
              <span
                role="link" tabIndex={-1}
                onClick={(e) => { e.stopPropagation(); openTaskDetail(ticket.id); }}
                style={{ flexShrink: 0, fontFamily: 'var(--cth-font-mono)', fontSize: 11, color: 'var(--cth-accent-text)', cursor: 'pointer' }}
              >{ticket.id}</span>
              <span style={{ flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }} title={ticket.title}>{ticket.title}</span>
            </div>
          )}
          {/* The private note, when there is one: its first line, click to edit. */}
          {bullets.length > 0 && (
            <div
              data-agent-note={agent.id}
              role={agent.isGod ? undefined : 'button'}
              tabIndex={agent.isGod ? undefined : 0}
              onClick={agent.isGod ? undefined : (e) => { e.stopPropagation(); toggleEditor(); }}
              onKeyDown={agent.isGod ? undefined : (e) => {
                if (e.key === 'Enter' || e.key === ' ') { e.stopPropagation(); e.preventDefault(); toggleEditor(); }
              }}
              title={agent.isGod ? agent.note : t('agentCard.editNote')}
              aria-label={agent.isGod ? undefined : t('agentCard.editNoteAria', { name: agent.name })}
              style={{
                display: 'flex', gap: 6, alignItems: 'center', minWidth: 0,
                fontSize: 12, lineHeight: '16px', color: 'var(--cth-ink-700)', cursor: agent.isGod ? 'default' : 'pointer'
              }}
            >
              <NotepadGlyph size={11} style={{ opacity: 0.7, flexShrink: 0 }} />
              <span style={{ flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {bullets.join(' · ')}
              </span>
            </div>
          )}
        </div>
      </button>
      {notePosition && createPortal(
        <>
        {/* click-away backdrop — the editor stays until dismissed on purpose */}
        <div
          onClick={() => setNotePosition(null)}
          style={{ position: 'fixed', inset: 0, zIndex: 449, background: 'transparent' }}
        />
        <div
          ref={noteRef}
          onClick={(e) => e.stopPropagation()}
          style={{
            position: 'fixed',
            left: notePosition.left,
            top: notePosition.top,
            width: noteWidth,
            zIndex: 450,
            padding: 8,
            background: 'var(--cth-paper-100)',
            boxShadow: 'inset 0 0 0 1.5px var(--cth-ink-500), 4px 4px 0 rgba(26,19,32,0.25)',
            boxSizing: 'border-box'
          }}
        >
          <div style={{
            marginBottom: 6,
            fontFamily: 'var(--cth-font-display)',
            fontSize: noteLabelSize,
            lineHeight: `${Math.round(noteLabelSize * 1.5)}px`,
            color: 'var(--cth-ink-700)'
          }}>PRIVATE NOTE</div>
          {/* A textarea, not an input: the note is a bullet list, so Enter has
              to make a new line rather than doing nothing. */}
          <textarea
            dir={rtl ? 'auto' : undefined}
            autoFocus
            value={agent.note ?? ''}
            onChange={(e) => setAgentNote(agent.id, e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation(); // don't let Esc/typing reach the fullscreen handler
              if (e.key === 'Escape') {
                setNotePosition(null);
                buttonRef.current?.focus();
              }
            }}
            placeholder={t('agentStrip.notePlaceholder')}
            aria-label={t('agentCard.noteAria', { name: agent.name })}
            style={{
              width: '100%',
              height: noteHeight,
              padding: '5px 7px',
              border: 'none',
              outline: 'none',
              resize: 'vertical',
              boxSizing: 'border-box',
              background: 'var(--cth-cream-100)',
              boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
              fontFamily: 'var(--cth-font-mono)',
              fontSize: noteFontSize,
              lineHeight: `${Math.round(noteFontSize * 1.6)}px`,
              color: 'var(--cth-ink-900)'
            }}
          />
          <div style={{
            marginTop: 5, fontSize: 10, color: 'var(--cth-ink-500)'
          }}>{t('agentStrip.oneLineOneBullet')}</div>
        </div>
        </>,
        document.body
      )}
    </>
  );
});

function Header({ agent, onEdit }: { agent: Agent; onEdit: () => void }) {
  const { t } = useTranslation();
  // While the agent is being moved between offices its Kill is left out: it would be refused.
  const typing = useHasTerminalDraft(agent.ptyId);
  const archiveAgent = useStore((st) => st.archiveAgent);
  const [openState, setOpenState] = useState<'idle' | 'opening' | 'ok' | 'error'>('idle');

  /** Same action as the docked panel: open the OS terminal in this agent's
   *  working directory. Fullscreen had no way to do it, which is backwards —
   *  this is the mode where you are most likely to want a shell beside it. */
  const openTerminal = async () => {
    setOpenState('opening');
    try {
      const res = await window.cth.openTerminalAt(agent.worktreePath || agent.cwd);
      setOpenState(res.ok ? 'ok' : 'error');
    } catch { setOpenState('error'); }
    setTimeout(() => setOpenState('idle'), 1500);
  };

  /** Kill + archive, mirroring AgentDetailPanel. Confirmed, because it ends a
   *  running process. God is exempt: the floor respawns it immediately, so the
   *  button would read as "restart Michael" while looking like "close". */
  const onKill = async () => {
    if (!agent.ptyId) return;
    if (!confirm(t('agentDetail.killConfirm', { name: agent.name }))) return;
    await window.cth.killPty(agent.ptyId);
    disposeTerminal(agent.ptyId);
    // archiveAgent re-homes focus mode to the next agent, and only leaves it when
    // the last one is gone. Hard-nulling here threw that away, which is why
    // closing an agent from inside focus mode still dropped you to the sidebar
    // even after the store was fixed.
    archiveAgent(agent.id);
  };

  return (
    <div style={{
      display: 'flex', alignItems: 'center', gap: 12,
      padding: '4px 2px 10px',
      boxShadow: 'inset 0 -1px 0 var(--cth-ink-100)'
    }}>
      <SpritePortrait character={agent.character} size={32} />
      <span style={{ display: 'flex', flexDirection: 'column', minWidth: 0 }}>
        <span style={{
          fontFamily: 'var(--cth-font-ui)', fontSize: 15, fontWeight: 600, lineHeight: '20px',
          color: 'var(--cth-ink-900)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis'
        }}>{agent.name}</span>
        {(agent.description || agent.project) && (
          <span style={{
            fontFamily: 'var(--cth-font-ui)', fontSize: 12, lineHeight: '16px', color: 'var(--cth-ink-500)',
            whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', maxWidth: 420
          }}>{agent.description || agent.project}</span>
        )}
      </span>
      {/* Edit belongs with the NAME, not with the action cluster on the right:
          it changes who this agent is, and the right-hand group is things you do
          with the agent. Icon-only because it sits inside the identity line —
          the word "edit" there would push the path off. God is excluded, as
          everywhere else: his identity is the hive's, not the roster's. */}
      {!agent.isGod && (
        <PixelButton variant="secondary" size="sm" onClick={onEdit}>
          <span
            className="cth-tip cth-tip-left cth-tip-wrap"
            data-tip={`Edit ${agent.name}: their name and face, which engine they run on, and the briefing that tells them what they are for.`}
            aria-label={`Edit ${agent.name}`}
            style={{ display: 'inline-flex', alignItems: 'center', lineHeight: 0 }}
          >
            <Icon name="edit" />
          </span>
        </PixelButton>
      )}
      <span style={{
        fontSize: 12, color: 'var(--cth-ink-500)',
        whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
        maxWidth: 300
      }}>{agent.cwd}</span>
      <span style={{
        fontSize: 12, color: 'var(--cth-ink-700)',
        fontStyle: 'italic'
      }}>“{agent.description}”</span>
      <div style={{ marginLeft: 'auto', display: 'flex', alignItems: 'center', gap: 6 }}>
        {/* v0.3.4: the IDE opens from agent level — full Monaco editor + git
            diff over this agent's workspace. The id is passed EXPLICITLY:
            fullscreen does not change the selection, so leaving the IDE to infer
            its agent would open whichever agent happens to be selected in the
            sidebar rather than the one filling the screen. */}
        <PixelButton variant="secondary" size="sm" onClick={() => useStore.getState().setIdeOpen(true, agent.id)}>
          <span
            className="cth-tip cth-tip-wrap"
            data-tip={t('fullscreenTerminal.ideTip', { name: agent.name })}
            aria-label={t('fullscreenTerminal.openIdeAria')}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
          >
            <Icon name="code" /> {t('commandCenter.ide')}
          </span>
        </PixelButton>
        {/* Voice toggle is ALWAYS reachable in fullscreen — it controls Michael (the
            god orchestrator) globally, not the agent in view, so users can start a
            voice session even while a worker's terminal fills the screen. The cost
            HUD stays Michael-only (it belongs to his card). */}
        <RealtimeMichaelToggle />
        {agent.isGod && <CostHud compact />}
        <PixelButton variant="secondary" size="sm" onClick={openTerminal} disabled={openState === 'opening'}>
          <span
            className="cth-tip cth-tip-wrap"
            data-tip={t('fullscreenTerminal.openTerminalTip', { cwd: agent.worktreePath || agent.cwd })}
            aria-label={t('fullscreenTerminal.openTerminalAria')}
            style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
          >
            <Icon name="terminal" />
            {openState === 'opening' ? t('agentDetail.opening') : openState === 'ok' ? t('agentDetail.ok') : openState === 'error' ? t('agentDetail.err') : t('agentDetail.open')}
          </span>
        </PixelButton>
        {/* The badge is a STATUS, not a button, but it sits in a row of them.
            Its own box is 20px (lineHeight 18 + 2px padding) against the 24px
            every size="sm" PixelButton is fixed at, so the row read as ragged.
            Sized through the badge's own style prop rather than a wrapper: a
            wrapper only centres the 20px box inside 24px, it does not make the
            visible border match. */}
        <PixelBadge
          status={typing ? 'typing' : agent.status}
          style={{ height: 24, padding: '0 8px', lineHeight: '24px' }}
        />
        {!agent.isGod && (
          <PixelButton variant="destructive" size="sm" onClick={onKill}>
            {/* inline-flex + center: the other buttons hold TEXT, whose line box
                the button centres for free. A bare <Icon> is replaced-content
                sitting on the text baseline, so it rode low and overhung the
                24px box — the button measured the same as its neighbours while
                reading taller than them. */}
            <span
              title={t('fullscreenTerminal.closeAgent', { name: agent.name })}
              style={{ display: 'inline-flex', alignItems: 'center', lineHeight: 0 }}
            >
              <Icon name="x" />
            </span>
          </PixelButton>
        )}
      </div>
    </div>
  );
}
