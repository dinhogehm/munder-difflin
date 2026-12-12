/**
 * The two small Nuria dialogs over a running shell (design §3.4):
 *
 *  - NuriaReauthDialog: "Entrar de novo" after the session ended. The door's
 *    states in a dialog, not the full window: the shell stays usable behind
 *    it and the hive keeps running. Closes by itself once signed in.
 *  - NuriaMismatchDialog: the new sign-in is a different (or unknown) account.
 *    Shown before anything changes: "Usar B e reiniciar" (main tears down and
 *    relaunches) or "Cancelar e entrar como A" (B's tokens are dropped unsaved).
 *
 * Both are `role="dialog"` with `aria-modal`, labelled by their heading, keep
 * Tab inside, and give focus back to where it was when they close.
 */
import { useEffect, useId, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { accountLabel, type NuriaPublicState } from '@shared/nuriaAuth';
import nuriaMark from '@/assets/nuria-mark.png?url';
import { NuriaSignInPanel } from './NuriaSignInPanel';
import './nuria.css';

function DialogShell({ labelId, children, onEscape, testId }: { labelId: string; children: ReactNode; onEscape?: () => void; testId: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    // Focus the first control unless a child already took it (the panel does).
    window.setTimeout(() => {
      if (ref.current && !ref.current.contains(document.activeElement)) {
        ref.current.querySelector<HTMLElement>('button, [href], select, input, [tabindex]:not([tabindex="-1"])')?.focus();
      }
    }, 0);
    return () => {
      // Back to where focus was; when that is gone (the expired banner's
      // "Entrar de novo" leaves with the dialog once signed in again), to a
      // stable place instead of the page body: the account button, else the
      // shell's main region.
      window.setTimeout(() => {
        const target = before?.isConnected
          ? before
          : document.querySelector<HTMLElement>('[data-nuria-avatar]') ?? document.querySelector<HTMLElement>('main, [role="main"]');
        if (!target || (document.activeElement && document.activeElement !== document.body)) return;
        if (target.tabIndex < 0 && !target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
        try { target.focus(); } catch { /* gone */ }
      }, 0);
    };
  }, []);
  const onKeyDown = (e: React.KeyboardEvent): void => {
    if (e.key === 'Escape' && onEscape) { e.stopPropagation(); onEscape(); return; }
    if (e.key !== 'Tab' || !ref.current) return;
    const items = [...ref.current.querySelectorAll<HTMLElement>('button:not([disabled]), [href], select, input, [tabindex]:not([tabindex="-1"])')];
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  return (
    <div className="nuria-scrim" data-nuria-dialog={testId}>
      <div ref={ref} className="nuria-dialog nuria-dark" role="dialog" aria-modal="true" aria-labelledby={labelId} onKeyDown={onKeyDown}>
        {children}
      </div>
    </div>
  );
}

export function NuriaReauthDialog({ state, onClose }: { state: NuriaPublicState; onClose: () => void }) {
  const { t } = useTranslation();
  const id = useId();
  // Signed in again: nothing left to do here.
  useEffect(() => { if (state.status === 'signedIn') onClose(); }, [state.status, onClose]);
  const waiting = state.phase === 'waiting';
  return (
    // Esc while waiting is the panel's Cancel; otherwise it closes the dialog.
    <DialogShell labelId={id} onEscape={waiting ? undefined : onClose} testId="reauth">
      <img className="nuria-mark" src={nuriaMark} alt="" />
      <h2 id={id}>{t('nuriaAuth.reauth.dialogTitle')}</h2>
      <p className="nuria-hint">{t('nuriaAuth.reauth.dialogBody')}</p>
      <NuriaSignInPanel state={state} buttonLabel={t('nuriaAuth.reauth.action')} />
      {!waiting && state.phase !== 'exchanging' && (
        <button type="button" className="nuria-link" style={{ color: 'var(--cth-ink-500)', marginTop: 4 }} onClick={onClose}>
          {t('nuriaAuth.reauth.close')}
        </button>
      )}
    </DialogShell>
  );
}

export function NuriaMismatchDialog({ state }: { state: NuriaPublicState }) {
  const { t } = useTranslation();
  const id = useId();
  const m = state.mismatch;
  if (!m) return null;
  const unknown = t('nuriaAuth.mismatch.unknown');
  const from = accountLabel(m.from) ?? unknown;
  const to = accountLabel(m.to) ?? unknown;
  const keepOld = (): void => { void window.cth.nuriaAuth.resolveMismatch('keepOld'); };
  return (
    <DialogShell labelId={id} onEscape={keepOld} testId="mismatch">
      <img className="nuria-mark" src={nuriaMark} alt="" />
      <h2 id={id}>{t('nuriaAuth.mismatch.title')}</h2>
      <p className="nuria-subtitle">{t('nuriaAuth.mismatch.body', { from, to })}</p>
      <p className="nuria-hint">{t('nuriaAuth.mismatch.note')}</p>
      <div className="nuria-actions">
        {/* Default focus on the choice that changes nothing. */}
        <button type="button" className="nuria-btn nuria-btn--secondary" onClick={keepOld} autoFocus>
          {t('nuriaAuth.mismatch.keepOld', { from })}
        </button>
        <button type="button" className="nuria-btn nuria-btn--primary" onClick={() => { void window.cth.nuriaAuth.resolveMismatch('useNew'); }}>
          {t('nuriaAuth.mismatch.useNew', { to })}
        </button>
      </div>
    </DialogShell>
  );
}
