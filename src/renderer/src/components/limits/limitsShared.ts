/**
 * The last usage-limits snapshot the title-bar chip read, shared with the rail's
 * provider icons so the app keeps ONE minute poll of `telemetry:usageLimits`.
 * The chip publishes every successful read here; a reader that finds nothing
 * (or something old) asks once for what is kept. No engine is asked by this module.
 */
import { useSyncExternalStore } from 'react';
import type { UsageLimitsSnapshot } from '@shared/usageLimits';

interface Held { snapshot: UsageLimitsSnapshot; at: number }

let held: Held | null = null;
const listeners = new Set<() => void>();

/** Called by whoever read a snapshot (the chip, the rail's own click refresh). */
export function publishLimits(snapshot: UsageLimitsSnapshot): void {
  held = { snapshot, at: Date.now() };
  for (const l of listeners) l();
}

function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => { listeners.delete(l); };
}

/** The shared snapshot and the time it was published (null before any read). */
export function useSharedLimits(): Held | null {
  return useSyncExternalStore(subscribe, () => held);
}
