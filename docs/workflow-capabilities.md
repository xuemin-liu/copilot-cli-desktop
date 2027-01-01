# Workflow capability evidence

Run `npm run workflow:check` from a checkout with dependencies and a locally installed Copilot CLI.
It builds Desktop, runs the binding/turn/input/replay regression fixtures, then invokes the real CLI with a disposable
profile and loopback model. It never uses a live model account or starts a production review meeting.
Results are saved under ignored `test-results/workflow-capabilities/result.json`; failure output is redacted.

Observed 2026-11-02 on Windows with CLI 1.0.105: the regression group and live A/B/B/A helper check passed.
The runner also executes the successful-restart lifecycle regression and the failed-setup/unload/close regressions as
separate checks. It verifies every expected TAP test name, rejecting zero-test or partially matched selections. A second
live check opens a fresh disposable conversation and verifies its binding, an idle and empty prompt, rejection of a typed
draft, and a multiline desktop nudge matched to the resulting root interaction and final answer.
No crash-safe consumption receipt was established. Automatic resubmission remains unsupported.

Observed 2027-01-01 on Windows with an isolated Copilot CLI 1.0.129 installed from npm (auto-update disabled): all
five checks passed, and `result.json` recorded `launchVersion: 1.0.129`, `recordedVersion: 1.0.129` and
`versionMatchesLaunchProbe: true`. The verified pin moved from 1.0.105 to 1.0.129; 1.0.106–1.0.128 remain blocked.
Later CLI releases, including 1.0.130 and 2.x, stay blocked until separately re-verified. The check now fails when the
live desktop-send session reports a different CLI version from the launcher probe.

| Capability | Evidence | Product policy |
| --- | --- | --- |
| Submitted human turn | Live `user.message` plus the existing turn reader | Historical replay cannot authorize new work |
| Managed session ownership | Process ancestry, root-session records and CLI locks | Unknown or multiple retained recipients block automatic input |
| Helper invocation | Real CLI A → B → B → A regression | The helper's session hint must pass ownership verification |
| Draft and picker protection | Session task/PTY regressions and separately selected restart/setup-failure/unload/close cases | Busy/draft/recent input waits; failed setup restores only the original healthy recipient; stopping cancels pending Enter and held keys |
| Turn boundaries and replay | Turn reader and permission monitor regressions | End of a turn is activity evidence, never task success |
| Desktop prompt correlation | Disposable PTY, exact nonce on a multiline prompt, and the subsequent root interaction and final answer | Typing waits for verified ownership and a quiet, idle, empty prompt |
| Running CLI version | Compare the launcher probe and the live root `session.start` version for a fresh disposable conversation | A reported mismatch blocks Keep going and scheduled prompts |
| Crash-time delivery receipt | No durable correlated consumption receipt established by these checks | Persist uncertain delivery and require reconciliation; do not resend automatically |

The result records the exact CLI version and platform. Passing it on one version/platform does not establish support
on another. Future workflow dispatch must require positive runtime binding and provenance evidence in addition to a
tested CLI version. Version parsing alone cannot grant permissions. These checks do not establish task-report helper support, a structured question API,
or safe automatic resubmission after a crash. Each requires its own implementation evidence before enabling it.

Automatic investigations use the installed version. Copilot PR follow-ups require the session to run
`WORKFLOW_CLI_VERSION` from `src/main/workflow-capabilities.ts`. Keep going and scheduled prompts use the launch probe for each
selected session and also check a live `session.start` version when the CLI supplies one. A `session.resume` event lacks
that version, and the old `session.start` of a resumed conversation describes its original launch.

On December 4, 2026, the Windows desktop-send check verified recipient binding, the input gate, and prompt correlation.
The launch probe returned 1.0.120, while the fresh session recorded 1.0.119. The evidence file records both versions and
whether they match. These automatic sends verify one CLI version at a time; the current verified version is 1.0.129. Enabling an unverified CLI through a runtime capability check would
require evidence tied to the running executable, including resumed sessions, in addition to the live recipient, input, and
turn checks.

This implements the repeatable evidence collection for Phase 0 of the [workflow plan](task-workflows-plan.md).
The result is a verification artifact, not a configuration file that enables automation.

The lifecycle fixtures cover successful restart, failed setup for Git context/task/command/rename input, close requested
during failed setup, a native switch during failed setup, and deliberately delayed unload/close stops. Restoration is
allowed only before any stop request, while the same process and native recipient remain live and idle. Once stopping
starts, pending input is discarded. These checks cannot establish consumption or a crash-time receipt.

## Task diagnostics

Tasks attempts tracking and structured reporting for every detected Copilot CLI version, including prereleases.
Manual tracking remains available for a known Copilot conversation without a version. Reporting requires a local,
shell-capable session, a verified binding and the current assignment. It never grants permission to send prompts.

If **Tasks** shows **Check tracking**, expand it to find the session. Check the conversation before recording an
outcome manually. Desktop flags unreadable live root `user.message` content, storage or capacity problems, and
failed helper binding, status or report requests. The bounded `logs/app.log` in Desktop's user data folder records
a reason code and the numeric CLI version when available. Task diagnostics omit prompts, reports and raw errors.
A successful new submission resets that conversation's warnings. A status lookup alone cannot clear a report failure.

Reports are optional. A CLI that stops emitting recognizable events or never invokes the helper may leave no
detectable error. An unchanged **working** outcome does not prove that the session is still running.
