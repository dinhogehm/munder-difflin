/**
 * Teams (stage 1), renderer side: a small zustand slice holding the hive's
 * `teams.json` as main last wrote it. Main is the only writer; this window
 * sends deltas through `teamsUpsert` / `teamsDelete` / `teamsAssign` and takes
 * whatever main broadcasts back as `teams:changed`, so two windows on one hive
 * never hold different team lists. store.ts is deliberately not touched.
 *
 * Seeded by one synchronous read at module load, for the same reason as
 * `roster:readSync`: the first render of the list must already know whether
 * teams exist, or it would draw repository headings and then jump.
 */
import { create } from 'zustand';
import { emptyTeamsFile, normalizeTeamsFile, type TeamsFile } from '@shared/teams';

interface TeamsState {
  file: TeamsFile;
  setFile: (file: TeamsFile) => void;
}

function readInitial(): TeamsFile {
  try {
    const raw = window.cth?.teamsReadSync?.();
    return raw ? normalizeTeamsFile(raw) : emptyTeamsFile();
  } catch {
    return emptyTeamsFile();
  }
}

export const useTeams = create<TeamsState>((set) => ({
  file: readInitial(),
  setFile: (file) => set({ file: normalizeTeamsFile(file) })
}));

// Every successful write in any window comes back here. Registered once per
// renderer; the slice lives for the life of the page.
try {
  window.cth?.onTeamsChanged?.((file) => useTeams.getState().setFile(file));
} catch { /* no preload (tests, previews): the slice stays at its seed */ }

/** Apply the file a write returned right away, so this window does not wait for
 *  the broadcast round trip. The broadcast that follows carries the same file. */
export function applyTeamsResult(result: { ok: boolean; file: TeamsFile } | null | undefined): boolean {
  if (!result) return false;
  if (result.file) useTeams.getState().setFile(result.file);
  return !!result.ok;
}

/** The i18n key for a failed teams write, shared by the dialog and the row menu. */
export function teamsErrorKey(code: string | undefined): string {
  switch (code) {
    case 'name-taken': return 'teams.errors.nameTaken';
    case 'too-many-teams': return 'teams.errors.tooManyTeams';
    case 'too-many-members': return 'teams.errors.tooManyMembers';
    case 'not-found': return 'teams.errors.notFound';
    case 'not-assignable': return 'teams.errors.notAssignable';
    case 'unreadable': return 'teams.errors.unreadable';
    default: return 'teams.errors.saveFailed';
  }
}
