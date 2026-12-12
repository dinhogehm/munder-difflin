/**
 * IPC glue for the skill importer. Thin on purpose: every argument is
 * validated here, the sender must pass `senderId` (a trusted top-level frame
 * of one of our windows), previews are bound to the window that made them, and
 * a window runs one network operation at a time. No Electron import, so the
 * tests drive the handlers with plain objects.
 */
import { isSkillName } from '../shared/agentSkills';
import { SKILL_IMPORT_ADDRESS_MAX } from '../shared/skillImportAddress';
import type { SkillImportFailure } from '../shared/skillImportTypes';
import type { SkillImporter } from './skillsImport';

export const SKILL_IMPORT_CHANNELS = {
  preview: 'skills:import:preview',
  install: 'skills:import:install',
  cancel: 'skills:import:cancel',
  list: 'skills:import:list',
  checkUpdate: 'skills:import:checkUpdate',
  remove: 'skills:import:remove'
} as const;

/** Just what the handlers read from an Electron IpcMainInvokeEvent. */
export interface SkillImportIpcEvent { sender: { id: number }; senderFrame?: unknown }

export interface SkillImportIpcDeps {
  importer: SkillImporter;
  /** The id of the window this event came from, or null when the sender is not trusted. */
  senderId: (evt: SkillImportIpcEvent) => number | null;
}

type Handler = (evt: SkillImportIpcEvent, ...args: unknown[]) => Promise<unknown> | unknown;

const TOKEN_RE = /^[0-9a-f]{48}$/;
const bad = (message: string): SkillImportFailure => ({ ok: false, code: 'internal', message });

export function createSkillImportHandlers(deps: SkillImportIpcDeps): Record<string, Handler> {
  const busy = new Set<number>();

  /** Run a network operation for a window, refusing a second one in parallel. */
  const exclusive = async (id: number, fn: () => Promise<unknown>): Promise<unknown> => {
    if (busy.has(id)) return { ok: false, code: 'busy', message: 'another import is running in this window' } satisfies SkillImportFailure;
    busy.add(id);
    try { return await fn(); } finally { busy.delete(id); }
  };

  return {
    [SKILL_IMPORT_CHANNELS.preview]: (evt, address) => {
      const id = deps.senderId(evt);
      if (id === null) return bad('untrusted sender');
      if (typeof address !== 'string' || address.length > SKILL_IMPORT_ADDRESS_MAX) {
        return { ok: false, code: 'invalid_address', message: 'address not accepted', detail: { reason: typeof address === 'string' ? 'too_long' : 'empty' } } satisfies SkillImportFailure;
      }
      return exclusive(id, () => deps.importer.preview(address, id));
    },
    [SKILL_IMPORT_CHANNELS.install]: (evt, token, opts) => {
      const id = deps.senderId(evt);
      if (id === null) return bad('untrusted sender');
      if (typeof token !== 'string' || !TOKEN_RE.test(token)) return { ok: false, code: 'expired', message: 'unknown preview' } satisfies SkillImportFailure;
      let asName: string | undefined;
      if (opts !== undefined && opts !== null) {
        const n = (opts as { asName?: unknown }).asName;
        if (n !== undefined) {
          if (!isSkillName(n)) return { ok: false, code: 'invalid_skill', message: 'name rejected', detail: { reason: 'name_invalid' } } satisfies SkillImportFailure;
          asName = n;
        }
      }
      return exclusive(id, () => deps.importer.install(token, id, asName ? { asName } : undefined));
    },
    [SKILL_IMPORT_CHANNELS.cancel]: (evt, token) => {
      const id = deps.senderId(evt);
      if (id === null) return bad('untrusted sender');
      if (typeof token === 'string' && TOKEN_RE.test(token)) deps.importer.cancel(token, id);
      return { ok: true };
    },
    [SKILL_IMPORT_CHANNELS.list]: (evt) => {
      if (deps.senderId(evt) === null) return [];
      return deps.importer.list();
    },
    [SKILL_IMPORT_CHANNELS.checkUpdate]: (evt, name) => {
      const id = deps.senderId(evt);
      if (id === null) return bad('untrusted sender');
      if (!isSkillName(name)) return { ok: false, code: 'not_found', message: 'not an imported skill' } satisfies SkillImportFailure;
      return exclusive(id, () => deps.importer.checkUpdate(name));
    },
    [SKILL_IMPORT_CHANNELS.remove]: (evt, name, opts) => {
      const id = deps.senderId(evt);
      if (id === null) return bad('untrusted sender');
      if (!isSkillName(name)) return { ok: false, code: 'not_found', message: 'not an imported skill' } satisfies SkillImportFailure;
      const o = (typeof opts === 'object' && opts !== null ? opts : {}) as { force?: unknown; keepFolder?: unknown };
      return deps.importer.remove(name, { force: o.force === true, keepFolder: o.keepFolder === true });
    }
  };
}
