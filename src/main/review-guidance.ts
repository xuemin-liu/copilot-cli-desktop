/** Shared by patch reviewers and PR reviewers. Keep the standalone review-pr skill in sync. */
export const REVIEW_DISCOVERY = 'Trace the intended change through affected callers with realistic inputs, including relevant failure, cleanup and compatibility paths. Check guards, contracts and existing tests to try to disprove each candidate. Show what the change introduced, exposed or worsened. For a test gap, name the input, expected behavior and regression the test would catch.'

export const REGRESSION_ATTRIBUTION = 'Use the merge base and branch history to attribute regressions. A passing base tip and failing PR head can reflect a fix made only on the base branch. State whether the merged result was actually tested.'

/** What makes a point a finding, and what each label means. */
export const REVIEW_SEVERITY = 'Before requesting a change, name the concrete harm this change introduces, exposes or worsens, or the requirement it leaves unmet. For a race, give a reachable ordering, the broken outcome and the guarantee at stake, plus the prior outcome where the behavior already existed. An unchanged fallback within the stated contract, with no new harm, is not a finding. Judge severity by the harm and whether it is recoverable. Rarity alone does not dismiss a finding, but a narrow ordering with a small, recoverable effect is Non-blocking. Blocking means a demonstrated material defect or unmet requirement, including missing test coverage for risky changed behavior. Non-blocking means a justified improvement or defect with a concrete but limited impact. Nit means a small, objective cleanup. Leave out personal preferences. Raise suspected issues as unlabelled questions or limitations.'

/** For later rounds: an answered point needs something new, and a late defect is still reported. */
export const REPEATED_CLAIMS = 'Group examples by root cause and remedy. Before repeating a claim that was already answered, cite the earlier answer and the changed code, contract or evidence that invalidates it. Keep unresolved items visible. Report a newly discovered defect of this change even if its lines have not changed since your last review.'

/** Pull requests only. Meetings close by a vote instead. */
export const PR_APPROVAL_GATE = 'Severity sets priority. Every open finding holds approval, whatever its label, unless your instructions allow it to be deferred or carry it forward as an existing follow-up.'
