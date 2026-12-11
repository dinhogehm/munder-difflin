/**
 * The vault's fill: a saved login, two-step code or card typed into a page of
 * an agent's own browser (main/agentBrowser.ts) over CDP, by the app. The
 * agent names the item and the page; it gets back which fields were filled,
 * never a value.
 *
 * Rules:
 *   - the item must be given to the asking agent (the broker token says who);
 *   - a login fills only where its site matches the page (vaultCodes.ts);
 *   - fields are looked for in the page's top document only, never in a
 *     frame of another site;
 *   - a password field must be type=password;
 *   - a card fills only after the owner allows it on that site (once, or
 *     always, kept on the card);
 *   - after a sign-in, any password left in the page is cleared;
 *   - every use is logged: agent, action, item, site, outcome. Never a value.
 *
 * Electron free: main injects the vault, the browsers, the approval and the log.
 */
import { randomBytes } from 'node:crypto';
import WebSocket from 'ws';
import type { AgentBrowsers } from './agentBrowser';
import type { Vault } from './vault';
import { siteMismatch, totpCode } from './vaultCodes';

export interface VaultUseEvent {
  kind: 'vault-use';
  agentId: string;
  action: string;
  itemId: string | null;
  origin: string | null;
  outcome: string;
}

export type CardAnswer = 'once' | 'always' | 'deny';

export interface VaultFillDeps {
  vault: Pick<Vault, 'forAgent' | 'loginFor' | 'cardFor' | 'approveCardSite'>;
  browsers: Pick<AgentBrowsers, 'ensure'>;
  askCard: (q: { agentId: string; label: string; last4: string; origin: string }) => Promise<CardAnswer>;
  log: (e: VaultUseEvent) => void;
  now?: () => number;
  /** Delay before clearing a password left in the page (tests shorten it). */
  clearAfterMs?: number;
}

export interface VaultAnswer { status: number; body: unknown }

// ─── A small CDP client ─────────────────────────────────────────────────────
class Cdp {
  private ws: WebSocket;
  private next = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private opened: Promise<void>;

  constructor(url: string) {
    this.ws = new WebSocket(url, { perMessageDeflate: false });
    this.opened = new Promise((resolve, reject) => {
      this.ws.once('open', () => resolve());
      this.ws.once('error', reject);
    });
    this.ws.on('message', (data) => {
      let msg: { id?: number; result?: unknown; error?: { message: string } };
      try { msg = JSON.parse(String(data)); } catch { return; }
      if (typeof msg.id !== 'number') return;
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(msg.error.message)); else p.resolve(msg.result);
    });
    this.ws.on('close', () => { for (const p of this.pending.values()) p.reject(new Error('the page closed')); this.pending.clear(); });
  }

  async send<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    await this.opened;
    const id = this.next++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.pending.delete(id)) reject(new Error(`${method} timed out`)); }, 15_000);
    });
  }

  /** Evaluate an expression in the top document and return its JSON value. */
  async eval<T>(expression: string): Promise<T> {
    const r = await this.send<{ result: { value?: T }; exceptionDetails?: { text: string } }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text);
    return r.result.value as T;
  }

  close(): void { try { this.ws.close(); } catch { /* gone */ } }
}

interface Target { id: string; type: string; url: string; webSocketDebuggerUrl?: string }

async function pageTarget(endpoint: string, pageUrl: string): Promise<Target | string> {
  let targets: Target[];
  try { targets = await (await fetch(`${endpoint}/json/list`, { signal: AbortSignal.timeout(3000) })).json() as Target[]; }
  catch { return 'o navegador do agente não está aberto. Abra a página com o navegador primeiro.'; }
  const pages = targets.filter((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  const want = (() => { try { return new URL(pageUrl); } catch { return null; } })();
  if (!want) return 'pageUrl precisa ser o endereço completo da página aberta';
  const exact = pages.filter((t) => t.url === want.href);
  if (exact.length) return exact[0];
  const samePath = pages.filter((t) => { try { const u = new URL(t.url); return u.origin === want.origin && u.pathname === want.pathname; } catch { return false; } });
  if (samePath.length === 1) return samePath[0];
  const sameOrigin = pages.filter((t) => { try { return new URL(t.url).origin === want.origin; } catch { return false; } });
  if (sameOrigin.length === 1) return sameOrigin[0];
  return `nenhuma aba aberta em ${want.href}. Abas abertas: ${pages.map((p) => p.url).slice(0, 8).join(', ') || 'nenhuma'}`;
}

// ─── What runs in the page ──────────────────────────────────────────────────
/** Finds and marks fields. Never receives or returns a value. */
const FIND = String.raw`(function (nonce, mode, sel) {
  var vis = function (el) {
    var r = el.getBoundingClientRect(); var s = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none' && !el.disabled && !el.readOnly;
  };
  var q = function (css) { try { return Array.prototype.slice.call(document.querySelectorAll(css)).filter(vis); } catch (e) { return []; } };
  var mark = function (el, tag) { el.setAttribute('data-nuria-fill', nonce + '-' + tag); return tag; };
  var found = [];
  var frames = document.querySelectorAll('iframe').length;
  if (mode === 'login') {
    var pw = sel.password ? q(sel.password)[0] : q('input[type=password]:not([autocomplete=new-password])')[0] || q('input[type=password]')[0];
    if (pw && pw.type !== 'password') return { origin: location.origin, error: 'o campo indicado para a senha não é um campo de senha' };
    var user = sel.username ? q(sel.username)[0] : q('input[autocomplete~=username],input[autocomplete~=email],input[type=email],input[name*=user i],input[name*=login i],input[name*=email i],input[id*=user i],input[id*=email i],input[id*=login i]').filter(function (e) { return e.type !== 'password' && e.type !== 'hidden'; })[0];
    if (!user && pw) {
      var all = q('input[type=text],input:not([type])');
      var before = all.filter(function (e) { return e.compareDocumentPosition(pw) & Node.DOCUMENT_POSITION_FOLLOWING; });
      user = before[before.length - 1];
    }
    if (user) found.push(mark(user, 'username'));
    if (pw) found.push(mark(pw, 'password'));
  } else if (mode === 'otp') {
    var otp = sel.otp ? q(sel.otp)[0] : q('input[autocomplete=one-time-code]')[0] || q('input').filter(function (e) {
      return /^(text|tel|number|)$/.test(e.type) && /otp|totp|2fa|mfa|code|token|verif/i.test((e.name || '') + ' ' + (e.id || '') + ' ' + (e.getAttribute('aria-label') || '') + ' ' + (e.placeholder || ''));
    })[0];
    if (otp) found.push(mark(otp, 'otp'));
  } else if (mode === 'card') {
    var pick = function (ac, re) {
      return q('input[autocomplete~="' + ac + '"],select[autocomplete~="' + ac + '"]')[0] || q('input,select').filter(function (e) { return re.test((e.name || '') + ' ' + (e.id || '') + ' ' + (e.getAttribute('aria-label') || '')); })[0];
    };
    var f = {
      number: pick('cc-number', /card.?num|cc.?num|cardnumber/i),
      name: pick('cc-name', /card.?holder|name.?on.?card|cc.?name/i),
      exp: q('input[autocomplete~="cc-exp"]')[0],
      month: pick('cc-exp-month', /exp.*(month|mm)|cc.?month/i),
      year: pick('cc-exp-year', /exp.*(year|yy)|cc.?year/i),
      cvc: pick('cc-csc', /cvc|cvv|csc|security.?code/i)
    };
    if (!f.exp && !f.month) f.exp = pick('cc-exp', /expir|exp.?date|validade/i);
    for (var k in f) if (f[k]) found.push(mark(f[k], k));
    var res = { origin: location.origin, found: found, frames: frames, kinds: {} };
    for (var k2 in f) if (f[k2]) res.kinds[k2] = f[k2].tagName === 'SELECT' ? 'select' : 'input';
    return res;
  }
  return { origin: location.origin, found: found, frames: frames };
})`;

const qs = (nonce: string, tag: string): string => `document.querySelector('[data-nuria-fill="${nonce}-${tag}"]')`;

/** Type `text` into the marked field like a person would (input events fire). */
async function typeInto(cdp: Cdp, nonce: string, tag: string, text: string): Promise<boolean> {
  const ok = await cdp.eval<boolean>(`(function(){var el=${qs(nonce, tag)}; if(!el) return false; el.focus(); if (el.value) { el.select && el.select(); } return document.activeElement===el; })()`);
  if (!ok) return false;
  await cdp.send('Input.insertText', { text });
  await cdp.eval(`(function(){var el=${qs(nonce, tag)}; if(el){ el.dispatchEvent(new Event('change',{bubbles:true})); } })()`);
  return true;
}

/** Pick an option of a marked <select> whose value or text matches one of `wants`. */
async function chooseOption(cdp: Cdp, nonce: string, tag: string, wants: string[]): Promise<boolean> {
  // The wanted values are a month or a year, not secrets.
  return cdp.eval<boolean>(`(function(w){var el=${qs(nonce, tag)}; if(!el) return false; for (var i=0;i<el.options.length;i++){var o=el.options[i]; if (w.indexOf(o.value.trim())>=0||w.indexOf(o.text.trim())>=0){el.value=o.value; el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return true;}} return false;})(${JSON.stringify(wants)})`);
}

async function pressEnter(cdp: Cdp): Promise<void> {
  const base = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 };
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base, text: '\r' });
  await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}

const unmark = (cdp: Cdp, nonce: string): Promise<unknown> =>
  cdp.eval(`(function(){document.querySelectorAll('[data-nuria-fill^="${nonce}-"]').forEach(function(e){e.removeAttribute('data-nuria-fill');});})()`).catch(() => undefined);

// ─── The route ──────────────────────────────────────────────────────────────
const bad = (error: string, status = 400): VaultAnswer => ({ status, body: { ok: false, error } });
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

export async function vaultRoute(agentId: string, action: string, body: unknown, deps: VaultFillDeps): Promise<VaultAnswer> {
  const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
  const log = (itemId: string | null, origin: string | null, outcome: string) => {
    try { deps.log({ kind: 'vault-use', agentId, action, itemId, origin, outcome }); } catch { /* never fails the call */ }
  };

  if (action === 'browser') {
    try {
      const r = await deps.browsers.ensure(agentId, b.launch === true);
      return { status: 200, body: { ok: true, endpoint: r.endpoint, up: r.up } };
    } catch (e) { return bad((e as Error).message, 503); }
  }

  if (action === 'list') {
    const kind = str(b.kind);
    const k = kind === 'login' || kind === 'card' || kind === 'contact' ? kind : undefined;
    return { status: 200, body: { ok: true, items: deps.vault.forAgent(agentId, k) } };
  }

  if (action === 'logins') {
    const url = str(b.url);
    const logins = deps.vault.forAgent(agentId, 'login');
    const items = url ? logins.filter((l) => siteMismatch(String(l.site), url) === null) : logins;
    return { status: 200, body: { ok: true, items } };
  }

  if (action !== 'sign-in' && action !== 'two-step' && action !== 'card') return bad('ação desconhecida', 404);

  const itemId = str(b.loginId || b.cardId);
  const pageUrl = str(b.pageUrl);
  if (!itemId || !pageUrl) return bad(action === 'card' ? 'informe cardId e pageUrl' : 'informe loginId e pageUrl');

  let endpoint: string;
  try { endpoint = (await deps.browsers.ensure(agentId, false)).endpoint; } catch (e) { return bad((e as Error).message, 503); }
  const target = await pageTarget(endpoint, pageUrl);
  if (typeof target === 'string') { log(itemId, null, 'no-page'); return bad(target, 409); }

  const cdp = new Cdp(target.webSocketDebuggerUrl!);
  const nonce = randomBytes(8).toString('hex');
  try {
    if (action === 'sign-in' || action === 'two-step') {
      const login = deps.vault.loginFor(itemId, agentId);
      if (!login) { log(itemId, null, 'not-found'); return bad('login não encontrado ou não liberado para este agente', 404); }
      const sel = (b.selectors && typeof b.selectors === 'object' ? b.selectors : {}) as Record<string, unknown>;
      const selectors = { username: str(sel.username) || undefined, password: str(sel.password) || undefined, otp: str(sel.otp) || undefined };
      const r = await cdp.eval<{ origin: string; found?: string[]; error?: string }>(`${FIND}(${JSON.stringify(nonce)}, ${JSON.stringify(action === 'two-step' ? 'otp' : 'login')}, ${JSON.stringify(selectors)})`);
      const mismatch = siteMismatch(login.site, r.origin);
      if (mismatch) { await unmark(cdp, nonce); log(itemId, r.origin, 'site-mismatch'); return bad(`não preenchido: ${mismatch}`, 403); }
      if (r.error) { await unmark(cdp, nonce); log(itemId, r.origin, 'bad-field'); return bad(r.error); }
      const found = r.found ?? [];
      const filled: string[] = [];
      if (action === 'two-step') {
        if (!login.totpKey) { await unmark(cdp, nonce); log(itemId, r.origin, 'no-two-step'); return bad('este login não tem chave de duas etapas salva: peça o código à pessoa', 409); }
        if (!found.includes('otp')) { log(itemId, r.origin, 'no-field'); return bad('não achei o campo do código nesta página; passe selectors.otp'); }
        if (await typeInto(cdp, nonce, 'otp', totpCode(login.totpKey, deps.now?.() ?? Date.now()))) filled.push('otp');
      } else {
        if (found.includes('username') && login.username && await typeInto(cdp, nonce, 'username', login.username)) filled.push('username');
        if (found.includes('password') && await typeInto(cdp, nonce, 'password', login.password)) filled.push('password');
        if (filled.length === 0) { log(itemId, r.origin, 'no-field'); return bad('não achei campo de usuário nem de senha nesta página; passe selectors.username / selectors.password'); }
      }
      const submit = b.submit !== false;
      if (submit) await pressEnter(cdp);
      await unmark(cdp, nonce);
      log(itemId, r.origin, `filled:${filled.join('+')}${submit ? '+submit' : ''}`);
      if (filled.includes('password')) {
        // Don't leave the password sitting in the page for the agent's scripts to read.
        const wsUrl = target.webSocketDebuggerUrl!;
        setTimeout(() => {
          const c = new Cdp(wsUrl);
          c.eval(`document.querySelectorAll('input[type=password]').forEach(function(e){ if (e.value) { e.value=''; } })`).catch(() => undefined).finally(() => c.close());
        }, deps.clearAfterMs ?? 6000).unref?.();
      }
      return {
        status: 200,
        body: {
          ok: true, filled, submitted: submit,
          next: action === 'sign-in' && !filled.includes('password') ? 'Só o usuário foi preenchido. Se a próxima tela pedir a senha, chame vault_sign_in de novo nela.' : undefined
        }
      };
    }

    // Card.
    const card = deps.vault.cardFor(itemId, agentId);
    if (!card) { log(itemId, null, 'not-found'); return bad('cartão não encontrado ou não liberado para este agente', 404); }
    const r = await cdp.eval<{ origin: string; found: string[]; frames: number; kinds: Record<string, string> }>(`${FIND}(${JSON.stringify(nonce)}, 'card', {})`);
    if (!r.found.includes('number')) {
      await unmark(cdp, nonce);
      log(itemId, r.origin, 'no-field');
      return bad(r.frames > 0
        ? 'não achei o campo do número do cartão na página; ele deve estar num quadro de outro site (como Stripe ou Adyen), que o cofre ainda não preenche. Peça à pessoa para preencher.'
        : 'não achei o campo do número do cartão nesta página');
    }
    let origin: string;
    try { origin = new URL(r.origin).origin; } catch { await unmark(cdp, nonce); return bad('a página não tem um endereço válido'); }
    if (!origin.startsWith('https://') && !/^http:\/\/(localhost|127\.0\.0\.1)(:|$)/.test(origin)) {
      await unmark(cdp, nonce); log(itemId, origin, 'not-https'); return bad('cartão só é preenchido em página https', 403);
    }
    if (!card.fillSites.includes(origin)) {
      const answer = await deps.askCard({ agentId, label: card.label || card.holder || 'Cartão', last4: card.number.slice(-4), origin });
      if (answer === 'deny') { await unmark(cdp, nonce); log(itemId, origin, 'denied'); return bad('a pessoa não permitiu usar este cartão neste site', 403); }
      if (answer === 'always') deps.vault.approveCardSite(itemId, origin);
    }
    const filled: string[] = [];
    if (await typeInto(cdp, nonce, 'number', card.number)) filled.push('number');
    if (r.found.includes('name') && card.holder && await typeInto(cdp, nonce, 'name', card.holder)) filled.push('name');
    const yy = card.expYear.slice(-2);
    if (r.found.includes('exp') && await typeInto(cdp, nonce, 'exp', `${card.expMonth}/${yy}`)) filled.push('exp');
    for (const [tag, wants] of [['month', [card.expMonth, String(Number(card.expMonth))]], ['year', [card.expYear, yy]]] as const) {
      if (!r.found.includes(tag)) continue;
      const ok = r.kinds[tag] === 'select' ? await chooseOption(cdp, nonce, tag, [...wants]) : await typeInto(cdp, nonce, tag, tag === 'month' ? card.expMonth : (wants[0].length === 4 ? card.expYear : yy));
      if (ok) filled.push(tag);
    }
    if (r.found.includes('cvc') && card.cvc && await typeInto(cdp, nonce, 'cvc', card.cvc)) filled.push('cvc');
    await unmark(cdp, nonce);
    log(itemId, origin, `filled:${filled.join('+')}`);
    return { status: 200, body: { ok: true, filled, submitted: false, note: 'O cartão foi preenchido; o envio do pedido fica com você, depois de conferir o total com a pessoa.' } };
  } catch (e) {
    log(itemId, null, 'error');
    return bad(`não foi possível preencher: ${(e as Error).message}`, 500);
  } finally {
    cdp.close();
  }
}
