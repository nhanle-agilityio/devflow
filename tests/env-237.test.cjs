'use strict';
// #237: sessions on macOS must not call `timeout` or use datetime.UTC (Python 3.9); autopilot and next-task say so.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (f) => fs.readFileSync(path.join(ROOT, f), 'utf8');

for (const skill of ['autopilot', 'next-task']) {
  test(`E237.1 ${skill} carries the environment note`, () => {
    const text = read(`skills/${skill}/SKILL.md`);
    const m = /^\*\*Environment:\*\*[^\n]*/m.exec(text);
    assert.ok(m, 'Environment paragraph exists');
    assert.ok(m.index < text.indexOf('\n## '), 'before the first step heading');
    assert.match(m[0], /`timeout`/);
    assert.match(m[0], /macOS/);
    assert.match(m[0], /3\.9/);
    assert.match(m[0], /`(?:datetime\.)?timezone\.utc`/);
    assert.match(m[0], /not `datetime\.UTC`/);
  });
}

const walk = (dir, out = []) => {
  for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    const p = `${dir}/${e.name}`;
    if (e.isDirectory()) walk(p, out);
    else out.push(p);
  }
  return out;
};

test('E237.2 no helper or prompt runs `timeout` as a command', () => {
  const files = [
    ...walk('bin'),
    ...fs.readdirSync(path.join(ROOT, 'workflows')).filter((f) => f.endsWith('.js')).map((f) => `workflows/${f}`),
    ...walk('skills').filter((f) => f.endsWith('/SKILL.md')),
  ];
  assert.ok(files.length > 5);
  // `timeout 30 cmd`, `timeout -k 5 cmd`, `timeout --signal ...` at a line start, after a backtick, quote, ;, &, |, ( or $(.
  const re = /(?:^|[`'";&|(]\s*|\$\(\s*|&&\s*)timeout\s+(?:\d|-{1,2}[a-zA-Z])/m;
  for (const f of files) assert.doesNotMatch(read(f), re, `${f} calls timeout`);
  // The detector itself catches the shapes it is meant to.
  for (const bad of ['`timeout 30 npm test`', 'timeout 5 git fetch', 'a && timeout -k 5 b', '$(timeout 3 x)']) assert.match(bad, re);
  for (const ok of ['the Bash tool timeout parameter', 'timeout: 5000', '--timeout 30', 'a 30 second timeout']) assert.doesNotMatch(ok, re);
});
