'use strict';
// #232: `devflow-run lane watch` is the only thing the autopilot Monitor runs.
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.join(__dirname, '..');
const runner = path.join(root, 'bin', 'devflow-run');
const FULL = 'aaaaaaaa-1111-2222-3333-444444444444';

function sh(cwd, ...args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

function setup() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'lane-watch-')));
  const repo = path.join(dir, 'repo');
  const bare = path.join(dir, 'remote.git');
  fs.mkdirSync(repo);
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'config', 'user.email', 't@example.com');
  sh(repo, 'config', 'user.name', 't');
  sh(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  execFileSync('git', ['init', '-q', '--bare', bare]);
  sh(repo, 'remote', 'add', 'origin', bare);
  sh(repo, 'push', '-q', 'origin', 'main');
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  const listing = path.join(dir, 'listing.json');
  fs.writeFileSync(path.join(bin, 'claude'), '#!/bin/sh\ncat "$LISTING"\n', { mode: 0o755 });
  const env = { ...process.env, LISTING: listing, PATH: bin + path.delimiter + process.env.PATH };
  const session = (state, extra = {}) => ({ id: FULL.slice(0, 8), sessionId: FULL, name: 'devflow-lane-1', state, cwd: repo, ...extra });
  const write = (entries) => fs.writeFileSync(listing, typeof entries === 'string' ? entries : JSON.stringify(entries));
  const watch = (args) => new Promise((resolve) => {
    const child = spawn('node', [runner, 'lane', 'watch', '--interval', '1', ...args], { cwd: repo, env });
    let stdout = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.on('close', (code) => resolve({ code, lines: stdout.split('\n').filter(Boolean).map((line) => JSON.parse(line)) }));
  });
  return { dir, repo, bare, session, write, watch };
}

const later = (ms, fn) => setTimeout(fn, ms);

test('T1.1 a watched lane that turns done gives exactly one lane event', async () => {
  const t = setup();
  t.write([t.session('working')]);
  later(1500, () => t.write([t.session('done')]));
  const result = await t.watch(['--sessions', FULL, '--seconds', '10']);
  assert.equal(result.code, 0);
  assert.deepEqual(result.lines, [{ event: 'lane', id: FULL, state: 'done' }]);
});

test('T1.2 a lane that stays working only times out', async () => {
  const t = setup();
  t.write([t.session('working')]);
  const result = await t.watch(['--sessions', FULL.slice(0, 8), '--seconds', '3']);
  assert.equal(result.code, 0);
  assert.deepEqual(result.lines, [{ event: 'timeout' }]);
});

test('blocked is not an event', async () => {
  const t = setup();
  t.write([t.session('working')]);
  later(1200, () => t.write([t.session('blocked')]));
  const result = await t.watch(['--sessions', FULL, '--seconds', '3']);
  assert.deepEqual(result.lines, [{ event: 'timeout' }]);
});

test('failed and stopped are events', async () => {
  for (const state of ['failed', 'stopped']) {
    const t = setup();
    t.write([t.session('working')]);
    later(1200, () => t.write([t.session(state)]));
    const result = await t.watch(['--sessions', FULL, '--seconds', '10']);
    assert.deepEqual(result.lines, [{ event: 'lane', id: FULL, state }]);
  }
});

test('a watched lane missing from the listing is absent, also at start', async () => {
  const t = setup();
  t.write([]);
  const result = await t.watch(['--sessions', FULL, '--seconds', '10']);
  assert.equal(result.code, 0);
  assert.deepEqual(result.lines, [{ event: 'lane', id: FULL, state: 'absent' }]);

  const u = setup();
  u.write([u.session('working')]);
  later(1200, () => u.write([]));
  const later_ = await u.watch(['--sessions', FULL.slice(0, 8), '--seconds', '10']);
  assert.deepEqual(later_.lines, [{ event: 'lane', id: FULL, state: 'absent' }]);
});

test('a new devflow-lane session is a new-lane event; an existing or foreign one is not', async () => {
  const t = setup();
  const other = { id: 'bbbbbbbb', sessionId: 'bbbbbbbb-1', name: 'devflow-lane-2', state: 'working', cwd: t.repo };
  const foreign = { id: 'cccccccc', sessionId: 'cccccccc-1', name: 'devflow-lane-3', state: 'working', cwd: os.tmpdir() };
  t.write([t.session('working'), other]);
  later(1200, () => t.write([t.session('working'), other, foreign, { ...other, id: 'dddddddd', sessionId: 'dddddddd-1', name: 'devflow-lane-4' }]));
  const result = await t.watch(['--sessions', FULL, '--seconds', '10']);
  assert.deepEqual(result.lines, [{ event: 'new-lane', id: 'dddddddd-1', name: 'devflow-lane-4' }]);
});

test('a new lane in a worktree added after the watch started is a new-lane event', async () => {
  const t = setup();
  t.write([t.session('working')]);
  const outside = path.join(t.dir, 'outside-worktree');
  later(1200, () => {
    sh(t.repo, 'worktree', 'add', '-q', '--detach', outside);
    t.write([t.session('working'), { id: 'eeeeeeee', sessionId: 'eeeeeeee-1', name: 'devflow-lane-5', state: 'working', cwd: outside }]);
  });
  const result = await t.watch(['--sessions', FULL, '--seconds', '10']);
  assert.deepEqual(result.lines, [{ event: 'new-lane', id: 'eeeeeeee-1', name: 'devflow-lane-5' }]);
});

test('--base reports base-moved when the remote branch advances', async () => {
  const t = setup();
  t.write([t.session('working')]);
  const from = sh(t.repo, 'rev-parse', 'HEAD');
  later(1200, () => {
    sh(t.repo, 'commit', '-q', '--allow-empty', '-m', 'next');
    sh(t.repo, 'push', '-q', 'origin', 'main');
  });
  const result = await t.watch(['--sessions', FULL, '--base', 'main', '--seconds', '10']);
  assert.equal(result.lines.length, 1);
  assert.deepEqual(result.lines[0], { event: 'base-moved', base: 'main', from, to: sh(t.repo, 'rev-parse', 'HEAD') });
});

test('listing failures: one is retried, two in a row exit 1', async () => {
  const t = setup();
  t.write([t.session('working')]);
  later(1200, () => t.write('not json'));
  later(2200, () => t.write([t.session('done')]));
  const retried = await t.watch(['--sessions', FULL, '--seconds', '10']);
  assert.deepEqual(retried.lines, [{ event: 'lane', id: FULL, state: 'done' }]);

  const u = setup();
  u.write([u.session('working')]);
  later(800, () => u.write('not json'));
  const failed = await u.watch(['--sessions', FULL, '--seconds', '10']);
  assert.equal(failed.code, 1);
  assert.equal(failed.lines.length, 1);
  assert.equal(failed.lines[0].ok, false);
  assert.equal(typeof failed.lines[0].error, 'string');
});

test('--sessions is required and non-empty', async () => {
  const t = setup();
  t.write([]);
  assert.equal((await t.watch(['--seconds', '2'])).code, 1);
  assert.equal((await t.watch(['--sessions', ' , ', '--seconds', '2'])).code, 1);
});

test('the autopilot Monitor runs only lane watch', () => {
  const text = fs.readFileSync(path.join(root, 'skills', 'autopilot', 'SKILL.md'), 'utf8');
  const section = text.slice(text.indexOf('arm a Monitor'));
  assert.match(section, /devflow-run" lane watch --sessions/);
  assert.match(section, /never (?:write|build) (?:any )?(?:another|an ad-hoc|your own)[^.]*Monitor script/i);
  assert.doesNotMatch(section, /Poll `claude agents --json` every/);
});
