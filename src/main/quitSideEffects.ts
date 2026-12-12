/**
 * The small last steps every quit owes, in one list: agent browsers, engine
 * login terminals, the last minute of token use, this office's number and
 * the hive's floor lock. A normal quit runs them from `will-quit`; a path
 * that leaves through `app.relaunch()` + `app.exit()` (the Nuria sign-out),
 * which skips every `will-quit` listener, runs the same list itself.
 *
 * Electron free. Each step runs at most once per process, whichever path
 * gets there first, and a throwing step never stops the others.
 */
export interface QuitSideEffects {
  /** Add a step. Steps run in the order they were added. */
  add(name: string, fn: () => void): void;
  /** Run every step not run yet. Safe to call more than once. */
  runAll(): void;
  /** The names, in order (tests). */
  names(): string[];
}

export function createQuitSideEffects(log: (line: string) => void = (l) => console.error(l)): QuitSideEffects {
  const steps: Array<{ name: string; fn: () => void; done: boolean }> = [];
  return {
    add(name, fn) {
      steps.push({ name, fn, done: false });
    },
    runAll() {
      for (const s of steps) {
        if (s.done) continue;
        s.done = true;
        try { s.fn(); } catch (e) { try { log(`[quit] ${s.name}: ${e instanceof Error ? e.message : String(e)}`); } catch { /* never */ } }
      }
    },
    names() {
      return steps.map((s) => s.name);
    }
  };
}
