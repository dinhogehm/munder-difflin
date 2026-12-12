/**
 * Settings → Conta Nuria (design §2.5). Who is signed in, as far as the
 * session's display claims tell (shown, never trusted): name or email, else
 * "Conta Nuria"; the workspace or "—"; the granted permissions as chips (or
 * "Permissões não informadas pela Nuria"); since when. The Nuria MCP opt-in
 * (D4), with the explicit confirmation an unknown or broader grant needs
 * (§1.5). "Sair": the section says what will stop; main then asks about
 * unsaved IDE edits and confirms before it tears down and relaunches.
 *
 * Expired: an app-themed row (what happened, what still works, "Entrar de
 * novo"), which opens the same small re-sign-in dialog the banner opens.
 *
 * "Trocar de workspace" is not offered in stage 1 (§2.5); a note says how.
 * Every value here comes from NuriaPublicState: no token ever reaches it.
 */
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { NURIA_SCOPES_READ, accountLabel, nuriaMcpGrant, scopeNeedsConfirm, sessionAllowsMcp } from '@shared/nuriaAuth';
import type { HarnessConfig } from '@/store/config';
import { useStore } from '@/store/store';
import { useResolvedGodName } from '@/hooks/useResolvedGodName';
import { useNuriaAuth, nuriaLangNow } from '@/components/nuria/useNuriaAuth';
import { requestNuriaReauth } from '@/components/nuria/NuriaShellBits';
import { settingsKit } from './classicChrome';
import '@/components/nuria/nuria.css';

const ASKED = new Set<string>(NURIA_SCOPES_READ);

/** The harness config, kept current (main sends `config:changed` on every write). */
function useLiveConfig(): HarnessConfig | null {
  const [cfg, setCfg] = useState<HarnessConfig | null>(null);
  useEffect(() => {
    let alive = true;
    void window.cth.getConfig().then((c) => { if (alive) setCfg(c); }, () => undefined);
    const off = window.cth.onConfigChanged?.((c) => setCfg(c));
    return () => { alive = false; off?.(); };
  }, []);
  return cfg;
}

export function AccountSection() {
  const { t, i18n } = useTranslation();
  const state = useNuriaAuth();
  const { sectionHead, sectionHeadTight, panel, rule, errorText } = settingsKit;
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const liveConfig = useLiveConfig();
  const godId = useStore((s) => s.agents.find((a) => a.isGod)?.id);
  const godName = useResolvedGodName();

  if (!state) return null;
  const api = window.cth.nuriaAuth;
  const signedIn = state.status === 'signedIn';
  const expired = state.status === 'signedOut' && state.reason === 'expired';

  // Expired: the account whose session ended (display claims only), so the
  // person sees whose session this was before signing in again or out.
  const shown = signedIn ? state.account : expired ? state.previousAccount : undefined;
  const name = accountLabel(shown) ?? t('nuriaAuth.account.unnamed');
  const email = shown?.name && shown?.email ? shown.email : null;
  // A workspace name when the session carries one; a bare id is not a name.
  const workspaceName = shown?.workspaceName ?? null;
  const workspaceId = shown?.workspaceId ?? null;
  const scopes = state.scope ? state.scope.split(/\s+/).filter(Boolean) : null;
  const needsConfirm = signedIn && scopeNeedsConfirm(state.scope ?? null, NURIA_SCOPES_READ);
  const mcpOn = sessionAllowsMcp(state);
  const since = state.since ? new Intl.DateTimeFormat(i18n.language, { dateStyle: 'long', timeStyle: 'short' }).format(new Date(state.since)) : null;

  const setMcp = async (choice: 'none' | 'god' | 'all', acceptScope = false): Promise<void> => {
    setBusy(true);
    setNote(null);
    const r = await api.setMcpConsent(choice, acceptScope).catch(() => ({ ok: false }));
    setBusy(false);
    if (!r.ok) setNote(t('nuriaAuth.consent.failed'));
  };

  /** What is granted now, in words: everyone, the orchestrator, N agents, nobody yet. */
  const mcpOnText = (): string => {
    const g = nuriaMcpGrant(liveConfig, godId);
    if (g.grant === 'all') return t('nuriaAuth.account.mcpOnAll');
    if (g.grant === 'god') return t('nuriaAuth.account.mcpOnGod', { godName });
    if (g.grant === 'some') return t('nuriaAuth.account.mcpOnSome', { count: g.count });
    return t('nuriaAuth.account.mcpOnNone');
  };

  const signOut = async (): Promise<void> => {
    setBusy(true);
    setNote(null);
    // Main asks about unsaved IDE edits, then confirms; on yes the app relaunches.
    const r = await api.signOut(nuriaLangNow()).catch(() => ({ ok: false, error: 'failed' }));
    setBusy(false);
    if (!r.ok && r.error !== 'cancelled') setNote(t('nuriaAuth.account.signOutFailed'));
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }} data-nuria-account>
      <div>
        <div style={sectionHead}>{t('nuriaAuth.account.title')}</div>
        {expired && (
          <div style={{ ...panel, flexDirection: 'row', alignItems: 'center', gap: 16 }} data-nuria-account-expired>
            <span aria-hidden="true" style={{ width: 8, height: 8, borderRadius: '50%', flex: 'none', background: 'var(--cth-status-blocked)' }} />
            <div style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', gap: 2 }}>
              <p style={{ margin: 0, fontSize: 13, fontWeight: 600, color: 'var(--cth-ink-900)' }} role="alert">{t('nuriaAuth.account.expired')}</p>
              <p style={{ margin: 0, fontSize: 12, lineHeight: '18px', color: 'var(--cth-ink-700)' }}>{t('nuriaAuth.account.expiredWhat')}</p>
            </div>
            {/* The banner's and the re-sign-in dialog's button style. */}
            <button type="button" className="nuria-btn nuria-btn--secondary nuria-btn--sm" style={{ flex: 'none' }} onClick={requestNuriaReauth} data-nuria-reauth>
              {t('nuriaAuth.reauth.action')}
            </button>
          </div>
        )}
        {(signedIn || (expired && state.previousAccount)) && (
          <div style={{ display: 'grid', gridTemplateColumns: 'max-content 1fr', columnGap: 16, rowGap: 8, fontSize: 13, color: 'var(--cth-ink-900)', alignItems: 'baseline', ...(expired ? { marginTop: 12 } : {}) }}>
            <span style={{ color: 'var(--cth-ink-500)' }}>{signedIn ? t('nuriaAuth.account.signedInAs') : t('nuriaAuth.account.lastAccount')}</span>
            <span data-nuria-account-name>
              <strong>{name}</strong>
              {email && <span style={{ color: 'var(--cth-ink-500)' }}> · {email}</span>}
            </span>
            <span style={{ color: 'var(--cth-ink-500)' }}>{t('nuriaAuth.account.workspace')}</span>
            {/* One value: the name, "Sem nome (ws-1)" when only an id is
                known, "—" when neither. */}
            <span data-nuria-workspace>
              {workspaceName ?? (workspaceId ? t('nuriaAuth.account.workspaceUnnamed', { id: workspaceId }) : t('nuriaAuth.account.noWorkspace'))}
            </span>
            {signedIn && since && (
              <>
                <span style={{ color: 'var(--cth-ink-500)' }}>{t('nuriaAuth.account.sinceLabel')}</span>
                <span>{since}</span>
              </>
            )}
          </div>
        )}
        {signedIn && state.offline && <p style={{ margin: '10px 0 0', fontSize: 13, color: 'var(--cth-ink-700)' }} role="status">{t('nuriaAuth.account.offline')}</p>}
        {state.storeWarning && (
          <p style={{ margin: '10px 0 0', fontSize: 13, color: 'var(--cth-ink-900)' }}>
            {t(`nuriaAuth.error.${state.storeWarning}`)}{' '}
            <button type="button" className="nuria-link nuria-link--app" onClick={() => window.dispatchEvent(new CustomEvent('cth:open-settings', { detail: { section: 'Integrations' } }))}>
              {t('nuriaAuth.door.storeRepair')}
            </button>
          </p>
        )}
      </div>

      {signedIn && (
        <>
          <div>
            <div style={sectionHeadTight}>{t('nuriaAuth.account.permissions')}</div>
            {scopes ? (
              <div className="nuria-chips" style={{ marginTop: 8 }} data-nuria-scopes>
                {scopes.map((s) => (
                  <span key={s} className={`nuria-chip${ASKED.has(s) ? '' : ' nuria-chip--write'}`}>
                    {t(`nuriaAuth.scope.${s.replace(/[^a-z0-9]/gi, '_')}`, { defaultValue: s })}
                  </span>
                ))}
              </div>
            ) : (
              <p style={{ margin: '8px 0 0', fontSize: 13, color: 'var(--cth-ink-700)' }}>{t('nuriaAuth.account.permissionsUnknown')}</p>
            )}
          </div>

          <div style={rule} />

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }} data-nuria-mcp>
            <div style={sectionHeadTight}>{t('nuriaAuth.account.mcpTitle')}</div>
            <p style={{ margin: 0, fontSize: 13, color: 'var(--cth-ink-900)' }} role="status" aria-live="polite">
              {mcpOn ? mcpOnText() : t('nuriaAuth.account.mcpOff')}
            </p>
            {mcpOn && (
              <p style={{ margin: 0, fontSize: 12, color: 'var(--cth-ink-500)' }} data-nuria-mcp-where>
                {t('nuriaAuth.account.mcpWhere', { section: t('settings.nav.mcpServers') })}
              </p>
            )}
            {needsConfirm && (
              <p style={{ margin: 0, padding: '8px 10px', fontSize: 13, background: 'var(--cth-lemon-light)', color: 'var(--cth-ink-900)' }} data-nuria-grant-warning>
                {scopes ? t('nuriaAuth.account.broaderGrant') : t('nuriaAuth.account.unknownGrant')} {t('nuriaAuth.account.grantConfirm')}
              </p>
            )}
            <p style={{ margin: 0, fontSize: 12, color: 'var(--cth-ink-500)' }}>{t('nuriaAuth.account.mcpNote')}</p>
            <div className="nuria-row" style={{ justifyContent: 'flex-start' }}>
              {mcpOn ? (
                <button type="button" className="nuria-btn nuria-btn--secondary nuria-btn--sm" disabled={busy} onClick={() => { void setMcp('none'); }}>
                  {t('nuriaAuth.account.mcpDisable')}
                </button>
              ) : (
                <>
                  <button type="button" className="nuria-btn nuria-btn--secondary nuria-btn--sm" disabled={busy} onClick={() => { void setMcp('god', needsConfirm); }}>
                    {t('nuriaAuth.account.mcpEnableGod')}
                  </button>
                  <button type="button" className="nuria-btn nuria-btn--secondary nuria-btn--sm" disabled={busy} onClick={() => { void setMcp('all', needsConfirm); }}>
                    {t('nuriaAuth.account.mcpEnableAll')}
                  </button>
                </>
              )}
            </div>
          </div>

        </>
      )}

      {/* "Sair" stays while expired too: dropping the dead session (and the
          remembered account) is how to switch to another account from here. */}
      {(signedIn || expired) && (
        <>
          <div style={rule} />

          <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }} data-nuria-signout-block>
            <div style={sectionHeadTight}>{t('nuriaAuth.account.signOutTitle')}</div>
            <p style={{ margin: 0, fontSize: 13, lineHeight: '19px', color: 'var(--cth-ink-700)' }}>{t('nuriaAuth.account.signOutWhat')}</p>
            <p style={{ margin: 0, fontSize: 12, color: 'var(--cth-ink-500)' }}>{t('nuriaAuth.account.switchNote')}</p>
            <div>
              <button type="button" className="nuria-btn nuria-btn--secondary nuria-btn--sm" disabled={busy} onClick={() => { void signOut(); }} data-nuria-signout
                style={{ color: 'var(--cth-status-blocked)', borderColor: 'var(--cth-status-blocked)' }}>
                {t('nuriaAuth.account.signOut')}
              </button>
            </div>
          </div>
        </>
      )}

      {note && <p style={{ ...errorText, margin: 0 }} role="alert">{note}</p>}
    </div>
  );
}
