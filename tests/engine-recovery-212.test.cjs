'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');

const root = path.join(__dirname, '..');
const runner = path.join(root, 'bin/devflow-run');
const src = fs.readFileSync(path.join(root, 'workflows/next-task-engine.js'), 'utf8').replace(/^export /m, '');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const engine = new AsyncFunction('args', 'agent', 'phase', 'log', 'parallel', src);

const claimId = 'lane-212';
const ownClaim = { claimId, commentId: 2, createdAt: '2026-11-30T12:00:01Z', author: 'agent' };
const a = 'a'.repeat(40);
const b = 'b'.repeat(40);
const httpBody = '## Test cases\n\n| ID | Level | Case |\n| --- | --- | --- |\n| T1 | http | GET /health returns 200 |';
const finding = { severity: 'critical', file: 'src.js', line: 1, problem: 'Missing condition', fix: 'Add condition' };
const issue = (number, extra = {}) => ({ number, title: 'Task ' + number, labels: ['risk:low'], body: '', dependsOn: [], parents: [], ...extra });
const parent = (number, extra = {}) => ({ issue: number, prNumber: number + 100, branch: 'feat/parent-' + number, inRun: false, headRepo: 'o/r', risk: 'low', ...extra });
const resumed = { resumeBranch: 'feat/7-original', resumePrNumber: 47 };
const pass = { issueRead: true, verdict: 'pass', findings: [] };
const changes = { ...pass, verdict: 'changes', findings: [finding] };
const implementation = { status: 'done', summary: 'Update behavior', filesChanged: ['src.js'], commits: [], assumptions: [], outOfScope: [], questions: [], specRead: 'none' };

async function run({ issues = [issue(7)], config = {}, chain = false, replies = {} } = {}) {
  const calls = [];
  const unexpected = [];
  const errors = [];
  const defaults = {
    'select issues': { issues, skipped: [] },
    claim: ({ task }) => ({ taken: false, labels: task.labels, claims: [ownClaim], lastBlockedAt: null }),
    branch: ({ number, task }) => ({ ok: true, branch: task.resumeBranch || 'feat/' + number + '-task', head: a }),
    plan: { status: 'ready', plan: 'Update behavior', qaFiles: [], devFiles: ['src.js'], questions: [], acceptanceCriteria: 0 },
    implement: implementation,
    check: () => checkResult([{ name: 'test', run: 'make test' }], 0),
    fix: implementation,
    'changed-files': { files: ['src.js'] },
    scan: { scanned: true, hits: [], changedFiles: ['src.js'] },
    review: pass,
    'claim check': ({ task }) => ({ issueOpen: true, issueLabels: task.labels, claims: [ownClaim], lastBlockedAt: null, prState: 'open', prLabels: ['devflow'], prBase: 'trunk', carriedRisk: { risk: 'low' } }),
    ship: ({ number, task }) => ({ ok: true, prNumber: task.resumePrNumber || number + 100, url: 'pr/' + (task.resumePrNumber || number + 100) }),
    blocked: { ok: true },
    'release check': { claimPresent: false },
    'run error': { ok: true },
    retreat: { ok: true, stashed: true },
  };
  const agent = async (prompt, options) => {
    const [stage, suffix] = options.label.split(' #');
    const number = parseInt(suffix, 10);
    const call = { stage, number, prompt, options, task: issues.find((task) => task.number === number) };
    calls.push(call);
    if (!Object.hasOwn(replies, stage) && !Object.hasOwn(defaults, stage)) unexpected.push(options.label);
    const reply = Object.hasOwn(replies, stage) ? replies[stage] : defaults[stage];
    try {
      return typeof reply === 'function' ? await reply(call) : reply;
    } catch (error) {
      if (error !== readFailure) errors.push(error);
      throw error;
    }
  };
  const args = {
    config: {
      github: { owner: 'o', repo: 'r', remote: 'upstream' },
      baseBranch: 'trunk',
      checks: [{ name: 'test', run: 'make test' }],
      ...config,
    },
    issues: issues.map(({ number }) => number), limit: issues.length, startBranch: '', isolated: true, chain,
    claimId, pluginRoot: root,
  };
  const report = await engine(args, agent, () => {}, () => {}, (tasks) => Promise.all(tasks.map((task) => task())));
  assert.deepEqual(errors, [], 'unexpected fixture errors in the agent');
  assert.deepEqual(unexpected, [], 'unexpected agent labels');
  return { report, calls, stage: (name) => calls.filter((call) => call.stage === name) };
}

const positions = ({ prompt }) => /--only['"]? ['"]?(\d+(?:,\d+)*)/.exec(prompt)?.[1].split(',').map(Number);
const checkResult = (checks, failure, outputTail = '', head = a) => ({
  ok: true, passed: failure === 0, head,
  checks: checks.map(({ name, run }, index) => ({ name, command: run, exitCode: index + 1 === failure ? 1 : 0, timedOut: false,
    durationMs: 1, outputTail: index + 1 === failure ? outputTail : '' })),
});
const payload = ({ prompt }) => JSON.parse(prompt.split("<<'DEVFLOW_PR_JSON'\n")[1].split('\nDEVFLOW_PR_JSON')[0]);

test('EN-T1 rebuilds before retrying a failed check, even with duplicate names', async () => {
  const checks = [{ name: 'test', run: 'build' }, { name: 'test', run: 'test artifact' }, { name: 'end', run: 'check other' }];
  const attempts = [];
  let source = 'old';
  let artifact;
  const result = await run({ config: { checks }, replies: {
    check(call) {
      const selected = positions(call) || [1, 2, 3];
      attempts.push(selected);
      const failures = selected.map((pos) => {
        if (pos === 1) artifact = source;
        return pos === 2 && artifact !== 'fixed';
      });
      return checkResult(selected.map((pos) => checks[pos - 1]), failures.indexOf(true) + 1, 'artifact is stale');
    },
    fix() { source = 'fixed'; return implementation; },
  } });
  assert.deepEqual(attempts, [[1, 2, 3], [1, 2], [3]]);
  assert.equal(result.report[0].status, 'pr', result.report[0].reason);
});

test('EN-T2 routes assertion text to Fix and explicit runner requirements to Block', async () => {
  const outputs = ['Assertion failed. Expected "Access denied"', 'Expected EACCES, got ENOENT', 'Assertion: missing credentials message'];
  const results = [];
  for (const output of outputs) {
    let checks = 0;
    results.push(await run({ replies: {
      check: () => checkResult([{ name: 'test', run: 'make test' }], checks++ ? 0 : 1, output),
    } }));
  }
  const permission = await run({ replies: {
    check: { ok: false, error: 'Could not launch check shell', requirement: { code: 'EACCES', detail: 'Check shell cannot execute' } },
  } });
  for (const [index, result] of results.entries()) {
    assert.equal(result.stage('fix').length, 1, 'expected Fix for ' + outputs[index]);
    assert.ok(result.stage('fix')[0].prompt.includes(outputs[index]));
  }
  assert.equal(permission.stage('fix').length, 0);
  assert.match(permission.report[0].reason, /missing-requirement/);
  assert.match(permission.stage('blocked')[0].prompt, /Check shell cannot execute/);
});

function git(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trimEnd();
}

function command(cwd, ...args) {
  const result = spawnSync(process.execPath, [runner, ...args], { cwd, encoding: 'utf8' });
  assert.ifError(result.error);
  return JSON.parse(result.stdout);
}

function fixture(t) {
  const repo = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'devflow-212-')));
  t.after(() => fs.rmSync(repo, { recursive: true, force: true }));
  git(repo, 'init', '-b', 'trunk');
  git(repo, 'config', 'user.name', 'Test');
  git(repo, 'config', 'user.email', 'test@example.com');
  fs.mkdirSync(path.join(repo, '.claude'));
  fs.writeFileSync(path.join(repo, '.claude/devflow.json'), '{"baseBranch":"trunk"}\n');
  fs.writeFileSync(path.join(repo, 'src.js'), 'base\n');
  git(repo, 'add', '.claude/devflow.json', 'src.js');
  git(repo, 'commit', '-m', 'base');
  return repo;
}

test('EN-T3 parks a recorded merge with a fully resolved index and leaves an unrelated merge intact', (t) => {
  const repo = fixture(t);
  const cwd = path.join(repo, 'work');
  git(repo, 'branch', 'incoming');
  git(repo, 'worktree', 'add', '-b', 'feat/7-task', cwd, 'trunk');
  const file = path.join(cwd, 'src.js');
  fs.writeFileSync(file, 'ours\n');
  git(cwd, 'commit', '-am', 'ours');
  git(repo, 'switch', 'incoming');
  fs.writeFileSync(path.join(repo, 'src.js'), 'theirs\n');
  git(repo, 'commit', '-am', 'theirs');
  git(repo, 'switch', 'trunk');

  const merge = command(cwd, 'merge', '--issue', '7', '--ref', 'incoming');
  if (merge.error?.startsWith('Usage:')) {
    // Exercise Park after the raw merge used by Integrate before this change.
    assert.equal(spawnSync('git', ['merge', '--no-edit', 'incoming'], { cwd }).status, 1);
  } else {
    assert.deepEqual(merge.conflicts, ['src.js']);
  }
  assert.match(git(cwd, 'rev-parse', 'MERGE_HEAD'), /^[0-9a-f]+$/);
  fs.writeFileSync(file, 'staged resolution\n');
  git(cwd, 'add', 'src.js');
  fs.writeFileSync(file, 'unstaged resolution\n');
  fs.writeFileSync(path.join(cwd, 'untracked'), 'saved untracked\n');
  const parked = command(cwd, 'park', '--issue', '7', '--stage', 'Setup');
  assert.equal(parked.ok, true, parked.error);
  assert.ok(parked.recoveryPath, 'Park must save the interrupted merge, including its index and resolution edits');
  assert.equal(fs.readFileSync(path.join(parked.recoveryPath, 'files', 'src.js'), 'utf8'), 'unstaged resolution\n');
  assert.equal(fs.readFileSync(path.join(parked.recoveryPath, 'files', 'untracked'), 'utf8'), 'saved untracked\n');
  const staged = execFileSync('git', ['show', ':src.js'], {
    cwd, encoding: 'utf8', env: { ...process.env, GIT_INDEX_FILE: path.join(parked.recoveryPath, 'index') },
  });
  assert.equal(staged, 'staged resolution\n');
  assert.equal(git(cwd, 'status', '--porcelain'), '');

  assert.equal(spawnSync('git', ['merge', '--no-edit', 'incoming'], { cwd }).status, 1);
  const refused = command(cwd, 'park', '--issue', '7', '--stage', 'Setup');
  assert.equal(refused.ok, false);
  assert.ok(refused.error.includes(cwd));
  assert.match(git(cwd, 'rev-parse', 'MERGE_HEAD'), /^[0-9a-f]+$/);
  git(cwd, 'merge', '--abort');

  assert.equal(command(cwd, 'merge', '--issue', '7', '--ref', 'incoming').conflicts.includes('src.js'), true);
  assert.equal(command(cwd, 'park', '--issue', '7', '--stage', 'Setup').ok, true, 'also park an unresolved index');
  assert.equal(spawnSync('git', ['rev-parse', '--verify', 'MERGE_HEAD'], { cwd }).status, 128);

  command(cwd, 'merge', '--issue', '7', '--ref', 'incoming');
  git(cwd, 'rm', '-f', 'src.js');
  fs.writeFileSync(file, 'untracked resolution at a staged deletion\n');
  const deleted = command(cwd, 'park', '--issue', '7', '--stage', 'Integrate');
  assert.equal(deleted.ok, true, deleted.error);
  assert.equal(fs.readFileSync(path.join(deleted.recoveryPath, 'files', 'src.js'), 'utf8'), 'untracked resolution at a staged deletion\n');
  assert.equal(fs.readFileSync(file, 'utf8'), 'ours\n');
  assert.equal(git(cwd, 'status', '--porcelain'), '');

  command(cwd, 'merge', '--issue', '7', '--ref', 'incoming');
  git(cwd, 'merge', '--abort');
  assert.equal(spawnSync('git', ['merge', '--no-edit', 'incoming'], { cwd }).status, 1);
  assert.equal(command(cwd, 'park', '--issue', '7', '--stage', 'Setup').ok, false, 'an external retry of the same target is unrelated');
  assert.match(git(cwd, 'rev-parse', 'MERGE_HEAD'), /^[0-9a-f]+$/);
});

test('EN-T4 rejects fork and unverified heads before Branch and reconsiders landed dependencies', async (t) => {
  const repo = fixture(t);
  git(repo, 'branch', 'feat/parent-3');
  git(repo, 'remote', 'add', 'upstream', repo);
  git(repo, 'fetch', 'upstream');
  assert.match(git(repo, 'rev-parse', '--verify', 'upstream/feat/parent-3'), /^[0-9a-f]+$/);
  const outcomes = [];
  for (const headRepo of ['fork/r', undefined, 'O/R']) {
    outcomes.push(await run({ issues: [issue(7, { dependsOn: [3], parents: [parent(3, { headRepo })] })] }));
  }
  const landed = await run({ issues: [issue(7, { dependsOn: [3] })] });
  for (const result of outcomes.slice(0, 2)) {
    assert.equal(result.stage('branch').length, 0, 'feat/parent-3 exists on upstream but is not a verified parent');
    assert.match(result.report[0].reason, /#3/);
  }
  assert.match(outcomes[2].stage('branch')[0].prompt, /upstream\/feat\/parent-3/);
  assert.equal(outcomes[2].report[0].status, 'pr');
  assert.equal(landed.report[0].status, 'pr');
});

test('EN-T5 retries the empty custom reviewer then uses the default for this and later rounds', async () => {
  let empty = 0;
  const result = await run({ replies: {
    review({ options }) {
      if (options.agentType) return empty++ ? undefined : null;
      return options.label.includes('round 1') ? changes : pass;
    },
  } });
  assert.deepEqual(result.stage('review').map(({ options }) => [options.label, options.agentType]), [
    ['review #7 (round 1)', 'devflow:reviewer'], ['review #7 (round 1)', 'devflow:reviewer'],
    ['review #7 (round 1)', undefined], ['review #7 (round 2)', undefined],
  ]);
  assert.equal(result.report[0].status, 'pr');
});

test('EN-T6 carries implicit and inherited risk, checks extra closures, and permits an all-low stack', async () => {
  const lane = await run({ chain: true, issues: [issue(6, { labels: ['risk:high'] }), issue(7), issue(8)] });
  const low = await run({ chain: true, issues: [issue(6), issue(7)] });
  const extra = await run({ issues: [issue(7, { body: 'Epic: #9' })], replies: {
    implement: { ...implementation, specRead: 'epic #9', epicRead: true },
    review: { ...pass, epicRead: true },
    'claim check': { issueOpen: true, issueLabels: ['risk:low'], claims: [ownClaim], lastBlockedAt: null,
      additionalCloses: [{ number: 12, labels: [] }] },
  } });
  const retained = await run({ issues: [issue(7, resumed)], replies: {
    'claim check': { issueOpen: true, issueLabels: ['risk:low'], claims: [ownClaim], lastBlockedAt: null, prState: 'open', prLabels: ['devflow', 'risk:high', 'risk:low'] },
  } });
  assert.deepEqual(lane.report.map(({ risk }) => risk), ['high', 'high', 'high']);
  assert.match(payload(lane.stage('ship')[2]).riskLine, /#6/);
  assert.match(lane.stage('ship')[1].prompt, /Remove "risk:low" from the PR/);
  assert.deepEqual(low.report.map(({ risk }) => risk), ['low', 'low']);
  assert.equal(extra.report[0].risk, 'high');
  assert.deepEqual(payload(extra.stage('ship')[0]).closes, [7, 12]);
  assert.match(payload(extra.stage('ship')[0]).riskLine, /#12/);
  assert.equal(retained.report[0].risk, 'high');
  assert.match(payload(retained.stage('ship')[0]).riskLine, /#47/);
  const refreshed = await run({ replies: {
    'claim check': { issueOpen: true, issueLabels: ['risk:high'], claims: [ownClaim], lastBlockedAt: null },
  } });
  assert.equal(refreshed.report[0].risk, 'high');
  assert.match(payload(refreshed.stage('ship')[0]).riskLine, /issue #7 has risk:high/);
});

test('EN-T7 carries the exact resumed PR number to Ship and keeps labels untouched before Ship', async () => {
  const result = await run({ issues: [issue(7, resumed)], replies: {
    ship: { ok: true, prNumber: 47, url: 'pr/47', reused: true },
  } });
  assert.equal(result.report[0].prNumber, 47);
  assert.match(result.stage('branch')[0].prompt, /feat\/7-original/);
  assert.match(result.stage('claim check')[0].prompt, /PR #47|pull request #47/i);
  assert.match(result.stage('ship')[0].prompt, /PR #47|pull request #47/i);
  assert.deepEqual(result.calls.slice(0, -1).map(({ stage }) => stage),
    ['select issues', 'claim', 'branch', 'implement', 'check', 'scan', 'review', 'claim check']);
  assert.match(result.stage('claim check')[0].prompt, /Make no changes/);
});

test('EN-T8 stops a resumed run when the original PR merged or the issue closed', async () => {
  for (const state of [{ issueOpen: true, prState: 'merged' }, { issueOpen: false, prState: 'open' }]) {
    const result = await run({ issues: [issue(7, resumed)], replies: {
      'claim check': { ...state, issueLabels: ['risk:low'], claims: [ownClaim], lastBlockedAt: null },
    } });
    assert.equal(result.stage('ship').length, 0, 'never push or open a replacement');
    assert.equal(result.stage('retreat').length, 0, 'no cleanup that changes issue state');
    assert.equal(result.stage('blocked').length, 0);
    assert.equal(result.report[0].status, 'skipped');
    assert.match(result.report[0].reason, /closed|merged/);
  }
});

test('EN-T9 uses a saved parent-only baseline or the configured base for both Scan and Review on resume', async (t) => {
  const repo = fixture(t);
  const base = git(repo, 'rev-parse', 'HEAD');
  git(repo, 'update-ref', 'refs/remotes/upstream/trunk', base);
  for (const number of [3, 4]) {
    git(repo, 'switch', '-c', 'feat/parent-' + number, 'trunk');
    fs.writeFileSync(path.join(repo, 'parent-' + number), 'parent\n');
    git(repo, 'add', 'parent-' + number);
    git(repo, 'commit', '-m', 'parent');
  }
  git(repo, 'switch', '-c', 'feat/7-task', 'feat/parent-3');
  git(repo, 'merge', '--no-edit', 'feat/parent-4');
  const baseline = git(repo, 'rev-parse', 'HEAD');
  const saved = command(repo, 'baseline', '--save', '--branch', 'feat/7-task');
  fs.writeFileSync(path.join(repo, 'src.js'), 'child\n');
  git(repo, 'commit', '-am', 'feat(#7): child');
  const child = git(repo, 'rev-parse', 'HEAD');
  const unrelated = git(repo, 'commit-tree', 'HEAD^{tree}', '-m', 'unrelated baseline');
  git(repo, 'remote', 'add', 'upstream', repo);

  const seen = [];
  for (const savedRef of [baseline, unrelated, null]) {
    const ref = 'refs/devflow/integration/feat/7-task';
    if (savedRef === null) git(repo, 'update-ref', '-d', ref);
    else git(repo, 'update-ref', ref, savedRef);
    const branch = command(repo, 'branch', '--issue', '7', '--name', 'feat/7-task', '--from', 'upstream/trunk', '--remote', 'upstream');
    const result = await run({ issues: [issue(7, { dependsOn: [3, 4], parents: [parent(3), parent(4)] })], replies: {
      branch: { ...branch, resumed: true },
      integrate: { ok: true, integrationSha: child, merged: [] },
    } });
    const scan = /bin\/devflow-scan" (\S+)/.exec(result.stage('scan')[0].prompt)[1];
    const review = /git diff (\S+)\.\.\.HEAD/.exec(result.stage('review')[0].prompt)[1];
    seen.push([scan, review]);
    for (const ref of [scan, review]) assert.match(git(repo, 'diff', '--name-only', ref + '...HEAD'), /src\.js/);
  }
  assert.equal(saved.baselineSha, baseline);
  assert.deepEqual(seen, [[baseline, baseline], ['upstream/trunk', 'upstream/trunk'], ['upstream/trunk', 'upstream/trunk']]);
});

const readFailure = new Error('GitHub read timed out');

test('EN-T10 parks locally on an uncertain read and skips released and superseded claims', async () => {
  const another = { ...ownClaim, claimId: 'other-lane', commentId: 1 };
  const replies = [
    () => { throw readFailure; },
    { claimPresent: true },
    { issueOpen: true, issueLabels: ['risk:low'], claims: [ownClaim, { ...another, createdAt: '' }], lastBlockedAt: null },
    { issueOpen: true, issueLabels: ['risk:low'], claims: [], lastBlockedAt: null },
    { issueOpen: true, issueLabels: ['risk:low'], claims: [ownClaim, another], lastBlockedAt: null },
  ];
  const results = [];
  for (const reply of replies) results.push(await run({ replies: { 'claim check': reply } }));
  for (const result of results) {
    assert.equal(result.stage('ship').length, 0);
    assert.equal(result.stage('blocked').length, 0);
    assert.equal(result.report[0].status, 'skipped');
  }
  for (const result of results.slice(0, 3)) {
    assert.match(result.report[0].reason, /Ship/);
    const park = result.stage('retreat')[0].prompt;
    assert.match(park, /park --issue 7 --stage Ship/);
    assert.doesNotMatch(park, /git push|issue_write|update_issue_comment|agent:ready/);
  }
  assert.match(results[3].report[0].reason, /claim released/);
  assert.match(results[4].report[0].reason, /other-lane/);

  let reads = 0;
  const retry = await run({ replies: {
    'claim check': () => ({
      issueOpen: true, issueLabels: ['risk:low'], claims: reads++ ? [ownClaim, another] : [ownClaim], lastBlockedAt: null,
    }),
    ship: null,
  } });
  assert.equal(retry.stage('claim check').length, 2);
  assert.equal(retry.stage('ship').length, 1, 'a claim lost between attempts prevents the second Ship');
});

test('EN-T11 verifies the checked commit after review fixes and reuses evidence on no-op fixes', async () => {
  const results = [];
  for (const mode of ['changed', 'unavailable', 'noop']) {
    let head = a;
    const result = await run({ issues: [issue(7, { body: httpBody })], config: {
      verify: { modes: ['http'], devServer: { run: 'make serve', url: 'http://localhost:8080' } },
    }, replies: {
      check: () => checkResult([{ name: 'test', run: 'make test' }], 0, '', head),
      verify: () => head === b && mode === 'unavailable'
        ? { ran: false, mode: 'http', steps: [], notes: 'server unavailable at B', head }
        : { ran: true, mode: 'http', steps: [{ action: 'GET health', expected: '200', actual: '200 at ' + head[0], pass: true }], notes: '', head },
      review: ({ options }) => options.label.includes('round 1') ? changes : pass,
      fix() {
        if (mode !== 'noop') head = b;
        return implementation;
      },
    } });
    results.push(result);
  }
  const [changed, unavailable, noop] = results;
  assert.equal(changed.stage('verify').length, 2);
  assert.ok(changed.calls.indexOf(changed.stage('verify')[1]) < changed.calls.indexOf(changed.stage('review')[1]));
  assert.match(payload(changed.stage('ship')[0]).verification, /200 at b/);
  assert.doesNotMatch(payload(changed.stage('ship')[0]).verification, /200 at a/);
  assert.ok(changed.stage('ship')[0].prompt.includes('--head ' + b));
  assert.equal(unavailable.report[0].risk, 'high');
  assert.match(payload(unavailable.stage('ship')[0]).riskLine, /server unavailable at B/);
  assert.doesNotMatch(payload(unavailable.stage('ship')[0]).verification, /200 at a/);
  assert.equal(noop.stage('verify').length, 1);
  assert.match(payload(noop.stage('ship')[0]).verification, /200 at a/);
});

test('EN6 rechecks carried risk and keeps the original lane base when resuming alone', async () => {
  const base = 'feat/6-parent';
  for (const [carriedRisk, expected] of [
    [{ risk: 'high', source: 'parent issue #6 is risk:high' }, 'high'],
    [{ risk: 'low' }, 'low'],
    [undefined, 'high'],
  ]) {
    const result = await run({ issues: [issue(7, resumed)], replies: {
      'claim check': { issueOpen: true, issueLabels: ['risk:low'], claims: [ownClaim], lastBlockedAt: null,
        prState: 'open', prLabels: ['devflow', 'risk:low'], prBase: base, carriedRisk },
    } });
    assert.match(result.stage('select issues')[0].prompt, /resume.*PR base branch.*Stacked on/i);
    assert.match(result.stage('claim check')[0].prompt, /Stacked on.*carriedRisk/);
    const ship = result.stage('ship')[0];
    assert.match(ship.prompt, /intended base is feat\/6-parent/);
    assert.equal(result.report[0].risk, expected);
    if (expected === 'high') {
      assert.match(payload(ship).riskLine, carriedRisk ? /parent issue #6/ : /PR #47/);
      assert.match(ship.prompt, /Remove "risk:low" from the PR/);
    }
  }

  const integrated = await run({ issues: [issue(7, resumed)], replies: {
    'claim check': { issueOpen: true, issueLabels: ['risk:low'], claims: [ownClaim], lastBlockedAt: null,
      prState: 'open', prLabels: ['devflow', 'risk:low'], prBase: 'trunk',
      carriedRisk: { risk: 'high', source: 'recorded parent PR #46 has unknown issue risk' } },
  } });
  assert.equal(integrated.report[0].risk, 'high');
  assert.match(payload(integrated.stage('ship')[0]).riskLine, /PR #46/);
  assert.match(integrated.stage('ship')[0].prompt, /"merged into this branch at" or "integrated into this branch"[^\n]*keep every recorded parent/);

  const result = await run({
    issues: [issue(7, { dependsOn: [3], parents: [parent(3)] })],
    replies: { 'claim check': { issueOpen: true, issueLabels: ['risk:low'], claims: [ownClaim], lastBlockedAt: null,
      carriedRisk: { risk: 'high', source: 'parent issue #3 is now risk:high' } } },
  });
  assert.match(result.stage('claim check')[0].prompt, /PR #103/);
  assert.equal(result.report[0].risk, 'high');
  assert.match(payload(result.stage('ship')[0]).riskLine, /#3/);
});

test('EN6 emits the inherited stack metadata the gate reads on a later resume', async () => {
  const result = await run({
    issues: [issue(7, { dependsOn: [3, 4], parents: [parent(3), parent(4)] })],
    replies: { integrate: { ok: true, integrationSha: a, merged: [] } },
  });
  assert.match(payload(result.stage('ship')[0]).stackLine,
    /^Stacked on #103 \(feat\/parent-3\) and #104 \(feat\/parent-4\); merged into this branch at [a-f0-9]{40}\./);
});

test('EN1 requires passing evidence for every configured position and a valid checked SHA', async () => {
  const checks = [{ name: 'test', run: 'build' }, { name: 'test', run: 'test artifact' }];
  const result = checkResult(checks, 0);
  for (const check of [
    { ok: true, passed: true, head: a },
    { ...result, head: undefined },
    { ...result, head: 'HEAD' },
    { ...result, checks: result.checks.slice(0, 1) },
    { ...result, checks: result.checks.slice().reverse() },
    { ...result, checks: [{ ...result.checks[0], timedOut: undefined }, result.checks[1]] },
  ]) {
    const runResult = await run({ config: { checks }, replies: { check } });
    assert.equal(runResult.stage('ship').length, 0, JSON.stringify(check));
  }
  const good = await run({ config: { checks }, replies: { check: result } });
  assert.equal(good.report[0].status, 'pr');
  assert.match(good.stage('ship')[0].prompt, new RegExp('--head ' + a));
});

test('EN7 rechecks the original PR and issue before cleaning up a missing resumed branch', async () => {
  const open = { issueOpen: true, issueLabels: ['risk:low'], claims: [ownClaim], lastBlockedAt: null, prState: 'open', prLabels: [] };
  for (const state of [
    { ...open, prState: 'merged' },
    { ...open, issueOpen: false },
    { ...open, claims: [] },
    null,
    () => { throw readFailure; },
    open,
  ]) {
    const result = await run({ issues: [issue(7, resumed)], replies: {
      branch: { ok: false, error: 'Branch does not exist: feat/7-original' },
      'claim check': state,
    } });
    assert.match(result.stage('claim check')[0].prompt, /PR #47/);
    assert.equal(result.stage('ship').length, 0);
    assert.equal(result.stage('blocked').length, 0);
    assert.equal(result.stage('release check').length, state === open ? 1 : 0);
    if (state === null || typeof state === 'function') {
      assert.match(result.stage('retreat')[0].prompt, /park --issue 7 --stage Branch/);
      assert.doesNotMatch(result.stage('retreat')[0].prompt, /issue_write|agent:ready/);
    } else if (state !== open) {
      assert.equal(result.stage('retreat').length, 0);
    }
  }
});

test('EN3 Park identifies the invocation after a crash and rejects an unrelated merge after a stale start', (t) => {
  const cwd = fixture(t);
  git(cwd, 'branch', 'incoming');
  git(cwd, 'switch', 'incoming');
  fs.writeFileSync(path.join(cwd, 'src.js'), 'theirs\n');
  git(cwd, 'commit', '-am', 'theirs');
  git(cwd, 'switch', '-c', 'feat/7-task', 'trunk');
  fs.writeFileSync(path.join(cwd, 'src.js'), 'ours\n');
  git(cwd, 'commit', '-am', 'ours');

  const shim = fs.mkdtempSync(path.join(os.tmpdir(), 'devflow-git-shim-'));
  t.after(() => fs.rmSync(shim, { recursive: true, force: true }));
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  fs.writeFileSync(path.join(shim, 'git'), '#!/bin/sh\n' +
    'for arg do\n' +
    '  if [ "$arg" = merge ]; then\n' +
    '    if [ "$MERGE_MODE" = manual ]; then exec "$REAL_GIT" merge --no-edit incoming; fi\n' +
    '    if [ "$MERGE_MODE" = after ]; then "$REAL_GIT" "$@"; fi\n' +
    '    kill -KILL "$PPID"\n' +
    '    exit 1\n' +
    '  fi\n' +
    'done\n' +
    'exec "$REAL_GIT" "$@"\n', { mode: 0o755 });
  const runMerge = (mode) => spawnSync(process.execPath, [runner, 'merge', '--issue', '7', '--ref', 'incoming'], {
    cwd, encoding: 'utf8',
    env: { ...process.env, REAL_GIT: realGit, PATH: shim + path.delimiter + process.env.PATH, MERGE_MODE: mode },
  });

  const unowned = runMerge('manual');
  assert.equal(JSON.parse(unowned.stdout).ok, false, 'the runner cannot claim an active merge without its marker');
  assert.equal(command(cwd, 'park', '--issue', '7', '--stage', 'Setup').ok, false);
  git(cwd, 'merge', '--abort');

  assert.equal(runMerge('before').signal, 'SIGKILL');
  assert.equal(spawnSync('git', ['merge', '--no-edit', 'incoming'], { cwd }).status, 1);
  const parked = command(cwd, 'park', '--issue', '7', '--stage', 'Setup');
  assert.equal(parked.ok, false, 'a manual merge of the same target has no invocation proof');
  assert.match(git(cwd, 'rev-parse', 'MERGE_HEAD'), /^[0-9a-f]+$/);
  git(cwd, 'merge', '--abort');

  assert.equal(runMerge('after').signal, 'SIGKILL');
  assert.match(git(cwd, 'rev-parse', 'MERGE_HEAD'), /^[0-9a-f]+$/);
  fs.writeFileSync(path.join(cwd, 'src.js'), 'partial resolution\n');
  const recovered = command(cwd, 'park', '--issue', '7', '--stage', 'Setup');
  assert.equal(recovered.ok, true, recovered.error);
  assert.equal(fs.readFileSync(path.join(recovered.recoveryPath, 'files/src.js'), 'utf8'), 'partial resolution\n');
  assert.equal(git(cwd, 'status', '--porcelain'), '');
});
