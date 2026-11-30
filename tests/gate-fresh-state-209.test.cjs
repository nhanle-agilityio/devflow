'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const gate = require('../skills/init/templates/github/scripts/devflow-merge-gate.cjs');

const REPO = { owner: 'o', repo: 'r' };
const BASE = 'integration';
const BLOCKED = 'workflow:hold';
const CLAIM = 'workflow:working';
const GATE_USER = { id: 1, login: 'gate' };
const names = (...labels) => labels.map((name) => ({ name }));
const labels = () => names('workflow:devflow', 'workflow:low');
const ref = (name, sha) => ({ ref: name, sha, repo: { full_name: 'o/r' } });
const pr = (number, over = {}) => ({
  number, state: 'open', draft: false, labels: labels(), body: '', base: ref(BASE, 'base-sha'),
  head: ref(`feat/${number}`, `sha${number}`), mergeable: true, mergeable_state: 'clean', ...over,
});
const issue = (number, over = {}) => ({
  number, labels: [], state: 'open', body: '', repository_url: 'https://api.github.com/repos/o/r', ...over,
});
const landed = (number, base = BASE) => pr(number, {
  state: 'closed', merged: true, merged_at: '2026-01-01T00:00:00Z', merge_commit_sha: `merge-sha${number}`,
  base: ref(base, 'base-sha'),
});
const singleStack = 'Stacked on #1 (feat/1); it retargets to integration when that PR merges.';
const multiStack = 'Stacked on #1 (feat/1), #2 (feat/2) and #3 (feat/3); merged into this branch at abc1234. ' +
  'The merge gate waits until every dependency is closed.';

function makeEnv({ prs = [], issues = [], files = {}, behind = {}, green = [], overrides = {} } = {}) {
  const calls = [];
  const warnings = [];
  const messages = [];
  const comments = [];
  const events = [];
  let nextId = 1;
  let rows = [];
  let failed;
  const findPr = (n) => prs.find((p) => p.number === n);
  const findIssue = (n) => issues.find((i) => i.number === n) || findPr(n);
  const api = (name, fn, source = 'pat') => async (args) => {
    calls.push([name, args, source]);
    const handler = overrides[name];
    return { data: structuredClone(handler ? await handler(args, fn, source) : fn(args)) };
  };
  function labelEvent(number, name, event, actor = GATE_USER) {
    const item = findIssue(number);
    if (event === 'labeled') item.labels.push(...names(name));
    else item.labels = item.labels.filter((l) => l.name !== name);
    events.push({ issue_number: number, id: nextId++, actor, event, label: { name } });
  }
  const rest = {
    pulls: {
      list: api('list', ({ state, base }) => prs.filter((p) => p.state === state && (!base || p.base.ref === base))),
      get: api('getPR', ({ pull_number }) => findPr(pull_number)),
      listFiles: api('files', ({ pull_number }) => (files[pull_number] || ['src/app.js']).map((filename) => ({ filename }))),
      update: api('retarget', ({ pull_number, base }) => { findPr(pull_number).base.ref = base; }),
      updateBranch: api('updateBranch', () => ({})),
      merge: api('merge', ({ pull_number }) => {
        Object.assign(findPr(pull_number), { state: 'closed', merged: true, merged_at: landed(0).merged_at });
        return { merged: true };
      }),
    },
    repos: {
      getContent: api('content', () => ({})),
      compareCommitsWithBasehead: api('compare', ({ basehead }) => ({ behind_by: behind[basehead] || 0 })),
      listCommitStatusesForRef: api('statuses', () => []),
    },
    checks: { listForRef: api('checks', () => ({ check_runs: [] })) },
    users: { getAuthenticated: api('viewer', () => GATE_USER) },
    issues: {
      get: api('getIssue', ({ issue_number }) => findIssue(issue_number)),
      listForRepo: api('listIssues', ({ state }) => issues.filter((i) => i.state === state)),
      listEvents: api('events', ({ issue_number }) => events.filter((e) => e.issue_number === issue_number)),
      listComments: api('listComments', ({ issue_number }) => comments.filter((c) => c.issue_number === issue_number)),
      createComment: api('comment', (args) => {
        const comment = { ...args, id: nextId++, user: GATE_USER };
        comments.push(comment);
        return comment;
      }),
      updateComment: api('editComment', ({ comment_id, body }) => {
        const comment = comments.find((c) => c.id === comment_id);
        comment.body = body;
        return comment;
      }),
      addLabels: api('addLabels', ({ issue_number, labels: added }) => {
        for (const name of added) {
          if (!findIssue(issue_number).labels.some((label) => label.name === name)) labelEvent(issue_number, name, 'labeled');
        }
        return findIssue(issue_number).labels;
      }),
      removeLabel: api('removeLabel', ({ issue_number, name }) => labelEvent(issue_number, name, 'unlabeled')),
      update: api('closeIssue', ({ issue_number, state }) => { findIssue(issue_number).state = state; }),
    },
    git: { deleteRef: api('deleteRef', () => ({})), getRef: api('getRef', () => ({ object: { sha: 'still-here' } })) },
  };
  const native = api('native', () => []);
  const paginate = async (endpoint, args) => {
    const { data } = await (typeof endpoint === 'string' ? native : endpoint)(args);
    return Array.isArray(data) ? data : data.check_runs;
  };
  const reader = {
    paginate,
    rest: {
      checks: { listForRef: api('checks', ({ ref }) => ({
        check_runs: green.includes(ref) ? [{ name: 'project-ci', status: 'completed', conclusion: 'success' }] : [],
      }), 'workflow') },
      repos: { listCommitStatusesForRef: api('statuses', () => [], 'workflow') },
    },
  };
  const github = {
    rest, paginate,
    graphql: async () => ({ repository: { pullRequest: { reviewThreads: { nodes: [] } } } }),
  };
  const summary = {
    addHeading: () => summary,
    addRaw: () => summary,
    addList: () => summary,
    addTable: (table) => { rows = table.slice(1); return summary; },
    write: async () => summary,
  };
  const core = {
    summary, info: (m) => messages.push(m), warning: (m) => warnings.push(m), setFailed: (m) => { failed = m; },
  };
  const config = {
    baseBranch: BASE, spec: { autoReady: 'all' },
    labels: { devflow: 'workflow:devflow', riskLow: 'workflow:low', riskHigh: 'workflow:high', blocked: BLOCKED, inProgress: CLAIM },
    mergeGate: { enabled: true, dryRun: false, requiredChecks: ['project-ci'], method: 'squash' },
  };
  return {
    calls, warnings, comments, labelEvent,
    args: (method) => calls.filter(([name]) => name === method).map(([, args]) => args),
    action: (n) => rows.find(([number]) => number === `#${n}`)?.[1],
    reason: (n) => rows.find(([number]) => number === `#${n}`)?.[2],
    async run({ eventName = 'schedule', payload = {}, enabled = true, dryRun = false } = {}) {
      calls.length = 0;
      warnings.length = 0;
      rows = [];
      failed = undefined;
      const context = {
        repo: REPO, eventName, ref: 'refs/heads/main',
        payload: { repository: { default_branch: 'main', private: true }, ...payload },
      };
      const runGit = api('pushDelete', () => ({}));
      await gate({ github, reader, context, core, runGit, config: { ...config, mergeGate: { ...config.mergeGate, enabled, dryRun } } });
      assert.equal(failed, undefined);
    },
  };
}

test('GA1.1 the schedule evaluates the full queue with normal-pass settings in both install modes', async () => {
  const waiting = pr(1);
  const later = pr(2);
  const green = ['sha2'];
  const env = makeEnv({ prs: [waiting, later], green });
  await env.run({ eventName: 'workflow_run' });
  assert.equal(env.action(1), 'skipped');
  assert.equal(env.action(2), 'merged');
  green.push('sha1');
  await env.run({ enabled: false });
  assert.equal(env.calls.length, 0);
  await env.run({ dryRun: true });
  assert.equal(env.action(1), 'would merge');
  assert.deepEqual(env.args('merge'), []);
  await env.run();
  assert.equal(env.action(1), 'merged');
  assert.ok(env.calls.filter(([n]) => n === 'checks' || n === 'statuses').every(([, , source]) => source === 'workflow'));

  const read = (file) => readFileSync(join(__dirname, '..', file), 'utf8');
  const entryFiles = [
    '.github/workflows/devflow-merge-gate-caller.yml',
    'skills/init/templates/github/callers/devflow-merge-gate.yml',
    'skills/init/templates/github/workflows/devflow-merge-gate.yml',
  ];
  const entries = entryFiles.map((file) => read(file));
  assert.deepEqual(entries.map((text) => /^on:\n(?:  [^\n]+\n|    [^\n]+\n)*?  schedule:\n    - cron: ['"]\*\/15 \* \* \* \*['"]$/m.test(text)),
    [true, true, true], 'schedule must be declared in the repository caller and both install templates');
  for (const text of entries) {
    assert.match(text, /group: devflow-merge-gate\$\{\{ github.event_name == 'pull_request'/);
    assert.match(text, /cancel-in-progress: false/);
  }
  assert.match(entries[0], /uses: \.\/\.github\/workflows\/devflow-merge-gate\.yml/);
  assert.match(entries[0], /devflow-ref: \$\{\{ github.workflow_sha \}\}/);
  const reusable = read('.github/workflows/devflow-merge-gate.yml');
  assert.match(reusable, /^on:\n  workflow_call:/m);
  assert.match(reusable, /github.event_name != 'pull_request'/);
  assert.match(reusable, /await gate\(\{github, context, core, reader\}\)/);
});

test('GA2.1 a fresh clean read releases the recorded conflict hold and keeps an independent issue hold', async () => {
  const child = pr(2, { body: 'Closes #22', mergeable: false, mergeable_state: 'dirty' });
  const linked = issue(22, { labels: names(BLOCKED) });
  const env = makeEnv({ prs: [child], issues: [linked], green: ['sha2'] });
  await env.run();
  assert.equal(env.action(2), 'blocked');
  assert.ok(child.labels.some(({ name }) => name === BLOCKED));
  assert.ok(env.comments.some((comment) => comment.body.includes('/devflow:sync')));
  Object.assign(child, { mergeable: true, mergeable_state: 'clean' });
  await env.run();
  assert.equal(env.action(2), 'merged');
  assert.equal(child.labels.some(({ name }) => name === BLOCKED), false);
  assert.deepEqual(linked.labels, names(BLOCKED));
  assert.deepEqual(env.args('removeLabel').map((args) => args.issue_number), [2]);
  assert.ok(env.comments.some((comment) => comment.body.includes('devflow-gate:conflict-resolved')));
});

test('GA2.2 unknown mergeability, unmarked or replaced holds, and dry runs keep labels intact', async () => {
  const scenarios = [
    { name: 'unknown', mergeable: null },
    { name: 'unmarked', unmarked: true },
    { name: 'dry run', dryRun: true },
    { name: 'independently replaced', replaced: true },
  ];
  const observations = [];
  for (const scenario of scenarios) {
    const child = pr(2, { mergeable: false, mergeable_state: 'dirty' });
    const env = makeEnv({ prs: [child], green: ['sha2'] });
    if (scenario.unmarked) env.labelEvent(2, BLOCKED, 'labeled', { id: 9 });
    else await env.run();
    if (scenario.replaced) {
      env.labelEvent(2, BLOCKED, 'unlabeled', { id: 9 });
      env.labelEvent(2, BLOCKED, 'labeled', { id: 9 });
    }
    Object.assign(child, { mergeable: scenario.mergeable === null ? null : true, mergeable_state: 'clean' });
    await env.run({ dryRun: scenario.dryRun });
    assert.deepEqual(env.args('removeLabel'), [], scenario.name);
    assert.deepEqual(env.args('addLabels'), [], scenario.name);
    assert.deepEqual(env.args('merge'), [], scenario.name);
    assert.ok(child.labels.some(({ name }) => name === BLOCKED), scenario.name);
    observations.push(env.args('getPR').some((args) => args.pull_number === 2));
  }
  assert.ok(observations[0] && observations[2] && observations[3], 'recorded holds require a fresh mergeability read');
});

test('GA2 recovers conflict ownership after interrupted history reads and comment edits', async () => {
  for (const interrupted of ['events', 'editComment']) {
    for (const replaced of [false, true]) {
      const child = pr(2, { mergeable: false, mergeable_state: 'dirty' });
      let failedOnce = false;
      const env = makeEnv({
        prs: [child], green: ['sha2'],
        overrides: {
          [interrupted]: (args, original) => {
            if (!failedOnce && child.labels.some(({ name }) => name === BLOCKED)) {
              failedOnce = true;
              throw new Error('interrupted conflict record');
            }
            return original(args);
          },
        },
      });
      await env.run();
      assert.ok(failedOnce);
      assert.ok(child.labels.some(({ name }) => name === BLOCKED));
      if (replaced) {
        // Even the same account may have removed the conflict hold and applied its own new hold.
        env.labelEvent(2, BLOCKED, 'unlabeled');
        env.labelEvent(2, BLOCKED, 'labeled');
      }
      Object.assign(child, { mergeable: true, mergeable_state: 'clean' });
      await env.run();
      assert.equal(child.labels.some(({ name }) => name === BLOCKED), replaced, interrupted);
      assert.equal(env.args('merge').length, replaced ? 0 : 1, interrupted);
      assert.equal(env.args('removeLabel').length, replaced ? 0 : 1, interrupted);
    }
  }
});

test('GA2 Sync leaves conflict labels to the gate ownership check', () => {
  const sync = readFileSync(join(__dirname, '../skills/sync/SKILL.md'), 'utf8');
  const conflict = sync.split('## 3. Conflicts')[1].split('## 4. Review')[0];
  assert.match(conflict, /Leave .*labels\.blocked.* on the PR and linked issues/i);
  assert.match(conflict, /gate .*only .*hold[s]? it can verify/i);
  assert.doesNotMatch(conflict, /remove .*labels\.blocked.*from the PR/i);
});

test('GA3.1 refresh a retargeted child before judging its diff, then require checks on the new head', async () => {
  for (const stillHigh of [false, true]) {
    const child = pr(2, { body: singleStack });
    const files = { 2: ['.github/workflows/parent.yml', 'src/app.js'] };
    const ready = ['sha2'];
    const behind = {
      [`${BASE}...sha2`]: 2, 'merge-sha1...sha2': 1,
      // The base moves again after the update in the high-risk case. The child already has the parent.
      [`${BASE}...updated-sha2`]: stillHigh ? 1 : 0,
    };
    const env = makeEnv({ prs: [landed(1), child], files, behind, green: ready });
    await env.run();
    assert.equal(env.action(2), 'updated', 'a landed parent can account for high-risk files in the old diff');
    assert.deepEqual(env.args('updateBranch').map((a) => a.expected_head_sha), ['sha2']);
    assert.deepEqual(env.args('files'), []);
    assert.deepEqual(env.args('checks'), []);
    child.head.sha = 'updated-sha2';
    files[2] = stillHigh ? ['.github/workflows/child.yml'] : ['src/app.js'];
    await env.run();
    assert.deepEqual(env.args('merge'), []);
    assert.deepEqual(env.args('updateBranch'), []);
    if (stillHigh) {
      assert.match(env.reason(2), /child\.yml.*human/);
      assert.ok(child.labels.some(({ name }) => name === 'workflow:high'));
    } else {
      assert.match(env.reason(2), /waiting for project-ci/);
      assert.deepEqual(env.args('checks').map((a) => a.ref), ['updated-sha2']);
      ready.push('updated-sha2');
      await env.run();
      assert.equal(env.action(2), 'merged');
      assert.deepEqual(env.args('merge').map((a) => a.sha), ['updated-sha2']);
    }
  }
});

test('GA3 refreshes a behind integrated child missing any verified parent landing before scanning risk', async () => {
  for (const stillHigh of [true, false]) {
    const child = pr(4, { body: multiStack });
    const files = { 4: ['.github/workflows/parent.yml', 'src/app.js'] };
    const behind = { [`${BASE}...sha4`]: 3, 'merge-sha2...sha4': 1, [`${BASE}...refreshed`]: stillHigh ? 1 : 0 };
    const env = makeEnv({ prs: [landed(1), landed(2), landed(3), child], files, behind, green: ['sha4', 'refreshed'] });
    await env.run();
    assert.equal(env.action(4), 'updated');
    assert.deepEqual(env.args('updateBranch').map((a) => a.expected_head_sha), ['sha4']);
    assert.deepEqual(env.args('files'), []);
    assert.deepEqual(env.args('checks'), []);

    child.head.sha = 'refreshed';
    files[4] = stillHigh ? ['.github/workflows/child.yml'] : ['src/app.js'];
    await env.run();
    assert.equal(env.action(4), stillHigh ? 'skipped' : 'merged');
    assert.deepEqual(env.args('updateBranch'), []);
    assert.deepEqual(env.args('merge').map((a) => a.sha), stillHigh ? [] : ['refreshed']);
    if (stillHigh) assert.match(env.reason(4), /child\.yml.*human/);
    else assert.deepEqual(env.args('checks').map((a) => a.ref), ['refreshed']);
  }
});

test('GA4.1 fresh issue reads prevent an update after listing and a merge after checks', async () => {
  for (const duringChecks of [false, true]) {
    const child = pr(1, { body: 'Closes #10 and fixes #11' });
    const linked = issue(11);
    let reads = 0;
    const env = makeEnv({
      prs: [child], issues: [issue(10), linked], green: ['sha1'], behind: { [`${BASE}...sha1`]: duringChecks ? 0 : 1 },
      overrides: {
        getIssue: (args, original) => {
          if (args.issue_number === 11 && ++reads === 2 && !duringChecks) linked.labels = names(CLAIM);
          return original(args);
        },
        checks: (args, original) => {
          if (duringChecks) linked.labels = names(CLAIM);
          return original(args);
        },
      },
    });
    await env.run();
    assert.equal(env.action(1), 'deferred');
    assert.match(env.reason(1), /#11.*workflow:working/);
    assert.deepEqual(env.args('updateBranch'), []);
    assert.deepEqual(env.args('merge'), []);
  }
});

test('GA4 recognizes a colon-form closing reference before updates and merges', async () => {
  for (const behind of [1, 0]) {
    const child = pr(1, { body: behind ? 'CLOSES: #42' : 'Fixes: #42' });
    const claimed = issue(42, { labels: behind ? names(CLAIM) : [] });
    const env = makeEnv({
      prs: [child], issues: [claimed], behind: { [`${BASE}...sha1`]: behind }, green: ['sha1'],
      overrides: { checks: (args, original) => { claimed.labels = names(CLAIM); return original(args); } },
    });
    await env.run();
    assert.equal(env.action(1), 'deferred');
    assert.match(env.reason(1), /#42.*workflow:working/);
    assert.deepEqual(env.args('updateBranch'), []);
    assert.deepEqual(env.args('merge'), []);
  }
});

test('GA4.2 final PR eligibility and checked head, base and dependency inputs must still match', async () => {
  const scenarios = {
    'unchanged': () => {},
    'devflow removed': (p) => { p.labels = names('workflow:low'); },
    'low risk removed': (p) => { p.labels = names('workflow:devflow'); },
    'risk escalated': (p) => p.labels.push(...names('workflow:high')),
    'blocked': (p) => p.labels.push(...names(BLOCKED)),
    'untrusted decisions': (p) => p.labels.push(...names('decisions:review')),
    'draft': (p) => { p.draft = true; },
    'closed': (p) => { p.state = 'closed'; },
    'head changed': (p) => { p.head.sha = 'new-head'; },
    'base retargeted': (p) => { p.base.ref = 'other'; },
    'base advanced': (p) => { p.base.sha = 'new-base'; },
    'linked issues changed': (p) => { p.body = 'Closes #12'; },
    'issue dependencies changed': (p, i) => { i.body = 'Depends on #20'; },
  };
  const outcomes = [];
  for (const [scenario, change] of Object.entries(scenarios)) {
    const child = pr(1, { body: 'Closes #11' });
    const linked = issue(11);
    const env = makeEnv({
      prs: [child], issues: [linked, issue(20, { state: 'closed' })], green: ['sha1'],
      overrides: { checks: (args, original) => { change(child, linked); return original(args); } },
    });
    await env.run();
    if (scenario === 'unchanged') {
      assert.equal(env.action(1), 'merged');
      assert.deepEqual(env.args('merge').map((a) => a.sha), ['sha1']);
      assert.ok(env.calls.map(([n]) => n).lastIndexOf('getPR') > env.calls.findIndex(([n]) => n === 'checks'),
        'the unchanged candidate must also receive a final PR read');
    }
    outcomes.push([scenario, env.action(1), env.args('merge').length]);
  }
  assert.deepEqual(outcomes, Object.keys(scenarios).map((scenario) =>
    [scenario, scenario === 'unchanged' ? 'merged' : 'deferred', scenario === 'unchanged' ? 1 : 0]));
});

test('GA5.1 a retarget failure warns, keeps the branch, and cannot consume another merge', async () => {
  const children = [3, 4].map((n) => pr(n, { base: ref('feat/1', 'sha1') }));
  const env = makeEnv({
    prs: [pr(1), pr(2), ...children], green: ['sha1', 'sha2'],
    overrides: {
      retarget: (args, original) => {
        if (args.pull_number === 3) throw new Error('retarget denied');
        return original(args);
      },
    },
  });
  await env.run();
  assert.equal(env.action(1), 'merged');
  assert.equal(env.action(2), 'deferred');
  assert.deepEqual(env.args('merge').map((a) => a.pull_number), [1]);
  assert.deepEqual(env.args('retarget').map((a) => a.pull_number), [3, 4]);
  assert.ok(env.warnings.some((warning) => /#3.*retarget denied/.test(warning)));
  assert.deepEqual(env.args('deleteRef'), []);
  assert.deepEqual(env.args('pushDelete'), []);
});

test('GA5.2 an absent ref is successful cleanup and a surviving ref warns after the merge', async () => {
  const outcomes = [];
  for (const absent of [true, false]) {
    const env = makeEnv({
      prs: [pr(1)], green: ['sha1'],
      overrides: {
        pushDelete: () => { throw new Error('delete rejected'); },
        getRef: (args, original) => {
          if (absent) throw Object.assign(new Error('Not Found'), { status: 404 });
          return original(args);
        },
      },
    });
    await env.run();
    assert.equal(env.args('pushDelete').length, 1);
    outcomes.push([env.action(1), env.warnings.some((warning) => /delete rejected/.test(warning))]);
  }
  assert.deepEqual(outcomes, [['merged', false], ['merged', true]]);
});

test('GA5 keeps a merged branch used as an open PR head or base', async () => {
  for (const side of ['head', 'base']) {
    const parent = pr(1);
    const other = pr(2, { labels: [], [side]: parent.head });
    const env = makeEnv({
      prs: [parent, other], green: ['sha1'],
      overrides: {
        // A new stacked PR appeared after the retarget phase.
        list: (args, original) => args.base ? [] : original(args),
      },
    });
    await env.run();
    assert.equal(env.action(1), 'merged');
    assert.deepEqual(env.args('deleteRef'), []);
    assert.deepEqual(env.args('pushDelete'), []);
  }
});

test('GA5 branch deletion leases the merged SHA and preserves a concurrent push', async () => {
  let branchTip = 'sha1';
  const env = makeEnv({
    prs: [pr(1)], green: ['sha1'],
    overrides: {
      pushDelete: (args) => {
        branchTip = 'new-commit';
        assert.ok(args.includes('--force-with-lease=refs/heads/feat/1:sha1'));
        assert.ok(args.includes(':refs/heads/feat/1'));
        throw new Error('stale info');
      },
      deleteRef: () => { branchTip = null; },
      getRef: () => ({ object: { sha: branchTip } }),
    },
  });
  await env.run();
  assert.equal(env.action(1), 'merged');
  assert.equal(branchTip, 'new-commit');
  assert.equal(env.args('pushDelete').length, 1);
  assert.deepEqual(env.args('deleteRef'), []);
  assert.ok(env.warnings.some((warning) => /could not delete.*stale info/.test(warning)));
});

test('GA5.3 the same-repo close pass closes the issue before auto-readying the epic', async () => {
  const parent = pr(1, { body: 'Closes #11' });
  const parentIssue = issue(11, { body: 'Epic: #10' });
  const dependent = issue(12, { body: 'Epic: #10\nDepends on #11' });
  const sibling = issue(13, { body: 'Epic: #10' });
  const env = makeEnv({
    prs: [parent], issues: [issue(10, { labels: names('epic:approved') }), parentIssue, dependent, sibling], green: ['sha1'],
  });
  await env.run();
  assert.equal(env.action(1), 'merged');
  assert.equal(parentIssue.state, 'open');
  const normalReady = env.args('addLabels');
  await env.run({ eventName: 'pull_request', payload: { action: 'closed', pull_request: parent } });
  assert.equal(parentIssue.state, 'closed');
  const order = env.calls.map(([name]) => name);
  assert.ok(order.indexOf('closeIssue') < order.indexOf('addLabels'));
  assert.equal(env.comments.filter((c) => c.issue_number === 12 && c.body.includes('devflow-auto-ready')).length, 1);
  assert.deepEqual(normalReady, [], 'the normal pass leaves all same-repo auto-ready writes to the close pass');
  await env.run({ eventName: 'pull_request', payload: { action: 'closed', pull_request: parent } });
  assert.equal(env.comments.filter((c) => c.issue_number === 12 && c.body.includes('devflow-auto-ready')).length, 1);
});

test('GA5 scheduled recovery runs a missed close pass when the non-default base lacks the workflow', async () => {
  const parent = { ...landed(1), body: 'Closes #11' };
  const unmerged = pr(2, { state: 'closed', merged: false, body: 'Closes #22' });
  const unrelated = issue(22);
  const linked = issue(11, { body: 'Epic: #10' });
  const dependent = issue(12, { body: 'Epic: #10\nDepends on #11' });
  let workflowMissing = false;
  const env = makeEnv({
    prs: [parent, unmerged],
    issues: [issue(10, { labels: names('epic:approved') }), linked, dependent, unrelated],
    overrides: {
      content: ({ ref }, original) => {
        assert.equal(ref, BASE);
        if (workflowMissing) throw Object.assign(new Error('not found'), { status: 404 });
        return original();
      },
    },
  });
  await env.run();
  assert.equal(linked.state, 'open', 'an installed close workflow owns the close pass');
  workflowMissing = true;
  await env.run({ dryRun: true });
  assert.equal(linked.state, 'open');
  assert.deepEqual(env.args('addLabels'), []);
  await env.run({ payload: { repository: undefined } });
  assert.equal(linked.state, 'closed');
  assert.equal(unrelated.state, 'open');
  assert.deepEqual(env.args('merge'), []);
  assert.deepEqual(env.args('closeIssue').map(({ issue_number }) => issue_number), [11]);
  const order = env.calls.map(([name]) => name);
  assert.ok(order.indexOf('closeIssue') < order.indexOf('addLabels'));
  assert.deepEqual(env.args('addLabels').map(({ issue_number }) => issue_number), [12]);
  await env.run();
  assert.deepEqual(env.args('closeIssue'), []);
  assert.equal(env.comments.filter((c) => c.issue_number === 12 && c.body.includes('devflow-auto-ready')).length, 1);
});

test('GA5 close pass requires a fresh merge after the last reopen and complete issue history', async () => {
  const cases = [
    { reopened: '2025-12-31T00:00:00Z', closes: true },
    { reopened: '2026-01-01T00:00:00Z' },
    { reopened: '2026-01-02T00:00:00Z' },
    { historyError: true },
    { freshBase: 'other' },
    { created: '2026-01-02T00:00:00Z' },
  ];
  for (const scenario of cases) {
    const parent = { ...landed(1), body: 'Closes #11' };
    const linked = issue(11, { created_at: scenario.created });
    const env = makeEnv({
      prs: [parent], issues: [linked],
      overrides: {
        events: ({ issue_number, per_page }) => {
          assert.equal(issue_number, 11);
          assert.equal(per_page, 100);
          if (scenario.historyError) throw new Error('incomplete history');
          return scenario.reopened ? [{ event: 'reopened', created_at: scenario.reopened }] : [];
        },
        getPR: (args, original) => scenario.freshBase ? landed(args.pull_number, scenario.freshBase) : original(args),
      },
    });
    await env.run({ eventName: 'pull_request', payload: { action: 'closed', pull_request: parent } });
    assert.equal(env.args('getPR')[0]?.pull_number, 1);
    assert.equal(linked.state, scenario.closes ? 'closed' : 'open', JSON.stringify(scenario));
  }
});

test('GA6.1 every integrated parent must be verified in the configured base by an individual read', async () => {
  const implicit = pr(3, { labels: [] });
  const child = pr(4, { body: `Closes #14\n\n${multiStack}` });
  const env = makeEnv({
    prs: [landed(1), landed(2), implicit, child],
    issues: [issue(14, { body: 'Depends on #10' }), issue(10, { state: 'closed' })], green: ['sha4'],
  });
  const waiting = [];
  for (const variant of [implicit, pr(3, { labels: [], state: 'closed', merged: false }), landed(3, 'other')]) {
    Object.assign(implicit, variant);
    await env.run();
    waiting.push([env.action(4), env.reason(4), env.args('merge').length]);
    // Keep GitHub state open in the fixture so each parent variant gets its own evaluation.
    child.state = 'open';
  }
  assert.deepEqual(waiting.map(([action, , count]) => [action, count]), Array(3).fill(['skipped', 0]));
  for (const [, reason] of waiting) assert.match(reason, /parent PR #3/);
  Object.assign(implicit, landed(3));
  await env.run();
  const individuallyRead = new Set(env.args('getPR').map((a) => a.pull_number));
  assert.deepEqual(individuallyRead, new Set([1, 2, 3, 4]));
  assert.equal(env.action(4), 'merged');
});
