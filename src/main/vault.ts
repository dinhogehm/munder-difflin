/**
 * The vault: logins, cards, contacts and API keys, kept in the app's sealed
 * secret store (main/integrations.ts → sealedStore.ts), encrypted with the
 * OS keychain like every other secret here.
 *
 * Layout in the store:
 *   vault:<id>          one login, card or contact, as JSON, sealed for the
 *                       app's own use ({kind:'app'}): never put in an agent's
 *                       environment, never sent anywhere.
 *   env:<NAME>          an API key's value, sealed for an agent's environment.
 *                       The same ref the custom secrets always used, so keys
 *                       saved before the vault are API keys of every agent.
 *   vaultmeta:<NAME>    that key's agents and notes ({kind:'app'}).
 *
 * Secret fields never leave main through this module's answers: a summary or
 * an edit view says only whether one is saved.
 *
 * Electron free: main injects the store.
 */
import { CUSTOM_SECRET_PREFIX, customSecretRef, secretNameProblem } from '../shared/customSecrets';
import type { SecretUse } from '../core/sealedSecrets';
import {
  cardNumberProblem, siteHost, totpKeyProblem, vaultAgentAllowed,
  type VaultImportResult, type VaultItemView, type VaultKind, type VaultResult, type VaultSaveInput, type VaultSummary
} from '../shared/vault';
import { parseLoginCsv } from '../shared/vaultCsv';

export interface VaultStore {
  listRefs: () => string[];
  get: (ref: string, use: SecretUse) => string | undefined;
  set: (ref: string, use: SecretUse, value: string) => { ok: boolean; error?: string };
  setMany?: (sets: ReadonlyArray<{ ref: string; use: SecretUse; plaintext: string }>, removes: readonly string[]) => { ok: boolean; error?: string };
  remove: (ref: string) => void;
  now?: () => number;
  newId: () => string;
}

const ITEM_PREFIX = 'vault:';
const META_PREFIX = 'vaultmeta:';
const APP: SecretUse = { kind: 'app' };
const ENV: SecretUse = { kind: 'env' };
const ID_RE = /^[a-z0-9-]{8,64}$/;
const FIELD_MAX = 2000;
const NOTES_MAX = 8000;

type Stored =
  | { kind: 'login'; site: string; username: string; password: string; totpKey: string; notes: string; agents: string[] | null; addedAt: number }
  | { kind: 'card'; label: string; holder: string; number: string; expMonth: string; expYear: string; cvc: string; billingContactId: string; agents: string[] | null; addedAt: number; fillSites?: string[] }
  | { kind: 'contact'; label: string; fullName: string; address1: string; address2: string; city: string; region: string; postalCode: string; country: string; phone: string; email: string; agents: string[] | null; addedAt: number };

interface KeyMeta { agents: string[] | null; notes: string; addedAt: number }

const str = (v: unknown, max = FIELD_MAX): string => (typeof v === 'string' ? v.slice(0, max) : '');
const cleanAgents = (v: unknown): string[] | null => {
  if (!Array.isArray(v)) return null;
  const ids = [...new Set(v.filter((x): x is string => typeof x === 'string' && x.length > 0 && x.length <= 128))];
  return ids.length ? ids : null;
};

/** May `agentId` get the API key `name`? Read from its meta without a vault
 *  instance, for spawn and the agent's secret route. A key with no meta (saved
 *  before the vault) is every agent's; meta that cannot be read lets no one. */
export function apiKeyAllowed(name: string, agentId: string, getApp: (ref: string) => string | undefined, hasRef: (ref: string) => boolean = () => true): boolean {
  let raw: string | undefined;
  try { raw = getApp(META_PREFIX + name); } catch { return false; }
  if (raw === undefined) return !hasRef(META_PREFIX + name);
  try { return vaultAgentAllowed(cleanAgents((JSON.parse(raw) as Partial<KeyMeta>).agents), agentId); } catch { return false; }
}

export function createVault(store: VaultStore) {
  const now = store.now ?? Date.now;

  function readItem(id: string): Stored | undefined {
    if (!ID_RE.test(id)) return undefined;
    const raw = store.get(ITEM_PREFIX + id, APP);
    if (!raw) return undefined;
    try {
      const v = JSON.parse(raw) as Stored;
      return v && (v.kind === 'login' || v.kind === 'card' || v.kind === 'contact') ? v : undefined;
    } catch { return undefined; }
  }

  function readMeta(name: string): KeyMeta {
    const raw = store.get(META_PREFIX + name, APP);
    if (raw) {
      try {
        const m = JSON.parse(raw) as Partial<KeyMeta>;
        return { agents: cleanAgents(m.agents), notes: str(m.notes, NOTES_MAX), addedAt: typeof m.addedAt === 'number' ? m.addedAt : 0 };
      } catch { /* fall through */ }
    }
    return { agents: null, notes: '', addedAt: 0 };
  }

  const keyNames = (): string[] => store.listRefs()
    .filter((r) => r.startsWith(CUSTOM_SECRET_PREFIX))
    .map((r) => r.slice(CUSTOM_SECRET_PREFIX.length))
    .filter((n) => secretNameProblem(n) === null)
    .sort();

  function summaryOf(id: string, v: Stored): VaultSummary {
    if (v.kind === 'login') {
      return { id, kind: 'login', title: v.site.trim() || siteHost(v.site) || 'Login', subtitle: v.username, agents: v.agents, addedAt: v.addedAt };
    }
    if (v.kind === 'card') {
      const last4 = v.number.replace(/\D/g, '').slice(-4);
      return { id, kind: 'card', title: v.label || v.holder || 'Cartão', subtitle: last4 ? `•••• ${last4}${v.expMonth ? ` · ${v.expMonth}/${v.expYear.slice(-2)}` : ''}` : '', agents: v.agents, addedAt: v.addedAt };
    }
    const place = [v.city, v.country].filter(Boolean).join(', ');
    return { id, kind: 'contact', title: v.label || v.fullName || 'Contato', subtitle: [v.fullName, place].filter(Boolean).join(' · '), agents: v.agents, addedAt: v.addedAt };
  }

  /** Every item, newest first; API keys by name after. No secret values. */
  function list(): VaultSummary[] {
    const items: VaultSummary[] = [];
    for (const ref of store.listRefs()) {
      if (!ref.startsWith(ITEM_PREFIX)) continue;
      const id = ref.slice(ITEM_PREFIX.length);
      const v = readItem(id);
      if (v) items.push(summaryOf(id, v));
    }
    items.sort((a, b) => b.addedAt - a.addedAt);
    for (const name of keyNames()) {
      const m = readMeta(name);
      items.push({ id: customSecretRef(name), kind: 'apiKey', title: name, subtitle: 'Chave de API', agents: m.agents, addedAt: m.addedAt });
    }
    return items;
  }

  /** The edit form's view: every field but the secret ones. */
  function view(id: string): VaultItemView | undefined {
    if (id.startsWith(CUSTOM_SECRET_PREFIX)) {
      const name = id.slice(CUSTOM_SECRET_PREFIX.length);
      if (secretNameProblem(name) !== null || !store.listRefs().includes(id)) return undefined;
      const m = readMeta(name);
      return { kind: 'apiKey', id, name, notes: m.notes, agents: m.agents, hasValue: true };
    }
    const v = readItem(id);
    if (!v) return undefined;
    if (v.kind === 'login') {
      return { kind: 'login', id, site: v.site, username: v.username, notes: v.notes, agents: v.agents, hasPassword: !!v.password, hasTotp: !!v.totpKey };
    }
    if (v.kind === 'card') {
      return {
        kind: 'card', id, label: v.label, holder: v.holder, expMonth: v.expMonth, expYear: v.expYear, billingContactId: v.billingContactId,
        agents: v.agents, hasNumber: !!v.number, hasCvc: !!v.cvc, last4: v.number.replace(/\D/g, '').slice(-4)
      };
    }
    const { addedAt: _a, ...rest } = v;
    return { ...rest, id };
  }

  function writeItem(id: string, v: Stored): VaultResult<string> {
    const r = store.set(ITEM_PREFIX + id, APP, JSON.stringify(v));
    return r.ok ? { ok: true, value: id } : { ok: false, error: r.error ?? 'não foi possível salvar' };
  }

  function save(input: VaultSaveInput): VaultResult<string> {
    if (!input || typeof input !== 'object') return { ok: false, error: 'pedido inválido' };
    const agents = cleanAgents(input.agents);

    if (input.kind === 'apiKey') {
      const name = str(input.name).trim();
      const problem = secretNameProblem(name);
      if (problem) return { ok: false, error: problem === 'reserved' ? `${name}: o app já define essa variável` : 'use só letras maiúsculas, números e _' };
      const ref = customSecretRef(name);
      const prevId = typeof input.id === 'string' && input.id.startsWith(CUSTOM_SECRET_PREFIX) ? input.id : undefined;
      if (prevId && !store.listRefs().includes(prevId)) return { ok: false, error: 'essa chave não existe mais' };
      if (ref !== prevId && store.listRefs().includes(ref)) return { ok: false, error: `já existe uma chave chamada ${name}` };
      const value = str(input.value, 64 * 1024);
      const prevName = prevId?.slice(CUSTOM_SECRET_PREFIX.length);
      const carried = value || (prevId ? store.get(prevId, ENV) : undefined);
      if (!carried) return { ok: false, error: 'informe a chave' };
      const prev = prevName ? readMeta(prevName) : undefined;
      const meta: KeyMeta = { agents, notes: str(input.notes, NOTES_MAX), addedAt: prev?.addedAt || now() };
      const sets = [{ ref, use: ENV, plaintext: carried }, { ref: META_PREFIX + name, use: APP, plaintext: JSON.stringify(meta) }];
      const removes = prevId && prevId !== ref ? [prevId, META_PREFIX + prevName] : [];
      const r = store.setMany ? store.setMany(sets, removes) : (() => {
        for (const s of sets) { const x = store.set(s.ref, s.use, s.plaintext); if (!x.ok) return x; }
        for (const rm of removes) store.remove(rm);
        return { ok: true };
      })();
      return r.ok ? { ok: true, value: ref } : { ok: false, error: r.error ?? 'não foi possível salvar' };
    }

    const id = typeof input.id === 'string' && input.id ? input.id : store.newId();
    if (!ID_RE.test(id)) return { ok: false, error: 'item inválido' };
    const prev = input.id ? readItem(id) : undefined;
    if (input.id && (!prev || prev.kind !== input.kind)) return { ok: false, error: 'esse item não existe mais' };
    const addedAt = prev?.addedAt || now();

    if (input.kind === 'login') {
      const p = prev?.kind === 'login' ? prev : undefined;
      const site = str(input.site).trim();
      if (!site) return { ok: false, error: 'informe o site' };
      const totpKey = str(input.totpKey).trim();
      const tp = totpKeyProblem(totpKey);
      if (tp) return { ok: false, error: tp };
      const password = str(input.password) || p?.password || '';
      if (!password) return { ok: false, error: 'informe a senha' };
      return writeItem(id, {
        kind: 'login', site, username: str(input.username).trim(), password,
        totpKey: totpKey || p?.totpKey || '', notes: str(input.notes, NOTES_MAX), agents, addedAt
      });
    }

    if (input.kind === 'card') {
      const p = prev?.kind === 'card' ? prev : undefined;
      const number = str(input.number).replace(/[\s-]/g, '') || p?.number || '';
      const np = cardNumberProblem(number);
      if (np) return { ok: false, error: np };
      const expMonth = str(input.expMonth).trim();
      const expYear = str(input.expYear).trim();
      if (!/^(0[1-9]|1[0-2])$/.test(expMonth) || !/^(\d{2}|\d{4})$/.test(expYear)) return { ok: false, error: 'validade no formato MM/AA' };
      const cvc = str(input.cvc).trim() || p?.cvc || '';
      if (cvc && !/^\d{3,4}$/.test(cvc)) return { ok: false, error: 'o código de segurança tem 3 ou 4 dígitos' };
      const billingContactId = str(input.billingContactId);
      if (billingContactId && readItem(billingContactId)?.kind !== 'contact') return { ok: false, error: 'o endereço de cobrança não existe mais' };
      return writeItem(id, {
        kind: 'card', label: str(input.label).trim(), holder: str(input.holder).trim(), number,
        expMonth, expYear: expYear.length === 2 ? `20${expYear}` : expYear, cvc, billingContactId, agents, addedAt,
        // The sites the owner already let an agent fill this card on (main/vaultFill.ts).
        fillSites: p?.fillSites ?? []
      });
    }

    if (input.kind === 'contact') {
      const c = {
        label: str(input.label).trim(), fullName: str(input.fullName).trim(), address1: str(input.address1).trim(),
        address2: str(input.address2).trim(), city: str(input.city).trim(), region: str(input.region).trim(),
        postalCode: str(input.postalCode).trim(), country: str(input.country).trim(), phone: str(input.phone).trim(), email: str(input.email).trim()
      };
      if (!Object.values(c).some(Boolean)) return { ok: false, error: 'preencha ao menos um campo' };
      if (c.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(c.email)) return { ok: false, error: 'e-mail inválido' };
      return writeItem(id, { kind: 'contact', ...c, agents, addedAt });
    }

    return { ok: false, error: 'tipo de item desconhecido' };
  }

  function remove(id: string): VaultResult {
    if (typeof id !== 'string') return { ok: false, error: 'item inválido' };
    if (id.startsWith(CUSTOM_SECRET_PREFIX)) {
      const name = id.slice(CUSTOM_SECRET_PREFIX.length);
      if (secretNameProblem(name) !== null) return { ok: false, error: 'item inválido' };
      store.remove(id);
      store.remove(META_PREFIX + name);
      return { ok: true, value: undefined };
    }
    if (!ID_RE.test(id)) return { ok: false, error: 'item inválido' };
    store.remove(ITEM_PREFIX + id);
    return { ok: true, value: undefined };
  }

  /** Logins from a password manager's or browser's CSV export. A row whose
   *  site, username and password match a saved login is skipped. */
  function importCsv(text: string, agents: string[] | null = null): VaultResult<VaultImportResult> {
    const parsed = parseLoginCsv(text);
    if (!parsed.ok) return parsed;
    const seen = new Set<string>();
    for (const ref of store.listRefs()) {
      if (!ref.startsWith(ITEM_PREFIX)) continue;
      const v = readItem(ref.slice(ITEM_PREFIX.length));
      if (v?.kind === 'login') seen.add(`${siteHost(v.site)}\n${v.username}\n${v.password}`);
    }
    let added = 0;
    let skipped = parsed.value.skipped;
    const base = now();
    for (const [i, row] of parsed.value.rows.entries()) {
      const key = `${siteHost(row.site)}\n${row.username}\n${row.password}`;
      if (seen.has(key) || totpKeyProblem(row.totpKey)) { skipped++; continue; }
      seen.add(key);
      const r = writeItem(store.newId(), {
        kind: 'login', site: row.site, username: row.username, password: row.password, totpKey: row.totpKey.trim(),
        notes: row.notes, agents: cleanAgents(agents), addedAt: base + i
      });
      if (!r.ok) return { ok: false, error: `parou depois de ${added} logins: ${r.error}` };
      added++;
    }
    return { ok: true, value: { added, skipped, total: parsed.value.rows.length + parsed.value.skipped } };
  }

  /** May this agent read the API key `name`? Keys with no list: every agent. */
  function keyAllowed(name: string, agentId: string): boolean {
    return vaultAgentAllowed(readMeta(name).agents, agentId);
  }

  const counts = (): Record<VaultKind, number> => {
    const c: Record<VaultKind, number> = { login: 0, card: 0, contact: 0, apiKey: 0 };
    for (const s of list()) c[s.kind]++;
    return c;
  };

  // ─── Main only: what the fill code may read. Never over IPC. ────────────
  /** What an agent may see of the items it may use: no password, two-step
   *  key, card number or security code. Contacts are whole: an agent types them. */
  function forAgent(agentId: string, kind?: VaultKind): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const ref of store.listRefs()) {
      if (!ref.startsWith(ITEM_PREFIX)) continue;
      const id = ref.slice(ITEM_PREFIX.length);
      const v = readItem(id);
      if (!v || (kind && v.kind !== kind) || !vaultAgentAllowed(v.agents, agentId)) continue;
      if (v.kind === 'login') out.push({ kind: 'login', id, site: v.site, username: v.username, hasTwoStep: !!v.totpKey });
      else if (v.kind === 'card') out.push({ kind: 'card', id, label: v.label, holder: v.holder, last4: v.number.slice(-4), expires: `${v.expMonth}/${v.expYear.slice(-2)}` });
      else {
        const { agents: _a, addedAt: _t, kind: _k, ...fields } = v;
        out.push({ kind: 'contact', id, ...fields });
      }
    }
    return out;
  }

  /** A login with its secrets, only for an agent it is given to. */
  function loginFor(id: string, agentId: string): { site: string; username: string; password: string; totpKey: string } | undefined {
    const v = readItem(id);
    if (!v || v.kind !== 'login' || !vaultAgentAllowed(v.agents, agentId)) return undefined;
    return { site: v.site, username: v.username, password: v.password, totpKey: v.totpKey };
  }

  /** A card with its secrets and billing contact, only for an agent it is given to. */
  function cardFor(id: string, agentId: string) {
    const v = readItem(id);
    if (!v || v.kind !== 'card' || !vaultAgentAllowed(v.agents, agentId)) return undefined;
    const b = v.billingContactId ? readItem(v.billingContactId) : undefined;
    return { ...v, fillSites: v.fillSites ?? [], billing: b?.kind === 'contact' ? b : undefined };
  }

  /** Remember that the owner let this card be filled on `origin`. */
  function approveCardSite(id: string, origin: string): boolean {
    const v = readItem(id);
    if (!v || v.kind !== 'card') return false;
    const sites = new Set(v.fillSites ?? []);
    sites.add(origin);
    return writeItem(id, { ...v, fillSites: [...sites] }).ok;
  }

  return { list, view, save, remove, importCsv, keyAllowed, counts, forAgent, loginFor, cardFor, approveCardSite };
}

export type Vault = ReturnType<typeof createVault>;
