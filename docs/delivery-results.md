# What the December delivery data shows

Keep the current settings. Median time for successful single-attempt CI runs fell from 24.4 to 11.1 minutes across the CI split. The mix of PRs also shifted toward smaller changes. These observations cannot isolate a worker-count effect. No matched live delivery study or blinded comparison of independent reviewers was available for [#824](https://github.com/xuemin-liu/copilot-cli-desktop/issues/824).

## PR open to merge

Of 131 PRs merged into `main` from December 28 through 30, 2026 UTC, 125 were same-repository PRs by non-bot accounts. Six were by bots. Count additions plus deletions, including generated files and lockfiles. The largest change, [#870](https://github.com/xuemin-liu/copilot-cli-desktop/pull/870), had 47,869 changed lines.

Each size cell gives **count / median / p95** in minutes from GitHub PR creation to merge. A dash means no observations. The p95 is the maximum for cells under 20. “Earlier” counts PRs opened before the row began, included at their full duration.

| Period ending at merge (UTC) | Earlier | Small, ≤100 lines | Medium, 101–500 | Large, >500 |
| --- | ---: | ---: | ---: | ---: |
| Dec 28 08:36:33 · [live branch checks](https://github.com/xuemin-liu/copilot-cli-desktop/pull/847) | 3 | 1 / 151.1 / 151.1 | 3 / 36.9 / 139.9 | 9 / 128.3 / 450.2 |
| Dec 28 09:12:04 · [Git deadlines](https://github.com/xuemin-liu/copilot-cli-desktop/pull/848) | 1 | — | — | 1 / 63.5 / 63.5 |
| Dec 28 14:04:57 · [review retention](https://github.com/xuemin-liu/copilot-cli-desktop/pull/865) | 1 | 1 / 86.7 / 86.7 | 1 / 54.6 / 54.6 | 6 / 85.2 / 489.4 |
| Dec 28 14:32:45 · [local limits pilot](https://github.com/xuemin-liu/copilot-cli-desktop/pull/863) | 1 | — | — | 1 / 114.2 / 114.2 |
| Dec 29 03:03:07 · [CI sharding](https://github.com/xuemin-liu/copilot-cli-desktop/pull/891) | 2 | 1 / 45.3 / 45.3 | 5 / 44.3 / 156.3 | 13 / 82.5 / 397.4 |
| End of Dec 30 | 3 | 30 / 13.2 / 33.5 | 34 / 21.7 / 95.3 | 19 / 31.9 / 192.2 |

Large changes accounted for 30 of 42 merges through the CI split and 19 of 83 afterwards. These boundaries mark changes on `main`. They do not establish which Desktop build or settings a worker used. This sample excludes unmerged work, including PRs still open at the cutoff. Its 125 merges in 72 hours measure repository activity only.

## Push CI

The [CI split](https://github.com/xuemin-liu/copilot-cli-desktop/pull/891) changed three platform jobs to seven shards. Later changes added [GUI pilot evidence](https://github.com/xuemin-liu/copilot-cli-desktop/pull/904), [packaged launch checks](https://github.com/xuemin-liu/copilot-cli-desktop/pull/972) and a [result check](https://github.com/xuemin-liu/copilot-cli-desktop/pull/974). Branches can pick up a workflow before or after its merge.

Count every push run of `ci.yml` created in the same periods, including bots, `main` and repeat pushes. Each push is a new run. A rerun adds an attempt to the same run. Failure and cancellation counts use the last attempt. The last column shows **count / median / p95** of minutes from run creation to last update for successful single-attempt runs only. It includes queueing and can include time after jobs finish.

| Through | Runs | Extra attempts | Failed | Cancelled | Single-attempt successes |
| --- | ---: | ---: | ---: | ---: | ---: |
| #847 | 53 | 0 | 7 | 0 | 46 / 23.5 / 29.9 |
| #848 | 4 | 0 | 1 | 1 | 2 / 22.6 / 23.9 |
| #865 | 41 | 1 | 2 | 0 | 38 / 24.9 / 40.7 |
| #863 | 1 | 0 | 0 | 0 | 1 / 25.5 / 25.5 |
| #891 | 67 | 2 | 7 | 0 | 58 / 24.4 / 27.3 |
| End of Dec 30 | 241 | 9 | 15 | 2 | 215 / 11.1 / 22.5 |

The 145 single-attempt successes through #891 had a median of 24.4 minutes and p95 of 32.1 minutes. The next 215 had a median of 11.1 and p95 of 22.5. All 407 runs finished, one after the cutoff. There were 419 attempts. Twelve runs succeeded on a second attempt. Among 292 jobs in the 47 first attempts that failed, were cancelled or were rerun, none had GitHub's `timed_out` conclusion. A test can time out inside a failed job. Local and reviewer timeout rates remain unknown.

### Reproduce the snapshot

Read all pages for `xuemin-liu/copilot-cli-desktop`. Use the half-open UTC window from `2026-12-28T00:00:00Z` to `2026-12-31T00:00:00Z`. End each intermediate row **including** the indicated merge second and start the next after it. Use the mean of the two middle values for an even sample and the value at one-based rank `ceil(0.95 × n)` for p95. Round once to the nearest tenth, ties up.

1. Use GitHub GraphQL search with `repo:xuemin-liu/copilot-cli-desktop is:pr is:merged base:main merged:2026-12-28..2026-12-30`. Keep `PullRequest` records with `isCrossRepository=false` and `author.__typename=User`. Group by `mergedAt` and size. Subtract `createdAt`. The merge commit IDs of all 131 results matched the first-parent history.
2. Use the REST endpoint `repos/xuemin-liu/copilot-cli-desktop/actions/workflows/ci.yml/runs?event=push&created=2026-12-28..2026-12-30&per_page=100`. Group unique IDs by `created_at`, sum `run_attempt - 1`, and use `updated_at - created_at` when `conclusion=success` and `run_attempt=1`. For other runs inspect `actions/runs/{id}/attempts/1/jobs`. Later reruns and GitHub retention can change available results.

## When only the target advances

The [clean-merge test](../src/main/pr-review-retention.test.ts) adds a caller of `delayMs` on a PR branch. One target keeps the field and adds `seconds`. The other removes `delayMs`. Git merges both cleanly against the same PR head. The caller prints `1000` on the compatible merge and `undefined` on the other. A review restricted to overlapping files would miss this dependency.

| Policy | What happens after a clean advance |
| --- | --- |
| Retain a completed review (default) | Desktop rechecks branch identity, approvals, history, the exact merge and the forge. The new target commits receive no independent review on this path. |
| Require re-review (opt-in) | The entire group reviews the current pair. Use this baseline to measure potential savings from a focused review. |
| Focused re-review (experiment only) | Each reviewer would independently inspect the target changes, integration, callers, tests and prior findings. A disjoint documentation edit may qualify. A changed contract needs full review. This adds work compared with retaining a completed review. |

Resolve conflicts before reviewing the new head. Stop on a retarget even at the same SHA. A changed head needs fresh review. The [revision](../src/main/pr-review-revision.test.ts) and [lifecycle](../src/main/main-lifecycle-pr-reviews.suite.ts) tests exercise these safeguards. The fixture establishes a concrete risk. How often reviewers would catch it remains unknown. Keep focused review offline until the [paired exercise](delivery-timing.md#offline-base-only-re-review-experiment) measures missed defects and fallback costs with fresh independent verdicts.

## What remains to measure

PR timestamps omit work before opening. Overlapping PRs do not identify worker concurrency. There are no matched dispatch-to-merge samples here for either one or four workers. Queue time, reviewer waits and obsolete rounds also remain unknown.

For an [authorized live study](delivery-timing.md#compare-like-tasks), preassign equivalent tasks by expected size using the thresholds above. Record final sizes separately. Alternate one and four workers in equal batches with at least 20 planned deliveries per size and setting. Hold machine, platform, agent pair, verification depth, dependencies and CI fixed. Measure background load and actual overlap. Report missing starts and unmerged work, fixed-window and batch throughput, median and p95, waits, retries, timeouts and obsolete rounds.

- Test Git read/fetch deadlines of 10/120 versus 30/180 seconds separately. [#848](https://github.com/xuemin-liu/copilot-cli-desktop/pull/848) confirmed deadline handling with injected delays. Measure preflight refusals and queue time separately because these deadlines apply before dispatch.
- Only if contention is measurable, compare limits off against three builds, two Electron checks and one WSL check. [#863](https://github.com/xuemin-liu/copilot-cli-desktop/pull/863) measured 160 local build tasks. With four workers, the three-build cap reduced the median in both runs, but p95 and throughput changed direction between runs. Monitor per-class waits, retries, bypasses and queue timeouts.

Change one factor at a time. Avoid tuning on incomplete comparisons. Reject a change that misses a blocker, weakens verification, increases timeouts or loses throughput without a measurable latency benefit.
