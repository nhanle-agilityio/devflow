'use strict';

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { BASE, CFG, QA, run, helpers: workflowHelpers } = require('./engine-harness.cjs');

const bin = path.join(__dirname, '..', 'bin', 'devflow-run');
const b64 = (value) => Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf8').toString('base64');

function repo(t, branch = 'feat/7-x') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devflow-229-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cwd = path.join(dir, 'repo');
  fs.mkdirSync(cwd);
  const git = (...args) => {
    const result = spawnSync('git', args, { cwd, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git('init', '-b', 'main');
  git('config', 'user.name', 'Devflow Test');
  git('config', 'user.email', 'devflow@example.invalid');
  git('config', 'commit.gpgsign', 'false');
  fs.mkdirSync(path.join(cwd, '.claude'));
  fs.writeFileSync(path.join(cwd, '.claude/devflow.json'), JSON.stringify({ baseBranch: 'main', protectedBranches: ['release/*'] }));
  git('add', '--', '.claude/devflow.json');
  git('commit', '-m', 'initial config');
  git('switch', '-c', branch);
  fs.writeFileSync(path.join(cwd, 'qa.sh'), 'test -f implementation.txt\n');
  fs.writeFileSync(path.join(cwd, 'implementation.txt'), 'implemented é中\n');
  return { cwd, git, initial: git('rev-parse', 'HEAD') };
}

const payload = {
  issue: 7, scope: '#7', type: 'feat', title: 'X café 中',
  qaFiles: ['qa.sh'], devFiles: ['implementation.txt'], separate: false, testCommand: 'sh qa.sh', setup: [],
};

function devflowRun(cwd, args, input) {
  const result = spawnSync(process.execPath, [bin, ...args], { cwd, input, encoding: 'utf8', timeout: 30000 });
  assert.ifError(result.error);
  return result;
}

function messages(r) {
  return r.git('log', '--format=%s', `${r.initial}..HEAD`).split('\n');
}

test('T1.1 commit --payload-b64 commits exactly as the same payload on stdin', (t) => {
  const viaStdin = repo(t);
  const a = devflowRun(viaStdin.cwd, ['commit'], JSON.stringify(payload));
  assert.equal(a.status, 0, a.stdout + a.stderr);
  const viaArg = repo(t);
  const b = devflowRun(viaArg.cwd, ['commit', '--payload-b64', b64(payload)], '');
  assert.equal(b.status, 0, b.stdout + b.stderr);
  assert.equal(JSON.parse(b.stdout).ok, true);
  assert.deepEqual(messages(viaArg), messages(viaStdin));
  assert.equal(viaArg.git('rev-parse', 'HEAD^{tree}'), viaStdin.git('rev-parse', 'HEAD^{tree}'));
});

test('T1.1 job start commit --payload-b64 + job wait commits without stdin', (t) => {
  const r = repo(t);
  const start = devflowRun(r.cwd, ['job', 'start', 'commit', '--payload-b64', b64(payload)], '');
  assert.equal(start.status, 0, start.stderr);
  const { job } = JSON.parse(start.stdout);
  const waited = devflowRun(r.cwd, ['job', 'wait', job, '--seconds', '60']);
  assert.equal(waited.status, 0, waited.stdout + waited.stderr);
  assert.equal(JSON.parse(waited.stdout).ok, true);
  assert.ok(messages(r).length >= 1);
});

test('T1.1 invalid base64 or JSON exits 1 with an error', (t) => {
  const r = repo(t);
  for (const bad of ['not base64!!', b64('{not json'), '', 'abc']) {
    const result = devflowRun(r.cwd, ['commit', '--payload-b64', bad], '');
    assert.equal(result.status, 1, `${bad}: ${result.stdout}`);
    const out = JSON.parse(result.stdout);
    assert.equal(out.ok, false);
    assert.match(out.error, /payload/i);
  }
  assert.equal(r.git('rev-parse', 'HEAD'), r.initial);
});

const prInput = {
  issue: { number: 7, title: 'Render the ship body' }, type: 'feat', scope: '#7',
  summary: 'S café.', how: 'H.', riskLine: 'Risk: low - x', stackLine: 'Stacked on #6 (feat/6-parent).',
  isFix: false, tests: ['t'], checks: [{ name: 'unit', result: 'pass' }], verification: 'ok',
  reviewNotes: [], decisions: [], assumptions: [], outOfScope: ['a: one', 'b: two'],
  reviewTrace: ['r1', 'r2', 'r3'], runMarker: '<!-- devflow-run {} -->', closes: [7],
};

function prBody(args, input) {
  const result = devflowRun(process.cwd(), ['pr-body', ...args], input);
  return { status: result.status, out: JSON.parse(result.stdout) };
}

test('pr-body --payload-b64 renders like stdin; --stack-line overrides the payload', () => {
  const stdin = prBody([], JSON.stringify(prInput));
  assert.equal(stdin.status, 0);
  const arg = prBody(['--payload-b64', b64(prInput)], '');
  assert.deepEqual(arg.out, stdin.out);
  assert.match(arg.out.body, /Stacked on #6/);
  const cleared = prBody(['--payload-b64', b64(prInput), '--stack-line', ''], '');
  assert.equal(cleared.status, 0);
  assert.doesNotMatch(cleared.out.body, /Stacked on/);
  const set = prBody(['--payload-b64', b64(prInput), '--stack-line', 'x stack'], '');
  assert.match(set.out.body, /x stack/);
  assert.doesNotMatch(set.out.body, /Stacked on #6/);
  const outOfScope = prBody(['--payload-b64', b64(prInput), '--out-of-scope', 'a: #11', '--out-of-scope', 'b: two'], '');
  assert.match(outOfScope.out.body, /a: #11/);
  assert.doesNotMatch(outOfScope.out.body, /a: one/);
});

test('pr-body rejects a bad --payload-b64', () => {
  const bad = prBody(['--payload-b64', 'zzz!'], '');
  assert.equal(bad.status, 1);
  assert.equal(bad.out.ok, false);
});

test('the engine base64 encoder matches Buffer for ASCII and non-ASCII input', async () => {
  const { toBase64 } = await workflowHelpers();
  for (const text of ['', 'a', 'ab', 'abc', 'abcd', JSON.stringify(payload), 'café 中文 😀 ÿ', '\u0000\u007f\u0080߿ࠀ￿']) {
    assert.equal(toBase64(text), Buffer.from(text, 'utf8').toString('base64'), text);
  }
});

function scenarios() {
  return [
    [{ ...BASE, issues: [1] }, { labels: ['risk:low'] }],
    [{ ...BASE, issues: [1], config: { ...CFG, verify: { modes: ['http'], devServer: { run: 'make run', url: 'http://127.0.0.1:5050' } } } },
      { ...QA, checkFirstFails: true, devOut: { touchesUi: true } }],
    [{ ...BASE, issues: [1] }, { resumeBranch: 'fix/1-old-slug', review: () => ({ verdict: 'pass', findings: [] }) }],
    [{ ...BASE, issues: [1, 2], startBranch: '', isolated: true, chain: true,
      isolatedBranches: { 1: { branch: 'feat/1-t1', exists: false }, 2: { branch: 'feat/2-t2', exists: false } } },
    { labels: ['risk:low'], branch: (n) => ({ branch: `feat/${n}-t${n}` }) }],
  ];
}

test('T1.2 no engine prompt uses a heredoc, $(...) or a cd chain', async () => {
  let seen = 0;
  for (const [args, opts] of scenarios()) {
    const { calls } = await run(args, opts);
    for (const { l, prompt } of calls) {
      seen += 1;
      assert.doesNotMatch(prompt, /<<-?\s*['"]?[A-Z_]{3,}/, `${l} has a heredoc`);
      assert.doesNotMatch(prompt, /<<'/, `${l} has a heredoc`);
      assert.doesNotMatch(prompt, /\$\(/, `${l} has command substitution`);
      assert.doesNotMatch(prompt, /\bcd\s+\S+[^\n]*&&/, `${l} has a cd chain`);
    }
    assert.ok(calls.some((c) => c.l.startsWith('ship')));
  }
  assert.ok(seen > 20);
});

test('T1.2 the commit and ship prompts pass the payload as one --payload-b64 argument', async () => {
  const [fullArgs, fullOpts] = scenarios()[1];
  const { calls } = await run(fullArgs, fullOpts);
  const commit = calls.find((c) => c.l.startsWith('commit')).prompt;
  const ship = calls.find((c) => c.l.startsWith('ship')).prompt;
  const c = commit.match(/job start commit --payload-b64 ([A-Za-z0-9+/=]+)/);
  assert.ok(c, commit);
  assert.equal(JSON.parse(Buffer.from(c[1], 'base64').toString('utf8')).scope.length > 0, true);
  const s = ship.match(/pr-body[^\n`]*--payload-b64 ([A-Za-z0-9+/=]+)/);
  assert.ok(s, ship);
  assert.equal(JSON.parse(Buffer.from(s[1], 'base64').toString('utf8')).closes[0], 1);
  assert.match(ship, /--stack-line/);
});
