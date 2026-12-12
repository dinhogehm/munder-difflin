/**
 * The sign-in states of "Entrar com a Nuria" (design §1.1, §1.2, §1.6), shared
 * by the start door and the re-sign-in dialog. It only ever sees
 * NuriaPublicState; every address is built and opened by main.
 *
 * States: idle → opening → waiting (Cancel, Open again, Copy link; after 25 s
 * "O navegador mostrou um erro? Tentar de novo"; a countdown in the last 60 s
 * of the 10 minutes) → exchanging; error with "Tentar de novo"; offline (no
 * network on a failed try) retries by itself on the `online` event.
 *
 * Accessibility: the primary action takes focus on open and whenever the
 * attempt ends; Cancel takes it while waiting. The state sentence is in an
 * `aria-live="polite"` region, errors are `role="alert"`, the countdown is
 * announced only at 60 s and 10 s, and Esc cancels while waiting.
 */
import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { NuriaPublicState } from '@shared/nuriaAuth';
import { nuriaLangNow } from './useNuriaAuth';

/** When the "did the browser show an error?" line appears. */
export const BROWSER_ERROR_HINT_MS = 25_000;
/** The countdown is shown only in this last stretch of the wait. */
export const COUNTDOWN_FROM_MS = 60_000;
/** "Finalizando…" offers Cancel after this long (the token call may take 20 s). */
export const EXCHANGE_CANCEL_AFTER_MS = 5_000;

export interface NuriaSignInPanelProps {
  state: NuriaPublicState;
  /** Focus the primary action when mounted (the door, the dialog). */
  autoFocus?: boolean;
  /** The words of the primary button in idle (the door's or "Entrar de novo"). */
  buttonLabel?: string;
}

/** Visually hidden but read by screen readers. */
const SR_ONLY: React.CSSProperties = {
  position: 'absolute', width: 1, height: 1, padding: 0, margin: -1,
  overflow: 'hidden', clip: 'rect(0 0 0 0)', whiteSpace: 'nowrap', border: 0
};

function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export function NuriaSignInPanel({ state, autoFocus = true, buttonLabel }: NuriaSignInPanelProps) {
  const { t } = useTranslation();
  const api = window.cth.nuriaAuth;
  const primaryRef = useRef<HTMLButtonElement>(null);
  const cancelRef = useRef<HTMLButtonElement>(null);
  const statusRef = useRef<HTMLParagraphElement>(null);
  const [exchangeSlow, setExchangeSlow] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const [copied, setCopied] = useState(false);
  /** "Copiar link" was used in this wait: only then the "open it on this computer" hint. */
  const [copiedOnce, setCopiedOnce] = useState(false);
  const [offline, setOffline] = useState(isOffline);
  const [announce, setAnnounce] = useState('');
  const announced = useRef<Set<number>>(new Set());

  const phase = state.phase;
  const waiting = phase === 'waiting';
  const busy = phase === 'opening' || phase === 'exchanging';
  const failedOffline = phase === 'error' && state.error === 'network' && offline;

  const signIn = (): void => { void api.signIn(nuriaLangNow()); };
  const retryFresh = (): void => { void api.retryFresh(nuriaLangNow()); };

  // Tick once a second while waiting (the 25 s hint and the countdown).
  useEffect(() => {
    if (!waiting) { announced.current.clear(); setAnnounce(''); setCopiedOnce(false); return; }
    setNow(Date.now());
    const h = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(h);
  }, [waiting]);

  // Focus: the primary action on open and when an attempt ends; Cancel while
  // waiting. "Finalizando…" removes the button that had focus, so the status
  // line takes it (tabIndex -1) instead of letting it fall to the body.
  useEffect(() => {
    if (waiting) cancelRef.current?.focus();
    else if (phase === 'exchanging') statusRef.current?.focus();
    else if (!busy && autoFocus) primaryRef.current?.focus();
  }, [waiting, busy, autoFocus, phase]);

  // A slow token call: offer Cancel after a few seconds of "Finalizando…".
  useEffect(() => {
    setExchangeSlow(false);
    if (phase !== 'exchanging') return;
    const h = window.setTimeout(() => setExchangeSlow(true), EXCHANGE_CANCEL_AFTER_MS);
    return () => window.clearTimeout(h);
  }, [phase]);

  // Esc = Cancel while waiting.
  useEffect(() => {
    if (!waiting) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') { e.preventDefault(); void api.cancel(); }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [waiting, api]);

  // Offline: follow the network; a try that failed for lack of it is retried
  // once it comes back.
  useEffect(() => {
    const on = (): void => { setOffline(false); };
    const off = (): void => { setOffline(true); };
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, []);
  // Armed only by a try that failed for lack of network, and disarmed by any
  // other phase or error: a later server error must not start a sign-in nobody
  // asked for when the network comes back.
  const retryOnline = useRef(false);
  useEffect(() => {
    if (failedOffline) retryOnline.current = true;
    else if (!(phase === 'error' && state.error === 'network')) retryOnline.current = false;
  }, [failedOffline, phase, state.error]);
  useEffect(() => {
    if (!offline && retryOnline.current && phase === 'error' && state.error === 'network') {
      retryOnline.current = false;
      signIn();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [offline]);

  const since = state.waitingSince ?? now;
  const ends = state.waitEndsAt ?? since + 10 * 60_000;
  const left = Math.max(0, ends - now);
  const showBrowserHint = waiting && now - since >= BROWSER_ERROR_HINT_MS;
  const showCountdown = waiting && left <= COUNTDOWN_FROM_MS;
  const secondsLeft = Math.ceil(left / 1000);

  // The countdown is announced at 60 s and 10 s only, never every second.
  useEffect(() => {
    if (!showCountdown) return;
    for (const mark of [60, 10]) {
      if (secondsLeft <= mark && !announced.current.has(mark)) {
        announced.current.add(mark);
        setAnnounce(t('nuriaAuth.door.countdown', { seconds: mark }));
      }
    }
  }, [showCountdown, secondsLeft, t]);

  const copy = async (): Promise<void> => {
    const r = await api.copyLink();
    if (r.ok) { setCopied(true); setCopiedOnce(true); window.setTimeout(() => setCopied(false), 2500); }
  };

  let status = '';
  if (phase === 'opening') status = t('nuriaAuth.door.opening');
  else if (waiting) status = t('nuriaAuth.door.waiting');
  else if (phase === 'exchanging') status = t('nuriaAuth.door.exchanging');
  else if (phase === 'idle' && state.error === 'denied') status = t('nuriaAuth.error.denied');

  let error = '';
  if (phase === 'error') {
    error = failedOffline ? t('nuriaAuth.error.offline') : t(`nuriaAuth.error.${state.error ?? 'unknown'}`, { defaultValue: t('nuriaAuth.error.unknown') });
  }

  return (
    <div className="nuria-actions" data-nuria-phase={phase}>
      {/* The state sentence: polite live region (§1.2). */}
      <p ref={statusRef} tabIndex={-1} className="nuria-status" role="status" aria-live="polite" data-nuria-status>
        {/* Empty when there is nothing to say: CSS then takes no room for it. */}
        {status && (busy || waiting) && <span className="nuria-spin" aria-hidden="true" />}
        {status && <span>{status}</span>}
      </p>
      <span style={SR_ONLY} aria-live="polite" data-nuria-countdown-announce>{announce}</span>

      {error && <p className="nuria-error" role="alert">{error}</p>}

      {/* While the code is traded ("Finalizando…", up to 20 s) the status line
          with its spinner shows, and Cancel after a few seconds. */}
      {!waiting && phase !== 'exchanging' && (
        <button
          ref={primaryRef}
          type="button"
          className="nuria-btn nuria-btn--primary"
          onClick={signIn}
          disabled={busy}
          aria-busy={busy || undefined}
          data-nuria-primary
        >
          {phase === 'error' ? t('nuriaAuth.door.retry') : (buttonLabel ?? t('nuriaAuth.door.button'))}
        </button>
      )}

      {phase === 'exchanging' && exchangeSlow && (
        <div className="nuria-row">
          <button type="button" className="nuria-btn nuria-btn--secondary nuria-btn--sm" onClick={() => { void api.cancel(); }} data-nuria-exchange-cancel>
            {t('nuriaAuth.door.cancel')}
          </button>
        </div>
      )}

      {waiting && (
        <>
          <div className="nuria-row">
            <button ref={cancelRef} type="button" className="nuria-btn nuria-btn--secondary nuria-btn--sm" onClick={() => { void api.cancel(); }}>
              {t('nuriaAuth.door.cancel')}
            </button>
            <button type="button" className="nuria-btn nuria-btn--secondary nuria-btn--sm" onClick={() => { void api.reopen(); }}>
              {t('nuriaAuth.door.reopen')}
            </button>
            <button type="button" className="nuria-btn nuria-btn--secondary nuria-btn--sm nuria-btn--copy" onClick={() => { void copy(); }}>
              {copied ? t('nuriaAuth.door.copied') : t('nuriaAuth.door.copyLink')}
            </button>
          </div>
          {copiedOnce && <p className="nuria-hint" data-nuria-copy-hint>{t('nuriaAuth.door.copyLinkHint')}</p>}
          {showBrowserHint && (
            <p className="nuria-hint" data-nuria-browser-hint style={{ animation: 'nuria-fade 220ms var(--nuria-ease) both' }}>
              {t('nuriaAuth.door.browserError')}{' '}
              <button type="button" className="nuria-link" onClick={retryFresh}>{t('nuriaAuth.door.browserErrorRetry')}</button>
            </p>
          )}
          {showCountdown && <p className="nuria-hint" aria-hidden="true">{t('nuriaAuth.door.countdown', { seconds: secondsLeft })}</p>}
        </>
      )}

      {state.storeWarning && (
        <p className="nuria-warn" data-nuria-store-warning>{t(`nuriaAuth.error.${state.storeWarning}`)}</p>
      )}
    </div>
  );
}
