/**
 * The entries of the home folder that a "move" in Settings copies to the new
 * home (config:changeHome in index.ts). Everything that is this person's state
 * and lives directly under the home folder belongs here; anything left out is
 * silently missing after the relaunch on the new home.
 *
 *  - hive, palace: the agents' sessions, mail and memory.
 *  - palace.rebuilt-056: the marker of the one time store rebuild
 *    (palaceScope.ts), or the new home would set the store aside again.
 *  - roster.json, roster-backups: the renderer's half of the same state
 *    (names, notes, worktree paths).
 *  - teams.json, teams.json.bak: teams, scopes and membership (teams.ts);
 *    teams.delivered.json: the team text each agent last got, for revokes.
 *
 * No electron import, so tests read it directly.
 */
export const HOME_MOVE_ENTRIES: readonly string[] = [
  'hive',
  'palace',
  'palace.rebuilt-056',
  'roster.json',
  'roster-backups',
  'teams.json',
  'teams.json.bak',
  'teams.delivered.json'
];
