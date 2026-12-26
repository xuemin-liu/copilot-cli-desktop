/** Shared by patch reviewers and PR reviewers. Keep the standalone review-pr skill in sync. */
export const REVIEW_DISCOVERY = 'Trace the intended change through affected callers with realistic inputs, including relevant failure, cleanup and compatibility paths. Check guards, contracts and existing tests to try to disprove each candidate. Show what the change introduced, exposed or worsened. For a test gap, name the input, expected behavior and regression the test would catch.'

export const REGRESSION_ATTRIBUTION = 'Use the merge base and branch history to attribute regressions. A passing base tip and failing PR head can reflect a fix made only on the base branch. State whether the merged result was actually tested.'
