'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { createHash } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const gate = require('../skills/init/templates/github/scripts/devflow-merge-gate.cjs');

const read = (file) => fs.readFileSync(path.join(__dirname, '..', file), 'utf8');
const COPY = 'skills/init/templates/github/workflows/claude-code-review.yml';
const CALLERS = [
  'skills/init/templates/github/callers/claude-code-review.yml',
  '.github/workflows/claude-code-review.yml',
];
const REUSABLE = '.github/workflows/devflow-review.yml';
const HELPER = path.join(__dirname, '../bin/devflow-review');
const REPO = 'acme/shop';
const PR = {
  number: 7, state: 'open', draft: false, mergeable: true, mergeable_state: 'clean', body: '',
  labels: [{ name: 'devflow' }, { name: 'risk:low' }],
  head: { sha: 'a'.repeat(40), ref: 'fix/7-review', repo: { full_name: REPO } },
  base: { sha: 'b'.repeat(40), ref: 'release/next', repo: { full_name: REPO } },
};
const PARENT = 'c'.repeat(40);
const TREE = 'd'.repeat(40);
const RUN = 'https://github.com/acme/shop/actions/runs/23/attempts/2';
const REVIEW = 'devflow/review';
const baseKey = (base) => createHash('sha256').update(base).digest('hex');
const description = (label, base = PR.base.ref, number = PR.number) => `${label} [#${number}:${baseKey(base)}]`;
const status = (state, label, base, number) => ({
  id: 91, context: REVIEW, creator: { login: 'github-actions[bot]' }, state,
  description: description(label, base, number), target_url: RUN,
});
const retryable = status('failure', 'No verdict (retryable)');
const marker = (over = {}, login = 'claude[bot]', id = 1, type = 'Bot') => ({
  id, user: { type, login }, updated_at: `2026-11-30T00:00:${String(id).padStart(2, '0')}Z`,
  body: `Review summary\n<!-- devflow-verdict ${JSON.stringify({
    pr: PR.number, sha: PR.head.sha, base: PR.base.ref, runId: '23', runAttempt: '2', attempt: 1,
    verdict: 'pass', critical: 0, warning: 0, ...over,
  })} -->`,
});

function helper() {
  assert.ok(fs.existsSync(HELPER), 'a shared review helper implements the Doctor and Sync decisions');
  return require(HELPER);
}

test('RV1.1 init and upgrade explain App installation and OAuth for both modes', () => {
  const init = read('skills/init/SKILL.md');
  const [fresh, upgrade] = init.split('\n## Upgrade');
  for (const [phase, content] of [['fresh init', fresh], ['upgrade', upgrade]]) {
    assert.match(content, /install[^\n]*Claude GitHub App[^\n]*(target repository|this repository)/i, phase);
    assert.match(content, /CLAUDE_CODE_OAUTH_TOKEN/, phase);
    assert.match(content, /reusable/i, phase);
    assert.match(content, /copy/i, phase);
    assert.match(content, /mention/i, phase);
  }
});

test('RV1.1 Doctor distinguishes completed App evidence, setup failure, unknown and off', () => {
  const doctor = read('skills/doctor/SKILL.md');
  assert.match(doctor, /GitHub review setup/i, 'Doctor runs a read-only review setup check');
  const { reviewSetup } = helper();
  const run = { status: 'completed', repository: { full_name: REPO }, html_url: RUN };
  const verdict = { ...run, steps: [{ name: 'Publish verified devflow/review status', conclusion: 'success' }] };
  const failed = { ...run, logs: 'App token exchange failed: Claude Code is not installed on this repository.' };
  const check = (runs, enabled = true) => reviewSetup({ repository: REPO, enabled, runs });
  assert.deepEqual(check([verdict]), { status: 'ok', url: RUN }, 'a changes verdict also makes the publisher succeed');
  const { repository: _repository, ...compactRun } = verdict;
  assert.deepEqual(check([compactRun]), { status: 'ok', url: RUN }, 'MCP omits the repository object');
  assert.deepEqual(check([failed, verdict]), {
    status: 'fail', url: RUN, reason: 'Claude Code is not installed on this repository',
  }, 'a newer explicit setup failure takes priority');
  for (const runs of [[], [{ ...verdict, status: 'in_progress' }], [{ ...verdict, repository: { full_name: 'other/shop' } }],
    [{ ...compactRun, html_url: RUN.replace(REPO, 'other/shop') }]]) {
    assert.deepEqual(check(runs), { status: 'unknown' });
  }
  assert.deepEqual(check([failed], false), { status: 'off' });
  assert.match(doctor, /sample PR/i);
  assert.match(doctor, /read-only[^\n]*--fix/i);
});

test('RV1.1 split-base installs deploy identical review workflows and Doctor identifies validation failures', () => {
  const [fresh, upgrade] = read('skills/init/SKILL.md').split('\n## Upgrade');
  for (const phase of [fresh, upgrade]) {
    assert.match(phase, /byte-identical[^\n]*review workflow[^\n]*default branch[^\n]*baseBranch/i);
  }
  const doctor = read('skills/doctor/SKILL.md');
  assert.match(doctor, /workflow validation[^\n]*default branch[^\n]*baseBranch/i);
  const result = helper().reviewSetup({ repository: REPO, enabled: true, runs: [{
    status: 'completed', html_url: RUN,
    logs: 'App token exchange failed: 401 Unauthorized - Workflow validation failed. The workflow file must exist and have identical content.',
  }] });
  assert.deepEqual(result, { status: 'fail', url: RUN, reason: 'Workflow validation failed' });
});

test('RV5.1 upgrade plans the review retry permission for unattended Sync', () => {
  const upgrade = read('skills/init/SKILL.md').split('\n## Upgrade')[1];
  assert.match(upgrade, /devflow-setup[^\n]*allow[^\n]*GitHub MCP prefix/i);
  assert.match(upgrade, /\.claude\/settings\.json[^\n]*diff[^\n]*devflow-review/i);
  assert.match(upgrade, /approved allow-list changes[^\n]*\.claude\/settings\.json/i);
});

function evaluate(expr, github, steps = {}, env = {}, failed = false) {
  const condition = expr.replace(/^\$\{\{\s*|\s*\}\}$/g, '');
  return new Function('github', 'steps', 'env', 'vars', 'always', 'cancelled', 'success', 'failure',
    `return (${condition})`)(github, steps, env, { DEVFLOW_REVIEW_BOT: env.CONFIGURED_BOT },
    () => true, () => false, () => !failed, () => failed);
}

test('RV2.1 the copy and both callers isolate unrelated edits and review base edits at the same SHA', () => {
  const job = (yaml) => yaml.slice(yaml.indexOf('\njobs:'));
  assert.equal(job(read(REUSABLE)), job(read(COPY)));
  for (const file of [COPY, ...CALLERS]) {
    const yaml = read(file);
    const types = /^    types: \[(.*)\]$/m.exec(yaml)[1].split(', ');
    assert.ok(types.includes('edited'), `${file} dispatches base retargets`);
    const group = /^  group: (.*)$/m.exec(yaml)[1];
    const condition = /^    if: (.*)$/m.exec(yaml)[1];
    const event = (action, changes, draft = false) => ({
      run_id: '23', event: { action, changes, pull_request: { ...PR, draft } },
    });
    const forEvent = (payload) => group.replace(/\$\{\{.*?\}\}/g, (expr) => evaluate(expr, payload));
    const opened = event('opened', { base: { ref: { from: null } } });
    const retarget = event('edited', { base: { ref: { from: 'stack/parent' } } });
    assert.ok(evaluate(condition, retarget), `${file} reviews the retarget`);
    assert.equal(forEvent(retarget), forEvent(opened));
    assert.equal(Boolean(evaluate(condition, event('opened', {}, true))), false, `${file} skips drafts`);
    for (const field of ['title', 'body']) {
      const edited = event('edited', { base: { ref: { from: null } }, [field]: { from: 'before' } });
      assert.equal(Boolean(evaluate(condition, edited)), false, `${file} skips ${field} edits`);
      assert.notEqual(forEvent(edited), forEvent(opened), `${file} cannot cancel active review on ${field} edit`);
    }
  }
});

async function gateVerdict(statuses, { ci = 'success', runs = [], retargetBeforeMerge = false, duringThreads, expectedReadCount = 1 } = {}) {
  const calls = [];
  const listed = PR;
  const data = (value) => async () => ({ data: value });
  let reads = 0;
  const github = {
    paginate: async (fn, params) => (await fn(params)).data,
    graphql: async () => {
      if (duringThreads) statuses = duringThreads;
      return { repository: { pullRequest: { reviewThreads: { nodes: [] } } } };
    },
    rest: {
      pulls: {
        list: data([listed]), listFiles: data([]),
        get: async () => ({ data: ++reads === 2 && retargetBeforeMerge ? { ...PR, base: { ref: 'stack/parent' } } : PR }),
        merge: () => assert.fail('gate cannot merge after a retarget'),
      },
      issues: { listForRepo: data([]), listComments: data([]) },
      repos: {
        compareCommitsWithBasehead: data({ behind_by: 0 }),
        listCommitStatusesForRef: async ({ ref }) => {
          calls.push(ref);
          return { data: statuses };
        },
      },
      checks: { listForRef: data([{ name: 'CI', status: 'completed', conclusion: ci }, ...runs]) },
    },
  };
  let row;
  const summary = {
    addHeading: () => summary, addRaw: () => summary,
    addTable: (rows) => { row = rows[1]; return summary; }, write: async () => {},
  };
  await gate({ github, context: { repo: { owner: 'acme', repo: 'shop' }, payload: {} },
    core: { summary, info() {}, warning: assert.fail, setFailed: assert.fail },
    config: { baseBranch: PR.base.ref, review: { github: true },
      mergeGate: { enabled: true, dryRun: !retargetBeforeMerge && !duringThreads, requiredChecks: [REVIEW, 'CI'] } },
  });
  assert.deepEqual(calls, Array(expectedReadCount).fill(PR.head.sha), 'read statuses on the fresh PR head');
  if (retargetBeforeMerge) assert.match(row[2], /stacked on stack\/parent/);
  return row[1];
}

test('RV2.2 a review pass must match the current PR and base, and the other checks must pass', async () => {
  const pass = status('success', 'Review passed');
  const old = status('success', 'Review passed', 'stack/parent');
  const unbound = { ...pass, description: 'Review passed' };
  const greenRun = { name: REVIEW, status: 'completed', conclusion: 'success' };
  for (const statuses of [[old], [unbound], [status('pending', 'Review in progress'), pass], [old, pass], []]) {
    assert.equal(await gateVerdict(statuses, { runs: [greenRun] }), 'skipped', JSON.stringify(statuses));
  }
  assert.equal(await gateVerdict([pass]), 'would merge');
  assert.equal(await gateVerdict([pass], { ci: 'failure' }), 'skipped');
  assert.equal(await gateVerdict([status('failure', '1 critical, 0 warning', PR.base.ref, 8), pass]), 'would merge');
  assert.equal(await gateVerdict([pass], { retargetBeforeMerge: true, expectedReadCount: 2 }), 'deferred');
});

test('RV2.2 the gate rejects a pass superseded while reading review threads', async () => {
  const pass = status('success', 'Review passed');
  const pending = status('pending', 'Review in progress');
  assert.equal(await gateVerdict([pass], { duringThreads: [pending, pass], expectedReadCount: 2 }), 'skipped');
});

const AsyncFunction = Object.getPrototypeOf(async () => {}).constructor;
const stepsOf = (yaml) => yaml.slice(yaml.indexOf('\n    steps:\n')).trimEnd().split(/\n(?=      - name:)/).slice(1);

async function reviewRun({
  action = 'opened', outcomes = [], conclusions = [], comments = [], live = PR, enabled = true, bot,
  sha = PR.head.sha, parents = [PARENT, PR.base.sha],
  parentStatuses = action === 'synchronize' ? [status('success', 'Review passed')] : [],
  files = [], unreadable = false, mergedTree = TREE,
} = {}) {
  const publications = [];
  const attempts = [];
  const gitCalls = [];
  const lookups = [];
  const stepResults = { flag: { outputs: { enabled: String(enabled) } } };
  const repo = { owner: 'acme', repo: 'shop' };
  let jobFailed = false;
  const context = { repo, runId: 23, serverUrl: 'https://github.com', eventName: 'pull_request',
    payload: { action, pull_request: PR, before: PARENT } };
  const commit = { sha, parents: parents.map((sha) => ({ sha })), committer: { login: 'web-flow' },
    commit: { tree: { sha: TREE } } };
  const github = {
    paginate: (fn, params) => fn(params),
    rest: {
      issues: { listComments: async () => comments[attempts.length - 1] || [] },
      pulls: { get: async () => ({ data: live }), listCommits: async () => [{ sha: PARENT, parents: [] }, commit] },
      repos: {
        compareCommitsWithBasehead: async () => ({ data: { files } }),
        getCommit: async ({ ref }) => {
          lookups.push(ref);
          if (unreadable) throw new Error('commit unavailable');
          return { data: commit };
        },
        listCommitStatusesForRef: async () => parentStatuses,
        createCommitStatus: async (args) => { publications.push(args); },
      },
    },
  };
  const fakeRequire = (name) => name.replace(/^node:/, '') === 'child_process' ? {
    execFileSync: (cmd, args) => {
      gitCalls.push([cmd, ...args]);
      if (unreadable) throw new Error('commit unavailable');
      if (args.includes('merge-tree')) return mergedTree + '\n';
      if (args.includes('diff')) return files.map((file) => file.filename).filter((name) => args.includes(name)).join('\n');
      return '';
    },
  } : require(name);
  const actionContext = { event: context.payload, run_id: '23', run_attempt: '2', repository: REPO };
  const aliases = new Map();
  for (const [index, step] of stepsOf(read(COPY)).entries()) {
    const name = /^      - name: (.*)$/m.exec(step)[1];
    if (/Read review.github|Checkout repository/.test(name)) continue;
    const id = /^        id: (\S+)$/m.exec(step)?.[1] || `step${index}`;
    const outputs = {};
    const result = stepResults[id] = { outputs, outcome: 'skipped' };
    // Actions resolves outputs of not-yet-run or skipped steps to an empty string.
    for (const [, key, field] of step.matchAll(/steps\.(\w+)\.(?:outputs\.(\w+)|outcome)/g)) {
      stepResults[key] ??= { outputs: {}, outcome: 'skipped' };
      if (field) stepResults[key].outputs[field] ??= '';
    }
    const condition = /^        if: (.*)$/m.exec(step)?.[1] || '';
    const env = { GITHUB_RUN_ATTEMPT: '2', GITHUB_RUN_ID: '23', CONFIGURED_BOT: bot };
    const script = /^          script: (?:&(\w+) )?\|\n([\s\S]*)$/m.exec(step);
    if (script?.[1]) aliases.set(script[1], script[2]);
    if ((jobFailed && !/always\(|failure\(|cancelled\(/.test(condition)) ||
        (condition && !evaluate(condition, actionContext, stepResults, env, jobFailed))) continue;
    for (const [, key, value] of step.matchAll(/^          ([A-Z_]+): (.*)$/gm)) {
      env[key] = value.startsWith('${{') ? evaluate(value, actionContext, stepResults, env, jobFailed) : value.replace(/^'|'$/g, '');
    }
    result.outcome = 'success';
    if (step.includes('uses: anthropics/claude-code-action@')) {
      attempts.push(name);
      result.outcome = outcomes[attempts.length - 1] || 'success';
      outputs.conclusion = conclusions[attempts.length - 1] ?? result.outcome;
      if (result.outcome === 'failure' && !step.includes('continue-on-error: true')) jobFailed = true;
      continue;
    }
    const body = script?.[2] ?? aliases.get(/^          script: \*(\w+)$/m.exec(step)?.[1]);
    assert.ok(body, `${name} has a runnable script`);
    const core = {
      setOutput: (k, v) => { outputs[k] = String(v); }, info() {}, warning() {},
      setFailed: () => { result.outcome = 'failure'; jobFailed = true; },
    };
    await new AsyncFunction('github', 'context', 'core', 'process', 'require', body)(github, context, core, { env }, fakeRequire);
  }
  return { publications, attempts, gitCalls, lookups, jobFailed };
}

test('RV3.1 the newest valid configured App marker wins within this attempt', async () => {
  const valid = marker({ verdict: 'changes', critical: 1 });
  const wrong = [
    marker({}, 'other[bot]', 9), marker({}, 'human', 8, 'User'),
    { ...marker({}, undefined, 7), body: '<!-- devflow-verdict {bad json} -->' },
    marker({ sha: PARENT }, undefined, 6), marker({ base: 'stack/parent' }, undefined, 5),
    marker({ runId: '22' }, undefined, 4), marker({ runAttempt: '1' }, undefined, 3),
    marker({ attempt: 2 }, undefined, 2),
  ];
  for (const invalid of wrong) {
    const result = await reviewRun({ comments: [[valid, invalid]] });
    assert.equal(result.publications.at(-1).state, 'failure');
    assert.equal(result.publications.at(-1).description, description('1 critical, 0 warning'), invalid.body);
    assert.equal(result.attempts.length, 1);
  }
  const custom = await reviewRun({ bot: 'custom[bot]', comments: [[marker({}, 'custom[bot]'), marker({}, undefined, 2)]] });
  assert.equal(custom.publications.at(-1).state, 'success');
  const newest = await reviewRun({ comments: [[marker(), marker({ verdict: 'changes', critical: 1 }, undefined, 2)]] });
  assert.equal(newest.publications.at(-1).description, description('1 critical, 0 warning'));
});

test('RV3.1 a failed attempt cannot publish its own or a prior run pass', async () => {
  const result = await reviewRun({ outcomes: ['failure', 'success'], conclusions: ['', 'failure'], comments: [
    [marker({ runAttempt: '1' })], [marker({ attempt: 2 })],
  ] });
  assert.deepEqual(result.publications.map((s) => s.state), ['pending', 'failure']);
  assert.equal(result.publications.at(-1).description, retryable.description);
});

test('RV3.1 a superseded or closed PR receives no final status', async () => {
  for (const live of [{ ...PR, base: { ...PR.base, ref: 'old' } },
    { ...PR, head: { ...PR.head, sha: PARENT } }, { ...PR, state: 'closed' }]) {
    // The PR changes after the pending status was written.
    let reads = 0;
    const duringReview = new Proxy(live, { get: (target, key) => {
      if (key === 'state') reads++;
      return (reads <= 1 ? PR : target)[key];
    } });
    const result = await reviewRun({ live: duringReview, comments: [[marker()]] });
    assert.ok(result.publications.every((s) => s.state === 'pending'), 'stale run may not publish a final status');
  }
});

test('RV4.1 failed action then a pass on the second attempt publishes one success', async () => {
  const result = await reviewRun({ outcomes: ['failure', 'success'], comments: [[], [marker({ attempt: 2 })]] });
  assert.equal(result.attempts.length, 2);
  assert.deepEqual(result.publications.map((s) => s.state), ['pending', 'success']);
  assert.equal(result.publications.at(-1).target_url, RUN);
  assert.equal(result.publications.at(-1).description, description('Review passed'));
});

test('RV4.1 two missing verdicts publish a retryable failure with the run link', async () => {
  const result = await reviewRun();
  assert.equal(result.attempts.length, 2);
  assert.deepEqual(result.publications.map((s) => s.state), ['pending', 'failure']);
  assert.equal(result.publications.at(-1).target_url, RUN);
  assert.equal(result.publications.at(-1).description, retryable.description);
  const off = await reviewRun({ enabled: false });
  assert.deepEqual(off.attempts, []);
  assert.deepEqual(off.publications, []);
});

test('RV4.1 a valid changes verdict ends after one attempt', async () => {
  const result = await reviewRun({ comments: [[marker({ verdict: 'changes', warning: 2 })]] });
  assert.equal(result.attempts.length, 1);
  assert.deepEqual(result.publications.map((s) => s.state), ['pending', 'failure']);
  assert.equal(result.publications.at(-1).description, description('0 critical, 2 warning'));
  assert.equal(result.jobFailed, false, 'an App findings verdict is evidence that review setup works');
});

test('RV5.1 Sync requests one normal push for the exact retryable PR snapshot', () => {
  const sync = read('skills/sync/SKILL.md');
  assert.match(sync, /No verdict \(retryable\)/, 'Sync handles the retryable review status');
  assert.match(sync, /devflow-review[^\n]*retry/);
  const { retryReview } = helper();
  const snapshot = (review = retryable, pr = PR, sha = pr.head.sha) => ({
    pr, status: { sha, statuses: [review] },
  });
  const current = snapshot();
  const run = (over = {}, commits = []) =>
    retryReview({ repository: REPO, initial: current, current, ...over }, {
      hasRetry: (trailer) => commits.includes(trailer),
    });
  const trailer = `Devflow-Review-Retry: ${PR.number} ${baseKey(PR.base.ref)}`;
  assert.deepEqual(run(), { action: 'retry', branch: PR.head.ref, headSha: PR.head.sha, trailer, url: RUN });
  const retryHead = snapshot(retryable, { ...PR, head: { ...PR.head, sha: PARENT } });
  assert.deepEqual(run({ initial: retryHead, current: retryHead }, [trailer]), { action: 'exhausted', url: RUN });
  for (const over of [
    { current: snapshot(retryable, PR, PARENT) },
    { current: snapshot(status('pending', 'Review in progress')) },
    { current: snapshot(status('failure', '1 critical, 0 warning')), hasFindings: true },
    { hasFindings: true }, { pushedCode: true },
    { current: snapshot(retryable, { ...PR, base: { ...PR.base, ref: 'retarget' } }) },
  ]) assert.deepEqual(run(over), { action: 'skip' }, JSON.stringify(over));
  const { id: _id, creator: _creator, ...compact } = retryable;
  const compactStatus = { ...compact, created_at: '2026-11-30T00:00:00Z', updated_at: '2026-11-30T00:00:00Z' };
  const compactSnapshot = snapshot(compactStatus);
  assert.equal(run({ initial: compactSnapshot, current: compactSnapshot }).action, 'retry');
  assert.deepEqual(run({ initial: compactSnapshot, current: snapshot({ ...compactStatus, updated_at: '2026-11-30T00:01:00Z' }) }),
    { action: 'skip' });
});

function reviewRepo(t) {
  assert.ok(fs.existsSync(HELPER), 'Sync provides the empty-commit retry command');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devflow-review-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const work = path.join(dir, 'work');
  const remote = path.join(dir, 'remote.git');
  const fixture = path.join(dir, 'api.json');
  const cli = path.join(dir, 'gh');
  fs.writeFileSync(cli, `#!${process.execPath}
const assert = require('node:assert/strict');
const state = JSON.parse(require('node:fs').readFileSync(process.env.DEVFLOW_REVIEW_API_FIXTURE, 'utf8'));
const args = process.argv.slice(2);
assert.equal(args[0], 'api');
const endpoint = args.find((arg) => arg.startsWith('repos/'));
if (endpoint === 'repos/acme/shop/pulls/7') {
  console.log(JSON.stringify(state.pr));
} else {
  assert.equal(endpoint, 'repos/acme/shop/commits/' + state.pr.head.sha + '/statuses?per_page=100');
  assert.ok(args.includes('--paginate') && args.includes('--slurp'));
  console.log(JSON.stringify(state.pages));
}
`, { mode: 0o755 });
  const env = { ...process.env, PATH: dir + path.delimiter + process.env.PATH, DEVFLOW_REVIEW_API_FIXTURE: fixture };
  const cmd = (cwd, file, args, input) =>
    execFileSync(file, args, { cwd, env, input, encoding: 'utf8', stdio: 'pipe' }).trim();
  const git = (...args) => cmd(work, 'git', args);
  cmd(dir, 'git', ['init', '--quiet', '--bare', remote]);
  cmd(dir, 'git', ['init', '--quiet', '-b', PR.head.ref, work]);
  git('config', 'user.name', 'Devflow Test');
  git('config', 'user.email', 'test@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  git('remote', 'add', 'project', remote);
  fs.mkdirSync(path.join(work, '.claude'));
  fs.writeFileSync(path.join(work, '.claude/devflow.json'), JSON.stringify({
    baseBranch: PR.base.ref, review: { github: true }, github: { remote: 'project' },
  }));
  git('add', '.claude/devflow.json');
  git('commit', '-m', 'Initial code');
  git('push', 'project', PR.head.ref);
  const remoteHead = () => cmd(dir, 'git', ['--git-dir', remote, 'rev-parse', PR.head.ref]);
  const head = remoteHead();
  const snapshot = (sha, base = PR.base.ref, entry = status('failure', 'No verdict (retryable)', base)) => ({
    pr: { ...PR, head: { ...PR.head, sha }, base: { ...PR.base, ref: base } },
    status: { sha, statuses: [entry] },
  });
  const setApi = (pr, pages) => fs.writeFileSync(fixture, JSON.stringify({ pr, pages }));
  const invoke = (command, input) => JSON.parse(cmd(work, process.execPath, [HELPER, command], JSON.stringify(input)));
  const retry = (initial, current = initial, live = current) => {
    setApi(live.pr, [live.status.statuses]);
    return invoke('retry', { repository: REPO, initial, current });
  };
  return { cmd, dir, git, head, invoke, remote, remoteHead, retry, setApi, snapshot, work };
}

test('RV5.1 the retry command pushes one empty commit and resets the allowance after a code or base change', (t) => {
  const { git, head, remoteHead, retry, snapshot, work } = reviewRepo(t);
  for (const entry of [status('pending', 'Review in progress'), status('failure', '1 critical, 0 warning'),
    status('failure', 'No verdict (retryable)', 'stale/base')]) {
    assert.deepEqual(retry(snapshot(head, PR.base.ref, entry)), { action: 'skip' });
    assert.equal(remoteHead(), head);
  }
  const pushed = retry(snapshot(head));
  assert.equal(pushed.action, 'pushed');
  assert.equal(pushed.sha, remoteHead());
  assert.equal(git('rev-parse', 'HEAD^'), head);
  assert.equal(git('diff', '--name-only', head, 'HEAD'), '');
  assert.match(git('log', '-1', '--format=%B'), /Devflow-Review-Retry: 7 [a-f0-9]{64}/);
  assert.deepEqual(retry(snapshot(pushed.sha)), { action: 'exhausted', url: RUN });
  assert.equal(remoteHead(), pushed.sha);
  assert.deepEqual(retry(snapshot(head)), { action: 'skip' }, 'stale reader cannot push again');

  const retargeted = retry(snapshot(pushed.sha, 'another/base'));
  assert.equal(retargeted.action, 'pushed');
  git('commit', '--allow-empty', '-m', 'Unrelated empty commit');
  git('push', 'project', PR.head.ref);
  assert.deepEqual(retry(snapshot(remoteHead(), 'another/base')), { action: 'exhausted', url: RUN });
  fs.writeFileSync(path.join(work, 'code.txt'), 'Changed code\n');
  git('add', 'code.txt');
  git('commit', '-m', 'Change the code');
  git('push', 'project', PR.head.ref);
  assert.equal(retry(snapshot(remoteHead(), 'another/base')).action, 'pushed');
});

test('RV5.1 retry re-reads the PR and review status after preparing its empty commit', (t) => {
  const { git, head, remoteHead, retry, snapshot } = reviewRepo(t);
  const before = snapshot(head);
  const closed = { ...before, pr: { ...before.pr, state: 'closed' } };
  assert.deepEqual(retry(before, before, closed), { action: 'skip' });
  assert.equal(remoteHead(), head);
  assert.equal(git('rev-parse', 'HEAD^'), head, 'the branch changed after the commit was prepared');
  const pending = snapshot(head, PR.base.ref, status('pending', 'Review in progress'));
  assert.deepEqual(retry(before, before, pending), { action: 'skip' });
  assert.equal(remoteHead(), head);
});

test('RV5.1 the guarded retry cannot recreate a branch deleted as the push connects', (t) => {
  const { dir, git, head, remote, retry, snapshot } = reviewRepo(t);
  const receive = path.join(dir, 'receive-pack');
  fs.writeFileSync(receive, `#!/bin/sh
git --git-dir="$1" update-ref -d refs/heads/${PR.head.ref} ${head} || exit 1
exec git receive-pack "$1"
`, { mode: 0o755 });
  git('config', 'remote.project.receivepack', receive);
  const evidence = snapshot(head);
  assert.deepEqual(retry(evidence), { action: 'skip' });
  assert.equal(git('ls-remote', '--heads', remote, PR.head.ref), '');
});

test('RV5.1 Sync selects the newest trusted review from paginated status history for a shared head', (t) => {
  const { head, invoke, remoteHead, setApi, snapshot } = reviewRepo(t);
  const { pr } = snapshot(head);
  const other = status('success', 'Review passed', PR.base.ref, 8);
  const untrusted = { ...status('pending', 'Review in progress'), creator: { login: 'different[bot]' } };
  setApi(pr, [[other, untrusted], [retryable, status('pending', 'Review in progress')]]);
  const sync = read('skills/sync/SKILL.md');
  assert.match(sync, /devflow-review[^\n]*status/);
  const history = invoke('status', { repository: REPO, pr });
  const evidence = { pr, status: history };
  assert.deepEqual(history, { sha: head, statuses: [other, retryable, status('pending', 'Review in progress')] });
  const retried = invoke('retry', { repository: REPO, initial: evidence, current: evidence });
  assert.equal(retried.action, 'pushed');
  assert.equal(retried.sha, remoteHead());
});

test('RV6.1 a clean merge of the event base tip carries its first parent’s current-base pass', async () => {
  const result = await reviewRun({ action: 'synchronize' });
  assert.deepEqual(result.lookups, [PR.head.sha], 'lookup the exact event head');
  assert.ok(result.gitCalls.some((args) => args.includes('fetch') && args.includes(PR.head.sha)));
  assert.equal(result.attempts.length, 0);
  assert.deepEqual(result.publications.map((s) => s.state), ['pending', 'success']);
  assert.match(result.publications.at(-1).description, /Carried/);
  assert.equal(result.publications.at(-1).target_url, RUN);
});

test('RV6.1 wrong or unreadable history and workflow changes fall back to fresh review', async () => {
  for (const over of [
    { sha: PARENT },
    { parents: [PR.base.sha, PARENT] },
    { parents: [PARENT, PR.head.sha] },
    { parents: [PARENT] },
    { parentStatuses: [status('failure', '1 critical, 0 warning')] },
    { parentStatuses: [status('pending', 'Review in progress'), status('success', 'Review passed')] },
    { parentStatuses: [status('success', 'Review passed', 'stack/parent')] },
    { unreadable: true },
    { mergedTree: PARENT },
    { files: [{ filename: '.github/workflows/claude-code-review.yml' }] },
    { action: 'edited', parentStatuses: [status('success', 'Review passed')] },
  ]) {
    const result = await reviewRun({ action: 'synchronize', comments: [[marker()]], ...over });
    assert.equal(result.attempts.length, 1, JSON.stringify(over));
  }
});
