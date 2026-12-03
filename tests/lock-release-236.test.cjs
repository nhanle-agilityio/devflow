'use strict';
// #236: `lock release` says why it did not release, and tick-long locks are supervised.

const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const bin = path.join(root, 'bin', 'devflow-run');
const TOKEN = '11111111-2222-4333-8444-555555555555';

function repo(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'devflow-release-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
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
  fs.writeFileSync(path.join(cwd, '.claude', 'devflow.json'), JSON.stringify({ baseBranch: 'main' }));
  git('add', '--', '.claude/devflow.json');
  git('commit', '-m', 'initial config');
  const lock = (action, ...options) => {
    const result = spawnSync(process.execPath, [bin, 'lock', action, '--name', 'autopilot-5', ...options], { cwd, encoding: 'utf8', timeout: 15000 });
    assert.ifError(result.error);
    assert.ok(result.stdout, result.stderr);
    return { status: result.status, ...JSON.parse(result.stdout) };
  };
  const plant = (lease) => {
    const sha = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd, input: JSON.stringify(lease), encoding: 'utf8' }).stdout.trim();
    git('update-ref', 'refs/devflow/locks/autopilot-5', sha);
  };
  const lease = (extra = {}) => ({ token: TOKEN, owner: { pid: process.pid, started: null }, acquiredAt: Date.now(), renewedAt: Date.now(), ...extra });
  return { git, lock, plant, lease };
}

test('T1.1 a lease held by another token is not released and says token-mismatch', (t) => {
  const r = repo(t);
  r.plant(r.lease());
  const result = r.lock('release', '--token', '99999999-2222-4333-8444-555555555555');
  assert.deepEqual(result, { status: 0, ok: true, acquired: false, released: false, reason: 'token-mismatch' });
  assert.ok(r.git('for-each-ref', 'refs/devflow/locks/autopilot-5'));
});

test('T1.2 no lease says not-held', (t) => {
  const r = repo(t);
  assert.deepEqual(r.lock('release', '--token', TOKEN), { status: 0, ok: true, acquired: false, released: false, reason: 'not-held' });
});

test('T1.3 a lease whose command group is still running says command-running and stays', (t) => {
  const r = repo(t);
  const child = spawn('sleep', ['30'], { detached: true, stdio: 'ignore' });
  t.after(() => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} });
  r.plant(r.lease({ group: child.pid }));
  const result = r.lock('release', '--token', TOKEN);
  assert.deepEqual(result, { status: 0, ok: true, acquired: false, released: false, reason: 'command-running' });
  assert.ok(r.git('for-each-ref', 'refs/devflow/locks/autopilot-5'));
});

test('T1.4 a successful release keeps its output and has no reason', (t) => {
  const r = repo(t);
  r.plant(r.lease());
  assert.deepEqual(r.lock('release', '--token', TOKEN), { status: 0, ok: true, acquired: false, released: true });
  assert.equal(r.git('for-each-ref', 'refs/devflow/locks/autopilot-5'), '');
});

test('T1.5 the skills that hold a lock across a tick or a run acquire it with --supervise', () => {
  for (const [file, name] of [['skills/autopilot/SKILL.md', 'autopilot-<epic>'], ['skills/accept/SKILL.md', 'verify']]) {
    const text = fs.readFileSync(path.join(root, file), 'utf8');
    const line = text.split('\n').find((l) => l.includes(`lock acquire --name ${name}`));
    assert.ok(line, `${file} acquires ${name}`);
    assert.match(line, /--supervise/, file);
    assert.match(line, /background Bash task/, file);
  }
});

test('T1.6 the docs name the release reasons', () => {
  const design = fs.readFileSync(path.join(root, 'DESIGN.md'), 'utf8');
  for (const reason of ['not-held', 'token-mismatch', 'command-running']) assert.match(design, new RegExp(reason));
  const skill = fs.readFileSync(path.join(root, 'skills/autopilot/SKILL.md'), 'utf8');
  assert.match(skill, /reason/);
});
