'use strict';
// Devflow merge gate. Called from .github/workflows/devflow-merge-gate.yml.
// Merges at most one `devflow` + `risk:low` PR per run, and only when everything is green.
// Candidates are tried in priority order (the linked issue's labels.priority label, then PR number);
// priority only changes the order, never the rules.
// A PR labelled labels.decisionsReview (the run took decisions) waits for a human unless nextTask.trustDecisions is true.
// Config: .claude/devflow.json (baseBranch, github, labels, review, mergeGate, nextTask, spec). Claude itself never merges.
// While review.github is off the devflow/review check is ignored; with no other required check left the gate
// refuses to merge anything (see effectiveRequiredChecks).

const fs = require('fs');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const exec = promisify(execFile);
const { createHash } = require('node:crypto');

const reviewBinding = (description) => / \[#(\d+):([a-f0-9]{64})\]$/.exec(description || '');

const CONFIG_PATH = '.claude/devflow.json';
const CONFLICT_MARKER = '<!-- devflow-gate:conflict -->';
const CONFLICT_RECORD = /^<!-- devflow-gate:conflict event=(\d+) -->/;
const CONFLICT_PENDING = /^<!-- devflow-gate:conflict pending-after=(\d+) label=(\S+) -->/;
const AUTO_READY_MARKER = '<!-- devflow-auto-ready -->';
const GATE_MERGED_MARKER = '<!-- devflow-gate-merged -->';
const ALWAYS_PROTECTED = ['main', 'master', 'develop', 'trunk', 'production'];
// Paths that are always high risk, whatever the label says: CI and the agent's own configuration.
const ALWAYS_HIGH_PATHS = ['.github/**', '.claude/**'];
const REVIEW_CONTEXT = 'devflow/review';
const REVIEW_BOT = 'github-actions[bot]';

const DEFAULTS = {
  baseBranch: 'main',
  labels: {
    devflow: 'devflow', riskLow: 'risk:low', riskHigh: 'risk:high', blocked: 'agent:blocked', stacked: 'stacked', decisionsReview: 'decisions:review',
    inProgress: 'agent:in-progress', review: 'agent:review', ready: 'agent:ready', triage: 'needs-triage',
    epicApproved: 'epic:approved',
    priority: ['priority:critical', 'priority:high', 'priority:normal', 'priority:low'],
  },
  mergeGate: { enabled: false, dryRun: true, requiredChecks: ['devflow/review'], method: 'merge' },
};

function withDefaults(raw) {
  const c = raw || {};
  return {
    ...c,
    baseBranch: c.baseBranch || DEFAULTS.baseBranch,
    labels: { ...DEFAULTS.labels, ...(c.labels || {}) },
    risk: { ...(c.risk || {}) },
    review: { github: false, ...(c.review || {}) },
    mergeGate: { ...DEFAULTS.mergeGate, ...(c.mergeGate || {}) },
  };
}

// The checks the gate waits for: mergeGate.requiredChecks, without devflow/review while review.github is off.
function effectiveRequiredChecks(config) {
  const list = Array.isArray(config.mergeGate?.requiredChecks) ? config.mergeGate.requiredChecks : [];
  return config.review?.github === true ? list : list.filter((n) => n !== REVIEW_CONTEXT);
}

const NO_CHECKS_REASON =
  `no required checks (${REVIEW_CONTEXT} is ignored while review.github is off); refusing to merge`;

// Glob to anchored RegExp: ** crosses "/", * and ? do not. "**/" also matches zero directories.
// Copy of globToRegExp in workflows/next-task-engine.js (the gate cannot import it); tests keep them equal.
function globToRegExp(glob) {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === '*') {
      if (glob[i + 1] === '*') {
        if (glob[i + 2] === '/') {
          re += '(?:.*/)?';
          i += 2;
        } else {
          re += '.*';
          i += 1;
        }
      } else {
        re += '[^/]*';
      }
    } else if (c === '?') {
      re += '[^/]';
    } else {
      re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
    }
  }
  return new RegExp(`^${re}$`);
}

// The first changed file (new or, for a rename, previous name) that matches a high-risk glob, or null.
function highRiskHit(files, config) {
  const globs = [...(Array.isArray(config.risk?.highPaths) ? config.risk.highPaths : []), ...ALWAYS_HIGH_PATHS];
  const compiled = globs.filter((g) => typeof g === 'string' && g).map((g) => [g, globToRegExp(g)]);
  for (const f of files) {
    for (const name of [f.filename, f.previous_filename]) {
      if (!name) continue;
      const hit = compiled.find(([, re]) => re.test(name));
      if (hit) return { file: name, glob: hit[0] };
    }
  }
  return null;
}

// Workspace file first (default branch), then the same file at baseBranch, which is the source of truth.
async function loadConfig({ github, context, core }) {
  const { owner, repo } = context.repo;
  let local = {};
  try {
    local = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch (e) {
    core.info(`No readable ${CONFIG_PATH} in the workspace: ${e.message}`);
  }
  let config = local;
  const baseBranch = local.baseBranch || DEFAULTS.baseBranch;
  try {
    const res = await github.rest.repos.getContent({ owner, repo, path: CONFIG_PATH, ref: baseBranch });
    config = JSON.parse(Buffer.from(res.data.content, 'base64').toString('utf8'));
  } catch (e) {
    core.info(`Could not fetch ${CONFIG_PATH} at ${baseBranch}, using the workspace copy: ${e.message}`);
  }
  return withDefaults(config);
}

// Index of the first label in `list` that the item has. No priority label counts as the "normal" entry
// (the first one whose name ends in "normal"), or after every listed priority when there is none.
function priorityRank(names, list) {
  const order = Array.isArray(list) ? list : [];
  const has = new Set(names || []);
  const hit = order.findIndex((l) => has.has(l));
  if (hit !== -1) return hit;
  const normal = order.findIndex((l) => /normal$/i.test(l));
  return normal !== -1 ? normal : order.length;
}

// Sorted copy: lower rank first, then lower PR number.
function orderCandidates(prs) {
  return [...prs].sort((a, b) => a.rank - b.rank || a.number - b.number);
}

async function readIssueCached({ github, context }, state, number) {
  const { owner, repo } = context.repo;
  state.issues = state.issues || new Map();
  if (!state.issues.has(number)) {
    const { data } = await github.rest.issues.get({ owner, repo, issue_number: number });
    state.issues.set(number, data);
  }
  return state.issues.get(number);
}

async function listCandidates(ctx, config, only, state) {
  const { github, context, core } = ctx;
  const { owner, repo } = context.repo;
  const open = await github.paginate(github.rest.pulls.list, { owner, repo, state: 'open', per_page: 100 });
  const mine = open
    .filter((p) => (p.labels || []).some((l) => l.name === config.labels.devflow))
    .filter((p) => !only || p.number === only);
  const ranked = [];
  for (const pr of mine) {
    // The best priority among the linked issues; the PR's own labels when it links none.
    let names = (pr.labels || []).map((l) => l.name);
    const linked = linkedIssues(pr.body);
    if (linked.length) {
      names = [];
      for (const n of linked) {
        try {
          const issue = await readIssueCached(ctx, state, n);
          names = names.concat((issue.labels || []).map((l) => (typeof l === 'string' ? l : l.name)));
        } catch (e) {
          core.info(`#${pr.number}: could not read linked issue #${n} for its priority: ${e.message}`);
        }
      }
    }
    ranked.push(Object.assign(pr, { rank: priorityRank(names, config.labels.priority) }));
  }
  return orderCandidates(ranked);
}

function linkedIssues(body) {
  const nums = new Set();
  const re = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\s+#(\d+)/gi;
  let m;
  while ((m = re.exec(body || ''))) nums.add(Number(m[1]));
  return [...nums];
}

function reviewState(statuses, pr) {
  // Statuses are newest first. The same SHA can appear on multiple PRs or on both sides of a retarget.
  const latest = statuses.find((status) => {
    if (status.context !== REVIEW_CONTEXT || status.creator?.login !== REVIEW_BOT) return false;
    const bound = reviewBinding(status.description);
    return !bound || bound[1] === String(pr.number);
  });
  const baseKey = createHash('sha256').update(pr.base.ref).digest('hex');
  return latest && (reviewBinding(latest.description)?.[2] === baseKey ? latest.state : 'needs fresh review');
}

function readStatuses({ github, reader, context }, sha) {
  const client = reader || github;
  return client.paginate(client.rest.repos.listCommitStatusesForRef, {
    ...context.repo, ref: sha, per_page: 100,
  });
}

// Review requires a bound status. Other checks can use a successful check run or status.
// Read with the workflow's GITHUB_TOKEN when available, since the PAT may lack Checks access.
async function checksGreen(ctx, pr, names) {
  const { github, reader, context } = ctx;
  const client = reader || github;
  const sha = pr.head.sha;
  const runs = await client.paginate(client.rest.checks.listForRef, { ...context.repo, ref: sha, per_page: 100 });
  const statuses = await readStatuses(ctx, sha);
  let reason = null;
  let running = false;
  let failed = false;
  for (const name of names) {
    if (name === REVIEW_CONTEXT) {
      const state = reviewState(statuses, pr);
      if (state === 'success') continue;
      if (state === 'pending') running = true;
      if (state === 'failure' || state === 'error') failed = true;
      reason ||= `waiting for ${name}: ${state || 'missing'}`;
      continue;
    }
    const mine = runs
      .filter((r) => r.name === name)
      .sort((a, b) => String(b.started_at || '').localeCompare(String(a.started_at || '')) || b.id - a.id);
    const latestRun = mine[0];
    const latestStatus = statuses.find((s) => s.context === name);
    const runOk = latestRun && latestRun.status === 'completed' && latestRun.conclusion === 'success';
    const statusOk = latestStatus && latestStatus.state === 'success';
    if (runOk || statusOk) continue;
    // In flight: something is running and nothing has failed. Runs `waiting`/`requested` and missing checks are not running.
    if (latestRun && latestRun.status === 'completed') failed = true;
    else if (latestRun && ['queued', 'in_progress'].includes(latestRun.status)) running = true;
    if (latestStatus && ['failure', 'error'].includes(latestStatus.state)) failed = true;
    else if (latestStatus && latestStatus.state === 'pending') running = true;
    if (reason) continue;
    const state = latestRun
      ? latestRun.status === 'completed' ? latestRun.conclusion : latestRun.status
      : latestStatus ? latestStatus.state : 'missing';
    reason = `waiting for ${name}: ${state}`;
  }
  if (reason) return { ok: false, reason, inFlight: running && !failed };
  return { ok: true, inFlight: false };
}

// A thread blocks when it is unresolved, not outdated, and judged by its first comment:
// - no comment, no author (deleted user) or no association: does not block.
// - started by the PR author, or by the review bot (`__typename` Bot, login `claude`): blocks when its
//   last comment is not by the PR author (the author's reply, e.g. from /devflow:sync, counts as an answer).
// - started by any other bot: does not block.
// - started by a human (`__typename` User, whatever the login): blocks while unresolved when the association
//   is OWNER, MEMBER or COLLABORATOR, even after an author reply; any other association does not block.
// Logins are compared without the `[bot]` suffix.
const TRUSTED_ASSOCIATIONS = ['OWNER', 'MEMBER', 'COLLABORATOR'];
const stripBot = (login) => (typeof login === 'string' ? login.replace(/\[bot\]$/, '') : login);

async function unresolvedThreads({ github, context }, pr) {
  const { owner, repo } = context.repo;
  const res = await github.graphql(
    `query($owner:String!,$repo:String!,$number:Int!){
       repository(owner:$owner,name:$repo){
         pullRequest(number:$number){
           reviewThreads(first:100){ nodes{ isResolved isOutdated
             first: comments(first:1){ nodes{ authorAssociation author{ __typename login } } }
             last: comments(last:1){ nodes{ author{ login } } } } }
         }
       }
     }`,
    { owner, repo, number: pr.number },
  );
  const nodes = res?.repository?.pullRequest?.reviewThreads?.nodes || [];
  const author = stripBot(pr.user?.login);
  return nodes.filter((n) => {
    if (n.isResolved || n.isOutdated) return false;
    const all = n.comments?.nodes || [];
    const first = n.first?.nodes?.[0] ?? all[0];
    const starter = first?.author;
    if (!starter?.login || !first.authorAssociation) return false;
    const startLogin = stripBot(starter.login);
    const lastLogin = stripBot((n.last?.nodes?.[0] ?? all[all.length - 1])?.author?.login);
    const answered = !!author && lastLogin === author;
    if (author && startLogin === author) return !answered;
    if (starter.__typename === 'Bot') return startLogin === 'claude' && !answered;
    return TRUSTED_ASSOCIATIONS.includes(first.authorAssociation);
  }).length;
}

// Best effort: failing to relabel must not stop the gate from skipping the PR.
async function relabelHigh({ github, context, core }, config, pr) {
  const { owner, repo } = context.repo;
  try {
    await github.rest.issues.addLabels({ owner, repo, issue_number: pr.number, labels: [config.labels.riskHigh] });
    await github.rest.issues.removeLabel({ owner, repo, issue_number: pr.number, name: config.labels.riskLow });
  } catch (e) {
    core.warning(`#${pr.number}: could not relabel as ${config.labels.riskHigh}: ${e.message}`);
  }
}

async function conflictComments({ github, context }, number) {
  const args = { ...context.repo, issue_number: number, per_page: 100 };
  const comments = await github.paginate(github.rest.issues.listComments, args);
  return comments.filter(({ body }) =>
    body?.startsWith(CONFLICT_MARKER) || CONFLICT_RECORD.test(body) || CONFLICT_PENDING.test(body));
}

async function labelEvents({ github, context }, number) {
  const args = { ...context.repo, issue_number: number, per_page: 100 };
  const events = await github.paginate(github.rest.issues.listEvents, args);
  return events.filter((e) => (e.event === 'labeled' || e.event === 'unlabeled') && e.label?.name)
    .sort((a, b) => b.id - a.id);
}

// A later relabel cannot take the place of the first transition after the saved baseline.
function pendingLabelEvent(events, after, label) {
  const changes = events.filter((e) => encodeURIComponent(e.label.name) === label);
  if (after && !changes.some((e) => e.id === after)) return undefined;
  return changes.findLast((e) => e.id > after);
}

async function blockOnConflict(ctx, config, pr, comments) {
  const { github, context, core } = ctx;
  const args = { ...context.repo, issue_number: pr.number };
  const { data: viewer } = await github.rest.users.getAuthenticated();
  const blocked = config.labels.blocked;
  const previous = (await labelEvents(ctx, pr.number)).find((e) => e.label.name === blocked);
  // A hold on the PR is sufficient. Linked issues can already be blocked for unrelated work.
  const { data: fresh } = await github.rest.issues.get(args);
  if (issueLabels(fresh).has(blocked)) return;
  const noteBody = `\nThis branch conflicts with \`${pr.base.ref}\`, so the merge gate cannot continue. ` +
    'Run `/devflow:sync` to resolve the conflicts. The gate checks again on the next pass.';
  const after = previous?.id || 0;
  const label = encodeURIComponent(blocked);
  const pending = `<!-- devflow-gate:conflict pending-after=${after} label=${label} -->` + noteBody;
  const existing = comments.find((c) => c.user?.id === viewer.id);
  const note = existing
    ? (await github.rest.issues.updateComment({ ...context.repo, comment_id: existing.id, body: pending })).data
    : (await github.rest.issues.createComment({ ...args, body: pending })).data;
  await github.rest.issues.addLabels({ ...args, labels: [blocked] });
  const event = pendingLabelEvent(await labelEvents(ctx, pr.number), after, label);
  if (event?.event !== 'labeled' || event.actor?.id !== viewer.id) {
    core.warning(`#${pr.number}: could not verify ownership of the ${blocked} conflict label`);
    return;
  }
  await github.rest.issues.updateComment({
    ...context.repo, comment_id: note.id,
    body: `<!-- devflow-gate:conflict event=${event.id} -->` + noteBody,
  });
}

function mergeable(pr) {
  return pr.mergeable === true && pr.mergeable_state !== 'dirty' && pr.mergeable_state !== 'unknown';
}

async function reconcileConflict(ctx, pr, comments, dryRun) {
  if (dryRun || !mergeable(pr) || !comments.length) return pr;
  const { github, context } = ctx;
  const { data: viewer } = await github.rest.users.getAuthenticated();
  const records = comments.filter((c) => c.user?.id === viewer.id);
  if (!records.length) return pr;
  const events = records.some((c) => CONFLICT_RECORD.test(c.body) || CONFLICT_PENDING.test(c.body))
    ? await labelEvents(ctx, pr.number) : [];
  const names = issueLabels(pr);
  for (const record of records) {
    const id = Number(CONFLICT_RECORD.exec(record.body)?.[1]);
    const pending = CONFLICT_PENDING.exec(record.body);
    const event = pending ? pendingLabelEvent(events, Number(pending[1]), pending[2]) : events.find((e) => e.id === id);
    if (id && !event) continue; // Preserve a verifiable record if the history read is incomplete.
    if (pending && !event && [...names].some((name) => encodeURIComponent(name) === pending[2])) continue;
    const name = event?.label.name;
    // A later unlabel or relabel supersedes the hold, even when the same account did it.
    if (event && names.has(name) && event.actor?.id === viewer.id && event.event === 'labeled' &&
        events.find((e) => e.label.name === name) === event) {
      try {
        await github.rest.issues.removeLabel({ ...context.repo, issue_number: pr.number, name });
      } catch (error) {
        if (error.status !== 404) throw error;
      }
      names.delete(name);
    }
    await github.rest.issues.updateComment({
      ...context.repo, comment_id: record.id,
      body: '<!-- devflow-gate:conflict-resolved -->\nGitHub now reports that this branch merges without conflicts.',
    });
  }
  return { ...pr, labels: [...names] };
}

async function cleanStateLabels({ github, context, core }, { labels }, number, issue, dryRun) {
  const { owner, repo } = context.repo;
  if (issue.pull_request) return;
  const present = issueLabels(issue);
  for (const name of new Set([labels.inProgress, labels.review, labels.blocked])) {
    if (!present.has(name)) continue;
    if (dryRun) {
      core.info(`#${number}: would remove label ${name}`);
      continue;
    }
    try {
      await github.rest.issues.removeLabel({ owner, repo, issue_number: number, name });
    } catch (e) {
      core.warning(`#${number}: could not remove label ${name}: ${e.message}`);
    }
  }
}

async function sweepClosedIssues(ctx, config, dryRun) {
  const { github, context, core } = ctx;
  const { owner, repo } = context.repo;
  let issues;
  try {
    ({ data: issues } = await github.rest.issues.listForRepo({
      owner, repo, state: 'closed', sort: 'updated', direction: 'desc', per_page: 100,
    }));
  } catch (e) {
    core.warning(`Could not list closed issues for label cleanup: ${e.message}`);
    return;
  }
  const repositoryPath = `/repos/${owner}/${repo}`.toLowerCase();
  for (const issue of issues.slice(0, 100)) {
    if (issue.state !== 'closed' || !issue.repository_url?.toLowerCase().endsWith(repositoryPath)) continue;
    await cleanStateLabels(ctx, config, issue.number, issue, dryRun);
  }
}

function epicNumber(body) {
  return Number(/^Epic: #(\d+)[ \t]*\r?$/m.exec(body || '')?.[1]) || null;
}

function issueLabels(issue) {
  return new Set((issue.labels || []).map((label) => typeof label === 'string' ? label : label.name));
}

function isProtectedRef(ref, baseBranch) {
  return ref === baseBranch || ALWAYS_PROTECTED.includes(ref) || ref.startsWith('release/');
}

function hasOpenQuestions(body) {
  const lines = body.split(/\r?\n/);
  const start = lines.findIndex((line) => /^##[ \t]+Open questions[ \t]*#*[ \t]*$/i.test(line));
  if (start === -1) return false;
  const end = lines.findIndex((line, index) => index > start && /^#{1,2}\s+/.test(line));
  const questions = lines.slice(start + 1, end === -1 ? undefined : end).join('\n').trim();
  return questions !== '' && !/^None$/i.test(questions);
}

const stripHtmlComments = (body) => (body || '').replace(/<!--[\s\S]*?-->/g, '');

async function autoReadyAfterMerge(ctx, config, pr, dryRun, projectedClosed = [], postMerge = false) {
  const readied = [];
  const mode = config.spec?.autoReady;
  if (mode !== 'low' && mode !== 'all') return readied;
  const projected = new Set(projectedClosed);
  const { github, context, core } = ctx;
  const repo = context.repo;
  const repositoryPath = `/repos/${repo.owner}/${repo.repo}`.toLowerCase();
  const { labels } = config;
  const excluded = [labels.ready, labels.inProgress, labels.review, labels.blocked, labels.triage];
  const closing = new Set(linkedIssues(pr.body));
  // The candidate check cached issue states before the merge. Read fresh states here.
  const state = {};
  const read = (number) => readIssueCached(ctx, state, number);
  const epics = new Set();
  for (const number of closing) {
    try {
      const issue = await read(number);
      const epic = !issue.pull_request && epicNumber(issue.body);
      if (epic) epics.add(epic);
    } catch (error) {
      core.warning(`#${number}: could not find its epic for auto-ready: ${error.message}`);
    }
  }
  let openIssues;
  for (const epic of epics) {
    try {
      const approval = await read(epic);
      if (approval.pull_request || !issueLabels(approval).has(labels.epicApproved)) continue;
    } catch (error) {
      core.warning(`Epic #${epic}: could not read approval: ${error.message}`);
      continue;
    }

    const children = new Set();
    function include(issue) {
      if (issue.repository_url?.toLowerCase().endsWith(repositoryPath) && !issue.pull_request &&
          issue.state === 'open' && issue.number !== epic && !projected.has(issue.number)) {
        children.add(issue.number);
      }
    }
    try {
      const native = await github.paginate('GET /repos/{owner}/{repo}/issues/{issue_number}/sub_issues', {
        ...repo, issue_number: epic, per_page: 100,
      });
      native.forEach(include);
    } catch (error) {
      core.warning(`Epic #${epic}: could not list native sub-issues: ${error.message}`);
    }
    if (!openIssues) {
      try {
        openIssues = await github.paginate(github.rest.issues.listForRepo, { ...repo, state: 'open', per_page: 100 });
      } catch (error) {
        core.warning(`Epic #${epic}: could not list body-linked sub-issues: ${error.message}`);
        openIssues = [];
      }
    }
    for (const issue of openIssues) if (epicNumber(issue.body) === epic) include(issue);

    for (const number of [...children].sort((a, b) => a - b)) {
      try {
        // Re-read the child immediately before evaluating it; a workflow label may have changed since listing.
        const args = { ...repo, issue_number: number };
        const { data: issue } = await github.rest.issues.get(args);
        const names = issueLabels(issue);
        if (issue.state !== 'open' || issue.pull_request || excluded.some((label) => names.has(label))) continue;
        if (mode === 'low' && !names.has(labels.riskLow)) continue;
        const body = stripHtmlComments(issue.body);
        if (/^Ready:[ \t]*manual[ \t]*\r?$/im.test(body) || hasOpenQuestions(body)) continue;
        let waiting = false;
        for (const dep of dependencyNumbers(issue.body)) {
          const dependency = await read(dep);
          const willClose = projected.has(dep);
          if (dependency.pull_request || !willClose && dependency.state !== 'closed') {
            waiting = true;
            break;
          }
        }
        if (waiting) continue;
        if (dryRun) {
          core.info(postMerge
            ? `would ready #${number} for epic #${epic}`
            : `#${number}: would add ${labels.ready} and post the auto-ready comment for epic #${epic}`);
          readied.push(number);
          continue;
        }
        // Approval can be removed while the sweep is in progress.
        const { data: approval } = await github.rest.issues.get({ ...repo, issue_number: epic });
        if (!issueLabels(approval).has(labels.epicApproved)) break;
        await github.rest.issues.addLabels({ ...args, labels: [labels.ready] });
        readied.push(number);
        const comments = await github.paginate(github.rest.issues.listComments, { ...args, per_page: 100 });
        if (!comments.some((comment) => (comment.body || '').includes(AUTO_READY_MARKER))) {
          await github.rest.issues.createComment({
            ...args, body: `${AUTO_READY_MARKER}\nReady: epic #${epic} approved, all dependencies merged`,
          });
        }
        core.info(`#${number}: added ${labels.ready} for epic #${epic}`);
      } catch (error) {
        core.warning(`#${number}: could not complete auto-ready for epic #${epic}: ${error.message}`);
      }
    }
  }
  return readied;
}

async function reconcileStackLabel(ctx, config, child, parent) {
  const { github, context, core } = ctx;
  const name = config.labels.stacked;
  if (!issueLabels(child).has(name) || parent.base.ref !== config.baseBranch) return;
  try {
    const fresh = await readPull(ctx, child.number);
    if (fresh?.state !== 'open' || fresh.base?.ref !== config.baseBranch || !issueLabels(fresh).has(name)) return;
    const body = stripHtmlComments(fresh.body);
    const { numbers, integrated } = stackParents(body);
    // The old base identifies the direct parent when no stack record was written.
    if (/^Stacked on /m.test(body) && !numbers.includes(parent.number)) return;
    if (numbers.some((number) => !number) || (integrated && numbers.length < 2)) return;
    const landed = await readLandedParent(ctx, config, parent.number);
    if (!landed || !sameRepository(landed) || landed.head.ref !== parent.head.ref) return;
    for (const number of numbers) {
      if (number !== parent.number && !await readLandedParent(ctx, config, number)) return;
    }
    await github.rest.issues.removeLabel({ ...context.repo, issue_number: child.number, name });
  } catch (error) {
    if (error.status !== 404) core.warning(`#${child.number}: could not remove label ${name}: ${error.message}`);
  }
}

async function retargetStackedPulls(ctx, config, parent, { label, dryRun } = {}) {
  const { github, context, core } = ctx;
  const { owner, repo } = context.repo;
  const retargeted = [];
  if (!sameRepository(parent) || isProtectedRef(parent.head.ref, config.baseBranch)) {
    return { retargeted, complete: false };
  }
  const headRef = parent.head.ref;
  const targetBase = parent.base.ref;
  let complete = true;
  let children;
  try {
    children = await github.paginate(github.rest.pulls.list, {
      owner, repo, state: 'open', base: headRef, per_page: 100,
    });
  } catch (error) {
    core.warning(`Could not list PRs stacked on ${headRef}: ${error.message}`);
    return { retargeted, complete: false };
  }
  for (const child of children) {
    if (child.base.ref !== headRef || (label !== undefined && !issueLabels(child).has(label))) continue;
    if (dryRun) {
      core.info(`would retarget #${child.number} to ${targetBase}`);
    } else {
      try {
        await github.rest.pulls.update({ owner, repo, pull_number: child.number, base: targetBase });
        core.info(`Retargeted #${child.number} to ${targetBase}`);
      } catch (error) {
        complete = false;
        core.warning(`#${child.number}: could not retarget to ${targetBase}: ${error.message}`);
        continue;
      }
      await reconcileStackLabel(ctx, config, child, parent);
    }
    retargeted.push(child.number);
  }
  return { retargeted, complete };
}

function repositoryDefaultBranch(context) {
  const branch = context.payload?.repository?.default_branch;
  if (branch) return branch;
  if (context.eventName === 'schedule' && context.ref?.startsWith('refs/heads/')) {
    return context.ref.slice('refs/heads/'.length);
  }
}

function needsIssueClosure(context, config, pr) {
  const defaultBranch = repositoryDefaultBranch(context);
  return defaultBranch && pr.base?.ref === config.baseBranch && pr.base.ref !== defaultBranch;
}

// GitHub closes issue links on the default branch. On a different configured base, close them before auto-ready.
async function closeMergedIssues({ github, context, core }, config, pr, dryRun) {
  const closed = [];
  if (!needsIssueClosure(context, config, pr)) return closed;
  const base = pr.base.ref;
  const mergedAt = Date.parse(pr.merged_at);
  const { owner, repo } = context.repo;
  for (const number of linkedIssues(pr.body)) {
    try {
      const args = { owner, repo, issue_number: number };
      const { data: issue } = await github.rest.issues.get(args);
      if (issue.pull_request || issue.state !== 'open') continue;
      if (issue.created_at && !(Date.parse(issue.created_at) < mergedAt)) continue;
      const events = await github.paginate(github.rest.issues.listEvents, { ...args, per_page: 100 });
      if (events.some((event) => event.event === 'reopened' && !(Date.parse(event.created_at) < mergedAt))) {
        core.info(`#${number}: could not verify that PR #${pr.number} merged after its last reopen`);
        continue;
      }
      if (dryRun) {
        core.info(`would close #${number}`);
        closed.push(number);
        continue;
      }
      await github.rest.issues.update({ ...args, state: 'closed', state_reason: 'completed' });
      closed.push(number);
      await github.rest.issues.createComment({
        owner, repo, issue_number: number, body: `Closed: PR #${pr.number} merged into ${base}.`,
      });
    } catch (e) {
      core.warning(`#${number}: could not close after the merge into ${base}: ${e.message}`);
    }
  }
  return closed;
}

async function finishMergedIssues(ctx, config, pr, dryRun) {
  if (needsIssueClosure(ctx.context, config, pr)) {
    const fresh = await readPull(ctx, pr.number);
    if (!fresh?.merged || !Number.isFinite(Date.parse(fresh.merged_at)) || !sameRepository(fresh) ||
        fresh.base.ref !== pr.base.ref) {
      ctx.core.warning(`#${pr.number}: could not verify the merge into ${pr.base.ref}`);
      return;
    }
    pr = fresh;
  }
  const closed = await closeMergedIssues(ctx, config, pr, dryRun);
  const readied = await autoReadyAfterMerge(ctx, config, pr, dryRun, dryRun ? closed : [], true);
  if (!dryRun) await cleanupClosedLinkedIssues(ctx, config, pr);
  return { pr, closed, readied };
}

async function postMergePass(ctx, config, listed, dryRun) {
  const result = await finishMergedIssues(ctx, config, listed, dryRun);
  if (!result) return;
  const { pr, closed, readied } = result;
  const { retargeted } = issueLabels(pr).has(config.labels.devflow)
    ? await retargetStackedPulls(ctx, config, pr, { label: config.labels.devflow, dryRun })
    : { retargeted: [] };
  const list = (numbers) => numbers.map((number) => `#${number}`).join(', ') || 'none';
  const summary = ctx.core.summary.addHeading('Devflow merge gate (post-merge)', 2);
  summary.addRaw(`Merged PR #${pr.number}\n\n`, true);
  summary.addList([
    `${dryRun ? 'Would close' : 'Closed issues'}: ${list(closed)}`,
    `${dryRun ? 'Would ready' : 'Readied issues'}: ${list(readied)}`,
    `${dryRun ? 'Would retarget' : 'Retargeted PRs'}: ${list(retargeted)}`,
  ]);
  await summary.write();
}

async function recoverMissedClosures(ctx, config, dryRun) {
  const { github, context, core } = ctx;
  const defaultBranch = repositoryDefaultBranch(context);
  if (context.eventName !== 'schedule' || !defaultBranch || config.baseBranch === defaultBranch) return;
  const { owner, repo } = context.repo;
  const prefix = `${owner}/${repo}/`;
  const workflow = process.env.GITHUB_WORKFLOW_REF?.split('@')[0];
  const path = workflow?.startsWith(prefix) ? workflow.slice(prefix.length) : '.github/workflows/devflow-merge-gate.yml';
  try {
    await github.rest.repos.getContent({ owner, repo, path, ref: config.baseBranch });
    return; // The installed workflow on the base handles its own close events.
  } catch (error) {
    if (error.status !== 404) {
      core.warning(`Could not verify the close workflow on ${config.baseBranch}: ${error.message}`);
      return;
    }
  }

  let issues;
  let pulls;
  try {
    issues = await github.paginate(github.rest.issues.listForRepo, { owner, repo, state: 'open', per_page: 100 });
    if (!issues.some((issue) => !issue.pull_request)) return;
    pulls = await github.paginate(github.rest.pulls.list, {
      owner, repo, state: 'closed', base: config.baseBranch, sort: 'updated', direction: 'desc', per_page: 100,
    });
  } catch (error) {
    core.warning(`Could not list open issues and closed PRs for issue closure: ${error.message}`);
    return;
  }
  const open = new Set(issues.filter((issue) => !issue.pull_request).map((issue) => issue.number));
  for (const pr of pulls) {
    if (!pr.merged_at || !sameRepository(pr) || !linkedIssues(pr.body).some((number) => open.has(number))) continue;
    try {
      const completed = await finishMergedIssues(ctx, config, pr, dryRun);
      for (const number of completed?.closed || []) open.delete(number);
    } catch (error) {
      core.warning(`#${pr.number}: could not reconcile linked issues: ${error.message}`);
    }
  }
}

async function mergePull({ github, context }, config, pr) {
  const { owner, repo } = context.repo;
  const method = config.mergeGate.method || 'merge';
  const mergeArgs = { owner, repo, pull_number: pr.number, merge_method: method, sha: pr.head.sha };
  if (method === 'merge' || method === 'squash') {
    // Mark the merge so `/devflow:release` and `/devflow:report` can tell the gate from a human.
    mergeArgs.commit_title = `Merge pull request #${pr.number} from ${pr.head.ref} (devflow merge gate)`;
    mergeArgs.commit_message = `${pr.title || ''}\n\nMerged-by: devflow merge gate`;
  }
  const { data: result } = await github.rest.pulls.merge(mergeArgs);
  if (result?.merged !== true) throw new Error(result?.message || 'GitHub did not confirm the merge');
}

function sameRepository(pr) {
  return !!pr.head?.repo?.full_name && pr.head.repo.full_name === pr.base?.repo?.full_name;
}

async function runGateGit(args) {
  const token = process.env.GATE_TOKEN;
  if (!token) throw new Error('DEVFLOW_GATE_TOKEN is unavailable for Git cleanup');
  const auth = Buffer.from(`x-access-token:${token}`).toString('base64');
  await exec('git', ['-c', 'http.extraHeader=', '--config-env=http.extraHeader=DEVFLOW_GIT_AUTH', ...args], {
    env: { ...process.env, DEVFLOW_GIT_AUTH: `AUTHORIZATION: basic ${auth}`, GIT_TERMINAL_PROMPT: '0' },
    timeout: 30_000,
  });
}

async function deleteMergedBranch({ github, context, core, runGit }, pr) {
  const ref = `heads/${pr.head.ref}`;
  try {
    // Recheck after retargeting because another PR could have started using the branch as its base or head.
    const open = await github.paginate(github.rest.pulls.list, {
      ...context.repo, state: 'open', per_page: 100,
    });
    const repository = pr.head.repo.full_name.toLowerCase();
    if (open.some((pull) => pull.base.ref === pr.head.ref ||
        (pull.head.ref === pr.head.ref && pull.head.repo?.full_name?.toLowerCase() === repository))) return;
  } catch (error) {
    core.warning(`#${pr.number}: could not verify that ${pr.head.ref} is unused: ${error.message}`);
    return;
  }
  try {
    // The REST deletion has no SHA precondition. A Git lease makes the check part of the ref update.
    if (!pr.head.sha) throw new Error('the merged head SHA is unavailable');
    await runGit(['push', '--no-verify', '--no-follow-tags', `--force-with-lease=refs/${ref}:${pr.head.sha}`, 'origin', `:refs/${ref}`]);
  } catch (error) {
    try {
      await github.rest.git.getRef({ ...context.repo, ref });
    } catch (readError) {
      if (readError.status === 404) return;
    }
    core.warning(`#${pr.number}: could not delete ${pr.head.ref}: ${error.stderr?.trim() || error.message}`);
  }
}

async function cleanupAfterMerge(ctx, config, pr) {
  const { github, context, core } = ctx;
  const { owner, repo } = context.repo;
  try {
    await github.rest.issues.createComment({
      owner, repo, issue_number: pr.number,
      body: `${GATE_MERGED_MARKER}\nMerged by the devflow merge gate: all required checks green, ${config.labels.riskLow}.`,
    });
  } catch (e) {
    core.warning(`Could not post the merge marker on #${pr.number}: ${e.message}`);
  }
  if (sameRepository(pr)) {
    // The closed event owns issue closure and auto-ready. Move children before deleting the head.
    const { complete } = await retargetStackedPulls(ctx, config, pr);
    if (complete) await deleteMergedBranch(ctx, pr);
  } else {
    await autoReadyAfterMerge(ctx, config, pr, false);
    await cleanupClosedLinkedIssues(ctx, config, pr);
  }
}

async function cleanupClosedLinkedIssues(ctx, config, pr) {
  const { github, context, core } = ctx;
  for (const n of linkedIssues(pr.body)) {
    try {
      const { data: issue } = await github.rest.issues.get({ ...context.repo, issue_number: n });
      if (issue.state === 'closed') await cleanStateLabels(ctx, config, n, issue, false);
    } catch (error) {
      core.warning(`#${n}: could not read issue for label cleanup: ${error.message}`);
    }
  }
}

// Ship emits a single stack line. An integrated stack includes implicit lane parents as well
// as parents from Depends on. Parse the whole parent list before the generated suffix.
function stackParents(body) {
  const line = /^Stacked on (.+?); (it retargets to .+ when that PR merges\.|merged into this branch at [a-f0-9]*\.|integrated into this branch\b)/m
    .exec(body || '');
  if (!line) return { numbers: [], integrated: false };
  const integrated = !line[2].startsWith('it retargets');
  const parents = line[1].split(/, | and /);
  const numbers = parents.map((parent) => Number(/^#(\d+) \(\S+\)$/.exec(parent)?.[1]));
  return { numbers, integrated };
}

const orderedNumbers = (numbers) => [...new Set(numbers)].sort((a, b) => a - b);
const dependencyNumbers = (body) => orderedNumbers(
  [...stripHtmlComments(body).matchAll(/^[ \t]*Depends on #(\d+)[ \t]*\r?$/gim)].map((match) => Number(match[1])),
);

function readPull({ github, context }, number) {
  return github.rest.pulls.get({ ...context.repo, pull_number: number }).then(({ data }) => data);
}

async function readLandedParent(ctx, config, number) {
  try {
    const parent = await readPull(ctx, number);
    const { owner, repo } = ctx.context.repo;
    if (parent?.merged_at && parent.base?.ref === config.baseBranch &&
        parent.base.repo?.full_name?.toLowerCase() === `${owner}/${repo}`.toLowerCase()) return parent;
  } catch (error) {
    ctx.core.info(`Could not verify parent PR #${number}: ${error.message}`);
  }
  return null;
}

async function readDependencies(ctx, config, pr) {
  // Cache only within this read, never across priority ordering, candidates or the final recheck.
  const state = {};
  const read = (number) => readIssueCached(ctx, state, number);
  const inputs = [];
  for (const number of orderedNumbers(linkedIssues(pr.body))) {
    const issue = await read(number);
    if (issueLabels(issue).has(config.labels.inProgress)) {
      return { action: 'deferred', reason: `linked issue #${number} has ${config.labels.inProgress}` };
    }
    inputs.push([number, dependencyNumbers(issue.body)]);
  }
  for (const number of orderedNumbers(inputs.flatMap(([, deps]) => deps))) {
    const dependency = await read(number);
    if (dependency.state !== 'closed' || dependency.pull_request) {
      return { action: 'skipped', reason: `waits for dependency #${number} (${dependency.state})` };
    }
  }
  const stack = stackParents(pr.body);
  const landings = [];
  if (stack.integrated) {
    if (stack.numbers.length < 2 || stack.numbers.some((number) => !number)) {
      return { action: 'skipped', reason: 'could not read all integrated parent PR numbers' };
    }
    for (const number of stack.numbers) {
      const parent = await readLandedParent(ctx, config, number);
      if (!parent) {
        return { action: 'skipped', reason: `waits for parent PR #${number} to merge into ${config.baseBranch}` };
      }
      if (parent.merge_commit_sha) landings.push(parent.merge_commit_sha);
    }
  }
  return { inputs: JSON.stringify([inputs, landings]), landings };
}

function ineligible(pr, config) {
  const { labels, baseBranch } = config;
  const names = issueLabels(pr);
  if (pr.state !== 'open') return 'PR is no longer open';
  if (pr.draft) return 'draft';
  if (!names.has(labels.devflow)) return `missing ${labels.devflow} label`;
  if (names.has(labels.riskHigh)) return `${labels.riskHigh}: waits for a human`;
  if (!names.has(labels.riskLow)) return 'no risk label: waits for a human';
  if (names.has(labels.blocked)) return 'blocked';
  if (names.has(labels.decisionsReview) && config.nextTask?.trustDecisions !== true) {
    return `${labels.decisionsReview}: waits for a human`;
  }
  if (pr.base.ref !== baseBranch) return `stacked on ${pr.base.ref}: waits for its parent`;
  return null;
}

function pullInputs(pr) {
  const ref = (branch) => [branch.ref, branch.sha, branch.repo?.full_name];
  const { numbers, integrated } = stackParents(pr.body);
  return JSON.stringify([ref(pr.head), ref(pr.base), orderedNumbers(linkedIssues(pr.body)), numbers, integrated]);
}

async function recheckCandidate(ctx, config, checked, dependencies) {
  const freshDependencies = await readDependencies(ctx, config, checked);
  if (freshDependencies.reason) return { action: 'deferred', reason: freshDependencies.reason };
  if (freshDependencies.inputs !== dependencies.inputs) {
    return { action: 'deferred', reason: 'linked issue dependencies changed' };
  }
  const fresh = await readPull(ctx, checked.number);
  const reason = ineligible(fresh, config);
  if (reason) return { action: 'deferred', reason };
  if (pullInputs(fresh) !== pullInputs(checked)) {
    return { action: 'deferred', reason: 'PR head, base or dependency inputs changed' };
  }
  if (!mergeable(fresh)) return { action: 'deferred', reason: 'PR mergeability changed' };
  return { pr: fresh };
}

async function behindCount({ github, context }, pr, base = pr.base.ref) {
  const { data } = await github.rest.repos.compareCommitsWithBasehead({
    ...context.repo, basehead: `${base}...${pr.head.sha}`,
  });
  return data.behind_by || 0;
}

async function updateBehind(ctx, config, pr, dependencies, state, behind, dryRun) {
  if (state.slotTaken) return { action: 'deferred', reason: 'deferred: waits for its turn' };
  const final = await recheckCandidate(ctx, config, pr, dependencies);
  if (final.reason) return final;
  if (!dryRun) {
    await ctx.github.rest.pulls.updateBranch({
      ...ctx.context.repo, pull_number: pr.number, expected_head_sha: pr.head.sha,
    });
  }
  state.slotTaken = true;
  return {
    action: dryRun ? 'would update' : 'updated',
    reason: `behind ${pr.base.ref} by ${behind}; CI will re-run`,
  };
}

// Returns {action, reason}. Rules run in order; the first failing one decides.
async function evaluate(ctx, config, listed, state) {
  const { github, context, core } = ctx;
  const dryRun = config.mergeGate.dryRun !== false;
  const listedReason = ineligible(listed, config);
  const listedBlocked = listedReason === 'blocked';
  if (listedReason && !listedBlocked) return { action: 'skipped', reason: listedReason };
  const mergeTaken = { action: 'deferred', reason: 'deferred: one merge per run' };
  if (state.merged && !listedBlocked) return mergeTaken;

  // For a listed hold, read the PR before deciding whether the hold still applies.
  let dependencies = listedBlocked ? null : await readDependencies(ctx, config, listed);
  if (dependencies?.reason) return dependencies;
  let pr = await readPull(ctx, listed.number);
  const comments = await conflictComments(ctx, pr.number);
  pr = await reconcileConflict(ctx, pr, comments, dryRun);
  const reason = ineligible(pr, config);
  if (reason) return { action: listedBlocked ? 'skipped' : 'deferred', reason };
  if (state.merged) return mergeTaken;
  if (pullInputs(pr) !== pullInputs(listed)) {
    return { action: 'deferred', reason: 'PR head, base or dependency inputs changed since listing' };
  }
  dependencies ??= await readDependencies(ctx, config, pr);
  if (dependencies.reason) return dependencies;

  // A stack child can still show a squash-merged parent's files in the old diff.
  // When a verified landing is missing from the child, refresh it before scanning risk.
  const stack = stackParents(pr.body);
  let behind;
  if (mergeable(pr)) {
    const landings = [...dependencies.landings];
    if (!stack.integrated && stack.numbers.length === 1 && stack.numbers[0]) {
      const parent = await readLandedParent(ctx, config, stack.numbers[0]);
      if (parent?.merge_commit_sha) landings.push(parent.merge_commit_sha);
    }
    if (landings.length) {
      behind = await behindCount(ctx, pr);
      for (const sha of landings) {
        if (behind === 0) break;
        if (await behindCount(ctx, pr, sha) > 0) {
          return updateBehind(ctx, config, pr, dependencies, state, behind, dryRun);
        }
      }
    }
  }

  const files = await github.paginate(github.rest.pulls.listFiles, {
    ...context.repo, pull_number: pr.number, per_page: 100,
  });
  const hit = highRiskHit(files, config);
  if (hit) {
    if (!dryRun) await relabelHigh(ctx, config, pr);
    return {
      action: dryRun ? 'would skip' : 'skipped',
      reason: `touches ${hit.file} (${hit.glob}): waits for a human`,
    };
  }
  if (pr.mergeable === false || pr.mergeable_state === 'dirty') {
    if (!dryRun) await blockOnConflict(ctx, config, pr, comments);
    return {
      action: dryRun ? 'would block' : 'blocked',
      reason: `conflicts with ${pr.base.ref}: run /devflow:sync`,
    };
  }
  if (!mergeable(pr)) return { action: 'skipped', reason: 'mergeability not computed yet' };

  behind ??= await behindCount(ctx, pr);
  if (behind > 0) return updateBehind(ctx, config, pr, dependencies, state, behind, dryRun);

  const required = effectiveRequiredChecks(config);
  const checks = await checksGreen(ctx, pr, required);
  if (!checks.ok) {
    // A candidate whose checks are running holds the update slot so a later branch is not updated meanwhile.
    if (checks.inFlight) state.slotTaken = true;
    return { action: 'skipped', reason: checks.reason };
  }

  const open = await unresolvedThreads(ctx, pr);
  if (open > 0) return { action: 'skipped', reason: `${open} unanswered review threads` };

  if (!dryRun && required.includes(REVIEW_CONTEXT)) {
    const review = reviewState(await readStatuses(ctx, pr.head.sha), pr);
    if (review !== 'success') return { action: 'skipped', reason: `waiting for ${REVIEW_CONTEXT}: ${review || 'missing'}` };
  }
  const final = await recheckCandidate(ctx, config, pr, dependencies);
  if (final.reason) return final;
  if (final.pr.mergeable_state === 'behind') {
    return { action: 'deferred', reason: 'PR is now behind its base' };
  }
  const mergeReason = 'all checks green, no unresolved threads';
  if (dryRun) {
    await autoReadyAfterMerge(ctx, config, final.pr, true, linkedIssues(final.pr.body));
    const { retargeted } = await retargetStackedPulls(ctx, config, final.pr, { dryRun });
    const reason = retargeted.length ? `${mergeReason}. Would retarget PRs ${retargeted.map((number) => `#${number}`).join(', ')}` : mergeReason;
    state.merged = true;
    return { action: 'would merge', reason };
  }

  await mergePull(ctx, config, final.pr);
  state.merged = true;
  const result = { action: 'merged', reason: mergeReason };
  try {
    await cleanupAfterMerge(ctx, config, final.pr);
  } catch (error) {
    core.warning(`#${pr.number}: could not finish post-merge cleanup: ${error.message}`);
  }
  return result;
}

async function writeSummary(core, rows, dryRun) {
  const s = core.summary.addHeading('Devflow merge gate', 2);
  if (dryRun) s.addRaw('**DRY RUN**: nothing was changed. Set `mergeGate.dryRun` to false to enable merging.\n\n', true);
  if (rows.length === 0) {
    s.addRaw('No open PRs with the devflow label.', true);
  } else {
    s.addTable([
      [{ data: 'PR', header: true }, { data: 'Action', header: true }, { data: 'Reason', header: true }],
      ...rows.map((r) => [`#${r.pr}`, r.action, r.reason]),
    ]);
  }
  await s.write();
}

module.exports = async function gate({ github, context, core, config, reader, runGit = runGateGit }) {
  const ctx = { github, context, core, reader, runGit };
  try {
    const postMerge = context.eventName === 'pull_request' && context.payload?.action === 'closed';
    const pr = context.payload?.pull_request;
    if (postMerge && (pr?.merged !== true || !sameRepository(pr))) return;
    const cfg = config ? withDefaults(config) : await loadConfig(ctx);
    if (postMerge ? cfg.mergeGate.enabled !== true : !cfg.mergeGate.enabled) {
      core.info('Merge gate disabled (mergeGate.enabled is not true).');
      core.summary.addHeading('Devflow merge gate', 2).addRaw('Merge gate disabled.', true);
      await core.summary.write();
      return;
    }
    const dryRun = cfg.mergeGate.dryRun !== false;
    if (postMerge) {
      await postMergePass(ctx, cfg, pr, dryRun);
      return;
    }
    await sweepClosedIssues(ctx, cfg, dryRun);
    await recoverMissedClosures(ctx, cfg, dryRun);
    const only = Number(context.payload?.inputs?.pr) || null;
    const state = { merged: false, slotTaken: false };
    const candidates = await listCandidates(ctx, cfg, only, state);
    const rows = [];
    // Never merge with zero required checks: report every candidate as skipped.
    if (effectiveRequiredChecks(cfg).length === 0) {
      for (const listed of candidates) rows.push({ pr: listed.number, action: 'skipped', reason: NO_CHECKS_REASON });
      await writeSummary(core, rows, dryRun);
      return;
    }
    for (const listed of candidates) {
      try {
        const d = await evaluate(ctx, cfg, listed, state);
        rows.push({ pr: listed.number, ...d });
      } catch (e) {
        core.warning(`#${listed.number}: ${e.message}`);
        rows.push({ pr: listed.number, action: 'error', reason: e.message });
      }
    }
    await writeSummary(core, rows, dryRun);
  } catch (e) {
    core.setFailed(`Merge gate failed: ${e.message}`);
  }
};

module.exports.withDefaults = withDefaults;
module.exports.effectiveRequiredChecks = effectiveRequiredChecks;
module.exports.globToRegExp = globToRegExp;
module.exports.priorityRank = priorityRank;
module.exports.orderCandidates = orderCandidates;
module.exports.GATE_MERGED_MARKER = GATE_MERGED_MARKER;
