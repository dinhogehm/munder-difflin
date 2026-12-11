/**
 * Two-step codes (TOTP, RFC 6238) and the site rule for filling a saved login.
 * Electron free.
 */
import { createHmac } from 'node:crypto';

export interface TotpParams { secret: Buffer; digits: number; period: number; algorithm: 'sha1' | 'sha256' | 'sha512' }

function base32(text: string): Buffer {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  const clean = text.replace(/[\s=-]/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const ch of clean) {
    const i = alphabet.indexOf(ch);
    if (i < 0) throw new Error('invalid base32');
    value = (value << 5) | i;
    bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}

/** A saved two-step key: a bare base32 secret or an otpauth:// URI. */
export function totpParams(key: string): TotpParams {
  const raw = key.trim();
  if (/^otpauth:\/\//i.test(raw)) {
    const u = new URL(raw);
    const algo = (u.searchParams.get('algorithm') ?? 'SHA1').toLowerCase();
    const digits = Number(u.searchParams.get('digits') ?? 6);
    const period = Number(u.searchParams.get('period') ?? 30);
    return {
      secret: base32(u.searchParams.get('secret') ?? ''),
      digits: digits >= 6 && digits <= 8 ? digits : 6,
      period: period > 0 && period <= 300 ? period : 30,
      algorithm: algo === 'sha256' || algo === 'sha512' ? algo : 'sha1'
    };
  }
  return { secret: base32(raw), digits: 6, period: 30, algorithm: 'sha1' };
}

/** The code for `now` (ms). */
export function totpCode(key: string, now = Date.now()): string {
  const p = totpParams(key);
  if (p.secret.length === 0) throw new Error('empty two-step key');
  const counter = Math.floor(now / 1000 / p.period);
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = createHmac(p.algorithm, p.secret).update(msg).digest();
  const off = h[h.length - 1] & 0x0f;
  const bin = ((h[off] & 0x7f) << 24) | (h[off + 1] << 16) | (h[off + 2] << 8) | h[off + 3];
  return String(bin % 10 ** p.digits).padStart(p.digits, '0');
}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/** The saved site as a URL (a bare host is https). */
export function savedSiteUrl(site: string): URL | null {
  const raw = site.trim();
  if (!raw) return null;
  try { return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`); } catch { return null; }
}

/**
 * May a login saved for `site` be filled on a page at `pageOrigin`?
 *   - the page's host is the saved host, or a subdomain of it
 *     (saved "example.com" fills "app.example.com", never the reverse);
 *   - the page is https, unless the saved site is http on the very same
 *     host, or the page is this computer (localhost);
 *   - a saved port must match.
 * Returns null when it may, or the reason it may not.
 */
export function siteMismatch(site: string, pageOrigin: string): string | null {
  const saved = savedSiteUrl(site);
  let page: URL;
  try { page = new URL(pageOrigin); } catch { return 'a página não tem um endereço válido'; }
  if (!saved) return 'o login não tem um site válido';
  if (page.protocol !== 'https:' && page.protocol !== 'http:') return 'a página não é http nem https';
  const sh = saved.hostname.toLowerCase();
  const ph = page.hostname.toLowerCase();
  if (!(ph === sh || ph.endsWith(`.${sh}`))) return `o login é de ${sh} e a página é de ${ph}`;
  if (saved.port && saved.port !== page.port) return `o login é da porta ${saved.port}`;
  if (page.protocol === 'http:' && !LOCAL_HOSTS.has(ph) && !(saved.protocol === 'http:' && ph === sh)) {
    return 'a página não usa https';
  }
  return null;
}
