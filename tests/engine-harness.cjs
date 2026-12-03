'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { checkReply } = require('./check-reply.cjs');
const { scanWeakenedChecks, checkConfigGlobs } = require('../bin/devflow-scan');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'workflows', 'next-task-engine.js'), 'utf8').replace(/^export /m, '');
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const CFG = {
  github: { owner: 'o', repo: 'r', remote: 'origin' },
  baseBranch: 'main',
  checks: [{ name: 'test', run: 'make test' }],
  specDir: 'docs/specs',
};
const BASE = { config: CFG, limit: 3, startBranch: 'main', prTemplatePath: '', claimId: 'C-me', pluginRoot: '/plugin' };
const checkHead = 'a'.repeat(40);
const QA = { qaFiles: ['tests/test_a.py'], devFiles: ['src/x.py'] };

// opts: per-stage overrides, each a function of the issue number or a plain value.
async function run(args, opts = {}) {
  const calls = [];
  const logs = [];
  const pick = (v, n, x) => (typeof v === 'function' ? v(n, x) : v);
  const checkCalls = {};
  const agent = async (prompt, o) => {
    const l = o.label;
    calls.push({ l, prompt, model: o.model, agentType: o.agentType, schema: o.schema, options: o });
    if (opts.reviewerMissing && o.agentType) throw new Error('Unknown agent type ' + o.agentType);
    const n = Number((/#(\d+)/.exec(l) || [])[1]);
    if (opts.onCall) await opts.onCall(l, n);
    const result = await opts.agentResult?.(prompt, o);
    if (result !== undefined) return result;
    if (l === 'select issues') {
      return {
        issues: (args.issues || []).map((i) => ({ number: i, title: 't' + i, labels: opts.selectLabels ? opts.selectLabels(i) : opts.labels || [], body: opts.body !== undefined ? pick(opts.body, i) : 'spec docs/specs/a.md', dependsOn: [], parents: opts.parents ? pick(opts.parents, i) : [], ...(opts.resumeBranch ? { resumeBranch: pick(opts.resumeBranch, i), resumePrNumber: 100 + i } : {}) })),
        skipped: [],
      };
    }
    if (l.startsWith('claim check')) {
      const issueLabels = opts.claimLabels !== undefined ? pick(opts.claimLabels, n) : opts.selectLabels ? opts.selectLabels(n) : opts.labels || [];
      return {
        issueOpen: true, issueLabels, lastBlockedAt: null, additionalCloses: [],
        prBase: args.config.baseBranch, carriedRisk: { risk: 'low' },
        claims: [{ commentId: 10 + n, claimId: args.claimId, createdAt: '2026-01-01T00:00:05Z' }],
        ...(opts.resumeBranch ? { prState: 'open', prLabels: [] } : {}),
        ...pick(opts.shipRead, n),
      };
    }
    if (l.startsWith('claim')) {
      if (pick(opts.claimProblem, n)) return { taken: false, claims: [], problem: pick(opts.claimProblem, n) };
      if (pick(opts.taken, n)) return { taken: true, takenBy: 'agent:in-progress', claims: [] };
      const mine = { commentId: 10 + n, claimId: args.claimId, createdAt: '2026-01-01T00:00:05Z' };
      const other = pick(opts.lose, n) ? [{ commentId: 1, claimId: 'other-1', createdAt: '2026-01-01T00:00:01Z' }] : [];
      if (opts.myAuthor !== undefined) mine.author = opts.myAuthor;
      if (other[0] && opts.winnerAuthor !== undefined) other[0].author = opts.winnerAuthor;
      const out = { taken: false, claims: [mine].concat(other) };
      // T6: the claim reports the labels, spec path and fix-introduced flag it read from GitHub; by default they equal the Select copy's.
      out.labels = opts.claimLabels !== undefined ? pick(opts.claimLabels, n) : opts.selectLabels ? opts.selectLabels(n) : opts.labels || [];
      out.specPath = '';
      out.introducedBy = false;
      Object.assign(out, pick(opts.claimOut, n) || {});
      if (opts.assignedByRun !== undefined) out.assignedByRun = opts.assignedByRun;
      return out;
    }
    if (l.startsWith('release')) return { ok: true };
    if (l.startsWith('integrate')) return Object.assign({ ok: true, integrationSha: 'abc1234def', merged: ['a', 'b'] }, pick(opts.integrateOut, n) || {});
    if (l.startsWith('branch')) return Object.assign({ ok: true, branch: pick(opts.resumeBranch, n) || 'feat/' + n + '-x' }, pick(opts.branch, n) || {});
    if (l.startsWith('plan')) {
      const t6 = { acceptanceCriteria: 0, httpOrE2eRows: false };
      const planRes = pick(opts.planBlocked, n)
        ? Object.assign({ status: 'blocked', plan: 'P', questions: ['[BA] q1', '[QA] q2'], qaFiles: [], devFiles: [], specRead: 'docs/specs/a.md' }, t6, pick(opts.planOut, n) || {})
        : Object.assign({ status: 'ready', plan: 'PLAN' + n, questions: [], qaFiles: opts.qaFiles || [], devFiles: opts.devFiles || ['src/x.py'], specRead: 'docs/specs/a.md' }, t6, pick(opts.planOut, n) || {});
      for (const k of Object.keys(planRes)) if (planRes[k] === undefined) delete planRes[k];
      return planRes;
    }
    if (l.startsWith('qa-fix')) {
      return Object.assign({ status: 'done', summary: 'qf', commits: [], filesChanged: [], assumptions: [], outOfScope: [], touchesUi: false, specRead: 'none' }, pick(opts.qaFixOut, n) || {});
    }
    if (l.startsWith('qa')) {
      return Object.assign({ status: 'done', tests: [{ rowId: 'T1.1', test: 'test_t1_1' }], filesChanged: opts.qaFiles || [], questions: [], specRead: 'docs/specs/a.md' }, opts.qaOut || {});
    }
    if (l.startsWith('commit')) return { ok: true, commits: ['t1 test(#1): x', 'f1 feat(#1): y'], failedFirst: opts.failedFirst !== false, failureNote: '404' };
    if (l.startsWith('fix') && opts.fixOut !== undefined) {
      const f = pick(opts.fixOut, n);
      if (f === null) return null;
      return Object.assign({ status: 'done', summary: 'f', commits: [], filesChanged: [], assumptions: [], outOfScope: [], touchesUi: false, specRead: 'none' }, f);
    }
    if (l.startsWith('implement') || l.startsWith('fix')) {
      return Object.assign(
        { status: 'done', summary: 's', commits: ['a b'], filesChanged: ['src/x.py'], assumptions: [], outOfScope: [], touchesUi: false, specRead: 'docs/specs/a.md' },
        pick(opts.devOut, n) || {},
      );
    }
    if (l.startsWith('check')) {
      checkCalls[n] = (checkCalls[n] || 0) + 1;
      const failures = opts.checkFail?.(n, checkCalls[n]) ||
        (opts.checkFirstFails && checkCalls[n] === 1 ? [{ check: 'test', output: 'boom' }] : []);
      return checkReply({ checks: args.config.checks, prompt, failures, head: checkHead });
    }
    if (l.startsWith('verify')) return Object.assign({ ran: true, mode: 'http', steps: [], notes: '', head: checkHead }, pick(opts.verify, n) || {});
    // The scan agent runs bin/devflow-scan and returns its hits; the stub scans opts.diff with the same helpers.
    if (l.startsWith('scan')) {
      const text = pick(opts.diff, n);
      if (text === null) return null;
      if (opts.scanFails) return { scanned: false, hits: [], error: 'fatal: bad revision' };
      return { scanned: true, hits: scanWeakenedChecks(text || '', checkConfigGlobs(args.config.checks)) };
    }
    if (l.startsWith('review')) {
      const r = pick(opts.review, n, o.agentType);
      return Object.assign({ issueRead: true }, r ? JSON.parse(JSON.stringify(r)) : { verdict: 'pass', findings: [] });
    }
    if (l.startsWith('changed-files')) return opts.changedFiles !== undefined ? pick(opts.changedFiles, n) : { ok: true, files: ['src/x.py'] };
    if (l.startsWith('decisions')) return { ok: true, appended: ['- line'] };
    if (l.startsWith('ship')) return Object.assign({ ok: true, prNumber: 100 + n, url: 'u' + n }, pick(opts.ship, n) || {});
    if (l.startsWith('retreat')) return { ok: true };
    if (l.startsWith('blocked')) return { ok: true, pushed: false };
    if (l.startsWith('restore')) return { ok: true };
    throw new Error('unexpected agent ' + l);
  };
  const parallel = async (fns) => Promise.all(fns.map((f) => f()));
  const fn = new AsyncFunction('args', 'agent', 'phase', 'log', 'parallel', SRC);
  const rep = await fn(args, agent, () => {}, (m) => logs.push(m), parallel);
  return { rep, calls, logs };
}
async function helpers() {
  const fn = new AsyncFunction('args', 'agent', 'phase', 'log', 'parallel', SRC);
  return fn({ exports: true }, null, () => {}, () => {}, null);
}
// The JSON a commit or ship prompt passes as one `--payload-b64 <base64>` argument (see #229).
function payloadOf(prompt) {
  const expanded = /--payload-b64 \u00ab(.*?)\u00bb/.exec(prompt); // a prompt already run through expand()
  if (expanded) return JSON.parse(expanded[1]);
  const match = /--payload-b64 '?([A-Za-z0-9+/=]+)'?/.exec(prompt);
  if (!match) throw new Error('missing --payload-b64 argument in prompt');
  return JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
}
// The prompt with its `--payload-b64` argument replaced by the decoded JSON, for assertions on the payload's text.
function expand(prompt) {
  return String(prompt).replace(/--payload-b64 '?([A-Za-z0-9+/=]+)'?/g,
    (_, b64) => '--payload-b64 \u00ab' + JSON.stringify(JSON.parse(Buffer.from(b64, 'base64').toString('utf8'))) + '\u00bb');
}
module.exports = { CFG, BASE, QA, run, helpers, payloadOf, expand };
