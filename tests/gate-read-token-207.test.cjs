'use strict';
// #207: the gate reads checks and statuses with the workflow token, and closes issues merged into a
// non-default base branch.
const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const gate = require('../skills/init/templates/github/scripts/devflow-merge-gate.cjs');

const ROOT = join(__dirname, '..');
const read = (file) => readFileSync(join(ROOT, file), 'utf8');
const DENIED = 'Resource not accessible by personal access token';

const config = (baseBranch = 'main') => ({
  baseBranch,
  review: { github: true },
  spec: { autoReady: 'all' },
  mergeGate: { enabled: true, dryRun: false, requiredChecks: ['devflow/review'], method: 'merge' },
});

const branch = (ref) => ({ ref, repo: { full_name: 'o/r' } });
const makePr = (number, base = 'main', over = {}) => ({
  number, state: 'open', draft: false, body: `Closes #${number + 100}`,
  labels: [{ name: 'devflow' }, { name: 'risk:low' }],
  base: branch(base), head: { ...branch(`feat/${number}`), sha: `sha${number}` },
  user: { login: 'author' }, mergeable: true, mergeable_state: 'clean', ...over,
});
const makeIssue = (number, body = '', over = {}) => ({
  number, body, state: 'open', labels: [], repository_url: 'https://api.github.com/repos/o/r', ...over,
});

// A client that records [name, args]. `deny` names calls that fail like a PAT without the permission.
function client({ prs = [], issues = {}, green = [], deny = [] } = {}) {
  const calls = [];
  const comments = [];
  const rec = (name, fn = () => ({ data: {} })) => async (args) => {
    calls.push([name, args]);
    if (deny.includes(name)) throw new Error(DENIED);
    return fn(args);
  };
  const rest = {
    pulls: {
      list: rec('pulls.list', ({ base, state = 'open' }) => ({
        data: prs.filter((pr) => (state === 'all' || pr.state === state) && (!base || pr.base.ref === base)),
      })),
      get: rec('pulls.get', ({ pull_number }) => ({ data: prs.find((pr) => pr.number === pull_number) })),
      listFiles: rec('pulls.listFiles', () => ({ data: [{ filename: 'src/app.js' }] })),
      update: rec('pulls.update'),
      updateBranch: rec('pulls.updateBranch'),
      merge: rec('pulls.merge', () => ({ data: { merged: true } })),
    },
    repos: {
      compareCommitsWithBasehead: rec('compare', () => ({ data: { behind_by: 0 } })),
      listCommitStatusesForRef: rec('statuses', ({ ref }) => {
        const pr = prs.find((entry) => entry.head.sha === ref);
        if (!pr || !green.includes(ref)) return { data: [] };
        const baseKey = createHash('sha256').update(pr.base.ref).digest('hex');
        return { data: [{
          context: 'devflow/review', state: 'success', creator: { login: 'github-actions[bot]' },
          description: `Review passed [#${pr.number}:${baseKey}]`,
        }] };
      }),
    },
    checks: {
      listForRef: rec('checks', () => ({ data: { check_runs: [] } })),
    },
    issues: {
      get: rec('issues.get', ({ issue_number }) => ({ data: issues[issue_number] || makeIssue(issue_number) })),
      listEvents: rec('issues.listEvents', () => ({ data: [] })),
      listForRepo: rec('issues.listForRepo', ({ state = 'open' }) => ({
        data: Object.values(issues).filter((issue) => state === 'all' || issue.state === state),
      })),
      update: rec('issues.update', ({ issue_number, state }) => {
        if (issues[issue_number] && state) issues[issue_number].state = state;
        return { data: issues[issue_number] || {} };
      }),
      addLabels: rec('addLabels', ({ issue_number, labels }) => {
        if (issues[issue_number]) issues[issue_number].labels.push(...labels);
        return { data: {} };
      }),
      removeLabel: rec('removeLabel'),
      createComment: rec('createComment', (args) => (comments.push(args), { data: {} })),
      listComments: rec('listComments', ({ issue_number }) => ({
        data: comments.filter((comment) => comment.issue_number === issue_number),
      })),
    },
    git: { deleteRef: rec('deleteRef') },
  };
  const subIssues = rec('sub_issues', () => ({ data: [] }));
  return {
    calls,
    rest,
    paginate: async (endpoint, args) => {
      const fn = endpoint === 'GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues' ? subIssues : endpoint;
      const { data } = await fn(args);
      return Array.isArray(data) ? data : data.check_runs;
    },
    graphql: async (query, vars) => {
      calls.push(['graphql', vars]);
      return { repository: { pullRequest: { reviewThreads: { nodes: [] } } } };
    },
  };
}

function makeCore() {
  const chain = {};
  for (const name of ['addHeading', 'addRaw', 'addTable', 'addList', 'addSeparator', 'addBreak']) chain[name] = () => chain;
  chain.write = async () => chain;
  const messages = { failed: null, info: [], warnings: [] };
  return {
    messages,
    info: (m) => messages.info.push(m),
    warning: (m) => messages.warnings.push(m),
    setFailed: (m) => { messages.failed = m; },
    summary: chain,
  };
}

const names = (c) => c.calls.map(([name]) => name);
const argsFor = (c, name) => c.calls.filter(([call]) => call === name).map(([, args]) => args);

test('K1 checks and statuses are read with the workflow token; writes use the PAT', async () => {
  const prs = [makePr(1)];
  const pat = client({ prs, deny: ['checks', 'statuses'] });
  const reader = client({ prs, green: ['sha1'] });
  const core = makeCore();
  const context = { repo: { owner: 'o', repo: 'r' }, eventName: 'workflow_run', payload: {} };
  await gate({ github: pat, reader, context, core, config: config() });
  assert.equal(core.messages.failed, null);
  assert.ok(!names(pat).includes('checks'), 'the PAT must not read check runs');
  assert.ok(!names(pat).includes('statuses'), 'the PAT must not read commit statuses');
  assert.deepEqual(argsFor(pat, 'pulls.merge').map((a) => a.pull_number), [1], 'merged with the PAT');
  assert.deepEqual([...new Set(names(reader))].sort(), ['checks', 'statuses'], 'the reader only reads checks');
});

test('K1b without a reader the gate still reads with github (old callers)', async () => {
  const prs = [makePr(1)];
  const pat = client({ prs, green: ['sha1'] });
  const core = makeCore();
  const context = { repo: { owner: 'o', repo: 'r' }, eventName: 'workflow_run', payload: {} };
  await gate({ github: pat, context, core, config: config() });
  assert.deepEqual(argsFor(pat, 'pulls.merge').map((a) => a.pull_number), [1]);
});

const RUNNERS = ['.github/workflows/devflow-merge-gate.yml', 'skills/init/templates/github/workflows/devflow-merge-gate.yml'];
const CALLERS = ['.github/workflows/devflow-merge-gate-caller.yml', 'skills/init/templates/github/callers/devflow-merge-gate.yml'];

test('K2 gate workflows grant checks and statuses read and pass the workflow token as reader', () => {
  for (const file of [...RUNNERS, ...CALLERS]) {
    const text = read(file);
    assert.match(text, /^\s*checks:\s*read\s*$/m, `${file}: checks: read`);
    assert.match(text, /^\s*statuses:\s*read\s*$/m, `${file}: statuses: read`);
  }
  for (const file of RUNNERS) {
    const text = read(file);
    assert.match(text, /\$\{\{\s*github\.token\s*\}\}/, `${file}: passes github.token`);
    assert.match(text, /getOctokit\(process\.env\.[A-Z_]+\)/, `${file}: builds the read client`);
    assert.match(text, /gate\(\{[^}]*\breader\b[^}]*\}\)/, `${file}: passes reader to the gate`);
    assert.match(text, /github-token:\s*\$\{\{\s*secrets\.DEVFLOW_GATE_TOKEN\s*\}\}/, `${file}: writes keep the PAT`);
    assert.match(text, /env:\n\s*GATE_TOKEN: \$\{\{ secrets\.DEVFLOW_GATE_TOKEN \}\}\n\s*DEVFLOW_CHECKS_TOKEN:/,
      `${file}: leased Git deletion uses the same PAT`);
    assert.match(text, /persist-credentials: false/, `${file}: the workspace checkout does not persist the read token`);
  }
});

function postMerge({ base = 'develop', defaultBranch = 'main', baseBranch = 'develop' } = {}) {
  const issues = {
    10: makeIssue(10, '', { labels: [{ name: 'epic:approved' }] }),
    11: makeIssue(11, 'Epic: #10'),
    12: makeIssue(12, 'Epic: #10\n\nDepends on #11\n\n## Open questions\n\nNone'),
  };
  const merged = makePr(20, base, {
    state: 'closed', merged: true, merged_at: '2026-01-01T00:00:00Z', body: 'Closes #11', head: branch('feat/11-x'),
  });
  const pat = client({ issues, prs: [merged] });
  const core = makeCore();
  const context = {
    repo: { owner: 'o', repo: 'r' }, eventName: 'pull_request',
    payload: {
      action: 'closed',
      repository: { default_branch: defaultBranch },
      pull_request: merged,
    },
  };
  return { pat, core, context, issues, cfg: config(baseBranch) };
}

test('K3 post-merge into a non-default base closes the linked issue, then readies its dependent', async () => {
  const env = postMerge();
  await gate({ github: env.pat, context: env.context, core: env.core, config: env.cfg });
  assert.equal(env.core.messages.failed, null);
  assert.deepEqual(argsFor(env.pat, 'issues.update').map(({ issue_number, state }) => [issue_number, state]), [[11, 'closed']]);
  assert.ok(argsFor(env.pat, 'createComment').some((c) => c.issue_number === 11 &&
    c.body === 'Closed: PR #20 merged into develop.'), 'close comment');
  const order = names(env.pat);
  const ready = env.pat.calls.findIndex(([n, a]) => n === 'addLabels' && a.labels.includes('agent:ready'));
  assert.ok(ready > order.indexOf('issues.update'), 'close before auto-ready');
  assert.equal(env.pat.calls[ready][1].issue_number, 12, 'the dependent is readied in the same pass');
});

test('K4 a merge into the default branch or into another base closes nothing', async () => {
  for (const options of [{ defaultBranch: 'develop' }, { base: 'feat/9-parent' }]) {
    const env = postMerge(options);
    await gate({ github: env.pat, context: env.context, core: env.core, config: env.cfg });
    assert.deepEqual(argsFor(env.pat, 'issues.update'), [], JSON.stringify(options));
  }
});

test('K5 token docs name the workflow token; no Monitor known limit in the changelog', () => {
  const init = read('skills/init/SKILL.md').split('\n').find((l) => l.includes('DEVFLOW_GATE_TOKEN') && l.includes('fine-grained'));
  assert.ok(init, 'init SKILL token line');
  assert.match(init, /GITHUB_TOKEN|workflow(?:'s own)? token/);
  assert.match(init, /no (?:Checks|extra|additional)/i);
  assert.doesNotMatch(read('CHANGELOG.md'), /no fallback when the Monitor tool is missing/);
});
