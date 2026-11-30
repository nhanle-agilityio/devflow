---
name: next-task
description: Pick up ready GitHub issues and take each from implementation to an open PR (test first, checks, verification, review) by running the devflow:next-task-engine workflow. Never merges; the merge gate Action or a human does.
argument-hint: "[limit | #issue ...] [--isolated] [--chain]"
disable-model-invocation: true
---

# /devflow:next-task

Arguments: $ARGUMENTS

This skill is only the entry point. The work is done by the `devflow:next-task-engine` workflow. Running this command is the user's opt-in to run that workflow.

## 1. Preflight

Fail fast with a clear message if any check fails; do not start the workflow.

1. `.claude/devflow.json` exists and parses as JSON. If not, tell the user to run `/devflow:init`. Check `github`, `baseBranch` and `checks` are present.
2. The working tree is clean (`git status --porcelain` is empty). With `--isolated`, a dirty linked worktree can proceed to step 2b for ownership verification and parking before any workflow work.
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

1. Before creating or entering a worktree, identify the issues to run. For a limit or empty argument, use the engine's read-only Select rules (ready label, dependencies and priority order) and pass the selected issue IDs to the engine so it can recheck them. Read each issue and its PRs to find its resume branch. Use the open devflow PR's head for an eligible resume. Otherwise compute the branch with the engine's `branchNameFor` and `branchTypeFor` rules in `${CLAUDE_PLUGIN_ROOT}/workflows/next-task-engine.js`, using the configured `branchPattern`. Run `node "${CLAUDE_PLUGIN_ROOT}/bin/devflow-run" branch --locate --issue <n> --name <branch> --from <remote>/<baseBranch> --remote <remote>`. For a PR head add `--require-existing`. For a computed name pass the engine's `--prefix <type>/<n>-` for its scoped-commit search. If several candidates are returned, repeat with the engine's first-by-name choice as `--name`. The helper returns the path holding the exact Git branch ref even if the directory has an old lane name. A failed lookup or a branch held by the primary checkout defers the affected issue.
2. Use the holder's path when it is a linked worktree. For any existing worktree, verify ownership with a fresh `claude agents --json` before entering. Compare canonical paths. If another working session uses that worktree as its cwd (including a subdirectory), skip that worktree and defer the affected issue. If ownership cannot be verified, including a failed session listing, defer it for a retry. Treat the current session as the owner only when its identity is confirmed. For a chain that needs different worktrees, pass only the prefix that can use one worktree to the engine and defer the remaining issues in lane order.
3. When the lookup reports no holder, use the current linked worktree if available, or the usual `issue-<first issue number>` or `lane-<n1>-<n2>...` path. Apply the same ownership check to a kept worktree. For a new path run `git worktree add --detach <worktree.dir>/<name> <remote>/<baseBranch>` (`worktree.dir` defaults to `.claude/worktrees`).
4. Enter the selected worktree with EnterWorktree using its absolute `path` (load it with ToolSearch `select:EnterWorktree` if deferred), unless already there. If the tool cannot enter that worktree, defer and print the path. Verify that the session is in the selected directory and recheck its branch and session ownership before any write in it. If the idle worktree is dirty, run `node "${CLAUDE_PLUGIN_ROOT}/bin/devflow-run" park --issue <n> --stage Setup` inside it with the issue that owns the checked-out branch (or the first issue for a detached worktree). After parking succeeds and `git status --porcelain` is empty, reuse the worktree with its existing commits. On a failed recheck or park, defer and leave the worktree in place. Run each `worktree.setup` command there in order. If one fails, stop and show its output.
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
  "chain": false,
  "claimId": "<from step 2b>",
  "runDate": "<output of date +%Y-%m-%d>",
  "ghCli": true
}
```

Fill `config` with the full parsed config object, and the other values from steps 1 and 2. `runDate` is today's local date from `date +%Y-%m-%d`: the workflow cannot read the clock, and it dates `## Decisions` lines with it. `pluginRoot` is the plugin directory: the Review stage runs `bin/devflow-scan` from it (without it every PR is risk:high, because the weakened-checks scan cannot run).

## 4. Report

Isolated mode first: if the worktree has no uncommitted changes (`git status --porcelain` empty) and every branch with commits is pushed, call ExitWorktree, run `git worktree remove <path>`, then delete each branch the run created that has no commits beyond `<remote>/<baseBranch>` (check with `git log --oneline <remote>/<baseBranch>..<branch>`) with `git branch -d <branch>` (never `-D`; if `-d` refuses, leave the branch and report it). A branch with no commits beyond the base holds no work, so deleting it is safe and lets a re-run check it out in a new worktree. Otherwise call ExitWorktree and keep the worktree; tell the user its path and why (a blocked issue's uncommitted work is already parked in a named stash).

Then print a table from the workflow result, one row per entry, using only its fields: issue, status, PR link with `risk` and `stackedOn` (a list, empty when not stacked), or the `reason` for blocked and skipped (including `already claimed` / `claimed by <id>`: another session works on that issue), and a Notes column with the entry's `notes` joined by "; " exactly as returned. End each row with a Next column from the entry's `next`, printing the exact command: `answer` -> `/devflow:answer #<n>` (the issue number); `sync` -> `/devflow:sync #<pr>` (the PR number); `merge` -> "merge #<pr> yourself" (the PR waits for a human: `risk:high` or `decisions:review`); `retry` -> "nothing (autopilot retries)" for a skipped issue whose reason starts with `retry:`; `nothing` -> "nothing (the merge gate merges it)"; `check by hand` -> "check by hand" (a failed run, a skipped issue, a block without questions or a PR with failing checks). Do not compute the value yourself. Do not add your own account of what happened in between (timing, why something was or was not stacked): the notes already state it, and anything else is a guess. Mention that blocked issues have a comment explaining what a human must decide. An issue blocked with questions (the comment starts with `<!-- devflow-questions -->`, numbered and tagged [BA], [QA] or [Dev]) is unblocked with `/devflow:answer #<n>`, which records the answers in the spec and the issue and sets the issue ready again. If an entry says "GitHub MCP unavailable", say the run stopped there, that the issue keeps its in-progress label and claim, and that `/devflow:doctor --fix` cleans that up once GitHub is reachable again.

Issues labelled `labels.triage` (default `needs-triage`) are never picked up; a human triages them and sets the ready label. The run order is dependencies first, then `labels.priority` (no label = normal), then issue number; priority never changes who merges.

Explain who merges: `risk:low` PRs are merged by the merge gate GitHub Action when it is enabled (`mergeGate.enabled`) and its required checks are green; `risk:high` PRs (and PRs without a risk label) wait for a human. A PR stacked on one or more other PRs is merged by the gate only after every dependency is closed; `risk:high` still waits for a human. `/devflow:sync` handles conflicts, retargeting of stacked PRs and review comments.

## 5. Notify

Only when `notify.push` is true (default true) and the PushNotification tool is available (load it with ToolSearch `select:PushNotification`; skip this step silently when it does not exist). Send one notification, at most 200 characters, naming the repository:

- `notify.onBlocked` (default true) and some issue is blocked: "devflow <repo>: #<n> blocked at <stage>" (all blocked issues, comma separated).
- `notify.onHighRisk` (default true) and a PR has risk high: "devflow <repo>: PR #<pr> is risk:high and waits for your merge".
- Otherwise `notify.onDone` (default true): "devflow <repo>: <k> PR(s) opened, <m> skipped".

Combine them into one message when several apply. This lets you follow background lanes (`/devflow:dispatch`) from your phone.

Never merge a PR, never push to the base branch.
