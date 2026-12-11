/**
 * The vault's shapes, shared by main and the renderer.
 *
 * Four kinds of item:
 *   - login   a site, a username, a password, an optional two-step key, notes
 *   - card    a label, the name on it, number, expiry, security code, an
 *             optional billing contact
 *   - contact a label and the fields of an address, phone and email
 *   - apiKey  a variable name and its value (the custom secrets agents get
 *             as env vars, `env:<NAME>` in the store)
 *
 * Each item names the agents that may use it; no list means every agent.
 *
 * Secret fields (password, two-step key, card number, security code, an API
 * key's value) are write-only: main never sends them to the renderer. A form
 * that leaves one blank keeps the saved value.
 */

export type VaultKind = 'login' | 'card' | 'contact' | 'apiKey';
export const VAULT_KINDS: readonly VaultKind[] = ['login', 'card', 'contact', 'apiKey'];

export interface VaultLoginFields { site: string; username: string; password: string; totpKey: string; notes: string }
export interface VaultCardFields { label: string; holder: string; number: string; expMonth: string; expYear: string; cvc: string; billingContactId: string }
export interface VaultContactFields {
  label: string; fullName: string; address1: string; address2: string; city: string; region: string;
  postalCode: string; country: string; phone: string; email: string;
}
export interface VaultApiKeyFields { name: string; value: string; notes: string }

/** What a save sends. `id` absent creates; blank secret fields keep the saved value. */
export type VaultSaveInput =
  | ({ kind: 'login'; id?: string; agents?: string[] | null } & Partial<VaultLoginFields>)
  | ({ kind: 'card'; id?: string; agents?: string[] | null } & Partial<VaultCardFields>)
  | ({ kind: 'contact'; id?: string; agents?: string[] | null } & Partial<VaultContactFields>)
  | ({ kind: 'apiKey'; id?: string; agents?: string[] | null } & Partial<VaultApiKeyFields>);

/** A row of the list. Never a secret value. */
export interface VaultSummary {
  id: string;
  kind: VaultKind;
  title: string;
  subtitle: string;
  /** null: every agent. */
  agents: string[] | null;
  addedAt: number;
}

/** What the edit form opens with: every field but the secret ones, which
 *  only say whether something is saved. */
export type VaultItemView =
  | ({ kind: 'login'; id: string; agents: string[] | null; hasPassword: boolean; hasTotp: boolean } & Omit<VaultLoginFields, 'password' | 'totpKey'>)
  | ({ kind: 'card'; id: string; agents: string[] | null; hasNumber: boolean; hasCvc: boolean; last4: string } & Omit<VaultCardFields, 'number' | 'cvc'>)
  | ({ kind: 'contact'; id: string; agents: string[] | null } & VaultContactFields)
  | ({ kind: 'apiKey'; id: string; agents: string[] | null; hasValue: boolean } & Omit<VaultApiKeyFields, 'value'>);

export type VaultResult<T = undefined> = { ok: true; value: T } | { ok: false; error: string };

export interface VaultImportResult { added: number; skipped: number; total: number }

/** May `agentId` use an item scoped to `agents`? */
export const vaultAgentAllowed = (agents: readonly string[] | null | undefined, agentId: string): boolean =>
  !agents || agents.includes(agentId);

/** "example.com" from a site field, for titles and duplicate checks. */
export function siteHost(site: string): string {
  const raw = site.trim();
  if (!raw) return '';
  try { return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`).hostname.toLowerCase(); }
  catch { return raw.toLowerCase(); }
}

/** Base32 alphabet of two-step setup keys (RFC 4648), spaces allowed. */
const BASE32_RE = /^[A-Z2-7]+=*$/;

/** A two-step key as saved: the bare base32 secret, or an otpauth:// URI. */
export function totpKeyProblem(raw: string): string | null {
  const v = raw.trim();
  if (!v) return null;
  if (/^otpauth:\/\//i.test(v)) {
    try {
      const secret = new URL(v).searchParams.get('secret') ?? '';
      return BASE32_RE.test(secret.replace(/\s+/g, '').toUpperCase()) ? null : 'o link otpauth não tem uma chave válida';
    } catch { return 'link otpauth inválido'; }
  }
  return BASE32_RE.test(v.replace(/\s+/g, '').toUpperCase()) ? null : 'use a chave de configuração (letras A–Z e números 2–7) ou um link otpauth://';
}

/** Digits only, 12–19 long, passing the Luhn check. */
export function cardNumberProblem(raw: string): string | null {
  const d = raw.replace(/[\s-]/g, '');
  if (!/^\d{12,19}$/.test(d)) return 'o número deve ter de 12 a 19 dígitos';
  let sum = 0;
  for (let i = 0; i < d.length; i++) {
    let n = Number(d[d.length - 1 - i]);
    if (i % 2 === 1) { n *= 2; if (n > 9) n -= 9; }
    sum += n;
  }
  return sum % 10 === 0 ? null : 'o número do cartão não é válido';
}
