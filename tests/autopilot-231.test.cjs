'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { planTick } = require('../bin/devflow-autopilot');

const bin = path.join(__dirname, '..', 'bin', 'devflow-autopilot');
const now = '2026-12-03T10:00:00Z';
const child = (number, extra = {}) => ({
  number, state: 'open', labels: ['agent:ready'], hotspots: [], dependsOn: [], pr: null, lastActivity: now, body: '', ...extra,
});
const run = (input) => spawnSync('node', [bin], { input: JSON.stringify(input), encoding: 'utf8' });

test('T1.1 a top-level prs exits 1 and says it belongs on each child', () => {
  const input = { now, children: [child(1)], prs: [{ number: 5, state: 'open', merged: false, base: 'main', aheadBy: 1, mergedAt: null }] };
  assert.throws(() => planTick(input), /"prs" belongs on each child issue, not at the top level/);
  const res = run(input);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /"prs" belongs on each child issue/);
});

test('T1.1 an unknown top-level key exits 1 and names it', () => {
  const res = run({ now, children: [child(1)], foo: 1 });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /unknown top-level key "foo"/);
});

test('T1.1 an unknown child key exits 1 and names it and the issue', () => {
  const res = run({ now, children: [child(7, { wat: true })] });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /#7 has unknown key "wat"/);
  assert.throws(() => planTick({ now, children: [child(1)], external: [{ number: 9, state: 'open', labels: [], nope: 1 }] }), /#9 has unknown key "nope"/);
});

test('T1.1 a top-level key that belongs on each child is told so', () => {
  assert.throws(() => planTick({ now, children: [child(1)], dependsOn: [2] }), /"dependsOn" belongs on each child issue/);
});

test('a full valid input with every documented key still plans', () => {
  const out = planTick({
    now, children: [child(1, { prs: [], reopenedAt: null, activeClaim: false, explicitHold: false })],
    external: [{ number: 9, state: 'closed', labels: [], pr: null, prs: [], reopenedAt: null }],
    labels: { ready: 'agent:ready' }, autoReady: 'off', maxLanes: 3, ignoreHotspots: [], stallHours: 12,
    maxAgentCallsPerTick: 20, agentCallsUsed: 0, nextTaskMaxAgentCalls: 0, activeIssues: [], activeLaneIds: [],
    membershipComplete: true, requests: {}, unknownLanes: false, epic: 100, unmatchedLanes: [],
    orphanMinutes: 15, laneSessions: [], recentFailures: [], retryMinutes: 30, baseBranch: 'main',
  });
  assert.deepEqual(out.dispatch, [{ issues: [1] }]);
});

test('T1.2 the skill requires planner output for every reported wait, hold or dispatch', () => {
  const skill = fs.readFileSync(path.join(__dirname, '..', 'skills', 'autopilot', 'SKILL.md'), 'utf8');
  assert.match(skill, /every wait, hold, stall, orphan or dispatch[^.]*this tick's `devflow-autopilot` output/i);
  assert.match(skill, /quot\w+ (the helper's|its) reason/);
  assert.match(skill, /never plan by hand/);
});
