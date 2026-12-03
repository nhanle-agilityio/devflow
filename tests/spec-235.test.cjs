'use strict';
// #235: spec never prints .env or secret values (key names only) and reports labels read back from GitHub.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const skill = fs.readFileSync(path.join(__dirname, '..', 'skills', 'spec', 'SKILL.md'), 'utf8');

test('S235.1 the skill forbids printing .env files and secret values', () => {
  assert.match(skill, /never print, quote or cat `\.env\*`/i);
  assert.match(skill, /secret values/i);
  assert.match(skill, /never put secret values in issues, specs, PRs or comments/i);
});

test('S235.2 key names only are allowed', () => {
  assert.match(skill, /key names only/i);
  assert.match(skill, /sed 's\/=\.\*\/\/' \.env/);
});

test('S235.3 labels are read back from GitHub after creating issues and reported', () => {
  const m = /re-read each issue's labels from GitHub[^\n]*/i.exec(skill);
  assert.ok(m, 'read-back sentence exists');
  assert.match(m[0], /report those labels/i);
  assert.match(m[0], /never the intended ones/i);
  assert.match(m[0], /differ/i);
});

test('S235.4 the read-back sits in the epic create step and the --file create step', () => {
  const e5 = skill.slice(skill.indexOf('### E5.'), skill.indexOf('### E6.'));
  assert.match(e5, /re-read each issue's labels/i);
  const file = skill.slice(skill.indexOf('## `--file` mode'), skill.indexOf('## Review of the draft'));
  assert.match(file, /re-read each issue's labels/i);
});
