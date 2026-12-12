/**
 * The Electron side of "Entrar com a Nuria": builds main/nuriaAuth.ts's deps
 * from the real app (sealed secret store, safeStorage health, system browser,
 * localized result pages), the main-process gate (main/nuriaGate.ts), the
 * session beacon floors read, the sign-out sequence (main/nuriaSignOut.ts) and
 * the sender-checked IPC.
 *
 * The issuer is https://mcp.nuria.run. NURIA_AUTH_ISSUER and
 * NURIA_AUTH_OPEN=print are honoured only by a build that is not packaged
 * (shared/nuriaAuth.ts nuriaRuntimeConfig), so a packaged app cannot be
 * pointed elsewhere by its environment.
 *
 * A floor (isFloorProcess) never signs in and holds no token: its gate is fed
 * by the main install's beacon, and it closes itself when main signs out.
 *
 * Call `startNuriaAuth()` after `app.whenReady()` and before `createWindow`.
 */
import { app, BrowserWindow, clipboard, dialog, ipcMain, safeStorage, shell, type IpcMainInvokeEvent } from 'electron';
import ptBR from '../renderer/src/i18n/locales/pt-BR.json';
import en from '../renderer/src/i18n/locales/en.json';
import es from '../renderer/src/i18n/locales/es.json';
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NURIA_LOGIN_REQUIRED, NURIA_SIGNUP_URL, isAppPageUrl, mcpRouteAllows, nuriaLangFromLocale, nuriaRuntimeConfig, resourceFor, storeHealth, type NuriaLang, type NuriaMcpConsent, type NuriaPublicState } from '../shared/nuriaAuth';
import { devRendererUrl } from './packagedRoads';
import * as integrations from './integrations';
import { createNuriaAuth, type NuriaAuth, type NuriaPages } from './nuriaAuth';
import { registerNuriaAuthIpc, type NuriaAuthIpcTarget } from './nuriaAuthIpc';
import { createBeaconWriter, createMainSessionLink, createNuriaGate, watchFloorBeacon, type NuriaGate } from './nuriaGate';
import { createNuriaSignOut } from './nuriaSignOut';
import { telemetryFor, type NuriaTelemetryEvent } from './nuriaTelemetry';
export type { NuriaTelemetryEvent } from './nuriaTelemetry';
import { isFloorProcess, sharedDataDir } from './sharedData';
import { pidAlive } from './floorLock';

/** The main-process words of "Sair" and the paused-automation notice. */
interface NuriaMainWords {
  page: NuriaPages;
  account: { signOut: string; signOutConfirm: string; signOutDetail: string; signOutBrowserNote: string; signOutFloors: string; cancel: string };
  paused: { title: string; notification: string };
}
type LocaleWords = { nuriaAuth: NuriaMainWords };
const LOCALES: Record<NuriaLang, LocaleWords> = {
  'pt-BR': ptBR as unknown as LocaleWords,
  en: en as unknown as LocaleWords,
  es: es as unknown as LocaleWords
};

const words = (lang: NuriaLang): NuriaMainWords => (LOCALES[lang] ?? LOCALES['pt-BR']).nuriaAuth;

export function nuriaPages(lang: NuriaLang): NuriaPages {
  return words(lang).page;
}

/** The app's language as the renderer last told main (a bare enum in
 *  userData, no account data), so the start-time notice speaks it. */
const langFile = (): string => join(app.getPath('userData'), 'nuria-lang.txt');
function rememberLang(lang: NuriaLang): void {
  try { writeFileSync(langFile(), lang, 'utf8'); } catch { /* a convenience */ }
}
/** Before any window: the remembered language, else the OS locale's, else pt-BR. */
export function nuriaNoticeLang(): NuriaLang {
  let saved: string | undefined;
  try { saved = readFileSync(langFile(), 'utf8').trim(); } catch { saved = undefined; }
  let locale: string | undefined;
  try { locale = app.getLocale(); } catch { locale = undefined; }
  return nuriaLangFromLocale(saved, locale);
}

/** The paused-automation notice (D2), in the app's language. */
export function nuriaPausedNotice(lang: NuriaLang = nuriaNoticeLang()): { title: string; body: string } {
  const w = words(lang).paused;
  return { title: w.title, body: w.notification };
}

/** The app's own window, main frame, showing the app's own page. */
export function isTrustedNuriaSender(evt: IpcMainInvokeEvent): boolean {
  const win = BrowserWindow.fromWebContents(evt.sender);
  if (!win || win.isDestroyed()) return false;
  const frame = evt.senderFrame;
  if (!frame || frame !== evt.sender.mainFrame) return false;
  return isAppPageUrl(frame.url, devRendererUrl(app.isPackaged, process.env));
}

export interface NuriaHostHooks {
  /** After a sign-in: bring the window to the front. */
  focusWindow?: () => void;
  /** "Sair": the unsaved IDE edits check for every window (true = go on). */
  confirmIdeEdits: () => boolean;
  /** Is any process floor of this install open (for the dialog's extra line)? */
  floorsOpen?: () => boolean;
  allowQuit: () => void;
  killAll: () => void;
  /** Every service a quit stops (index.ts teardownServices). */
  teardownServices: () => void;
  /** The will-quit steps app.exit() skips (index.ts quitSideEffects). */
  quitSideEffects?: () => void;
  /** Codex daemons + the hive commit drain, capped (index.ts drainForQuit). */
  drainForQuit: (o: { capMs: number }) => Promise<unknown>;
  /** A floor whose main install signed out: its own clean quit. */
  floorQuit: () => void;
  /** The post-login MCP card (D4): write the catalog consent ('god' = the
   *  orchestrator's own grant, 'all' = the floor default). 'none' writes nothing. */
  writeMcpConsent?: (choice: Exclude<NuriaMcpConsent, 'none'>) => void;
  /** Funnel telemetry (TELEMETRY.md): fixed event names, fixed enums, no account data. */
  track?: (event: NuriaTelemetryEvent, props?: Record<string, string>) => void;
}

let auth: NuriaAuth | null = null;
let gate: NuriaGate | null = null;
let mcpUpstream: string | null = null;

/** The upstream MCP endpoint for this run's issuer (null before start / in a floor). */
export function nuriaMcpUpstream(): string | null {
  return mcpUpstream;
}

/** The broker route's gate for an agent whose catalog grant is `catalogGranted`
 *  (shared mcpRouteAllows: no live session ⇒ the token step answers why). */
export function nuriaMcpRouteAllows(catalogGranted: boolean): boolean {
  return mcpRouteAllows(auth?.getState() ?? null, catalogGranted);
}

/** The auth core, in the main install only (null in a floor and before start). */
export function nuriaAuth(): NuriaAuth | null {
  return auth;
}

/** The gate every hive-bound start goes through. Closed until started. */
export function nuriaGate(): NuriaGate | null {
  return gate;
}

/** True when hive-bound services may start (index.ts guards). */
export function isNuriaReady(): boolean {
  return gate?.isReady() ?? false;
}

/** Asked before the gate existed (a cold-start deep link, macOS open-url
 *  before ready): handed to the gate when it starts, same keyed rules. */
const early = new Map<string, () => void>();

/** Run now, or once a session appears (keyed; see nuriaGate.ts). */
export function whenNuriaReady(key: string, fn: () => void): 'ran' | 'queued' {
  if (!gate) { early.set(key, fn); return 'queued'; }
  return gate.whenReady(key, fn);
}

function adoptEarly(g: NuriaGate): void {
  const list = [...early];
  early.clear();
  for (const [k, fn] of list) g.whenReady(k, fn);
}

function broadcast(s: NuriaPublicState): void {
  for (const w of BrowserWindow.getAllWindows()) {
    if (!w.isDestroyed() && !w.webContents.isDestroyed()) w.webContents.send('nuriaAuth:state', s);
  }
}

export function startNuriaAuth(hooks: NuriaHostHooks): NuriaGate {
  if (gate) return gate;
  if (isFloorProcess()) return startFloor(hooks);

  const cfg = nuriaRuntimeConfig(app.isPackaged, process.env);
  mcpUpstream = resourceFor(cfg.issuer);
  const track = (event: NuriaTelemetryEvent, props?: Record<string, string>) => { try { hooks.track?.(event, props); } catch { /* never */ } };
  const beacon = createBeaconWriter({ sharedDir: sharedDataDir(), pid: process.pid });
  // The gate, the beacon and the windows follow the core's emits through one
  // link (nuriaGate.ts). It also holds main's run-level door fact (§3.4):
  // once the gate opened on a session in this run, the hard door never comes
  // back before the next start, even after the renderer reloads and has lost
  // its own memory of the shell.
  const link = createMainSessionLink<NuriaPublicState>({
    isSignedIn: () => auth?.isSignedIn() ?? false,
    required: NURIA_LOGIN_REQUIRED,
    beacon,
    broadcast,
    log: (l) => console.log(l)
  });
  const g = link.gate;
  gate = g;
  const withRunFacts = link.withRunFacts;
  const a = createNuriaAuth({
    issuer: cfg.issuer,
    printAuthorizeUrl: cfg.printAuthorizeUrl,
    // Dev print mode: app.relaunch() (after "Sair") sends the new process's
    // stdout nowhere, so the line also goes to a file in userData. Never in a
    // packaged build (nuriaRuntimeConfig ignores the switch there too). The
    // address carries state and the PKCE challenge, no code and no token.
    print: (line) => {
      console.info(line);
      if (app.isPackaged) return;
      try { appendFileSync(join(app.getPath('userData'), 'nuria-dev-authorize.txt'), `${new Date().toISOString()} ${line}\n`, 'utf8'); } catch { /* a dev convenience */ }
    },
    openExternal: (url) => shell.openExternal(url),
    secrets: {
      get: (ref) => integrations.getSecret(ref, { kind: 'app' }),
      set: (ref, text) => integrations.setSecret(ref, { kind: 'app' }, text),
      remove: (ref) => integrations.deleteSecret(ref)
    },
    storeHealth: () => storeHealth({
      platform: process.platform,
      backend: process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : null,
      encryptionAvailable: safeStorage.isEncryptionAvailable(),
      fileState: integrations.secretFileState()
    }),
    emit: link.onState,
    // Codes only (D8): no account data, no token, no URL.
    log: (code) => {
      console.log('[nuria-auth]', code);
      const t = telemetryFor(code);
      if (t) track(t.event, t.props);
    },
    pages: nuriaPages,
    onSignedIn: hooks.focusWindow
  });
  auth = a;
  a.init();
  link.afterInit();
  adoptEarly(g);

  // The dialog needs the caller's language and window, so it is set per call.
  let confirmFor: (() => Promise<boolean>) | null = null;
  const signOutWithDialog = createNuriaSignOut({
    confirmIdeEdits: hooks.confirmIdeEdits,
    confirm: () => (confirmFor ? confirmFor() : false),
    // Committed: nothing may open on the way to the relaunch (nuriaGate.ts).
    wipeSession: async () => { link.beginRelaunch(); await a.signOut(); },
    // Revocation (5 s) plus a refresh still in the air (5 s), both capped inside.
    wipeCapMs: 12_000,
    flipBeacon: () => { beacon.update(false); },
    allowQuit: hooks.allowQuit,
    killAll: hooks.killAll,
    teardownServices: hooks.teardownServices,
    quitSideEffects: hooks.quitSideEffects,
    drainForQuit: hooks.drainForQuit,
    relaunch: () => app.relaunch(),
    exit: (code) => app.exit(code),
    log: (l) => console.log(l)
  });

  // "Usar B e reiniciar" (§3.4): unsaved edits first, then save B's session
  // and run the sign-out's teardown and relaunch (floors close on the beacon).
  const switchAccount = createNuriaSignOut({
    confirmIdeEdits: hooks.confirmIdeEdits,
    confirm: () => true,
    // B is saved with the gate already shut, so adopting it starts nothing
    // (no hive, no Slack, no tunnel) on a path that is about to relaunch. The
    // replaced session's refresh token is revoked (capped) before the relaunch.
    wipeSession: async () => { link.beginRelaunch(); a.resolveMismatch('useNew'); await a.settleRevocations(); },
    wipeCapMs: 12_000,
    flipBeacon: () => { beacon.update(false); },
    allowQuit: hooks.allowQuit,
    killAll: hooks.killAll,
    teardownServices: hooks.teardownServices,
    quitSideEffects: hooks.quitSideEffects,
    drainForQuit: hooks.drainForQuit,
    relaunch: () => app.relaunch(),
    exit: (code) => app.exit(code),
    log: (l) => console.log(l)
  });

  let doorCounted = false;
  registerNuriaAuthIpc(ipcMain, {
    auth: { ...a, getState: () => withRunFacts(a.getState()) },
    isTrustedSender: isTrustedNuriaSender,
    writeClipboard: (text) => clipboard.writeText(text),
    openExternal: (url) => shell.openExternal(url),
    // A dev run pointed at a fake server prints the address instead of opening it.
    openSignup: () => (cfg.printAuthorizeUrl ? console.info(`[nuria-auth] dev: signup is at ${NURIA_SIGNUP_URL}`) : shell.openExternal(NURIA_SIGNUP_URL)),
    doorShown: () => { if (!doorCounted) { doorCounted = true; track('nuria_login_shown'); } },
    onLang: rememberLang,
    // The renderer saw the network come back (§2.3): retry a refresh now
    // instead of at the next backoff step. No arguments, no answer.
    online: () => { a.nudge(); },
    resolveMismatch: (choice) => {
      if (!a.hasPendingSwitch()) return { ok: false, error: 'none' };
      if (choice === 'keepOld') return a.resolveMismatch('keepOld');
      return switchAccount();
    },
    setMcpConsent: (choice, acceptScope) => {
      const r = a.setMcpAllowed(choice !== 'none', acceptScope === true);
      if (!r.ok) return { ok: false, error: 'signed_out' };
      if (choice !== 'none') {
        try { hooks.writeMcpConsent?.(choice); } catch (e) {
          console.error('[nuria-auth] mcp consent not saved:', e instanceof Error ? e.message : 'error');
          return { ok: false, error: 'not_saved' };
        }
      }
      track('nuria_mcp_consent', { choice });
      return { ok: true };
    },
    signOut: (lang, evt) => {
      const win = BrowserWindow.fromWebContents((evt as IpcMainInvokeEvent).sender);
      // The async sheet: main keeps serving PTYs, the broker and IPC while it is open.
      confirmFor = async () => {
        const w = words(lang).account;
        // A short question as the bold message; the consequences and notes as detail.
        const detail = [w.signOutDetail, w.signOutBrowserNote, hooks.floorsOpen?.() ? w.signOutFloors : ''].filter(Boolean).join('\n\n');
        const opts = { type: 'question' as const, buttons: [w.cancel, w.signOut], defaultId: 0, cancelId: 0, message: w.signOutConfirm, detail };
        const r = win && !win.isDestroyed() ? await dialog.showMessageBox(win, opts) : await dialog.showMessageBox(opts);
        return r.response === 1;
      };
      return signOutWithDialog();
    }
  });
  return g;
}

/** A floor: no sign-in of its own; the main install's beacon opens its gate. */
function startFloor(hooks: NuriaHostHooks): NuriaGate {
  let watchReady = false;
  const g = createNuriaGate({ source: () => watchReady, required: NURIA_LOGIN_REQUIRED, log: (l) => console.log(l) });
  gate = g;
  const state = (): NuriaPublicState => (g.isReady()
    ? { status: 'signedIn', phase: 'idle' }
    : { status: 'signedOut', phase: 'idle', floorWaitMain: true });
  const refused = { ok: false, error: 'floor' } as const;
  const target: NuriaAuthIpcTarget = {
    getState: state,
    signIn: () => refused,
    retryFresh: () => refused,
    reopen: () => refused,
    authorizeUrl: () => null,
    cancel: () => ({ ok: true })
  };
  if (NURIA_LOGIN_REQUIRED) {
    const watch = watchFloorBeacon({
      sharedDir: sharedDataDir(),
      pidAlive,
      onReady: () => {
        watchReady = true;
        console.log('[nuria-gate] floor: the main window is signed in');
        g.poke();
        broadcast(state());
      },
      onRevoked: () => {
        console.log('[nuria-gate] floor: the main window signed out; closing this floor');
        g.reset();
        watchReady = false;
        broadcast(state());
        try { hooks.floorQuit(); } catch (e) { console.error('[nuria-gate] floor quit failed:', e); }
      }
    });
    watchReady = watch.ready();
  }
  adoptEarly(g);
  registerNuriaAuthIpc(ipcMain, {
    auth: target,
    isTrustedSender: isTrustedNuriaSender,
    writeClipboard: () => undefined,
    openExternal: async () => undefined,
    signOut: async () => refused
  });
  return g;
}
