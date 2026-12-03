'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');

const root = join(__dirname, '..');
const skill = readFileSync(join(root, 'skills', 'answer', 'SKILL.md'), 'utf8');
const now = '2026-11-26T10:00:00Z';

const tick = (body) => require(join(root, 'bin', 'devflow-autopilot')).planTick({
  now,
  autoReady: 'all',
  children: [{ number: 5, state: 'open', labels: [], hotspots: [], dependsOn: [], pr: null, lastActivity: now, body }],
});

test('T1.1 the skill reads the body Open questions section when no questions comment exists', () => {
  assert.match(skill, /no questions comment[\s\S]{0,300}`## Open questions`|`## Open questions`[\s\S]{0,300}no questions comment|none[\s\S]{0,200}`## Open questions`/i);
  assert.match(skill, /issue body's `## Open questions`/);
  assert.match(skill, /next `## ` heading/);
});

test('T1.2 the skill sets the section to None, appends answers to Decisions and re-reads the body first', () => {
  assert.match(skill, /single line `None`/);
  assert.match(skill, /answered by @<login>/);
  assert.match(skill, /`## Decisions`/);
  assert.match(skill, /re-read the (issue )?body right before writing/i);
  assert.match(skill, /changed since/i);
});

test('T1.3 a body written the way the skill describes is not held; a remaining question is', () => {
  const answered = '## Summary\nShip it.\n\n## Open questions\n\nNone\n\n## Decisions\n\n- Which format? — JSON (answered by @me, 2026-12-03)\n';
  assert.deepEqual(tick(answered).ready, [5]);
  const partial = '## Open questions\n\n- Which owner?\n\n## Decisions\n\n- Which format? — JSON (answered by @me, 2026-12-03)\n';
  const result = tick(partial);
  assert.deepEqual(result.ready, []);
  assert.equal(result.waiting.find((w) => w.issue === 5).reason, 'open questions');
});
