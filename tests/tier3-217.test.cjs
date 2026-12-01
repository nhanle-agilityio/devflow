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
