/**
 * RAIL PROVIDERS: the view model behind the linked-provider icons in the main
 * menu rail. Pure (no react, no electron): it folds what the app already has
 * into one row per linked provider, and nothing here makes a number up.
 *
 *  - usage windows come from `telemetry:usageLimits` (shared/usageLimits.ts),
 *    read through the same helpers the title-bar chip uses (limits/limitsView.ts);
 *  - "linked" comes from the engine sign in (`engines:list`), a saved API key
 *    (a presence flag only, never the key) or a real limits reading;
 *  - spend is the app's own measurement (OTel / usage samples), an estimate;
 *  - credit has no real source for any provider here, so it is always reported
 *    as unavailable together with the reason. It is never shown as zero.
 *
 * Known limit: only Claude, Codex and Cursor have a sign in check in main
 * (cliReadiness.ts); Antigravity, Grok and OpenCode report signedIn 'unknown', so
 * they link only through a real limits reading (or, for the key providers, a saved
 * key). Gemini CLI, Kimi, Qwen, Copilot and Cursor logins have no rail id and never
 * appear. The model still handles a 'signed-in' row for any rail id, should main
 * start reporting one.
 */
import { engineView, type EngineLimits, type LimitWindow, type UsageLimitsSnapshot } from '@shared/usageLimits';
import { AGE_TAG_MINUTES, fullestWindow, isHot, live, minutesBetween, planName, wholePct } from '../limits/limitsView';

export type RailProviderId = 'claude' | 'codex' | 'antigravity' | 'grok' | 'opencode' | 'google' | 'openrouter' | 'groq';

/** Display order: the engines with limits first, then the key-only providers. */
export const RAIL_PROVIDER_ORDER: readonly RailProviderId[] = ['claude', 'codex', 'antigravity', 'grok', 'opencode', 'google', 'openrouter', 'groq'];

/** Which saved API key links which provider (backend ids of settings/providerKeys.ts). */
export const KEY_BACKEND_PROVIDER: Readonly<Record<string, RailProviderId>> = {
  anthropic: 'claude', openai: 'codex', google: 'google', openrouter: 'openrouter', groq: 'groq'
};

export const KEY_BACKENDS: readonly string[] = Object.keys(KEY_BACKEND_PROVIDER);

/** Ring colour: calm below 80, warn from 80, critical when the window is full. none = no reading to draw. */
export type RailTone = 'calm' | 'warn' | 'critical' | 'none';

export type RailStatus =
  /** At least one live window to draw. */
  | 'ok'
  /** Linked, but nothing read yet (Claude Code before an agent's first reply). */
  | 'no-reading'
  /** Linked, and the engine reports no limits (API key, OpenCode, key-only providers). */
  | 'no-limits'
  /** Windows exist but every one has reset since the reading. */
  | 'reset'
  /** The last ask of the engine failed and nothing usable is held. */
  | 'failed';

export type CreditReason = 'subscription' | 'api-key' | 'no-endpoint';

export interface RailWindow {
  kind: LimitWindow['kind'];
  name: string | null;
  group: string | null;
  usedPct: number;
  resetsAt: number | null;
  /** False once the reset time has passed since the reading: the number is no longer true. */
  live: boolean;
}

export interface RailSpend {
  /** Estimated dollars. Null when the app has no price for this provider's usage: tokens only, never a made-up 0. */
  usd: number | null;
  tokens: number;
}

export interface RailProvider {
  id: RailProviderId;
  linkedBy: Array<'login' | 'key' | 'reading'>;
  plan: string | null;
  apiKey: boolean;
  status: RailStatus;
  windows: RailWindow[];
  /** The fullest live window, whole percent (0 to 100), or null: a missing reading is never 0. */
  ringPct: number | null;
  tone: RailTone;
  updatedAt: number | null;
  /** The reading is older than AGE_TAG_MINUTES (or the last ask failed): the ring dims. */
  stale: boolean;
  /** The app's last ask failed; any figure held is older. */
  failed: boolean;
  /** Locally measured, estimated. Null when the app measured nothing for this provider. */
  spend: RailSpend | null;
  /** No provider gives the app a credit balance: always unavailable, with the reason. */
  credit: { available: false; reason: CreditReason };
  /** Where the "open connection" link goes: the AI providers page of Integrations, or OpenCode's own section. */
  settings: 'providers' | 'Agents & Models';
}

export interface RailInput {
  limits: UsageLimitsSnapshot | null;
  /** `engines:list` rows, reduced to what is read here. Null before the first answer. */
  engines: ReadonlyArray<{ provider: string; installed: boolean; signedIn: 'signed-in' | 'signed-out' | 'unknown' }> | null;
  /** Backend id to "a key is saved". */
  keys: Readonly<Record<string, boolean>>;
  spend?: Partial<Record<RailProviderId, RailSpend>>;
  now: number;
}

/** The tone of a percent, by the figure the screen shows (79.6 drawn as 80 is warn too). */
export function toneOf(pct: number | null): RailTone {
  if (pct === null) return 'none';
  if (wholePct(pct) >= 100) return 'critical';
  return isHot(pct) ? 'warn' : 'calm';
}

function windowsOf(e: EngineLimits, now: number): RailWindow[] {
  return e.windows.map((w) => ({
    kind: w.kind, name: w.name ?? null, group: w.group ?? null, usedPct: Math.max(0, Math.min(100, w.usedPercent)), resetsAt: w.resetsAt, live: live(w, now)
  }));
}

/**
 * Why there is no credit figure. A subscription is only claimed when a plan or a real
 * reading says so; a sign in alone (OpenCode, an unknown plan) may be pay as you go.
 */
function creditReason(apiKey: boolean, reading: boolean, plan: string | null): CreditReason {
  if (apiKey) return 'api-key';
  return reading || plan !== null ? 'subscription' : 'no-endpoint';
}

function isEngine(id: RailProviderId): id is 'claude' | 'codex' | 'antigravity' | 'grok' | 'opencode' {
  return id === 'claude' || id === 'codex' || id === 'antigravity' || id === 'grok' || id === 'opencode';
}

/** The linked providers, in rail order. Providers the app is not signed in to and holds no key for are left out. */
export function buildRailProviders(input: RailInput): RailProvider[] {
  const { now } = input;
  const limits = input.limits ? new Map(input.limits.engines.map((e) => [e.engine, engineView(e)])) : new Map<string, EngineLimits>();
  const out: RailProvider[] = [];

  for (const id of RAIL_PROVIDER_ORDER) {
    const e = isEngine(id) ? limits.get(id) ?? null : null;
    const row = input.engines?.find((r) => r.provider === id) ?? null;
    const keyBackend = KEY_BACKENDS.find((b) => KEY_BACKEND_PROVIDER[b] === id);
    const hasKey = !!keyBackend && input.keys[keyBackend] === true;
    const signedIn = row?.signedIn === 'signed-in';
    const reading = !!e && e.state === 'ok';
    // Never installed here and no key: nothing links it. A signed out login does not link either.
    if (!signedIn && !hasKey && !reading) continue;

    const windows = e ? windowsOf(e, now) : [];
    const top = e ? fullestWindow(e, now) : null;
    const ringPct = top ? Math.min(100, top.usedPercent) : null;
    const apiKey = !!e?.apiKey || (!signedIn && !reading && hasKey);

    let status: RailStatus;
    if (top) status = 'ok';
    else if (reading) status = 'reset';
    else if (e?.failed) status = 'failed';
    else if (e?.state === 'no-reading' || (!e && isEngine(id) && !input.limits)) status = 'no-reading';
    else status = 'no-limits';

    const failed = !!e?.failed;
    const asOf = e?.asOf ?? null;
    const old = asOf !== null && minutesBetween(asOf, now) > AGE_TAG_MINUTES;
    const sp = input.spend?.[id] ?? null;

    const plan = e ? (e.apiKey ? null : planName(e)) : null;
    out.push({
      id,
      linkedBy: [signedIn && 'login', hasKey && 'key', reading && 'reading'].filter(Boolean) as RailProvider['linkedBy'],
      plan,
      apiKey,
      status,
      windows,
      ringPct,
      tone: toneOf(ringPct),
      updatedAt: asOf,
      stale: failed || old,
      failed,
      spend: sp,
      credit: { available: false, reason: creditReason(apiKey, reading, plan) },
      settings: id === 'opencode' ? 'Agents & Models' : 'providers'
    });
  }
  return out;
}

/** An agent's CLI as the rail provider its spend belongs to. Engines without a rail icon map to null. */
export function providerOfAgent(provider: string | undefined): RailProviderId | null {
  const p = provider ?? 'claude';
  if (p === 'claude' || p === 'codex' || p === 'antigravity' || p === 'grok' || p === 'opencode') return p;
  if (p === 'gemini') return 'google';
  return null;
}

/**
 * Agents that have a usage sample but are missing from the registry the rail
 * holds (created or hired after it was read). Their spend is not attributed, so
 * the caller re-reads the registry when this is not empty. Null registry: none
 * (the first read is already pending).
 */
export function unknownAgentIds(
  samples: Readonly<Record<string, unknown>>,
  agents: Readonly<Record<string, unknown>> | null
): string[] {
  if (!agents) return [];
  return Object.keys(samples).filter((id) => !(id in agents));
}

/**
 * Locally measured spend per provider: the latest cumulative sample of each
 * agent (a resumed session replaces its earlier total), summed by the provider
 * that agent runs on.
 *
 *  - `agents` null means the registry has not answered yet: nothing is attributed.
 *  - An agent missing from the registry is skipped (its provider is unknown); only a
 *    registered agent with no `provider` field counts as Claude.
 *  - A sample with no tokens is no measurement.
 *  - Dollars are known only when every contributing sample carries a price. Codex and
 *    Antigravity samples carry tokens only (usd 0), so their spend is tokens with usd null.
 *  - A provider none of whose agents has a measurement is absent (not zero).
 */
export function spendByProvider(
  samples: Readonly<Record<string, { usd: number; input: number; output: number; cacheRead: number; cacheCreation: number }>>,
  agents: Readonly<Record<string, { provider?: string }>> | null
): Partial<Record<RailProviderId, RailSpend>> {
  const out: Partial<Record<RailProviderId, RailSpend>> = {};
  if (!agents) return out;
  for (const [agentId, s] of Object.entries(samples)) {
    const agent = agents[agentId];
    if (!agent) continue;
    const p = providerOfAgent(agent.provider);
    const tokens = s.input + s.output + s.cacheRead + s.cacheCreation;
    if (!p || !(tokens > 0)) continue;
    const priced = Number.isFinite(s.usd) && s.usd > 0;
    const cur = out[p];
    if (!cur) out[p] = { usd: priced ? s.usd : null, tokens };
    else {
      cur.tokens += tokens;
      cur.usd = priced && cur.usd !== null ? cur.usd + s.usd : null;
    }
  }
  return out;
}
