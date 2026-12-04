'use strict';
// #225 contract
// T1.1 `devflow-run job start check|commit` returns a job id at once; `job wait` prints the direct
//      command's JSON and exit code, or {"ok":true,"pending":true} when --seconds ran out first.
// T1.2 The engine's Check, Commit, integration and lock prompts use job start / job wait with a
//      600000 ms Bash timeout instead of one bare devflow-run call.

const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { CFG, BASE, QA, run } = require('./engine-harness.cjs');

const bin = path.join(__dirname, '..', 'bin', 'devflow-run');

function workdir(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'devflow-job-test-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

function devflowRun(cwd, args, input = '') {
  const result = spawnSync(process.execPath, [bin, ...args], { cwd, input, encoding: 'utf8', timeout: 60000 });
  assert.ifError(result.error);
  return result;
}

function configIn(cwd, checks, raw) {
  fs.writeFileSync(path.join(cwd, 'config.json'), raw === undefined ? JSON.stringify({ checks }) : raw);
}

test('T1.1 job start returns at once; wait is pending, then mirrors the direct check', (t) => {
  const cwd = workdir(t);
  configIn(cwd, [{ name: 'slow', run: 'sleep 3; echo done' }]);
  const started = Date.now();
  const start = devflowRun(cwd, ['job', 'start', 'check', '--config', 'config.json']);
  assert.ok(Date.now() - started < 2500, 'job start does not wait for the check');
  assert.equal(start.status, 0, start.stderr);
  const { ok, job } = JSON.parse(start.stdout);
  assert.equal(ok, true);
  assert.match(job, /^[0-9a-f-]{36}$/);

  const pending = devflowRun(cwd, ['job', 'wait', job, '--seconds', '1']);
  assert.equal(pending.status, 0);
  assert.deepEqual(JSON.parse(pending.stdout), { ok: true, pending: true, job });

  const done = devflowRun(cwd, ['job', 'wait', job, '--seconds', '30']);
  const direct = devflowRun(cwd, ['check', '--config', 'config.json']);
  assert.equal(done.status, 0);
  assert.equal(done.status, direct.status);
  const result = JSON.parse(done.stdout);
  assert.equal(result.passed, true);
  assert.deepEqual(result.checks.map(({ name }) => name), ['slow']);
  assert.equal(done.stdout.split('\n').length, 2, 'one JSON line, printed as the runner printed it');
  assert.equal(done.stdout.replace(/"durationMs":\d+/, ''), direct.stdout.replace(/"durationMs":\d+/, ''));
});

test('T1.1 a failing check is passed:false with exit 0, like the direct call', (t) => {
  const cwd = workdir(t);
  configIn(cwd, [{ name: 'bad', run: 'exit 3' }]);
  const { job } = JSON.parse(devflowRun(cwd, ['job', 'start', 'check', '--config', 'config.json']).stdout);
  const waited = devflowRun(cwd, ['job', 'wait', job, '--seconds', '30']);
  assert.equal(waited.status, 0);
  const result = JSON.parse(waited.stdout);
  assert.equal(result.passed, false);
  assert.equal(result.checks[0].exitCode, 3);
});

test('T1.1 a check that cannot run exits 1 through wait with the direct output', (t) => {
  const cwd = workdir(t);
  configIn(cwd, null, '{');
  const direct = devflowRun(cwd, ['check', '--config', 'config.json']);
  assert.equal(direct.status, 1);
  const { job } = JSON.parse(devflowRun(cwd, ['job', 'start', 'check', '--config', 'config.json']).stdout);
  const waited = devflowRun(cwd, ['job', 'wait', job, '--seconds', '30']);
  assert.equal(waited.status, 1);
  assert.equal(waited.stdout, direct.stdout);
});

test('T1.1 job start commit forwards stdin to commit', (t) => {
  const cwd = workdir(t);
  const input = '{"not":"a commit payload"}';
  const direct = devflowRun(cwd, ['commit'], input);
  const { job } = JSON.parse(devflowRun(cwd, ['job', 'start', 'commit'], input).stdout);
  const waited = devflowRun(cwd, ['job', 'wait', job, '--seconds', '30']);
  assert.equal(waited.status, direct.status);
  assert.equal(waited.stdout, direct.stdout);
  assert.equal(JSON.parse(waited.stdout).ok, false);
});

test('T1.1 wait removes the job directory and then reports an unknown job', (t) => {
  const cwd = workdir(t);
  configIn(cwd, [{ name: 'quick', run: 'true' }]);
  const { job } = JSON.parse(devflowRun(cwd, ['job', 'start', 'check', '--config', 'config.json']).stdout);
  assert.equal(devflowRun(cwd, ['job', 'wait', job, '--seconds', '30']).status, 0);
  assert.equal(fs.existsSync(path.join(os.tmpdir(), 'devflow-jobs', job)), false);
  const again = devflowRun(cwd, ['job', 'wait', job, '--seconds', '1']);
  assert.equal(again.status, 1);
  assert.equal(JSON.parse(again.stdout).ok, false);
});

test('T1.1 wait rejects an unknown job id', (t) => {
  const result = devflowRun(workdir(t), ['job', 'wait', '00000000-0000-4000-8000-000000000000']);
  assert.equal(result.status, 1);
  assert.equal(JSON.parse(result.stdout).ok, false);
});

test('T1.1 wait rejects --seconds outside 1..540 and start rejects other subcommands', (t) => {
  const cwd = workdir(t);
  for (const seconds of ['0', '541', 'x']) {
    const result = devflowRun(cwd, ['job', 'wait', '00000000-0000-4000-8000-000000000000', '--seconds', seconds]);
    assert.equal(result.status, 1, seconds);
    assert.match(JSON.parse(result.stdout).error, /seconds/i);
  }
  for (const sub of ['push', 'lock', 'job']) {
    const result = devflowRun(cwd, ['job', 'start', sub]);
    assert.equal(result.status, 1, sub);
    assert.match(JSON.parse(result.stdout).error, /usage|check|commit/i);
  }
  assert.equal(devflowRun(cwd, ['job', 'start']).status, 1);
});

const resumed = { branch: 'feat/12-foo', resumed: true, commits: ['abc feat(#12): x'], baseConflict: true, conflictFiles: ['src/x.py'] };
const STEPS = /job start/;

function assertJobSteps(prompt, subcommand) {
  assert.match(prompt, new RegExp(`devflow-run" job start ${subcommand}`));
  assert.match(prompt, /devflow-run" job wait/);
  assert.match(prompt, /600000/);
  assert.match(prompt, /"pending": true/);
  assert.doesNotMatch(prompt, new RegExp(`devflow-run" ${subcommand}`));
}

test('T1.2 Check and Commit prompts run as jobs with a 600000 ms wait', async () => {
  const { calls } = await run({ ...BASE, issues: [1] }, { ...QA });
  const check = calls.find((c) => c.l.startsWith('check'));
  assertJobSteps(check.prompt, 'check');
  assert.match(check.prompt, /Return that JSON/);
  const commit = calls.find((c) => c.l.startsWith('commit'));
  assertJobSteps(commit.prompt, 'commit');
  assert.match(commit.prompt, /job start commit --payload-b64 '?[A-Za-z0-9+\/=]+'?` \(prints/);
  assert.match(commit.prompt, /also on exit 1/);
});

test('T1.2 a selected re-check keeps --only in the start command', async () => {
  const cfg = { ...CFG, checks: [{ name: 'test', run: 'make test' }, { name: 'lint', run: 'make lint' }] };
  const { calls } = await run({ ...BASE, config: cfg, issues: [1] }, { ...QA, checkFirstFails: true });
  const rechecks = calls.filter((c) => c.l.startsWith('check') && /--only/.test(c.prompt));
  for (const { prompt } of rechecks) assert.match(prompt, /job start check --only \d/);
});

test('T1.2 the integration step runs the checks as a job', async () => {
  const { calls } = await run({ ...BASE, issues: [12] }, { ...QA, labels: ['type:feat'], branch: resumed });
  const integrate = calls.find((c) => c.l.startsWith('integrate'));
  assert.ok(integrate, 'integrate ran');
  assertJobSteps(integrate.prompt, 'check');
});

test('T1.2 the lock note points to the job commands', async () => {
  const cfg = { ...CFG, checks: [{ name: 'test', run: 'make test', lock: 'db' }] };
  const { calls } = await run({ ...BASE, config: cfg, issues: [1] });
  const impl = calls.find((c) => c.l.startsWith('implement'));
  assert.match(impl.prompt, /lock "db"/);
  assert.match(impl.prompt, STEPS);
  assert.match(impl.prompt, /devflow-run" job wait/);
  assert.match(impl.prompt, /600000/);
  assert.doesNotMatch(impl.prompt, /devflow-run" check/);
});

test('T1.3 job start commit keeps a payload that reaches stdin in slow chunks', async (t) => {
  const { spawn } = require('node:child_process');
  const cwd = workdir(t);
  const child = spawn(process.execPath, [bin, 'job', 'start', 'commit'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const exited = new Promise((resolve) => child.once('exit', resolve));
  let stdout = '';
  child.stdout.on('data', (chunk) => { stdout += chunk; });
  const payload = JSON.stringify({ groups: [], filler: 'x'.repeat(200000) });
  child.stdin.write(payload.slice(0, 1000));
  await new Promise((resolve) => setTimeout(resolve, 400));
  child.stdin.on('error', () => {});
  child.stdin.end(payload.slice(1000));
  await exited;
  const { ok, job } = JSON.parse(stdout);
  assert.equal(ok, true);
  const saved = path.join(os.tmpdir(), 'devflow-jobs', job, 'stdin');
  t.after(() => fs.rmSync(path.dirname(saved), { recursive: true, force: true }));
  assert.equal(fs.readFileSync(saved, 'utf8'), payload);
});
