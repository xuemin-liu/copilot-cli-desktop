# Maintainer checklist

**Before merging**, check the exact revision and the [release policy](README.md#releases).
Even a documentation change can ship. If the candidate needs manual verification,
[hold publication](docs/release-recovery.md#stop-publication) first.

## What a green build covers

The change author checks the affected workflows. The maintainer verifies CI and handles
regressions. The release owner records the candidate, platform results and decision to
publish or hold. One person can fill all three roles.

| When | Checks and limits |
| --- | --- |
| Every change | [CI](.github/workflows/ci.yml) uses the push for same-repository branches and the pull request for forks. All seven build and unit-test jobs (three Windows, two Linux, two macOS) must pass for automatic tagging. Check branch rules separately for merge enforcement. |
| Once per OS in CI | Type checking includes import, IPC and style checks. Script tests and native file-tab clipboard tests run on each OS. macOS and Linux also build and audit unsigned packages. |
| Optional CI trials | Windows terminal links and Linux parallel GUI sessions with a pinned Copilot CLI can fail without failing the job. Check the [pilot reports](#gui-pilot-reports). |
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
`success` or `failure`. Exclude PRs, forks and manual runs. List skips, cancellations,
missing evidence and rerun recoveries separately. Restart the window when the
check or its CLI pin changes. Investigate unexplained gaps or false failures and
verify a deliberate failure before promotion. Keep Linux advisory while setup
depends on live package installs.

## Respond to failures

- For data loss, a broken installer or update, or a severe regression, the release owner
  [stops publication immediately](docs/release-recovery.md). Preserve the first failure.
- The author or maintainer investigates a red main within one working day. Pause related
  merges after two consecutive failures with the same suspected cause. Reproduce on the
  affected OS and verify a fix or revert before resuming. A passing retry alone leaves
  the cause open.
- Give any quarantined check an owner, a reproducer and a review date within seven days.
  Require equivalent manual evidence or keep the release on hold.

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
