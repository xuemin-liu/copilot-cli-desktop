/** How far a PR reviewer investigates a candidate defect. Independent of permissions and review tiers. */
export const PR_VERIFICATION_LABELS = { quick: 'Quick', verified: 'Verified', deep: 'Deep' } as const
export type PrVerificationMode = keyof typeof PR_VERIFICATION_LABELS
export const DEFAULT_PR_VERIFICATION: PrVerificationMode = 'verified'

export function isPrVerificationMode(value: unknown): value is PrVerificationMode {
  return typeof value === 'string' && Object.hasOwn(PR_VERIFICATION_LABELS, value)
}

export function prVerificationInstructions(mode: PrVerificationMode = DEFAULT_PR_VERIFICATION): string {
  const depth = mode === 'quick'
    ? 'Limit extra investigation to the diff, repository and concrete code paths. Skip optional execution and temporary tests.'
    : 'When eligible, run a focused check or write a temporary reproduction. For regression claims, run the same check with identical inputs on the exact base and PR head whenever feasible.'
      + (mode === 'deep'
        ? ' Also exercise relevant runtime, functional and integration paths and inspect logs. Broaden regression testing only when justified under the validation policy. Stop processes you started.'
        : '')
  return `${PR_VERIFICATION_LABELS[mode]} Review. ${depth} Keep all required validation, including eligible typecheck, build and relevant tests. This mode grants no permissions.
Before publishing, trace callers and actively try to disprove each candidate. Keep the leading severity label separate from evidence. For every correctness or regression finding, give Evidence (Test-confirmed by an automated test, Reproduced in execution, or Code-proven by a complete execution path when execution is impractical), verification method, base and PR results or limits, expected vs actual behavior and root cause.
Base/PR pass/fail suggests a regression, fail/fail may predate the PR (compare causes), pass/pass does not demonstrate a regression, fail/pass suggests improvement. Setup failures are inconclusive. Discard Disproved candidates. Raise Suspected issues only as unlabelled questions or limitations. Disclose failures and unavailable checks. Hold approval for material uncertainty.`
}

/** The publishing loop runs under the existing Copilot sandbox and posts only via its helper. */
export function sandboxVerificationInstructions(mode: PrVerificationMode = DEFAULT_PR_VERIFICATION): string {
  return prVerificationInstructions(mode) +
    '\nFor material uncertainty or failed required checks, explain the gap in a review with approve set to false. Keep the existing held-approval process for missing checks.' +
    (mode === 'quick' ? '' :
      '\nUse isolated copies of pinned revisions in a fresh private directory in the allowed OS temp folder. No shared dependencies, hooks, credentials or nested worktrees. Never write to the helper, shared Git state or project, commit or push. Stop any processes you started and remove copies and tests in finally. If the sandbox prevents this, disclose the limitation.')
}
