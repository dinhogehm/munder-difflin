/**
 * The Nuria pieces of a running shell (design §2.5, §3.4, §4):
 *
 *  - NuriaBanner: the expired-session banner (not dismissable, "Entrar de
 *    novo") or the offline banner (dismissable for this run). Drawn by
 *    whichever shell view is on top: the App header without a terminal,
 *    FullscreenTerminal (focus mode, the usual view) right under its window
 *    bar. "Entrar de novo" asks App for the dialog with `cth:nuria-reauth`.
 *  - NuriaAccountButton: the account entry (an initial on the Nuria red, an
 *    amber dot offline, a red dot when expired), at the bottom of the icon
 *    rail and in the App header. It opens Settings → Conta Nuria.
 *  - NuriaMcpConsentCard: once after a sign-in, "let agents read your Nuria
 *    account?" with [Só o Michael] [Todos os agentes] [Agora não]; default
 *    focus on "Agora não" (D4).
 *
 * All in the app theme (tokens), unlike the dark door.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import { accountLabel, type NuriaPublicState } from '@shared/nuriaAuth';
import './nuria.css';

/** App opens the re-sign-in dialog on this event (any view can ask). */
export const NURIA_REAUTH_EVENT = 'cth:nuria-reauth';
export function requestNuriaReauth(): void {
  window.dispatchEvent(new CustomEvent(NURIA_REAUTH_EVENT));
}

/** "Dismissed for this run", shared by every place the banner is drawn. */
let offlineDismissedFlag = false;
const dismissListeners = new Set<() => void>();
function dismissOffline(): void {
  offlineDismissedFlag = true;
  for (const l of dismissListeners) l();
}
function useOfflineDismissed(): boolean {
  return useSyncExternalStore(
    (l) => { dismissListeners.add(l); return () => { dismissListeners.delete(l); }; },
    () => offlineDismissedFlag,
    () => offlineDismissedFlag
  );
}

export function NuriaBanner({ state, onReauth = requestNuriaReauth }: { state: NuriaPublicState; onReauth?: () => void }) {
  const { t } = useTranslation();
  const offlineDismissed = useOfflineDismissed();
  if (state.status === 'signedOut' && state.reason === 'expired') {
    return (
      <div className="nuria-banner nuria-banner--expired" role="alert" data-nuria-banner="expired">
        <span className="nuria-banner__text">{t('nuriaAuth.reauth.banner')}</span>
        <button type="button" className="nuria-btn nuria-btn--secondary nuria-btn--sm" onClick={onReauth} data-nuria-reauth>
          {t('nuriaAuth.reauth.action')}
        </button>
      </div>
    );
  }
  if (state.status === 'signedIn' && state.offline && !offlineDismissed) {
    return (
      <div className="nuria-banner nuria-banner--offline" role="status" aria-live="polite" data-nuria-banner="offline">
        <span className="nuria-banner__text">{t('nuriaAuth.banner.offline')}</span>
        <button type="button" className="nuria-icon-btn" aria-label={t('nuriaAuth.banner.dismiss')} onClick={dismissOffline}>
          <span aria-hidden="true">×</span>
        </button>
      </div>
    );
  }
  return null;
}

/** The last account initial shown in this renderer run: when the session
 *  expires main wipes the account, and the avatar must not suddenly look like
 *  another person ("N") just as they are asked to sign in again. */
let lastInitial: string | null = null;

/** The first letter of the account's name or email, else the last one shown
 *  while the session is expired, else "N". */
export function accountInitial(state: NuriaPublicState): string {
  const label = accountLabel(state.account);
  const ch = label ? [...label.trim()][0] : undefined;
  if (ch) { lastInitial = ch.toLocaleUpperCase(); return lastInitial; }
  if (state.status === 'signedOut' && state.reason === 'expired' && lastInitial) return lastInitial;
  return 'N';
}

export function NuriaAccountButton({ state, place = 'header' }: { state: NuriaPublicState; place?: 'header' | 'rail' }) {
  const { t } = useTranslation();
  const expired = state.status === 'signedOut' && state.reason === 'expired';
  const offline = state.status === 'signedIn' && state.offline === true;
  const name = accountLabel(state.account) ?? t('nuriaAuth.account.unnamed');
  const label = expired ? t('nuriaAuth.account.avatarExpired') : offline ? t('nuriaAuth.account.avatarOffline') : t('nuriaAuth.account.avatar', { name });
  return (
    <button
      type="button"
      className={`nuria-avatar nuria-avatar--${place} cth-titlebar-nodrag cth-tip`}
      aria-label={label}
      data-tip={label}
      data-nuria-avatar={place}
      onClick={() => window.dispatchEvent(new CustomEvent('cth:open-settings', { detail: { section: 'Account' } }))}
    >
      <span aria-hidden="true">{accountInitial(state)}</span>
      {(expired || offline) && <span className={`nuria-avatar__dot nuria-avatar__dot--${expired ? 'expired' : 'offline'}`} aria-hidden="true" />}
    </button>
  );
}

export function NuriaMcpConsentCard({ onDone }: { onDone: () => void }) {
  const { t } = useTranslation();
  const cardRef = useRef<HTMLElement>(null);
  const laterRef = useRef<HTMLButtonElement>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  busyRef.current = busy;
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    laterRef.current?.focus();
    // Give focus back where it was when the card goes.
    return () => { if (before?.isConnected) { try { before.focus(); } catch { /* gone */ } } };
  }, []);

  const choose = async (choice: 'none' | 'god' | 'all'): Promise<void> => {
    setBusy(true);
    const r = await window.cth.nuriaAuth.setMcpConsent(choice).catch(() => ({ ok: false }));
    setBusy(false);
    // Main records that this account answered (state.mcpOffered): never offered again.
    if (!r.ok) { setNote(t('nuriaAuth.consent.failed')); return; }
    if (choice === 'none') { onDone(); return; }
    setNote(choice === 'god' ? t('nuriaAuth.consent.savedGod') : t('nuriaAuth.consent.savedAll'));
    window.setTimeout(onDone, 3500);
  };
  const chooseRef = useRef(choose);
  chooseRef.current = choose;

  // Keyboard, while focus is in the card (or nowhere): Esc = "Agora não", and
  // Tab cycles through the card's buttons instead of leaving an open dialog.
  // Window capture, so a shell or terminal key handler cannot take it first.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const card = cardRef.current;
      if (!card) return;
      const active = document.activeElement;
      if (!(active === document.body || active === null || card.contains(active))) return;
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        if (!busyRef.current) void chooseRef.current('none');
        return;
      }
      if (e.key !== 'Tab') return;
      const items = [...card.querySelectorAll<HTMLElement>('button:not([disabled])')];
      if (items.length === 0) return;
      const i = items.indexOf(active as HTMLElement);
      e.preventDefault();
      e.stopPropagation();
      const next = i < 0 ? (e.shiftKey ? items.length - 1 : 0) : (i + (e.shiftKey ? -1 : 1) + items.length) % items.length;
      items[next].focus();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  return (
    <section ref={cardRef} className="nuria-consent" role="dialog" aria-labelledby="nuria-consent-title" aria-describedby="nuria-consent-body" data-nuria-consent>
      <h2 id="nuria-consent-title">{t('nuriaAuth.consent.title')}</h2>
      <p id="nuria-consent-body">{t('nuriaAuth.consent.body')}</p>
      <p>{t('nuriaAuth.consent.note')}</p>
      {note ? (
        <p role="status" aria-live="polite" style={{ color: 'var(--cth-ink-900)' }}>{note}</p>
      ) : (
        <div className="nuria-stack">
          <button type="button" className="nuria-btn nuria-btn--secondary nuria-btn--sm" disabled={busy} onClick={() => { void choose('god'); }}>{t('nuriaAuth.consent.god')}</button>
          <button type="button" className="nuria-btn nuria-btn--secondary nuria-btn--sm" disabled={busy} onClick={() => { void choose('all'); }}>{t('nuriaAuth.consent.all')}</button>
          <button ref={laterRef} type="button" className="nuria-btn nuria-btn--app nuria-btn--sm" disabled={busy} onClick={() => { void choose('none'); }}>{t('nuriaAuth.consent.later')}</button>
        </div>
      )}
    </section>
  );
}
