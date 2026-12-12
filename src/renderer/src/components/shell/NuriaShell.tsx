/**
 * The app shell around the focused agent: a slim icon rail on the far left,
 * a list column beside it (agents, or the Store's sections), and the main pane.
 *
 * Written for Nuria Agents from the Nuria design system tokens; it shares no
 * code with any other product. Everything reads `--cth-*` tokens, so light and
 * dark follow the app theme.
 */
import type { CSSProperties, ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { StatusKind } from '../PixelBadge';

export type ShellView = 'agents' | 'store';
export type StoreSection = 'apps' | 'agents' | 'skills';

export const RAIL_WIDTH = 56;

/* ── icons: 24-unit strokes, drawn for this shell ─────────────────────────── */

function Svg({ children, size = 18 }: { children: ReactNode; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {children}
    </svg>
  );
}

export const ShellIcon = {
  chats: (s?: number) => <Svg size={s}><path d="M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H10l-4 3.5V16H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z" /><path d="M8.5 10.5h.01M12 10.5h.01M15.5 10.5h.01" /></Svg>,
  store: (s?: number) => <Svg size={s}><path d="M4 9.5 5.2 5h13.6L20 9.5" /><path d="M4 9.5a2.7 2.7 0 0 0 5.3 0 2.7 2.7 0 0 0 5.4 0 2.7 2.7 0 0 0 5.3 0" /><path d="M5.5 12.5V19h13v-6.5" /><path d="M10 19v-3.5h4V19" /></Svg>,
  sun: (s?: number) => <Svg size={s}><circle cx="12" cy="12" r="3.6" /><path d="M12 3v1.8M12 19.2V21M3 12h1.8M19.2 12H21M5.6 5.6l1.3 1.3M17.1 17.1l1.3 1.3M5.6 18.4l1.3-1.3M17.1 6.9l1.3-1.3" /></Svg>,
  moon: (s?: number) => <Svg size={s}><path d="M19.5 14.5A7.5 7.5 0 0 1 9.5 4.5a7.5 7.5 0 1 0 10 10z" /></Svg>,
  settings: (s?: number) => <Svg size={s}><circle cx="12" cy="12" r="2.8" /><path d="M12 3.5l1.6 1.9 2.4-.5.6 2.4 2.3.9-.6 2.4 1.6 1.9-1.6 1.9.6 2.4-2.3.9-.6 2.4-2.4-.5L12 20.5l-1.6-1.9-2.4.5-.6-2.4-2.3-.9.6-2.4L4.1 12l1.6-1.9-.6-2.4 2.3-.9.6-2.4 2.4.5z" /></Svg>,
  plus: (s?: number) => <Svg size={s}><path d="M12 5v14M5 12h14" /></Svg>,
  search: (s?: number) => <Svg size={s}><circle cx="11" cy="11" r="6" /><path d="m19.5 19.5-4-4" /></Svg>,
  apps: (s?: number) => <Svg size={s}><rect x="4" y="4" width="6.5" height="6.5" rx="1.5" /><rect x="13.5" y="4" width="6.5" height="6.5" rx="1.5" /><rect x="4" y="13.5" width="6.5" height="6.5" rx="1.5" /><path d="M16.75 13.5v6.5M13.5 16.75H20" /></Svg>,
  bot: (s?: number) => <Svg size={s}><rect x="5" y="8" width="14" height="11" rx="3" /><path d="M12 8V5M10 4.5h4" /><path d="M9.5 13h.01M14.5 13h.01" /></Svg>,
  book: (s?: number) => <Svg size={s}><path d="M4.5 5.5A1.5 1.5 0 0 1 6 4h12.5v14H6a1.5 1.5 0 0 0-1.5 1.5z" /><path d="M4.5 19.5A1.5 1.5 0 0 0 6 21h12.5v-3" /></Svg>,
  sidebar: (s?: number) => <Svg size={s}><rect x="3.5" y="4.5" width="17" height="15" rx="2" /><path d="M9 4.5v15" /></Svg>
};

/* ── rail ─────────────────────────────────────────────────────────────────── */

function RailButton({ active, label, onClick, children }: { active?: boolean; label: string; onClick: () => void; children: ReactNode }) {
  return (
    <button
      className="cth-titlebar-nodrag cth-tip"
      data-tip={label}
      aria-label={label}
      aria-current={active ? 'page' : undefined}
      onClick={onClick}
      style={{
        width: 36, height: 36, padding: 0, border: 'none', cursor: 'pointer',
        display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
        borderRadius: 'var(--cth-radius-md)',
        background: active ? 'var(--cth-cream-300)' : 'transparent',
        color: active ? 'var(--cth-ink-900)' : 'var(--cth-ink-500)'
      }}
    >{children}</button>
  );
}

export function IconRail({
  view, onView, dark, onToggleTheme, onSettings, listHidden, onToggleList
}: {
  view: ShellView;
  onView: (v: ShellView) => void;
  dark: boolean;
  onToggleTheme: () => void;
  onSettings: () => void;
  listHidden: boolean;
  onToggleList: () => void;
}) {
  const { t } = useTranslation();
  return (
    <nav style={{
      width: RAIL_WIDTH, flexShrink: 0, display: 'flex', flexDirection: 'column', alignItems: 'center',
      gap: 6, padding: '8px 0 12px', background: 'var(--cth-cream-200)'
    }}>
      <RailButton active={view === 'agents'} label={t('shell.agents', 'Agentes')} onClick={() => onView('agents')}>{ShellIcon.chats()}</RailButton>
      <RailButton active={view === 'store'} label={t('shell.store', 'Loja')} onClick={() => onView('store')}>{ShellIcon.store()}</RailButton>
      <div style={{ flex: 1 }} />
      <RailButton label={listHidden ? t('fullscreenTerminal.showAgentList') : t('fullscreenTerminal.hideAgentList')} onClick={onToggleList}>{ShellIcon.sidebar()}</RailButton>
      <RailButton label={dark ? t('fullscreenTerminal.lightTheme') : t('fullscreenTerminal.darkTheme')} onClick={onToggleTheme}>{dark ? ShellIcon.sun() : ShellIcon.moon()}</RailButton>
      <RailButton label={t('shell.settings', 'Configurações')} onClick={onSettings}>{ShellIcon.settings()}</RailButton>
    </nav>
  );
}

/* ── list column pieces ───────────────────────────────────────────────────── */

export const LIST_COLUMN_STYLE: CSSProperties = {
  width: 'clamp(260px, 18vw, 340px)', flexShrink: 0,
  display: 'flex', flexDirection: 'column', minHeight: 0,
  background: 'var(--cth-cream-100)',
  boxShadow: 'inset 1px 0 0 var(--cth-ink-100), inset -1px 0 0 var(--cth-ink-100)'
};

export function SearchBar({ value, onChange, onAdd, addLabel }: {
  value: string; onChange: (v: string) => void; onAdd?: () => void; addLabel?: string;
}) {
  const { t } = useTranslation();
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '12px 12px 8px' }}>
      <label style={{
        flex: 1, minWidth: 0, height: 34, display: 'flex', alignItems: 'center', gap: 8, padding: '0 10px',
        borderRadius: 'var(--cth-radius-md)', background: 'var(--cth-cream-200)', color: 'var(--cth-ink-500)'
      }}>
        {ShellIcon.search(16)}
        <input
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={t('shell.search', 'Buscar')}
          aria-label={t('shell.search', 'Buscar')}
          style={{
            flex: 1, minWidth: 0, height: '100%', border: 'none', outline: 'none', background: 'transparent',
            borderRadius: 0, padding: 0, fontFamily: 'var(--cth-font-ui)', fontSize: 14, color: 'var(--cth-ink-900)'
          }}
        />
      </label>
      {onAdd && (
        <button
          onClick={onAdd}
          title={addLabel}
          aria-label={addLabel}
          style={{
            width: 34, height: 34, flexShrink: 0, padding: 0, border: 'none', cursor: 'pointer',
            borderRadius: 'var(--cth-radius-pill)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
            background: 'var(--cth-ink-900)', color: 'var(--cth-cream-50)'
          }}
        >{ShellIcon.plus(18)}</button>
      )}
    </div>
  );
}

export function FilterTabs<K extends string>({ tabs, value, onChange }: {
  tabs: ReadonlyArray<{ key: K; label: string; count?: number }>; value: K; onChange: (k: K) => void;
}) {
  return (
    <div role="tablist" style={{ display: 'flex', gap: 16, padding: '0 14px', boxShadow: 'inset 0 -1px 0 var(--cth-ink-100)' }}>
      {tabs.map((tab) => {
        const on = tab.key === value;
        return (
          <button
            key={tab.key}
            role="tab"
            aria-selected={on}
            onClick={() => onChange(tab.key)}
            style={{
              padding: '8px 0 9px', border: 'none', background: 'transparent', cursor: 'pointer', borderRadius: 0,
              fontFamily: 'var(--cth-font-ui)', fontSize: 13, fontWeight: on ? 600 : 400,
              color: on ? 'var(--cth-ink-900)' : 'var(--cth-ink-500)',
              boxShadow: on ? 'inset 0 -2px 0 var(--cth-ink-900)' : 'none'
            }}
          >
            {tab.label}
            {tab.count !== undefined && <span style={{ marginLeft: 6, color: 'var(--cth-ink-500)', fontWeight: 400 }}>{tab.count}</span>}
          </button>
        );
      })}
    </div>
  );
}

/** A list heading. Without `onToggle` it is plain text, as it always was. With
 *  `onToggle` (team sections) the label and count become a button with
 *  `aria-expanded` and the ▸/▾ glyphs the archived section uses; `actions` sit
 *  beside that button (never inside it) and are revealed on hover by CSS
 *  (`[data-section-actions]` in global.css), not by JS hover handlers. */
export function SectionLabel({ children, count, collapsed, onToggle, toggleDisabled, title, actions }: {
  children: ReactNode;
  count?: number;
  collapsed?: boolean;
  onToggle?: () => void;
  /** Keep the heading but ignore clicks (a search shows every match). */
  toggleDisabled?: boolean;
  title?: string;
  actions?: ReactNode;
}) {
  if (onToggle) {
    // An empty section has no rows to fold: no chevron and no toggle.
    const empty = count === 0;
    const canToggle = !toggleDisabled && !empty;
    return (
      <div data-section-heading="" title={title} style={{
        display: 'flex', alignItems: 'center', gap: 4, padding: '14px 10px 6px 10px',
        fontFamily: 'var(--cth-font-ui)', fontSize: 12, color: 'var(--cth-ink-500)'
      }}>
        <button
          type="button"
          aria-expanded={canToggle ? !collapsed : undefined}
          aria-disabled={canToggle ? undefined : true}
          onClick={canToggle ? onToggle : undefined}
          style={{
            flex: 1, minWidth: 0, display: 'flex', alignItems: 'baseline', gap: 6,
            padding: '0 4px', border: 'none', background: 'transparent', cursor: canToggle ? 'pointer' : 'default',
            font: 'inherit', color: 'inherit', textAlign: 'start'
          }}
        >
          <span aria-hidden style={{ width: 10, flexShrink: 0, opacity: toggleDisabled ? 0.4 : 1 }}>{empty ? '' : collapsed ? '▸' : '▾'}</span>
          <span style={{ minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{children}</span>
          {count !== undefined && <span>{count}</span>}
        </button>
        {actions && <span data-section-actions="" style={{ display: 'inline-flex', flexShrink: 0 }}>{actions}</span>}
      </div>
    );
  }
  return (
    <div style={{
      display: 'flex', alignItems: 'baseline', gap: 6, padding: '14px 14px 6px',
      fontFamily: 'var(--cth-font-ui)', fontSize: 12, color: 'var(--cth-ink-500)'
    }}>
      <span style={{ minWidth: 0, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{children}</span>
      {count !== undefined && <span>{count}</span>}
    </div>
  );
}

/** The dot on an avatar's corner. */
export function statusColor(status: StatusKind): string {
  switch (status) {
    case 'working': case 'thinking': case 'compacting': return 'var(--cth-status-success)';
    case 'waiting': case 'typing': return 'var(--cth-status-working)';
    case 'blocked': case 'looping': return 'var(--cth-status-blocked)';
    default: return 'var(--cth-status-idle)';
  }
}

export function NavItem({ active, icon, label, onClick }: { active: boolean; icon: ReactNode; label: string; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      style={{
        width: '100%', height: 34, display: 'flex', alignItems: 'center', gap: 10, padding: '0 10px',
        border: 'none', cursor: 'pointer', borderRadius: 'var(--cth-radius-md)', textAlign: 'left',
        background: active ? 'var(--cth-cream-200)' : 'transparent',
        boxShadow: active ? 'inset 0 0 0 1px var(--cth-ink-100)' : 'none',
        fontFamily: 'var(--cth-font-ui)', fontSize: 14, color: active ? 'var(--cth-ink-900)' : 'var(--cth-ink-700)'
      }}
    >
      <span style={{ display: 'inline-flex', color: 'var(--cth-ink-500)' }}>{icon}</span>
      {label}
    </button>
  );
}
