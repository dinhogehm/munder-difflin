/**
 * The door (design §1.1): drawn before onboarding, the hive picker and the
 * shell while nobody is signed in to Nuria. One action, "Entrar com a Nuria",
 * which main turns into the system browser on Nuria's own sign-in page; this
 * app never shows a password field.
 *
 * Always the dark Nuria screen (nuria.css `.nuria-dark`), whatever the app
 * theme. Holds the language picker (the same `cth.language` key onboarding
 * reads), the "Criar conta" link (a fixed address, opened by main), the help
 * text, and the sign-in states (NuriaSignInPanel).
 *
 * A floor window never signs in: it waits here for the main window (§3.5).
 */
import { useEffect, useId, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { NURIA_LOGIN_REQUIRED, type NuriaPublicState } from '@shared/nuriaAuth';
import { OFFERED_LANGUAGES, setLanguage } from '@/i18n';
import { bootSplashHeld } from '@/components/bootSplash';
import nuriaMark from '@/assets/nuria-mark.png?url';
import { NuriaSignInPanel } from './NuriaSignInPanel';
import './nuria.css';

export interface NuriaLoginDoorProps {
  state: NuriaPublicState;
  /** Only when the gate is not mandatory (NURIA_LOGIN_REQUIRED false, §3.6). */
  onSkip?: () => void;
}

export function NuriaLoginDoor({ state, onSkip }: NuriaLoginDoorProps) {
  const { t, i18n } = useTranslation();
  const [helpOpen, setHelpOpen] = useState(false);
  const langId = useId();
  const helpId = useId();
  // Drawn while the start loader is still up: wait for its fade before this
  // card fades in, so the two marks never ghost over each other.
  const [afterSplash] = useState(bootSplashHeld);
  const cardClass = afterSplash ? 'nuria-card nuria-card--after-splash' : 'nuria-card';

  // Funnel telemetry: the door was drawn (main counts it once per run, no payload).
  useEffect(() => { void window.cth.nuriaAuth.doorShown?.(); }, []);

  if (state.floorWaitMain) {
    return (
      <main className="nuria-door nuria-dark" data-nuria-door="floor" aria-labelledby={`${langId}-t`}>
        <div className="nuria-door__drag cth-titlebar-drag" aria-hidden="true" />
        <div className={cardClass}>
          <img className="nuria-mark" src={nuriaMark} alt={t('nuriaAuth.door.markAlt')} />
          <h1 id={`${langId}-t`} className="nuria-title">{t('nuriaAuth.floorDoor.title')}</h1>
          <p className="nuria-subtitle" role="status" aria-live="polite">{t('nuriaAuth.floorDoor.body')}</p>
        </div>
      </main>
    );
  }

  return (
    <main className="nuria-door nuria-dark" data-nuria-door="start" aria-labelledby={`${langId}-t`}>
      <div className="nuria-door__drag cth-titlebar-drag" aria-hidden="true" />
      <div className="nuria-door__lang cth-titlebar-nodrag">
        <label htmlFor={langId}>{t('nuriaAuth.door.language')}</label>
        <select
          id={langId}
          className="nuria-select"
          value={i18n.language}
          onChange={(e) => setLanguage(e.target.value)}
          data-nuria-language
        >
          {OFFERED_LANGUAGES.map((l) => <option key={l.code} value={l.code}>{l.label}</option>)}
        </select>
      </div>

      <div className={cardClass}>
        <img className="nuria-mark" src={nuriaMark} alt={t('nuriaAuth.door.markAlt')} />
        <h1 id={`${langId}-t`} className="nuria-title">{t('nuriaAuth.door.title')}</h1>
        <p className="nuria-subtitle">{t('nuriaAuth.door.subtitle')}</p>

        <NuriaSignInPanel state={state} />

        {state.phase !== 'waiting' && state.phase !== 'exchanging' && <p className="nuria-hint">{t('nuriaAuth.door.hint')}</p>}

        <div className="nuria-foot">
          <span>
            {t('nuriaAuth.door.noAccount')}{' '}
            <button type="button" className="nuria-link" onClick={() => { void window.cth.nuriaAuth.openSignup(); }}>
              {t('nuriaAuth.door.signup')}
            </button>
          </span>
          <button
            type="button"
            className="nuria-link"
            aria-expanded={helpOpen}
            aria-controls={helpId}
            onClick={() => setHelpOpen((v) => !v)}
          >
            {t('nuriaAuth.door.helpToggle')}
          </button>
          {helpOpen && <p id={helpId} className="nuria-help">{t('nuriaAuth.door.help')}</p>}
          {!NURIA_LOGIN_REQUIRED && onSkip && (
            <button type="button" className="nuria-link" style={{ color: 'var(--cth-ink-500)' }} onClick={onSkip}>
              {t('nuriaAuth.door.skip')}
            </button>
          )}
        </div>
      </div>
    </main>
  );
}
