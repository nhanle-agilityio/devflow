---
name: autopilot
description: Run one approved epic in a self-paced loop, sync its PRs, handle collaborator requests and start ready lanes until all sub-issues close. Never merges. Invoke only when the user types /devflow:autopilot or a scheduled /loop prompt names /devflow:autopilot; never on your own because an epic or PRs are mentioned.
argument-hint: "#<epic>"
---

# /devflow:autopilot

Arguments: $ARGUMENTS

Run one tick in this order — **sync, comments, ready, dispatch, report**. The epic's plan comment is the checkpoint for the next tick.

## 0. Preflight

For an existing loop, use `ScheduleWakeup` (1200–1800 seconds) on every tick exit that can be retried, including a transient GitHub MCP error, a dirty checkout, lock contention or an incomplete read. This also applies during preflight, before acquiring the lock. Only a successful epic read can confirm that approval was withdrawn.

1. Accept one positive epic issue number with an optional leading `#`. Read `CLAUDE.md` and parse `.claude/devflow.json`. If the config is missing or invalid, stop and point to `/devflow:init`.
2. Load GitHub MCP tools with ToolSearch and call `get_me`. Use this server and the configured `github.owner` and `github.repo` for all GitHub operations.
3. Check that `claude --version` succeeds and `git status --porcelain` is empty. Stop on a failed check.
4. Read the epic with `issue_read`. Verify it is an issue and confirm the epic by its `type:epic` label or its sub-issues as in `/devflow:approve`. Require `labels.epicApproved` (default `epic:approved`). If approval is missing, stop with “approve it with /devflow:approve #<epic>”, substituting the issue number, and stop the autopilot loop for this epic if one is running.

Outside a loop, start `/loop /devflow:autopilot #<epic>` now with the actual number and return. Let the loop run the first tick.

Inside the loop, before reading the plan, run `node "${CLAUDE_PLUGIN_ROOT}/bin/devflow-run" lock acquire --name autopilot-<epic> --wait 0 --supervise` as a background Bash task for this tick with the actual epic number. Read the first JSON line from its task output file. If `acquired` is false, end this tick without changes. Save the returned `token` and `ownerPid`. At each tick step and immediately before writes or launches, including inside Sync, run `node "${CLAUDE_PLUGIN_ROOT}/bin/devflow-run" lock renew --name autopilot-<epic> --token <token>`. End the tick if renewal fails. Release it on every exit that owns it, including after an error, with `node "${CLAUDE_PLUGIN_ROOT}/bin/devflow-run" lock release --name autopilot-<epic> --token <token>` using that token. Schedule the next tick after releasing the lock. Confirmed withdrawal of approval and successful Finish stop the loop without another wake-up.

## 1. Load or create the plan

Read all pages of comments on the epic. Find the plan comment starting with `<!-- devflow-autopilot-plan -->` from the authenticated user or a trusted collaborator. Ignore markers from other authors. Load the helper with `require(process.env.CLAUDE_PLUGIN_ROOT + '/bin/devflow-autopilot')` in Node. Pass the comment body to `parsePlan` and retain its comment ID. Resume with the saved session history, progress, requests and `lastTick`. If the marked plan is unreadable, ambiguous or belongs to another epic, report the problem and stop the tick.

Refresh membership every tick before Sync and planning. Follow step 1 of the eligibility sweep in `${CLAUDE_PLUGIN_ROOT}/skills/approve/SKILL.md`. Paginate native sub-issues (`get_sub_issues`) and paginate open and closed issue search results. Verify the exact `Epic: #<epic>` body line for each search match. Keep same-repository issues only. Pass both full lists as `{native, bodyLinked, complete}` to `refreshMembership(plan, discovery)`. Supply each child's `number` and current `dependsOn` from its body. The helper deduplicates by issue number and replaces `children` while preserving the rest of the checkpoint. If either enumeration or verification is incomplete, keep the saved membership, report the incomplete read and retry the tick.

On the first run, start with `epic`, empty `children`, `lanesStarted` and `progress` arrays, an empty `requests` object, and null `lastTick` and `lastDigestDate`. After complete discovery, post `renderPlan(plan)` on the epic and keep its comment ID. On later ticks, save the refreshed membership with the completed comment scan in step 2(b).

## 2. Tick

**(a) Sync.** Capture a UTC cutoff for this tick's comment scan before doing any work. Start the tick's agent-call counter at zero. Find the open PRs labelled `labels.devflow` that close the epic's children. For those PR numbers, follow `${CLAUDE_PLUGIN_ROOT}/skills/sync/SKILL.md` in unattended mode, parents first. Apply its retarget, branch update, conflict and review-thread rules. Defer any operation that would modify an issue carrying `labels.inProgress`. With no target PRs, continue to comments.

**(b) Comments.** Paginate issue and PR comments for the epic, its current children and their PRs. Read the interval after the saved `lastTick` through the cutoff (all history through the cutoff on the first tick and for newly discovered children and their PRs). Process requests in timestamp order. Only act on human comments whose GitHub `author_association` is `OWNER`, `MEMBER` or `COLLABORATOR`. Ignore everyone else, the plan itself and generated status messages.

Keep each trusted request in `plan.requests`, keyed by GitHub comment ID. Record the target `issue`, `source` permalink and requested `text`. After a complete scan, checkpoint all requests and the refreshed membership together before acting or advancing the cursor. On an incomplete scan, keep the saved membership and cursor and retry the scan. Reuse a saved entry and its recorded `outcome` when the same comment is read again. Record the result and its evidence on the request itself as well as in the tick's progress.

For a trusted answer to an outstanding question, set `kind: "answer"` and follow `${CLAUDE_PLUGIN_ROOT}/skills/answer/SKILL.md`, including its rules for numbered answers, explicit `accept`, decisions and unblocking. Keep incomplete answers pending. For another in-scope request, keep it queued while a lane owns the issue. If the issue is ready for a new lane, put the instruction in the child's context before starting it, once per source comment ID. Leave it queued until there is evidence of how the lane handled it. Reconcile saved requests on every tick, including when no new comments arrived.

**(c) Ready.** Refresh every planned child and its dependencies. Build the helper's JSON input using current GitHub data.

- Set `now` to the current UTC timestamp, `labels` to the configured label map and `autoReady` to `spec.autoReady` (default `off`). Set `maxLanes` from `autopilot.maxLanes`, then `dispatch.maxLanes`, then 3.
- Set `maxAgentCallsPerTick` from `autopilot.maxAgentCallsPerTick` (default 20), `agentCallsUsed` to the calls already made **this tick**, and `nextTaskMaxAgentCalls` from `nextTask.maxAgentCalls` (default 0). Count agent calls during sync and comment handling against the tick limit. Each lane start costs one more. Set `stallHours` from `autopilot.stallHours` (default 12) and `ignoreHotspots` from `dispatch.ignoreHotspots` (default `["README.md", "CHANGELOG.md"]`).
- For each entry in `children`, supply `number`, lowercase `state`, label names, current `body`, `hotspots` from the `## Hotspots` bullets as in dispatch, and all `dependsOn` numbers. Set `lastActivity` to the newest commit or comment timestamp on the issue or its PR, or null if neither exists.
- Read `claude agents --json`. Match plan entries to either the session's short `id` or full `sessionId`. A legacy short plan id can match a prefix of the full id. Set `activeIssues` to the issues of matched entries with `state: working` or `state: blocked`. A paused lane can resume and still owns its issues. Set `activeLaneIds` to the distinct full IDs of all working or blocked `devflow-lane-*` sessions in the configured repository, including other epics and unmatched lanes. Keep issue numbers for ownership and overlap checks. Track every session observed working in this repository throughout the tick for the Monitor.
- Supply the current `epic` number and `unmatchedLanes` for unmatched working or blocked `devflow-lane-*` sessions in this repository. Use session arguments, the worktree's checked-out branch or claim evidence to identify all issues the session can hold. For each lane supply `{issues: [{number, epic}]}` with the verified epic for each issue, `null` for an unknown epic, or an empty list when the full issue list is unknown. Set `unknownLanes` to true if the listing fails and defer launches until the listing can be verified. The helper treats an unmatched working or blocked `devflow-lane-*` session in this repository as unknown for this epic if it can hold any child of this epic or its epic membership is uncertain. Lanes known to belong entirely to other epics leave orphan recovery enabled. With no applicable unknown lane, an in-progress child outside `activeIssues` with no activity for 15 minutes is orphaned.
- Build `recentFailures` from `lanesStarted`. For each entry with a known `startedAt` whose session is absent or has state `done`, `failed` or `stopped`, check all pages of comments on all its issues. If none has a claim (including a released claim) created after `startedAt`, add `{issue, at: startedAt}` for each issue in that lane. A failed session listing or comment read cannot establish a failed launch. The default retry window is 30 minutes.
- Supply the configured `baseBranch` and all implementing PR candidates in `prs`, each with `{number, state, merged, mergedAt, aheadBy, base}`. Find all linked or branch-matching implementing PRs, including replacements, and read each through `pull_request_read` method `get`. Use its actual `base.ref` and set `mergedAt` from `merged_at` (null for an unmerged PR). Supply open PRs in resume order, including any other open replacement, and compare their actual `base...head` through MCP for `ahead_by`. If an issue or its PRs cannot be read completely, retry before planning.
- For each open child or queued request target with a merge into `baseBranch`, read all pages of its issue events, including for closed targets. Set `reopenedAt` to the latest `reopened` event's `created_at`, or null after a complete history with no reopen. If the GitHub MCP server has no issue event tool, run `node "${CLAUDE_PLUGIN_ROOT}/bin/devflow-gh" issue-events --repo <owner>/<repo> --issue <n>` with authenticated `gh`. Use the [GitHub issue events API](https://docs.github.com/en/rest/using-the-rest-api/issue-event-types#reopened) as the source of those timestamps. On failure or incomplete history, omit `reopenedAt`, report the affected issue and retry. The helper waits when it cannot verify a possible qualifying merge. With complete evidence, it prefers a qualifying merge, then an open PR, then a closed-unmerged PR. Use the same rules for open external dependencies. Leave unreadable external dependencies out and report the failure.
- For review children, read every page of claim and hold comments. Set `activeClaim` when there is an unreleased active claim and `explicitHold` for unanswered questions or other explicit holds recorded in comments. If those reads are incomplete, set `explicitHold` for this tick, report the failure and retry. The helper also checks blocked and triage labels, `Ready: manual` and open questions in the issue body.
- Supply `membershipComplete` from discovery and `requests` from the saved plan. Read saved request targets that left the epic as `external` so their outcomes can still be reconciled. Before routing a queued request, reconcile any outcome evidenced by the lane or by the previously targeted PR and follow-up records.

Serialize the input as JSON and run the helper via Bash with a quoted heredoc. Stop the tick on a nonzero exit and show its diagnostic.

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/devflow-autopilot" <<'JSON'
<state JSON>
JSON
```

Set `plan.running` to the union of the helper's `running` and the session listing's `activeIssues` before checkpointing. If the listing failed, also retain previously recorded running issues until liveness can be refreshed.

**Queued request actions.** For each `requestActions` entry, recheck the target issue and read the implementing PR individually. For `sync`, record the PR number as `pr` on the request and checkpoint it before following `${CLAUDE_PLUGIN_ROOT}/skills/sync/SKILL.md` in unattended mode for that existing PR. Pass the saved request and its comment ID to Sync's Autopilot requests step. Count any agent calls against the tick budget. Checkpoint the confirmed outcome returned by Sync, with the PR and commit or other evidence. A deferred write or unreadable result leaves the request queued.

For `followUp`, or if Sync reports that the PR closed before the request was applied, reconcile prior outcome evidence first. Verify a supplied PR by individual read and inspect its commits. Use the recorded handoff or a merge into `baseBranch` in the issue's current open period. If the action has no PR, confirm the issue is closed and the current period has no implementing merge from complete PR and reopen evidence. If the issue is still open and its PR closed unmerged, keep the request queued for the next implementing PR. If the request remains unapplied, paginate the configured repository's open and closed issues to find `<!-- devflow-autopilot-request comment=<id> -->`. Use `findRequestFollowUp(issues, commentId, authenticatedLogin)` on the complete issue listing to reuse the verified marked issue before creating one. Supply GitHub's issue body, author, URL and PR indicator fields. On an incomplete read or ambiguous outcome, retry the reconciliation. If none exists, create one follow-up using the configured triage label, the marker on its own first line, and links to the epic, original issue, verified merged PR when present, and source comment. If the create may have succeeded, look up the marker before retrying. Record the follow-up URL as `outcome: {kind: "followUp", url}` and checkpoint it before advancing.

For each issue in `close`, re-read the issue, its implementing PR with `pull_request_read` method `get`, and all pages of the issue's reopen history before closing. Confirm that the issue is open and that the PR's `merged_at` into `baseBranch` is strictly later than the latest reopen (or that the complete history has no reopen). Retry incomplete reads on a later tick. Post `Closed: PR #<n> merged into <base>.` unless already posted for that PR, then recheck the closure conditions immediately before closing.

For each entry in `reviewReset`, re-read the epic, issue and implementing PRs and their reopen, claim and lane evidence before writing. Require an open, approved epic, an open issue still belonging to it and carrying `labels.review`, that same closed-unmerged PR, and no open replacement, qualifying merge, active claim, working lane or explicit hold. Post the comment once before changing labels, using `<!-- devflow-review-reset pr=<n> -->` and “PR #<n> closed without merging. Returning this issue to ready so work can resume.” Read all comment pages for the marker from this Autopilot run's authenticated user before posting or retrying. Recheck eligibility immediately before replacing labels. Then replace `labels.review` with `labels.ready` and preserve every other label from the latest read. Confirm the write and resume through normal dispatch on the next tick, including with `spec.autoReady` off. On a failed read or write, retry from the fresh state and reuse the marked comment.

For each number in `orphaned`, re-read the issue and repeat the same lane scope calculation from a fresh session listing before resetting it. Recheck the inactivity window and proceed only if the child is still open, carries `labels.inProgress`, and has no known or possibly related working or blocked lane. Release every claim comment on it by editing it to `<!-- devflow-claim-released id=<id> -->` and `Claim released by devflow (<id>).` (`update_issue_comment`), then replace `labels.inProgress` with `labels.ready` (keep all other labels) and add a plan progress row "Reset orphaned #<n>: no lane was working on it". The next tick dispatches it.

For each number in `ready`, apply step 3 of the approve sweep. Immediately before writing, re-read the epic's approval and the child's state and labels. Stop if approval was withdrawn. Skip a child that closed or gained `labels.ready`, `labels.inProgress`, `labels.review`, `labels.blocked` or `labels.triage`. Preserve every existing label and add only `labels.ready`. After adding it, check all comments and post the following once if its marker is absent.

```text
<!-- devflow-auto-ready -->
Ready: epic #<epic> approved, all dependencies merged
```

Report a failed write and continue with the other entries. Use the real epic number in the comment.

**(d) Dispatch.** Start only lanes in `dispatch`, in the issue order returned by the helper. A ready successor can run when every unmet dependency is eligible and appears earlier in the same lane. Keep successors waiting when a parent is held, missing or outside the lane. A retreated issue is ready again and dispatches normally. Record the retry count from its `<!-- devflow-retry count=<n> -->` comment in the plan. Before each final eligibility check and launch, run `node "${CLAUDE_PLUGIN_ROOT}/bin/devflow-run" lock acquire --name autopilot-dispatch --wait 0 --owner-pid <ownerPid>` using the tick supervisor PID. Use this same repository lock for every epic. If busy, defer dispatch to the next tick. Under this lock recheck approval, membership, ready labels, dependency and implementing PR evidence, claims and the repository's distinct working or blocked session IDs. A ready child with its own open PR resumes that branch and PR in its lane. If eligibility, capacity or the remaining agent budget changed, refresh the input and replan with the calls used so far. Check recorded session IDs and `claude agents --json` (it prints the sessions and exits), including lanes awaiting their first claim or handling later issues in a chain. Defer a lane if it overlaps a working or blocked session, cannot be verified, or would exceed the concurrency limit. Never touch issues labelled `labels.inProgress` that a working or blocked lane holds; only orphaned ones are reset as above. Never restart a stalled lane automatically.

Follow step 4 of `${CLAUDE_PLUGIN_ROOT}/skills/dispatch/SKILL.md` to locate the verified linked holders that dispatch would start with `worktree launch`. Use `lane launch` for every Autopilot launch. Supply `--path <verified holder path> --branch <selected branch>` when dispatch would use `worktree launch`, and `--plugin-dir <dispatch.pluginDir>` when configured. Run from the repository checkout:

```bash
node "${CLAUDE_PLUGIN_ROOT}/bin/devflow-run" lane launch --token <dispatch-token> --lane <n> --issues <a,b,...> --max-lanes <maxLanes>
```

The helper confirms repository capacity and reserves the session ID before starting Claude. A reservation remains until a fresh listing shows the session working, blocked or terminal. Capture the UTC `startedAt` immediately before launch. Track each successful `sessionId` immediately, even if the session finishes before the next listing. Append `{issues, sessionId, startedAt}` to `lanesStarted` using the full session id returned by the helper. Release the dispatch lock on every path after acquiring it, using `node "${CLAUDE_PLUGIN_ROOT}/bin/devflow-run" lock release --name autopilot-dispatch --token <dispatch-token>`. Add the issues to `plan.running` and checkpoint the plan comment in place. On a capacity deferral, report the reason and replan on the next tick. If a launch fails, stop starting lanes and print the exact manual command for the failed lane and each remaining lane, with the configured plugin directory when set.

```bash
claude -w lane-<n> "/devflow:next-task #a #b --chain --isolated"
```

**(e) Report.** Update the same comment by ID with `renderPlan(plan)`. Advance `lastTick` to the cutoff after the entire comment window has been processed or its outstanding requests saved. Preserve `lastDigestDate`, the session history and applied or pending requests. Refresh the progress rows for this tick with running and stalled issues, each waiting reason, stacked issues and their parents, actual starts, warnings and the used and remaining agent budget. Reconcile `budgetLeft` for any planned lanes that did not launch. Surface the helper's warning when `nextTask.maxAgentCalls` is 0 (unlimited inside each lane). Report write failures and resume from the last saved checkpoint.

When `lastDigestDate` differs from today's local date or the tick returns `done: true`, read `${CLAUDE_PLUGIN_ROOT}/skills/report/SKILL.md` and follow its `--daily` section for this epic to gather the data and render it with `bin/devflow-digest` (do not invoke `/devflow:report`: it is user-only). The completion tick refreshes the digest even if an earlier tick posted today.

Use the digest's date in the first line of the comment, `<!-- devflow-digest YYYY-MM-DD -->`, followed by the rendered Markdown. Read all pages of the epic's comments and find the matching dated marker from autopilot. If it exists, edit that comment in place. Otherwise post the digest on the epic. After the write succeeds, set `lastDigestDate` to the digest's date and save the plan comment by ID. On a failure, report it and retry from the saved plan, checking the dated marker again before posting.

## 3. Loop

If the helper returned `done: true`, check Finish first. For a continuing loop, read `claude agents --json` at Monitor arm time and compare the listing with every session launched or observed working during the tick. Resolve short and full IDs as in step 2(c). If a tracked session already finished (absent from a complete listing or `done`, `failed` or `stopped`), release the lock and request an immediate next tick with `ScheduleWakeup`.

When lanes are working, arm a Monitor (load it with ToolSearch `select:Monitor` if deferred). At arm time, snapshot the ids of this epic's working sessions and the ids of all existing `devflow-lane-*` sessions in this repository. Poll `claude agents --json` every 60–120 seconds. On a successful poll, wake the loop as soon as one of those working ids is no longer working or a new `devflow-lane-*` session appears relative to the snapshot. Keep the `ScheduleWakeup` fallback of 1200–1800 seconds even when the Monitor is armed. For an already finished session, use the immediate wake-up in place of that tick's delayed wake-up.

## 4. Finish

Repeat the full epic membership discovery from step 1, refresh the plan and re-read current child and PR states. If any read is incomplete or a child is open, keep the loop running. Check the epic's current approval again.

Capture a fresh cutoff and reconcile the latest comment window and all saved queued requests using steps 2(b) and 2(c). Include newly discovered children and their PRs in the scan. If a read is incomplete or any request still has no recorded outcome, checkpoint and keep the loop running. Save the new cursor only after the window is fully read and its requests are saved.

Post a final report on the epic listing the closed sub-issues, linked PRs and who merged each, decisions taken, bugs filed, and request outcomes with their source and any linked follow-up. Use individual PR reads and the merge gate's evidence as in `/devflow:report`. Identify any PR closed unmerged. Reuse the final report if a restart finds it already posted, updating it in place if the newly verified results differ. After a successful report, stop the loop for this epic.

## Rules

Never merge a PR, never push to a protected branch, never force push and never edit acceptance criteria. Report stalled lanes for human attention. Write everything posted to GitHub in English.
