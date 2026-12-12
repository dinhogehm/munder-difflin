/**
 * TEAM DIALOG (teams, stage 1): create or edit one team. A team is a name plus
 * a scope of work, the text its members and the orchestrator read. Membership
 * is edited here as a checklist of the agents in this window that may join a
 * team (never the orchestrator, the prep assistant or a temp).
 *
 * Main is the only writer of teams.json. Membership goes out as `add` and
 * `remove` deltas, never as a full list: this window does not see archived
 * agents or another window's agents, and a full list would drop them.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { PixelPanel } from './PixelPanel';
import { PixelButton } from './PixelButton';
import { applyTeamsResult, teamsErrorKey, useTeams } from '@/store/teams';
import {
  TEAM_NAME_MAX,
  TEAM_SCOPE_MAX,
  canAssign,
  findTeam,
  sanitizeTeamName,
  teamNameTaken,
  teamOf,
  type Team
} from '@shared/teams';

export interface TeamModalAgent {
  id: string;
  name: string;
  isGod?: boolean;
  isAssistant?: boolean;
}

export interface TeamModalProps {
  /** The team to edit, or null to create one. */
  teamId: string | null;
  /** The agents of this window; the checklist keeps only those that can join. */
  agents: readonly TeamModalAgent[];
  onClose: () => void;
}

export function TeamModal({ teamId, agents, onClose }: TeamModalProps) {
  const { t } = useTranslation();
  const file = useTeams((s) => s.file);
  // The team as it was when the dialog opened; a broadcast that deletes it
  // closes the dialog (below) rather than turning an edit into a create.
  const initial = useMemo<Team | null>(() => (teamId ? findTeam(useTeams.getState().file, teamId) : null), [teamId]);
  const editing = !!teamId;
  const [name, setName] = useState(initial?.name ?? '');
  const [scope, setScope] = useState(initial?.scope ?? '');
  const assignable = useMemo(() => agents.filter((a) => canAssign(a)), [agents]);
  // The membership shown when the dialog opened. Save sends only what the
  // person changed against THIS set, so a change made elsewhere meanwhile to an
  // agent left untouched here is never reverted.
  const [initialChecked] = useState<ReadonlySet<string>>(() => new Set(
    teamId ? assignable.filter((a) => teamOf(useTeams.getState().file, a.id)?.id === teamId).map((a) => a.id) : []
  ));
  const [checked, setChecked] = useState<Set<string>>(() => new Set(initialChecked));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);

  // Focus moves into the dialog on open and back to the opener (the pencil or
  // "+ New team") on close. After a delete the pencil is gone with its
  // heading, so focus falls back to "+ New team".
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    nameRef.current?.focus();
    return () => {
      if (opener && opener.isConnected) { opener.focus(); return; }
      document.querySelector<HTMLElement>('[data-team-new]')?.focus();
    };
  }, []);
  // Escape closes from anywhere while the dialog is open, also after a click
  // on the backdrop moved focus to the page. Capture, so the fullscreen
  // terminal's window-level handler does not also close the view underneath.
  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.preventDefault();
      e.stopImmediatePropagation();
      onClose();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  useEffect(() => {
    if (editing && !findTeam(file, teamId)) onClose();
  }, [editing, file, teamId, onClose]);

  const cleanName = sanitizeTeamName(name);
  const taken = !!cleanName && teamNameTaken(file, cleanName, teamId);
  const nameLength = Array.from(name).length;
  const scopeLength = Array.from(scope).length;
  const membersChanged = checked.size !== initialChecked.size || [...checked].some((id) => !initialChecked.has(id));
  const dirty = name !== (initial?.name ?? '') || scope !== (initial?.scope ?? '') || membersChanged;
  // An edit with nothing changed has nothing to save.
  const canSave = !!cleanName && !taken && !busy && (!editing || dirty);

  const toggle = (id: string) => setChecked((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });

  const errorText = (code: string | undefined): string => t(teamsErrorKey(code));

  const save = async () => {
    if (!canSave) return;
    // Deltas against the membership shown when the dialog opened: only the
    // boxes the person actually changed go out.
    const add: string[] = [];
    const remove: string[] = [];
    for (const a of assignable) {
      const was = initialChecked.has(a.id);
      if (checked.has(a.id) && !was) add.push(a.id);
      if (!checked.has(a.id) && was) remove.push(a.id);
    }
    setBusy(true);
    setError(null);
    try {
      const res = await window.cth.teamsUpsert({
        ...(teamId ? { id: teamId } : {}),
        name: cleanName,
        scope,
        add,
        remove
      });
      if (applyTeamsResult(res)) onClose();
      else setError(errorText(res?.error));
    } catch {
      setError(errorText(undefined));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    if (!teamId) return;
    // Counted among the agents this window shows (the heading's count), not the
    // file's entries, which can include archived agents or other windows'.
    const current = useTeams.getState().file;
    const count = agents.filter((a) => !a.isGod && teamOf(current, a.id)?.id === teamId).length;
    const teamName = findTeam(current, teamId)?.name ?? initial?.name ?? '';
    if (!window.confirm(t('teams.deleteConfirm', { count, name: teamName }))) return;
    setBusy(true);
    setError(null);
    try {
      const res = await window.cth.teamsDelete(teamId);
      if (applyTeamsResult(res)) onClose();
      else setError(errorText(res?.error));
    } catch {
      setError(errorText(undefined));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      // A click outside closes only when nothing typed or ticked would be lost.
      onClick={() => { if (!dirty) onClose(); }}
      style={{
        position: 'fixed', inset: 0,
        background: 'rgba(26, 19, 32, 0.6)',
        display: 'flex', alignItems: 'center', justifyContent: 'center',
        zIndex: 500
      }}
    >
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={editing ? t('teams.editTitle') : t('teams.createTitle')}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          // Escape is handled by the window listener above.
          if (e.key === 'Tab') trapTab(e, dialogRef.current);
        }}
        style={{ width: 520, maxWidth: '95vw' }}
      >
        <PixelPanel variant="dialog" title={editing ? t('teams.editTitle') : t('teams.createTitle')} style={{ padding: 16 }} noPadding>
          <div style={{
            display: 'flex', flexDirection: 'column', gap: 14,
            padding: 16, maxHeight: '86vh', overflowY: 'auto'
          }}>
            <label style={fieldStyle}>
              {/* A counter like the scope's, so a name that stops at the limit reads as full, not broken. */}
              <span style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                <span style={labelStyle}>{t('teams.nameLabel')}</span>
                <span style={{ ...hintStyle, ...(nameLength >= TEAM_NAME_MAX ? { color: 'var(--cth-coral)' } : null) }}>{nameLength}/{TEAM_NAME_MAX}</span>
              </span>
              <input
                ref={nameRef}
                value={name}
                maxLength={TEAM_NAME_MAX}
                onChange={(e) => setName(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') void save(); }}
                className="cth-input"
                style={inputStyle}
              />
              {/* One line is always reserved, so the hint does not shift the dialog. */}
              <span aria-live="polite" style={{ ...hintStyle, color: 'var(--cth-coral)', minHeight: '1.4em', lineHeight: '1.4em' }}>
                {taken ? t('teams.errors.nameTaken') : ''}
              </span>
            </label>

            <label style={fieldStyle}>
              <span style={{ display: 'flex', justifyContent: 'space-between', gap: 8 }}>
                <span style={labelStyle}>{t('teams.scopeLabel')}</span>
                <span style={{ ...hintStyle, ...(scopeLength >= TEAM_SCOPE_MAX ? { color: 'var(--cth-coral)' } : null) }}>{scopeLength}/{TEAM_SCOPE_MAX}</span>
              </span>
              <textarea
                value={scope}
                maxLength={TEAM_SCOPE_MAX}
                onChange={(e) => setScope(e.target.value)}
                placeholder={t('teams.scopePlaceholder')}
                rows={5}
                className="cth-input"
                style={{ ...inputStyle, resize: 'vertical', minHeight: 96 }}
              />
              <span style={hintStyle}>{t('teams.scopeHelp')}</span>
            </label>

            <div style={fieldStyle}>
              <span style={labelStyle}>{t('teams.membersLabel')}</span>
              {assignable.length === 0 ? (
                <span style={hintStyle}>{t('teams.noAssignable')}</span>
              ) : (
                <div style={{
                  display: 'flex', flexDirection: 'column',
                  maxHeight: 240, overflowY: 'auto',
                  background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)'
                }}>
                  {assignable.map((a) => {
                    const other = teamOf(file, a.id);
                    const onOther = !!other && other.id !== teamId;
                    const on = checked.has(a.id);
                    return (
                      <label key={a.id} style={{
                        display: 'flex', alignItems: 'center', gap: 8, padding: '6px 8px',
                        fontFamily: 'var(--cth-font-ui)', fontSize: 13, color: 'var(--cth-ink-900)', cursor: 'pointer'
                      }}>
                        <input type="checkbox" checked={on} onChange={() => toggle(a.id)} />
                        <span style={{ flex: 1, minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{a.name}</span>
                        {onOther && (
                          <span style={{ ...hintStyle, color: on ? 'var(--cth-coral)' : 'var(--cth-ink-500)', flexShrink: 0 }}>
                            {on ? t('teams.movesFrom', { name: other.name }) : t('teams.onTeam', { name: other.name })}
                          </span>
                        )}
                      </label>
                    );
                  })}
                </div>
              )}
            </div>

            {error && <div role="alert" style={{ ...hintStyle, color: 'var(--cth-coral)' }}>{error}</div>}

            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              {editing && (
                <PixelButton variant="destructive" size="md" onClick={() => void remove()} disabled={busy}>
                  {t('teams.delete')}
                </PixelButton>
              )}
              <span style={{ flex: 1 }} />
              <PixelButton variant="ghost" size="md" onClick={onClose}>{t('teams.cancel')}</PixelButton>
              <PixelButton variant="primary" size="md" onClick={() => void save()} disabled={!canSave}>
                {editing ? t('teams.save') : t('teams.create')}
              </PixelButton>
            </div>
          </div>
        </PixelPanel>
      </div>
    </div>
  );
}

/** Keep Tab and Shift+Tab inside the dialog. */
function trapTab(e: KeyboardEvent<HTMLDivElement>, root: HTMLElement | null): void {
  if (!root) return;
  const items = Array.from(root.querySelectorAll<HTMLElement>(
    'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])'
  )).filter((el) => el.offsetParent !== null || el === document.activeElement);
  if (!items.length) { e.preventDefault(); return; }
  const first = items[0];
  const last = items[items.length - 1];
  const active = document.activeElement;
  if (e.shiftKey && (active === first || !root.contains(active))) { e.preventDefault(); last.focus(); }
  else if (!e.shiftKey && (active === last || !root.contains(active))) { e.preventDefault(); first.focus(); }
}

const fieldStyle: CSSProperties = { display: 'flex', flexDirection: 'column', gap: 6 };

const labelStyle: CSSProperties = {
  fontFamily: 'var(--cth-font-ui)', fontSize: 12, fontWeight: 600, color: 'var(--cth-ink-700)'
};

const hintStyle: CSSProperties = {
  fontFamily: 'var(--cth-font-ui)', fontSize: 11, color: 'var(--cth-ink-500)'
};

const inputStyle: CSSProperties = {
  width: '100%',
  padding: '6px 8px 4px',
  background: 'var(--cth-paper-100)',
  border: 'none',
  // The 1px border and the 2px focus ring come from .cth-input (global.css).
  fontFamily: 'var(--cth-font-ui)',
  fontSize: 14,
  color: 'var(--cth-ink-900)',
  outline: 'none',
  boxSizing: 'border-box'
};
