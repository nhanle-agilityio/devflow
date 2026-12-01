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

const CONFIG_PATH = '.claude/devflow.json';
const CONFLICT_MARKER = '<!-- devflow-gate:conflict -->';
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
  const re = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)/gi;
  let m;
  while ((m = re.exec(body || ''))) nums.add(Number(m[1]));
  return [...nums];
}

// A check is green when its latest check run succeeded or its latest commit status is success.
// Read with `reader` (the workflow's GITHUB_TOKEN, granted checks: read and statuses: read): a fine-grained
// PAT cannot always be given Checks access. Falls back to `github` for callers that pass no reader.
async function checksGreen({ github, reader, context }, sha, names) {
  const { owner, repo } = context.repo;
  const client = reader || github;
  const runs = await client.paginate(client.rest.checks.listForRef, { owner, repo, ref: sha, per_page: 100 });
  const statuses = await client.paginate(client.rest.repos.listCommitStatusesForRef, {
    owner, repo, ref: sha, per_page: 100,
  });
  let reason = null;
  let running = false;
  let failed = false;
  for (const name of names) {
    const mine = runs
      .filter((r) => r.name === name)
      .sort((a, b) => String(b.started_at || '').localeCompare(String(a.started_at || '')) || b.id - a.id);
    const latestRun = mine[0];
    // Newest first. Anyone with write access can create a commit status, so the review verdict only
    // counts when the review workflow's own token created it.
    const latestStatus = statuses.find(
      (s) => s.context === name && (name !== REVIEW_CONTEXT || s.creator?.login === REVIEW_BOT),
    );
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

async function blockOnConflict({ github, context }, config, pr, dryRun) {
  const { owner, repo } = context.repo;
  if (dryRun) return;
  const blocked = [config.labels.blocked];
  for (const n of [pr.number, ...linkedIssues(pr.body)]) {
    await github.rest.issues.addLabels({ owner, repo, issue_number: n, labels: blocked });
  }
  const comments = await github.paginate(github.rest.issues.listComments, {
    owner, repo, issue_number: pr.number, per_page: 100,
  });
  if (comments.some((c) => (c.body || '').includes(CONFLICT_MARKER))) return;
  await github.rest.issues.createComment({
    owner, repo, issue_number: pr.number,
    body: `${CONFLICT_MARKER}\nThis branch conflicts with \`${pr.base.ref}\`, so the merge gate cannot continue. ` +
      'Run `/devflow:sync` to resolve the conflicts; the gate will pick the PR up again once it is clean.',
  });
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

async function autoReadyAfterMerge(ctx, config, pr, dryRun, postMerge = false) {
  const readied = [];
  const mode = config.spec?.autoReady;
  if (mode !== 'low' && mode !== 'all') return readied;
  const projectClosure = dryRun && !postMerge;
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
          issue.state === 'open' && issue.number !== epic && !(projectClosure && closing.has(issue.number))) {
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
        const body = (issue.body || '').replace(/<!--[\s\S]*?-->/g, '');
        if (/^Ready:[ \t]*manual[ \t]*\r?$/im.test(body) || hasOpenQuestions(body)) continue;
        const dependencies = [...new Set([...body.matchAll(/\bDepends on #(\d+)\b/gi)].map((m) => Number(m[1])))];
        let waiting = false;
        for (const dep of dependencies) {
          // In a dry run, project the closure of issues this PR would close.
          if (projectClosure && closing.has(dep)) continue;
          const dependency = await read(dep);
          if (dependency.pull_request || dependency.state !== 'closed') {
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

async function retargetStackedPulls({ github, context, core }, headRef, targetBase, { label, dryRun } = {}) {
  const { owner, repo } = context.repo;
  const children = await github.paginate(github.rest.pulls.list, {
    owner, repo, state: 'open', base: headRef, per_page: 100,
  });
  const retargeted = [];
  for (const child of children) {
    if (child.base.ref !== headRef || (label !== undefined && !issueLabels(child).has(label))) continue;
    if (dryRun) {
      core.info(`would retarget #${child.number} to ${targetBase}`);
    } else {
      await github.rest.pulls.update({ owner, repo, pull_number: child.number, base: targetBase });
      core.info(`Retargeted #${child.number} to ${targetBase}`);
    }
    retargeted.push(child.number);
  }
  return retargeted;
}

// GitHub closes linked issues only for merges into the default branch. For a merge into a baseBranch that is
// not the default branch, close them here, before auto-ready reads their states.
async function closeMergedIssues({ github, context, core }, config, pr, dryRun) {
  const closed = [];
  const defaultBranch = context.payload?.repository?.default_branch;
  const base = pr.base?.ref;
  if (!defaultBranch || base !== config.baseBranch || base === defaultBranch) return closed;
  const { owner, repo } = context.repo;
  for (const number of linkedIssues(pr.body)) {
    try {
      const { data: issue } = await github.rest.issues.get({ owner, repo, issue_number: number });
      if (issue.pull_request || issue.state !== 'open') continue;
      if (dryRun) {
        core.info(`would close #${number}`);
        closed.push(number);
        continue;
      }
      await github.rest.issues.update({ owner, repo, issue_number: number, state: 'closed', state_reason: 'completed' });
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

async function postMergePass(ctx, config, pr, dryRun) {
  const closed = await closeMergedIssues(ctx, config, pr, dryRun);
  const readied = await autoReadyAfterMerge(ctx, config, pr, dryRun, true);
  const retargeted = issueLabels(pr).has(config.labels.devflow) && !isProtectedRef(pr.head.ref, config.baseBranch)
    ? await retargetStackedPulls(ctx, pr.head.ref, pr.base.ref, { label: config.labels.devflow, dryRun })
    : [];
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

async function mergeAndRetarget({ github, context, core }, config, pr, dryRun) {
  const { owner, repo } = context.repo;
  const { baseBranch, mergeGate } = config;
  if (dryRun) {
    await autoReadyAfterMerge({ github, context, core }, config, pr, dryRun);
    return 'would merge';
  }
  const method = mergeGate.method || 'merge';
  const mergeArgs = { owner, repo, pull_number: pr.number, merge_method: method, sha: pr.head.sha };
  if (method === 'merge' || method === 'squash') {
    // Mark the merge so `/devflow:release` and `/devflow:report` can tell the gate from a human.
    mergeArgs.commit_title = `Merge pull request #${pr.number} from ${pr.head.ref} (devflow merge gate)`;
    mergeArgs.commit_message = `${pr.title || ''}\n\nMerged-by: devflow merge gate`;
  }
  const { data: result } = await github.rest.pulls.merge(mergeArgs);
  if (result?.merged === false) throw new Error(result.message || 'GitHub did not merge the pull request');
  // Best effort, and before cleanup: the merge already happened, so neither a failed comment nor a
  // failed retarget or branch delete may cost the marker.
  try {
    await github.rest.issues.createComment({
      owner, repo, issue_number: pr.number,
      body: `${GATE_MERGED_MARKER}\nMerged by the devflow merge gate: all required checks green, ${config.labels.riskLow}.`,
    });
  } catch (e) {
    core.warning(`Could not post the merge marker on #${pr.number}: ${e.message}`);
  }
  await autoReadyAfterMerge({ github, context, core }, config, pr, dryRun);
  // Children stacked on this branch must move to the base before the branch disappears.
  await retargetStackedPulls({ github, context, core }, pr.head.ref, baseBranch);
  const sameRepo = pr.head.repo && pr.base.repo && pr.head.repo.full_name === pr.base.repo.full_name;
  if (sameRepo && !isProtectedRef(pr.head.ref, baseBranch)) {
    await github.rest.git.deleteRef({ owner, repo, ref: `heads/${pr.head.ref}` });
  }
  return 'merged';
}

// Returns {action, reason}. Rules run in order; the first failing one decides.
async function evaluate(ctx, config, listed, state) {
  const { github, context } = ctx;
  const { owner, repo } = context.repo;
  const { labels, mergeGate, baseBranch } = config;
  const dryRun = mergeGate.dryRun !== false;
  const names = new Set((listed.labels || []).map((l) => l.name));

  if (listed.draft) return { action: 'skipped', reason: 'draft' };
  if (names.has(labels.riskHigh)) return { action: 'skipped', reason: `${labels.riskHigh}: waits for a human` };
  if (!names.has(labels.riskLow)) return { action: 'skipped', reason: 'no risk label: waits for a human' };
  if (names.has(labels.blocked)) return { action: 'skipped', reason: 'blocked' };
  // Decisions taken by the run: a human looks first, unless the project trusts them. Before any API call.
  if (names.has(labels.decisionsReview) && config.nextTask?.trustDecisions !== true) {
    return { action: 'skipped', reason: `${labels.decisionsReview}: waits for a human` };
  }
  if (listed.base.ref !== baseBranch) {
    return { action: 'skipped', reason: `stacked on ${listed.base.ref}: waits for its parent` };
  }
  if (state.merged) return { action: 'deferred', reason: 'deferred: one merge per run' };

  // A PR merges only when every issue its linked issues depend on is closed.
  const readIssue = (number) => readIssueCached(ctx, state, number);
  for (const n of linkedIssues(listed.body)) {
    const re = /depends on #(\d+)/gi;
    const body = (await readIssue(n)).body || '';
    let m;
    while ((m = re.exec(body))) {
      const dep = Number(m[1]);
      if ((await readIssue(dep)).state === 'open') {
        return { action: 'skipped', reason: `waits for dependency #${dep} (open)` };
      }
    }
  }

  const { data: pr } = await github.rest.pulls.get({ owner, repo, pull_number: listed.number });
  // The risk label is a claim; the files are the evidence. Checked before anything that touches the branch.
  const files = await github.paginate(github.rest.pulls.listFiles, {
    owner, repo, pull_number: pr.number, per_page: 100,
  });
  const hit = highRiskHit(files, config);
  if (hit) {
    if (!dryRun) await relabelHigh(ctx, config, pr);
    return {
      action: dryRun ? 'would skip' : 'skipped',
      reason: `touches ${hit.file} (${hit.glob}): waits for a human`,
    };
  }

  if (pr.mergeable === null || pr.mergeable === undefined) {
    return { action: 'skipped', reason: 'mergeability not computed yet' };
  }
  if (pr.mergeable === false || pr.mergeable_state === 'dirty') {
    await blockOnConflict(ctx, config, pr, dryRun);
    return {
      action: dryRun ? 'would block' : 'blocked',
      reason: `conflicts with ${pr.base.ref}: run /devflow:sync`,
    };
  }

  const cmp = await github.rest.repos.compareCommitsWithBasehead({
    owner, repo, basehead: `${pr.base.ref}...${pr.head.sha}`,
  });
  const behind = cmp.data.behind_by || 0;
  if (behind > 0) {
    // One update per run: a later behind candidate waits, since the update re-runs CI for the new head.
    if (state.slotTaken) return { action: 'deferred', reason: 'deferred: waits for its turn' };
    if (!dryRun) {
      await github.rest.pulls.updateBranch({ owner, repo, pull_number: pr.number, expected_head_sha: pr.head.sha });
    }
    state.slotTaken = true;
    return {
      action: dryRun ? 'would update' : 'updated',
      reason: `behind ${pr.base.ref} by ${behind}; CI will re-run`,
    };
  }

  const checks = await checksGreen(ctx, pr.head.sha, effectiveRequiredChecks(config));
  if (!checks.ok) {
    // A candidate whose checks are running holds the update slot so a later branch is not updated meanwhile.
    if (checks.inFlight) state.slotTaken = true;
    return { action: 'skipped', reason: checks.reason };
  }

  const open = await unresolvedThreads(ctx, pr);
  if (open > 0) return { action: 'skipped', reason: `${open} unanswered review threads` };

  const action = await mergeAndRetarget(ctx, config, pr, dryRun);
  state.merged = true;
  if (action === 'merged') {
    for (const n of linkedIssues(pr.body)) {
      let issue;
      try {
        ({ data: issue } = await github.rest.issues.get({ owner, repo, issue_number: n }));
      } catch (e) {
        ctx.core.warning(`#${n}: could not read issue for label cleanup: ${e.message}`);
        continue;
      }
      await cleanStateLabels(ctx, config, n, issue, dryRun);
    }
  }
  return { action, reason: 'all checks green, no unresolved threads' };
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

module.exports = async function gate({ github, context, core, config, reader }) {
  const ctx = { github, context, core, reader };
  try {
    const postMerge = context.eventName === 'pull_request' && context.payload?.action === 'closed';
    const pr = context.payload?.pull_request;
    if (postMerge && (pr?.merged !== true || !pr.head?.repo?.full_name ||
        pr.head.repo.full_name !== pr.base?.repo?.full_name)) return;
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
