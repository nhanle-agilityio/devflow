'use strict';

const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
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

// Captured from the original 199,744-character engine and its scanner CLI before T1.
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
  assert.match(loop, /arm a Monitor[\s\S]*?60.120 seconds[\s\S]*?ScheduleWakeup[\s\S]*?1200.1800/i);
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
  state: 'closed', pr: { number: 21, state: 'closed', merged: true, mergedAt: tickTime, base: targetBase },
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
