'use strict';
// #227: `lock serve` checks the dev server port before it starts the server, and {port} picks a free port per run.

const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { BASE, CFG, run } = require('./engine-harness.cjs');

const bin = path.join(__dirname, '..', 'bin', 'devflow-run');
const hasLsof = spawnSync('lsof', ['-v'], { stdio: 'ignore' }).error === undefined;

function fixture(t, devServer) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'devflow-227-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Devflow Test');
  git('config', 'user.email', 'devflow@example.test');
  git('config', 'commit.gpgsign', 'false');
  fs.mkdirSync(path.join(cwd, '.claude'));
  fs.writeFileSync(path.join(cwd, '.claude/devflow.json'),
    JSON.stringify({ github: { owner: 'o', repo: 'r' }, baseBranch: 'main', devflowVersion: '3.0.0', verify: { modes: ['http'], devServer } }));
  git('add', '--', '.claude/devflow.json');
  git('commit', '-qm', 'config');
  const invoke = (...args) => {
    const result = spawnSync(process.execPath, [bin, ...args], { cwd, encoding: 'utf8', timeout: 15000 });
    assert.ok(result.stdout, result.stderr || String(result.error));
    return JSON.parse(result.stdout);
  };
  const { token } = invoke('lock', 'acquire', '--name', 'verify', '--wait', '0', '--owner-pid', String(process.pid));
  assert.ok(token);
  return { cwd, token, invoke };
}

async function occupy(t) {
  const server = net.createServer();
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  return server.address().port;
}

function serve(repo) {
  const child = spawn(process.execPath, [bin, 'lock', 'serve', '--name', 'verify', '--token', repo.token], { cwd: repo.cwd, stdio: ['ignore', 'pipe', 'ignore'] });
  const lines = [];
  let buffer = '';
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    buffer += chunk;
    let at;
    while ((at = buffer.indexOf('\n')) >= 0) {
      lines.push(JSON.parse(buffer.slice(0, at)));
      buffer = buffer.slice(at + 1);
    }
  });
  const exited = once(child, 'exit');
  const first = async () => {
    for (let i = 0; i < 300 && lines.length === 0; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    return lines[0];
  };
  return { child, lines, exited, first };
}

async function answers(url) {
  for (let i = 0; i < 100; i++) {
    try {
      const response = await fetch(url);
      return await response.text();
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  return null;
}

test('T1.1 a port held by another process stops serve with ran=false, the PID and the command', async (t) => {
  const port = await occupy(t);
  const repo = fixture(t, { run: 'touch started; while :; do sleep 1; done', url: `http://127.0.0.1:${port}/` });
  const s = serve(repo);
  t.after(() => { try { process.kill(-s.child.pid, 'SIGKILL'); } catch {} });
  await s.exited;
  assert.equal(s.lines.length, 1);
  const [result] = s.lines;
  assert.equal(result.ok, true);
  assert.equal(result.ran, false);
  assert.equal(result.portInUse.port, port);
  assert.equal(fs.existsSync(path.join(repo.cwd, 'started')), false, 'the server must not start');
  if (hasLsof) {
    assert.equal(result.portInUse.pid, process.pid);
    assert.equal(typeof result.portInUse.command, 'string');
  } else {
    assert.equal(result.portInUse.pid, null);
  }
  assert.equal(repo.invoke('lock', 'release', '--name', 'verify', '--token', repo.token).released, true);
});

test('T1.2 {port} picks a free port per run and substitutes it in run and url', async (t) => {
  const repo = fixture(t, {
    run: `${JSON.stringify(process.execPath)} -e "require('http').createServer((q,s)=>s.end('ok')).listen(+process.argv[1],'127.0.0.1')" {port}`,
    url: 'http://127.0.0.1:{port}/',
  });
  const s = serve(repo);
  try {
    const first = await s.first();
    assert.equal(first.ok, true);
    assert.equal(first.serving, true);
    assert.equal(typeof first.port, 'number');
    assert.ok(first.port > 0);
    assert.equal(first.url, `http://127.0.0.1:${first.port}/`);
    assert.equal(await answers(first.url), 'ok');
  } finally {
    assert.equal(repo.invoke('lock', 'stop', '--name', 'verify', '--token', repo.token).stopped, true);
    await s.exited;
    assert.equal(repo.invoke('lock', 'release', '--name', 'verify', '--token', repo.token).released, true);
  }
});

test('T1.3 without {port} and with a free port serve is unchanged apart from the first line', async (t) => {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  await new Promise((resolve) => probe.close(resolve));
  const url = `http://127.0.0.1:${port}/`;
  const repo = fixture(t, {
    run: `${JSON.stringify(process.execPath)} -e "require('http').createServer((q,s)=>s.end('ok')).listen(${port},'127.0.0.1')"`,
    url,
  });
  const s = serve(repo);
  try {
    const first = await s.first();
    assert.deepEqual(first, { ok: true, serving: true, url, port });
    assert.equal(await answers(url), 'ok');
  } finally {
    assert.equal(repo.invoke('lock', 'stop', '--name', 'verify', '--token', repo.token).stopped, true);
    await s.exited;
    assert.equal(repo.invoke('lock', 'release', '--name', 'verify', '--token', repo.token).released, true);
  }
  const last = s.lines.at(-1);
  assert.equal(last.ok, true);
  assert.ok('exitCode' in last && 'outputTail' in last);
});

const VERIFY_CFG = { ...CFG, verify: { modes: ['http'], devServer: { run: 'make run', url: 'http://127.0.0.1:{port}' } } };

test('P1 the locked Verify prompt reads the first JSON line and names the PID and command of a port holder', async () => {
  const { calls } = await run({ ...BASE, config: VERIFY_CFG, issues: [1] }, { devOut: { touchesUi: true } });
  const verify = (calls.find((c) => c.l.startsWith('verify')) || {}).prompt || '';
  assert.match(verify, /first JSON line/i);
  assert.match(verify, /portInUse/);
  assert.match(verify, /PID/);
  assert.match(verify, /command/);
  assert.doesNotMatch(verify, /poll http:\/\/127\.0\.0\.1:\{port\}/);
  assert.match(verify, /poll the url printed by `lock serve`/);
});

test('P2 without verify.lock a {port} dev server is ran=false with a decision', async () => {
  const cfg = { ...VERIFY_CFG, verify: { ...VERIFY_CFG.verify, lock: false } };
  const { calls } = await run({ ...BASE, config: cfg, issues: [1] }, { devOut: { touchesUi: true } });
  const verify = (calls.find((c) => c.l.startsWith('verify')) || {}).prompt || '';
  assert.match(verify, /\{port\} needs verify\.lock/);
  const plain = { ...CFG, verify: { modes: ['http'], devServer: { run: 'make run', url: 'http://127.0.0.1:5050' }, lock: false } };
  const again = await run({ ...BASE, config: plain, issues: [1] }, { devOut: { touchesUi: true } });
  assert.doesNotMatch((again.calls.find((c) => c.l.startsWith('verify')) || {}).prompt || '', /needs verify\.lock/);
});

test('P3 a port-held ran=false note with PID and command reaches the PR body and the risk reason', async () => {
  const note = 'port 8000 is held by PID 44806 (uvicorn app:app --port 8000), which devflow did not start';
  const { calls } = await run({ ...BASE, config: VERIFY_CFG, issues: [1] },
    { labels: ['needs-e2e', 'risk:low'], verify: { ran: false, notes: note } });
  const ship = (calls.find((c) => c.l.startsWith('ship')) || {}).prompt || '';
  assert.ok(ship.includes(note), ship);
  assert.match(ship, /- Risk: .*PID 44806/);
});

test('A1 accept reads the first serve line, reports a held port and polls the printed url', () => {
  const accept = fs.readFileSync(path.join(__dirname, '..', 'skills', 'accept', 'SKILL.md'), 'utf8');
  const line = accept.split('\n').find((text) => text.includes('lock serve --name verify'));
  assert.match(line, /first JSON line/i);
  assert.match(line, /portInUse/);
  assert.match(line, /PID and command/);
  assert.match(line, /url from that line/);
});
