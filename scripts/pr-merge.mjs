#!/usr/bin/env node
/**
 * Merge gate: `npm run pr:merge -- --pr N --merge` (or --squash / --rebase).
 *
 * Merges a pull request only after checking it here:
 *   1. the PR is open, its base is a branch of this repo and GitHub says it
 *      merges cleanly;
 *   2. no check on it has failed or is still running;
 *   3. its head, merged onto its base in a throwaway worktree, typechecks
 *      and its focused tests run with no failure the base doesn't have.
 * Then it asks GitHub to merge. The head branch is kept (a stacked PR may
 * point at it).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const repo = resolve(new URL('..', import.meta.url).pathname);
const args = process.argv.slice(2);
const prIdx = args.indexOf('--pr');
const pr = prIdx >= 0 ? Number(args[prIdx + 1]) : NaN;
const method = ['--merge', '--squash', '--rebase'].filter((m) => args.includes(m));
if (!Number.isInteger(pr) || pr <= 0 || method.length !== 1) {
  console.error('usage: npm run pr:merge -- --pr N --merge|--squash|--rebase');
  process.exit(2);
}

const sh = (cmd, a, opts = {}) => execFileSync(cmd, a, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts });
const fail = (msg) => { console.error(`✖ gate: ${msg}`); process.exit(1); };
const step = (msg) => console.log(`• ${msg}`);

// 1. The PR itself.
const info = JSON.parse(sh('gh', ['pr', 'view', String(pr), '--json', 'state,baseRefName,headRefName,headRefOid,mergeable,isCrossRepository,title']));
step(`#${pr} "${info.title}" ${info.headRefName} → ${info.baseRefName}`);
if (info.state !== 'OPEN') fail(`PR is ${info.state}`);
if (info.isCrossRepository) fail('PR comes from a fork');
if (info.mergeable !== 'MERGEABLE') fail(`GitHub says mergeable=${info.mergeable}`);

// 2. Checks: none failed, none pending. A repo with no checks passes.
const checks = spawnSync('gh', ['pr', 'checks', String(pr), '--json', 'name,bucket'], { cwd: repo, encoding: 'utf8' });
if (checks.status === 0 && checks.stdout.trim()) {
  const bad = JSON.parse(checks.stdout).filter((c) => c.bucket === 'fail' || c.bucket === 'pending' || c.bucket === 'cancel');
  if (bad.length) fail(`checks not green: ${bad.map((c) => `${c.name}=${c.bucket}`).join(', ')}`);
  step('checks green');
} else {
  step('no CI checks on this PR');
}

// 3. Local verification of head merged onto base.
const prRef = `refs/pr-merge/${pr}`;
sh('git', ['fetch', '-q', 'origin', `+refs/heads/${info.baseRefName}:refs/remotes/origin/${info.baseRefName}`, `+pull/${pr}/head:${prRef}`]);
const fetchedHead = sh('git', ['rev-parse', prRef]).trim();
if (fetchedHead !== info.headRefOid) fail('fetched head does not match the PR head; retry');
const wt = mkdtempSync(join(tmpdir(), `pr-merge-${pr}-`));
const cleanup = () => {
  spawnSync('git', ['worktree', 'remove', '--force', wt], { cwd: repo });
  rmSync(wt, { recursive: true, force: true });
};
// fail() exits the process, which skips `finally`; this still removes the worktree.
process.on('exit', cleanup);
const failedTests = (dir) => {
  const r = spawnSync('node', ['--test', '--test-reporter=spec', '--test-timeout=120000', ...focused], {
    cwd: dir, encoding: 'utf8', timeout: 1_200_000, maxBuffer: 512 * 1024 * 1024
  });
  // --test-timeout: a test that hangs fails on its own instead of stalling the run.
  // A run cut short (time limit, output limit) would list too few failures
  // and make the comparison lie, so it stops the gate instead.
  if (r.error || r.signal) fail(`test run did not finish: ${r.error?.message ?? r.signal}`);
  if (!/^ℹ fail \d+/m.test(r.stdout || '')) fail('test run printed no summary');
  return new Set((r.stdout || '').split('\n').filter((l) => /^✖ /.test(l)).map((l) => l.replace(/ \([0-9.]+ms\)$/, '').trim()));
};
let focused = [];
try {
  sh('git', ['worktree', 'add', '-q', '--detach', wt, `origin/${info.baseRefName}`]);
  if (existsSync(join(repo, 'node_modules'))) symlinkSync(join(repo, 'node_modules'), join(wt, 'node_modules'));
  const listTests = () => sh('git', ['ls-files', 'test/*.test.cjs'], { cwd: wt }).split('\n').filter(Boolean);

  focused = listTests();
  step(`running ${focused.length} test files on base…`);
  const baseFails = failedTests(wt);

  const m = spawnSync('git', ['merge', '-q', '--no-edit', info.headRefOid], { cwd: wt, encoding: 'utf8' });
  if (m.status !== 0) fail(`head does not merge onto ${info.baseRefName} locally:\n${m.stdout}${m.stderr}`);

  step('typecheck…');
  const tc = spawnSync('npm', ['run', '-s', 'typecheck'], { cwd: wt, encoding: 'utf8' });
  if (tc.status !== 0) fail(`typecheck failed:\n${(tc.stdout + tc.stderr).split('\n').filter((l) => /error/.test(l)).slice(0, 10).join('\n')}`);

  focused = listTests();
  step(`running ${focused.length} test files on the merge…`);
  const newFails = [...failedTests(wt)].filter((t) => !baseFails.has(t));
  if (newFails.length) fail(`tests that pass on ${info.baseRefName} fail after the merge:\n${newFails.join('\n')}`);
  step(`no new test failures (base already fails ${baseFails.size})`);
} finally {
  cleanup();
}

// Merge, pinned to the head that was verified.
sh('gh', ['pr', 'merge', String(pr), method[0], '--match-head-commit', info.headRefOid], { stdio: 'inherit' });
console.log(`✓ #${pr} merged into ${info.baseRefName}`);
