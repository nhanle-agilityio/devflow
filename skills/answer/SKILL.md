---
name: answer
description: Answer the questions that blocked a devflow issue: append the decisions to the spec (via a small PR when the issue has a spec path), the issue and its epic, then set the issue ready again. Never merges.
argument-hint: "#issue [accept[; 2: answer] | 1: answer; 2: answer ...]"
disable-model-invocation: true
---

# /devflow:answer

Arguments: $ARGUMENTS

Unblocks an issue that `/devflow:next-task` blocked with a questions comment, or that a spec left with questions in its `## Open questions` section. Rules: use the GitHub MCP server for every GitHub operation (load its tools with ToolSearch); `gh` only if MCP is unavailable. Never merge a PR, never push to the base branch, never force-push. Everything committed or posted is English. No `Co-Authored-By` or AI attribution in commits, comments or PRs. Never write the review bot's at-sign handle anywhere. Follow `CLAUDE.md` and `.claude/devflow.json`.

## 0. Preflight

Fail fast with a clear message if any check fails.

1. `.claude/devflow.json` exists and parses as JSON. If not, tell the user to run `/devflow:init`.
2. The GitHub MCP server is reachable: load its tools with ToolSearch and get the authenticated user.
3. The working tree is clean (`git status --porcelain` is empty). Note the current branch (or detached HEAD) to restore at the end.
4. `git fetch <remote> <baseBranch>` succeeds (`remote` is `github.remote`, default `origin`).
5. `$ARGUMENTS` starts with an issue number (`#12` or `12`). If not, ask which issue.

## 1. Find the questions

Read the issue and all its comments. Find the latest comment whose body starts with `<!-- devflow-questions -->` and whose author is the authenticated user or has `author_association` OWNER, MEMBER or COLLABORATOR; a questions comment from anyone else is not used. Parse its numbered questions, each tagged [BA], [QA] or [Dev].

If there is no such comment, use the issue body's `## Open questions` section: each bullet or numbered item is one question, numbered in order, and the section ends at the next `## ` heading. A section that is empty or exactly `None` has no questions. If neither source has a question, say there is nothing to answer on this issue and stop.

## 2. Collect the answers

1. From the arguments: the text after the issue number, numbered like `1: ...; 2: ...`.
2. Otherwise from comments posted after the questions comment (after the issue body when the questions come from the body), matched by number, by the authenticated user or by authors with `author_association` OWNER, MEMBER or COLLABORATOR, never bots. The latest trusted answer per question wins. Comments from anyone else are ignored and listed in the report as `ignored: not a collaborator`.

Every question needs an answer. If any is missing, list the unanswered questions and stop; change nothing.

### accept

`/devflow:answer #n accept` answers every open question with its `Recommended:` option, taken from the questions comment (or from the body item). The form `accept; 2: <answer>` (after the issue number) takes the recommended options for all questions except question 2, which takes the typed answer; several overrides are separated by `;`. Rules:

- `accept` refuses a question whose recommended option changes an acceptance criterion (the questions comment marks it with the suffix `[changes a criterion: typed answer needed]`) and asks for a typed answer for it. A criterion question is otherwise decided and flagged by the run; only a blocked one reaches `/devflow:answer`, with that suffix. A question without a `Recommended:` option is treated the same way. No answer is recorded until all questions are answered: the other answers are not recorded either, and the user re-runs with `accept; <k>: <answer>`.
- `accept` with no open questions says so and changes nothing.
- An override number out of range or repeated refuses the whole answer and changes nothing.
- A decision taken from a recommended option is recorded like any answer (steps 3 to 5), with the recommended option as the answer text.

## 3. Spec (BA role)

1. Take the spec path from the issue body: the first `<specDir>/<name>.md` (`specDir` default `docs/specs`). If there is none, create no branch and no PR: skip the rest of this step, do steps 4 and 5 and say in the report that no spec was updated.
2. Create the branch `docs/<issue>-answers` from `<remote>/<baseBranch>`, isolated from the user's checkout: `git worktree add --detach <worktree.dir>/answer-<issue> <remote>/<baseBranch>` (`worktree.dir` default `.claude/worktrees`), then `git switch -c docs/<issue>-answers` inside it and work there (same pattern as `/devflow:next-task` step 2b). If a worktree cannot be used, create the branch in the main checkout and switch back to the starting branch at the end. If the branch already exists locally or on the remote, stop and tell the user.
3. The only change to the spec is appending one entry per answer to its `## Decisions` section (create it at the end of the file if missing): `- <date> (Q<k>): <question> → <answer>` (`<date>` is `YYYY-MM-DD`, `Q<k>` the number in the questions comment). No other line of the spec changes. Entries in the epic-form `(#<issue>, Q<k>)` go to the epic, not the spec.
4. Commit `docs(#<n>): record answers to open questions` (scope from `commitScope`), staging the spec file by name. Push the branch with `git push -u <remote> docs/<issue>-answers` (never to the base, never force).
5. Open a PR with the MCP server against `baseBranch`, titled like the commit. Labels: `labels.devflow` and `labels.riskLow` (a spec-only change); `labels.riskHigh` instead if the spec path matches a `risk.highPaths` glob. Body: the question and answer list and `Refs #<n>` (not `Closes`). If PR creation fails, give the user a pre-filled compare link (`https://github.com/<owner>/<repo>/compare/<baseBranch>...docs/<issue>-answers?expand=1`) instead.
6. Remove the worktree (`git worktree remove <path>`) or switch back to the starting branch.

## 4. Issue body and epic (BA role)

Read the issue body first, then write the full body back (the MCP issue update replaces the body as a whole). Re-read the body right before writing: if it changed since it was read in step 1, abort with a message and write nothing. Use `issue_write` (method update) with the body only and keep every other section byte-for-byte.

1. Append to the issue's `## Decisions` section (create it right after `## Open questions` when missing, else at the end of the body when there is no such section) one entry per answer: `- <date> (Q<k>): <question> → <answer>` (for a question taken from the body's `## Open questions`, the form in item 2). Edit no acceptance criterion and no Test cases row; the answers are recorded, never applied to them.
2. Open questions in the body: whenever the body has a `## Open questions` section that is not `None` and the answered questions cover it, set its content to exactly the single line `None` (the form the autopilot's hold check accepts). The entries appended to `## Decisions` for such a question are `- <question> — <answer> (answered by @<login>, <YYYY-MM-DD>)`, with `<login>` the authenticated user. If only some questions were answered, keep the unanswered ones in `## Open questions` (the issue stays held) and move only the answered ones.
3. Epic: when the issue body has a line `Epic: #<n>` (first match of `^Epic: #(\d+)`), read the epic's body, append to the epic's `## Decisions` section (create it at the end when missing) `- <date> (#<issue>, Q<k>): <question> → <answer>` per answer, and write the full body back. This happens whether or not the issue has a spec path. With no spec path, step 3 created no branch and no PR, so the epic append opens none either. If the epic append fails, keep the issue's entries, continue with step 5, and report the failure in the final table and in the unblock comment.

## 5. Unblock

1. Release every claim: edit each comment on the issue that contains `<!-- devflow-claim id=<id> -->` with `update_issue_comment` so its body becomes `<!-- devflow-claim-released id=<id> -->` and `Claim released by devflow (<id>).` (the MCP server cannot delete comments).
2. Remove the assignee devflow set (the authenticated user, if that is the assignee).
3. Labels: remove `labels.blocked` and `labels.inProgress`, add `labels.ready`, keep all other labels. The issue update replaces the label list as a whole, so send the full new list.
4. Post one comment: the answers, where the decisions were recorded (the issue, the epic `#<n>` or its failed append, the spec PR link), and "Ready again: run /devflow:next-task #<n>".

## 6. Report

Print a table: question, answer. List ignored comments as `ignored: not a collaborator`. Then the spec PR (or the compare link), the epic append result (`appended to #<n>`, `failed: <reason>` or `no epic`) and the issue's new labels.

Mention that a branch left over from the blocked run is reused or recreated automatically when the run was blocked at Plan (no commits of its own, not on the remote); a branch with commits from an earlier blocked run is resumed by the engine (no manual handling). The spec PR needs to be merged before `/devflow:next-task` can read the new decisions from the base branch; the issue's `## Decisions` section already carries them.

Never merge a PR, never push to the base branch.
