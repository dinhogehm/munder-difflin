/**
 * The Store: one place for what agents can work with. Apps are the existing
 * Integrations screen, Skills the existing skills browser, Agents the team you
 * have plus the door to hire another, with the app's own skill library and
 * agent templates above them.
 */
import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { AGENT_TEMPLATES, TEMPLATE_CATEGORY_LABEL, templateManifest, type AgentTemplate, type TemplateCategory } from '@shared/agentTemplates';
import type { LibraryItem } from '../../../../preload';
import { IntegrationsScreen } from '../integrations/IntegrationsScreen';
import type { HubTab } from '../integrations/integrationsHub';
import { SkillsTab } from '../SkillsTab';
import { SpritePortrait } from '../SpritePortrait';
import { useStore } from '@/store/store';
import type { HarnessConfig } from '@/store/config';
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
        <div style={{ display: 'flex', alignItems: 'flex-end', gap: 16, marginBottom: 20 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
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

function SectionHead({ title, count }: { title: string; count?: number }) {
  return (
    <div style={{
      display: 'flex', alignItems: 'baseline', gap: 8, margin: '28px 0 8px', paddingTop: 20,
      boxShadow: 'inset 0 1px 0 var(--cth-ink-100)', fontFamily: 'var(--cth-font-ui)'
    }}>
      <span style={{ fontSize: 15, fontWeight: 600, color: 'var(--cth-ink-900)' }}>{title}</span>
      {count !== undefined && <span style={{ fontSize: 13, color: 'var(--cth-ink-500)' }}>{count}</span>}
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
      {state === 'busy' ? t('shell.adding', 'Adicionando…') : done ? t('shell.added', 'Adicionado') : label}
    </button>
  );
}

/** One catalog row: a square icon, title and a one-line description, the add button. */
function CatalogRow({ icon, title, meta, description, action }: { icon: ReactNode; title: string; meta?: string; description: string; action: ReactNode }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 8px', minWidth: 0, fontFamily: 'var(--cth-font-ui)' }}>
      <span style={{ width: 40, height: 40, flexShrink: 0, display: 'inline-flex', alignItems: 'center', justifyContent: 'center' }}>{icon}</span>
      <span style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
        <span style={{ display: 'flex', gap: 6, alignItems: 'baseline', minWidth: 0 }}>
          <span style={{ fontSize: 14, fontWeight: 600, color: 'var(--cth-ink-900)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{title}</span>
          {meta && <span style={{ fontSize: 12, color: 'var(--cth-ink-500)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{meta}</span>}
        </span>
        <span title={description} style={{ fontSize: 13, color: 'var(--cth-ink-500)', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{description}</span>
      </span>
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
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setItems(await window.cth.skillsLibrary()); } catch { setItems([]); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  const install = async (id: string) => {
    setBusy(id); setError(null);
    try {
      const r = await window.cth.skillsInstallLibrary(id);
      if (!r.ok) setError(r.error);
    } catch (e) { setError((e as Error).message); }
    setBusy(null);
    await load();
  };
  if (!items || items.length === 0) return null;
  return (
    <>
      <SectionHead title={t('shell.library', 'Biblioteca')} count={items.length} />
      {error && <div role="alert" style={{ margin: '4px 8px', fontFamily: 'var(--cth-font-ui)', fontSize: 13, color: 'var(--cth-coral)' }}>{error}</div>}
      <div style={GRID}>
        {items.map((it) => (
          <CatalogRow
            key={it.id}
            icon={<SkillGlyph category={it.category} />}
            title={it.name}
            meta={`${it.source} · ${it.license}`}
            description={it.kind === 'pack' && it.installed > 0 && it.installed < it.total
              ? `${it.description} (${it.installed}/${it.total})`
              : it.description}
            action={<AddButton
              label={t('shell.add', 'Adicionar')}
              state={busy === it.id ? 'busy' : it.installed >= it.total ? 'done' : 'idle'}
              onClick={() => void install(it.id)}
            />}
          />
        ))}
      </div>
    </>
  );
}

/** Ready-made agents (shared/agentTemplates.ts): picking one opens Add Agent pre-filled. */
function AgentTemplates() {
  const { t } = useTranslation();
  const enqueuePendingHires = useStore((s) => s.enqueuePendingHires);
  const setAddAgentOpen = useStore((s) => s.setAddAgentOpen);
  // The template's text in the app's language; the Portuguese of the data file when a key is missing.
  const tt = (tpl: AgentTemplate, field: 'name' | 'role' | 'result' | 'goal'): string => t(`agentTemplates.${tpl.id}.${field}`, tpl[field]);
  const pick = (tpl: AgentTemplate) => {
    enqueuePendingHires([templateManifest(tpl, { name: tt(tpl, 'name'), role: tt(tpl, 'role'), goal: tt(tpl, 'goal') })]);
    setAddAgentOpen(true);
  };
  const order: TemplateCategory[] = ['coding', 'product', 'operations', 'writing'];
  return (
    <>
      {order.map((cat) => {
        const list = AGENT_TEMPLATES.filter((x) => x.category === cat);
        if (list.length === 0) return null;
        return (
          <div key={cat}>
            <SectionHead title={t(`agentTemplates.category.${cat}`, TEMPLATE_CATEGORY_LABEL[cat])} count={list.length} />
            <div style={GRID}>
              {list.map((tpl) => (
                <CatalogRow
                  key={tpl.id}
                  icon={<SpritePortrait character={tpl.character as never} size={40} />}
                  title={tt(tpl, 'name')}
                  meta={tt(tpl, 'role')}
                  description={tt(tpl, 'result')}
                  action={<AddButton label={t('shell.add', 'Adicionar')} state="idle" onClick={() => pick(tpl)} />}
                />
              ))}
            </div>
          </div>
        );
      })}
    </>
  );
}

function AgentsPage({ onOpenAgent }: { onOpenAgent: (id: string) => void }) {
  const { t } = useTranslation();
  const agents = useStore((s) => s.agents);
  const setAddAgentOpen = useStore((s) => s.setAddAgentOpen);
  return (
    <Page
      title={t('shell.agents', 'Agentes')}
      subtitle={t('shell.agentsSubtitle', 'Sua equipe. Cada agente tem instruções, pasta e habilidades próprias.')}
      action={(
        <button
          onClick={() => setAddAgentOpen(true)}
          style={{
            height: 34, padding: '0 14px', display: 'inline-flex', alignItems: 'center', gap: 6, cursor: 'pointer',
            border: 'none', borderRadius: 'var(--cth-radius-md)', background: 'var(--cth-accent)', color: 'var(--cth-on-accent)',
            fontFamily: 'var(--cth-font-ui)', fontSize: 14, fontWeight: 500
          }}
        >{ShellIcon.plus(16)}{t('shell.newAgent', 'Novo agente')}</button>
      )}
    >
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
