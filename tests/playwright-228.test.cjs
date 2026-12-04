'use strict';
// #228 contract
// T1.1 init proposes the .playwright-mcp/ ignore entry for Playwright, after a yes, and for --upgrade too.
// T1.2 the Verify prompt keeps browser tool output outside the repository (Playwright only).
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { BASE, run } = require('./engine-harness.cjs');

const skill = fs.readFileSync(path.join(__dirname, '..', 'skills', 'init', 'SKILL.md'), 'utf8');

test('T1.1 init and upgrade propose the .playwright-mcp/ ignore entry after a yes', () => {
  const [init, upgrade] = skill.split(/^## Upgrade/m);
  assert.ok(upgrade, 'Expected an Upgrade section');
  const line = init.split('\n').find((l) => l.includes('.playwright-mcp/'));
  assert.ok(line, 'Expected init to mention .playwright-mcp/');
  assert.match(line, /playwright/i);
  assert.match(line, /\.gitignore/);
  assert.match(line, /only after a yes/);
  assert.match(upgrade, /\.playwright-mcp\//);
});

async function verifyPrompt(browserTool) {
  const config = {
    ...BASE.config,
    verify: { modes: ['browser'], browserTool, devServer: { run: 'make run', url: 'http://127.0.0.1:5050' } },
  };
  const { calls } = await run({ ...BASE, config, issues: [228] }, { labels: ['needs-e2e'] });
  const call = calls.find(({ l }) => l.startsWith('verify #228'));
  assert.ok(call, 'Expected a Verify stage');
  return call.prompt;
}

test('T1.2 Playwright Verify prompt keeps tool output outside the repository', async () => {
  const p = await verifyPrompt('playwright');
  assert.match(p, /outside the repository/);
  assert.match(p, /\.playwright-mcp\//);
});

test('T1.2 Chrome Verify prompt does not mention .playwright-mcp/', async () => {
  const p = await verifyPrompt('chrome');
  assert.doesNotMatch(p, /\.playwright-mcp/);
});
