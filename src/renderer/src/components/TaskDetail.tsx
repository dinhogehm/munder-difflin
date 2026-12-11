/**
 * A task, opened. An app-wide dialog (TaskDetailOverlay hosts it).
 *
 * Two columns: on the left what the task IS and what was said about it (the
 * description, the result, the questions put to the person and their answers);
 * on the right what can be changed and the facts (status, who has it, priority,
 * dates, what it waits on). An open question is said at the very top, with the
 * way to answer it, because that is why most people open a card.
 *
 * Tokens only (--cth-*), so both themes work; borders are inset shadows.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { MarkdownPreview } from '@/markdown/MarkdownPreview';
import { useRtl } from '@/i18n/useDirection';
import { PixelButton } from './PixelButton';
import type { HiveTask, HumanQA } from './TasksKanban';

type Status = HiveTask['status'];

export const TASK_STATUS: { key: Status; labelKey: string; accent: string }[] = [
  { key: 'todo', labelKey: 'kanban.colTodo', accent: 'var(--cth-sky)' },
  { key: 'doing', labelKey: 'kanban.colDoing', accent: 'var(--cth-lemon)' },
  { key: 'blocked', labelKey: 'kanban.colBlocked', accent: 'var(--cth-coral)' },
  { key: 'done', labelKey: 'kanban.colDone', accent: 'var(--cth-mint)' }
];

/** How many answered questions stay open before the older ones fold away. */
const RECENT_QA = 3;

const WAIT = 'var(--cth-status-waiting)';
const tint = (color: string, pct: number): string => `color-mix(in srgb, ${color} ${pct}%, transparent)`;
/** "BLOQUEADO" → "Bloqueado": the column labels are capitals, a chip reads better in sentence case. */
const sentence = (s: string): string => (s ? s.charAt(0).toLocaleUpperCase() + s.slice(1).toLocaleLowerCase() : s);

const SECTION_LABEL: CSSProperties = {
  margin: 0, fontFamily: 'var(--cth-font-ui)', fontSize: 11, lineHeight: '16px', fontWeight: 600,
  letterSpacing: '0.05em', textTransform: 'uppercase', color: 'var(--cth-ink-500)'
};
const FACT_LABEL: CSSProperties = { fontSize: 12, lineHeight: '18px', color: 'var(--cth-ink-500)' };
const FACT_VALUE: CSSProperties = { fontSize: 13, lineHeight: '18px', color: 'var(--cth-ink-900)', minWidth: 0 };
const CARD: CSSProperties = { borderRadius: 'var(--cth-radius-lg)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)', overflow: 'hidden' };

function useNarrow(limit: number): boolean {
  const [narrow, setNarrow] = useState(() => window.innerWidth < limit);
  useEffect(() => {
    const on = () => setNarrow(window.innerWidth < limit);
    window.addEventListener('resize', on);
    return () => window.removeEventListener('resize', on);
  }, [limit]);
  return narrow;
}

function when(iso: string | undefined): string {
  if (!iso) return '';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? '' : d.toLocaleString(undefined, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
}

function StatusChip({ status }: { status: Status }) {
  const { t } = useTranslation();
  const s = TASK_STATUS.find((c) => c.key === status) ?? TASK_STATUS[0];
  return (
    <span style={{
      display: 'inline-flex', alignItems: 'center', gap: 6, height: 22, padding: '0 9px', borderRadius: 'var(--cth-radius-pill)',
      background: tint(s.accent, 14), boxShadow: `inset 0 0 0 1px ${tint(s.accent, 45)}`,
      fontSize: 12, fontWeight: 600, color: 'var(--cth-ink-900)', whiteSpace: 'nowrap'
    }} data-task-status={status}>
      <span style={{ width: 7, height: 7, borderRadius: '50%', background: s.accent }} />
      {sentence(t(s.labelKey))}
    </span>
  );
}

function PriorityMeter({ level }: { level: number }) {
  const color = level >= 4 ? 'var(--cth-coral)' : level === 3 ? 'var(--cth-lemon)' : 'var(--cth-mint)';
  return (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
      <span style={{ display: 'inline-flex', gap: 3 }} aria-hidden>
        {[1, 2, 3, 4, 5].map((i) => (
          <span key={i} style={{ width: 14, height: 5, borderRadius: 3, background: i <= level ? color : 'var(--cth-ink-100)' }} />
        ))}
      </span>
      <span style={{ fontSize: 12, color: 'var(--cth-ink-700)', fontVariantNumeric: 'tabular-nums' }}>{level}/5</span>
    </span>
  );
}

function Section({ label, count, children }: { label: string; count?: number; children: ReactNode }) {
  return (
    <section style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <h3 style={SECTION_LABEL}>
        {label}
        {count !== undefined && <span style={{ marginInlineStart: 8, fontWeight: 500, letterSpacing: 0 }}>{count}</span>}
      </h3>
      {children}
    </section>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
      <span style={FACT_LABEL}>{label}</span>
      <div style={FACT_VALUE}>{children}</div>
    </div>
  );
}

/** One question and what came of it: answered, dismissed or still open. */
function QaCard({ entry, asker, onAnswer }: { entry: HumanQA; asker?: string; onAnswer: () => void }) {
  const { t } = useTranslation();
  const open = !entry.a && !entry.dismissedAt;
  const part: CSSProperties = { padding: '12px 14px', display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 };
  const head: CSSProperties = { display: 'flex', alignItems: 'baseline', gap: 8, flexWrap: 'wrap', fontSize: 12, lineHeight: '16px', color: 'var(--cth-ink-500)' };
  const who: CSSProperties = { fontWeight: 600, color: 'var(--cth-ink-900)' };
  return (
    <article style={{ ...CARD, boxShadow: open ? `inset 0 0 0 1px ${tint(WAIT, 55)}` : CARD.boxShadow }} data-task-qa={open ? 'open' : entry.a ? 'answered' : 'dismissed'}>
      <div style={part}>
        <div style={head}>
          <span style={who}>{asker ?? t('kanban.question')}</span>
          {asker && <span>{t('kanban.question')}</span>}
          {when(entry.askedAt) && <span style={{ marginInlineStart: 'auto' }}>{when(entry.askedAt)}</span>}
        </div>
        <div style={{ fontSize: 13, lineHeight: '20px', color: 'var(--cth-ink-900)', minWidth: 0 }}>
          <MarkdownPreview source={entry.q} variant="card" />
        </div>
      </div>
      {entry.a ? (
        <div style={{ ...part, background: 'var(--cth-paper-200)', boxShadow: 'inset 0 1px 0 var(--cth-ink-100), inset 3px 0 0 var(--cth-accent)' }}>
          <div style={head}>
            <span style={who}>{t('kanban.yourAnswer')}</span>
            {when(entry.answeredAt) && <span style={{ marginInlineStart: 'auto' }}>{when(entry.answeredAt)}</span>}
          </div>
          <div style={{ fontSize: 13, lineHeight: '20px', color: 'var(--cth-ink-900)', minWidth: 0 }}>
            <MarkdownPreview source={entry.a} variant="card" />
          </div>
        </div>
      ) : open ? (
        <div style={{ ...part, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 12, background: tint(WAIT, 10), boxShadow: `inset 0 1px 0 ${tint(WAIT, 35)}` }}>
          <span style={{ fontSize: 13, fontWeight: 600, color: 'var(--cth-ink-900)' }}>{t('kanban.awaitingShort')}</span>
          <PixelButton size="sm" variant="primary" onClick={onAnswer} dataAttrs={{ 'data-task-answer': '' }}>{t('kanban.answerNow')}</PixelButton>
        </div>
      ) : (
        <div style={{ ...part, background: 'var(--cth-paper-200)', boxShadow: 'inset 0 1px 0 var(--cth-ink-100)' }}>
          <span style={{ fontSize: 12, color: 'var(--cth-ink-500)' }}>{t('kanban.dismissed')}{when(entry.dismissedAt) ? ` · ${when(entry.dismissedAt)}` : ''}</span>
        </div>
      )}
    </article>
  );
}

export function TaskDetail({ task, all, assigneeName, nameFor, onMove, onAssign, onAnswer, onOpenTask, onClose }: {
  task: HiveTask;
  all: HiveTask[];
  assigneeName?: string;
  /** An agent's name by id, for who asked a question. */
  nameFor?: (id?: string) => string | undefined;
  onMove: (s: Status) => void;
  onAssign: () => void;
  /** Go to where questions are answered. */
  onAnswer: () => void;
  onOpenTask?: (id: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const rtl = useRtl();
  const narrow = useNarrow(860);
  const box = useRef<HTMLDivElement>(null);
  const [allQa, setAllQa] = useState(false);

  useEffect(() => {
    box.current?.focus();
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { e.stopPropagation(); onClose(); } };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [onClose]);
  // Another card opened from "depends on": start folded again.
  useEffect(() => { setAllQa(false); }, [task.id]);

  // The ledger is hand written: never trust a card's shape at the point of use.
  const deps = useMemo(() => (task.dependsOn ?? []).map((id) => all.find((x) => x.id === id)).filter((x): x is HiveTask => !!x), [task.dependsOn, all]);
  const qa = task.humanQA ?? [];
  const waiting = task.status !== 'done' && qa.some((e) => !e.a && !e.dismissedAt);
  const folded = !allQa && qa.length > RECENT_QA + 1 ? qa.length - RECENT_QA : 0;
  // Newest first: an open question is the last one asked, and it is why the card was opened.
  const shownQa = qa.map((entry, index) => ({ entry, index })).slice(folded).reverse();
  const level = Math.max(1, Math.min(5, task.priority));
  const dates: Array<[string, string]> = ([
    ['kanban.created', when(task.createdAt)],
    ['kanban.started', when(task.startedAt)],
    ['kanban.updated', when(task.updatedAt)],
    ['kanban.completed', when(task.completedAt ?? task.doneAt)]
  ] as Array<[string, string]>).filter(([, v]) => v);

  const pad = narrow ? 18 : 24;
  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed', inset: 0, zIndex: 280, display: 'flex', alignItems: 'center', justifyContent: 'center',
        padding: narrow ? 12 : 32, background: 'rgba(8, 10, 14, 0.55)', backdropFilter: 'blur(3px)',
        fontFamily: 'var(--cth-font-ui)', color: 'var(--cth-ink-900)'
      }}
      data-task-detail={task.id}
    >
      <div
        ref={box}
        role="dialog"
        aria-modal="true"
        aria-labelledby="task-detail-title"
        tabIndex={-1}
        onClick={(e) => e.stopPropagation()}
        style={{
          width: 980, maxWidth: '100%', maxHeight: '100%', display: 'flex', flexDirection: 'column', minHeight: 0, outline: 'none',
          background: 'var(--cth-paper-100)', borderRadius: 'var(--cth-radius-xl)', overflow: 'hidden',
          boxShadow: 'inset 0 0 0 1px var(--cth-ink-100), 0 24px 64px rgba(0, 0, 0, 0.35)'
        }}
      >
        {/* Header: what card this is, and its title. */}
        <header style={{ flexShrink: 0, padding: `${pad - 6}px ${pad}px ${pad - 8}px`, boxShadow: 'inset 0 -1px 0 var(--cth-ink-100)', display: 'flex', flexDirection: 'column', gap: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
            <span style={{ fontFamily: 'var(--cth-font-mono)', fontSize: 12, color: 'var(--cth-ink-500)', whiteSpace: 'nowrap' }}>{task.id}</span>
            <StatusChip status={task.status} />
            {waiting && (
              <span style={{ display: 'inline-flex', alignItems: 'center', height: 22, padding: '0 9px', borderRadius: 'var(--cth-radius-pill)', background: tint(WAIT, 16), boxShadow: `inset 0 0 0 1px ${tint(WAIT, 50)}`, fontSize: 12, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                {t('kanban.awaitingShort')}
              </span>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label={t('common.close')}
              title={t('common.close')}
              style={{ marginInlineStart: 'auto', flexShrink: 0, width: 30, height: 30, display: 'grid', placeItems: 'center', border: 'none', borderRadius: 'var(--cth-radius-md)', background: 'transparent', color: 'var(--cth-ink-500)', cursor: 'pointer', fontSize: 20, lineHeight: 1 }}
              onMouseEnter={(e) => { e.currentTarget.style.background = 'var(--cth-paper-200)'; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = 'transparent'; }}
              data-task-close
            >×</button>
          </div>
          <h2 id="task-detail-title" style={{ margin: 0, fontSize: 20, lineHeight: '28px', fontWeight: 600, letterSpacing: '-0.01em', color: 'var(--cth-ink-900)', overflowWrap: 'anywhere' }} dir={rtl ? 'auto' : undefined}>
            {task.title}
          </h2>
        </header>

        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: narrow ? 'column' : 'row', overflowY: narrow ? 'auto' : 'hidden' }}>
          {/* Left: the task and what was said about it. */}
          <div className="cth-scroll-hidden" style={{ flex: 1, minWidth: 0, minHeight: narrow ? undefined : 0, overflowY: narrow ? 'visible' : 'auto', padding: `${pad - 4}px ${pad}px ${pad}px`, display: 'flex', flexDirection: 'column', gap: 26 }}>
            <Section label={t('kanban.description')}>
              <div style={{ fontSize: 14, lineHeight: '22px', color: 'var(--cth-ink-900)', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }} dir={rtl ? 'auto' : undefined}>
                {task.description?.trim() || <span style={{ color: 'var(--cth-ink-500)' }}>{t('kanban.noDescription')}</span>}
              </div>
            </Section>

            {task.result?.trim() && (
              <Section label={t('kanban.result')}>
                <div style={{ ...CARD, padding: '12px 14px', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100), inset 3px 0 0 var(--cth-mint)', fontSize: 13, lineHeight: '20px' }}>
                  <MarkdownPreview source={task.result} variant="card" />
                </div>
              </Section>
            )}

            {qa.length > 0 && (
              <Section label={t('kanban.humanQA')} count={qa.length}>
                {shownQa.map(({ entry, index }) => (
                  <QaCard key={index} entry={entry} asker={nameFor?.(entry.from)} onAnswer={onAnswer} />
                ))}
                {folded > 0 && (
                  <button type="button" onClick={() => setAllQa(true)} style={{ alignSelf: 'flex-start', padding: '6px 10px', border: 'none', borderRadius: 'var(--cth-radius-md)', background: 'var(--cth-paper-200)', color: 'var(--cth-ink-700)', font: 'inherit', fontSize: 12, fontWeight: 600, cursor: 'pointer' }} data-task-qa-more>
                    {t('kanban.showEarlier', { n: folded })}
                  </button>
                )}
              </Section>
            )}
          </div>

          {/* Right: what can be changed, and the facts. */}
          <aside className="cth-scroll-hidden" style={{
            flexShrink: 0, width: narrow ? 'auto' : 280, minHeight: narrow ? undefined : 0, overflowY: narrow ? 'visible' : 'auto',
            padding: `${pad - 4}px ${pad - 2}px ${pad}px`, display: 'flex', flexDirection: 'column', gap: 18,
            background: 'var(--cth-paper-200)', boxShadow: narrow ? 'inset 0 1px 0 var(--cth-ink-100)' : 'inset 1px 0 0 var(--cth-ink-100)'
          }}>
            <h3 style={SECTION_LABEL}>{t('kanban.details')}</h3>
            <Fact label={t('kanban.status')}>
              <select
                value={task.status}
                onChange={(e) => onMove(e.target.value as Status)}
                aria-label={t('kanban.status')}
                style={{ width: '100%', height: 34, padding: '0 10px', border: 'none', borderRadius: 'var(--cth-radius-md)', background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-300)', font: 'inherit', fontSize: 13, color: 'var(--cth-ink-900)', cursor: 'pointer' }}
                data-task-move
              >
                {TASK_STATUS.map((c) => (<option key={c.key} value={c.key}>{sentence(t(c.labelKey))}</option>))}
              </select>
            </Fact>
            <Fact label={t('kanban.assignee')}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
                <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: assigneeName ? 'var(--cth-ink-900)' : 'var(--cth-ink-500)', fontWeight: assigneeName ? 600 : 400 }}>
                  {assigneeName ?? t('kanban.unassigned')}
                </span>
                <PixelButton variant="secondary" size="sm" onClick={onAssign} dataAttrs={{ 'data-task-assign': '' }}>{sentence(t('kanban.assign'))}</PixelButton>
              </div>
            </Fact>
            <Fact label={t('kanban.priorityLabel')}><PriorityMeter level={level} /></Fact>
            {dates.length > 0 && (
              <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', columnGap: 12, rowGap: 6, paddingTop: 14, boxShadow: 'inset 0 1px 0 var(--cth-ink-100)' }}>
                {dates.map(([key, value]) => (
                  <div key={key} style={{ display: 'contents' }}>
                    <span style={FACT_LABEL}>{t(key)}</span>
                    <span style={{ ...FACT_VALUE, fontSize: 12, textAlign: 'end', fontVariantNumeric: 'tabular-nums' }}>{value}</span>
                  </div>
                ))}
              </div>
            )}
            {deps.length > 0 && (
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8, paddingTop: 14, boxShadow: 'inset 0 1px 0 var(--cth-ink-100)' }}>
                <span style={FACT_LABEL}>{sentence(t('kanban.dependsOn'))}</span>
                {deps.map((d) => {
                  const dc = TASK_STATUS.find((c) => c.key === d.status) ?? TASK_STATUS[0];
                  return (
                    <button
                      key={d.id}
                      type="button"
                      onClick={() => onOpenTask?.(d.id)}
                      title={d.title}
                      style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '7px 9px', border: 'none', borderRadius: 'var(--cth-radius-md)', background: 'var(--cth-paper-100)', boxShadow: 'inset 0 0 0 1px var(--cth-ink-100)', font: 'inherit', fontSize: 12, lineHeight: '16px', color: 'var(--cth-ink-900)', textAlign: 'start', cursor: onOpenTask ? 'pointer' : 'default', minWidth: 0 }}
                      data-task-dep={d.id}
                    >
                      <span style={{ width: 7, height: 7, borderRadius: '50%', background: dc.accent, flexShrink: 0 }} />
                      <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{d.title}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
}
