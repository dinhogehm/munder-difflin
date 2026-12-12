/**
 * The linked providers in the main menu rail: one round icon per provider the
 * app is signed in to (or holds a key for), with a thin ring for the share of
 * its usage window already consumed, and a popover with the details.
 *
 * It reuses the app's existing pipeline: `telemetry:usageLimits` (the very
 * snapshot the title-bar chip reads and publishes; the rail only reads it on its own when the chip has
 * published nothing for a few minutes, a local, cooldown-bound read, and never calls a provider itself), `engines:list` (read a few seconds
 * after start, on a hover or click and on a sign in event, never on a timer), the key presence flags and
 * the telemetry usage samples. The view model is providerRingModel.ts (pure, tested).
 * Nothing here makes a figure up: a provider without a reading shows an empty
 * ring and says why.
 */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { ENGINE_NAME } from '@shared/engine';
import type { EngineRow } from '@shared/engineLogin';
import { LimitsMark } from '../limits/LimitsLogo';
import { ProviderLogo } from '../ProviderLogo';
import { useUsageSamples } from '../../hooks/useTelemetry';
import { fillWidth, minutesBetween, pctText } from '../limits/limitsView';
import { publishLimits, useSharedLimits } from '../limits/limitsShared';
import { openIntegrations } from '../integrations/integrationsNav';
import {
  KEY_BACKENDS, buildRailProviders, spendByProvider, toneOf, unknownAgentIds,
  type RailProvider, type RailProviderId, type RailWindow
} from './providerRingModel';

/** The clock for "x min ago" and elapsed windows ticks on its own, whether or not a read succeeds. */
const TICK_MS = 30_000;
/** The chip publishes a snapshot every minute; the rail only reads by itself when nothing came in this long. */
const SHARED_STALE_MS = 150_000;
const RING = 36;
const STROKE = 2.5;
const R = (RING - STROKE) / 2;
const CIRC = 2 * Math.PI * R;
const POPOVER_W = 300;
/** The sign in checks spawn CLIs: the start read waits until the app has settled. */
const ENGINES_DELAY_MS = 6_000;
/** The registry read is a cheap local call: at most this often per hover, and per unknown agent. */
const REGISTRY_MIN_MS = 5_000;
const UNKNOWN_AGENT_RETRY_MS = 30_000;
const EDGE = 8;
/** The shell's 36px top strip is a window-drag region: a card never reaches into it. */
const TOP_EDGE = 44;

const LABEL: Record<RailProviderId, string> = {
  claude: ENGINE_NAME.claude, codex: ENGINE_NAME.codex, antigravity: ENGINE_NAME.antigravity, grok: 'Grok Build',
  opencode: ENGINE_NAME.opencode, google: 'Google Gemini', openrouter: 'OpenRouter', groq: 'Groq'
};

/** Two letters for the providers that have no mark of their own in the app. */
const MONOGRAM: Partial<Record<RailProviderId, string>> = { openrouter: 'OR', groq: 'Gq' };

const TONE_COLOR: Record<RailProvider['tone'], string> = {
  calm: 'var(--cth-status-success)',
  warn: 'var(--cth-status-working)',
  critical: 'var(--cth-status-blocked)',
  none: 'var(--cth-ink-300)'
};

/* ---- Data ----------------------------------------------------------------------------------- */

function useRailData() {
  const shared = useSharedLimits();
  const [engines, setEngines] = useState<EngineRow[] | null>(null);
  const [keys, setKeys] = useState<Record<string, boolean>>({});
  // Null until the registry answers: spend is attributed to no provider before that.
  const [agents, setAgents] = useState<Record<string, { provider?: string }> | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const samples = useUsageSamples();
  const sharedAt = useRef<number | null>(null);
  sharedAt.current = shared?.at ?? null;

  /** What is kept, no engine asked unless `fresh`. A failed read keeps what is already here. */
  const readLimits = useCallback(async (fresh: boolean) => {
    await window.cth.usageLimits({ fresh }).then((s) => { publishLimits(s); setNow(Date.now()); }, () => { /* keep */ });
  }, []);

  /** Key presence flags: a boolean per backend, cheap (no process, no network). */
  const readKeys = useCallback(async () => {
    const pairs = await Promise.all(KEY_BACKENDS.map((b) => window.cth.providerKeyHas(b).then((has) => [b, has === true] as const, () => [b, false] as const)));
    setKeys(Object.fromEntries(pairs));
  }, []);

  const registryAt = useRef(0);
  /** The agent registry, which attributes spend to a provider. Throttled unless `force`. */
  const readRegistry = useCallback(async (force = false) => {
    if (!force && Date.now() - registryAt.current < REGISTRY_MIN_MS) return;
    registryAt.current = Date.now();
    await window.cth.hiveRegistry().then((r) => setAgents(r.agents), () => { /* keep */ });
  }, []);

  const enginesRead = useRef(false);
  /** `engines:list` may re-run a CLI's sign in check: only shortly after start, on a hover or click and on a sign in event. */
  const readEngines = useCallback(async () => {
    enginesRead.current = true;
    await Promise.all([
      window.cth.enginesList().then(setEngines, () => { /* keep */ }),
      readRegistry(true)
    ]);
  }, [readRegistry]);

  useEffect(() => {
    // The chip is on screen and publishes; this read only covers a start where it has not yet.
    if (sharedAt.current === null) void readLimits(false);
    void readKeys();
    // The registry is local and cheap: now. The sign in checks wait, unless a hover or click asks first.
    void readRegistry(true);
    const startRead = window.setTimeout(() => { if (!enginesRead.current) void readEngines(); }, ENGINES_DELAY_MS);
    const off = window.cth.onEngineLogin?.(() => { void readEngines(); void readKeys(); });
    const onFocus = (): void => { void readKeys(); };
    window.addEventListener('focus', onFocus);
    const tick = window.setInterval(() => {
      setNow(Date.now());
      if (sharedAt.current === null || Date.now() - sharedAt.current > SHARED_STALE_MS) void readLimits(false);
    }, TICK_MS);
    return () => { off?.(); window.removeEventListener('focus', onFocus); window.clearInterval(tick); window.clearTimeout(startRead); };
  }, [readLimits, readKeys, readEngines, readRegistry]);

  // A usage sample from an agent the registry does not know (created or hired after the read): re-read it, debounced.
  const triedAgents = useRef(new Map<string, number>());
  useEffect(() => {
    const ids = agents === null ? (Object.keys(samples).length ? ['*'] : []) : unknownAgentIds(samples, agents);
    const due = ids.filter((id) => Date.now() - (triedAgents.current.get(id) ?? 0) > UNKNOWN_AGENT_RETRY_MS);
    if (!due.length) return;
    const timer = window.setTimeout(() => {
      for (const id of due) triedAgents.current.set(id, Date.now());
      void readRegistry(true);
    }, 1_000);
    return () => window.clearTimeout(timer);
  }, [samples, agents, readRegistry]);

  // A published snapshot is a fresh reading: the clock follows it.
  useEffect(() => { if (shared) setNow(Date.now()); }, [shared]);

  const limits = shared?.snapshot ?? null;
  const spend = useMemo(() => spendByProvider(samples, agents), [samples, agents]);
  const providers = useMemo(
    () => buildRailProviders({ limits, engines, keys, spend, now }),
    [limits, engines, keys, spend, now]
  );
  return {
    providers, now,
    /** A click: ask the engines (main keeps its 5 minute cooldown) and re-read the sign in state. */
    /** A hover: the cheap local reads only, plus the sign in check once if the start read has not run yet. */
    touch: useCallback(() => { void readRegistry(); if (!enginesRead.current) void readEngines(); }, [readRegistry, readEngines]),
    refresh: useCallback(() => { void readLimits(true); void readEngines(); void readKeys(); }, [readLimits, readEngines, readKeys])
  };
}

/* ---- Words ---------------------------------------------------------------------------------- */

function span(t: TFunction, mins: number): string {
  if (mins < 60) return t('pro.limits.minutes', { m: mins });
  return t('pro.limits.hours', { h: Math.floor(mins / 60), m: String(mins % 60).padStart(2, '0') });
}

function resetText(t: TFunction, lang: string, at: number | null, now: number): string {
  if (at === null) return '';
  const mins = minutesBetween(now, at);
  if (mins < 60) return t('pro.limits.resetsInMin', { m: mins });
  if (mins < 24 * 60) return t('pro.limits.resetsIn', { h: Math.floor(mins / 60), m: String(mins % 60).padStart(2, '0') });
  return t('pro.limits.resetsOn', {
    day: new Date(at).toLocaleDateString(lang, { weekday: 'short' }),
    time: new Date(at).toLocaleTimeString(lang, { hour: 'numeric', minute: '2-digit' })
  });
}

function windowLabel(t: TFunction, w: RailWindow): string {
  if (w.kind === '5h') return t('pro.limits.h5');
  if (w.kind === 'weekly') return t('pro.limits.weekly');
  // A raw name from an engine: sentence-cased so a lowercase label does not read as a glitch.
  const raw = w.name?.trim();
  return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : t('shell.providers.otherWindow');
}

function planText(t: TFunction, p: RailProvider): string | null {
  if (p.apiKey) return t('pro.limits.planApiKey');
  return p.plan;
}

/** The ring's accessible name: every number the ring draws, in words. */
function ariaOf(t: TFunction, p: RailProvider): string {
  const name = LABEL[p.id];
  const live = p.windows.filter((w) => w.live);
  if (p.ringPct === null || !live.length) return t('shell.providers.ariaNoReading', { provider: name });
  const top = live.reduce((a, b) => (b.usedPct > a.usedPct ? b : a));
  const rest = live.filter((w) => w !== top).map((w) => `${windowLabel(t, w)} ${pctText(w.usedPct)}%`).join(', ');
  const base = t('shell.providers.aria', { provider: name, window: windowLabel(t, top), pct: pctText(top.usedPct) });
  const parts = [rest ? `${base}. ${rest}` : base];
  if (p.stale) parts.push(t('shell.providers.ariaStale'));
  return parts.join('. ');
}

function money(usd: number, lang: string): string {
  try { return new Intl.NumberFormat(lang, { style: 'currency', currency: 'USD', maximumFractionDigits: usd < 1 ? 3 : 2 }).format(usd); } catch { return `$${usd.toFixed(2)}`; }
}

/* ---- The icon ------------------------------------------------------------------------------- */

function Mark({ id, size }: { id: RailProviderId; size: number }) {
  if (id === 'claude' || id === 'codex' || id === 'antigravity' || id === 'grok' || id === 'opencode') return <LimitsMark engine={id} size={size} />;
  if (id === 'google') return <ProviderLogo provider="gemini" size={size} />;
  return (
    <span aria-hidden style={{
      width: size, height: size, display: 'inline-flex', alignItems: 'center', justifyContent: 'center',
      font: `700 ${Math.round(size * 0.6)}px/1 var(--cth-font-ui)`, color: 'var(--cth-ink-900)'
    }}>{MONOGRAM[id]}</span>
  );
}

function Ring({ p }: { p: RailProvider }) {
  const pct = p.ringPct === null ? 0 : Math.max(0, Math.min(100, p.ringPct));
  // Any use above 0 shows at least a sliver, so 1% is not an empty track; exactly 0 draws no arc; a full window closes the ring.
  const dash = pct > 0 ? Math.max(CIRC * 0.015, (CIRC * pct) / 100) : 0;
  return (
    <svg width={RING} height={RING} viewBox={`0 0 ${RING} ${RING}`} aria-hidden focusable="false"
      style={{ position: 'absolute', inset: 0, transform: 'rotate(-90deg)', opacity: p.stale ? 0.55 : 1 }}>
      <circle cx={RING / 2} cy={RING / 2} r={R} fill="none" stroke={p.ringPct === null ? 'var(--cth-ink-300)' : 'var(--cth-ink-100)'} strokeWidth={STROKE}
        strokeDasharray={p.ringPct === null ? '2 4' : undefined} />
      {dash > 0 && (
        <circle cx={RING / 2} cy={RING / 2} r={R} fill="none" stroke={TONE_COLOR[p.tone]} strokeWidth={STROKE}
          strokeLinecap="round" strokeDasharray={`${dash} ${CIRC}`} />
      )}
    </svg>
  );
}

/* ---- The popover ---------------------------------------------------------------------------- */

function Row({ w, now, t, lang }: { w: RailWindow; now: number; t: TFunction; lang: string }) {
  const dead = !w.live;
  const color = dead ? 'var(--cth-ink-300)' : TONE_COLOR[toneOf(w.usedPct)];
  return (
    <div style={{ display: 'grid', gap: 3 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', gap: 8, fontSize: 12 }}>
        <span>{windowLabel(t, w)}</span>
        <span style={{ fontVariantNumeric: 'tabular-nums', color: dead ? 'var(--cth-ink-500)' : 'var(--cth-ink-900)', fontWeight: 600 }}>
          {dead ? t('shell.providers.windowReset') : t('pro.limits.used', { pct: pctText(w.usedPct) })}
        </span>
      </div>
      <div style={{ height: 4, background: 'var(--cth-ink-100)', borderRadius: 2, overflow: 'hidden' }}>
        {!dead && <div style={{ height: '100%', width: fillWidth(w.usedPct), background: color }} />}
      </div>
      {w.resetsAt !== null && (
        <div style={{ fontSize: 11, color: 'var(--cth-ink-500)' }}>
          {dead
            ? t('pro.limits.resetPassed', { time: new Date(w.resetsAt).toLocaleTimeString(lang, { hour: 'numeric', minute: '2-digit' }) })
            : resetText(t, lang, w.resetsAt, now)}
        </div>
      )}
    </div>
  );
}

function Detail({ p, now, t, lang, onOpen }: { p: RailProvider; now: number; t: TFunction; lang: string; onOpen: () => void }) {
  const name = LABEL[p.id];
  const plan = planText(t, p);
  const groups = new Map<string, RailWindow[]>();
  for (const w of p.windows) groups.set(w.group ?? '', [...(groups.get(w.group ?? '') ?? []), w]);
  const rank = (w: RailWindow) => (w.kind === '5h' ? 0 : w.kind === 'weekly' ? 1 : 2);

  // Linked by a saved key alone: one fact ("key saved"), not also "API key" as a plan.
  const keyOnly = p.linkedBy.includes('key') && !p.linkedBy.includes('login') && !p.linkedBy.includes('reading');
  const hasLive = p.windows.some((w) => w.live);

  const note =
    p.status === 'no-reading' ? (p.id === 'claude' ? t('pro.limits.claudeNone') : t('shell.providers.noReading', { provider: name }))
    : p.status === 'failed' || (p.failed && hasLive) ? `${t('pro.limits.failedNone', { engine: name })} ${t('shell.providers.failedRetry')}`
    : p.status === 'reset' ? t('shell.providers.allReset')
    : p.status === 'no-limits'
      ? (p.id === 'opencode' ? t('pro.limits.whyOpencode')
        : keyOnly ? t('shell.providers.keyOnly', { provider: name })
        : p.apiKey ? t('pro.limits.apiKeyNoLimits', { engine: name })
        : t('pro.limits.noLimits', { engine: name }))
      : null;

  const creditWhy = p.credit.reason === 'subscription' ? t(hasLive ? 'shell.providers.creditSubscription' : 'shell.providers.creditSubscriptionNoLimits')
    : p.credit.reason === 'api-key' ? t('shell.providers.creditApiKey') : t('shell.providers.creditNoSource');

  const section: CSSProperties = { display: 'grid', gap: 6, paddingTop: 10, borderTop: '1px solid var(--cth-ink-100)' };
  const h: CSSProperties = { fontSize: 11, fontWeight: 600, color: 'var(--cth-ink-500)', textTransform: 'uppercase', letterSpacing: 0.4 };

  return (
    <div style={{ display: 'grid', gap: 10 }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
        <Mark id={p.id} size={18} />
        <div style={{ minWidth: 0 }}>
          <div style={{ fontSize: 14, fontWeight: 600 }}>{name}</div>
          <div style={{ fontSize: 11, color: 'var(--cth-ink-500)' }}>
            {[keyOnly ? null : plan, p.linkedBy.includes('login') ? t('shell.providers.signedIn') : null, p.linkedBy.includes('key') ? t('shell.providers.keySaved') : null]
              .filter(Boolean).join(' · ')}
          </div>
        </div>
      </div>

      {p.windows.length > 0 && (
        <div style={{ display: 'grid', gap: 8 }}>
          {[...groups.entries()].map(([g, ws]) => (
            <div key={g} style={{ display: 'grid', gap: 8 }}>
              {g && <div style={{ fontSize: 11, fontWeight: 600 }}>{g}</div>}
              {[...ws].sort((a, b) => rank(a) - rank(b)).map((w, i) => <Row key={i} w={w} now={now} t={t} lang={lang} />)}
            </div>
          ))}
        </div>
      )}
      {note && <div style={{ fontSize: 12, color: 'var(--cth-ink-700)' }}>{note}</div>}

      <div style={section}>
        <div style={h}>{t('shell.providers.spendTitle')}</div>
        {p.spend ? (
          <>
            <div style={{ fontSize: 13, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
              {p.spend.usd === null
                ? t('shell.providers.spendTokens', { tokens: new Intl.NumberFormat(lang, { notation: 'compact' }).format(p.spend.tokens) })
                : t('shell.providers.spendValue', { usd: money(p.spend.usd, lang), tokens: new Intl.NumberFormat(lang, { notation: 'compact' }).format(p.spend.tokens) })}
            </div>
            <div style={{ fontSize: 11, color: 'var(--cth-ink-500)' }}>
              {p.spend.usd === null ? t('shell.providers.spendNoPrice') : t('shell.providers.spendNote')}
            </div>
          </>
        ) : (
          <div style={{ fontSize: 12, color: 'var(--cth-ink-500)' }}>{t('shell.providers.spendNone')}</div>
        )}
      </div>

      <div style={section}>
        <div style={h}>{t('shell.providers.creditTitle')}</div>
        <div style={{ fontSize: 12, fontWeight: 600 }}>{t('shell.providers.creditNone')}</div>
        <div style={{ fontSize: 11, color: 'var(--cth-ink-500)' }}>{creditWhy}</div>
      </div>

      <div style={{ ...section, gridTemplateColumns: '1fr auto', alignItems: 'center' }}>
        <div style={{ fontSize: 11, color: p.stale ? 'var(--cth-status-working)' : 'var(--cth-ink-500)' }}>
          {p.updatedAt === null ? t('shell.providers.neverUpdated')
            : t('pro.limits.asOf', { time: span(t, minutesBetween(p.updatedAt, now)) })}
        </div>
        <button type="button" onClick={onOpen} style={{
          height: 28, padding: '0 10px', cursor: 'pointer', border: '1px solid var(--cth-ink-300)', background: 'transparent',
          borderRadius: 'var(--cth-radius-md)', font: '12px var(--cth-font-ui)', color: 'var(--cth-ink-900)'
        }}>{t('shell.providers.openConnection')}</button>
      </div>
    </div>
  );
}

/* ---- The group ------------------------------------------------------------------------------ */

interface Open { id: RailProviderId; pinned: boolean }

export function RailProviders() {
  const { t, i18n } = useTranslation();
  const lang = i18n.language || 'en';
  const { providers, now, refresh, touch } = useRailData();
  const [open, setOpen] = useState<Open | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  const wrap = useRef<HTMLDivElement>(null);
  const card = useRef<HTMLDivElement>(null);
  const btns = useRef<Partial<Record<RailProviderId, HTMLButtonElement | null>>>({});
  const leaveTimer = useRef<number | null>(null);
  const openRef = useRef<Open | null>(null);
  openRef.current = open;

  const clearLeave = (): void => { if (leaveTimer.current !== null) { window.clearTimeout(leaveTimer.current); leaveTimer.current = null; } };

  /** Close; `refocus` hands focus back to the icon (Escape). Focus never opens a popover, so this cannot reopen it. */
  const close = useCallback((refocus = false) => {
    const o = openRef.current;
    clearLeave();
    setOpen(null);
    if (refocus && o) btns.current[o.id]?.focus();
  }, []);

  const show = useCallback((id: RailProviderId, pinned: boolean) => {
    clearLeave();
    setOpen((o) => ({ id, pinned: pinned || (o?.id === id && o.pinned) }));
  }, []);

  /** Beside the icon, kept inside the window by the card's measured height (it scrolls inside when taller). */
  const place = useCallback(() => {
    const o = openRef.current;
    const r = o ? btns.current[o.id]?.getBoundingClientRect() : null;
    if (!o || !r) return;
    const h = card.current?.offsetHeight ?? 0;
    const top = Math.max(TOP_EDGE, Math.min(r.top - 6, window.innerHeight - h - EDGE));
    const left = Math.min(r.right + 8, Math.max(EDGE, window.innerWidth - POPOVER_W - EDGE));
    setPos((was) => (was && was.top === top && was.left === left ? was : { left, top }));
  }, []);

  useLayoutEffect(() => { place(); }, [open?.id, providers, now, place]);

  useEffect(() => {
    if (!open) { setPos(null); return; }
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      // Swallow the key only when this card is the thing being dismissed (pinned, or focus inside it);
      // a hover-only card lets Escape reach whatever the user meant it for.
      const mine = openRef.current?.pinned || !!wrap.current?.contains(document.activeElement);
      if (mine) { e.stopPropagation(); close(true); } else close();
    };
    const onDown = (e: PointerEvent): void => { if (!wrap.current?.contains(e.target as Node)) close(); };
    document.addEventListener('keydown', onKey, true);
    document.addEventListener('pointerdown', onDown, true);
    window.addEventListener('resize', place);
    // The group can scroll while a card is open: the card follows its icon.
    const group = wrap.current;
    group?.addEventListener('scroll', place, { passive: true });
    return () => {
      document.removeEventListener('keydown', onKey, true);
      document.removeEventListener('pointerdown', onDown, true);
      window.removeEventListener('resize', place);
      group?.removeEventListener('scroll', place);
    };
  }, [open, close, place]);

  // A provider that is no longer linked takes its popover with it.
  useEffect(() => { if (open && !providers.some((p) => p.id === open.id)) setOpen(null); }, [providers, open]);
  useEffect(() => clearLeave, []);

  if (!providers.length) return null;
  const current = open ? providers.find((p) => p.id === open.id) ?? null : null;

  /** Up and down move between the icons; Tab goes on into the open card, then to the next icon. */
  const onKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>, index: number): void => {
    const step = e.key === 'ArrowDown' ? 1 : e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    const next = providers[(index + step + providers.length) % providers.length];
    btns.current[next.id]?.focus();
  };

  return (
    <div
      ref={wrap}
      role="group"
      aria-label={t('shell.providers.group')}
      className="cth-scroll-hidden"
      // The group gives way before the buttons below it do: with many providers it scrolls instead of pushing settings out.
      style={{
        display: 'flex', flexDirection: 'column', alignItems: 'center', gap: 6, paddingBlock: 6, borderBlock: '1px solid var(--cth-ink-100)',
        // Side padding gives the 2px focus outline (plus its offset) room inside the scroll box, which clips on both axes.
        width: 48, boxSizing: 'border-box', paddingInline: 6, flex: '0 1 auto', minHeight: 0, overflowY: 'auto'
      }}
      onPointerEnter={clearLeave}
      onPointerLeave={(e) => {
        if (e.pointerType !== 'mouse' || !open || open.pinned) return;
        clearLeave();
        leaveTimer.current = window.setTimeout(() => close(), 160);
      }}
      onBlur={(e) => {
        // Focus left the icons and the card for somewhere else: the card goes with it.
        const to = e.relatedTarget as Node | null;
        if (to && !wrap.current?.contains(to)) close();
      }}
    >
      {providers.map((p, index) => (
        <div key={p.id} style={{ display: 'contents' }}>
          <button
            ref={(el) => { btns.current[p.id] = el; }}
            type="button"
            className="cth-titlebar-nodrag cth-rail-provider"
            aria-label={ariaOf(t, p)}
            aria-haspopup="dialog"
            aria-expanded={open?.id === p.id}
            aria-controls={open?.id === p.id ? `rail-provider-${p.id}` : undefined}
            onPointerEnter={(e) => { if (e.pointerType === 'mouse' && !(open?.pinned && open.id !== p.id)) { show(p.id, false); touch(); } }}
            onKeyDown={(e) => onKeyDown(e, index)}
            onClick={(e) => {
              if (open?.id === p.id && open.pinned) { close(); return; }
              show(p.id, true);
              refresh();
              // A keyboard activation (detail 0) moves into the card, so its link is reachable.
              if (e.detail === 0) window.requestAnimationFrame(() => card.current?.focus());
            }}
            style={{
              position: 'relative', width: RING, height: RING, padding: 0, border: 'none', cursor: 'pointer', flexShrink: 0,
              borderRadius: '50%', background: open?.id === p.id ? 'var(--cth-cream-300)' : 'transparent',
              display: 'inline-flex', alignItems: 'center', justifyContent: 'center', color: 'var(--cth-ink-900)'
            }}
          >
            <Ring p={p} />
            <span style={{ opacity: p.stale ? 0.7 : 1, display: 'inline-flex' }}><Mark id={p.id} size={16} /></span>
          </button>

          {current && current.id === p.id && (
            // Right after its own icon in the DOM, so Tab from the icon enters the card.
            // The wrapper pads the gap, so the pointer can cross from icon to card.
            <div style={{ position: 'fixed', left: (pos?.left ?? 56) - 12, top: pos?.top ?? TOP_EDGE, zIndex: 1000, paddingLeft: 12 }} className="cth-titlebar-nodrag">
              <div
                ref={card}
                id={`rail-provider-${p.id}`}
                className="cth-rail-card"
                role="dialog"
                aria-label={LABEL[p.id]}
                tabIndex={-1}
                style={{
                  width: POPOVER_W, maxWidth: `calc(100vw - ${EDGE * 2}px)`, maxHeight: `calc(100vh - ${TOP_EDGE + EDGE}px)`, overflowY: 'auto',
                  padding: 14, background: 'var(--cth-paper-100)', border: '1px solid var(--cth-ink-300)',
                  borderRadius: 'var(--cth-radius-md)', boxShadow: 'var(--cth-shadow-hard)',
                  color: 'var(--cth-ink-900)', fontFamily: 'var(--cth-font-ui)', textAlign: 'start'
                }}
              >
                <Detail
                  p={current} now={now} t={t} lang={lang}
                  onOpen={() => {
                    // OpenCode lives in Agents & Models; every other provider's sign in and key are on the AI providers page.
                    if (current.settings === 'providers') openIntegrations('providers');
                    else window.dispatchEvent(new CustomEvent('cth:open-settings', { detail: { section: current.settings } }));
                    close();
                  }}
                />
              </div>
            </div>
          )}
        </div>
      ))}
    </div>
  );
}
