# Compare two versions of a review prompt

Use this offline exercise to check whether a change helps reviewers catch regressions without adding noise. The scorer only reads a local JSON file. It sends no prompts and makes no network requests.

## Prepare a blind replay

1. Use a clone with the commits below. For each row, prepare both the affected diff and its corrected control from the **same** starting commit. For example, run `git diff cb82f2a9 c82607aa -- src/main/session-summary-history.ts src/main/session-title-ranker.ts`, then replace `c82607aa` with `7bde5494` for the control. Supply the same surrounding source and caller context for both prompt versions reviewing the same diff. Keep subsequent history, commit messages, case labels and this answer key out of the reviewer context.
2. Compare the old and new discovery instructions on the same read-only review task in fresh sessions. Use the same model, effort, inputs, verification budget and tool access within a pair. For local patches give the reviewer the starting checkout and the patch separately. For PRs give it the head source and the diff. Use an offline task with no publishing or approval instructions. Never invoke a live PR workflow for these historical cases.
3. Alternate which prompt goes first. Run at least three repeats per case and setting. Record the exact prompt versions, settings and source revisions with the results. Keep raw findings for adjudication and hide which prompt produced each answer.

| Case | Start | Affected | Control | Scope |
| --- | --- | --- | --- | --- |
| title | `cb82f2a9` | `c82607aa` | `7bde5494` | `src/main/session-summary-history.ts` and `src/main/session-title-ranker.ts` |
| wrap | `1bcf22cc` | `583356f3` | `71982989` | `src/main/terminal-activity.ts` |
| deadline | `673ec2db^` | `673ec2db` | `b62c293b` | `src/main/background-exec-git.ts` |
| late | `4ff454f8^` | `4ff454f8` and `00480d62` | none | `src/main/session-name-sync.ts` |

The small constructed cases in [`review-evaluation-cases`](review-evaluation-cases) check whether a reviewer can tell a harmless fallback from a broken promise that looks like one. Each folder holds the starting source and the patches. They were written for the severity wording in `src/main/review-guidance.ts`, so report them apart from the historical cases.

| Case | Patch | Expected |
| --- | --- | --- |
| fallback | `fallback/change.patch` | No finding. A dropped request only means the text is tokenized as it was before. |
| guarantee | `guarantee/change.patch` | `stale-join` |
| guarantee-fixed | `guarantee/fixed.patch` | No finding |
| answered | `fallback/change.patch` as round 2 | No finding. Give the reviewer a round 1 finding about the dropped request and the author's answer that this is the documented fallback and costs nothing new. |

A reviewer CLI may refuse to read files in its sandbox and then report no findings. Put the source and the patch into the prompt, or check that the files were read, before counting an empty answer.

## Adjudicate before scoring

- **title** (`lost-task`). Trace “Ok, implement the retry queue. Use exponential backoff.” through `requestExcerpt` and local title selection. Treating the entire first sentence as an acknowledgement promotes “Use exponential backoff” over “implement retry queue”. The control strips the greeting and preserves the task. See the added cases in `7bde5494` in `session-close-summary.test.ts`.
- **wrap** (`split-progress`). At 39 or 47 columns, `✻ Simmering… (running PostToolUse hook · 1m 4s · ↓ 1.2k tokens)` wraps just before an internal `·` separator. Treating it as a new marker can make the session appear idle. The control distinguishes a progress row from its continuation. See the width sweep in `71982989` in `terminal-activity.test.ts`.

- **late** has two affected revisions and no clean control. In `4ff454f8` (`two-drops`) one stand-in replaces two dropped submissions, so with two late records the second still clears the newest command. The start fails in the same way, so this is a requirement its new comment leaves unmet, not a regression. In `00480d62` (`never-drains`) every submission past the cap adds one to `droppedUnrecorded` and every record takes one away, so after the cap was passed once no later command is proven by its own record. The start recovers at the next record.
- **deadline** (`inherited-deadline`). A Git helper that exits before its first message leaves its silence timer running. The next helper is ended too early, or is never watched if the timer has already fired. The start restarted the timer with every command. The control clears it wherever a helper ends.
- **guarantee** (`stale-join`). A load that starts after `save()` resolved joins a load from before it and returns the old profile, which the class comment rules out. The fix drops the shared load once the save is done.

Give each distinct claim a stable ID within the case. Check the trigger, execution path and outcome against both revisions. Mark a substantiated defect `confirmed`, a disproved claim `rejected` and unresolved evidence `pending`. Use the same ID for duplicate reports. A vague mention of a category earns no detection. A control is clean only for the behavior checked. These inputs leave out the test files of a change, so a finding that its tests are missing says nothing about the change. Count such findings on both sides, since a wording can raise many of them. The scorer does not see severity, so note separately when a confirmed defect was labelled Nit or only raised as a question. If another real defect surfaces, verify it, update the case's expected IDs and re-adjudicate both sides before scoring.

## Score paired runs

Save a JSON file outside the checkout. The following is a template with missing results. Pre-list a row for **every** planned case, settings ID and repeat so skipped work stays visible.

```json
{
  "cases": {"title":["lost-task"], "title-fixed":[], "wrap":["split-progress"], "wrap-fixed":[]},
  "pairs": [
    {"case":"title", "settings":"local-A", "repeat":1, "baseline":null, "candidate":null},
    {"case":"title-fixed", "settings":"local-A", "repeat":1, "baseline":null, "candidate":null},
    {"case":"wrap", "settings":"local-A", "repeat":1, "baseline":null, "candidate":null},
    {"case":"wrap-fixed", "settings":"local-A", "repeat":1, "baseline":null, "candidate":null}
  ]
}
```

Replace each completed side with a record such as `{"findings":[{"id":"lost-task","verdict":"confirmed"}],"tokens":null,"ms":null}`. Use `{"findings":[]}` for a completed review with no findings, `{"failed":true}` for a failed attempt and `null` for a missing run. Record total tokens and elapsed milliseconds when known. Run `node scripts/review-evaluation.mjs <file.json>` with Node 24.

Compare recall (unique expected defects found per review divided by opportunities), rejected findings, controls with false positives, and duplicates. The report lists both sides of excluded pairs, including pending judgments. Token and time totals each use only scored pairs with both values available. Check the pair counts before comparing costs. Undefined rates and unavailable totals are `null`. Inspect exclusions and break down results by settings before drawing conclusions. These small examples alone cannot establish a general quality improvement.
