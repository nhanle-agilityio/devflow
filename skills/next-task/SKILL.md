---
name: next-task
description: Pick up ready GitHub issues and take each from implementation to an open PR (test first, checks, verification, review) by running the devflow:next-task-engine workflow. Never merges; the merge gate Action or a human does.
argument-hint: "[limit | #issue ...] [--isolated] [--chain]"
disable-model-invocation: true
---

# /devflow:next-task

Arguments: $ARGUMENTS

This skill is only the entry point. The work is done by the `devflow:next-task-engine` workflow. Running this command is the user's opt-in to run that workflow.

**Environment:** commands must run on macOS and Linux. macOS has no `timeout` command: use the Bash tool's timeout parameter, or the helpers' own `--wait` or `--seconds` options. Python snippets must run on Python 3.9: `datetime.timezone.utc`, not `datetime.UTC`, and no 3.10+ syntax. Prefer the devflow helpers over ad-hoc scripts.

## 1. Preflight

Fail fast with a clear message if any check fails; do not start the workflow.

1. `.claude/devflow.json` exists and parses as JSON. If not, tell the user to run `/devflow:init`. Check `github`, `baseBranch` and `checks` are present.
2. The working tree is clean (`git status --porcelain` is empty). With `--isolated`, a linked worktree that is dirty or has `MERGE_HEAD` can proceed to step 2b for ownership verification and parking before any workflow work.
3. Not isolated: note the current branch (`git branch --show-current`); it is restored after every issue. If HEAD is detached, stop and ask the user to switch to a branch. Isolated (`--isolated`): a detached HEAD is fine and there is no start branch.
4. `git fetch <remote> <baseBranch>` succeeds (`remote` is `github.remote`, default `origin`).
5. The GitHub MCP server is reachable: load its tools with ToolSearch and get the authenticated user.
6. Run `node "${CLAUDE_PLUGIN_ROOT}/bin/devflow-gh"` and pass its JSON `gh` value verbatim as `ghCli`. When `ghCli` is false, a GitHub MCP outage stops the run with "GitHub MCP unavailable".

## 2. Parse the arguments

- A single number, e.g. `2`: `limit` = that number, `issues` = `[]`.
- Tokens like `#12 #15` (or `12,15` after a `#`): `issues` = those numbers, `limit` = their count.
- Empty: `limit` = `nextTask.defaultLimit` from the config (3 if unset), `issues` = `[]`.
- Flags, anywhere in the arguments: `--isolated` (run in a dedicated git worktree) and `--chain` (the explicit issues are a lane: run them in the given order, each stacked on the previous one). They combine with the forms above; `--chain` needs explicit issues.
- Anything else: ask the user what they meant.

## 2b. Isolated mode (only with `--isolated`)

Do this before calling the workflow.

1. Before choosing a worktree, call the engine with the arguments in step 3 plus `planIsolated: true` and an empty `claimId`. This runs only Select. For each entry in its `issues` list, run `node "${CLAUDE_PLUGIN_ROOT}/bin/devflow-run" branch --locate --issue <number> --name <branch> --from <from> --parents <parents> --remote <remote>` with the returned values. Use `--require-existing` when `requireExisting` is true. Otherwise pass `--prefix <prefix>` and, when present, `--retry-branch <retryBranch>`. If lookup returns multiple candidates, repeat with the first by name as `--name` and add `--require-existing`. Keep each result's `{branch, exists, retryBranch?}` for the engine. Report the plan's skipped issues and stop before reserving a worktree when no issues remain. A failed lookup or a branch held by the primary checkout defers the affected issue.
2. Use the reported linked worktree. If no holder was found, use the current linked worktree if available, or the usual `issue-<first issue number>` or `lane-<n1>-<n2>...` path under `worktree.dir` (default `.claude/worktrees`). When selected issues have different holders, defer issues that cannot use the chosen worktree. For a chain, keep only the prefix that can run there and defer the rest in lane order. If the current linked worktree is dirty or has `MERGE_HEAD` and differs from the selected holder, defer and report both paths. Leave the other worktree intact.
3. Before creating or entering the path, run `node "${CLAUDE_PLUGIN_ROOT}/bin/devflow-run" worktree reserve --path <absolute path>`. The reservation uses a fresh `claude agents --json` listing and the verified current session ID. If another working or blocked session has a cwd in that worktree or a subdirectory, skip that worktree and defer the affected issue. If ownership cannot be verified, defer the affected issue and report why. Keep the reservation through setup, the workflow and checkout cleanup. Release it on every exit that acquired it with `devflow-run worktree release --path <absolute path>`, from a checkout of the same repository. For a new path run `git worktree add --detach <path> <remote>/<baseBranch>` only after reservation.
4. When already in the selected worktree, use it directly. Otherwise enter it with EnterWorktree using its absolute `path` (ToolSearch `select:EnterWorktree`), and defer if entry fails. Dispatch and Autopilot start a background resume in the verified holder's directory. Verify the selected directory and Git branch after entry, and confirm the reservation again before parking. In the reserved worktree, including when it is the current linked worktree, run `node "${CLAUDE_PLUGIN_ROOT}/bin/devflow-run" park --issue <n> --stage Setup` if Git reports a dirty tree or an active merge. Use the issue of its checked-out branch, or the first issue when detached. Enforce cleanliness after parking and require `MERGE_HEAD` to be absent. If parking or either check fails, defer and leave the worktree in place. Report any recovery path and stash message. The engine runs `worktree.setup` after the issue branch is checked out and integrated, including each branch in a reused lane. Keep the reservation through failure handling, report the failing command and retain the worktree when the engine reports `preserveWorktree`.
5. `claimId`: run `printf '%s-%s-%s' "$(date +%Y%m%dT%H%M%S)" "<name>" "$$$RANDOM"` with the actual worktree folder name, even when it differs from the current lane name. The process ID and random suffix distinguish sessions started in the same second.

Not isolated: `claimId` is the same command with `<name>` = `main`.

## 3. Run the workflow

Call the Workflow tool with name `devflow:next-task-engine` and this `args` object (a real JSON object, not a string):

```json
{
  "config": "<the parsed contents of .claude/devflow.json>",
  "limit": 3,
  "issues": [],
  "startBranch": "<the current branch, \"\" when isolated>",
  "prTemplatePath": "${CLAUDE_SKILL_DIR}/templates/pr.md",
  "bugTemplatePath": "${CLAUDE_PLUGIN_ROOT}/skills/spec/templates/bug.md",
  "pluginRoot": "${CLAUDE_PLUGIN_ROOT}",
  "isolated": false,
  "isolatedBranches": "<map from selected issue number to {branch, exists, retryBranch?} in isolated mode>",
  "chain": false,
  "claimId": "<from step 2b>",
  "runDate": "<output of date +%Y-%m-%d>",
  "ghCli": true
}
```

Fill `config` with the full parsed config object, and the other values from steps 1 and 2. For the execution call in isolated mode, pass only the retained issue IDs as `issues`, keep the original `limit`, and pass their `isolatedBranches` map as a JSON object. Omit the map for the planning call and for non-isolated runs. Use today's local date from `date +%Y-%m-%d` as `runDate` so the Workflow can date `## Decisions` lines. Set `pluginRoot` to the plugin directory. The Review stage's scan agent runs the standalone `bin/devflow-scan` CLI from that path in the checkout and returns its JSON output. A missing `pluginRoot` prevents the scan and raises the PR to `risk:high`.

## 4. Report

In lane mode (a session started by Dispatch or Autopilot), before the report and the notification, stop every background task and Monitor this session started with TaskStop (load it with ToolSearch `select:TaskStop` if deferred) and leave none running: a leftover one keeps the session `working` after the run ended.

Isolated mode first: when the session started in the selected holder, retain the worktree and report its path. When the session entered it through EnterWorktree and no result has `preserveWorktree: true`, `MERGE_HEAD` is absent, the worktree has no uncommitted changes (`git status --porcelain` empty) and every branch with commits is pushed, call ExitWorktree, run `git worktree remove <path>`, then delete each branch the run created that has no commits beyond `<remote>/<baseBranch>` (check with `git log --oneline <remote>/<baseBranch>..<branch>`) with `git branch -d <branch>` (never `-D`; if `-d` refuses, leave the branch and report it). A branch with no commits beyond the base holds no work, so deleting it is safe and lets a re-run check it out in a new worktree. If a worktree entered through EnterWorktree still contains changes or unpushed commits, call ExitWorktree and keep it; tell the user its path, the reason and any stash or merge recovery path.

In isolated mode, release the reservation after checkout cleanup. Then print a table from the workflow result, one row per entry, using only its fields: issue, status, PR link with `risk` and `stackedOn` (a list, empty when not stacked), or the `reason` for blocked and skipped (including `already claimed` / `claimed by <id>`: another session works on that issue), and a Notes column with the entry's `notes` joined by "; " exactly as returned. End each row with a Next column from the entry's `next`, printing the exact command: `answer` -> `/devflow:answer #<n>` (the issue number); `sync` -> `/devflow:sync #<pr>` (the PR number); `merge` -> "merge #<pr> yourself" (the PR waits for a human: `risk:high` or `decisions:review`); `retry` -> "nothing (autopilot retries)" for a skipped issue whose reason starts with `retry:`; `nothing` -> "nothing (the merge gate merges it)"; `check by hand` -> "check by hand" (a failed run, a skipped issue, a block without questions or a PR with failing checks). Do not compute the value yourself. Do not add your own account of what happened in between (timing, why something was or was not stacked): the notes already state it, and anything else is a guess. Mention that blocked issues have a comment explaining what a human must decide. An issue blocked with questions (the comment starts with `<!-- devflow-questions -->`, numbered and tagged [BA], [QA] or [Dev]) is unblocked with `/devflow:answer #<n>`, which records the answers in the spec and the issue and sets the issue ready again. If an entry says "GitHub MCP unavailable", say the run stopped there, that the issue keeps its in-progress label and claim, and that `/devflow:doctor --fix` cleans that up once GitHub is reachable again.

Issues labelled `labels.triage` (default `needs-triage`) are never picked up; a human triages them and sets the ready label. The run order is dependencies first, then `labels.priority` (no label = normal), then issue number; priority never changes who merges.

Explain who merges. The merge gate GitHub Action can merge a Devflow PR when it is enabled (`mergeGate.enabled`), the PR is low risk, its required checks are green and its dependencies are closed. High or unknown risk in any issue the PR closes or carries routes the PR to a human. `/devflow:sync` handles conflicts, retargeting of stacked PRs and review comments.

## 5. Notify

Only when `notify.push` is true (default true) and the PushNotification tool is available (load it with ToolSearch `select:PushNotification`; skip this step silently when it does not exist). Send one notification, at most 200 characters, naming the repository:

- `notify.onBlocked` (default true) and some issue is blocked: "devflow <repo>: #<n> blocked at <stage>" (all blocked issues, comma separated).
- `notify.onHighRisk` (default true) and a PR has risk high: "devflow <repo>: PR #<pr> is risk:high and waits for your merge".
- Otherwise `notify.onDone` (default true): "devflow <repo>: <k> PR(s) opened, <m> skipped".

Combine them into one message when several apply. This lets you follow background lanes (`/devflow:dispatch`) from your phone.

Never merge a PR, never push to the base branch.
