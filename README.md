# devflow

A Claude Code plugin (version 3.7.1, see [CHANGELOG.md](CHANGELOG.md)) that takes GitHub work from idea to release.

## What it does

- Turn an idea into a spec and testable GitHub issues.
- Take ready issues through tests and review to pull requests.
- Check what shipped, trace the work, and draft release notes.

## Daily flow

```mermaid
flowchart TD
    Spec["spec · QA and spec review"]
    Spec -->|Epic| Ready["Approve epic or mark issues ready"]
    Spec -->|--file| File["Human merges spec PR"]
    File --> Queue["Ready issues"]
    Ready --> Queue
    Queue --> One["next-task · one session"]
    Queue --> Many["dispatch · parallel sessions"]
    One --> PR["Open PR"]
    Many --> PR
    PR --> Gate{"Merge gate"}
    Gate -->|Eligible low risk| Merge["Merged"]
    Gate -->|High risk or gate off| Human["Human review and merge"]
    Human --> Merge
    Merge --> Accept["accept · verify what shipped"]
    Accept -.-> Report["report · share the trace"]
    Report -.-> Release["release · draft a GitHub release"]
```

After a merge, run accept, report, or release as needed.

## Commands

| Command | What it does |
| --- | --- |
| `/devflow:init` | Set up a project and optionally install GitHub workflows. |
| `/devflow:spec` | Create an epic and tasks, or use `--file` for a spec PR. Both modes extract shared groundwork into foundation tasks, record dependencies only on code or files a task uses, and warn when a task has 3 or more dependents. |
| `/devflow:approve` | Approve an epic so eligible tasks can become ready. |
| `/devflow:autopilot #<epic>` | Run an approved epic until its current sub-issues close and trusted requests have recorded outcomes. |
| `/devflow:next-task` | Test, implement, review, and open PRs for ready issues. |
| `/devflow:dispatch` | Run independent lanes in separate worktrees. Use `/devflow:dispatch --plan` to preview. |
| `/devflow:sync` | Update PR branches, retarget stacked PRs, and address review threads. |
| `/devflow:answer` | Record answers under `## Decisions` (questions come from the questions comment or the issue body's `## Open questions`, which is set to `None`) and set a blocked issue ready again. |
| `/devflow:accept` | Check merged work against its criteria. Use `/devflow:accept #<n>` for an epic. |
| `/devflow:report` | Publish a trace with metrics. Use `/devflow:report #<n>` for an epic. Use `--daily [#epic]` to print a daily digest for one epic or every open approved epic; an epic with nothing to report prints a one-line note (the autopilot posts no digest then). |
| `/devflow:doctor` | Check setup, stale claims, and merged branches. Use `--fix` for confirmed repairs. |
| `/devflow:release` | Draft a GitHub release from a spec, everything since a tag, or all merged work. |

Eligible `risk:low` issues take a short path with a failing test first, then checks and review. The issue supplies its own criteria and decisions. For shared context, devflow reads the spec path first, then the epic named by `Epic: #<n>` if there is no path.

`/devflow:next-task` runs the plugin's named Workflow. During review, the agent runs the standalone `bin/devflow-scan` CLI in the checkout and returns the JSON scan results.

With `/devflow:dispatch`, linear dependency links share a lane. Hub children (several children of one parent) and multi-parent children wait in `stacked` and start in parallel once their parents have open PRs with commits ahead of their base. Their work stacks on the parent branch, or on an integration commit when several parent PRs are open. Shared hotspots keep work in the same lane. For readiness, a `Depends on #n` dependency is satisfied when #n is closed, or is open, not `agent:blocked`, and has an open PR whose head is ahead of its base. This is separate from the merge gate's rule below.

After approval, run `/devflow:autopilot #<epic>` to sync PRs, apply collaborator answers and start eligible lanes. The epic's plan comment shows waiting reasons, stalled work and the remaining agent budget. Run the command again after an interruption to resume from that comment. Init and Doctor check issue event access for Sync conflict holds and Autopilot reopen history. If the selected GitHub MCP server lacks an event tool, authenticate `gh` for the project repository. Dispatch and Autopilot resume an idle lane in its existing worktree. A paused lane keeps its worktree.

Every wait, hold or dispatch a tick reports comes from that tick's `devflow-autopilot` output, and the helper rejects unknown or misplaced input keys with exit 1. Autopilot refreshes native and body-linked children each tick and again before the final report. Each working or blocked lane session in the repository uses one slot, and a ready dependency chain can run in one lane. The Monitor runs `devflow-run lane watch`, which wakes the loop on lane changes or a moved base branch, including fast completions detected before it arms. Temporary preflight failures schedule another tick. Autopilot keeps trusted requests in the plan and hands queued requests on review issues to Sync for the existing PR. If the PR merges before a request is applied, Autopilot records a linked follow-up.

## Install

1. Connect GitHub MCP. Have Python 3.9+ and Node 18+ available. For browser verification, use Playwright MCP or Claude in Chrome.
2. Run these commands in Claude Code.

   ```
   /plugin marketplace add nhanle-agilityio/devflow
   /plugin install devflow@nhanle-devflow
   ```

## Set up a project

1. Run `/devflow:init` to prepare the config and choose the optional review, merge gate, and mention workflows. If the project base differs from the repository default, land the config and schema PR on the base first, then the workflow and bootstrap PR on the default branch.
2. Put project conventions in `CLAUDE.md`. Init probes GitHub MCP and generates an allow list using the responding server's prefix. Background sessions need permissions in advance; the list includes the narrow `Bash(claude stop:*)` rule autopilot uses to stop a finished lane session that is still `working`.
3. Run `/devflow:doctor` and check **Waiting on you** for the next action. Doctor also reports the **Automatically delete head branches** setting.
4. After a plugin update, run `/devflow:init --upgrade` to review template and config changes. Restart active Autopilot loops to load the updated skill.

For GitHub review and mentions, install the Claude GitHub App on the target repository and add the `CLAUDE_CODE_OAUTH_TOKEN` repository secret. With GitHub review enabled, `/devflow:doctor` looks for a completed App-backed verdict in that repository. If there is no evidence yet, open a sample PR and let the review finish. [Claude Code Action setup guide](https://github.com/anthropics/claude-code-action/blob/main/docs/setup.md#manual-setup-direct-api)

For 3.7.0, run `/devflow:init --upgrade`. Reusable installs pin callers to `v3.7.0` once the tag exists. Copy installs refresh the review workflow and merge gate script. With a separate project base, deploy the same review workflow to the default branch first and then to `baseBranch`. Include the generated review retry permission in `.claude/settings.json` for unattended Sync. Review retries use authenticated `gh` to read commit status history. After the upgrade is deployed, close and reopen each open PR with a legacy `devflow/review` status, or push a new commit to its branch, to get a verdict for its current target base.

## How a run stays unblocked

| The run handles | You handle |
| --- | --- |
| Safe, reversible recommendations go into `## Decisions` on the issue and the PR gets `decisions:review`. | Type an answer only for blocked questions (see the block list below) and questions without a recommendation. Changes to contracts, risk or criteria are decided and flagged; you review and merge the `risk:high` PR. Use `/devflow:answer #<n> accept` to take all eligible recommendations. |
| It prefers a verified retry branch after a title change, then falls back to ordinary branch discovery, including the `<type>/<issue>-` prefix. It handles base conflicts in Integrate when the issue covers the behavior. | Resolve conflicts involving behavior outside the issue and approve changes to contracts or risk. |
| It pushes its feature branch and opens the PR. | Review and merge `risk:high` PRs and handle protected-branch changes. |

The Next column tells you what to do after each issue. The `devflow-claim` marker lets one run claim an issue at a time. The run can claim an unassigned issue or one assigned only to the authenticated user. See [run helpers](DESIGN.md#run-helpers) for `bin/devflow-run branch`, `bin/devflow-run check`, `bin/devflow-run restore`, and `bin/devflow-gh`.

Ship confirms that the issue is open and the run owns the claim, then pushes the exact commit that passed all configured checks. If a resumed branch is missing, Devflow rechecks its original PR and issue before retrying. Work stays local when ownership is uncertain. An idle worktree can recover an interrupted merge when its Git state identifies the Devflow invocation. The run reports where it saved the index and resolution edits. Scan and Review use the parent commit captured at Branch even if its ref is pruned. Ship uses the live PR target. Resumed PRs keep their stack until Devflow verifies the parent landings. A stacked PR waits for a human when any issue it carries or closes has high or unknown risk. A context-only PR such as a spec answer with `Refs #<n>` leaves the implementation issue eligible for Select.

## Configuration

| Key | What it controls |
| --- | --- |
| `github`, `baseBranch`, `checks` | Required settings for the repository, target branch, and local checks. The first check named with `test`, or the first configured check, can set `redRun`. The runner expands `{files}` to shell-quoted repository-relative QA paths in the detached QA checkout. A check’s optional `lock` name holds a renewable lease while it uses a shared service. |
| `spec.autoReady`, `labels.epicApproved` | Ready eligible tasks on approved epics (`epic:approved`). Choose `off` (default), `low`, or `all`. |
| `review.github`, `mergeGate.requiredChecks` | Enable GitHub review and name the checks that must pass. Include `devflow/review` when GitHub review is on. |
| `nextTask.onQuestion`, `nextTask.trustDecisions` | Choose whether runs take safe recommendations and whether the gate can merge those PRs. |
| `nextTask.reviewModel`, `nextTask.maxAgentCalls` | Choose review models (Sonnet for low risk, Opus for high or unknown risk by default) and cap calls per issue. |
| `autopilot.maxLanes`, `autopilot.maxAgentCallsPerTick`, `autopilot.stallHours` | Limit `/devflow:autopilot`: lanes (falls back to `dispatch.maxLanes`, then 3), agent calls per tick (default 20) and hours without activity before work counts as stalled (default 12). |
| `branchPattern` | Name new work branches. |
| `worktree.setup` | Run setup after checkout and integration in isolated lanes and unattended Sync. |
| `verify.devServer` | Start the app for verification under a renewable lock by default. Put `{port}` in `run` and `url` to let the lock pick a free port per run; without it, Verify returns `ran=false` naming the PID and command when another process already holds the port, and Doctor warns about that port. Acceptance uses PR evidence when no dev server is configured. |
| `release.tagPrefix`, `changelog.fragmentsDir` | Set the tag prefix (default `v`) and optionally store one changelog fragment per issue. |

See the full [config schema](skills/init/templates/devflow.schema.json) and [starter config](skills/init/templates/devflow.json).

With the default question policy, `decide` takes the recommended option and records it under `## Decisions`. `decide-high` applies to a product decision, or a change to a criterion, contract or stored format, lowered risk, or a changed file matching `risk.highPaths`: the run still takes the recommendation, records it with `[needs human review]`, labels the PR `decisions:review` and forces `risk:high`, so a human merges it even with `nextTask.trustDecisions: true`. `block` applies to a question that is not reversible, skips a check, drops a must row, needs destructive git, is outside the repo or is malformed (or when `onQuestion` is `block`); secrets, credentials and permission problems also stop that task, and other lanes continue. A blocked question that changes a criterion still needs a typed answer in `/devflow:answer`. If checks stay red after the fix rounds, or output names a missing environment variable or secret, the run files one `needs-triage` bug from the bug template per run error (deduplicated by `<!-- devflow-run-error #n -->`), labels the issue `agent:blocked` and links the bug.

## Merge gate

- This optional GitHub Action merges at most one eligible PR labelled `devflow` and `risk:low` per run. Start with `mergeGate.enabled` and `mergeGate.dryRun` both true, then review the summary before turning dry run off. Dry-run summaries list the PRs the gate would retarget.
- Install the workflow on the default branch, enable merge commits, and match workflow triggers to the required checks. The repository-scoped fine-grained PAT `DEVFLOW_GATE_TOKEN` requires Contents read/write, Pull requests read/write, and Issues read/write, even with `spec.autoReady` off. Actions write stays disabled. The workflow's `GITHUB_TOKEN` reads check runs and commit statuses. Review and mention workflows use `CLAUDE_CODE_OAUTH_TOKEN`. [Gate details](DESIGN.md#risk-and-the-merge-gate)
- CI and status events wake the gate, and a scheduled pass checks the full queue every 15 minutes. Run `/devflow:init --upgrade` to install the schedule and update the reusable pin or copied gate.
- The gate requires a mergeable PR on the configured base, green required checks on the current head, and clear review threads. Linked issues must be free of active claims. The gate and auto-ready read standalone `Depends on #<n>` lines outside HTML comments and require those references to be closed issues. Every integrated parent must have merged into the configured base. A required `devflow/review` pass must match the PR number, head commit and current target base. An empty effective check list stops merges.
- Behind PRs queue for an update (`deferred: waits for its turn`). A retargeted child with a merged parent refreshes its diff before the gate judges its risk. Open conflicts get a temporary PR hold and a `/devflow:sync` note. The gate can release its hold once GitHub reports the PR is mergeable. The gate holds `decisions:review` for a human unless `nextTask.trustDecisions` is true.
- The gate records `devflow-gate-merged` when GitHub confirms the merge. It warns about cleanup failures and keeps branches that stacked children still use.

The close pass runs after same-repository merges by humans or the gate. For a non-default configured base it closes linked issues before readying eligible dependents. If the gate workflow is absent from that base, a scheduled run handles the missed issue closures and readies eligible dependents. The close pass clears `labels.inProgress`, `labels.review`, and `labels.blocked` from closed linked issues and retargets stacked devflow PRs when the merged PR has the devflow label and an unprotected head branch.

After a retarget, the gate removes `labels.stacked` from the child once it verifies the parent landed in the configured base. Sync also checks PRs that already target that base. An integrated stack keeps the label until every recorded parent’s landing is verified.

## Safety

- Claude never merges PRs. The guard blocks protected-branch pushes, destructive Git commands, and staging everything at once. [Guard rules](DESIGN.md#guard-hook-hooksguardpy)
- `/devflow:sync` trusts review input from OWNER, MEMBER, or COLLABORATOR. Other input is marked `ignored: not a collaborator`.
- For a current `No verdict (retryable)` status, `/devflow:sync` can request one fresh review by pushing a marked empty commit to the existing PR branch. If the retry is exhausted, Sync reports the run link and the issue stays in review.
- `/devflow:answer` trusts replies from OWNER, MEMBER, or COLLABORATOR. Other replies are marked `ignored: not a collaborator`.
- The allow list includes read-only `Bash(gh issue view:*)` for issue context. Ship files out-of-scope follow-ups under `needs-triage` for a human to assess.

## Releasing devflow

- Follow the [release task template](CHANGELOG.md#release-process). This repo stores fragments in `changelog.d/` and assembles them with `bin/devflow-changelog`. The fragment directory never needs a lane.
- Load the candidate with `--plugin-dir`, create issues from the [low-risk](docs/smoke/low.md) and [high-risk](docs/smoke/high.md) fixtures, and run them in the sandbox as two lanes via `/devflow:dispatch`.
- Check both issues with the read-only smoke checker. Merge the release PR after both pass, then tag `vX.Y.Z`.

  ```bash
  node bin/devflow-smoke --repo nhanle-agilityio/devflow-sandbox --issue <n> --expect low   # or --expect high
  ```

[Design](DESIGN.md) · [Interactive flows](docs/devflow-flows.html) · [Changelog](CHANGELOG.md) · [MIT License](LICENSE)
