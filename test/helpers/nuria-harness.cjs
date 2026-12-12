'use strict';
/** Builds main/nuriaAuth.ts against the fake AS with an in-memory store. */
const loadTs = require('../load-ts.cjs');
const { browse } = require('./nuria-fake-as.cjs');

const { createNuriaAuth } = loadTs('src/main/nuriaAuth.ts');
const shared = loadTs('src/shared/nuriaAuth.ts');

const PAGES = {
  'pt-BR': { successTitle: 'Pronto!', successBody: 'Pode fechar esta aba.', badRequestTitle: 'Pedido inválido', badRequestBody: 'x', deniedTitle: 'Login cancelado', deniedBody: 'x', failedTitle: 'Não deu certo', failedBody: 'x' },
  en: { successTitle: 'All set!', successBody: 'You can close this tab.', badRequestTitle: 'Invalid request', badRequestBody: 'x', deniedTitle: 'Sign-in cancelled', deniedBody: 'x', failedTitle: 'Something went wrong', failedBody: 'x' },
  es: { successTitle: '¡Listo!', successBody: 'Puedes cerrar esta pestaña.', badRequestTitle: 'Solicitud no válida', badRequestBody: 'x', deniedTitle: 'Inicio de sesión cancelado', deniedBody: 'x', failedTitle: 'Algo salió mal', failedBody: 'x' }
};

function memorySecrets(initial = {}) {
  const map = new Map(Object.entries(initial));
  const writes = [];
  return {
    map,
    writes,
    failWrites: false,
    get(ref) { return map.get(ref); },
    set(ref, text) {
      if (this.failWrites) return { ok: false, error: 'no cipher' };
      writes.push({ ref, text });
      map.set(ref, text);
      return { ok: true };
    },
    remove(ref) { map.delete(ref); }
  };
}

/**
 * `browser`: 'auto' (follow the redirect on open), 'manual' (the test calls
 * h.browse()), or a function(url) the test controls.
 */
function harness(as, o = {}) {
  const secrets = o.secrets ?? memorySecrets();
  const states = [];
  const logs = [];
  const opened = [];
  const pages = [];
  const h = { secrets, states, logs, opened, pages, as };
  const auth = createNuriaAuth({
    issuer: as.issuer,
    openExternal: (url) => {
      opened.push(url);
      if (typeof o.browser === 'function') return o.browser(url);
      if (o.browser === 'manual') return undefined;
      pages.push(browse(url, { mutate: o.mutate }));
      return undefined;
    },
    secrets,
    storeHealth: o.storeHealth ?? (() => ({ persist: true })),
    emit: (s) => states.push(s),
    log: (c) => logs.push(c),
    pages: (lang) => PAGES[lang],
    ...(o.deps ?? {})
  });
  h.auth = auth;
  h.browse = (url, opts) => browse(url ?? opened[opened.length - 1], opts);
  h.lastPage = () => pages[pages.length - 1];
  h.session = () => {
    const t = secrets.map.get(shared.NURIA_SESSION_REF);
    return t ? JSON.parse(t) : null;
  };
  h.client = () => {
    const t = secrets.map.get(shared.NURIA_CLIENT_REF);
    return t ? JSON.parse(t) : null;
  };
  return h;
}

/** Wait until `pred()` holds (polls the event loop). */
async function until(pred, ms = 3000) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 5));
  }
}

module.exports = { harness, memorySecrets, until, PAGES, shared, createNuriaAuth };
