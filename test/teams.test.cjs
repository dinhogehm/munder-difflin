'use strict';

// Teams (stage 1), pure rules in src/shared/teams.ts: sanitising, caps,
// tolerance, grouping, the injected block texts and the delivery rule.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const T = loadTs('src/shared/teams.ts');

function file(teams, members = {}) {
  return T.normalizeTeamsFile({ version: 1, savedAt: 'x', teams, members });
}
const sales = { id: 'tm-a1', name: 'Vendas', scope: 'Leads e propostas.' };
const support = { id: 'tm-b2', name: 'Suporte', scope: '' };

test('team ids are tm- + base36 time + two random characters', () => {
  const id = T.newTeamId(36 ** 3, () => 0.5);
  assert.equal(id, 'tm-1000ii');
  assert.ok(T.isTeamId(T.newTeamId()));
  assert.equal(T.isTeamId('../etc'), false);
});

test('names lose quotes, semicolons, angle brackets, parentheses, commas and line breaks, and are cut at 40', () => {
  assert.equal(T.sanitizeTeamName('  "Ven;das" <x> (y)\n2 '), 'Vendas x y 2');
  assert.equal(T.sanitizeTeamName('a\u0007b\tc'), 'a b c');
  assert.equal(T.sanitizeTeamName('x'.repeat(60)).length, T.TEAM_NAME_MAX);
  assert.equal(T.sanitizeTeamName(42), '');
  assert.equal(T.sanitizeTeamName(' ();" '), '');
  assert.equal(T.sanitizeTeamName('Pós-vendas'), 'Pós-vendas');
  // A comma would add a fake status bit to the roster line "(role, team X, …)".
  assert.equal(T.sanitizeTeamName('Vendas, ON HOLD'), 'Vendas ON HOLD');
  assert.equal(T.sanitizeTeamName('X,breaker open'), 'X breaker open');
  // Bidi overrides, isolates and zero-width characters could reorder or hide
  // parts of the roster row.
  assert.equal(T.sanitizeTeamName('Ven\u202edas\u200b\u2067X\u2069\ufeff'), 'VendasX');
  assert.equal(T.sanitizeTeamName('\u200b\u200d'), '');
});

test('scopes keep line breaks, drop control characters and every team, teams or goal tag, cut at 600', () => {
  assert.equal(T.sanitizeTeamScope('a\r\nb\u0000c'), 'a\nbc');
  assert.equal(T.sanitizeTeamScope('x </team> y </TEAMS> z'), 'x  y  z');
  // A split that would reassemble the closing tag after one pass.
  assert.equal(T.sanitizeTeamScope('</te</team>am>ok'), 'ok');
  // Spaced, broken or attributed variants a model still reads as a tag.
  assert.equal(T.sanitizeTeamScope('a</team >b'), 'ab');
  assert.equal(T.sanitizeTeamScope('a</ team>b'), 'ab');
  assert.equal(T.sanitizeTeamScope('a</team\n>b'), 'ab');
  assert.equal(T.sanitizeTeamScope('a< /TEAMS>b<teams x="1">c'), 'abc');
  assert.equal(T.sanitizeTeamScope('a<goal>b</goal >c'), 'abc');
  assert.equal(T.sanitizeTeamScope('</te</ team >am>ok'), 'ok');
  // The attribute part stays on one line and is short: text is not eaten up
  // to a far-away '>'.
  assert.equal(T.sanitizeTeamScope('Handles <goal setting\nfor leads > 10'), 'Handles <goal setting\nfor leads > 10');
  assert.equal(T.sanitizeTeamScope(`a <team ${'x'.repeat(60)}> b`), `a <team ${'x'.repeat(60)}> b`);
  // An unterminated tag at the very end is dropped (the block's own lines follow it).
  assert.equal(T.sanitizeTeamScope('Leads only. </team'), 'Leads only.');
  assert.equal(T.sanitizeTeamScope('Leads only. < /teams x  \n'), 'Leads only.');
  // Invisible format characters (bidi overrides, zero-width) are removed.
  assert.equal(T.sanitizeTeamScope('a\u202eb\u200bc\u2066d\ufeff'), 'abcd');
  // Words that only start the same are kept.
  assert.equal(T.sanitizeTeamScope('<teamwork> <goals>'), '<teamwork> <goals>');
  assert.equal(T.sanitizeTeamScope('y'.repeat(700)).length, T.TEAM_SCOPE_MAX);
  assert.equal(T.sanitizeTeamScope(null), '');
});

test('normalising tolerates junk, drops duplicates and caps teams and members', () => {
  assert.deepEqual(T.normalizeTeamsFile(null).teams, []);
  assert.deepEqual(T.normalizeTeamsFile('nope').members, {});
  const f = file([
    sales,
    { id: 'tm-a1', name: 'Other', scope: '' },      // duplicate id
    { id: 'tm-c3', name: 'vendas', scope: '' },     // duplicate name ignoring case
    { id: 'bad id', name: 'X', scope: '' },         // bad id
    { id: 'tm-d4', name: '();', scope: '' },        // empty after sanitising
    support
  ]);
  assert.deepEqual(f.teams.map((t) => t.id), ['tm-a1', 'tm-b2']);

  const many = Array.from({ length: 30 }, (_, i) => ({ id: `tm-x${i}`, name: `T${i}`, scope: '' }));
  assert.equal(file(many).teams.length, T.TEAMS_MAX);

  const members = {};
  for (let i = 0; i < 1100; i += 1) members[`a${i}`] = 'tm-a1';
  assert.equal(Object.keys(file([sales], members).members).length, T.TEAM_MEMBERS_MAX);
});

test('a member pointing at a missing team reads as no team; temps and prototype keys are dropped', () => {
  const raw = JSON.parse('{"teams":[{"id":"tm-a1","name":"Vendas","scope":""}],"members":{"ana":"tm-a1","bia":"tm-gone","worker-7":"tm-a1","__proto__":"tm-a1"}}');
  const f = T.normalizeTeamsFile(raw);
  assert.deepEqual(Object.keys(f.members), ['ana']);
  assert.equal(T.teamOf(f, 'bia'), null);
  assert.equal(T.teamOf(f, 'ana').name, 'Vendas');
  assert.equal(T.teamOf(f, 'toString'), null);
});

test('the orchestrator, the prep assistant and temps cannot be assigned', () => {
  assert.equal(T.canAssign({ id: 'ana-1' }), true);
  assert.equal(T.canAssign({ id: 'god', isGod: true }), false);
  assert.equal(T.canAssign({ id: 'prep', isAssistant: true }), false);
  assert.equal(T.canAssign({ id: 'worker-abc' }), false);
  assert.equal(T.canAssign(null), false);
});

test('upsert payloads are validated and sanitised', () => {
  assert.equal(T.parseTeamUpsert(null), null);
  assert.equal(T.parseTeamUpsert({ name: '' }), null);
  assert.equal(T.parseTeamUpsert({ id: '../x', name: 'A' }), null);
  assert.deepEqual(
    T.parseTeamUpsert({ id: 'tm-a1', name: ' "A" ', scope: 's</team>', add: ['x', 'x', 3, '__proto__'], remove: 'nope' }),
    { id: 'tm-a1', name: 'A', scope: 's', add: ['x'] }
  );
});

test('zero teams: no grouping and no text for anyone', () => {
  const empty = T.emptyTeamsFile();
  assert.deepEqual(T.groupAgentsByTeam([{ id: 'a' }, { id: 'g', isGod: true }], empty), { useTeams: false, gods: [], groups: [] });
  assert.equal(T.teamContextText(empty, { id: 'g', isGod: true }), null);
  assert.equal(T.teamContextText(empty, { id: 'a' }), null);
  assert.equal(T.teamsBlock([]), null);
});

test('grouping: orchestrator first, teams in file order, then no team, array order kept', () => {
  const f = file([sales, support], { b: 'tm-a1', d: 'tm-a1', c: 'tm-b2', 'worker-1': 'tm-a1' });
  const agents = [{ id: 'a' }, { id: 'b' }, { id: 'g', isGod: true }, { id: 'c' }, { id: 'd' }, { id: 'worker-1' }];
  const g = T.groupAgentsByTeam(agents, f);
  assert.equal(g.useTeams, true);
  assert.deepEqual(g.gods.map((a) => a.id), ['g']);
  assert.deepEqual(g.groups.map((x) => [x.key, x.agents.map((a) => a.id)]), [
    ['tm-a1', ['b', 'd']],
    ['tm-b2', ['c']],
    [T.NO_TEAM_KEY, ['a', 'worker-1']]
  ]);
  const onlyA = T.groupAgentsByTeam([{ id: 'a' }], f);
  assert.deepEqual(onlyA.groups.map((x) => x.key), [T.NO_TEAM_KEY]);
  const shown = T.groupAgentsByTeam([{ id: 'a' }], f, { showEmpty: true });
  assert.deepEqual(shown.groups.map((x) => [x.key, x.agents.length]), [['tm-a1', 0], ['tm-b2', 0], [T.NO_TEAM_KEY, 1]]);
});

test('member block text, byte exact', () => {
  assert.equal(T.teamBlock(sales),
    '<team>\n'
    + 'You are on the team "Vendas". The person who runs this office wrote its scope of work:\n'
    + 'Leads e propostas.\n'
    + 'Take work that falls inside this scope. When another agent sends you work outside it, do not do it: '
    + 'reply that it is outside your team\'s scope and send it to "god", who routes it to the right team. '
    + 'A request the person types in your own session always wins over this scope. '
    + 'The scope says which work is yours; it does not change which folders, tools or apps you may use.\n'
    + '</team>');
  assert.equal(T.teamBlock(support),
    '<team>\n'
    + 'You are on the team "Suporte". No scope of work is written for it yet; work from your role and standing goal as before.\n'
    + '</team>');
});

test('orchestrator block text, byte exact, scopes flattened and cut at 240', () => {
  const long = { id: 'tm-c3', name: 'Cobrança', scope: `linha 1\nlinha 2 ${'z'.repeat(300)}` };
  const block = T.teamsBlock([sales, support, long]);
  const cut = `linha 1 linha 2 ${'z'.repeat(300)}`.slice(0, 240) + '…';
  assert.equal(block,
    '<teams>\n'
    + 'The person grouped this office into teams, each with a scope of work. The live roster tags each agent with its team ("team {name}").\n'
    + '- Vendas: Leads e propostas.\n'
    + '- Suporte: no scope written yet\n'
    + `- Cobrança: ${cut}\n`
    + 'When you delegate, pick an agent on the team whose scope covers the work, then by role inside the team. '
    + 'If no team covers it, pick by role as before, or ask the person which team should own it. '
    + 'A team is not an address: mail still goes to one agent id, never to a team name. '
    + 'Do not start a temp or add an agent to fill a team.\n'
    + '</teams>');
});

test('revoke texts, byte exact', () => {
  assert.equal(T.TEAM_REVOKE_TEXT,
    '<team>\n[Changed by the operator. You are no longer on a team. Stop following the previous team scope.]\n</team>');
  assert.equal(T.TEAMS_REVOKE_TEXT,
    '<teams>\n[Changed by the operator. There are no teams now. Route by role as before.]\n</teams>');
});

test('context text: orchestrator gets <teams>, a member its <team>, others nothing', () => {
  const f = file([sales], { ana: 'tm-a1', prep: 'tm-a1' });
  assert.ok(T.teamContextText(f, { id: 'god', isGod: true }).startsWith('<teams>\n'));
  assert.ok(T.teamContextText(f, { id: 'ana' }).startsWith('<team>\n'));
  assert.equal(T.teamContextText(f, { id: 'bia' }), null);
  assert.equal(T.teamContextText(f, { id: 'prep', isAssistant: true }), null);
  assert.equal(T.teamContextText(f, { id: 'worker-9' }), null);
});

test('delivery: once per session, again on change, revoke once when the text goes away', () => {
  const A = T.teamBlock(sales);
  const B = T.teamBlock({ ...sales, scope: 'Outro.' });
  let r = T.nextTeamDelivery(undefined, 's1', 'UserPromptSubmit', A);
  assert.equal(r.inject, A); // first prompt of a session
  r = T.nextTeamDelivery(r.state, 's1', 'UserPromptSubmit', A);
  assert.equal(r.inject, null); // unchanged: not repeated
  r = T.nextTeamDelivery(r.state, 's1', 'UserPromptSubmit', B);
  assert.equal(r.inject, B); // changed: re-sent
  r = T.nextTeamDelivery(r.state, 's1', 'UserPromptSubmit', null);
  assert.equal(r.inject, T.TEAM_REVOKE_TEXT); // removed: revoke
  r = T.nextTeamDelivery(r.state, 's1', 'UserPromptSubmit', null);
  assert.equal(r.inject, null); // revoke only once
  r = T.nextTeamDelivery(r.state, 's2', 'UserPromptSubmit', null);
  assert.equal(r.inject, null); // new session with no team: nothing
  r = T.nextTeamDelivery(r.state, 's2', 'UserPromptSubmit', A);
  assert.equal(r.inject, A);
  r = T.nextTeamDelivery(r.state, 's3', 'UserPromptSubmit', A);
  assert.equal(r.inject, A); // new session: sent again
  r = T.nextTeamDelivery(r.state, 's3', 'SessionStart', A);
  assert.equal(r.inject, A); // an explicit SessionStart always delivers

  const G = T.teamsBlock([sales]);
  let g = T.nextTeamDelivery(undefined, 's', 'UserPromptSubmit', G);
  g = T.nextTeamDelivery(g.state, 's', 'UserPromptSubmit', null);
  assert.equal(g.inject, T.TEAMS_REVOKE_TEXT); // last team deleted

  // Taken off the team across a session change (a resume under a new id can
  // carry the old block): the revoke still goes out, once.
  let x = T.nextTeamDelivery({ sessionId: 's1', text: A }, 's2', 'UserPromptSubmit', null);
  assert.equal(x.inject, T.TEAM_REVOKE_TEXT);
  x = T.nextTeamDelivery(x.state, 's2', 'UserPromptSubmit', null);
  assert.equal(x.inject, null);

  // Zero teams and nothing ever delivered: nothing injected, ever.
  let z = T.nextTeamDelivery(undefined, 's', 'SessionStart', null);
  assert.equal(z.inject, null);
  z = T.nextTeamDelivery(z.state, 's', 'UserPromptSubmit', null);
  assert.equal(z.inject, null);
});

test('the hook path delivers the team block after the roster and before the goal, once, then revokes', () => {
  const { HookServer } = loadTs('src/core/hookServer.ts');
  // A stub hive: only what this path reads; every other call is a no-op.
  const lookups = [];
  const hive = new Proxy({
    isGod: (id) => id === 'god-1',
    rosterContext: (_ctx, teamOf) => { lookups.push(teamOf); return `ROSTER ana=${teamOf ? teamOf('ana-1') : 'none'}`; },
    sessionIdentity: () => null
  }, { get: (t, k) => (k in t ? t[k] : () => undefined) });
  const server = new HookServer(hive, () => null, () => ({}), undefined, undefined, (id) => (id === 'ana-1' ? 'Close Q3' : null));
  let blocks = { 'ana-1': '<team>A</team>', 'god-1': '<teams>T</teams>' };
  let built = 0;
  server.setTeamContext((id) => blocks[id] ?? null, () => { built += 1; return (id) => (id === 'ana-1' ? 'Vendas' : null); });
  const ctx = (agent, event = 'UserPromptSubmit', session = 's1') =>
    server.handle({ hook_event_name: event, agent_id: agent, session_id: session })?.hookSpecificOutput?.additionalContext ?? '';

  const god = ctx('god-1');
  assert.match(god, /ROSTER ana=Vendas\n\n<teams>T<\/teams>/);
  assert.equal(built, 1); // the name lookup is built once per roster, not per row

  const first = ctx('ana-1');
  assert.ok(first.indexOf('<team>A</team>') >= 0);
  assert.ok(first.indexOf('<team>A</team>') < first.indexOf('Close Q3'), 'team before goal');
  assert.doesNotMatch(ctx('ana-1'), /<team>/); // same session, same text: not again
  assert.match(ctx('ana-1', 'UserPromptSubmit', 's2'), /<team>A<\/team>/); // new session: again

  blocks = {};
  assert.ok(ctx('ana-1', 'UserPromptSubmit', 's2').includes(T.TEAM_REVOKE_TEXT));
  assert.ok(ctx('god-1').includes(T.TEAMS_REVOKE_TEXT));

  // A throwing getter never breaks the hook: no tag, no block.
  server.setTeamContext(() => { throw new Error('x'); }, () => { throw new Error('y'); });
  assert.match(ctx('god-1', 'UserPromptSubmit', 's9'), /ROSTER ana=none/);
});

test('the orchestrator roster line tags each member with its team, after the role', () => {
  const os = require('node:os');
  const { HiveManager } = loadTs('src/main/hive.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-teams-roster-'));
  try {
    const hive = new HiveManager(() => home);
    fs.mkdirSync(path.join(home, 'hive'), { recursive: true });
    fs.writeFileSync(path.join(home, 'hive', 'fleet.json'), JSON.stringify({
      ts: Date.now(),
      agents: [
        { id: 'god-1', name: 'Michael', role: 'orchestrator', isGod: true },
        { id: 'ana-1', name: 'Ana', role: 'SDR', lastActiveSecAgo: 120 },
        { id: 'bia-1', name: 'Bia', role: 'QA' }
      ]
    }));
    const f = file([sales], { 'ana-1': 'tm-a1', 'god-1': 'tm-a1' });
    const line = hive.rosterContext(undefined, (id) => T.teamOf(f, id)?.name ?? null);
    assert.match(line, /ana-1 "Ana" \(SDR, team Vendas, active 2m ago\)/);
    assert.match(line, /bia-1 "Bia" \(QA, no activity yet\)/);
    assert.match(line, /god-1 "Michael" \(orchestrator, no activity yet, you\)/);
    // Without the getter, or with one that tags nobody (zero teams), the line
    // is exactly the line the code printed before teams existed.
    const before = hive.rosterContext();
    assert.doesNotMatch(before, /team /);
    assert.equal(hive.rosterContext(undefined, () => null), before);
    assert.equal(before.replace(/\(SDR, active/, ''), line.replace(/\(SDR, team Vendas, active/, ''));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

test('a revoke survives an app restart through the delivery log', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { TeamDeliveryLog, teamsDeliveredPath } = loadTs('src/main/teams.ts');
  const { HookServer } = loadTs('src/core/hookServer.ts');
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'md-teams-'));
  try {
    const hive = new Proxy({ isGod: () => false, rosterContext: () => null, sessionIdentity: () => null },
      { get: (t, k) => (k in t ? t[k] : () => undefined) });
    const boot = (blocks) => {
      const server = new HookServer(hive, () => null, () => ({}), undefined, undefined, () => null);
      server.setTeamContext((id) => blocks[id] ?? null, () => null, new TeamDeliveryLog(() => home));
      return (agent, session) =>
        server.handle({ hook_event_name: 'UserPromptSubmit', agent_id: agent, session_id: session })?.hookSpecificOutput?.additionalContext ?? '';
    };
    // Zero teams: nothing delivered and no file written.
    assert.doesNotMatch(boot({})('ana-1', 's1'), /<team/);
    assert.equal(fs.existsSync(teamsDeliveredPath(home)), false);
    // First run: ana gets her block.
    assert.match(boot({ 'ana-1': '<team>A</team>' })('ana-1', 's1'), /<team>A<\/team>/);
    // Restart with ana taken off her team while the app was closed: the
    // resumed session (same id) gets the revoke, once.
    const ctx = boot({});
    assert.ok(ctx('ana-1', 's1').includes(T.TEAM_REVOKE_TEXT));
    assert.doesNotMatch(ctx('ana-1', 's1'), /<team/);
    // The entry is gone once revoked, so a later restart sends nothing.
    assert.doesNotMatch(boot({})('ana-1', 's1'), /<team/);
    assert.deepEqual(JSON.parse(fs.readFileSync(teamsDeliveredPath(home), 'utf8')).agents, {});
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
