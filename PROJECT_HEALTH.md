# Maintainer checklist

Start with the [offline report](#offline-health-report), then [select checks](#selecting-checks) for the affected workflows.

**Before merging**, check the exact revision and the [release policy](README.md#releases).
Everything on main ships with the next daily release. If the candidate needs manual verification,
[hold publication](docs/release-recovery.md#stop-publication) first.

## What a green build covers

The change author checks the affected workflows. The maintainer verifies CI and handles
regressions. The release owner records the candidate, platform results and decision to
publish or hold. One person can fill all three roles.

| When | Checks and limits |
| --- | --- |
| Every change | [CI](.github/workflows/ci.yml) uses the push for same-repository branches and the pull request for forks. All seven build and unit-test jobs (three Windows, two Linux, two macOS) must pass on the commit before a merge to main and again before the daily release. Branch protection names each job, so change its required checks together with the CI matrix. |
| Once per OS in CI | Type checking includes import, IPC and style checks. Script tests and native file-tab clipboard tests run on each OS. macOS and Linux also build and audit unsigned packages. |
| Optional CI trials | Windows terminal links and Linux parallel GUI sessions with a pinned Copilot CLI can fail without failing the job. Check the [pilot reports](#gui-pilot-reports). |
| Every day | [Daily checks](#daily-checks) audit all packages and run the real app on Windows, Linux and in WSL. They are separate from CI. A red run blocks no merge and no release. |
| Packaged launch trial | After packaging, read the final macOS and Linux job summaries for the [launch result](#packaged-launch). This check can fail while the job stays green. |
| Windows release build | Tags, changes to the Windows release workflow on a PR and manual build checks exercise Windows packaging and packaged startup. `smoke` checks a short CLI launch and shutdown when available. It can use `gh copilot`. `cli:smoke` checks for a controller state entry and skips direct CLI discovery if present. Neither requires an interactive prompt. |
| Affected changes | Verify session start, resume, independent fork, restart and stop, paste and focus across pop-outs, crash recovery, migration and worktree cleanup as applicable. Use a disposable workspace, a registered WSL distribution for Linux sessions on Windows, and actual packaged launch on macOS and Linux. Record untested combinations. |

Use the [development commands](README.md#development) and [script list](package.json).
For example, run `corepack pnpm migration:smoke` for a synthetic transfer and
`corepack pnpm window-recovery:check` for renderer recovery. Treat unclassified checks as
manual. Record the commit, OS, CLI version, result and evidence link. Distinguish failed,
skipped and unavailable checks. Only an executed pass satisfies a release requirement.

For terminal changes, run `corepack pnpm smoke --require-cli` with a direct Copilot CLI or npm shim.
It requires an empty idle prompt and verified shutdown under Node in a disposable profile. Test the
packaged Windows helper separately. The controller lifecycle runs in `cli-commands.test.ts` against a
local fixture. `cli:smoke` neither starts a controller nor checks its liveness.

## Check the revision before merging

Look for **CI summary** on the push for a same-repository branch, or the pull
request for a fork. Manual and daily runs also get this summary. It checks all seven test
jobs for that run, attempt and head. A failed summary can turn CI red even if all
seven jobs passed, for example when the [jobs API](https://docs.github.com/en/rest/actions/workflow-jobs#list-jobs-for-a-workflow-run-attempt)
is unavailable. Inspect the jobs before retrying. Automatic tagging still depends
directly on the test matrix. A red summary alone will not stop a release.

For a same-repository PR, also read **Merge lockfile check**. It checks the merged
package inputs with the pinned pnpm. A cold runner needs registry metadata even
though the check installs no dependencies. The job reports the actual base, PR head
and merge commit. A [PR event](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#pull_request)
can predate new commits on the base branch. Even a rerun can see a stale merge ref.

Before merging, fetch the current base and head. Match the head and compare the
reported base with the live base. If the base moved, compare `package.json`,
`pnpm-lock.yaml`, `pnpm-workspace.yaml` and `patches/` between those two bases.
If any changed or the result is uncertain, verify the current combination again.
A fresh run showing the right parents works. For a local check of a trusted change,
set `base` and `head` to the two verified commit IDs and run in Bash from the
repository root with Git, tar, Node 24 and Corepack available.

```bash
(
  set -euo pipefail
  tree=$(git merge-tree --write-tree "$base" "$head")
  scratch=$(mktemp -d)
  echo "Checking $tree in $scratch"
  git archive "$tree" -- package.json pnpm-lock.yaml pnpm-workspace.yaml patches | tar -x -C "$scratch"
  cd "$scratch"
  corepack pnpm install --lockfile-only --frozen-lockfile --ignore-scripts
)
```

Resolve any conflict or failed check before merging. Remove the temporary copy
afterward. Recheck the live refs before submitting the merge.

## Packaged launch

Check the commit, runner architecture, package path and raw step result. A missing
executable, timeout or skipped launch gives no evidence of a working package. On
macOS the pilot inventories both apps and verifies each Electron framework signature.
Flipping Electron fuses changes signed code. The build renews the local ad hoc
signature before archiving. The pilot verifies both extracted ZIPs on the Mac runner.
The inventory looks for the host's koffi files. Only a launch on matching hardware
exercises the native terminal. An Apple Silicon pass leaves Intel launch untested.
The check does not establish Developer ID signing, notarization or Gatekeeper acceptance.

Ubuntu runners can restrict user namespaces in the unpacked build. Only when
Chromium explicitly aborts for lack of a sandbox does the Linux CI pilot retry
with the sandbox disabled for that test process. The summary flags this case.
Verify the installed sandbox separately on a supported Linux desktop.

After building locally, run `node dist/scripts/package-smoke.js` against the default
unpacked app or pass its executable path. Windows packaging requires this check. Two
launches on a disposable profile must exercise the PTY, load the renderer, exit zero
and preserve the usage sample, migrated settings and original backup. Unix runs
`/usr/bin/tty` in the packaged terminal. The smoke process calls `app.exit(0)`, which
skips normal quit handlers. On Windows a leftover child may outlive its parent and
keep the profile locked. A drain timeout fails the check.

Only for older packages without a PTY marker, pass `<executable> --legacy`. This
waives the marker and leaves PTY success unverified. For cross-version behavior,
use the [recovery rehearsal](docs/release-recovery.md#rehearse-without-publishing).

## GUI pilot reports

Open the final Windows or Linux job summary or download
`gui-pilot-<OS>-<run ID>-<attempt>` from the CI run within 21 days. Read the
[step outcome](https://docs.github.com/en/actions/reference/workflows-and-actions/contexts#steps-context)
in `gui-pilot.json`. A failure can be setup, the check or a timeout. Consult the
step log to distinguish them. Duration includes setup and can be unavailable.
The CLI version is the required pin. A missing report is a gap, even on a green job.

For each pilot, observe at least **14 days and 20 executed main pushes** before
considering promotion. Count distinct CI run IDs on attempt one with outcome
`success` or `failure`. Exclude PRs, forks, manual runs and the daily release run. List skips, cancellations,
missing evidence and rerun recoveries separately. Restart the window when the
check or its CLI pin changes. Investigate unexplained gaps or false failures and
verify a deliberate failure before promotion. Keep Linux advisory while setup
depends on live package installs.

## Daily checks

[app-checks.yml](.github/workflows/app-checks.yml) runs every day at 09:23 UTC, about three hours
before the daily release, and on demand from the Actions page. It uses no account, no secret and
no paid call. A push that changes the workflow or its runner also starts it.

| Job | What it covers |
| --- | --- |
| `audit` | `pnpm audit` for every package in the lockfile, development packages included |
| `app` | The checks listed in [app-checks.mjs](scripts/app-checks.mjs), on Windows and on Linux under X11 |
| `wsl` | Sessions and side chats of the Windows app in a new Ubuntu distribution |

Reading a red run:

- The summary has one line per check. The runner goes on after a failure, so one run shows all of
  them. Screenshots are kept for seven days.
- A failed `audit` names an advisory, or could not reach the registry. Rerun the second kind. For an
  advisory without a fixed version, record why it does or does not affect the app. Do not silence the job.
- A failure in the setup steps of `wsl` says nothing about the app.
- Do the same as for a [red main](#respond-to-failures). A failure on two days in a row is not a flake.
- GitHub can start a scheduled run late, and it stops the schedule after 60 days without a commit.

To run the same checks here, one at a time and with windows opening on the screen:

```sh
corepack pnpm app:checks
corepack pnpm app:checks --wsl Ubuntu
```

Each check gets a private Copilot home without any sign-in. A missing Copilot CLI is a failure, not a
skip. When a new check needs no sign-in and passes three times on a system, add it to the list. Two
are listed for Windows only. Migration is offered only there. `sidebar-projects-check` measures text
and fails with the wide fallback font of the Linux runner.

These scripts stay manual:

| Script | Why |
| --- | --- |
| `auto-cli-check` | Reads the real limits of signed-in CLIs |
| `switch-recall-check` | Uses signed-in CLIs and model quota |
| `local-review-copilot-real-check` | Paid model calls. A person reads the evidence |
| `wsl-terminal-update-check` | Needs a distribution with interactive Bash set up |
| `pr-temp-reviewers-spike` | A finished experiment, kept for its measurements |

## Respond to failures

- For data loss, a broken installer or update, or a severe regression, the release owner
  [stops publication immediately](docs/release-recovery.md). Preserve the first failure.
- The author or maintainer investigates a red main within one working day. Pause related
  merges after two consecutive failures with the same suspected cause. Reproduce on the
  affected OS and verify a fix or revert before resuming. A passing retry alone leaves
  the cause open.
- Give any quarantined check an owner, a reproducer and a review date within seven days.
  Require equivalent manual evidence or keep the release on hold.

## Offline health report

Run from a trusted checkout with Node 24 and Git 2.30 or newer. Use the direct
command for an offline check, including before installing dependencies. Git
transports are disabled for the report. Older Git can try to fetch missing
objects in a partial clone, so a comparison that needs them can fail. Use a
complete local checkout for that comparison.

```sh
node scripts/health.mjs
node scripts/health.mjs --base HEAD
```

On a prepared checkout, `corepack pnpm health` and `corepack pnpm health --base HEAD`
run the same script. Corepack can download pnpm, and pnpm can install missing or
stale dependencies before starting a script. Use Node directly to avoid both.

- The report checks the [package scenarios](scripts/health.mjs) and their entry
  files, then runs just `check:imports` for import, IPC and style rules. A missing
  scenario or entry, unsupported check syntax, failed invariant or invalid explicit
  base exits nonzero. Review new script names manually and add them to a group.
- The default comparison uses the merge base of HEAD and local `origin/main`
  without fetching. A missing default base gives **comparison unavailable**.
  Supply a local revision with `--base` to compare directly. Use HEAD for just
  local changes, including in shallow checkouts. A new commit upstream will
  remain invisible until you update your local refs.
- Read the size notices as review prompts. Look for a reproducible bug or
  repeated conflicts before splitting a file. A new or growing file crossing
  1,500 lines, or a file already over that size growing by **more than 50 net
  lines**, gets a notice. Test files, suites, fixtures and check scripts are
  separate. Reports show at most ten paths per group.
- Git compares the base with the working files, including staged edits,
  unstaged edits and nonignored new paths. Later edits can cancel staged ones.
  Git infers renames by similarity. Copies, substantial rewrites and unstaged
  moves can look like new paths. The count includes tracked text changes and
  nonignored untracked paths. Git can list untouched binary files after a timestamp
  change, so tracked binary and large entries are unverified. Line counts
  cover source and tooling in `src/`, `scripts/` and `resources/pr-workflows/`,
  including CSS and Python. Vendor, generated and declaration files are excluded.
  Links, binary files, nested repositories and files over 1 MiB are skipped.

The command leaves the checkout and Git index alone. A style test uses temporary
files. The speed target is under ten seconds on a prepared checkout. CI runs the
report test once per OS through `test:scripts` and logs its time. There is no
timing gate. Builds, `myterminal:check`, live application tests, remote CI and
publication remain separate.

## Selecting checks

Use the report to check the inventory, then run the affected scenarios separately.
On December 30, 2026, [package.json](package.json) had 61 scenarios with 81 distinct
entry files. The count covers `smoke`, `:smoke`, `:check` and `wsl:*-check`.
Flags can select different cases in one file. The report traces compiled entries
back to source and checks the Vitest configuration. It does not follow imports
or enumerate every standalone script. In particular, package and CI helpers and
live reviews can run outside those 61 commands.

The change author owns targeted checks. Build first for desktop checks that
use `dist/` and omit a build. Use disposable profiles and workspaces. Keep
account use, live calls and billable checks opt-in. The links below identify
reference evidence or instructions. Collect fresh results for each revision.

| Workflow and tier | Who and when | Setup and expected result | Reference |
| --- | --- | --- | --- |
| Session lifecycle, targeted | Author on CLI changes | Direct CLI on each affected OS. Use `smoke --require-cli` for prompt and shutdown. Verify resume separately. Use `fork:smoke` with a local model for independent fork. | [Strict smoke](https://github.com/xuemin-liu/copilot-cli-desktop/pull/967), [fork and pop-out](https://github.com/xuemin-liu/copilot-cli-desktop/pull/961) |
| Crash recovery and migration, targeted | Author on window or storage changes | Display for `window-recovery:check` and `renderer-recovery:check`. Verify restored tabs and a decision after repeated failure. Use `migration:smoke` and `migration:check` to verify settings, usage and destination. | [Migration](https://github.com/xuemin-liu/copilot-cli-desktop/pull/959), [recovery instructions](docs/release-recovery.md) |
| Git and WSL, manual | Author on workspace changes | Check `git:check` and `wsl:worktree-check` on Windows with a registered distribution. Match the tab, shell and Git panel to the same worktree. `wsl:clone-check` needs network. `wsl:cli-invite-check` needs a Linux Claude Code or Codex and uses a stand-in model. Run `scripts/wsl-live-review-check.mjs` only with explicit approval for live use. | [Setup](README.md#development), [clone coverage](https://github.com/xuemin-liu/copilot-cli-desktop/pull/973) |
| Input and window focus, targeted and advisory | Author on UI changes, maintainer weekly | Run `paste:check` and `popout:check` with a display. Check the paste target, focus and terminal identity. Inspect Windows links and Linux parallel sessions via `gui-pilot-report.mjs`. | [Pilot reports](#gui-pilot-reports), [December 30 run](https://github.com/xuemin-liu/copilot-cli-desktop/actions/runs/52853752034) |
| Packaged launch, Windows required and Unix advisory in CI | Release owner on each candidate | Review `audit-package.ts` and `package-smoke.ts` results on matching hardware. Inspect `package-pilot.mjs` for macOS and Linux. Require separate evidence for an installed upgrade. | [Packaged launch](#packaged-launch), [upgrade exercise](docs/release-recovery.md#rehearse-without-publishing) |

## Weekly review

1. For completed main pushes in the window, count one CI run ID once. Show first-attempt
   and final passes over the same runs with known success or failure on both attempts.
   Report rerun recoveries, cancellations, missing results and skips separately.
2. Compare like CI layouts. Track p90 from run creation to the last required test job
   finishing on attempt one, plus total runner-minutes. Exclude release jobs.
3. Review failed updates, crash reports, CLI changes, dependency PRs and optional checks.
   Record at most three actions with evidence, an owner and a due date. Close prior
   actions with a link to the fix or test. Keep logs and private profile data out of reports.
4. Monthly, check Electron and native library compatibility, signing readiness, repeated
   failures and merge conflicts, old runbooks and unused worktrees with their owners.
