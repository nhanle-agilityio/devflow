---
name: init
description: Set up devflow in the current project once: detect remotes, branches, scripts and CLAUDE.md, write .claude/devflow.json and its schema, configure risk and the merge gate, and optionally install the GitHub Actions. Idempotent.
argument-hint: "[--upgrade]"
disable-model-invocation: true
---

# /devflow:init

Arguments: $ARGUMENTS

Sets a project up for the devflow workflows. With `--upgrade`, skip to "Upgrade" below instead. Safe to re-run: when files exist, show a diff of the proposed changes and change nothing until the user agrees. The project's own rules stay in `CLAUDE.md`; mechanics go in `.claude/devflow.json`. Do not restate CLAUDE.md in the config.

Follow the steps in order and announce each by number.

## 1. Read the repo

Collect, with read-only commands:

- Git remotes (`git remote -v`): find the one that points at GitHub, and derive `owner` and `repo`.
- The actual repository default branch (`git ls-remote --symref <remote> HEAD`, read the `refs/heads/<defaultBranch>` symref) and current branch (`git branch --show-current`). Use GitHub repository metadata (`default_branch`) if the remote symref is unavailable. Resolve `defaultBranch` independently of the current checkout, local remote HEAD and the configured or proposed `baseBranch`. If neither source confirms the default branch, stop and report the failed read before preparing workflow changes.
- Build and test setup: `package.json` scripts, `Makefile`, `pyproject.toml`, `Cargo.toml`, `go.mod`, lockfiles, framework config files, `docker-compose*`.
- `CLAUDE.md`, `.claude/settings.json`, existing `.claude/devflow.json`, `.github/workflows/`.
- Whether a dev server exists (a `dev`/`start`/`serve`/`run` script, its port) and whether the project has a UI or an HTTP API.

## 2. Propose `.claude/devflow.json`

1. Read `${CLAUDE_SKILL_DIR}/templates/devflow.json` (annotated example) and `${CLAUDE_SKILL_DIR}/templates/devflow.schema.json`.
2. Fill a config from what you detected. For each value say where it came from (file and key). Required: `github`, `baseBranch`, `checks`. Put into `checks` the project's real commands (tests, lint, type check, build), each runnable non-interactively and exiting non-zero on failure.
3. Use AskUserQuestion for anything ambiguous: which remote, base branch, which checks, dev server command and URL, verify modes (`http`, `browser`, both, or none), browser tool (`playwright` or `chrome`). Offer a recommended option each time.
4. Risk and merge gate (ask with AskUserQuestion, recommended option each time):
   - `risk.highWhen`: show the defaults from the schema and let the user edit them. `risk.highPaths`: ask for globs (`**`, `*`, `?`) of files whose change always needs a human merge (auth, migrations, payment code, CI config); default is none.
   - `mergeGate.enabled`: first explain it. A GitHub Action merges PRs labelled `labels.riskLow` when every `mergeGate.requiredChecks` entry is green; Claude itself never merges; risk:high PRs always wait for a human. Default `enabled` false, `dryRun` true (it only logs what it would merge until the user turns `dryRun` off).
   - `review.github`: ask first (AskUserQuestion, recommended `false`; default `false`). `true` runs the GitHub review workflow (`claude-code-review.yml`), which publishes the `devflow/review` status. Trade-off to state: with `false` only the local review (`devflow:reviewer`) checks the work, no independent party confirms it, and a PR opened by hand gets no review and is never a merge gate candidate.
   - `mergeGate.requiredChecks`: propose the job and check names found in `.github/workflows/*`; add `devflow/review` to the proposal only when the answer is true (the `review.github` question above). The user picks. They must be names of check runs or commit-status contexts.
   - Empty-checks warning: when `mergeGate.enabled` is true and the effective required list is empty, warn, whatever `review.github` is. The effective list is `mergeGate.requiredChecks` without `devflow/review` while `review.github` is off, and `requiredChecks` as is when it is on. Say that the merge gate will refuse to merge (it changes nothing while the list is empty) and list the `name:` of each workflow in `.github/workflows/` as candidates for CI checks to add to `requiredChecks`.
   - `testing.e2eFramework`: set true only when the repo has an automated e2e/browser test setup that can hold committed e2e tests (a Playwright or Cypress config, a `tests/e2e` folder, and so on); otherwise false. Say which signal you used.
   - `worktree.setup`: commands that make a fresh git worktree ready to work in (dependencies, virtualenv, build). Propose them from the detected tooling (`make setup`, `npm ci`, a venv plus `pip install -r requirements.txt`, `bundle install`, and so on) and say where each came from; empty is fine. Keep `worktree.dir` at `.claude/worktrees` unless the user wants another place.
   - `dispatch.maxLanes`: how many background sessions `/devflow:dispatch` may run at once (default 3). Leave `dispatch.pluginDir` unset unless the plugin is loaded from a local directory.
   - Mention the newer keys with their defaults (`dispatch.ignoreHotspots`, `scan.ignore`, `verify.lock`, `notify`, `release`, `accept`, `labels.priority`, `labels.triage`, `nextTask.reviewerAgent`, `autopilot.*`) and ask only about `notify.push`; leave the others unset.
   - `format`: formatters the plugin runs after Claude edits a file (glob to command, `{file}` = the path). Propose one per detected formatter (`ruff format`, `black`, `prettier -w`, `gofmt -w`, ...) with the project's own binary path (e.g. `.venv/bin/ruff format {file}`), and say where each came from; none is fine. Globs are `fnmatch` patterns (no `{a,b}` braces: one entry per extension).
   - Mention `spec.testMatrix` (default on) and `spec.qaModel` (`opus` or `sonnet`, default `opus`) and ask whether to change them.
5. Prepare plain JSON (no comments) for `.claude/devflow.json` with `"devflowVersion"` set to the installed plugin version (`version` in `${CLAUDE_PLUGIN_ROOT}/.claude-plugin/plugin.json`), and prepare a copy of the schema for `.claude/devflow.schema.json` (the config's `$schema` is `./devflow.schema.json`). Write only what differs from the defaults: pipe the full config through `node "${CLAUDE_PLUGIN_ROOT}/bin/devflow-setup" minimal "${CLAUDE_SKILL_DIR}/templates/devflow.schema.json"` and use its output (required keys, `$schema` and `devflowVersion` always stay). If a config already exists, show the diff first and apply only after a yes; keys the project set explicitly stay, even when they equal a default.
6. Validate the proposed full config against the schema (all required keys present, types right, no unknown keys). Write it in step 5.

## 3. Check CLAUDE.md

The workflows rely on CLAUDE.md for: architecture and layer rules, conventions (commit format, language), how tests are written, and a "Never" list. List what is missing or vague. Offer to draft additions. Never edit CLAUDE.md without an explicit yes.

## 4. GitHub Actions and permissions

Ask separately for each (a separate yes each; copy only if the target is absent, otherwise show a diff):

Fetch the default branch and the configured base from the selected remote. Choose the install mode for new review and merge gate workflows (AskUserQuestion, one answer for both). For each installed workflow, read the deployed file on the remote default branch to identify its mode and CI triggers. If a workflow is absent there but installed on the remote base, use that copy to identify its settings. Preserve each installed workflow's settings unless the owner chooses to change them.

- **Reusable, pinned to a tag** (recommended): thin callers from `${CLAUDE_SKILL_DIR}/templates/github/callers/` that run the workflows of the devflow repository (`nhanle-agilityio/devflow/.github/workflows/devflow-review.yml` and `devflow-merge-gate.yml`) at the tag `v<plugin version>`; replace every `{{DEVFLOW_REF}}` with that tag. Upgrades then only move the tag, and no gate script is copied. Before proposing it, check that the tag exists on the devflow repository (`list_tags`); if it does not, say so and recommend copy mode. When the devflow repository is private, its owner must allow Actions access from this repository (devflow Settings > Actions > General > Access > "Accessible from repositories owned by the user"), and the gate needs a `DEVFLOW_READ_TOKEN` secret that can read devflow; a public devflow needs neither.
- **Copy** (fallback, works everywhere): full copies of the templates in `${CLAUDE_SKILL_DIR}/templates/github/workflows/` plus the gate script, as before.

Then propose each item separately for step 5. Show a diff if the target already exists:

- Review: reusable mode copies `callers/claude-code-review.yml`, copy mode `workflows/claude-code-review.yml`, to `.github/workflows/claude-code-review.yml`.
- Merge gate: reusable mode copies `callers/devflow-merge-gate.yml` to `.github/workflows/devflow-merge-gate.yml`; copy mode copies `workflows/devflow-merge-gate.yml` there and `${CLAUDE_SKILL_DIR}/templates/github/scripts/devflow-merge-gate.cjs` to `.github/scripts/devflow-merge-gate.cjs` (one yes for the pair). For a new install, fill the `workflow_run` `workflows:` list with the names of the project's CI workflows (the `name:` of each file in `.github/workflows/` that runs the checks) and include `"Claude Code Review"`.
- Prepare `${CLAUDE_SKILL_DIR}/templates/github/workflows/claude.yml` for `.github/workflows/claude.yml` (always a copy).

Tell the user the required setup for what was added:

- For review and mention workflows in either install mode, install the [Claude GitHub App](https://github.com/apps/claude) on the target repository and add the repository secret `CLAUDE_CODE_OAUTH_TOKEN`. Follow the [Claude Code Action setup guide](https://github.com/anthropics/claude-code-action/blob/main/docs/setup.md#manual-setup-direct-api).
- Merge gate: repository secret `DEVFLOW_GATE_TOKEN`, a fine-grained personal access token limited to this repository. Require Contents read/write, Pull requests read/write and Issues read/write even with `spec.autoReady` off. The gate reads linked issues on every enabled run. Actions write stays disabled. It needs no Checks or Commit statuses permission: the gate reads check runs and commit statuses with the workflow's own `GITHUB_TOKEN` (granted `checks: read` and `statuses: read` by the workflow), so no extra secret is needed either. The Actions `GITHUB_TOKEN` cannot be used: pushes and merges made with it do not trigger CI.
- Repository settings: enable "Allow merge commits" (stacked PRs need merge commits).
- The gate workflow must be on the repository's default branch for the CI, status and scheduled triggers. Both install modes evaluate the full queue every 15 minutes in addition to their event-driven runs. Merge the PR that adds the workflow before expecting it to act.
- The gate stays inert until `mergeGate.enabled` is true and logs only while `mergeGate.dryRun` is true.

Worktrees: the worktree directory (`worktree.dir`, default `.claude/worktrees/`) must not be committed. Show the diff that adds it to `.gitignore` and apply it only after a yes.

Background sessions: the sessions `/devflow:dispatch` and `/devflow:autopilot` start cannot answer permission prompts, so anything not allowed is refused and the run stalls. A plugin cannot grant permissions, so the project needs allow rules in `.claude/settings.json`. First find the GitHub MCP tool prefix, not by guessing: probe each connected GitHub MCP server for the authenticated user (`get_me`). If one answers, use its tool prefix (e.g. `mcp__github__*`). If several answer, ask the user which server to use. If none answers (an auth error counts as not answering), stop and tell the user to connect a GitHub MCP server; do not write an allow list. A GitHub MCP prefix already in the allow list other than the chosen one is replaced, and the replacement shows in the diff before writing. Then generate the rules from the config: `node "${CLAUDE_PLUGIN_ROOT}/bin/devflow-setup" allow --github-mcp '<the tool prefix of the server that answered the probe>' < .claude/devflow.json` (use the proposed config as stdin before preparing the files in step 5). The output has rules for the plugin helpers `devflow-run`, `devflow-lanes`, `devflow-autopilot`, `devflow-digest`, `devflow-gh`, `devflow-scan` and `devflow-review`, the lane-session rule `Bash(claude --bg --name devflow-lane-*)` (with `--plugin-dir <dir>` after `--bg` when `dispatch.pluginDir` is set), `Bash(claude --version)` and `Bash(claude agents --json:*)`, the git commands the workflows use, `git push` to the configured remote, each `checks[].run`, `verify.devServer.run` and `worktree.setup` command, `curl` for `http` verify, the browser tool's MCP tools and the GitHub MCP tools. Merge them with the existing `allow` list, show the result as a diff and write only after a yes. The rules are specific prefixes: never a bare interpreter, shell or runner (`python3`, `node`, `bash`, `npx`, `uv`, `env`, `sudo`, ...); runners keep their flags and tool (`Bash(python3 -m pytest:*)`, `Bash(node --test:*)`), and `curl` is scoped to the dev server origin. Commands with no safe specific prefix (`bash -c "..."`, `env FOO=1 ...`, `python3 -c ...`) come back in `manual`: list them and tell the user to allow them by hand if they want to.

Write no `deny` rules: the plugin guard hook already blocks merging PRs, force pushes, pushes to protected branches, destructive git commands, `--no-verify`, MCP writes to protected branches and `git add -A`. Leave existing deny rules alone; `/devflow:doctor` lists the ones the guard covers as removable.

## 5. Prepare the changes

Refresh both target branches from the selected remote. Show the diff for each target against its refreshed remote ref and prepare the accepted changes in separate local worktrees on topic branches from those refs. Present each path, exact target branch and the owner’s next step.

- `<remote>/<defaultBranch>`: put the selected workflows here, the gate script in copy mode, and a bootstrap `.claude/devflow.json` containing only `{"baseBranch":"<baseBranch>"}` when the branches differ. Both the gate and the GitHub review use the bootstrap to find the project config.
- `<remote>/<baseBranch>`: put the full `.claude/devflow.json` and `.claude/devflow.schema.json` here, along with any accepted project settings and ignore rules.

When the branches match, prepare one change set with the full config and the selected workflows. On split branches, tell the owner to land the project config PR first, then the workflow PR on the default branch. Leave review, commit, push and PR creation to the owner on fresh init.

Deploy the byte-identical installed review workflow (`.github/workflows/claude-code-review.yml`, copy or reusable caller) on the default branch and `baseBranch`. After the default-branch workflow PR lands, have the owner promote that exact file to `baseBranch` and verify both deployed copies before running a sample review. The scheduled gate pass handles missed close events when the gate workflow is absent from `baseBranch`. [GitHub workflow triggers](https://docs.github.com/en/actions/concepts/workflows-and-actions/workflows#workflow-triggers)

## 6. Remind

Tell the user: the plugin hooks block merging PRs, pushing to protected branches (`baseBranch` plus `protectedBranches`), destructive git commands and `git add -A`; they also run the `format` commands after each edit and give every session the workflow rules. Project copies of those (a `block_git_add_all.py` hook, deny rules, a project `code-reviewer` agent) are no longer needed: `/devflow:doctor` lists them. GitHub MCP must be connected for the other workflows; run `/devflow:spec <idea>` next.

Do not commit or push anything.

## Upgrade (`--upgrade`)

For a project that already ran init. Needs a clean working tree and `.claude/devflow.json` (otherwise tell the user to run `/devflow:init` without the flag). Do not touch the project's other files.

1. Resolve the repository's actual default branch as in step 1. Use the configured remote and `baseBranch` from the existing project config (a bootstrap checkout can supply `baseBranch`; use the GitHub remote discovered in step 1), fetch both target branches and read the full config from `<remote>/<baseBranch>`. Use that config's `devflowVersion` (missing means unknown) and the installed plugin version (`version` in `${CLAUDE_PLUGIN_ROOT}/.claude-plugin/plugin.json`).
2. Compare deployed files against the proposed templates using the refs in step 5, including the bootstrap on split branches. Inspect workflows and the gate script at `<remote>/<defaultBranch>` and the config and schema at `<remote>/<baseBranch>`. When a default-branch workflow is absent but installed on the base, use that copy to recover its install settings and propose deploying it to the default branch. Skip workflows the project never installed. For a reusable caller (`uses: nhanle-agilityio/devflow/.github/workflows/...@<tag>`), compare it with the caller template rendered at the new tag after checking the tag exists. By default keep the project's install mode and offer a switch as a separate item.
3. List the config keys present in the template but missing in the project's config, with their defaults. Do not add keys whose default is fine unless the user asks for them to be written; init writes only non-default keys, so a missing key is normal. Also list keys whose value now equals the default as removable (`devflow-setup minimal`), changed only after a yes.
4. Show the plan: the version change, the drifted files, the missing keys, and one more item when the project has `.github/workflows/claude-code-review.yml` and `review.github` is not set: offer `review.github: true` (turns the GitHub review on; the default stays `false`, with the trade-off from init). Write `review.github: true` only after a yes; on a no or no answer leave the key unset. Also apply the empty-checks warning from step 2.4 to the existing config. For each drifted file show the diff and ask per file (we cannot tell whether the project edited it after install, so always show the diff); a file the user declines is left as it is. The merge gate workflow's `workflow_run` `workflows:` list was filled in by init: keep the project's list when copying that file.
   For background review retries, regenerate the project allow list with `devflow-setup allow` using the authenticated GitHub MCP prefix, as in step 4 of fresh init, and the proposed upgraded config. Include the `.claude/settings.json` diff in the plan, including the current plugin's `devflow-review` helper rule. Merge the generated changes into the existing allow list and ask before applying them.
5. After confirmation, prepare the changes by target as in step 5 above. Create `chore/devflow-upgrade-<version>` from `<remote>/<baseBranch>`. Update the full config's `devflowVersion` and accepted keys and validate it against the updated schema. Write the approved allow-list changes to `.claude/settings.json`. If the refs differ, create `chore/devflow-upgrade-<version>-workflows` from `<remote>/<defaultBranch>` for the accepted workflow changes, the copy-mode gate script and the bootstrap. If a required bootstrap change is declined, defer the dependent workflow changes. When switching modes, remove the managed copied script on the default branch only if the owner accepts that diff.
6. For each change set with changes, commit `chore(devflow): upgrade templates to devflow <version>` (stage by name, no attribution trailer), push the topic branch normally, and open a PR against its corresponding target via GitHub MCP, labelled `labels.devflow` and `labels.riskHigh` for human merge. Use one PR when the branches match. For split branches open the project config PR first, link it from the default-branch PR, and tell the owner to land it first. If a PR creation fails, print the compare link for that set (`https://github.com/<owner>/<repo>/compare/<target>...<topic>?expand=1`) and retain the same merge order. Exclude empty change sets.
   Deploy the byte-identical review workflow (copy or reusable caller) to the default branch first and then to `baseBranch` as in step 5. Verify both landed files before triggering reviews.
7. Remind the owner where the workflow is deployed and how to deploy the review workflow on split branches as described in step 5. Recheck the required PAT permissions in step 4 and ask the owner to restart active Autopilot loops after updating the plugin. For the review and mention workflows, remind the owner to install the Claude GitHub App on the target repository and add the repository secret `CLAUDE_CODE_OAUTH_TOKEN`. For the v3.6.0 upgrade, reusable callers pin `v3.6.0` once that tag exists, and copy installs refresh the review workflow and gate script. After the upgrade is deployed, trigger a fresh review on each open PR with a legacy status by closing and reopening it or normally pushing a new commit to its existing branch. Run `/devflow:doctor` to verify setup. Remind the user that the upgraded gate workflow acts once it reaches the default branch. The 15-minute pass comes from the upgraded caller in reusable mode, which also advances the reusable pin. Copy mode gets the schedule and gate logic from the updated workflow and script. Existing secrets and settings still apply.

Never merge the PR, never push to the base branch, never force push.
