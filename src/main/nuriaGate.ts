/**
 * The main-process gate of "Entrar com a Nuria" (design rev. 2, §3.2, §3.5).
 *
 * Every hive-bound service of an install (hive bootstrap with its router,
 * missions, worker watcher and integration broker, Slack ingestion, the
 * webhook server and its public tunnel) starts only through `whenReady(key,
 * fn)`. While nobody is signed in the call is kept pending under its key; a
 * second call with the same key replaces the first (only concurrent pending
 * calls are de-duplicated: there is no once-latch, so the bootstrap after
 * onboarding runs even though the one at launch already did). When a session
 * appears, `poke()` runs everything pending in the order it was first asked.
 *
 * Ready stays latched for the rest of the run once a session was seen: a
 * session that expires while the shell is up does not stop the hive (§3.4,
 * the door comes back at the next start). Only an explicit sign-out clears
 * it, and that path tears everything down and relaunches anyway.
 *
 * The floor half: the main install writes a session beacon in the shared data
 * folder (`nuria-session.json`: signed in or not, an epoch that changes on
 * every sign-in and sign-out, the main pid; no account data, no token). A
 * floor's gate is fed by that beacon instead of a session: ready only while
 * the beacon says signed in and the main process is alive, and once running
 * it quits when the epoch flips (sign-out or account switch).
 *
 * Honest limit (§5.1, D10): this is a product gate, not an enforcement point.
 * A same-user process can forge the beacon or skip the gate.
 *
 * Electron free; the host wires it (main/nuriaAuthHost.ts).
 */
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** What a refused start answers while nobody is signed in. */
export const NURIA_SIGNED_OUT = 'nuria_signed_out';

export const NURIA_BEACON_FILE = 'nuria-session.json';
/** How often a floor reads the beacon. */
export const NURIA_BEACON_POLL_MS = 30_000;

export interface NuriaGateDeps {
  /** Is there a session (main) or a valid beacon (floor) right now? */
  source: () => boolean;
  /** NURIA_LOGIN_REQUIRED: when false the gate is always open (the fallback). */
  required?: boolean;
  log?: (line: string) => void;
}

export interface NuriaGate {
  isReady(): boolean;
  /** Run now when ready, else keep pending under `key` (replacing an older one). */
  whenReady(key: string, fn: () => void): 'ran' | 'queued';
  /** Re-read the source; when ready, run everything pending. */
  poke(): void;
  /** An explicit sign-out: the latch is cleared, nothing pending survives. */
  reset(): void;
  pendingKeys(): string[];
}

export function createNuriaGate(deps: NuriaGateDeps): NuriaGate {
  const required = deps.required !== false;
  const pending = new Map<string, () => void>();
  let latched = false;
  const log = (l: string) => { try { deps.log?.(l); } catch { /* logging never breaks the gate */ } };

  function isReady(): boolean {
    if (!required || latched) return true;
    let ok = false;
    try { ok = deps.source(); } catch { ok = false; }
    if (ok) latched = true;
    return ok;
  }

  function run(key: string, fn: () => void): void {
    try { fn(); } catch (e) { log(`[nuria-gate] ${key} failed: ${e instanceof Error ? e.message : String(e)}`); }
  }

  function whenReady(key: string, fn: () => void): 'ran' | 'queued' {
    if (isReady()) {
      pending.delete(key);
      run(key, fn);
      return 'ran';
    }
    if (!pending.has(key)) log(`[nuria-gate] ${key} waits for a Nuria session`);
    pending.set(key, fn);
    return 'queued';
  }

  function poke(): void {
    if (!isReady() || pending.size === 0) return;
    const list = [...pending];
    pending.clear();
    log(`[nuria-gate] session ready; starting ${list.map(([k]) => k).join(', ')}`);
    for (const [k, fn] of list) run(k, fn);
  }

  function reset(): void {
    latched = false;
    pending.clear();
  }

  return { isReady, whenReady, poke, reset, pendingKeys: () => [...pending.keys()] };
}

// ─── Main: the auth core's emits → gate, beacon, windows ───────────────────

/**
 * How main/nuriaAuthHost.ts turns each state the auth core emits into the
 * gate, the beacon and the windows. Electron free so the order is testable.
 *
 * `beginRelaunch()` is called once a sign-out or an account switch is
 * committed (both end in a teardown and a relaunch). From then on nothing
 * opens: the gate reads no session (so it cannot latch again, and every
 * start guard refuses), pending starts stay pending, the beacon is left to
 * the sign-out's own flip, and no state goes to the windows. Without this, a
 * switch adopting the new account (or a sign-out cancelling an attempt)
 * emits while a session is in memory, and the gate would run every pending
 * start (hive, Slack, the webhook tunnel) right before the teardown.
 */
export function createMainSessionLink<S extends { status: string; gateOpen?: boolean }>(o: {
  isSignedIn: () => boolean;
  required?: boolean;
  beacon: { update(signedIn: boolean): unknown };
  broadcast: (s: S) => void;
  log?: (line: string) => void;
}) {
  let relaunching = false;
  /** The run-level door fact (§3.4): the gate opened on a session in this run. */
  let opened = false;
  const gate = createNuriaGate({ source: () => !relaunching && o.isSignedIn(), required: o.required, log: o.log });
  const withRunFacts = (s: S): S => (opened ? { ...s, gateOpen: true } : s);
  return {
    gate,
    withRunFacts,
    /** The auth core's emit. */
    onState(s: S): void {
      if (relaunching) return;
      // A session appeared: start what waited for it, and tell the floors.
      gate.poke();
      if (s.status === 'signedIn' && gate.isReady()) opened = true;
      o.broadcast(withRunFacts(s));
      o.beacon.update(gate.isReady());
    },
    /** After the core's init (a stored session opens the gate at once). */
    afterInit(): void {
      if (o.isSignedIn() && gate.isReady()) opened = true;
      o.beacon.update(gate.isReady());
    },
    /** A sign-out or switch is committed: nothing opens until the relaunch. */
    beginRelaunch(): void {
      relaunching = true;
      opened = false;
      gate.reset();
    },
    relaunching: () => relaunching
  };
}

// ─── Session beacon (main writes, floors read) ─────────────────────────────

export interface NuriaBeacon {
  signedIn: boolean;
  epoch: string;
  mainPid: number;
  updatedAt: number;
}

export function beaconPath(sharedDir: string): string {
  return join(sharedDir, NURIA_BEACON_FILE);
}

export function readBeacon(sharedDir: string): NuriaBeacon | null {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(beaconPath(sharedDir), 'utf8')); } catch { return null; }
  if (!raw || typeof raw !== 'object') return null;
  const b = raw as Record<string, unknown>;
  if (typeof b.signedIn !== 'boolean' || typeof b.epoch !== 'string' || !b.epoch || typeof b.mainPid !== 'number' || !Number.isInteger(b.mainPid) || b.mainPid <= 0) return null;
  return { signedIn: b.signedIn, epoch: b.epoch, mainPid: b.mainPid, updatedAt: typeof b.updatedAt === 'number' ? b.updatedAt : 0 };
}

/**
 * The beacon main should write now. The epoch is kept while the signed-in
 * flag stays what it was (a relaunch with the same stored session keeps its
 * floors) and changes on every flip.
 */
export function nextBeacon(prev: NuriaBeacon | null, signedIn: boolean, mainPid: number, now: number, newEpoch: () => string = () => randomBytes(8).toString('hex')): NuriaBeacon {
  const epoch = prev && prev.signedIn === signedIn ? prev.epoch : newEpoch();
  return { signedIn, epoch, mainPid, updatedAt: now };
}

/** Atomic write (temp + rename), owner-only. Exactly the four fields, never account data. */
export function writeBeacon(sharedDir: string, b: NuriaBeacon): boolean {
  try {
    mkdirSync(sharedDir, { recursive: true });
    const file = beaconPath(sharedDir);
    const tmp = `${file}.${process.pid}.tmp`;
    const body: NuriaBeacon = { signedIn: b.signedIn, epoch: b.epoch, mainPid: b.mainPid, updatedAt: b.updatedAt };
    writeFileSync(tmp, JSON.stringify(body), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, file);
    return true;
  } catch {
    return false;
  }
}

/** Main's beacon writer: writes only when the signed-in flag (or the pid) changes. */
export function createBeaconWriter(o: { sharedDir: string; pid: number; now?: () => number; newEpoch?: () => string }) {
  const now = o.now ?? Date.now;
  let last: NuriaBeacon | null = null;
  return {
    update(signedIn: boolean): NuriaBeacon {
      const prev = last ?? readBeacon(o.sharedDir);
      const next = nextBeacon(prev, signedIn, o.pid, now(), o.newEpoch);
      if (!last || last.signedIn !== next.signedIn || last.epoch !== next.epoch || last.mainPid !== next.mainPid) {
        writeBeacon(o.sharedDir, next);
        last = next;
      }
      return next;
    },
    current: () => last
  };
}

export interface FloorBeaconWatch {
  /** Ready now: the beacon says signed in and main is alive (latched once seen). */
  ready(): boolean;
  /** Read the beacon once (the timer does this every 30 s). */
  check(): void;
  stop(): void;
}

/**
 * A floor's view of the beacon. `onReady` fires once, when the floor may start
 * its services. `onRevoked` fires once, when a floor that was ready sees the
 * main install sign out (flag off, file gone, or a new epoch); the host then
 * runs the floor's own teardown and quits. A main process that died without
 * signing out revokes it too (§3.5): nobody is left to hold the session. The
 * pid must be gone on two polls in a row, so a relaunch that writes its new
 * pid within one poll does not count.
 */
export function watchFloorBeacon(o: {
  sharedDir: string;
  pidAlive: (pid: number) => boolean;
  onReady: () => void;
  onRevoked: () => void;
  intervalMs?: number;
  timers?: { setInterval: (fn: () => void, ms: number) => unknown; clearInterval: (h: unknown) => void };
}): FloorBeaconWatch {
  const T = o.timers ?? {
    setInterval: (fn: () => void, ms: number) => { const h = setInterval(fn, ms); h.unref?.(); return h; },
    clearInterval: (h: unknown) => clearInterval(h as ReturnType<typeof setInterval>)
  };
  let epoch: string | null = null;
  let revoked = false;
  let handle: unknown = null;
  let deadPolls = 0;

  function check(): void {
    if (revoked) return;
    const b = readBeacon(o.sharedDir);
    if (epoch === null) {
      if (b && b.signedIn && o.pidAlive(b.mainPid)) {
        epoch = b.epoch;
        try { o.onReady(); } catch { /* host logs */ }
      }
      return;
    }
    deadPolls = b && !o.pidAlive(b.mainPid) ? deadPolls + 1 : 0;
    if (!b || !b.signedIn || b.epoch !== epoch || deadPolls >= 2) {
      revoked = true;
      stop();
      try { o.onRevoked(); } catch { /* host logs */ }
    }
  }

  function stop(): void {
    if (handle !== null) T.clearInterval(handle);
    handle = null;
  }

  check();
  if (!revoked) handle = T.setInterval(check, o.intervalMs ?? NURIA_BEACON_POLL_MS);
  return { ready: () => epoch !== null && !revoked, check, stop };
}
