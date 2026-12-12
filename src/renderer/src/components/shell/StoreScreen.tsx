/**
 * The Store: one place for what agents can work with. Apps are the existing
 * Integrations screen, Skills the existing skills browser, Agents the team you
 * have plus the door to hire another, with the app's own skill library and
 * agent templates above them.
 */
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AGENT_TEMPLATES, TEMPLATE_CATEGORY_LABEL, TEMPLATE_CATEGORY_ORDER, templateManifest, type AgentTemplate, type TemplateCategory } from '@shared/agentTemplates';
import { validateHireManifest, type HireManifest } from '@shared/hire';
import { importErrorFile, isDraftForApproval, manifestSummary, templateSummary } from '@shared/storeDetails';
import type { LibraryItem } from '../../../../preload';
import { IntegrationsScreen } from '../integrations/IntegrationsScreen';
import type { HubTab } from '../integrations/integrationsHub';
import { SkillsTab } from '../SkillsTab';
import { SpritePortrait } from '../SpritePortrait';
import { useStore } from '@/store/store';
import type { HarnessConfig } from '@/store/config';
import { BriefingBox, DetailField, DetailNote, DetailsDialog, ExternalLink, SummaryRows } from './StoreDetails';
import { LIST_COLUMN_STYLE, NavItem, ShellIcon, statusColor, type StoreSection } from './NuriaShell';

/** What the side menu asks the Apps screen for: a part, and a count that makes each ask new. */
export type HubAsk = { tab: HubTab; n: number };

const HUB_TABS: readonly HubTab[] = ['apps', 'providers', 'keys'];

/** A part of Apps, one step in under it. */
function SubNavItem({ active, label, onClick }: { active: boolean; label: string; onClick: () => void }) {
  return (
    <button
      onClick={onClick}
      aria-current={active ? 'page' : undefined}
      data-store-subnav
      style={{
        width: '100%', height: 30, display: 'flex', alignItems: 'center', padding: '0 10px 0 36px',
        border: 'none', cursor: 'pointer', borderRadius: 'var(--cth-radius-md)', textAlign: 'left',
        background: active ? 'var(--cth-cream-200)' : 'transparent',
        boxShadow: active ? 'inset 0 0 0 1px var(--cth-ink-100)' : 'none',
        fontFamily: 'var(--cth-font-ui)', fontSize: 13, color: active ? 'var(--cth-ink-900)' : 'var(--cth-ink-700)',
        overflow: 'hidden', whiteSpace: 'nowrap', textOverflow: 'ellipsis'
      }}
    >
      {label}
    </button>
  );
}

export function StoreNav({ section, onSection, hub, onHub }: {
  section: StoreSection; onSection: (s: StoreSection) => void;
  /** The part of Apps on show, and the ask for another. */
  hub: HubTab; onHub: (tab: HubTab) => void;
}) {
  const { t } = useTranslation();
  const openHub = (tab: HubTab) => { onSection('apps'); onHub(tab); };
  return (
    <aside style={LIST_COLUMN_STYLE}>
      <div style={{ padding: '16px 14px 10px', fontFamily: 'var(--cth-font-ui)', fontSize: 15, fontWeight: 600, color: 'var(--cth-ink-900)' }}>
        {t('shell.store', 'Loja')}
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 2, padding: '0 8px' }}>
        <NavItem active={false} icon={ShellIcon.apps(16)} label={t('shell.apps', 'Apps')} onClick={() => openHub('apps')} />
        {HUB_TABS.map((tab) => (
          <SubNavItem key={tab} active={section === 'apps' && hub === tab} label={t(`integrations.hub.tab.${tab}`)} onClick={() => openHub(tab)} />
        ))}
        <NavItem active={section === 'agents'} icon={ShellIcon.bot(16)} label={t('shell.agents', 'Agentes')} onClick={() => onSection('agents')} />
        <NavItem active={section === 'skills'} icon={ShellIcon.book(16)} label={t('shell.skills', 'Habilidades')} onClick={() => onSection('skills')} />
      </div>
    </aside>
  );
}

function Page({ title, subtitle, action, children }: { title: string; subtitle: string; action?: ReactNode; children: ReactNode }) {
  return (
    <div className="cth-scroll-hidden" style={{ flex: 1, minWidth: 0, minHeight: 0, overflowY: 'auto' }}>
      <div style={{ maxWidth: 920, margin: '0 auto', padding: '32px 32px 48px' }}>
        <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', gap: '12px 16px', marginBottom: 20 }}>
          {/* The text keeps a readable width; the action group drops under it instead of squeezing it. */}
          <div style={{ flex: '1 1 280px', minWidth: 0 }}>
            <h1 style={{ margin: 0, fontFamily: 'var(--cth-font-ui)', fontSize: 22, fontWeight: 600, color: 'var(--cth-ink-900)' }}>{title}</h1>
            <p style={{ margin: '4px 0 0', fontFamily: 'var(--cth-font-ui)', fontSize: 14, color: 'var(--cth-ink-500)' }}>{subtitle}</p>
          </div>
          {action}
        </div>
        {children}
      </div>
    </div>
  );
}

function SectionHead({ title, count, action }: { title: string; count?: number; action?: ReactNode }) {
  return (
    <div style={{
      display: 'flex', alignItems: 'baseline', gap: 8, margin: '28px 0 8px', paddingTop: 20,
      boxShadow: 'inset 0 1px 0 var(--cth-ink-100)', fontFamily: 'var(--cth-font-ui)'
    }}>
      <span style={{ fontSize: 15, fontWeight: 600, color: 'var(--cth-ink-900)' }}>{title}</span>
      {count !== undefined && <span style={{ fontSize: 13, color: 'var(--cth-ink-500)' }}>{count}</span>}
      {action && <span style={{ marginLeft: 'auto' }}>{action}</span>}
    </div>
  );
}

function AddButton({ state, onClick, label }: { state: 'idle' | 'busy' | 'done'; onClick: () => void; label: string }) {
  const { t } = useTranslation();
  const done = state === 'done';
  return (
    <button
      onClick={onClick}
      disabled={state !== 'idle'}
      style={{
        flexShrink: 0, height: 30, padding: '0 12px', display: 'inline-flex', alignItems: 'center', gap: 6,
        border: 'none', borderRadius: 'var(--cth-radius-md)', cursor: state === 'idle' ? 'pointer' : 'default',
        background: done ? 'transparent' : 'var(--cth-cream-200)',
        boxShadow: done ? 'none' : 'inset 0 0 0 1px var(--cth-ink-100)',
        fontFamily: 'var(--cth-font-ui)', fontSize: 13, fontWeight: 500,
        color: done ? 'var(--cth-ink-500)' : 'var(--cth-ink-900)'
      }}
    >
      {done ? '✓' : ShellIcon.plus(14)}
      {state === 'busy' ? t('shell.adding', 'Importando…') : done ? t('shell.added', 'Importado') : label}
    </button>
  );
}

/**
 * One catalog row. The text is a button that opens the details (Enter and Space
 * work as on any button); the action is its sibling, since a button cannot sit
 * inside a button. The name wraps and takes priority; the role and the result
 * clamp to two lines, with the full text in the tooltip and in the details.
 */
function CatalogRow({ icon, title, meta, description, action, onOpen }: {
  icon: ReactNode; title: string; meta?: string; description: string; action: ReactNode; onOpen: () => void;
}) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '4px 0', minWidth: 0, fontFamily: 'var(--cth-font-ui)' }}>
      <button
        type="button"
        className="cth-store-row-open"
        onClick={onOpen}
        title={[title, meta, description].filter(Boolean).join('. ')}
        aria-haspopup="dialog"
        style={{
          flex: 1, minWidth: 0, display: 'flex', alignItems: 'center', gap: 12, padding: '6px 8px', border: 'none',
          cursor: 'pointer', textAlign: 'left', font: 'inherit', color: 'inherit'
        }}
      >
        <span style={{ width: 40, height: 40, flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>{icon}</span>
        <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
          <span className="cth-store-clamp2" style={{ fontSize: 14, fontWeight: 600, lineHeight: '19px', color: 'var(--cth-ink-900)' }}>{title}</span>
          {meta && <span className="cth-store-clamp2" title={meta} style={{ fontSize: 13, lineHeight: '18px', color: 'var(--cth-ink-700)' }}>{meta}</span>}
          <span className="cth-store-clamp2" title={description} style={{ fontSize: 13, lineHeight: '18px', color: 'var(--cth-ink-500)' }}>{description}</span>
        </span>
      </button>
      {action}
    </div>
  );
}

const GRID = { display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(380px, 1fr))', columnGap: 24 } as const;

const CATEGORY_TINT: Record<string, string> = {
  coding: 'sky', design: 'lilac', product: 'lilac', documents: 'peach', writing: 'peach', productivity: 'lemon', operations: 'mint'
};

function SkillGlyph({ category }: { category: string }) {
  const tint = CATEGORY_TINT[category] ?? 'mint';
  return (
    <span style={{
      width: 36, height: 36, borderRadius: 'var(--cth-radius-md)', display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      background: `var(--cth-${tint})`, color: '#FFFFFF'
    }}>{ShellIcon.book(18)}</span>
  );
}

/** The skill library that ships with the app (main/skillLibrary.ts). */
function SkillLibrary() {
  const { t } = useTranslation();
  const [items, setItems] = useState<LibraryItem[] | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  // The failed install's id travels with the message, so one skill's error is not shown in another's dialog.
  const [error, setError] = useState<{ id: string; message: string } | null>(null);
  const [detail, setDetail] = useState<LibraryItem | null>(null);
  const load = useCallback(async () => {
    try { setItems(await window.cth.skillsLibrary()); } catch { setItems([]); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const install = async (id: string) => {
    setBusy(id); setError(null);
    try {
      const r = await window.cth.skillsInstallLibrary(id);
      if (!r.ok) setError({ id, message: r.error });
    } catch (e) { setError({ id, message: (e as Error).message }); }
    setBusy(null);
    await load();
  };
  if (!items || items.length === 0) return null;
  const countOf = (it: LibraryItem): string => it.kind === 'pack' && it.installed > 0 && it.installed < it.total
    ? `${it.description} (${it.installed}/${it.total})`
    : it.description;
  // The row shows the live item, so the dialog's button follows an install that finishes while it is open.
  const open = detail ? items.find((x) => x.id === detail.id) ?? detail : null;
  return (
    <>
      <SectionHead title={t('shell.library', 'Biblioteca')} count={items.length} />
      {error && <div role="alert" style={{ margin: '4px 8px', fontFamily: 'var(--cth-font-ui)', fontSize: 13, color: 'var(--cth-coral)' }}>{error.message}</div>}
      <div style={GRID}>
        {items.map((it) => (
          <CatalogRow
            key={it.id}
            icon={<SkillGlyph category={it.category} />}
            title={it.name}
            meta={`${it.source} · ${it.license}`}
            description={countOf(it)}
            onOpen={() => setDetail(it)}
            action={<AddButton
              label={t('shell.add', 'Importar')}
              state={busy === it.id ? 'busy' : it.installed >= it.total ? 'done' : 'idle'}
              onClick={() => void install(it.id)}
            />}
          />
        ))}
      </div>
      {open && (
        <DetailsDialog
          title={open.name}
          eyebrow={open.kind === 'pack' ? t('shell.detailsView.skillPack', { n: open.total }) : undefined}
          onClose={() => setDetail(null)}
          primary={{
            label: busy === open.id ? t('shell.adding', 'Importando…') : open.installed >= open.total ? t('shell.added', 'Importado') : t('shell.add', 'Importar'),
            onClick: () => void install(open.id),
            disabled: busy === open.id || open.installed >= open.total
          }}
        >
          <DetailField label={t('shell.detailsView.skillDescription')}>{open.description || t('shell.detailsView.noDescription')}</DetailField>
          <DetailField label={t('shell.detailsView.skillSource')}>{open.source}</DetailField>
          <DetailField label={t('shell.detailsView.skillLicense')}>{open.license}</DetailField>
          {open.upstream && <DetailField label={t('shell.detailsView.homepage')}><ExternalLink url={open.upstream}>{t('shell.detailsView.skillUpstream')}</ExternalLink></DetailField>}
          {error && error.id === open.id && <div role="alert" style={{ fontSize: 13, color: 'var(--cth-coral)' }}>{error.message}</div>}
        </DetailsDialog>
      )}
    </>
  );
}

/** How many templates a category shows before "Ver tudo". */
const TEMPLATES_PER_CATEGORY = 4;

/** Lower case without accents, so "cobranca" finds "Cobrança". */
const foldText = (s: string): string => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

/** Ready-made agents (shared/agentTemplates.ts): picking one opens Add Agent pre-filled. */
function AgentTemplates() {
  const { t } = useTranslation();
  const enqueuePendingHires = useStore((s) => s.enqueuePendingHires);
  const setAddAgentOpen = useStore((s) => s.setAddAgentOpen);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<ReadonlySet<TemplateCategory>>(() => new Set());
  const [detail, setDetail] = useState<AgentTemplate | null>(null);
  // The template's text in the app's language; the Portuguese of the data file when a key is missing.
  const tt = (tpl: AgentTemplate, field: 'name' | 'role' | 'result' | 'goal'): string => t(`agentTemplates.${tpl.id}.${field}`, tpl[field]);
  const pick = (tpl: AgentTemplate) => {
    setDetail(null);
    enqueuePendingHires([templateManifest(tpl, { name: tt(tpl, 'name'), role: tt(tpl, 'role'), goal: tt(tpl, 'goal') })]);
    setAddAgentOpen(true);
  };
  const toggle = (cat: TemplateCategory) => setExpanded((prev) => {
    const next = new Set(prev);
    if (!next.delete(cat)) next.add(cat);
    return next;
  });
  const catLabel = (cat: TemplateCategory): string => t(`agentTemplates.category.${cat}`, TEMPLATE_CATEGORY_LABEL[cat]);
  // Every word typed must appear in the name, role, result or category label, in the language on screen.
  const words = foldText(query).split(/\s+/).filter(Boolean);
  const searching = words.length > 0;
  const matches = (tpl: AgentTemplate): boolean => {
    if (!searching) return true;
    const hay = foldText(`${tt(tpl, 'name')} ${tt(tpl, 'role')} ${tt(tpl, 'result')} ${catLabel(tpl.category)}`);
    return words.every((w) => hay.includes(w));
  };
  const sections = TEMPLATE_CATEGORY_ORDER
    .map((cat) => ({ cat, list: AGENT_TEMPLATES.filter((x) => x.category === cat && matches(x)) }))
    .filter((s) => s.list.length > 0);
  return (
    <>
      <label style={{
        height: 36, display: 'flex', alignItems: 'center', gap: 8, padding: '0 10px',
        borderRadius: 'var(--cth-radius-md)', background: 'var(--cth-cream-200)', color: 'var(--cth-ink-500)'
      }}>
        {ShellIcon.search(16)}
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t('shell.searchAgents', 'Buscar agentes prontos')}
          aria-label={t('shell.searchAgents', 'Buscar agentes prontos')}
          style={{
            flex: 1, minWidth: 0, height: '100%', border: 'none', outline: 'none', background: 'transparent',
            borderRadius: 0, padding: 0, fontFamily: 'var(--cth-font-ui)', fontSize: 14, color: 'var(--cth-ink-900)'
          }}
        />
      </label>
      {sections.length === 0 && (
        <div role="status" style={{ padding: '28px 8px 4px', fontFamily: 'var(--cth-font-ui)', fontSize: 14, color: 'var(--cth-ink-500)' }}>
          {t('shell.noAgentsFound', 'Nenhum agente pronto encontrado.')}
        </div>
      )}
      {sections.map(({ cat, list }) => {
        // A search shows every match; otherwise a category opens with its first few.
        const collapsible = !searching && list.length > TEMPLATES_PER_CATEGORY;
        const open = expanded.has(cat);
        const shown = collapsible && !open ? list.slice(0, TEMPLATES_PER_CATEGORY) : list;
        const toggleLabel = open ? t('shell.seeLess', 'Ver menos') : t('shell.seeAll', 'Ver tudo');
        const gridId = `agent-templates-${cat}`;
        return (
          <div key={cat}>
            <SectionHead
              title={catLabel(cat)}
              count={list.length}
              action={collapsible && (
                <button
                  onClick={() => toggle(cat)}
                  aria-expanded={open}
                  aria-controls={gridId}
                  aria-label={`${toggleLabel}: ${catLabel(cat)}`}
                  style={{
                    border: 'none', background: 'transparent', padding: '2px 4px', cursor: 'pointer',
                    fontFamily: 'var(--cth-font-ui)', fontSize: 13, fontWeight: 500, color: 'var(--cth-accent)'
                  }}
                >{toggleLabel}</button>
              )}
            />
            <div id={gridId} style={GRID}>
              {shown.map((tpl) => (
                <CatalogRow
                  key={tpl.id}
                  icon={<SpritePortrait character={tpl.character as never} size={40} />}
                  title={tt(tpl, 'name')}
                  meta={tt(tpl, 'role')}
                  description={tt(tpl, 'result')}
                  onOpen={() => setDetail(tpl)}
                  action={<AddButton label={t('shell.add', 'Importar')} state="idle" onClick={() => pick(tpl)} />}
                />
              ))}
            </div>
          </div>
        );
      })}
      {detail && (
        <DetailsDialog
          title={tt(detail, 'name')}
          eyebrow={catLabel(detail.category)}
          onClose={() => setDetail(null)}
          primary={{ label: t('shell.add', 'Importar'), onClick: () => pick(detail) }}
          handoff
        >
          <DetailField label={t('shell.detailsView.role')}>{tt(detail, 'role')}</DetailField>
          <DetailField label={t('shell.detailsView.result')}>{tt(detail, 'result')}</DetailField>
          <DetailField label={t('shell.detailsView.goal')}><BriefingBox label={t('shell.detailsView.goal')} text={tt(detail, 'goal')} /></DetailField>
          {isDraftForApproval(detail.goal) && <DetailNote>{t('shell.detailsView.draftNotice')}</DetailNote>}
          <DetailField label={t('shell.detailsView.engine')}>{t('shell.detailsView.engineDefault')}</DetailField>
          <SummaryRows rows={templateSummary(detail)} />
          <p style={{ margin: 0, fontSize: 12, lineHeight: '17px', color: 'var(--cth-ink-500)' }}>{t('shell.detailsView.importNote')}</p>
        </DetailsDialog>
      )}
    </>
  );
}

/** A hire manifest the person chose from a file: shown in full before it fills the form. */
function ManifestBody({ m }: { m: HireManifest }) {
  const { t } = useTranslation();
  const consent = validateHireManifest(m).consentRequired ?? [];
  return (
    <>
      {m.description && <DetailField label={t('shell.detailsView.role')}>{m.description}</DetailField>}
      {m.goal && <DetailField label={t('shell.detailsView.goal')}><BriefingBox label={t('shell.detailsView.goal')} text={m.goal} /></DetailField>}
      {isDraftForApproval(m.goal) && <DetailNote>{t('shell.detailsView.draftNotice')}</DetailNote>}
      <SummaryRows rows={manifestSummary(m, consent)} />
      <p style={{ margin: 0, fontSize: 12, lineHeight: '17px', color: 'var(--cth-ink-500)' }}>{t('shell.detailsView.fileNote')}</p>
    </>
  );
}

function AgentsPage({ onOpenAgent }: { onOpenAgent: (id: string) => void }) {
  const { t } = useTranslation();
  const agents = useStore((s) => s.agents);
  const setAddAgentOpen = useStore((s) => s.setAddAgentOpen);
  const enqueuePendingHires = useStore((s) => s.enqueuePendingHires);
  // Manifests read from a file, waiting for the person's look; the ones already confirmed wait in `accepted`.
  const [review, setReview] = useState<HireManifest[]>([]);
  const [accepted, setAccepted] = useState<HireManifest[]>([]);
  const [fileError, setFileError] = useState<string | null>(null);
  const picking = useRef(false);
  const importBtn = useRef<HTMLButtonElement>(null);
  const importFile = async () => {
    if (picking.current) return;
    setFileError(null); picking.current = true;
    try {
      // The system file dialog runs in the main process; the renderer never reads a path.
      const res = await window.cth.importHireFiles();
      // The main process words its errors in English: only the file names are shown, the reason stays out of the UI.
      if (res.errors.length > 0) setFileError(t('shell.fileSkipped', { count: res.errors.length, files: res.errors.map(importErrorFile).join(' · ') }));
      else if (!res.ok && res.error && res.error !== 'cancelled') setFileError(t('shell.fileFailed'));
      setAccepted([]);
      setReview(res.manifests);
    } catch { setFileError(t('shell.fileFailed')); }
    picking.current = false;
  };
  const finish = (list: HireManifest[]) => {
    setReview([]); setAccepted([]); setFileError(null);
    if (list.length > 0) { enqueuePendingHires(list); setAddAgentOpen(true); }
  };
  const current = review[0];
  const step = (confirm: boolean) => {
    if (!current) return;
    const next = confirm ? [...accepted, current] : accepted;
    const rest = review.slice(1);
    if (rest.length === 0) finish(next); else { setAccepted(next); setReview(rest); }
  };
  const total = review.length + accepted.length;
  return (
    <Page
      title={t('shell.agents', 'Agentes')}
      subtitle={t('shell.agentsSubtitle', 'Sua equipe. Cada agente tem instruções, pasta e habilidades próprias.')}
      action={(
        <span style={{ display: 'inline-flex', flexWrap: 'wrap', justifyContent: 'flex-end', gap: 8 }}>
        <button
          ref={importBtn}
          onClick={() => void importFile()}
          title={t('shell.importFromFileTitle')}
          style={{
            height: 34, padding: '0 14px', display: 'inline-flex', alignItems: 'center', cursor: 'pointer',
            border: 'none', borderRadius: 'var(--cth-radius-md)', background: 'var(--cth-cream-200)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)',
            color: 'var(--cth-ink-900)', fontFamily: 'var(--cth-font-ui)', fontSize: 14, fontWeight: 500
          }}
        >{t('shell.importFromFile', 'Importar de arquivo…')}</button>
        <button
          onClick={() => setAddAgentOpen(true)}
          style={{
            height: 34, padding: '0 14px', display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer',
            border: 'none', borderRadius: 'var(--cth-radius-md)', background: 'var(--cth-accent)', color: 'var(--cth-on-accent)',
            fontFamily: 'var(--cth-font-ui)', fontSize: 14, fontWeight: 500
          }}
        >{ShellIcon.plus(16)}{t('shell.newAgent', 'Novo agente')}</button>
        </span>
      )}
    >
      {fileError && (
        <div role="alert" style={{ margin: '0 0 12px', display: 'flex', alignItems: 'flex-start', gap: 8, fontFamily: 'var(--cth-font-ui)', fontSize: 13, color: 'var(--cth-coral)' }}>
          <span style={{ flex: 1, minWidth: 0, overflowWrap: 'anywhere' }}>{fileError}</span>
          <button type="button" onClick={() => setFileError(null)} aria-label={t('shell.dismiss')} title={t('shell.dismiss')} style={{ flexShrink: 0, border: 'none', background: 'transparent', cursor: 'pointer', color: 'inherit', fontSize: 13 }}>✕</button>
        </div>
      )}
      {current && (
        <DetailsDialog
          key={`${accepted.length}:${current.name}`}
          returnFocusTo={importBtn}
          title={current.name}
          eyebrow={t('shell.importFromFile', 'Importar de arquivo…')}
          // Closing cancels the whole batch, including the manifests already accepted on earlier steps (the footer note says so).
          onClose={() => finish([])}
          primary={{ label: t('shell.add', 'Importar'), onClick: () => step(true) }}
          handoff={review.length === 1}
          extra={total > 1 ? { label: t('shell.skip', 'Pular este'), onClick: () => step(false) } : undefined}
          step={total > 1 ? t('shell.step', { n: accepted.length + 1, total }) : undefined}
          note={total > 1 ? t('shell.closeCancelsBatch') : undefined}
        >
          <ManifestBody m={current} />
        </DetailsDialog>
      )}
      <AgentTemplates />
      <SectionHead title={t('shell.yourTeam', 'Sua equipe')} count={agents.length} />
      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: 12 }}>
        {agents.map((a) => (
          <button
            key={a.id}
            onClick={() => onOpenAgent(a.id)}
            style={{
              display: 'flex', flexDirection: 'column', gap: 10, padding: 16, textAlign: 'left', cursor: 'pointer',
              border: 'none', borderRadius: 'var(--cth-radius-lg)', background: 'var(--cth-paper-100)',
              boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)', fontFamily: 'var(--cth-font-ui)', color: 'var(--cth-ink-900)'
            }}
          >
            <span style={{ position: 'relative', display: 'inline-flex', width: 44, height: 44 }}>
              <SpritePortrait character={a.character} size={44} />
              <span style={{ position: 'absolute', right: 0, bottom: 2, width: 10, height: 10, borderRadius: 999, background: statusColor(a.status), boxShadow: '0 0 0 2px var(--cth-paper-100)' }} />
            </span>
            <span style={{ fontSize: 15, fontWeight: 600 }}>{a.name}</span>
            <span style={{ fontSize: 13, color: 'var(--cth-ink-500)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
              {a.isGod ? t('shell.orchestrator', 'Orquestrador') : (a.project || a.cwd)}
            </span>
          </button>
        ))}
      </div>
    </Page>
  );
}

export function StoreScreen({ section, config, onOpenAgent, hubAsk, onHub }: {
  section: StoreSection; config: HarnessConfig | null | undefined; onOpenAgent: (id: string) => void;
  hubAsk: HubAsk | null; onHub: (tab: HubTab) => void;
}) {
  const { t } = useTranslation();
  if (section === 'agents') return <AgentsPage onOpenAgent={onOpenAgent} />;
  if (section === 'skills') {
    return (
      <Page title={t('shell.skills', 'Habilidades')} subtitle={t('shell.skillsSubtitle', 'Instruções que ensinam a um agente uma tarefa ou uma ferramenta.')}>
        <SkillLibrary />
        <SectionHead title={t('shell.yourSkills', 'Suas habilidades')} />
        <SkillsTab />
      </Page>
    );
  }
  return (
    <Page title={t('shell.apps', 'Apps')} subtitle={t('shell.appsSubtitle', 'Conecte as ferramentas e os serviços com que seus agentes trabalham.')}>
      <IntegrationsScreen config={config ?? null} hubAsk={hubAsk} onHub={onHub} />
    </Page>
  );
}
