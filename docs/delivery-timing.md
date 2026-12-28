# Measuring issue delivery time

This pilot is off by default. It changes no review rules, permissions, scheduling, timeouts, build limits or required checks. A missing measurement never blocks delivery. Timing records cannot authorize a post, approval, merge or cleanup.

## Collect an authorized sample

Use a separate study workspace with the operator's consent. Set `COPILOT_DESKTOP_DELIVERY_TIMING=1` **before launching Desktop**. Opt in separately in the author process if necessary, especially in Linux. Clear the flag and restart to stop collection. Do not enable it for an ongoing assignment or replay author prompts.

Desktop records preview creation and the instant of worker dispatch immediately before the CLI receives its prompt, only after a successful launch. The primary interval ends at the forge's `merged_at`. Queue time runs from preview creation to dispatch. The timestamp of issue closure, PR creation, last message, tab idleness or removal cannot substitute for either endpoint.

Desktop associates the original automated conversation with its randomly named launch worktree. It records admitted plan and PR groups, capacity refusals, observed and requested commit IDs, lagging PR metadata when available, rounds, retry or revision change reasons, settlements, obsolete rounds and teardown completion. It stops following a tab taken over by a later conversation. Group teardown completion is an upper bound on the last slot release. It includes cleanup and can occur later than individual seats becoming free. For multiple rounds with retained seats, measure the final settlement to release. Reserve each reviewer independently and keep the entire configured group.

Both stores are local. Desktop writes `delivery-timing/delivery-desktop.jsonl` under its user data directory. The author helper writes `delivery-author.jsonl` in `COPILOT_DESKTOP_PR_STATE` and labels every record as self-reported. In WSL this is Linux-local temporary state. Retain authorized records there before ending the session. Never transfer credentials or copy the rest of the directory. Each file stops accepting events at 2 MiB. Records include timestamps, an opaque key derived from the generated worktree name, PR number, commit IDs, counters and fixed categories. They omit paths, prompts, free text, reviewer credentials and raw errors. Treat keys and commits as linkable local data. Archive or remove only these two pilot files when the operator is done. Full stores, interruptions, invalid events and late writes can leave gaps.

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
- Capacity waits begin on the first refusal and end on admission for that delivery and stage or PR. Repeated refusals do not reset the clock. Abandoned waits with no admission remain incomplete. Release delay is separate from waiting for admission.
- Each stage and the measured total use the union of paired time intervals. Never sum overlapping stage totals to estimate delivery time. Later conversations and cleanup are outside the merge interval.
- Investigate Git deadlines (#835) and simultaneous local builds, Electron and WSL runs (#838) separately. Capture their attempt outcomes and load. Only after demonstrating contention, compare isolated limits against the same baseline. No scheduler or capacity changes are in this pilot. Revert any experimental tuning that adds timeouts or loses throughput without a measurable latency gain.

## Offline base-only re-review experiment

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
