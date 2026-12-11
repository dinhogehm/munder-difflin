/**
 * Logins from a CSV export. Columns are found by their header, so one parser
 * reads the exports of the usual password managers and browsers (Chrome,
 * Edge, Firefox, Safari / Apple Passwords, 1Password, Bitwarden, LastPass,
 * Proton Pass): each names the same few things a little differently.
 *
 * Runs in main on the text of a file the person picked. Nothing is sent.
 */
import type { VaultResult } from './vault';

export interface CsvLogin { site: string; username: string; password: string; totpKey: string; notes: string }

export const CSV_MAX_BYTES = 4 * 1024 * 1024;
const MAX_ROWS = 10_000;

/** RFC 4180: commas, quoted fields with "" for a quote, CRLF or LF rows. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (; i < text.length; i++) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') { field += '"'; i++; } else quoted = false;
      } else field += ch;
      continue;
    }
    if (ch === '"' && field === '') quoted = true;
    else if (ch === ',') { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(field); field = '';
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
    } else field += ch;
  }
  row.push(field);
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

const norm = (h: string): string => h.trim().toLowerCase().replace(/[\s_-]+/g, ' ');

/** Header names per field, in order of preference. */
const COLUMNS: Record<keyof CsvLogin | 'title' | 'email' | 'type', string[]> = {
  site: ['url', 'login uri', 'website', 'web site', 'uri', 'site', 'origin', 'hostname'],
  username: ['username', 'login username', 'user name', 'login', 'user'],
  email: ['email', 'e mail'],
  password: ['password', 'login password'],
  totpKey: ['otpauth', 'totp', 'login totp', 'one time password', 'otp', 'two factor secret'],
  notes: ['notes', 'note', 'extra', 'comments', 'comment'],
  title: ['title', 'name'],
  type: ['type']
};

export function parseLoginCsv(text: string): VaultResult<{ rows: CsvLogin[]; skipped: number }> {
  if (typeof text !== 'string' || !text.trim()) return { ok: false, error: 'o arquivo está vazio' };
  if (text.length > CSV_MAX_BYTES) return { ok: false, error: 'o arquivo passa de 4 MB' };
  const all = parseCsv(text);
  if (all.length < 2) return { ok: false, error: 'o arquivo não tem logins' };
  const header = all[0].map(norm);
  const col = (k: keyof typeof COLUMNS): number => {
    for (const name of COLUMNS[k]) { const at = header.indexOf(name); if (at >= 0) return at; }
    return -1;
  };
  const at = {
    site: col('site'), username: col('username'), email: col('email'), password: col('password'),
    totpKey: col('totpKey'), notes: col('notes'), title: col('title'), type: col('type')
  };
  if (at.password < 0 || (at.site < 0 && at.title < 0)) {
    return { ok: false, error: 'não reconheci as colunas: o arquivo precisa de uma coluna de senha (password) e uma de site (url)' };
  }
  const cell = (r: string[], i: number): string => (i >= 0 ? (r[i] ?? '').trim() : '');
  const rows: CsvLogin[] = [];
  let skipped = 0;
  for (const r of all.slice(1, MAX_ROWS + 1)) {
    const type = cell(r, at.type).toLowerCase();
    const password = i0(r, at.password);
    const site = cell(r, at.site) || cell(r, at.title);
    if ((type && type !== 'login') || !password || !site) { skipped++; continue; }
    rows.push({
      site,
      username: cell(r, at.username) || cell(r, at.email),
      password,
      totpKey: cell(r, at.totpKey),
      notes: cell(r, at.notes).slice(0, 8000)
    });
  }
  skipped += Math.max(0, all.length - 1 - MAX_ROWS);
  return { ok: true, value: { rows, skipped } };
}

/** A password cell as written: spaces are part of a password. */
const i0 = (r: string[], i: number): string => (i >= 0 ? (r[i] ?? '') : '');
