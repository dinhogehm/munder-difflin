/**
 * The "Entrar com a Nuria" funnel events (design §6.5, TELEMETRY.md), mapped
 * from the auth core's log codes. Fixed event names and fixed enums only:
 * never an email, a name, a workspace, an account id, a token or an address.
 * Electron free.
 */
export type NuriaTelemetryEvent =
  | 'nuria_login_shown'
  | 'nuria_login_started'
  | 'nuria_login_succeeded'
  | 'nuria_login_failed'
  | 'nuria_login_cancelled'
  | 'nuria_session_expired'
  | 'nuria_mcp_consent';

/** The fixed `code` values nuria_login_failed may carry (shared NuriaErrorCode). */
const FAIL_CODES = new Set(['timeout', 'network', 'server', 'denied', 'expiredCode', 'clientRejected', 'issMismatch', 'badResponse', 'unknown']);

/** Funnel events from the core's log codes. Never a value, only the code. */
export function telemetryFor(code: string): { event: NuriaTelemetryEvent; props?: Record<string, string> } | null {
  if (code === 'login_started') return { event: 'nuria_login_started' };
  if (code === 'login_succeeded') return { event: 'nuria_login_succeeded' };
  if (code === 'session_expired' || code === 'client_rotated') return { event: 'nuria_session_expired' };
  if (code.startsWith('login_failed:')) {
    const c = code.slice('login_failed:'.length);
    if (c === 'cancelled') return { event: 'nuria_login_cancelled' };
    return { event: 'nuria_login_failed', props: { code: FAIL_CODES.has(c) ? c : 'unknown' } };
  }
  return null;
}
