'use strict';
// "Entrar com a Nuria" stage 1 UI: the door's place in App.tsx's render order,
// the effects held behind it, its accessibility contract (§1.2), every string
// it uses present in pt-BR, en and es, and the funnel telemetry contract.
//
// The repo has no DOM test environment (no jsdom / Testing Library), so these
// are source assertions on the components, in the style of the other
// app-shape tests here; the session logic behind them is covered by the
// nuria-auth-* tests against the local fake authorization server.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const loadTs = require('./load-ts.cjs');

const R = (p) => fs.readFileSync(path.resolve(__dirname, '..', p), 'utf8');
const app = R('src/renderer/src/App.tsx');
const door = R('src/renderer/src/components/nuria/NuriaLoginDoor.tsx');
const panel = R('src/renderer/src/components/nuria/NuriaSignInPanel.tsx');
const dialogs = R('src/renderer/src/components/nuria/NuriaDialogs.tsx');
const bits = R('src/renderer/src/components/nuria/NuriaShellBits.tsx');
const account = R('src/renderer/src/components/settings/AccountSection.tsx');
const css = R('src/renderer/src/components/nuria/nuria.css');
const settings = R('src/renderer/src/components/SettingsModal.tsx');
const fullscreen = R('src/renderer/src/components/FullscreenTerminal.tsx');
const rail = R('src/renderer/src/components/shell/NuriaShell.tsx');

test('render order: BootHold → door → onboarding → hive picker → shell', () => {
  const hold = app.indexOf('if (!config || nuria === null)');
  const doorAt = app.indexOf('if (!pastDoor)');
  const onboarding = app.indexOf('if (!config.onboardingComplete)');
  const picker = app.indexOf('if (!hiveOpened)');
  const shell = app.indexOf('<BootClock />');
  assert.ok(hold > 0 && hold < doorAt && doorAt < onboarding && onboarding < picker && picker < shell, `${hold} ${doorAt} ${onboarding} ${picker} ${shell}`);
  assert.match(app.slice(doorAt, onboarding), /<NuriaLoginDoor state=\{nuria\}/);
  // Past the door = signed in, or the shell was already shown this run (§3.4),
  // or (fallback only) the person skipped a non-mandatory door.
  assert.match(app, /const pastDoor = pastNuriaDoor\(\{ state: nuria, shellShown, required: NURIA_LOGIN_REQUIRED, skipped: skippedLogin \}\);/);
  assert.match(app, /<ShellShown onShown=/);
});

test('the effects that start work wait behind the door too', () => {
  assert.match(app, /useHive\(hiveOpened && pastDoor \? config : null\)/);
  const guards = app.match(/if \(!config\?\.onboardingComplete \|\| !pastDoor\) return;/g) ?? [];
  assert.equal(guards.length, 4, 'reportFloorState, the demo loop, the reconcile, focus mode');
  assert.doesNotMatch(app, /if \(!config\?\.onboardingComplete\) return;/, 'no effect checks only onboarding any more');
});

test('a renderer reload after the session expired keeps the shell: main\'s run latch says so (§3.4)', () => {
  const { pastNuriaDoor } = loadTs('src/shared/nuriaAuth.ts');
  const expired = { status: 'signedOut', reason: 'expired' };
  // A fresh start with no session: the door.
  assert.equal(pastNuriaDoor({ state: expired, shellShown: false, required: true, skipped: false }), false);
  // The reloaded renderer lost shellShown, but main's gate opened this run.
  assert.equal(pastNuriaDoor({ state: { ...expired, gateOpen: true }, shellShown: false, required: true, skipped: false }), true);
  assert.equal(pastNuriaDoor({ state: { status: 'signedIn' }, shellShown: false, required: true, skipped: false }), true);
  assert.equal(pastNuriaDoor({ state: expired, shellShown: true, required: true, skipped: false }), true);
  // Skipping only counts when the door is not mandatory.
  assert.equal(pastNuriaDoor({ state: expired, shellShown: false, required: true, skipped: true }), false);
  assert.equal(pastNuriaDoor({ state: expired, shellShown: false, required: false, skipped: true }), true);
  // main adds the latch to every state it sends: the broadcast and getState.
  const host = R('src/main/nuriaAuthHost.ts');
  const gateSrc = R('src/main/nuriaGate.ts');
  assert.match(gateSrc, /const withRunFacts = \(s: S\): S => \(opened \? \{ \.\.\.s, gateOpen: true \} : s\);/);
  assert.match(gateSrc, /o\.broadcast\(withRunFacts\(s\)\)/);
  assert.match(host, /emit: link\.onState,/);
  assert.match(host, /auth: \{ \.\.\.a, getState: \(\) => withRunFacts\(a\.getState\(\)\) \}/);
  // Only an explicit sign-out (which relaunches) clears it, before the wipe.
  assert.match(host, /wipeSession: async \(\) => \{ link\.beginRelaunch\(\); await a\.signOut\(\); \}/);
});

test('a lost session in a running shell is a banner and a small dialog, not the door', () => {
  assert.match(app, /\{!fullscreenAgentId && <NuriaBanner state=\{nuria\} onReauth=\{\(\) => setReauthOpen\(true\)\} \/>\}/);
  assert.match(app, /nuria\.mismatch \? <NuriaMismatchDialog/);
  assert.match(app, /<NuriaReauthDialog state=\{nuria\}/);
  assert.match(app, /\{!fullscreenAgentId && <NuriaAccountButton state=\{nuria\} \/>\}/);
  // Any banner (App header's or focus mode's) asks App for the dialog.
  assert.match(app, /window\.addEventListener\(NURIA_REAUTH_EVENT, open\)/);
  assert.match(bits, /onReauth = requestNuriaReauth/);
  // The expired banner is not dismissable; the offline one is, once for the run, wherever it is drawn.
  const expired = bits.slice(bits.indexOf("reason === 'expired'"), bits.indexOf("state.offline && !offlineDismissed"));
  assert.doesNotMatch(expired, /dismiss/);
  assert.match(bits, /onClick=\{dismissOffline\}/);
  assert.match(bits, /let offlineDismissedFlag = false;/);
});

test('focus mode (the usual shell view) shows the banner and the account dot: nothing covers them', () => {
  // FullscreenTerminal is position:fixed, inset 0, z-index 250 over the whole
  // App (header included). Its banner is drawn INSIDE that layer, as the first
  // flow child after the absolutely placed 36 px window bar, so it sits at
  // top 36 px, above the rail/content row, and is the topmost element there.
  const ret = fullscreen.slice(fullscreen.indexOf("position: 'fixed', inset: 0,"));
  assert.match(ret.slice(0, 200), /zIndex: 250/);
  const bar = ret.indexOf('ref={windowBarRef}');
  const banner = ret.indexOf('{nuria && <NuriaBanner state={nuria} />}');
  const row = ret.indexOf('<IconRail');
  assert.ok(bar > 0 && bar < banner && banner < row, `${bar} ${banner} ${row}`);
  assert.match(ret.slice(0, 200), /paddingTop: 36/);
  // The window bar is the only absolutely placed child before the row, and it is 36 px tall.
  assert.match(ret.slice(bar - 200, bar + 600), /position: 'absolute', top: 0, left: 0, right: 0, height: 36/);
  assert.match(fullscreen, /const nuria = useNuriaAuth\(\);/);
  // Nothing else in the app draws over z 250 except the dialogs/modals (z 300+)
  // and the Nuria card (260, under every modal); the banner is not position:fixed.
  assert.doesNotMatch(css.slice(css.indexOf('.nuria-banner {'), css.indexOf('.nuria-banner--expired')), /position/);
  // The account button sits at the bottom of the icon rail (§2.5), with its dot.
  assert.match(rail, /<NuriaAccountButton state=\{nuria\} place="rail" \/>/);
  assert.ok(rail.indexOf('place="rail"') > rail.indexOf("t('shell.settings'"), 'below settings, at the bottom');
  assert.match(bits, /nuria-avatar__dot--\$\{expired \? 'expired' : 'offline'\}/);
});

test('the account-mismatch choice is reachable at the door too (no unresolvable loop)', () => {
  const doorAt = app.indexOf('if (!pastDoor)');
  const onboarding = app.indexOf('if (!config.onboardingComplete)');
  const branch = app.slice(doorAt, onboarding);
  assert.match(branch, /<NuriaLoginDoor state=\{nuria\}/);
  assert.match(branch, /\{nuria\.mismatch && <NuriaMismatchDialog state=\{nuria\} \/>\}/);
});

test('the MCP card: once per account (main remembers), never over a modal, clear of the composer', () => {
  assert.match(app, /!nuria\.mcpAllowed && !nuria\.mcpOffered\) setMcpCardOpen\(true\)/);
  assert.doesNotMatch(app + bits, /cth\.nuriaMcpOffered/);
  assert.doesNotMatch(bits, /localStorage/);
  assert.match(app, /mcpCardOpen && signedIn && !nuria\.mismatch && !reauthOpen && !settingsOpen && !addAgentOpen && !quitWarn && !newFloorOpen/);
  const card = css.slice(css.indexOf('.nuria-consent {'), css.indexOf('.nuria-consent h2'));
  const z = Number(card.match(/z-index: (\d+)/)[1]);
  assert.ok(z > 250 && z < 300, `above focus mode, below the Settings modal: ${z}`);
  assert.match(card, /top: 48px/);
  assert.doesNotMatch(card, /bottom:/);
  // Three choices, one per row, the default last.
  assert.match(bits, /<div className="nuria-stack">[\s\S]*consent\.god[\s\S]*consent\.all[\s\S]*consent\.later/);
});

test('Settings, expired: an app-themed row with "Entrar de novo" (the dialog), not the dark door panel', () => {
  const exp = account.slice(account.indexOf('{expired && ('), account.indexOf('{signedIn && (', account.indexOf('{expired && (')));
  assert.doesNotMatch(exp, /nuria-dark|NuriaSignInPanel/);
  assert.match(exp, /nuriaAuth\.account\.expiredWhat/);
  assert.match(exp, /onClick=\{requestNuriaReauth\}/);
  // Workspace: one value, the name, else "Sem nome (id)", else "—"; the date row has a label.
  assert.match(account, /workspaceName \?\? \(workspaceId \? t\('nuriaAuth\.account\.workspaceUnnamed', \{ id: workspaceId \}\) : t\('nuriaAuth\.account\.noWorkspace'\)\)/);
  // The MCP line says what is granted now and names the nav item as the nav shows it.
  assert.match(account, /t\('nuriaAuth\.account\.mcpWhere', \{ section: t\('settings\.nav\.mcpServers'\) \}\)/);
  const { nuriaMcpGrant } = loadTs('src/shared/nuriaAuth.ts');
  assert.deepEqual(nuriaMcpGrant({ mcpDefaults: { nuria: { enabled: true } } }, 'god'), { grant: 'all', count: 0 });
  assert.deepEqual(nuriaMcpGrant({ agentMcp: { god: { nuria: { enabled: true } } } }, 'god'), { grant: 'god', count: 1 });
  assert.deepEqual(nuriaMcpGrant({ agentMcp: { a: { nuria: { enabled: true } }, b: { nuria: { enabled: true } }, c: { nuria: { enabled: false } } } }, 'god'), { grant: 'some', count: 2 });
  assert.deepEqual(nuriaMcpGrant({}, 'god'), { grant: 'none', count: 0 });
  assert.match(account, /t\('nuriaAuth\.account\.sinceLabel'\)/);
});

test('door polish: empty status takes no room, status centred, hint only after "Copiar link", anchored card, balanced text, no splash ghost', () => {
  assert.match(panel, /\{status && <span>\{status\}<\/span>\}/);
  assert.match(css, /\.nuria-status:empty \{/);
  assert.match(css.slice(css.indexOf('.nuria-status {')), /^\.nuria-status \{[^}]*justify-content: center/);
  assert.match(panel, /\{copiedOnce && <p className="nuria-hint" data-nuria-copy-hint>/);
  assert.match(css, /place-items: start center;/);
  assert.match(css, /\.nuria-hint \{[^}]*text-wrap: balance/);
  assert.match(css, /\.nuria-subtitle \{[^}]*text-wrap: balance/);
  assert.match(door, /useState\(bootSplashHeld\)/);
  assert.match(css, /\.nuria-card--after-splash \{ animation-delay: 260ms; \}/);
  const { SPLASH_FADE_MS } = { SPLASH_FADE_MS: Number(R('src/renderer/src/components/bootSplash.ts').match(/SPLASH_FADE_MS = (\d+)/)[1]) };
  assert.ok(260 >= SPLASH_FADE_MS, 'the door waits out the loader fade');
});

test('door accessibility: focus, live region, alert, Esc, labelled language picker', () => {
  assert.match(panel, /primaryRef\.current\?\.focus\(\)/, 'initial focus on the primary action');
  assert.match(panel, /cancelRef\.current\?\.focus\(\)/, 'Cancel takes focus while waiting');
  assert.match(panel, /role="status" aria-live="polite"/);
  assert.match(panel, /className="nuria-error" role="alert"/);
  assert.match(panel, /e\.key === 'Escape'[\s\S]{0,80}api\.cancel\(\)/);
  assert.match(panel, /for \(const mark of \[60, 10\]\)/, 'countdown announced at 60 s and 10 s only');
  assert.match(panel, /BROWSER_ERROR_HINT_MS = 25_000/);
  assert.match(panel, /COUNTDOWN_FROM_MS = 60_000/);
  assert.match(door, /<label htmlFor=\{langId\}>/);
  assert.match(door, /<select\s+id=\{langId\}/);
  assert.match(door, /setLanguage\(e\.target\.value\)/, 'writes the same cth.language key onboarding reads');
  assert.match(door, /aria-expanded=\{helpOpen\}/);
  assert.match(dialogs, /role="dialog" aria-modal="true" aria-labelledby=\{labelId\}/);
  assert.match(bits, /role="dialog" aria-labelledby="nuria-consent-title"/);
  assert.match(bits, /laterRef\.current\?\.focus\(\)/, 'the MCP card focuses "Agora não"');
});

test('the door never takes a URL, a password or a token; main opens every address', () => {
  for (const src of [door, panel, dialogs, bits, account]) {
    assert.doesNotMatch(src, /type="password"|openExternal|https?:\/\/|accessToken|refreshToken/);
  }
  assert.match(door, /window\.cth\.nuriaAuth\.openSignup\(\)/);
  assert.match(panel, /api\.signIn\(nuriaLangNow\(\)\)/);
  assert.match(panel, /api\.retryFresh\(nuriaLangNow\(\)\)/);
});

test('motion: ease-out cubic-bezier(0.23, 1, 0.32, 1); reduced motion is opacity only', () => {
  assert.match(css, /--nuria-ease: cubic-bezier\(0\.23, 1, 0\.32, 1\)/);
  const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
  assert.match(reduced, /animation-name: nuria-fade/);
  assert.match(reduced, /transform: none/);
  assert.doesNotMatch(reduced, /rotate|translate|scale\(/);
  assert.match(css, /@keyframes nuria-fade \{ from \{ opacity: 0; \} to \{ opacity: 1; \} \}/);
});

test('brand colours keep 4.5:1: white on the red fill, red link and body text on the dark door', () => {
  const lum = (hex) => {
    const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((p, q) => q - p); return (x + 0.05) / (y + 0.05); };
  const v = (name) => css.match(new RegExp(`${name}:\\s*(#[0-9A-Fa-f]{6})`))[1];
  const ground = v('--cth-cream-50');
  assert.ok(ratio('#FFFFFF', v('--nuria-red-fill')) >= 4.5);
  assert.ok(ratio('#FFFFFF', v('--nuria-red-fill-hover')) >= 4.5);
  assert.ok(ratio(v('--nuria-red-ink'), ground) >= 4.5);
  assert.ok(ratio(v('--cth-ink-500'), ground) >= 4.5);
});

test('Settings has a first "Account" section; the rail/title-bar button opens it', () => {
  assert.match(settings, /const NAV_SECTIONS: Section\[\] = \['Account', /);
  assert.match(settings, /'Account': 'settings.nav.account'/);
  assert.match(settings, /activeSection === 'Account' && <AccountSection \/>/);
  assert.match(bits, /new CustomEvent\('cth:open-settings', \{ detail: \{ section: 'Account' \} \}\)/);
  // "Trocar de workspace" is not offered in stage 1; the note is.
  assert.doesNotMatch(account, /account\.switchWorkspace|onSwitchWorkspace/);
  assert.match(account, /nuriaAuth\.account\.switchNote/);
});

function keysUsed(src) {
  const out = new Set();
  for (const m of src.matchAll(/t\(\s*['`](nuriaAuth\.[A-Za-z0-9_.]+|settings\.nav\.(?:account|mcpServers))['`]/g)) out.add(m[1]);
  return out;
}
const get = (obj, key) => key.split('.').reduce((o, k) => (o && typeof o === 'object' ? o[k] : undefined), obj);

test('every string the UI uses exists in pt-BR, en and es (no fallback text on screen)', () => {
  const locales = Object.fromEntries(['pt-BR', 'en', 'es'].map((l) => [l, JSON.parse(R(`src/renderer/src/i18n/locales/${l}.json`))]));
  const used = new Set();
  for (const src of [door, panel, dialogs, bits, account]) for (const k of keysUsed(src)) used.add(k);
  // Dynamic keys: every error code and store warning, every requested scope.
  const shared = loadTs('src/shared/nuriaAuth.ts');
  for (const c of ['timeout', 'network', 'server', 'denied', 'expiredCode', 'clientRejected', 'issMismatch', 'badResponse', 'cancelled', 'unknown', 'offline', 'noKeychain', 'keychainUnreadable']) used.add(`nuriaAuth.error.${c}`);
  for (const s of [...shared.NURIA_SCOPES_READ, ...shared.NURIA_SCOPES_WRITE]) used.add(`nuriaAuth.scope.${s.replace(/[^a-z0-9]/gi, '_')}`);
  assert.ok(used.size > 60, `found ${used.size}`);
  for (const [lang, d] of Object.entries(locales)) {
    // A key used with a count is a plural pair (i18next _one / _other).
    for (const k of used) assert.ok(typeof get(d, k) === 'string' || (typeof get(d, `${k}_one`) === 'string' && typeof get(d, `${k}_other`) === 'string'), `${lang}: ${k}`);
  }
  // i18next's namespace separator is ':'; no key may carry one.
  for (const k of used) assert.doesNotMatch(k, /:/);
});

test('pt-BR keeps its accents in the new strings', () => {
  const pt = JSON.parse(R('src/renderer/src/i18n/locales/pt-BR.json')).nuriaAuth;
  assert.equal(pt.door.noAccount, 'Não tem conta?');
  assert.equal(pt.door.opening, 'Abrindo o navegador…');
  assert.equal(pt.reauth.banner, 'Sua sessão da Nuria expirou.');
  assert.equal(pt.banner.offline, 'Sem conexão com a Nuria. Usando a sessão salva.');
  assert.equal(pt.consent.god, 'Só o {{godName}}');
  assert.equal(pt.consent.later, 'Agora não');
  assert.equal(pt.door.browserError, 'O navegador mostrou um erro?');
});

test('telemetry: the funnel events are allowlisted, documented, and carry no account data', () => {
  const analytics = R('src/main/analytics.ts');
  const doc = R('TELEMETRY.md');
  const events = ['nuria_login_shown', 'nuria_login_started', 'nuria_login_succeeded', 'nuria_login_failed', 'nuria_login_cancelled', 'nuria_session_expired', 'nuria_mcp_consent'];
  for (const e of events) {
    assert.match(analytics, new RegExp(`${e}: new Set<string>\\(`), e);
    assert.match(doc, new RegExp(`\\| \`${e}\` \\|`), `${e} in TELEMETRY.md`);
  }
  assert.match(analytics, /nuria_login_failed: new Set<string>\(\['code'\]\)/);
  assert.match(analytics, /nuria_mcp_consent: new Set<string>\(\['choice'\]\)/);
  const { telemetryFor } = loadTs('src/main/nuriaTelemetry.ts');
  assert.deepEqual(telemetryFor('login_started'), { event: 'nuria_login_started' });
  assert.deepEqual(telemetryFor('login_failed:cancelled'), { event: 'nuria_login_cancelled' });
  assert.deepEqual(telemetryFor('login_failed:timeout'), { event: 'nuria_login_failed', props: { code: 'timeout' } });
  assert.deepEqual(telemetryFor('login_failed:somebody@example.test'), { event: 'nuria_login_failed', props: { code: 'unknown' } });
  assert.deepEqual(telemetryFor('session_expired'), { event: 'nuria_session_expired' });
  assert.equal(telemetryFor('client_registered'), null);
});

test('the MCP opt-in needs the session switch AND a known, asked-for grant (or an explicit accept)', () => {
  const { sessionAllowsMcp } = loadTs('src/shared/nuriaAuth.ts');
  const base = { status: 'signedIn', mcpAllowed: true, scope: 'nuria:read helpdesk:read' };
  assert.equal(sessionAllowsMcp(base), true);
  assert.equal(sessionAllowsMcp({ ...base, mcpAllowed: false }), false);
  assert.equal(sessionAllowsMcp({ ...base, status: 'signedOut' }), false);
  assert.equal(sessionAllowsMcp({ ...base, scope: null }), false, 'unknown grant');
  assert.equal(sessionAllowsMcp({ ...base, scope: 'nuria:read helpdesk:write' }), false, 'broader grant');
  assert.equal(sessionAllowsMcp({ ...base, scope: 'nuria:read helpdesk:write', scopeAccepted: true }), true);
  assert.equal(sessionAllowsMcp(null), false);
});

test('review polish: consent card keyboard, focus after re-sign-in, stable avatar, quiet exchange, steady copy button', () => {
  // The MCP card: Esc = "Agora não" and Tab stays in the card, from a window
  // capture handler (a shell or terminal handler cannot take the key first).
  assert.match(bits, /window\.addEventListener\('keydown', onKey, true\)/);
  assert.match(bits, /e\.key === 'Escape'[\s\S]{0,200}chooseRef\.current\('none'\)/);
  assert.match(bits, /if \(e\.key !== 'Tab'\) return;[\s\S]{0,400}items\[next\]\.focus\(\)/);
  // The re-sign-in dialog: the "Entrar de novo" trigger is gone after a
  // sign-in, so focus goes to the account button (or main), never the body.
  assert.match(dialogs, /before\?\.isConnected[\s\S]{0,200}\[data-nuria-avatar\][\s\S]{0,120}main, \[role="main"\]/);
  // The avatar keeps the last initial while expired instead of turning into "N".
  assert.match(bits, /if \(ch\) \{ lastInitial = ch\.toLocaleUpperCase\(\); return lastInitial; \}/);
  assert.match(bits, /state\.reason === 'expired' && lastInitial\) return lastInitial;/);
  // "Finalizando…": only the status line, no disabled button or stale hint.
  assert.match(panel, /\{!waiting && phase !== 'exchanging' && \(\n\s*<button/);
  assert.match(door, /state\.phase !== 'waiting' && state\.phase !== 'exchanging' && <p className="nuria-hint">/);
  // "Copiar link" ↔ "Link copiado.": one width.
  assert.match(panel, /nuria-btn--copy/);
  assert.match(css, /\.nuria-btn--copy \{ min-width: 9\.5em;/);
  // The door's ground is the splash's (#1A1A1A) and its mark starts near the splash's.
  assert.match(css, /calc\(50vh - 150px\)/);
  assert.match(css.slice(css.indexOf('.nuria-door {')), /var\(--cth-cream-100\);/);
  // Language picker first in the DOM (Shift+Tab from the focused primary button reaches it).
  assert.ok(door.indexOf('data-nuria-language') < door.indexOf('<NuriaSignInPanel'), 'the picker precedes the card');
});

test('"Sair": a short question as the message, the consequences and notes as detail', () => {
  const host = R('src/main/nuriaAuthHost.ts');
  assert.match(host, /const detail = \[w\.signOutDetail, w\.signOutBrowserNote,/);
  assert.match(host, /message: w\.signOutConfirm, detail/);
  for (const l of ['pt-BR', 'en', 'es']) {
    const a = JSON.parse(R(`src/renderer/src/i18n/locales/${l}.json`)).nuriaAuth.account;
    assert.ok(a.signOutConfirm.length < 45 && a.signOutConfirm.endsWith('?'), `${l}: ${a.signOutConfirm}`);
    assert.equal(typeof a.signOutDetail, 'string');
  }
  assert.equal(JSON.parse(R('src/renderer/src/i18n/locales/pt-BR.json')).nuriaAuth.account.signOutConfirm, 'Sair da conta Nuria?');
});

test('dev print mode also writes the authorize line to userData (a relaunch loses stdout); never when packaged', () => {
  const host = R('src/main/nuriaAuthHost.ts');
  assert.match(host, /print: \(line\) => \{\n\s*console\.info\(line\);\n\s*if \(app\.isPackaged\) return;\n\s*try \{ appendFileSync\(join\(app\.getPath\('userData'\), 'nuria-dev-authorize\.txt'\)/);
});
