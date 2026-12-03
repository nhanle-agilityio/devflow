'use strict';
// #234: doctor check 3 reads check runs; a 403 is a warn naming the missing Checks read permission.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const skill = fs.readFileSync(path.join(__dirname, '..', 'skills', 'doctor', 'SKILL.md'), 'utf8');
const c3 = /^3\. \*\*[^\n]*(?:\n(?!\d+\. \*\*|## )[^\n]*)*/m.exec(skill);

test('D234.1 check 3 reads check runs of a recent commit', () => {
  assert.ok(c3, 'check 3 exists');
  assert.match(c3[0], /check runs/i);
  assert.match(c3[0], /commits\/<sha>\/check-runs/);
});

test('D234.2 a 403 warns about the missing Checks read permission', () => {
  assert.match(c3[0], /403/);
  assert.match(c3[0], /Checks: read/);
  assert.match(c3[0], /Resource not accessible/);
});

test('D234.3 names the effect on autopilot and sync', () => {
  assert.match(c3[0], /autopilot and sync/i);
});
