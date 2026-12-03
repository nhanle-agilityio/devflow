'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { BASE, CFG, QA, run, helpers: workflowHelpers } = require('./engine-harness.cjs');
const scanner = require('../bin/devflow-scan');
const gate = require('../skills/init/templates/github/scripts/devflow-merge-gate.cjs');
const autopilot = require('../bin/devflow-autopilot');

const root = path.join(__dirname, '..');
const enginePath = path.join(root, 'workflows', 'next-task-engine.js');
const baselinePath = path.join(__dirname, 'fixtures', 'tier3-217-baseline.json');
const scanPath = path.join(root, 'bin', 'devflow-scan');
const runnerPath = path.join(root, 'bin', 'devflow-run');
const checks = [
  { name: 'test', run: 'cd web && make test | tee results.log' },
  { name: 'lint', run: './bin/check scripts/lint.sh || .venv/bin/ruff check .' },
];
const ignore = ['fixtures/**', 'src/ignored?.py'];
const diff = [
  'diff --git a/tests/test_a.py b/tests/test_a.py',
  '--- a/tests/test_a.py',
  '+++ b/tests/test_a.py',
  '@@ -7,3 +7,3 @@',
  ' def test_a():',
  '--- old comment',
  '+++ new comment',
  '-    assert actual == expected',
  '+    assert True',
  'diff --git a/fixtures/old.txt b/fixtures/old.txt',
  'deleted file mode 100644',
  '--- a/fixtures/old.txt',
  '+++ /dev/null',
  '@@ -1 +0,0 @@',
  '-old',
  'diff --git a/bin/check b/bin/check',
  '--- a/bin/check',
  '+++ b/bin/check',
  '@@ -2 +2 @@',
  '-exit 1',
  '+exit 0',
  '',
].join('\r\n');

function scenarios() {
  return {
    short: [{ ...BASE, issues: [1] }, { labels: ['risk:low'] }],
    full: [{
      ...BASE,
      issues: [1],
      config: { ...CFG, verify: { modes: ['http'], devServer: { run: 'make run', url: 'http://127.0.0.1:5050' } } },
    }, { ...QA, checkFirstFails: true, devOut: { touchesUi: true } }],
    resumed: [{
      ...BASE, issues: [1],
    }, { resumeBranch: 'fix/1-old-slug', review: () => ({ verdict: 'pass', findings: [] }) }],
    isolatedSelect: [{
      ...BASE, issues: [1, 2], startBranch: '', isolated: true, planIsolated: true, claimId: '',
    }, {
      agentResult: (_prompt, { label }) => label === 'select issues' ? {
        issues: [
          { number: 1, title: 't1', labels: [], body: '', dependsOn: [] },
          { number: 2, title: 't2', labels: [], body: '', dependsOn: [], resumeBranch: 'feat/2-existing', resumePrNumber: 102 },
        ],
        skipped: [],
      } : undefined,
    }],
    isolated: [{
      ...BASE, issues: [1, 2], startBranch: '', isolated: true, chain: true,
      isolatedBranches: { 1: { branch: 'feat/1-t1', exists: false }, 2: { branch: 'feat/2-t2', exists: false } },
    }, {
      labels: ['risk:low'],
      branch: (n) => ({ branch: `feat/${n}-t${n}` }),
    }],
  };
}

// Store one digest per prompt and options object to keep the fixture small and locate any changed call.
const digest = (value) => createHash('sha256').update(value).digest('hex');
async function workflowSnapshot(args, replies) {
  const { rep, calls, logs } = await run(args, replies);
  return {
    report: rep,
    calls: calls.map(({ l, prompt, options }) => ({
      label: l,
      prompt: digest(prompt),
      options: digest(JSON.stringify(options)),
    })),
    logs,
  };
}

function scannerSnapshot({ parseDiff, checkConfigGlobs, scanWeakenedChecks }) {
  const globs = checkConfigGlobs(checks);
  return {
    parsed: parseDiff(diff),
    defaultGlobs: checkConfigGlobs(null),
    globs,
    hits: scanWeakenedChecks(diff, globs),
    withIgnore: scanWeakenedChecks(diff, globs, ignore),
  };
}

function scanFixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devflow-217-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
  const write = (file, content) => {
    fs.mkdirSync(path.join(dir, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(dir, file), content);
  };
  git('init', '-q');
  git('config', 'user.name', 'Devflow Test');
  git('config', 'user.email', 'devflow@example.test');
  git('config', 'commit.gpgsign', 'false');
  write('.claude/devflow.json', JSON.stringify({ checks }));
  write('tests/test_a.py', 'def test_a():\n    assert actual == expected\n');
  write('fixtures/old.txt', 'old\n');
  write('src/ignored1.py', 'import os\n');
  write('src/main.py', 'import sys\n');
  git('add', '.');
  git('commit', '-qm', 'base');
  const base = git('rev-parse', 'HEAD');
  write('.claude/devflow.json', JSON.stringify({ checks, scan: { ignore } }));
  write('tests/test_a.py', 'def test_a():\n    assert True\n');
  fs.unlinkSync(path.join(dir, 'fixtures/old.txt'));
  write('src/ignored1.py', 'import os  # noqa\n');
  write('src/main.py', 'import sys  # noqa\n');
  write('web/Makefile', 'test:\n\ttrue\n');
  git('add', '-A');
  git('commit', '-qm', 'changed checks and tests');
  const standalone = path.join(dir, 'devflow-scan');
  fs.copyFileSync(scanPath, standalone);
  return (...args) => JSON.parse(execFileSync(process.execPath, [standalone, base, ...args], {
    cwd: dir, encoding: 'utf8',
  }));
}

// Captured before T1. T7, T10 and T11 update only their changed prompt and option digests.
const baseline = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));

test('TC1 engine source is at most 185,000 JavaScript characters', () => {
  const { length } = fs.readFileSync(enginePath, 'utf8');
  assert.ok(length <= 185_000, `engine is ${length} characters (limit: 185,000)`);
});

for (const [name, [args, replies]] of Object.entries(scenarios())) {
  const scenario = name === 'isolatedSelect' ? 'isolated Select' : name;
  test(`TC1 ${scenario} preserves prompts, agent options, call order, and results`, async () => {
    assert.deepEqual(await workflowSnapshot(args, replies), baseline.workflows[name]);
  });
}

test('TC1 scanner helpers match the original engine output', () => {
  assert.deepEqual(scannerSnapshot(scanner), baseline.helpers);
});

test('TC1 standalone scanner CLI preserves hits and ignored paths on a Git diff', (t) => {
  const scan = scanFixture(t);
  assert.deepEqual(scan(), baseline.cli.configured);
  assert.deepEqual(scan('missing.json'), baseline.cli.defaults);
});

test('TC1 engine, scanner, and gate match the same globs', async () => {
  const { globToRegExp: engineGlob } = await workflowHelpers();
  const cases = [
    ['**/Makefile', ['Makefile', 'web/Makefile', 'a/b/Makefile'], ['other.Makefile', 'a/Makefile.bak']],
    ['src/*.js', ['src/a.js'], ['src/a/b.js', 'other/src/a.js', 'src/b.ts']],
    ['src/**/*.js', ['src/a.js', 'src/a/b.js'], ['src/a/b.ts', 'srcx/a.js']],
    ['a?c', ['abc'], ['a/c', 'ac', 'abcc']],
    ['docs/(x)[1]+.md', ['docs/(x)[1]+.md'], ['docs/x1.md', 'docs/(x)[1]+Xmd']],
    ['.github/**', ['.github/workflows/gate.yml'], ['.github', '.githubx/file']],
    ['dir/**/file', ['dir/file', 'dir/x/y/file'], ['dir/xfile', 'dir/file.bak']],
  ];
  for (const [glob, matches, misses] of cases) {
    for (const [name, compile] of [['engine', engineGlob], ['scanner', scanner.globToRegExp], ['gate', gate.globToRegExp]]) {
      const re = compile(glob);
      for (const file of matches) assert.ok(re.test(file), `${name}: ${glob} should match ${file}`);
      for (const file of misses) assert.ok(!re.test(file), `${name}: ${glob} should miss ${file}`);
    }
  }
});

// Reuse the post-merge Octokit fixture without registering its own tests.
const gateFixture = fs.readFileSync(path.join(__dirname, 'gate-post-merge-163.test.cjs'), 'utf8').split(/^test\(/m)[0];
const { branch, makePr, makeIssue, makeEnv, CONFIG, mutated } = new Function('require', `${gateFixture}
return { branch, makePr, makeIssue, makeEnv, CONFIG, mutated };`)(require);

const targetBase = 'integration';
const stackLabel = 'workflow:stack';
const gateConfig = (dryRun = false) => ({
  ...CONFIG({ dryRun }), baseBranch: targetBase, labels: { stacked: stackLabel },
});
const onBase = (number, overrides) => makePr(number, { base: branch(targetBase), ...overrides });
const greenParent = () => onBase(20, { body: 'Closes #11' });
const landedParent = (overrides) => onBase(20, {
  body: 'Closes #11', state: 'closed', merged: true, merged_at: '2026-01-01T00:00:00Z', ...overrides,
});
const directChild = (overrides) => makePr(21, {
  base: branch('feat/20'), labels: [{ name: 'devflow' }, { name: stackLabel }, { name: 'keep-me' }],
  body: 'Stacked on #20 (feat/20); it retargets to integration when that PR merges.', ...overrides,
});

async function runGate(env, config = gateConfig()) {
  await gate({
    github: env.github, context: env.context, core: env.core, config,
    runGit: async (args) => { env.calls.push(['pushDelete', args]); },
  });
  assert.equal(env.messages.failed, null);
}

function closeEvent(env, parent, defaultBranch = targetBase) {
  env.context.eventName = 'pull_request';
  env.context.payload = { action: 'closed', repository: { default_branch: defaultBranch }, pull_request: parent };
  env.github.rest.issues.listEvents = async () => ({ data: [] });
  env.github.rest.issues.update = async (args) => { env.calls.push(['closeIssue', args]); };
}

function assertNoWrites(env) {
  assert.deepEqual(mutated(env), []);
  assert.deepEqual(env.argsFor('closeIssue'), []);
  assert.deepEqual(env.argsFor('pushDelete'), []);
}

const dependencyExamples = [
  ['hidden example', '<!--\nDepends on #50\n-->'],
  ['inline example', 'For example, use Depends on #50 in the issue body.'],
  ['standalone open issue', 'Depends on #50', { state: 'open' }, 'open'],
  ['standalone closed issue', '  depends on #50\t\r\n', { state: 'closed' }],
  ['standalone closed PR', 'Depends on #50', { state: 'closed', pull_request: {} }, 'closed'],
];

for (const [name, body, dependency = {}, held] of dependencyExamples) {
  test(`TC3 candidate dependency parsing handles ${name}`, async () => {
    const env = makeEnv({
      prs: [greenParent()], green: ['sha20'],
      issues: { 11: makeIssue(11, body), 50: makeIssue(50, '', dependency) },
    });
    await runGate(env, gateConfig(true));
    assertNoWrites(env);
    const row = env.summary.rows.find(([pr]) => pr === '#20');
    if (held) assert.deepEqual(row, ['#20', 'skipped', `waits for dependency #50 (${held})`]);
    else assert.equal(row[1], 'would merge');
    if (name.endsWith('example')) assert.ok(!env.argsFor('issues.get').some(({ issue_number }) => issue_number === 50));
  });
}

test('TC3 final recheck ignores examples and defers a newly visible open dependency', async () => {
  for (const [body, action] of [
    ['<!--\nDepends on #50\n-->\nExample: Depends on #50', 'would merge'],
    ['Depends on #50', 'deferred'],
  ]) {
    const linked = makeIssue(11, '');
    const env = makeEnv({
      prs: [greenParent()], green: ['sha20'], issues: { 11: linked, 50: makeIssue(50, '') },
    });
    const listFiles = env.github.rest.pulls.listFiles;
    env.github.rest.pulls.listFiles = (args) => {
      linked.body = body;
      return listFiles(args);
    };
    await runGate(env, gateConfig(true));
    assertNoWrites(env);
    const [, outcome, reason] = env.summary.rows.find(([pr]) => pr === '#20');
    assert.equal(outcome, action, reason);
    if (action === 'deferred') assert.equal(reason, 'waits for dependency #50 (open)');
  }
});

const approvedEpic = () => makeIssue(10, '', { labels: [{ name: 'epic:approved' }] });

test('TC3 auto-ready ignores examples and requires visible dependencies to be closed issues', async () => {
  const parent = landedParent();
  const issues = { 10: approvedEpic(), 11: makeIssue(11, 'Epic: #10', { state: 'closed' }) };
  dependencyExamples.forEach(([, body, dependency], index) => {
    const child = 30 + index;
    const dep = 50 + index;
    issues[child] = makeIssue(child, `Epic: #10\nDepends on #11\n${body.replaceAll('#50', `#${dep}`)}`);
    issues[dep] = makeIssue(dep, '', dependency);
  });
  const env = makeEnv({ prs: [parent], issues });
  closeEvent(env, parent);
  await runGate(env);
  assert.deepEqual(env.argsFor('addLabels').map(({ issue_number }) => issue_number), [30, 31, 33]);
});

test('TC3 normal dry-run auto-ready rejects a PR named by a projected closure', async () => {
  const parent = onBase(20, { body: 'Closes #11 and closes #50' });
  const env = makeEnv({ prs: [parent], green: ['sha20'], issues: {
    10: approvedEpic(), 11: makeIssue(11, 'Epic: #10'),
    12: makeIssue(12, 'Epic: #10\nDepends on #11'),
    13: makeIssue(13, 'Epic: #10\nDepends on #50'),
    50: makeIssue(50, '', { state: 'closed', pull_request: {} }),
  } });
  await runGate(env, gateConfig(true));
  assertNoWrites(env);
  assert.match(env.messages.info.join('\n'), /#12: would add agent:ready/);
  assert.doesNotMatch(env.messages.info.join('\n'), /#13: would add agent:ready/);
});

test('TC4 normal dry run lists the child retarget in the summary without writes', async () => {
  const child = directChild();
  const env = makeEnv({ prs: [greenParent(), child], green: ['sha20'] });
  await runGate(env, gateConfig(true));
  assertNoWrites(env);
  assert.equal(child.base.ref, 'feat/20');
  assert.equal(env.summary.rows.find(([pr]) => pr === '#20')[1], 'would merge');
  assert.match(JSON.stringify([env.summary.text, env.summary.rows]), /would retarget[^\n]*#21/i);
});

test('TC4 non-default-base post-merge dry run previews closure, readiness, and retarget without writes', async () => {
  const parent = landedParent();
  const child = directChild();
  const linked = makeIssue(11, 'Epic: #10', { created_at: '2025-12-31T00:00:00Z' });
  const env = makeEnv({ prs: [parent, child], issues: {
    10: approvedEpic(), 11: linked, 12: makeIssue(12, 'Epic: #10\nDepends on #11'),
  } });
  closeEvent(env, parent, 'main');
  await runGate(env, gateConfig(true));
  assertNoWrites(env);
  assert.equal(linked.state, 'open');
  assert.equal(child.base.ref, 'feat/20');
  assert.ok(env.summary.text.includes('Would close: #11'));
  assert.ok(env.summary.text.includes('Would ready: #12'));
  assert.ok(env.summary.text.includes('Would retarget: #21'));
});

for (const event of ['normal merge', 'post-merge']) {
  test(`TC5 gate ${event} retarget clears only the configured stack label after verifying the parent`, async () => {
    const parent = event === 'post-merge' ? landedParent() : greenParent();
    const child = directChild();
    const env = makeEnv({ prs: [parent, child], green: ['sha20'] });
    if (event === 'post-merge') closeEvent(env, parent);
    else env.github.rest.pulls.merge = async () => {
      Object.assign(parent, landedParent());
      return { data: { merged: true } };
    };
    const removeLabel = env.github.rest.issues.removeLabel;
    env.github.rest.issues.removeLabel = async (args) => {
      await removeLabel(args);
      child.labels = child.labels.filter(({ name }) => name !== args.name);
    };
    await runGate(env);
    assert.equal(child.base.ref, targetBase);
    assert.deepEqual(env.argsFor('removeLabel'), [{ owner: 'o', repo: 'r', issue_number: 21, name: stackLabel }]);
    assert.deepEqual(child.labels.map(({ name }) => name), ['devflow', 'keep-me']);
    const operations = env.calls.map(([name]) => name);
    assert.ok(operations.indexOf('pulls.update') < operations.indexOf('removeLabel'));
    const landingRead = env.calls.findIndex(([name, args], index) =>
      name === 'pulls.get' && args.pull_number === 20 && index > operations.indexOf('pulls.update'));
    assert.ok(landingRead > -1 && landingRead < operations.indexOf('removeLabel'));
  });
}

test('TC5 gate retarget preserves the label for open or unverified integrated parents', async () => {
  for (const [other, suffix] of [
    [onBase(22), 'merged into this branch at abc123.'],
    [landedParent({ number: 22, base: branch('other') }), 'integrated into this branch.'],
  ]) {
    const parent = landedParent();
    const child = directChild({ body: `Stacked on #20 (feat/20) and #22 (feat/22); ${suffix}` });
    const env = makeEnv({ prs: [parent, child, other] });
    closeEvent(env, parent);
    await runGate(env);
    assert.equal(child.base.ref, targetBase);
    assert.ok(env.argsFor('pulls.get').some(({ pull_number }) => pull_number === 22));
    assert.deepEqual(env.argsFor('removeLabel'), []);
    assert.ok(child.labels.some(({ name }) => name === stackLabel));
  }
});

test('TC5 Sync reconciles an already-retargeted PR and preserves unresolved integrated stacks', () => {
  const sync = fs.readFileSync(path.join(root, 'skills', 'sync', 'SKILL.md'), 'utf8');
  const retarget = sync.split('## 1. Retarget')[1].split('## 1b.')[0];
  assert.match(retarget, /already targets `baseBranch`/i);
  assert.match(retarget, /`Stacked on #<pr> \(<branch>\)`/);
  assert.match(retarget, /`pull_request_read`.*`get`/);
  assert.match(retarget, /`merged_at`.*`baseBranch`.*repository/i);
  assert.match(retarget, /remove only `labels\.stacked`/i);
  assert.match(retarget, /integrated stack.*every recorded parent/i);
  assert.match(retarget, /preserve `labels\.stacked`.*open.*cannot be verified/i);
});

const tickTime = '2026-12-01T03:00:00Z';
const laneChild = (number, fields = {}) => ({
  number, state: 'open', labels: ['agent:ready'], body: '', hotspots: [], dependsOn: [],
  lastActivity: tickTime, reopenedAt: null, ...fields,
});
const tick = (children, options = {}) => autopilot.planTick({ now: tickTime, children, ...options });
const readSkill = (name) => fs.readFileSync(path.join(root, 'skills', name, 'SKILL.md'), 'utf8');

test('TC6 Autopilot refreshes both membership sources, keeps history, and defers Finish for late or unreadable children', async () => {
  const plan = {
    epic: 10, children: [{ number: 11, dependsOn: [] }],
    lanesStarted: [{ issues: [11], sessionId: 'lane-11' }],
    requests: { 60: { issue: 11, outcome: 'applied' } },
    progress: [{ item: '#11', detail: 'Shipped PR #21' }], lastTick: tickTime,
  };
  const closed = laneChild(11, { state: 'closed' });
  assert.equal(tick([closed], { membershipComplete: false }).done, false, 'an incomplete listing cannot finish');

  const mockGitHub = {
    nativePages: [[closed], [laneChild(12, { dependsOn: [11] })]],
    bodyLinkedPages: [[laneChild(13, { body: 'Epic: #10' })], [closed]],
    async *list(pages) { yield* this[pages]; },
  };
  const collect = async (pages) => {
    const issues = [];
    for await (const page of mockGitHub.list(pages)) issues.push(...page);
    return issues;
  };
  const discover = async (saved, complete = true) => {
    const native = await collect('nativePages');
    const bodyLinked = await collect('bodyLinkedPages');
    const refreshed = autopilot.refreshMembership(saved, { native, bodyLinked, complete });
    return autopilot.parsePlan(autopilot.renderPlan(refreshed));
  };

  const refreshed = await discover(plan);
  assert.deepEqual(refreshed.children, [{ number: 11, dependsOn: [] }, { number: 12, dependsOn: [11] }, { number: 13, dependsOn: [] }]);
  assert.deepEqual(refreshed, { ...plan, children: refreshed.children });
  assert.deepEqual(await discover(refreshed, false), refreshed);
  const finishedChildren = refreshed.children.map(({ number }) => laneChild(number, { state: 'closed' }));
  assert.equal(tick(finishedChildren).done, true);

  mockGitHub.bodyLinkedPages.push([laneChild(14, { body: 'Epic: #10' })]);
  const beforeFinish = await discover(refreshed);
  assert.equal(beforeFinish.children.at(-1).number, 14);
  assert.equal(tick([...finishedChildren, laneChild(14)]).done, false);
  assert.deepEqual(beforeFinish.requests, plan.requests);

  const skill = readSkill('autopilot');
  assert.match(skill, /paginate[\s\S]*?get_sub_issues[\s\S]*?exact `Epic: #<epic>` body line/i);
  assert.match(skill.split('## 2. Tick')[0], /refreshMembership/);
  assert.match(skill.split('## 4. Finish')[1], /repeat.*membership.*discovery[\s\S]*?incomplete[\s\S]*?keep the loop running/i);
});

test('TC7 Autopilot rearms transient preflight failures and wakes for completions before Monitor arms', () => {
  const skill = readSkill('autopilot');
  const preflight = skill.split('## 0. Preflight')[1].split('## 1.')[0];
  const loop = skill.split('## 3. Loop')[1].split('## 4.')[0];
  assert.match(preflight, /existing loop[\s\S]*?ScheduleWakeup[\s\S]*?MCP[\s\S]*?dirty checkout/i);
  assert.match(preflight, /approval is missing[\s\S]*?stop the autopilot loop/i);
  assert.match(loop, /every session launched or observed working during the tick/i);
  assert.match(loop, /already finished[\s\S]*?release the lock[\s\S]*?immediate/i);
  assert.match(loop, /arm a Monitor[\s\S]*?lane watch --sessions[\s\S]*?ScheduleWakeup[\s\S]*?1200.1800/i);
  assert.match(skill.split('## 4. Finish')[1], /stop the loop for this epic/i);
});

test('TC8 one three-issue session leaves two of three lane slots available', () => {
  const children = [1, 2, 3, 4, 5, 6].map((number) => laneChild(number));
  const options = { maxLanes: 3, activeIssues: [1, 2, 3], activeLaneIds: ['lane-a', 'lane-a'] };
  const result = tick(children, options);
  assert.deepEqual(result.running, [1, 2, 3]);
  assert.deepEqual(result.dispatch, [{ issues: [4] }, { issues: [5] }]);
  assert.deepEqual(tick(children, { ...options, activeLaneIds: ['lane-a', 'other-epic'] }).dispatch, [{ issues: [4] }]);
});

test('TC8 one lane launches four ready issues in dependency order', () => {
  const children = [
    laneChild(7, { dependsOn: [9] }), laneChild(9, { dependsOn: [12] }),
    laneChild(12, { dependsOn: [10] }), laneChild(10),
  ];
  assert.deepEqual(tick(children, { maxLanes: 1 }).dispatch, [{ issues: [10, 12, 9, 7] }]);
});

test('TC8 descendants stay waiting when an unmet parent cannot run earlier in their lane', () => {
  const children = [
    laneChild(1), laneChild(2, { dependsOn: [1] }), laneChild(3, { dependsOn: [1] }),
    laneChild(4, { dependsOn: [2] }), laneChild(5, { dependsOn: [6, 8] }),
    laneChild(6, { labels: ['agent:blocked'] }), laneChild(7, { dependsOn: [8] }),
  ];
  const result = tick(children, { maxLanes: 3 });
  assert.deepEqual(result.dispatch, [{ issues: [1] }]);
  assert.deepEqual(result.stacked, [{ issue: 2, on: [1] }, { issue: 3, on: [1] }, { issue: 4, on: [2] }]);
  assert.deepEqual(result.waiting, [
    { issue: 5, reason: 'waits for #6 (blocked)' }, { issue: 6, reason: 'agent:blocked' },
    { issue: 7, reason: 'waits for #8 (unknown)' },
  ]);
});

const requestId = '81';
const queuedRequest = { issue: 11, source: 'https://example.test/issues/11#issuecomment-81', text: 'Preserve the original units.' };
const requestPlan = () => ({ epic: 10, children: [{ number: 11, dependsOn: [] }], requests: { [requestId]: queuedRequest } });
const working = laneChild(11, { labels: ['agent:in-progress'] });
const shipped = laneChild(11, {
  labels: ['agent:review'], pr: { number: 21, state: 'open', merged: false, aheadBy: 2, base: targetBase },
});
const landed = laneChild(11, {
  state: 'closed', reopenedAt: null, pr: { number: 21, state: 'closed', merged: true, mergedAt: tickTime, base: targetBase },
});
const requestTick = (issue, plan) => tick([issue], { requests: plan.requests, baseBranch: targetBase });

test('TC9 a request queued during a working lane goes to Sync for the shipped PR', () => {
  const saved = autopilot.parsePlan(autopilot.renderPlan(requestPlan()));
  assert.deepEqual(requestTick(working, saved).requestActions ?? [], []);
  const review = requestTick(shipped, saved);
  assert.deepEqual(review.requestActions, [{ commentId: requestId, issue: 11, action: 'sync', pr: 21 }]);
  assert.deepEqual(review.dispatch, []);

  const skill = readSkill('autopilot');
  assert.match(skill, /plan\.requests[\s\S]*?comment ID[\s\S]*?checkpoint[\s\S]*?skills\/sync\/SKILL\.md/i);
  const sync = readSkill('sync');
  assert.match(sync, /Autopilot requests[\s\S]*?head-write check[\s\S]*?checks[\s\S]*?push/i);
  assert.match(sync, /Autopilot requests[\s\S]*?merged[\s\S]*?return.*Autopilot/i);
});

test('TC9 a merge-race request defers Finish, reuses its follow-up, and appears in the final report', async () => {
  const saved = requestPlan();
  const pending = requestTick(landed, saved);
  assert.equal(pending.done, false, 'an unapplied request survives issue closure');
  assert.deepEqual(pending.requestActions, [{ commentId: requestId, issue: 11, action: 'followUp', pr: 21 }]);
  const marker = '<!-- devflow-autopilot-request comment=81 -->';
  const issueUrl = 'https://example.test/issues/42';
  const mockGitHub = {
    created: [],
    async *listIssues() {
      yield [{ body: marker, html_url: 'https://example.test/issues/41', user: { login: 'someone-else' } }];
      yield this.created;
    },
    async createIssue(body) {
      this.created.push({ body, html_url: issueUrl, user: { login: 'autopilot-user' } });
      return { kind: 'followUp', url: issueUrl };
    },
  };
  const reconcile = async () => {
    const issues = [];
    for await (const page of mockGitHub.listIssues()) issues.push(...page);
    return autopilot.findRequestFollowUp(issues, requestId, 'autopilot-user') ??
      mockGitHub.createIssue(`${marker}\nFrom #11, PR #21 and ${queuedRequest.source}`);
  };
  await reconcile(); // GitHub accepted the create, but the plan checkpoint was lost.
  assert.equal(requestTick(landed, saved).done, false, 'the planner leaves a failed checkpoint eligible for reconciliation');
  const outcome = await reconcile();
  assert.deepEqual(outcome, { kind: 'followUp', url: issueUrl });
  assert.equal(mockGitHub.created.length, 1);
  assert.match(mockGitHub.created[0].body, /#11, PR #21 and .*issuecomment-81/);
  const checkpoint = autopilot.parsePlan(autopilot.renderPlan({
    ...saved, requests: { [requestId]: { ...queuedRequest, outcome } },
  }));
  const retried = requestTick(landed, checkpoint);
  assert.deepEqual(retried.requestActions, []);
  assert.equal(retried.done, true);
  assert.deepEqual(checkpoint.requests[requestId].outcome, outcome);

  const skill = readSkill('autopilot');
  assert.match(skill, /devflow-autopilot-request[\s\S]*?reuse[\s\S]*?before creating/i);
  const finish = skill.split('## 4. Finish')[1];
  assert.match(finish, /comment window[\s\S]*?queued requests[\s\S]*?final report[\s\S]*?follow-up/i);
});

function laneFixture(t, overrides = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'devflow-217-lane-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, 'lane');
  fs.mkdirSync(cwd);
  const gitAt = (directory, ...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
  const git = (...args) => gitAt(cwd, ...args);
  const write = (file, content) => {
    const target = path.join(cwd, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content);
  };
  const commit = (file, content, subject) => {
    write(file, content);
    git('add', '--', file);
    git('commit', '-qm', subject);
    return git('rev-parse', 'HEAD');
  };
  const config = { ...CFG, ...overrides };
  git('init', '-q', '-b', config.baseBranch);
  git('config', 'user.name', 'Devflow Test');
  git('config', 'user.email', 'devflow@example.test');
  git('config', 'commit.gpgsign', 'false');
  git('init', '-q', '--bare', path.join(dir, 'remote.git'));
  git('remote', 'add', config.github.remote, path.join(dir, 'remote.git'));
  commit('.claude/devflow.json', JSON.stringify(config), 'Config');
  commit('packages.lock', 'base\n', 'Initial lockfile');
  git('push', '-q', config.github.remote, config.baseBranch);

  const invoke = (directory, args, { input, env = process.env } = {}) => {
    const result = spawnSync(process.execPath, [runnerPath, ...args], { cwd: directory, input, env, encoding: 'utf8', timeout: 10000 });
    assert.ifError(result.error);
    assert.ok(result.stdout, result.stderr);
    return JSON.parse(result.stdout);
  };
  const command = (directory, prompt, subcommand) => {
    const line = prompt.match(new RegExp('Run exactly: `([^\\n]*devflow-run" ' + subcommand + '\\b[^`\\n]*)`'))?.[1];
    assert.ok(line, prompt);
    return JSON.parse(execFileSync('/bin/sh', ['-c', line.replace(/"\/plugin\/bin\/devflow-run"/, JSON.stringify(runnerPath)) + ' || test "$?" -eq 1'], {
      cwd: directory, encoding: 'utf8', timeout: 10000,
    }));
  };
  return { dir, cwd, git, gitAt, write, commit, config, invoke, command };
}

const selectedIssue = (fields = {}) => ({ number: 7, title: 'Keep it working', labels: ['risk:low'], body: '', dependsOn: [], parents: [], ...fields });
const selectedReply = (issue) => ({ issues: [issue], skipped: [] });
const parentInfo = (name, prNumber = 12) => ({ issue: prNumber - 1, prNumber, inRun: false, branch: name, headRepo: 'o/r', risk: 'low' });

test('TC10 Branch pins a single parent for Scan and Review while Ship reads the live PR', async (t) => {
  const repo = laneFixture(t, { github: { ...CFG.github, remote: 'upstream' }, baseBranch: 'integration' });
  const parent = 'feat/11-parent';
  repo.git('switch', '-q', '-c', parent);
  const sha = repo.commit('packages.lock', 'parent\n', 'feat(#11): change lockfile');
  repo.git('push', '-q', 'upstream', parent);
  repo.git('switch', '-q', 'integration');
  const issue = selectedIssue({ parents: [parentInfo(parent)] });
  const env = makeEnv({ prs: [onBase(12, { head: branch(parent), merged: true, merged_at: tickTime })] });
  let branchReply;
  let scan;
  let comparison;
  let shipRead;
  const { rep, calls } = await run({ ...BASE, config: repo.config, issues: [7] }, {
    labels: ['risk:low'],
    agentResult: async (prompt, { label }) => {
      if (label === 'select issues') return selectedReply(issue);
      if (label === 'branch #7') {
        branchReply = repo.command(repo.cwd, prompt, 'branch');
        repo.git('push', '-q', 'upstream', '--delete', parent);
        repo.git('fetch', '-q', '--prune', 'upstream');
        repo.git('branch', '-D', parent);
        assert.equal(repo.git('for-each-ref', '--format=%(refname)', 'refs/remotes/upstream/' + parent), '');
        return branchReply;
      }
      if (label === 'scan #7') {
        const ref = prompt.match(/devflow-scan" (\S+)/)[1];
        const result = spawnSync(process.execPath, [scanPath, ref], { cwd: repo.cwd, encoding: 'utf8' });
        scan = JSON.parse(result.stdout);
        return scan;
      }
      if (label.startsWith('review #7')) {
        const ref = prompt.match(/git diff (\S+)\.\.\.HEAD/)?.[1];
        comparison = spawnSync('git', ['diff', ref + '...HEAD'], { cwd: repo.cwd, encoding: 'utf8' }).status;
      }
      if (label.startsWith('ship #7')) {
        shipRead = (await env.github.rest.pulls.get({ pull_number: 12 })).data;
        return { ok: true, prNumber: 107, url: 'u7', unstacked: shipRead.base.ref === 'integration' && !!shipRead.merged_at };
      }
    },
  });
  assert.equal(scan?.scanned, true, scan?.error);
  assert.equal(comparison, 0);
  assert.match(calls.find(({ l }) => l.startsWith('review #7')).prompt, new RegExp(sha));
  assert.match(calls.find(({ l }) => l.startsWith('ship #7')).prompt, /Read PR #12.*use base integration/);
  assert.equal(rep[0].risk, 'low');
  assert.equal(rep[0].status, 'pr');
  assert.equal(shipRead.base.ref, 'integration');

  const reused = await run({ ...BASE, config: repo.config, issues: [7] }, {
    labels: issue.labels,
    parents: issue.parents,
    resumeBranch: 'feat/7-keep-it-working',
    branch: { parentSha: sha },
    shipRead: { prBase: shipRead.base.ref },
  });
  assert.match(reused.calls.find(({ l }) => l.startsWith('ship #7')).prompt, /intended base is integration\b/);
});

test('TC10 a renamed retry uses its verified custom branch and linked worktree', async (t) => {
  const repo = laneFixture(t, { branchPattern: 'work/{issue}-{slug}', commitScope: 'api' });
  const old = 'work/7-keep-it-working';
  const linked = path.join(repo.dir, 'linked worktree');
  repo.git('worktree', 'add', '-q', '--detach', linked, 'origin/main');
  const issue = selectedIssue();
  let checkpoint;
  const first = await run({ ...BASE, config: repo.config, isolated: true, startBranch: '', issues: [7] }, {
    labels: issue.labels,
    agentResult(prompt, { label }) {
      if (label === 'select issues') return selectedReply(issue);
      if (label === 'branch #7') {
        const result = repo.command(linked, prompt, 'branch');
        assert.equal(result.branch, old);
        repo.gitAt(linked, 'commit', '-q', '--allow-empty', '-m', 'feat(api): earlier work');
        return result;
      }
      if (label === 'implement #7') return { status: 'blocked', blockedReason: 'Temporary implementation failure' };
      if (label === 'retreat #7') {
        checkpoint = prompt;
        return { ok: true };
      }
    },
  });
  assert.match(first.rep[0].reason, /^retry:/);
  assert.match(checkpoint, /<!-- devflow-retry count=1 -->.*Branch: work\/7-keep-it-working/s);
  const renamed = selectedIssue({ title: 'Rename the issue', retryBranch: old });
  const args = { ...BASE, config: repo.config, isolated: true, startBranch: '', issues: [7] };
  const planned = await run({ ...args, planIsolated: true }, {
    agentResult: (_, { label }) => label === 'select issues' ? selectedReply(renamed) : undefined,
  });
  const lookup = planned.rep.issues[0];
  const cliArgs = ['branch', '--locate', '--issue', '7', '--name', lookup.branch, '--from', lookup.from,
    '--parents', lookup.parents, '--prefix', lookup.prefix, '--retry-branch', lookup.retryBranch];
  const found = repo.invoke(repo.cwd, cliArgs);
  assert.deepEqual(found, { ok: true, branch: old, exists: true, worktree: linked, retryBranch: old });
  const again = await run({ ...args, isolatedBranches: { 7: found } }, {
    labels: renamed.labels,
    agentResult(prompt, { label }) {
      if (label === 'select issues') return selectedReply(renamed);
      if (label === 'branch #7') return repo.command(linked, prompt, 'branch');
    },
  });
  assert.equal(again.rep[0].branch, old);
  assert.match(again.rep[0].notes.join('\n'), /1 earlier commit|1 commit/);
  const localBranch = repo.invoke(linked, [
    'branch', '--issue', '7', '--name', lookup.branch, '--from', lookup.from,
    '--parents', lookup.parents, '--retry-branch', old,
  ]);
  assert.equal(localBranch.action, 'resumed');
  assert.equal(localBranch.branch, old);

  repo.git('branch', 'work/8-unrelated', old);
  for (const invalid of ['work/8-unrelated', 'main', 'missing']) {
    const rejected = repo.invoke(repo.cwd, [...cliArgs.slice(0, -1), invalid]);
    assert.deepEqual(rejected, { ok: true, branch: lookup.branch, exists: false, worktree: null }, invalid);
  }
  const withoutCheckpoint = await run({ ...args, planIsolated: true }, {
    agentResult: (_, { label }) => label === 'select issues' ? selectedReply(selectedIssue({ title: renamed.title })) : undefined,
  });
  assert.equal(withoutCheckpoint.rep.issues[0].retryBranch, undefined);
  assert.equal(withoutCheckpoint.rep.issues[0].branch, lookup.branch);
  const withPr = await run({ ...args, planIsolated: true }, {
    agentResult: (_, { label }) => label === 'select issues'
      ? selectedReply({ ...renamed, resumeBranch: 'work/7-active-pr', resumePrNumber: 107 }) : undefined,
  });
  assert.equal(withPr.rep.issues[0].branch, 'work/7-active-pr');
  assert.equal(withPr.rep.issues[0].requireExisting, true);
  assert.equal(withPr.rep.issues[0].retryBranch, undefined);
});

test('TC11 redRun expands absolute QA paths from the detached QA commit', async (t) => {
  for (const chooseNamed of [true, false]) {
    const red = { name: chooseNamed ? 'integration TEST' : 'unit', run: 'true', redRun: 'sh {files}' };
    const first = { name: 'lint', run: 'true', redRun: 'echo wrong check' };
    const repo = laneFixture(t, { checks: chooseNamed ? [first, red] : [red, first] });
    repo.git('switch', '-q', '-c', 'feat/7-test');
    const file = "tests/it's red.sh";
    const qa = path.join(repo.cwd, file);
    repo.write(file, 'cd "$(dirname "$0")/.."\nif test -f implementation; then echo live; else echo detached; exit 1; fi\n');
    repo.write('implementation', 'present in the implementation commit');
    let payload;
    await run({ ...BASE, config: repo.config, issues: [7] }, {
      qaFiles: [qa],
      devOut: { filesChanged: ['implementation'] },
      agentResult(prompt, { label }) {
        if (label === 'commit #7') payload = JSON.parse(prompt.split("<<'DEVFLOW_COMMIT_JSON'\n")[1].split('\nDEVFLOW_COMMIT_JSON')[0]);
      },
    });
    assert.ok(payload);
    const result = repo.invoke(repo.cwd, ['commit'], { input: JSON.stringify(payload) });
    assert.equal(result.ok, true, result.error);
    assert.equal(result.redConfirmed, true, result.redOutput);
    assert.equal(result.redOutput, 'detached');
    assert.equal(payload.testCommand, red.redRun);
  }
});

test('TC12 isolated lanes prepare the integrated and reused checkout before checks and retain failures', async (t) => {
  const setup = 'cat packages.lock > .installed';
  const check = 'cmp packages.lock .installed';
  const repo = laneFixture(t, { worktree: { setup: [setup] }, checks: [{ name: 'test', run: check }] });
  const parent = 'feat/11-parent';
  repo.git('switch', '-q', '-c', parent);
  repo.commit('packages.lock', 'parent\n', 'feat(#11): dependencies');
  repo.git('push', '-q', 'origin', parent);
  repo.git('switch', '-q', 'main');
  const linked = path.join(repo.dir, 'isolated');
  repo.git('worktree', 'add', '-q', '--detach', linked, 'origin/main');
  let prepared;
  let checked;
  const args = { ...BASE, isolated: true, startBranch: '', config: repo.config, issues: [7] };
  const replies = (issue, simulateSetup = () => repo.invoke(linked, ['worktree', 'setup'])) => ({
    labels: issue.labels,
    agentResult(prompt, { label }) {
      if (label === 'select issues') return selectedReply(issue);
      if (label === 'branch #7') return repo.command(linked, prompt, 'branch');
      if (label === 'setup #7') {
        assert.match(prompt, /devflow-run" worktree setup\b/);
        prepared = simulateSetup();
        return prepared;
      }
      if (label.startsWith('check #7')) checked = repo.invoke(linked, ['check']);
    },
  });
  const stacked = selectedIssue({ parents: [parentInfo(parent)] });
  const first = await run(args, replies(stacked));
  assert.equal(first.rep[0].status, 'pr');
  assert.equal(prepared?.ok, true);
  assert.equal(checked?.passed, true);
  assert.equal(fs.readFileSync(path.join(linked, '.installed'), 'utf8'), 'parent\n');

  fs.unlinkSync(path.join(linked, '.installed'));
  prepared = checked = undefined;
  const reused = await run(args, replies(stacked));
  assert.equal(reused.rep[0].status, 'pr');
  assert.equal(prepared?.ok, true);
  assert.equal(checked?.passed, true);
  assert.equal(fs.readFileSync(path.join(linked, '.installed'), 'utf8'), 'parent\n');

  fs.unlinkSync(path.join(linked, '.installed'));
  const failing = 'echo cannot install >&2; exit 9';
  const cfgPath = path.join(linked, '.claude/devflow.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ ...repo.config, worktree: { setup: [failing] } }));
  repo.gitAt(linked, 'add', '--', '.claude/devflow.json');
  repo.gitAt(linked, 'commit', '-qm', 'feat(#7): configure failing setup');
  checked = undefined;
  const failed = await run({ ...args, config: { ...repo.config, worktree: { setup: [failing] } } }, replies(stacked));
  assert.equal(failed.rep[0].preserveWorktree, true);
  assert.match(failed.rep[0].reason, /echo cannot install/);
  assert.equal(checked, undefined);
  assert.ok(fs.existsSync(linked));
});

test('TC12 multi-parent integration prepares the merged checkout before integration checks', async (t) => {
  const repo = laneFixture(t, {
    worktree: { setup: ['cat packages.lock > .installed'] },
    checks: [{ name: 'test', run: 'cmp packages.lock .installed' }],
  });
  repo.commit('.gitignore', '.installed\n', 'Ignore generated setup output');
  repo.git('push', '-q', 'origin', 'main');
  repo.git('switch', '-q', '-c', 'parent-lock');
  repo.commit('packages.lock', 'new dependencies\n', 'feat(#11): lockfile');
  repo.git('push', '-q', 'origin', 'parent-lock');
  repo.git('switch', '-q', '-c', 'parent-other', 'main');
  repo.commit('parent.txt', 'change\n', 'feat(#12): unrelated change');
  repo.git('push', '-q', 'origin', 'parent-other');
  repo.git('switch', '-q', 'main');
  const linked = path.join(repo.dir, 'multi-parent');
  repo.git('worktree', 'add', '-q', '--detach', linked, 'origin/main');
  const issue = selectedIssue({ parents: [parentInfo('parent-lock'), parentInfo('parent-other', 13)] });
  const { rep } = await run({ ...BASE, isolated: true, startBranch: '', config: repo.config, issues: [7] }, {
    labels: issue.labels,
    agentResult(prompt, { label }) {
      if (label === 'select issues') return selectedReply(issue);
      if (label === 'branch #7') return repo.command(linked, prompt, 'branch');
      if (label === 'integrate #7') {
        assert.match(prompt, /After all merges[^\n]*worktree setup[\s\S]*run every configured check/i);
        for (const parent of issue.parents) {
          const result = repo.invoke(linked, ['merge', '--issue', '7', '--ref', 'origin/' + parent.branch]);
          assert.equal(result.ok, true, result.error);
        }
        const setup = repo.command(linked, prompt, 'worktree');
        assert.equal(setup.ok, true, setup.error);
        assert.equal(repo.invoke(linked, ['check']).passed, true);
        const baseline = repo.invoke(linked, ['baseline', '--save', '--branch', 'feat/7-keep-it-working']);
        assert.equal(baseline.ok, true, baseline.error);
        return { ...baseline, integrationSha: repo.gitAt(linked, 'rev-parse', 'HEAD'), merged: issue.parents.map(({ branch }) => branch) };
      }
    },
  });
  assert.equal(rep[0].status, 'pr');
  assert.equal(fs.readFileSync(path.join(linked, '.installed'), 'utf8'), 'new dependencies\n');
});

test('TC12 unattended Sync prepares each effective checkout after switches and conflict integration', (t) => {
  const skill = readSkill('sync');
  const fresh = skill.match(/\*\*Fresh worktree\.\*\*[^\n]+/)[0];
  const conflicts = skill.split('## 3. Conflicts')[1].split('## 4. Review')[0];
  assert.doesNotMatch(fresh, /then run each `worktree.setup`/);
  assert.match(skill, /devflow-run"? worktree setup/);
  assert.match(skill, /prepare again.*(?:checkout|branch|integration)/i);
  assert.match(conflicts, /Resolve each conflict[\s\S]*setup[\s\S]*Run every command in `checks`/i);
  assert.match(skill, /setup fails[^\n]+failing command/i);

  const setup = 'cat packages.lock > .installed';
  const repo = laneFixture(t, { worktree: { setup: [setup] }, checks: [{ name: 'test', run: 'cmp packages.lock .installed' }] });
  const sync = path.join(repo.dir, 'sync');
  repo.git('switch', '-q', '-c', 'parent');
  repo.commit('packages.lock', 'integrated\n', 'Parent dependencies');
  repo.git('switch', '-q', 'main');
  repo.git('branch', 'pr-head');
  repo.git('worktree', 'add', '-q', '--detach', sync, 'origin/main');
  repo.gitAt(sync, 'switch', '-q', 'pr-head');
  assert.equal(repo.invoke(sync, ['worktree', 'setup']).ok, true);
  repo.gitAt(sync, 'merge', '--ff-only', 'parent');
  assert.equal(repo.invoke(sync, ['check']).passed, false);
  assert.equal(repo.invoke(sync, ['worktree', 'setup']).ok, true);
  assert.equal(repo.invoke(sync, ['check']).passed, true);
  assert.equal(fs.readFileSync(path.join(sync, '.installed'), 'utf8'), 'integrated\n');
});

test('TC13 a renewable lease excludes contenders after 30 minutes and rejects stale tokens after owner loss', async (t) => {
  const repo = laneFixture(t);
  const clock = path.join(repo.dir, 'clock');
  const preload = path.join(repo.dir, 'clock.cjs');
  fs.writeFileSync(clock, '0');
  fs.writeFileSync(preload, `const fs = require('node:fs');
    const now = Date.now;
    Date.now = () => now() + Number(fs.readFileSync(${JSON.stringify(clock)}, 'utf8'));
    const interval = setInterval;
    global.setInterval = (fn, ms, ...args) => interval(fn, Math.min(ms, 25), ...args);
  `);
  const env = { ...process.env, NODE_OPTIONS: '--require=' + preload };
  const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  t.after(() => owner.kill());
  const lock = (action, ...args) => repo.invoke(repo.cwd, ['lock', action, '--name', 'verify', ...args], { env });
  const acquire = (pid) => lock('acquire', '--wait', '0', '--owner-pid', String(pid));
  const first = acquire(owner.pid);
  assert.equal(first.acquired, true, first.error);
  assert.match(first.token, /^[a-f0-9-]{36}$/);
  assert.equal(acquire(process.pid).acquired, false);
  fs.writeFileSync(clock, String(31 * 60 * 1000));
  let attempt;
  for (let i = 0; i < 25; i++) {
    attempt = acquire(process.pid);
    assert.equal(attempt.acquired, false);
    if (Date.parse(attempt.renewedAt) > Date.now() + 30 * 60 * 1000) break;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.ok(Date.parse(attempt.renewedAt) > Date.now() + 30 * 60 * 1000, 'keeper has renewed using the advanced clock');
  const exited = once(owner, 'exit');
  owner.kill('SIGKILL');
  await exited;
  const replacement = acquire(process.pid);
  assert.equal(replacement.acquired, true, replacement.error);
  assert.notEqual(replacement.token, first.token);
  try {
    assert.equal(lock('renew', '--token', first.token).renewed, false);
    assert.equal(lock('release', '--token', first.token).released, false);
    assert.equal(acquire(process.pid).acquired, false);
  } finally {
    assert.equal(lock('release', '--token', replacement.token).released, true);
  }
});

test('TC13 Verify and Autopilot pass the acquired owner token to release', async () => {
  const config = { ...CFG, verify: { modes: ['http'], devServer: { run: 'true', url: 'http://127.0.0.1:8080' } } };
  const { calls } = await run({ ...BASE, config, issues: [7] }, { labels: ['needs-e2e'] });
  const verify = calls.find(({ l }) => l.startsWith('verify')).prompt;
  for (const [instructions, name] of [[verify, 'verify'], [readSkill('autopilot'), 'autopilot-<epic>']]) {
    assert.ok(instructions.includes('lock acquire --name ' + name));
    assert.match(instructions, new RegExp('lock release --name ' + name + ' --token <token>'));
  }
});

test('TC13 a registered Verify command keeps the lease until it stops', async (t) => {
  const repo = laneFixture(t, { verify: { devServer: { run: 'touch serving; while :; do sleep 1; done' } } });
  const lock = (action, ...args) => repo.invoke(repo.cwd, ['lock', action, '--name', 'verify', ...args]);
  const { token } = lock('acquire', '--wait', '0', '--owner-pid', String(process.pid));
  assert.ok(token);
  const tokenArgs = ['--token', token];
  const serving = spawn(process.execPath, [runnerPath, 'lock', 'serve', '--name', 'verify', ...tokenArgs], {
    cwd: repo.cwd, stdio: 'ignore',
  });
  const done = once(serving, 'exit');
  try {
    for (let i = 0; i < 100 && !fs.existsSync(path.join(repo.cwd, 'serving')); i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.ok(fs.existsSync(path.join(repo.cwd, 'serving')));
    assert.equal(lock('release', ...tokenArgs).released, false);
    assert.equal(lock('acquire', '--wait', '0').acquired, false);
  } finally {
    assert.equal(lock('stop', ...tokenArgs).stopped, true);
    assert.equal(lock('release', ...tokenArgs).released, true);
    await done;
  }
});

test('TC14 Select accepts context-only answer PRs and holds or resumes implementing PRs', async () => {
  const issue = selectedIssue();
  for (const [prs, outcome] of [
    [[makePr(30, { body: 'Refs #7', head: branch('spec/answer-7') })], 'eligible'],
    [[makePr(31, { body: 'Also mentions #7', head: branch('feat/7-keep-it-working') })], 'hold'],
    [[makePr(32, { body: 'Fixes #7', head: branch('other-branch') })], 'hold'],
    [[makePr(30, { body: 'Refs #7', head: branch('spec/answer-7') }),
      makePr(33, { body: 'Closes #7', head: branch('feat/7-keep-it-working'), labels: [{ name: 'devflow' }] })], 'resume'],
  ]) {
    const env = makeEnv({ prs });
    const result = await run({ ...BASE, issues: [7], isolated: true, planIsolated: true }, {
      async agentResult(prompt, { label }) {
        if (label !== 'select issues') return;
        const { data } = await env.github.rest.pulls.list({ state: 'open' });
        const contextOnlyAllowed = /only .*implementing PRs/i.test(prompt) && /Refs #<n>/.test(prompt);
        const implementing = data.filter(({ head, body }) => /(?:Closes|Fixes) #7/.test(body) ||
          head.ref === 'feat/7-keep-it-working' || (!contextOnlyAllowed && body.includes('#7')));
        const [pr] = implementing;
        if (!pr) return selectedReply(issue);
        if (implementing.length === 1 && pr.labels.some(({ name }) => name === 'devflow') &&
            pr.head.repo.full_name === 'o/r' && /Closes #7/.test(pr.body)) {
          return selectedReply({ ...issue, resumeBranch: pr.head.ref, resumePrNumber: pr.number });
        }
        return { issues: [], skipped: [{ number: 7, reason: 'open implementing PR' }] };
      },
    });
    assert.equal(result.rep.issues.length, outcome === 'hold' ? 0 : 1, outcome);
    assert.equal(result.rep.issues[0]?.requireExisting === true, outcome === 'resume', outcome);
  }
});

test('R1 a shared base checkpoint cannot claim a recreated branch of another issue', (t) => {
  const repo = laneFixture(t, { branchPattern: 'team/{slug}', commitScope: 'api' });
  const branch = (issue, name, ...extra) => repo.invoke(repo.cwd, [
    'branch', '--issue', String(issue), '--name', name, '--from', 'origin/main', ...extra,
  ]);
  const old = 'team/cleanup';
  assert.equal(branch(7, old).action, 'created');
  assert.equal(branch(7, 'team/renamed', '--locate', '--retry-branch', old).retryBranch, old,
    'the original local branch has creation evidence even before it has commits');
  repo.git('switch', '-q', 'main');
  repo.git('branch', '-d', old);
  assert.equal(branch(8, old).action, 'created');
  repo.commit('other.txt', 'issue eight', 'feat(api): issue eight');
  repo.git('push', '-q', 'origin', old);
  repo.git('switch', '-q', 'main');

  const found = branch(7, 'team/renamed', '--locate', '--retry-branch', old);
  assert.deepEqual(found, { ok: true, branch: 'team/renamed', exists: false, worktree: null });
  assert.equal(branch(7, old, '--retry-branch', old).ok, false, 'the ordinary name must not bypass a rejected checkpoint');
  assert.equal(repo.git('branch', '--show-current'), 'main');
});

test('R2 Sync cannot recreate a request branch deleted after the final PR read', (t) => {
  const repo = laneFixture(t);
  const name = 'fix/11-request';
  repo.git('switch', '-q', '-c', name);
  const expected = repo.commit('request.txt', 'before', 'fix(#11): initial');
  repo.git('push', '-q', 'origin', name);
  const commit = repo.commit('request.txt', 'after', 'fix(#11): request');
  const instructions = readSkill('sync').split('## Autopilot requests')[1].split('## 0. Targets')[0];
  const push = instructions.match(/devflow-run" (push --branch <branch> --remote <remote> --expected-remote-head <head> --retry-commit <commit>)/);
  assert.ok(push, 'the request path must call the existing guarded push');
  const args = push[1].replace('<branch>', name).replace('<remote>', 'origin')
    .replace('<head>', expected).replace('<commit>', commit).split(' ');
  repo.git('push', '-q', 'origin', '--delete', name);
  assert.deepEqual(repo.invoke(repo.cwd, args), { ok: true, branch: name, remote: 'origin', pushed: false });
  assert.equal(repo.git('ls-remote', '--heads', 'origin', name), '');
  assert.match(instructions, /pushed: false[\s\S]*?re-read[\s\S]*?follow-up/i);
});

for (const [age, acquired] of [[29, false], [31, true]]) {
  test(`R3 a ${age}-minute ownerless Verify directory ${acquired ? 'is reclaimed' : 'stays busy'}`, (t) => {
    const repo = laneFixture(t);
    const legacy = path.join(repo.cwd, '.git', 'devflow-verify.lock');
    fs.mkdirSync(legacy);
    const time = new Date(Date.now() - age * 60 * 1000);
    fs.utimesSync(legacy, time, time);
    const lock = (action, ...args) => repo.invoke(repo.cwd, ['lock', action, '--name', 'verify', ...args]);
    const result = lock('acquire', '--wait', '0', '--owner-pid', String(process.pid));
    assert.equal(result.acquired, acquired, result.error);
    assert.equal(fs.existsSync(legacy), !acquired);
    if (acquired) assert.equal(lock('release', '--token', result.token).released, true);
  });
}

test('R4 canceling a Verify operation drains its server while the caller remains alive', async (t) => {
  const repo = laneFixture(t, { verify: { devServer: { run: 'touch serving; while :; do sleep 1; done' } } });
  const args = (name, action, ...rest) => [runnerPath, 'lock', action, '--name', name, ...rest];
  const supervisor = spawn(process.execPath, args('verify', 'acquire', '--wait', '0', '--supervise'), {
    cwd: repo.cwd, stdio: ['ignore', 'pipe', 'ignore'],
  });
  const stopped = once(supervisor, 'exit');
  t.after(() => supervisor.kill('SIGKILL'));
  let output = '';
  for await (const chunk of supervisor.stdout.iterator({ destroyOnReturn: false })) {
    output += chunk;
    if (output.includes('\n')) break;
  }
  const { acquired, token } = JSON.parse(output);
  assert.equal(acquired, true, output);
  const serve = spawn(process.execPath, args('verify', 'serve', '--token', token), { cwd: repo.cwd, stdio: 'ignore' });
  t.after(() => serve.kill('SIGKILL'));
  const served = once(serve, 'exit');
  for (let i = 0; i < 100 && !fs.existsSync(path.join(repo.cwd, 'serving')); i++) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.ok(fs.existsSync(path.join(repo.cwd, 'serving')));
  const acquire = () => repo.invoke(repo.cwd, args('verify', 'acquire', '--wait', '0', '--owner-pid', String(process.pid)).slice(1));
  assert.equal(acquire().acquired, false);
  supervisor.kill('SIGTERM');
  await stopped;
  await served;
  const replacement = acquire();
  assert.equal(replacement.acquired, true);
  assert.equal(repo.invoke(repo.cwd, args('verify', 'release', '--token', token).slice(1)).released, false);
  assert.equal(repo.invoke(repo.cwd, args('verify', 'release', '--token', replacement.token).slice(1)).released, true);

  const skill = readSkill('autopilot');
  assert.match(skill, /lock acquire --name autopilot-<epic> --wait 0 --supervise/);
  assert.match(skill, /lock renew --name autopilot-<epic> --token <token>/);
  const { calls } = await run({ ...BASE, config: { ...CFG, verify: { modes: ['http'], devServer: { run: 'true' } } }, issues: [7] }, {
    labels: ['needs-e2e'],
  });
  const verify = calls.find(({ l }) => l.startsWith('verify')).prompt;
  assert.match(verify, /lock acquire --name verify --supervise/);
  assert.match(verify, /lock renew --name verify --token/);
});

test('R5 unattended Sync keeps staged conflict resolutions when setup fails', (t) => {
  const sync = readSkill('sync');
  const unattended = sync.split('## Unattended run')[1].split('## Head writes')[0];
  const conflicts = sync.split('## 3. Conflicts')[1].split('## 4. Review')[0];
  const repo = laneFixture(t, { worktree: { setup: ['exit 42'] } });
  const directory = path.join(repo.dir, 'sync-pr-21');
  const git = (...args) => repo.gitAt(directory, ...args);
  repo.git('switch', '-q', '-c', 'pr-head');
  const head = repo.commit('packages.lock', 'PR\n', 'fix(#11): changes');
  repo.git('switch', '-q', 'main');
  const base = repo.commit('packages.lock', 'base changed\n', 'Base changes');
  repo.git('worktree', 'add', '-q', directory, 'pr-head');
  const merge = spawnSync('git', ['merge', '--no-edit', base], { cwd: directory, encoding: 'utf8' });
  assert.equal(merge.status, 1);
  fs.writeFileSync(path.join(directory, 'packages.lock'), 'resolved\n');
  git('add', 'packages.lock');
  const setup = repo.invoke(directory, ['worktree', 'setup']);
  assert.equal(setup.ok, false);
  assert.match(setup.error, /exit 42/);
  assert.match(unattended, /worktree reserve[\s\S]*?verify[\s\S]*?HEAD[\s\S]*?MERGE_HEAD/i);
  assert.doesNotMatch(unattended, /ALWAYS remove the worktree/i);
  assert.match(conflicts, /setup fails[\s\S]*?retain[\s\S]*?staged[\s\S]*?path[\s\S]*?failing command/i);
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('rev-parse', 'MERGE_HEAD'), base);
  assert.equal(git('show', ':packages.lock'), 'resolved');
});

test('R6 a request for a reopened issue follows up from its current merge or recorded handoff', () => {
  const old = { ...landed.pr, number: 19, mergedAt: '2026-11-29T03:00:00Z' };
  const issue = { ...landed, prs: [old, landed.pr], reopenedAt: '2026-11-30T03:00:00Z' };
  const saved = requestPlan();
  assert.deepEqual(requestTick(issue, saved).requestActions, [{ commentId: requestId, issue: 11, action: 'followUp', pr: 21 }]);
  saved.requests = { [requestId]: { ...queuedRequest, pr: 21 } };
  assert.deepEqual(requestTick(issue, saved).requestActions, [{ commentId: requestId, issue: 11, action: 'followUp', pr: 21 }]);
});

test('R6 a maintainer closure without a current merge can finish after a linked follow-up', () => {
  const issue = { ...landed, prs: [{ ...landed.pr, mergedAt: '2026-11-29T03:00:00Z' }],
    reopenedAt: '2026-11-30T03:00:00Z' };
  const saved = requestPlan();
  for (const closed of [issue, { ...issue, prs: [] }]) {
    const pending = requestTick(closed, saved);
    assert.equal(pending.done, false);
    assert.deepEqual(pending.requestActions, [{ commentId: requestId, issue: 11, action: 'followUp' }]);
  }
  const outcome = { kind: 'followUp', url: 'https://example.test/issues/42' };
  saved.requests = { [requestId]: { ...queuedRequest, outcome } };
  const resolved = requestTick(issue, saved);
  assert.deepEqual(resolved.requestActions, []);
  assert.equal(resolved.done, true);
});

test('R7 two epics cannot launch into the last repository slot during a delayed listing', (t) => {
  const repo = laneFixture(t);
  const linked = path.join(repo.dir, 'epic-2');
  repo.git('worktree', 'add', '-q', '--detach', linked, 'origin/main');
  const listing = path.join(repo.dir, 'agents.json');
  const launches = path.join(repo.dir, 'launches');
  const stub = path.join(repo.dir, 'claude');
  const fakeClaude = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] === 'agents') console.log(fs.readFileSync(${JSON.stringify(listing)}, 'utf8'));
else {
  const i = args.indexOf('--session-id');
  if (i < 0) process.exit(2);
  fs.appendFileSync(${JSON.stringify(launches)}, args[i + 1] + '\\n');
  console.log(args[i + 1].slice(0, 8));
}
`;
  fs.writeFileSync(stub, fakeClaude, { mode: 0o755 });
  const active = ['lane-one', 'lane-two'].map((sessionId) => ({
    sessionId, cwd: repo.cwd, name: 'devflow-lane-1', state: 'working',
  }));
  const saveListing = (sessions) => fs.writeFileSync(listing, JSON.stringify(sessions));
  saveListing(active);
  const env = { ...process.env, PATH: repo.dir + path.delimiter + process.env.PATH };
  const call = (cwd, ...args) => repo.invoke(cwd, args, { env });
  const reserve = (cwd) => call(cwd, 'lock', 'acquire', '--name', 'autopilot-dispatch',
    '--wait', '0', '--owner-pid', String(process.pid));
  const release = (cwd, token) => call(cwd, 'lock', 'release', '--name', 'autopilot-dispatch', '--token', token);
  const start = (cwd, token, issue) => call(cwd, 'lane', 'launch', '--token', token,
    '--lane', '1', '--issues', String(issue), '--max-lanes', '3');
  const first = reserve(repo.cwd);
  assert.equal(first.acquired, true);
  assert.equal(reserve(linked).acquired, false, 'the second epic cannot check and launch in parallel');
  const started = start(repo.cwd, first.token, 11);
  assert.equal(started.launched, true, started.error);
  assert.equal(release(repo.cwd, first.token).released, true);

  const second = reserve(linked);
  assert.equal(second.acquired, true);
  assert.equal(start(linked, second.token, 22).launched, false, 'the unlisted launch still consumes the last slot');
  saveListing([...active, { ...active[0], sessionId: started.sessionId }]);
  assert.equal(start(linked, second.token, 22).launched, false, 'the visible session now consumes the slot');
  assert.equal(fs.readFileSync(launches, 'utf8').trim(), started.sessionId);
  saveListing([...active, { ...active[0], sessionId: started.sessionId, state: 'done' }]);
  assert.equal(start(linked, second.token, 22).launched, true, 'a listed terminal session frees its slot');
  assert.equal(release(linked, second.token).released, true);

  const dispatch = readSkill('autopilot').split('**(d) Dispatch.**')[1].split('**(e) Report.**')[0];
  assert.match(dispatch, /lock acquire --name autopilot-dispatch[\s\S]*?recheck[\s\S]*?lane launch[\s\S]*?lock release --name autopilot-dispatch/i);
});

// A claude whose --bg ignores --session-id (Claude Code 2.1.327): it picks its own session, lists it with its own
// startedAt, and prints `backgrounded · <short id> · <name>`. FAKE_FORMAT=plain prints something unparseable;
// a `lag` file keeps the new session out of the listing. `agents --json --all` prints `agents-all.json` when it exists.
function backgroundFixture(t) {
  const repo = laneFixture(t);
  const listing = path.join(repo.dir, 'agents.json');
  const allListing = path.join(repo.dir, 'agents-all.json');
  const launches = path.join(repo.dir, 'launches');
  const lag = path.join(repo.dir, 'lag');
  fs.writeFileSync(listing, '[]');
  fs.writeFileSync(path.join(repo.dir, 'claude'), `#!${process.execPath}
const fs = require('node:fs');
const { randomUUID } = require('node:crypto');
const args = process.argv.slice(2);
if (args[0] === 'agents') {
  const all = args.includes('--all') && fs.existsSync(${JSON.stringify(allListing)});
  console.log(fs.readFileSync(all ? ${JSON.stringify(allListing)} : ${JSON.stringify(listing)}, 'utf8'));
  process.exit(0);
}
const name = args[args.indexOf('--name') + 1];
const id = randomUUID();
fs.appendFileSync(${JSON.stringify(launches)}, name + ' ' + id + '\\n');
if (!fs.existsSync(${JSON.stringify(lag)})) {
  const sessions = JSON.parse(fs.readFileSync(${JSON.stringify(listing)}, 'utf8'));
  sessions.push({ id: id.slice(0, 8), sessionId: id, cwd: process.cwd(), name, state: 'working', startedAt: Date.now() });
  fs.writeFileSync(${JSON.stringify(listing)}, JSON.stringify(sessions));
}
console.error('warning: --bg manages the session id; ignoring --session-id');
console.log(process.env.FAKE_FORMAT === 'plain' ? 'started' : 'backgrounded \\u00b7 ' + id.slice(0, 8) + ' \\u00b7 ' + name);
`, { mode: 0o755 });
  const env = { ...process.env, PATH: repo.dir + path.delimiter + process.env.PATH };
  const call = (...args) => repo.invoke(repo.cwd, args, { env: { ...env, ...(t.format ? { FAKE_FORMAT: t.format } : {}) } });
  const lease = call('lock', 'acquire', '--name', 'autopilot-dispatch', '--wait', '0', '--owner-pid', String(process.pid));
  assert.equal(lease.acquired, true);
  const pendingRef = 'refs/devflow/autopilot/pending-lane';
  return {
    ...repo,
    lag,
    pendingRef,
    listed: () => JSON.parse(fs.readFileSync(listing, 'utf8')),
    list: (sessions) => fs.writeFileSync(listing, JSON.stringify(sessions)),
    listAll: (sessions) => fs.writeFileSync(allListing, JSON.stringify(sessions)),
    reserve: (content) => repo.git('update-ref', pendingRef,
      execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: repo.cwd, input: content, encoding: 'utf8' }).trim()),
    launched: () => (fs.existsSync(launches) ? fs.readFileSync(launches, 'utf8').trim().split('\n') : []),
    pending: () => {
      try {
        return repo.git('cat-file', 'blob', repo.git('rev-parse', '--verify', '--quiet', pendingRef));
      } catch {
        return '';
      }
    },
    start: (lane, issue, maxLanes = 3) => call('lane', 'launch', '--token', lease.token,
      '--lane', String(lane), '--issues', String(issue), '--max-lanes', String(maxLanes)),
  };
}

test('R9 a lane started by a claude that ignores --session-id clears its reservation and returns the real session id', (t) => {
  const fx = backgroundFixture(t);
  const first = fx.start(1, 11);
  assert.equal(first.launched, true, first.error);
  const [real] = fx.listed();
  assert.equal(first.sessionId, real.sessionId, 'the result carries the session claude created, not the reserved id');
  assert.equal(first.sessionConfirmed, true);
  assert.match(fx.pending(), new RegExp(`^${real.sessionId} \\d+ 1$`),
    'the reservation names the real session and keeps its reservation time and lane');
  const second = fx.start(2, 22);
  assert.equal(second.launched, true, second.reason ?? second.error);
  assert.equal(fx.listed().length, 2);
  assert.equal(second.sessionId, fx.listed()[1].sessionId);
});

test('R9 an unparseable launch output still clears by lane name once the session started after the reservation', (t) => {
  const fx = backgroundFixture(t);
  t.format = 'plain';
  fs.writeFileSync(fx.lag, '');
  const first = fx.start(1, 11);
  assert.equal(first.launched, true, first.error);
  const reserved = fx.pending();
  assert.ok(reserved);
  const waiting = fx.start(1, 11);
  assert.equal(waiting.launched, false);
  assert.match(waiting.reason, /Waiting for reserved lane/);
  assert.equal(fx.launched().length, 1, 'never a second launch into the same lane while the reservation is open');

  const base = { cwd: fx.cwd, name: 'devflow-lane-1', state: 'working' };
  fx.list([{ ...base, id: 'old00000', sessionId: 'old00000-0', startedAt: 1 }]);
  assert.match(fx.start(1, 11).reason, /Waiting for reserved lane/, 'a session that started before the reservation does not clear it');
  fx.list([{ ...base, name: 'devflow-lane-2', id: 'other000', sessionId: 'other000-0', startedAt: Date.now() + 60000 }]);
  assert.match(fx.start(1, 11).reason, /Waiting for reserved lane/, 'a different lane name does not clear it');
  assert.equal(fx.pending(), reserved);

  fs.rmSync(fx.lag);
  fx.list([{ ...base, id: 'new00000', sessionId: 'new00000-0', startedAt: Date.now() }]);
  const again = fx.start(2, 22);
  assert.equal(again.launched, true, again.reason ?? again.error);
  assert.equal(fx.launched().length, 2);
});

test('R9 a bare-id reservation left by an older helper does not block the next launch', (t) => {
  const fx = backgroundFixture(t);
  fx.reserve('5b0c1c7e-0000-4000-8000-000000000000');
  const result = fx.start(1, 11);
  assert.equal(result.launched, true, result.reason ?? result.error);
  assert.equal(fx.launched().length, 1);
});

test('R9 a lane that finished and left the default listing still clears its reservation', (t) => {
  const fx = backgroundFixture(t);
  const first = fx.start(1, 11);
  assert.equal(first.launched, true, first.error);
  const [real] = fx.listed();
  fx.list([]);
  assert.match(fx.start(2, 22).reason, /Waiting for reserved lane/, 'a session missing from every listing keeps the reservation');
  fx.listAll([{ ...real, state: 'done' }]);
  const second = fx.start(2, 22);
  assert.equal(second.launched, true, second.reason ?? second.error);
  assert.equal(fx.launched().length, 2);
});

test('R9 quick launches in a row at --max-lanes 3 never exceed three lanes', (t) => {
  const fx = backgroundFixture(t);
  const started = [1, 2, 3].map((lane) => fx.start(lane, 10 + lane));
  assert.deepEqual(started.map((result) => result.launched), [true, true, true], JSON.stringify(started));
  assert.equal(new Set(started.map((result) => result.sessionId)).size, 3);
  const fourth = fx.start(4, 14);
  assert.equal(fourth.launched, false);
  assert.match(fourth.reason, /capacity is full/);
  assert.equal(fx.launched().length, 3);
});

test('R8 worktree setup is documented as repeatable on each effective checkout', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(root, 'skills/init/templates/devflow.schema.json'), 'utf8'));
  const design = fs.readFileSync(path.join(root, 'DESIGN.md'), 'utf8');
  const template = fs.readFileSync(path.join(root, 'skills/init/templates/devflow.json'), 'utf8');
  assert.match(schema.properties.worktree.properties.setup.description, /each effective checkout/i);
  assert.match(design.match(/"worktree": .*$/m)[0], /each effective checkout/i);
  assert.match(template.match(/.*setup commands.*$/m)[0], /each effective checkout/i);
});
