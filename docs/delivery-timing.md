# Measuring issue delivery time

Timing and [local check limits](#limit-local-checks) are separate pilots, both off by default. Recording time changes no review rules, permissions, scheduling, timeouts, build limits or required checks. A missing measurement never blocks delivery. Timing records cannot authorize a post, approval, merge or cleanup.

See the [December delivery measurements](delivery-results.md) for the GitHub baseline, what the local experiments established and which comparisons still need live data.

## Collect an authorized sample

Use a separate study workspace with the operator's consent. Set `COPILOT_DESKTOP_DELIVERY_TIMING=1` **before launching Desktop**. Opt in separately in the author process if necessary, especially in Linux. Clear the flag and restart to stop collection. Do not enable it for an ongoing assignment or replay author prompts.

Desktop records preview creation and the instant of worker dispatch immediately before the CLI receives its prompt, only after a successful launch. The primary interval ends at the forge's `merged_at`. Queue time runs from preview creation to dispatch. The timestamp of issue closure, PR creation, last message, tab idleness or removal cannot substitute for either endpoint.

Desktop associates the original automated conversation with its randomly named launch worktree. It records admitted plan and PR groups, capacity refusals, observed and requested commit IDs, lagging PR metadata when available, rounds, retry or revision change reasons, settlements, obsolete rounds and teardown completion. It stops following a tab taken over by a later conversation. Group teardown completion is an upper bound on the last slot release. It includes cleanup and can occur later than individual seats becoming free. For multiple rounds with retained seats, measure the final settlement to release. Reserve each reviewer independently and keep the entire configured group.

All stores are local. Desktop writes `delivery-timing/delivery-desktop.jsonl` under its user data directory. The author helper writes `delivery-author.jsonl` in `COPILOT_DESKTOP_PR_STATE`. Author observations, including optional `delivery-local.jsonl` records, are self-reported. In WSL this is Linux-local temporary state. Retain authorized records there before ending the session. Never transfer credentials or copy the rest of the directory. Each file stops accepting events at 2 MiB. Records include timestamps, an opaque key derived from the generated worktree name, PR number, commit IDs, counters and fixed categories. They omit paths, prompts, free text, reviewer credentials and raw errors. Treat keys and commits as linkable local data. Archive or remove only the study files when the operator is done. Full stores, interruptions, invalid events and late writes can leave gaps.

## Author observations

Use the installed `delivery-timing.mjs` in `COPILOT_DESKTOP_PR_TOOLS` on native, MCP and WSL launches. From the original worktree root run `node <helper> key` once. Keep this explicit run key through branch switches. Never derive it from a reviewer checkout or supply a prior run's key. Record each event in the original author session.

| Event | Arguments after `node <helper> <key>` |
| --- | --- |
| Implementation interval | `implement-start` and `implement-end` |
| Local check or CI interval | `check-start 1`, `check-end 1 passed`, `ci-start 1`, `ci-end 1 passed` |
| Merge | Pipe the confirmed PR fields to `merged <owner/repo> <number> <reviewed-head> <target-branch>` |
| Cleanup complete | `cleanup` |

Assign a distinct positive attempt number for each local check or CI attempt. Reuse it for the matching end. Count one CI attempt per required matrix for a pushed revision and each rerun, not each platform job. Use `passed`, `failed`, `cancelled` or `timeout` for the outcome. An optional final UTC ISO timestamp on a check or CI event records the actual start or end from the run history. CI can overlap review. Record any new implementation interval for review fixes.

After the normal merge checks and host confirmation, the GitHub input can be obtained with the following read-only query. Substitute the agreed repository and PR number.

```sh
gh api repos/OWNER/REPO/pulls/NUMBER --jq '{number,merged,merged_at,head:{sha:.head.sha,repo:{full_name:.head.repo.full_name}},base:{ref:.base.ref,repo:{full_name:.base.repo.full_name}}}'
```

The helper checks the exact PR number, repositories, head, target, merged flag and timestamp. Use a fresh read and independently verify self-reported records during analysis. Never accept an issue event as merge evidence. A missing or failed helper leaves an unknown interval. Keep following the delivery workflow.

## Limit local checks

Desktop starts the CLI. The CLI or operator chooses which commands to run. The installed
`local-check.mjs` helper queues **one participating command** across worktrees, repositories,
CLI homes and Desktop versions on the same machine under the same OS account. It never
reserves a reviewer or a delivery worker. Each session still runs and verifies its own checks
and provides a fresh verdict on the current head and base. All required CI still runs.

Use the installed helper from `COPILOT_DESKTOP_PR_TOOLS` in a native author session (shell
or MCP), a native reviewer allowed to run checks, or an interactive or author session in
Linux. WSL hidden reviewers have no shell. The Windows-side WSL integration commands use
the Windows pool. Each Linux distribution and each account has a separate pool. With a
build limit of three, Windows and two distributions could run nine builds on one host.
Direct shell commands, old or personal guides that don't use the helper, tools without
access to the private queue, other machines and remote CI are outside its control.

### Configure an experiment

Run `node "$COPILOT_DESKTOP_PR_TOOLS/local-check.mjs" status` in a POSIX shell or
`node "$env:COPILOT_DESKTOP_PR_TOOLS/local-check.mjs" status` in PowerShell. This shows
the environment, directory and settings without starting a check. The operator can create
`config.json` under `~/.copilot-desktop-local-checks` (`%USERPROFILE%\.copilot-desktop-local-checks`
on Windows). Use a private local home on native storage. Keep it outside the checkout and
off network shares, synced folders and Windows mounts in WSL. On Unix use mode 700 for
the directory and 600 for the file. Avoid links. Save a complete UTF-8 file by atomic
replacement, including when changing an experiment in progress.

```json
{ "enabled": true, "build": 3, "electron": 2, "wsl": 1, "waitMs": 300000 }
```

These are trial values. Try one or two WSL checks. All three caps must be positive integers.
`waitMs` limits time in the queue, from 1 to 3,600,000 ms. Omit it for five minutes.
For **off**, use `{"enabled":false}` or remove the config. Disabled launches create no queue.
New and waiting commands recheck the settings. Increases admit more work, decreases let
active work drain, and disabling releases waiters. Already unlimited commands stay outside
the count if you re-enable. Drain them before comparing settings. Malformed or unreadable
settings, unavailable storage, unknown schema and persistent lock errors produce an
unthrottled bypass warning on stderr. Exclude affected windows from a limits comparison.

### Run one operation

| Class | Capacity for the duration of one command |
| --- | --- |
| `build` | One build slot, for example a local compilation or bundle |
| `electron` | One Electron slot for a direct integration check |
| `wsl` | One WSL and one Electron slot together for a Windows-hosted WSL check |

Builds have their own first-in, first-out queue. Electron and WSL share one. An earlier
WSL waiter can hold back a later Electron check even with an idle Electron slot. This
prevents a stream of shorter checks starving WSL. A nested helper with a live outer
permit stays within that operation's budget and records no second sample. Start independent
operations separately. A wrapper counts an invocation, regardless of internal parallelism.

For this repository, install the locked dependencies first. In PowerShell the separate
build and check steps for a study might look like this.

```powershell
$check = Join-Path $env:COPILOT_DESKTOP_PR_TOOLS 'local-check.mjs'
node $check build -- npm run build
if ($LASTEXITCODE) { throw 'Build incomplete' }
node $check electron -- node scripts/review-meeting-e2e-check.mjs
if ($LASTEXITCODE) { throw 'Electron check incomplete' }
node $check wsl -- node scripts/wsl-workspace-check.mjs Rocky10
```

Choose only the relevant checks and replace `Rocky10` with a registered test distribution.
For a POSIX build, use `node "$COPILOT_DESKTOP_PR_TOOLS/local-check.mjs" build -- npm run build`.
Pass an executable and separate arguments after `--`. On Windows use `node`, a real
`.exe` or `npm` (Node runs its bundled `npm-cli.js`). For a package manager installed as
a shell shim, pass `node` and the absolute JS entry point. No shell syntax is evaluated.
On Windows the launcher relays console input and output through pipes so the supervisor
can survive a closed console long enough to stop the check. Use noninteractive checks.
Programs that detect a terminal may change colors or prompts when they see a pipe.
The helper filters Desktop control variables and common forge credential variables.
Use an already authorized, isolated validation environment.

Compound scripts such as `npm test`, `wsl:check` and `pr-workflows:check` include builds.
Split them into their constituent commands, preserving order, conditions and all required
steps. Never queue an entire session, a reviewer wait, a CI poll or unrelated AI work.
Follow the same job in the background. While queued it prints its position to stderr.
The review deadline keeps running. Exit 75 **with** `Command not started` means the
queue wait expired. The check has no result. Leave time for validation and disclosure.

The queue stores only tickets, classes, active state, slot numbers and random IDs.
SQLite releases a slot's exclusive lock on process death. The next admission removes
abandoned tickets. Leave the queue and slot files in place across restarts. The supervisor
observes launcher disconnect and attempts bounded process-tree cleanup before releasing.
Force-killing the supervisor, independently detached descendants or denying Windows
tree termination can leave work running. On an incomplete teardown, inspect the original
job before retrying. Never use a missing result as evidence of success.

### Measure participating author commands

For an authorized timing study only, add `--run <original-author-key>` before the separator
in baseline and candidate invocations. Explicitly mark `--retry` only for another attempt
of the same operation on the same revision after failure, timeout or cancellation. A new
round or different command is a new observation. Use `--timeout-exit N` only for a tool
with a known timeout exit code (1–255). The helper never sets a command runtime timeout.
Without timing opt-in and an explicit key, checks provide no delivery observations.
Do not attribute reviewer or unkeyed waits to a delivery.

Pass `delivery-local.jsonl` as an additional log to the updated reporter. Older reporters
can still use the original two files. `localChecks` reports per-class attempts, admission
modes, outcomes, waits and durations. Waits end at admission or a recorded cancellation
or timeout before launch. Incomplete pairs do not add zero durations. Retry and timeout
rates use observed attempts as denominator. Timeouts include queue timeouts and declared
tool timeouts. They also count toward the delivery's observed timeout rate. Keep these
waits separate from reviewer capacity (`phasesMs.wait`) and CI reruns. An invocation can
overlap other work. Do not add its time to the delivery elapsed time.

## Compare like tasks

Predeclare the study windows and definitions of small, medium and large tasks. Use the same measurement-only patch on the baseline. Do not infer historical worker starts from old PRs. Match project, reviewer count, agents, verification depth, platform, machine, dependencies and CI configuration. Alternate baseline and candidate runs. Repeat each size at one worker and at each multiple-worker count. Record actual concurrency and run unrelated load separately. Keep the queue, stopped deliveries and failed launches visible. Clock synchronization matters across Desktop, Linux and GitHub.

Use a local JSON manifest in this shape. Times are UTC epoch milliseconds. Each group covers a fixed window from inclusive `from` through exclusive `until`. Assign each planned launch key to one group only. Avoid carry-in tasks and include time for merges and cleanup.

```json
{
  "kind": "live",
  "groups": [
    { "variant": "baseline", "size": "small", "workers": 1,
      "from": 1800000000000, "until": 1800003600000,
      "keys": ["00000000000000000000000000000001"] }
  ]
}
```

Run `node scripts/report-delivery-timing.mjs study.json <desktop-log> <author-log> ...` locally. Compare the baseline and candidate rows by size and worker count. The test fixture in `src/main/delivery-timing.test.ts` is synthetic and demonstrates arithmetic only. No real improvement has been measured here.

- Read sample sizes with every median and nearest-rank p95. Missing pairs do not contribute zero durations. Duplicate worker starts or a merge that differs from the last observed PR and head invalidate the sample. Report incomplete workers and missing observations alongside completed samples.
- Throughput is observed merges per hour of the declared window. Observed timeout rate is workers with a recorded timeout divided by observed workers. It is a lower bound when data is missing. Compare CI reruns, obsolete rounds, stage coverage and incomplete waits as well.
- `workers` is the planned count. Within each group, `concurrency.peak` counts simultaneous deliveries from each worker's start up to but excluding its merge. A merge at another start does not overlap it. `windowMean` divides total completed worker time by the entire declared window, including idle time. These measures include time spent waiting for CI. `completed` counts paired intervals. `excluded` counts missing, invalid or unmerged runs. With exclusions, the observed figures are lower bounds for the group. With no pairs, peak and mean are `null`.
- For equal workloads, also compare `batch.mergesPerHour`. Its denominator is `spanMs` from the first start to the last merge, including gaps. `batch.meanWorkers` uses total worker time over this same span. The entire `batch` is `null` for an incomplete group or a zero span. For example, four ten-minute tasks in a one-hour window always give four merges per window hour. Sequential tasks without gaps give six per batch hour and four simultaneous tasks give 24.
- `mergedPrReviews` covers only starts for the merged PR during each completed delivery. `starts` includes rounds with an unknown starting reason (`unknownReason`). `baseOnly` counts explicit `base` starts. `baseOnlyActiveMs` measures each such round from start to settlement, adding time from each subsequent retry to the next settlement. Concurrent retries count once. Gaps after settlement are excluded. A missing round number or final settlement contributes to `incompleteBaseOnly` and supplies no duration. The existing `rounds`, `phasesMs.pr` and `incompleteWaits` still cover all observed PRs, including unmerged deliveries. No field measures how much time a different review would save.
- Capacity waits begin on the first refusal and end on admission for that delivery and stage or PR. Repeated refusals do not reset the clock. Abandoned waits with no admission remain incomplete. Release delay is separate from waiting for admission.
- Each stage and the measured total use the union of paired time intervals. Never sum overlapping stage totals to estimate delivery time. Later conversations and cleanup are outside the merge interval.
- Investigate Git deadlines (#835) and simultaneous local builds, Electron and WSL runs (#838) separately. Record host load and unrelated work. Compare limits off and on for matched cohorts. Below 20 samples the nearest-rank p95 is the maximum. Local command comparisons alone cannot establish a delivery improvement. The [live delivery study](https://github.com/xuemin-liu/copilot-cli-desktop/issues/824) must compare worker-to-merge median and p95, throughput, waits, timeout and retry rates at one and multiple workers before choosing any defaults. Revert experimental tuning that adds timeouts or loses throughput without a measurable latency gain.

## Offline base-only re-review experiment

Compare against both [current policies](delivery-results.md#when-only-the-target-advances). On the default path, retaining a completed review can avoid another round. Only a policy that would otherwise run a full review offers a chance to save reviewer time with a focused one.

Use synthetic or explicitly authorized historical changes in disposable, isolated checkouts with publishing and merging disabled. Compare full review against a second independent exercise on the same head with a new target tip. Keep different agents in separate sessions for both plan and review. Give each reviewer the exact old and new bases, unchanged head, prior coverage and findings. Require each reviewer to independently inspect the target delta, changed integration, callers, tests, conflicts and prior findings and give a fresh verdict naming both live commits. Never reuse an approval or another reviewer's analysis.

Include a disjoint target edit, a changed dependency or caller, a conflicting edit, a same-commit retarget and a changed head. Use full review whenever the head, branch identity or scope changes, integration is material, history is incomplete, checks fail, results disagree or any reviewer is uncertain. Compare missed findings, coverage, elapsed time and fallback frequency against the full-review control. A missed blocker or unverifiable coverage rules out adoption. The exercise cannot update production defaults or satisfy a live review gate.

Use the [paired review scorer](review-evaluation.md) with the full-review control as `baseline` and the base-only exercise as `candidate`. Treat each reviewer and configuration as separate `settings`. Alternate order, blind the adjudicator, and repeat each case at least three times. Include a clean control for each defect. Record a missing independent verdict or a verdict on the wrong pair as failed. Record the reason for each fallback and include its full cost in the candidate time.

| Synthetic replay | Expected decision |
| --- | --- |
| A target-only documentation edit in a different directory | Check integration and independently judge the exact new pair |
| A target-only edit changes a function called by the patch | Fall back to full review and test the changed contract |
| Both changes edit the same lines | Resolve the conflict before a full review |
| The target name changes at the same commit | Stop and verify the intended target before full review |
| A new source commit arrives during review | Settle the old round and review the new pair in full |
