'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(root, file), 'utf8');
const skill = (name) => read('skills/' + name + '/SKILL.md');
const section = (body, heading) => body.split(heading)[1]?.split(/^## /m)[0] || '';
const { planTick } = require('../bin/devflow-autopilot');
const now = '2026-11-26T12:00:00Z';
const closedPR = { number: 70, state: 'closed', merged: false };
const issue = (fields = {}) => ({
  number: 21, state: 'open', labels: ['agent:review'], hotspots: [], dependsOn: [],
  lastActivity: null, body: '', pr: closedPR, reopenedAt: null, ...fields,
});
const tick = (child, fields = {}) => planTick({
  now, baseBranch: 'integration', autoReady: 'off', maxLanes: 1,
  children: [child], unknownLanes: false, ...fields,
});

test('SA1.1 init and upgrade route both install modes to the deployed refs', () => {
  const init = skill('init');
  assert.match(section(init, '## 1. Read the repo'), /git ls-remote --symref <remote> HEAD/);
  const route = section(init, '## 5. Prepare the changes');
  assert.match(route, /<remote>\/<defaultBranch>[^\n]*workflows[^\n]*copy mode[^\n]*bootstrap[^\n]*baseBranch/i);
  assert.match(route, /<remote>\/<baseBranch>[^\n]*\.claude\/devflow\.json[^\n]*\.claude\/devflow\.schema\.json/i);
  assert.match(route, /branches match[^.]*one change set/i);
  assert.match(route, /project config PR first/i);
  const upgrade = section(init, '## Upgrade');
  assert.match(upgrade, /<remote>\/<defaultBranch>/);
  assert.match(upgrade, /<remote>\/<baseBranch>/);
  assert.match(upgrade, /step 5[^\n]*bootstrap/i);
  assert.match(upgrade, /keep[^\n]*install mode/);
  assert.match(upgrade, /keep the project's list/);
  assert.match(upgrade, /project config PR first/i);
  assert.match(upgrade, /one PR when the branches match/i);
  for (const file of runners) {
    assert.match(read(file), /ref: \$\{\{ github\.event\.repository\.default_branch \}\}/, file);
  }
});

test('SA1.2 doctor checks deployed main for old pins, stale copy and missing bootstrap', () => {
  const doctor = skill('doctor');
  const templates = doctor.split('2. **Templates.**')[1].split('3. **GitHub access.**')[0];
  assert.match(templates, /<remote>\/<defaultBranch>[^\n]*workflows/i);
  assert.match(templates, /pinned tag/);
  assert.match(templates, /\.github\/scripts\/devflow-merge-gate\.cjs/);
  assert.match(templates, /missing[^\n]*bootstrap/i);
  assert.match(templates, /<remote>\/<baseBranch>[^\n]*config[^\n]*schema/i);
  assert.match(templates, /report[^\n]*ref/i);
});

const template = 'skills/init/templates/github/';
const runners = ['.github/workflows/devflow-merge-gate.yml', template + 'workflows/devflow-merge-gate.yml'];
const callers = ['.github/workflows/devflow-merge-gate-caller.yml', template + 'callers/devflow-merge-gate.yml'];
const permissions = /Contents(?::|\s+and)?\s+(?:read\/write|RW)[\s\S]*?Pull requests:?\s+(?:read\/write|RW)[\s\S]*?Issues:?\s+(?:read\/write|RW)/i;

test('SA2.1 every gate-token instruction makes Issues RW mandatory and keeps the workflow reader', () => {
  for (const file of ['skills/init/SKILL.md', 'README.md', 'DESIGN.md', ...runners, ...callers]) {
    const text = read(file);
    const setup = text.split('\n').filter((line) => /DEVFLOW_GATE_TOKEN|^# (?:Contents|Pull requests|Issues|Actions)/.test(line)).join('\n');
    assert.match(setup, permissions, file);
    assert.doesNotMatch(text, /Issues(?::)? (?:read\/write|RW) for (?:epic )?auto-readying|For epic auto-readying, also grant/i, file);
    assert.match(text, /autoReady[^`\n]*`?\s*(?:off|`off`)|auto-ready (?:is )?off/i, file);
    assert.match(text, /Actions write (?:stays|remains) disabled/i, file);
  }
  for (const file of [...runners, ...callers]) {
    const text = read(file);
    assert.match(text, /^\s*checks: read$/m);
    assert.match(text, /^\s*statuses: read$/m);
  }
  for (const file of runners) {
    const text = read(file);
    assert.match(text.split('\n').find((line) => line.includes('::error::Secret')), permissions, file);
    assert.match(text, /DEVFLOW_CHECKS_TOKEN: \$\{\{ github\.token \}\}/);
    assert.match(text, /github-token: \$\{\{ secrets\.DEVFLOW_GATE_TOKEN \}\}/);
  }
});

test('SA3.1 Sync owns clean updates for high risk and untrusted decision labels', () => {
  const behind = section(skill('sync'), '## 2. Update when behind');
  assert.match(behind, /labels\.riskHigh[^\n]*takes precedence[^\n]*labels\.riskLow/i);
  assert.match(behind, /labels\.decisionsReview[^\n]*nextTask\.trustDecisions[^\n]*true/i);
  for (const key of ['mergeGate.enabled', 'mergeGate.dryRun', 'labels.devflow', 'labels.riskLow', 'baseBranch', 'labels.blocked']) {
    assert.ok(behind.includes(key), key);
  }
  assert.match(behind, /Sync updates every other clean, behind PR/i);
});

test('SA4.1 Sync reconciles a verified clean conflict separately from pushes and round limits', () => {
  const sync = skill('sync');
  const reconcile = section(sync, '## 1b. Reconcile gate conflict holds');
  assert.match(reconcile, /every targeted PR/i);
  assert.match(reconcile, /fresh[^\n]*mergeable[^\n]*true/i);
  assert.match(reconcile, /devflow-gate:conflict/);
  assert.match(reconcile, /remove[^\n]*labels\.blocked/i);
  assert.match(reconcile, /manual resolution[^\n]*interrupted/i);
  assert.match(reconcile, /round limit/i);
  assert.ok(sync.indexOf('## 1b.') < sync.indexOf('## 2. Update when behind'));
  assert.doesNotMatch(section(sync, '## 3. Conflicts'), /after a successful push remove/);
});

test('SA4.2 Sync preserves other holds, ambiguous legacy records and unknown mergeability', () => {
  const reconcile = section(skill('sync'), '## 1b. Reconcile gate conflict holds');
  assert.match(reconcile, /unknown mergeability[^\n]*retry/i);
  assert.match(reconcile, /legacy[^\n]*unambiguous/i);
  assert.match(reconcile, /latest[^\n]*label event[^\n]*actor/i);
  assert.match(reconcile, /preserve[^\n]*independent[^\n]*ambiguous/i);
  assert.match(reconcile, /devflow-questions/);
});

test('SA4 gate records label-event ownership without claiming a pre-existing issue block', async () => {
  const fixture = read('tests/merge-gate.test.cjs').split(/^test\(/m)[0];
  const { makePr, makeEnv, CONFIG, run } = new Function('require', fixture +
    '\nreturn { makePr, makeEnv, CONFIG, run };')(require);
  const env = makeEnv({
    prs: [makePr(1, { body: 'Closes #101 and fixes #102', mergeable: false, mergeable_state: 'dirty' })],
    issues: { 101: { state: 'open', labels: [{ name: 'agent:blocked' }] } },
  });
  const { issues } = env.github.rest;
  const events = new Map();
  const add = issues.addLabels;
  issues.addLabels = async (args) => {
    await add(args);
    events.set(args.issue_number, [
      { id: 1000 + args.issue_number, event: 'labeled', label: { name: args.labels[0] }, actor: { login: 'gate' } },
    ]);
  };
  issues.listEvents = async ({ issue_number }) => ({ data: events.get(issue_number) || [] });

  await run(env, CONFIG());
  assert.deepEqual(env.names('addLabels').map(([, args]) => args.issue_number), [1, 102]);
  const ownership = /<!-- devflow-gate:conflict-labels (.+) -->/.exec(env.comments[0].body);
  assert.ok(ownership, 'the gate records the exact label events that it created');
  assert.deepEqual(JSON.parse(ownership[1]), { label: 'agent:blocked', events: { 1: 1001, 102: 1102 } });
});

test('SA5.1 closed unmerged review work resets once and dispatches with auto-ready off', () => {
  assert.deepEqual(tick(issue()).reviewReset, [{ issue: 21, pr: 70 }]);
  const ready = tick(issue({ labels: ['agent:ready', 'risk:high'] }));
  assert.deepEqual(ready.reviewReset, []);
  assert.deepEqual(ready.dispatch, [{ issues: [21] }]);
  const replacement = { number: 71, state: 'open', merged: false, aheadBy: 1 };
  const merged = { number: 72, state: 'closed', merged: true, base: 'integration', mergedAt: now };
  for (const child of [
    issue({ prs: [closedPR, replacement] }), issue({ prs: [closedPR, merged] }),
    issue({ activeClaim: true }), issue({ labels: ['agent:review', 'agent:in-progress'] }),
    issue({ labels: ['agent:review', 'agent:blocked'] }),
    issue({ explicitHold: true }),
    issue({ labels: ['agent:review', 'needs-triage'] }), issue({ body: 'Ready: manual' }),
    issue({ body: '## Open questions\nWhat format?' }),
  ]) assert.deepEqual(tick(child).reviewReset, [], JSON.stringify(child));
  assert.deepEqual(tick(issue(), { activeIssues: [21] }).reviewReset, []);

  const reset = skill('autopilot').split('For each entry in `reviewReset`')[1]?.split('\n\n')[0] || '';
  assert.match(reset, /re-read[^.]*epic[^.]*issue[^.]*PRs/i);
  assert.match(reset, /devflow-review-reset pr=<n>/);
  assert.match(reset, /once[^.]*before[^.]*label/i);
  assert.match(reset, /replace[^.]*labels\.review[^.]*labels\.ready[^.]*preserv/i);
  assert.match(reset, /autoReady[^.]*off/i);
});

test('SA6.1 another epic does not pause orphan recovery but uncertainty does', () => {
  const stale = issue({ labels: ['agent:in-progress'], pr: null });
  const state = (unmatchedLanes, overrides = {}) => ({
    epic: 10, unknownLanes: undefined, unmatchedLanes, ...overrides,
    children: [stale, issue({ number: 22, labels: ['agent:ready'], pr: null })],
  });
  const other = [{ issues: [{ number: 31, epic: 30 }] }];
  const independent = tick(stale, state(other));
  assert.deepEqual(independent.orphaned, [21]);
  assert.deepEqual(independent.dispatch, [{ issues: [22] }]);
  for (const lanes of [
    [{ issues: [{ number: 21, epic: 10 }] }],
    [{ issues: [{ number: 31, epic: 30 }, { number: 21, epic: 10 }] }],
    [{ issues: [] }], [{ issues: [{ number: 31, epic: null }] }],
  ]) assert.deepEqual(tick(stale, state(lanes)).orphaned, []);
  assert.deepEqual(tick(stale, state(other, { unknownLanes: true })).orphaned, []);

  const autopilot = skill('autopilot');
  assert.match(autopilot, /unmatchedLanes[^\n]*session[^\n]*worktree[^\n]*claim/i);
  assert.match(autopilot, /orphaned[^\n]*re-read[^\n]*same[^\n]*lane scope/i);
});

test('SA7.1 isolated setup finds an idle worktree by branch ref and keeps its unpushed commit', (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'devflow-211-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, 'repo');
  const remote = path.join(dir, 'origin.git');
  const worktree = path.join(dir, 'lane-21-22');
  const git = (...args) => {
    const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  fs.mkdirSync(path.join(cwd, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(cwd, '.claude/devflow.json'), '{"baseBranch":"integration"}');
  git('init', '-b', 'integration');
  git('init', '--bare', remote);
  git('config', 'user.name', 'Devflow Test');
  git('config', 'user.email', 'devflow@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('add', '--', '.claude/devflow.json');
  git('commit', '-m', 'chore: add config');
  git('remote', 'add', 'origin', remote);
  git('push', 'origin', 'integration');
  git('worktree', 'add', '-b', 'fix/21-original-title', worktree);
  git('-C', worktree, 'commit', '--allow-empty', '-m', 'fix(#21): keep earlier work');
  const head = git('-C', worktree, 'rev-parse', 'HEAD');
  const run = path.join(root, 'bin/devflow-run');
  // Show the original Branch behavior on the baseline, where the lookup option does not exist.
  const locate = read('bin/devflow-run').includes('--locate') ? ['--locate'] : [];
  const args = ['branch', '--issue', '21', '--name', 'fix/21-new-title', '--from', 'origin/integration'];
  const invoke = (cwd, options) => {
    const result = spawnSync(process.execPath, [run, ...args, ...options], { cwd, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.ok(result.stdout, result.stderr);
    return JSON.parse(result.stdout);
  };
  const found = invoke(cwd, locate);
  assert.equal(found.ok, true, found.error);
  assert.equal(found.branch, 'fix/21-original-title');
  assert.equal(found.worktree, worktree);
  assert.equal(git('branch', '--show-current'), 'integration');

  fs.writeFileSync(path.join(worktree, 'unfinished.txt'), 'Keep this work too.\n');
  const parked = spawnSync(process.execPath, [run, 'park', '--issue', '21', '--stage', 'Setup'], {
    cwd: found.worktree, encoding: 'utf8',
  });
  assert.equal(parked.status, 0, parked.stderr || parked.stdout);
  assert.equal(JSON.parse(parked.stdout).stashed, true);
  assert.equal(git('-C', worktree, 'status', '--porcelain'), '');
  assert.equal(git('show', 'stash@{0}^3:unfinished.txt'), 'Keep this work too.');
  assert.equal(invoke(worktree, []).head, head);
  assert.equal(git('-C', worktree, 'rev-parse', 'HEAD'), head);

  const setup = section(skill('next-task'), '## 2b. Isolated mode');
  assert.match(setup, /branch --locate/);
  assert.match(setup, /working[^\n]*cwd[^\n]*defer/i);
  assert.match(setup, /ownership[^\n]*cannot be verified[^\n]*defer/i);
  assert.match(setup, /park --issue\s+\S+\s+--stage Setup/);
});

test('SA8.1 Autopilot closes only for a verified merge after the latest reopen into the configured base', () => {
  const reopenedAt = '2026-11-26T10:00:00Z';
  const old = { number: 70, state: 'closed', merged: true, base: 'integration', mergedAt: '2026-11-26T09:00:00Z' };
  const repair = { number: 71, state: 'open', merged: false, aheadBy: 1 };
  const repairing = tick(issue({ reopenedAt, pr: old, prs: [old, repair], labels: ['agent:ready'] }));
  assert.deepEqual(repairing.close, []);
  assert.deepEqual(repairing.dispatch, [{ issues: [21] }]);

  const merged = { ...old, number: 71, mergedAt: '2026-11-26T11:00:00Z' };
  assert.deepEqual(tick(issue({ reopenedAt, pr: merged })).close, [21]);
  assert.deepEqual(tick(issue({ reopenedAt: null, pr: old })).close, [21]);
  const readingHistory = tick(issue({ reopenedAt: undefined, pr: merged, labels: ['agent:ready'] }));
  assert.deepEqual(readingHistory.close, []);
  assert.deepEqual(readingHistory.dispatch, []);
  for (const child of [
    issue({ reopenedAt, pr: { ...merged, mergedAt: reopenedAt } }),
    issue({ reopenedAt, pr: { ...merged, base: 'main' } }),
    issue({ reopenedAt: undefined, pr: merged }),
    issue({ reopenedAt, pr: { ...merged, mergedAt: undefined } }),
  ]) assert.deepEqual(tick(child).close, []);

  const autopilot = skill('autopilot');
  assert.match(autopilot, /all pages[^\n]*reopened[^\n]*created_at/i);
  assert.match(autopilot, /close[^\n]*re-read[^\n]*issue[^\n]*pull_request_read[^\n]*history/i);
});

test('SA4 and SA8 can read all event pages when GitHub MCP has no issue history tool', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devflow-211-events-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const first = { event: 'labeled', id: 1, label: { name: 'agent:blocked' } };
  const later = { event: 'reopened', id: 2, created_at: now };
  fs.writeFileSync(path.join(dir, 'gh'), `#!${process.execPath}
    const args = process.argv.slice(2);
    if (args.join(' ') !== 'api --method GET --paginate --slurp repos/acme/shop/issues/21/events') process.exit(3);
    const first = ${JSON.stringify(first)};
    const later = ${JSON.stringify(later)};
    if (process.env.DEVFLOW_TEST_PARTIAL) {
      console.log(JSON.stringify([[first]]));
      process.exit(1);
    }
    console.log(JSON.stringify([[first], [later]]));
  `, { mode: 0o755 });
  const invoke = (extraEnv) => spawnSync(process.execPath, [
    path.join(root, 'bin/devflow-gh'), 'issue-events', '--repo', 'acme/shop', '--issue', '21',
  ], { env: { ...process.env, PATH: dir + path.delimiter + process.env.PATH, ...extraEnv }, encoding: 'utf8' });
  const complete = invoke();
  assert.equal(complete.status, 0, complete.stderr);
  assert.deepEqual(JSON.parse(complete.stdout), [first, later]);
  const partial = invoke({ DEVFLOW_TEST_PARTIAL: '1' });
  assert.equal(partial.status, 1);
  assert.equal(partial.stdout, '');
});

test('SA9.1 both Sync modes re-read every linked issue immediately before every head write', () => {
  const sync = skill('sync');
  const guard = section(sync, '## Head writes');
  assert.match(guard, /interactive and unattended/i);
  assert.match(guard, /immediately before[^\n]*every[^\n]*head write/i);
  assert.match(guard, /fresh[^\n]*all issues the PR closes/i);
  assert.match(guard, /labels\.inProgress[^\n]*defer[^\n]*issue number/i);
  assert.match(guard, /failed[^\n]*retry[^\n]*later pass/i);
  assert.match(section(sync, '## 2. Update when behind'), /head-write check[^\n]*update_pull_request_branch/i);
  assert.match(section(sync, '## 3. Conflicts'), /checks[^\n]*\n[^\n]*head-write check[^\n]*push/i);
  assert.match(section(sync, '## 4. Review'), /checks[^\n]*head-write check[^\n]*push/i);
});
