'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { planTick } = require('../bin/devflow-autopilot');
const { allowRules } = require('../bin/devflow-setup');

const now = '2026-12-03T10:00:00Z';
const started = '2026-12-03T08:00:00Z';
const finished = '2026-12-03T09:00:00Z';

const child = (number, labels = ['agent:ready']) => ({
  number, state: 'open', labels, hotspots: [], dependsOn: [], pr: null, lastActivity: now, body: '',
});
const issue = (number, overrides = {}) => ({ number, finishedAt: finished, activeClaim: false, ...overrides });
const lane = (overrides = {}) => ({
  id: 'lane-session-1', state: 'working', startedAt: started, worktreeBusy: false, issues: [issue(1)], ...overrides,
});
const tick = (laneSessions, extra = {}) => planTick({
  now, children: [child(1, ['agent:in-progress'])], activeIssues: [1], activeLaneIds: ['lane-session-1'],
  laneSessions, ...extra,
});

test('T1.1 a finished working lane is listed, then its issue dispatches after the stop', () => {
  const first = tick([lane()]);
  assert.deepEqual(first.stopLanes, [{ id: 'lane-session-1', issues: [1] }]);
  assert.deepEqual(first.dispatch, []);
  assert.deepEqual(first.running, [1]);
  const second = planTick({ now, children: [child(1)], activeIssues: [], activeLaneIds: [], laneSessions: [] });
  assert.deepEqual(second.stopLanes, []);
  assert.deepEqual(second.dispatch, [{ issues: [1] }]);
});

test('T1.2 a lane is never listed when the evidence does not hold', () => {
  const cases = {
    'active claim': lane({ issues: [issue(1, { activeClaim: true })] }),
    'busy worktree': lane({ worktreeBusy: true }),
    blocked: lane({ state: 'blocked' }),
    'no finishedAt': lane({ issues: [issue(1, { finishedAt: null })] }),
    'finishedAt equal to startedAt': lane({ issues: [issue(1, { finishedAt: started })] }),
    'finishedAt before startedAt': lane({ issues: [issue(1, { finishedAt: '2026-12-03T07:00:00Z' })] }),
    'no issues': lane({ issues: [] }),
    'one of two unfinished': lane({ issues: [issue(1), issue(2, { finishedAt: null })] }),
    'one of two claimed': lane({ issues: [issue(1), issue(2, { activeClaim: true })] }),
  };
  for (const [name, laneSession] of Object.entries(cases)) {
    assert.deepEqual(tick([laneSession]).stopLanes, [], name);
  }
});

test('T1.2 a lane with several finished issues lists them all, and lanes are independent', () => {
  const result = tick([
    lane({ issues: [issue(1), issue(2)] }),
    lane({ id: 'lane-session-2', issues: [issue(3, { activeClaim: true })] }),
  ]);
  assert.deepEqual(result.stopLanes, [{ id: 'lane-session-1', issues: [1, 2] }]);
});

test('T1.2 an unfinished lane keeps its capacity and issues in the same call', () => {
  const result = tick([lane()], { maxLanes: 1, children: [child(1, ['agent:in-progress']), child(2)] });
  assert.equal(result.stopLanes.length, 1);
  assert.deepEqual(result.dispatch, []);
  assert.deepEqual(result.running, [1]);
});

test('validation: laneSessions is optional and strict', () => {
  const without = planTick({ now, children: [child(1)] });
  assert.deepEqual(without.stopLanes, []);
  const bad = [
    'x', {}, [null], [lane({ id: '' })], [lane({ id: 5 })], [lane({ state: 1 })],
    [lane({ startedAt: 'nope' })], [lane({ startedAt: undefined })], [lane({ worktreeBusy: 'no' })],
    [lane({ issues: 'x' })], [lane({ issues: [issue(0)] })], [lane({ issues: [issue(1.5)] })],
    [lane({ issues: [issue(1, { finishedAt: 'nope' })] })], [lane({ issues: [issue(1, { activeClaim: 'no' })] })],
    [lane({ issues: [null] })],
  ];
  for (const laneSessions of bad) {
    assert.throws(() => planTick({ now, children: [child(1)], laneSessions }), /laneSessions/, JSON.stringify(laneSessions));
  }
});

test('T1.3 the allow list has the narrow claude stop rule and no broader claude rule', () => {
  const allow = allowRules({ github: { owner: 'o', repo: 'r' }, baseBranch: 'main', checks: [] });
  assert.ok(allow.includes('Bash(claude stop:*)'));
  const broad = allow.filter((rule) => /^Bash\(claude(:| \*|\))/.test(rule) || /^Bash\(claude \*/.test(rule));
  assert.deepEqual(broad, []);
});

test('the skills describe the lane cleanup', () => {
  const read = (file) => require('node:fs').readFileSync(require('node:path').join(__dirname, '..', file), 'utf8');
  assert.match(read('skills/next-task/SKILL.md'), /TaskStop/);
  const autopilot = read('skills/autopilot/SKILL.md');
  assert.match(autopilot, /laneSessions/);
  assert.match(autopilot, /stopLanes/);
  assert.match(autopilot, /claude stop/);
});
