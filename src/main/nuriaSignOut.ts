/**
 * "Sair" (design rev. 2, §2.4): the order of a sign-out, Electron free.
 *
 *  1. unsaved IDE edits, for every window (cancel aborts, nothing changed);
 *  2. the confirmation dialog (cancel aborts, nothing changed);
 *  3. wipe the session (memory and store; best-effort revocation inside);
 *  4. flip the session beacon so floors close themselves;
 *  5. allowQuit, then stop every agent's terminal;
 *  6. stop every service (the same steps as a quit), then the last steps
 *     every quit owes (agent browsers, engine logins, token use, the office
 *     number, the floor lock: index.ts quitSideEffects);
 *  7. stop Codex daemons and drain the hive's commit queue, with caps (the
 *     work `will-quit` does, which `app.exit()` would skip);
 *  8. relaunch and exit.
 *
 * Each step after the confirmation is best-effort: a throw is logged and the
 * sign-out goes on, so the app never stays half torn down.
 */
export interface NuriaSignOutDeps {
  confirmIdeEdits: () => boolean | Promise<boolean>;
  /** The confirmation; async so a native sheet never freezes main (PTYs, broker, IPC). */
  confirm: () => boolean | Promise<boolean>;
  wipeSession: () => Promise<unknown>;
  /** Cap on the wipe (the revocation inside it already has its own 5 s). */
  wipeCapMs?: number;
  flipBeacon: () => void;
  allowQuit: () => void;
  killAll: () => void;
  teardownServices: () => void;
  /** The `will-quit` steps that `app.exit()` would skip (index.ts quitSideEffects). */
  quitSideEffects?: () => void;
  drainForQuit: (o: { capMs: number }) => Promise<unknown>;
  drainCapMs?: number;
  relaunch: () => void;
  exit: (code: number) => void;
  log?: (line: string) => void;
}

export type NuriaSignOutResult = { ok: true } | { ok: false; error: 'cancelled' | 'busy' };

const capped = (p: Promise<unknown>, ms: number): Promise<unknown> =>
  Promise.race([p.catch(() => undefined), new Promise<void>((r) => { const h = setTimeout(r, ms); (h as { unref?: () => void }).unref?.(); })]);

export function createNuriaSignOut(d: NuriaSignOutDeps) {
  let running = false;
  const log = (l: string) => { try { d.log?.(l); } catch { /* never */ } };
  const step = (name: string, fn: () => void) => {
    try { fn(); } catch (e) { log(`[nuria-signout] ${name}: ${e instanceof Error ? e.message : String(e)}`); }
  };

  return async function signOutAndRelaunch(): Promise<NuriaSignOutResult> {
    if (running) return { ok: false, error: 'busy' };
    running = true;
    let committed = false;
    try {
      if (!(await d.confirmIdeEdits())) return { ok: false, error: 'cancelled' };
      if (!(await d.confirm())) return { ok: false, error: 'cancelled' };
      committed = true;
      log('[nuria-signout] signing out');
      await capped(Promise.resolve().then(d.wipeSession), d.wipeCapMs ?? 6_000);
      step('beacon', d.flipBeacon);
      step('allowQuit', d.allowQuit);
      step('killAll', d.killAll);
      step('teardown', d.teardownServices);
      if (d.quitSideEffects) step('quitSideEffects', d.quitSideEffects);
      await capped(Promise.resolve().then(() => d.drainForQuit({ capMs: d.drainCapMs ?? 5_000 })), (d.drainCapMs ?? 5_000) + 1_000);
      step('relaunch', d.relaunch);
      step('exit', () => d.exit(0));
      return { ok: true };
    } finally {
      if (!committed) running = false;
    }
  };
}
