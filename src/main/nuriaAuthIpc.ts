/**
 * The `nuriaAuth:*` IPC surface (design §6.2, stage 1). Every handler first
 * checks the sender is one of the app's own windows showing the app's own
 * page; anything else gets `{ok:false, error:'forbidden'}` (or null state)
 * and nothing happens. No handler takes a URL, a token or a free scope
 * string: only a language enum. No handler returns a token.
 *
 * Electron free: the host passes ipcMain, the sender check, the clipboard and
 * the sign-out sequence (main/nuriaSignOut.ts).
 */
import { NURIA_SIGNUP_URL, nuriaLang, nuriaMcpConsent, type NuriaLang, type NuriaMcpConsent, type NuriaPublicState } from '../shared/nuriaAuth';

export interface IpcLike<E> {
  handle(channel: string, fn: (evt: E, ...args: unknown[]) => unknown): void;
}

/** What the handlers need of the auth core (main/nuriaAuth.ts, or a floor's stand-in). */
export interface NuriaAuthIpcTarget {
  getState(): NuriaPublicState;
  signIn(lang: NuriaLang): unknown;
  retryFresh(lang: NuriaLang): unknown;
  reopen(): unknown;
  authorizeUrl(): string | null;
  cancel(): unknown;
}

export interface NuriaIpcDeps<E> {
  auth: NuriaAuthIpcTarget;
  isTrustedSender: (evt: E) => boolean;
  writeClipboard: (text: string) => void;
  openExternal: (url: string) => void | Promise<void>;
  /** The whole "Sair" sequence (confirmations, teardown, relaunch). */
  signOut?: (lang: NuriaLang, evt: E) => Promise<{ ok: boolean; error?: string }>;
  /** The account-mismatch answer (§3.4): 'useNew' switches (teardown + relaunch). */
  resolveMismatch?: (choice: 'useNew' | 'keepOld') => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  /** The post-login MCP card (D4): writes the catalog consent. */
  setMcpConsent?: (choice: NuriaMcpConsent, acceptScope: boolean) => Promise<{ ok: boolean; error?: string }> | { ok: boolean; error?: string };
  /** "Criar conta": where the fixed signup address goes (the browser, or a dev print). */
  openSignup?: () => void | Promise<void>;
  /** The door was drawn (funnel telemetry, no payload). */
  doorShown?: () => void;
  /** The app's language, as the renderer last passed it (signIn, retryFresh,
   *  signOut): main's own words before any window exists use it. */
  onLang?: (lang: NuriaLang) => void;
  /** The renderer saw the network come back: retry a backed-off refresh now. */
  online?: () => void;
}

export const NURIA_IPC_CHANNELS = ['nuriaAuth:getState', 'nuriaAuth:signIn', 'nuriaAuth:retryFresh', 'nuriaAuth:reopen', 'nuriaAuth:copyLink', 'nuriaAuth:cancel', 'nuriaAuth:openSignup', 'nuriaAuth:signOut', 'nuriaAuth:resolveMismatch', 'nuriaAuth:setMcpConsent', 'nuriaAuth:doorShown', 'nuriaAuth:online'] as const;

const FORBIDDEN = { ok: false, error: 'forbidden' } as const;

const langOf = (arg: unknown) => nuriaLang(arg && typeof arg === 'object' ? (arg as { lang?: unknown }).lang : undefined);

export function registerNuriaAuthIpc<E>(ipc: IpcLike<E>, d: NuriaIpcDeps<E>): void {
  const guarded = (channel: string, fn: (evt: E, ...args: unknown[]) => unknown, refused: unknown = FORBIDDEN) =>
    ipc.handle(channel, (evt, ...args) => (d.isTrustedSender(evt) ? fn(evt, ...args) : refused));

  guarded('nuriaAuth:getState', (): NuriaPublicState => d.auth.getState(), null);
  const noteLang = (lang: NuriaLang): NuriaLang => { try { d.onLang?.(lang); } catch { /* never blocks */ } return lang; };
  guarded('nuriaAuth:signIn', (_e, arg) => d.auth.signIn(noteLang(langOf(arg))));
  guarded('nuriaAuth:retryFresh', (_e, arg) => d.auth.retryFresh(noteLang(langOf(arg))));
  guarded('nuriaAuth:reopen', () => d.auth.reopen());
  guarded('nuriaAuth:copyLink', () => {
    const url = d.auth.authorizeUrl();
    if (!url) return { ok: false };
    d.writeClipboard(url);
    return { ok: true };
  });
  guarded('nuriaAuth:cancel', () => d.auth.cancel());
  guarded('nuriaAuth:openSignup', async () => {
    if (d.openSignup) await d.openSignup();
    else await d.openExternal(NURIA_SIGNUP_URL);
    return { ok: true };
  });
  guarded('nuriaAuth:signOut', (evt, arg) => (d.signOut ? d.signOut(noteLang(langOf(arg)), evt) : { ok: false, error: 'unavailable' }));
  guarded('nuriaAuth:resolveMismatch', (_e, arg) => {
    if (arg !== 'useNew' && arg !== 'keepOld') return { ok: false, error: 'invalid' };
    return d.resolveMismatch ? d.resolveMismatch(arg) : { ok: false, error: 'unavailable' };
  });
  // `{choice, acceptScope?}`: an enum and a boolean, nothing else.
  guarded('nuriaAuth:setMcpConsent', (_e, arg) => {
    const o = arg && typeof arg === 'object' ? (arg as { choice?: unknown; acceptScope?: unknown }) : {};
    const choice = nuriaMcpConsent(o.choice);
    if (!choice) return { ok: false, error: 'invalid' };
    return d.setMcpConsent ? d.setMcpConsent(choice, o.acceptScope === true) : { ok: false, error: 'unavailable' };
  });
  guarded('nuriaAuth:doorShown', () => { try { d.doorShown?.(); } catch { /* telemetry never fails */ } return { ok: true }; });
  // Takes no argument: whatever the renderer passes is ignored.
  guarded('nuriaAuth:online', () => { try { d.online?.(); } catch { /* a nudge never fails the caller */ } return { ok: true }; });
}
