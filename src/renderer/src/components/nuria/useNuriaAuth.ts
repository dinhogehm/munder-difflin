/**
 * The renderer's view of the Nuria session: `NuriaPublicState` from main
 * (main/nuriaAuthHost.ts), never a token. Loaded once and kept current from
 * the `nuriaAuth:state` events. Shared by the door, the banners, the account
 * button and Settings → Conta Nuria through one tiny store, so every surface
 * reads the same state.
 */
import { useSyncExternalStore } from 'react';
import i18n from '@/i18n';
import { nuriaLang, type NuriaLang, type NuriaPublicState } from '@shared/nuriaAuth';

type Listener = () => void;

let current: NuriaPublicState | null = null;
let started = false;
const listeners = new Set<Listener>();

function set(next: NuriaPublicState): void {
  current = next;
  for (const l of listeners) l();
}

/** What the door shows when main could not be asked (an old preload, a test). */
const FALLBACK: NuriaPublicState = { status: 'signedOut', phase: 'idle' };

function start(): void {
  if (started) return;
  started = true;
  const api = window.cth?.nuriaAuth;
  if (!api) { set(FALLBACK); return; }
  api.onState((s) => { if (s) set(s); });
  // Main cannot see the network come back; the window can. An offline session
  // then retries its refresh at once instead of at the next backoff step.
  window.addEventListener('online', () => { void api.online?.().catch(() => undefined); });
  api.getState().then((s) => {
    // An event that arrived first is newer than this answer.
    if (current === null) set(s ?? FALLBACK);
  }, () => { if (current === null) set(FALLBACK); });
}

function subscribe(l: Listener): () => void {
  start();
  listeners.add(l);
  return () => { listeners.delete(l); };
}

/** The session state, or null until main answered the first time. */
export function useNuriaAuth(): NuriaPublicState | null {
  return useSyncExternalStore(subscribe, () => current, () => current);
}

/** The language main renders the browser-tab pages in (the app's own). */
export function nuriaLangNow(): NuriaLang {
  return nuriaLang(i18n.language);
}

/** Test seam: forget the store. */
export function _resetNuriaAuthForTests(): void {
  current = null;
  started = false;
  listeners.clear();
}
