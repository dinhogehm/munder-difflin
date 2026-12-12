/**
 * Pure helpers behind the Store's details view (renderer/components/shell/StoreDetails).
 * Dependency-free apart from the hire types, so node tests can load them.
 */
import type { HireManifest } from './hire';

/**
 * The goal says its output is a draft AND that the person approves it, because
 * the notice promises approval. A draft word alone is not enough (templates are
 * written in pt-BR; manifests may use en/es).
 */
export function isDraftForApproval(goal: string | undefined): boolean {
  return !!goal && /rascunho|draft|borrador/i.test(goal) && /aprova|approv|aprob|aprueb/i.test(goal);
}

/** A character id ("dwight") as the add form shows it ("Dwight"). */
export function characterLabel(id: string): string {
  return id ? id.charAt(0).toUpperCase() + id.slice(1) : id;
}

/** One labelled row of a details view; `key` is the suffix of the i18n key `shell.detailsView.<key>`. */
export interface DetailRow {
  key: 'engine' | 'model' | 'flags' | 'skills' | 'skillsSuggested' | 'mcp' | 'author' | 'homepage' | 'character' | 'isolate' | 'tokenCap' | 'capabilities' | 'accent';
  items: Array<{ text: string; /** An MCP server that needs the person's consent. */ consent?: boolean }>;
  /** Render in the monospace face (flags, ids). */
  mono?: boolean;
  /** Show the i18n value `shell.detailsView.<valueKey>` instead of the items' text (words that need translating). */
  valueKey?: string;
}

/**
 * What a hire manifest will set up, as rows, for the confirmation step of a file import.
 * Nothing here is executed; it only lists what the validated manifest asks for.
 */
export function manifestSummary(m: HireManifest, consentRequired: readonly string[] = []): DetailRow[] {
  const rows: DetailRow[] = [];
  if (m.provider) rows.push({ key: 'engine', items: [{ text: m.provider }] });
  if (m.model) rows.push({ key: 'model', items: [{ text: m.model }], mono: true });
  if (m.commandFlags && m.commandFlags.length > 0) rows.push({ key: 'flags', items: m.commandFlags.map((text) => ({ text })), mono: true });
  if (m.skills && m.skills.length > 0) rows.push({ key: 'skills', items: m.skills.map((text) => ({ text })), mono: true });
  if (m.mcpServers && m.mcpServers.length > 0) {
    const consent = new Set(consentRequired);
    rows.push({ key: 'mcp', items: m.mcpServers.map((text) => ({ text, consent: consent.has(text) })), mono: true });
  }
  if (m.character) rows.push({ key: 'character', items: [{ text: characterLabel(m.character) }] });
  if (m.capabilities && m.capabilities.length > 0) rows.push({ key: 'capabilities', items: m.capabilities.map((text) => ({ text })), mono: true });
  if (m.tokenCap) rows.push({ key: 'tokenCap', items: [{ text: m.tokenCap.toLocaleString('en-US') }], mono: true });
  if (m.accent) rows.push({ key: 'accent', items: [{ text: m.accent }], mono: true });
  if (m.isolate) rows.push({ key: 'isolate', items: [{ text: 'worktree' }], valueKey: 'isolateValue' });
  if (m.author) rows.push({ key: 'author', items: [{ text: m.author }] });
  if (m.homepage) rows.push({ key: 'homepage', items: [{ text: m.homepage }], mono: true });
  return rows;
}

/**
 * Rows for a built-in template: engine is the app's default, so only skills and character are known.
 * The template's skills are suggestions: they are not installed or enabled on import
 * (see agentTemplates.ts), so the row is labelled `skillsSuggested`, not `skills`.
 */
export function templateSummary(tpl: { skills: readonly string[]; character: string }): DetailRow[] {
  const rows: DetailRow[] = [{ key: 'character', items: [{ text: characterLabel(tpl.character) }] }];
  if (tpl.skills.length > 0) rows.push({ key: 'skillsSuggested', items: tpl.skills.map((text) => ({ text })), mono: true });
  return rows;
}

/** Only an https link is ever opened from a details view. */
export function safeHttpsUrl(url: string | undefined): string | null {
  if (!url) return null;
  try { return new URL(url).protocol === 'https:' ? url : null; } catch { return null; }
}

/** The file name from a main-process import error ("name.json: reason"); the reason stays English and is not shown. */
export function importErrorFile(e: string): string {
  const i = e.indexOf(': ');
  return i > 0 ? e.slice(0, i) : e;
}
