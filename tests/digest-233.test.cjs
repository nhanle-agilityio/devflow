'use strict';
// #233: an empty digest is skipped, and the autopilot builds warnings only from the current tick.

const test = require('node:test');
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const root = join(__dirname, '..');
const cli = join(root, 'bin', 'devflow-digest');
const read = (file) => readFileSync(join(root, file), 'utf8');
const day = { epic: 162, date: '2026-11-26' };
const run = (input) => {
  const result = spawnSync(cli, [], { input: JSON.stringify(input), encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
};

test('T1.1 an input with no events returns skip and no markdown', () => {
  for (const input of [day, { ...day, waitingPrs: [], decisions: [], bugs: [], waiting: [], doneToday: { mergedPrs: [], closedIssues: [] }, cost: [], warnings: [] }]) {
    const { status, stdout, stderr } = run(input);
    assert.equal(status, 0, stderr);
    assert.deepEqual(JSON.parse(stdout), { ok: true, skip: true, reason: 'nothing to report' });
    assert.doesNotMatch(stdout, /Daily digest|###/);
  }
});

test('T1.2 decisions that need no review do not count as events', () => {
  const { stdout } = run({ ...day, decisions: [{ issue: 3, question: 'q', option: 'o', needsReview: false }] });
  assert.equal(JSON.parse(stdout).skip, true);
});

test('T1.3 any non-empty section still renders the digest', () => {
  const inputs = [
    { warnings: ['a warning'] },
    { waiting: [{ issue: 5, reason: 'blocked by #4' }] },
    { bugs: [{ number: 9, title: 't', url: 'https://x/9', forIssue: 5 }] },
    { doneToday: { closedIssues: [5] } },
    { decisions: [{ issue: 3, question: 'q', option: 'o', needsReview: true }] },
    { cost: [{ pr: 7, agentCalls: 0 }] },
  ];
  for (const fields of inputs) {
    const { status, stdout, stderr } = run({ ...day, ...fields });
    assert.equal(status, 0, stderr);
    assert.match(stdout, /^## Daily digest 2026-11-26 \(epic #162\)/, JSON.stringify(fields));
    assert.match(stdout, /### Done today/);
  }
});

test('T1.4 the skill posts nothing on skip, keeps lastDigestDate and takes warnings from this tick only', () => {
  const skill = read('skills/autopilot/SKILL.md');
  const para = skill.split('\n').filter((l) => /devflow-digest/.test(l)).join('\n');
  assert.match(para, /skip/i);
  assert.match(para, /post nothing/i);
  assert.match(para, /leave `lastDigestDate` unchanged/i);
  assert.match(para, /warnings[^.\n]*only[^.\n]*(?:this|current) tick/i);
  assert.match(para, /never[^.\n]*(?:earlier digest|saved plan)/i);
  assert.match(para, /`lastDigestDate`[^.\n]*only after[^.\n]*(?:posted|updated)/i);
});

test('T1.5 the report skill tells the reader when the digest is skipped', () => {
  assert.match(read('skills/report/SKILL.md'), /skip[^.\n]*Nothing to report|Nothing to report[^.\n]*skip/i);
});
