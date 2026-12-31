import { PR_APPROVAL_GATE, REGRESSION_ATTRIBUTION, REPEATED_CLAIMS, REVIEW_DISCOVERY, REVIEW_SEVERITY } from './review-guidance.js'

/** How far a PR reviewer investigates a candidate defect. Independent of permissions and review tiers. */
export const PR_VERIFICATION_LABELS = { quick: 'Quick', verified: 'Verified', deep: 'Deep' } as const
export type PrVerificationMode = keyof typeof PR_VERIFICATION_LABELS
export const DEFAULT_PR_VERIFICATION: PrVerificationMode = 'verified'

export function isPrVerificationMode(value: unknown): value is PrVerificationMode {
  return typeof value === 'string' && Object.hasOwn(PR_VERIFICATION_LABELS, value)
}

/** A prior verdict permits a focused pass only after the reviewer confirms what it covered. */
export function followUpReview(head: string, priorHead?: string | null): string {
  if (!priorHead || priorHead === head) return 'Reassess the full diff against the current base, including open findings.'
  return `Confirm your prior review covered ${priorHead} on this same base and that git merge-base --is-ancestor ${priorHead} ${head} succeeds. Only then inspect git diff ${priorHead}..${head} first for fixes and new regressions. If history is missing or rewritten, the base moved or coverage is uncertain, reassess the full diff. Always check the full PR and open findings.`
}

export function prVerificationInstructions(mode: PrVerificationMode = DEFAULT_PR_VERIFICATION, access: 'normal' | 'source-only' = 'normal'): string {
  const depth = mode === 'quick'
    ? 'Limit extra investigation to the diff, repository and concrete code paths. Skip optional execution and temporary tests.'
    : 'When eligible, run a focused check or write a temporary reproduction. For regression claims, run the same check with identical inputs on the exact base and PR head whenever feasible.'
      + (mode === 'deep'
        ? ' Also exercise relevant runtime, functional and integration paths and inspect logs. Broaden regression testing only when justified under the validation policy. Stop processes you started.'
        : '')
  const validation = access === 'source-only'
    ? 'Use supplied evidence and pinned source only. Execution is unavailable. Disclose missing validation.'
    : `${depth} Keep all required validation, including eligible typecheck, build and relevant tests. This mode grants no permissions.`
  return `${PR_VERIFICATION_LABELS[mode]} Review. ${validation}
${REVIEW_DISCOVERY}
${REVIEW_SEVERITY}
${REPEATED_CLAIMS}
${PR_APPROVAL_GATE}
Keep the leading severity label separate from evidence. For every correctness or regression finding, give Evidence (Test-confirmed by an automated test, Reproduced in execution, or Code-proven by a complete execution path when execution is impractical), verification method, base and PR results or limits, expected vs actual behavior and root cause.
${REGRESSION_ATTRIBUTION} Compare causes if both fail. Two passes do not demonstrate a regression. Setup failures are inconclusive. Discard Disproved candidates. Disclose failures and unavailable checks. Hold approval for material uncertainty.`
}

/** The publishing loop runs under the existing Copilot sandbox and posts only via its helper. */
export function sandboxVerificationInstructions(mode: PrVerificationMode = DEFAULT_PR_VERIFICATION): string {
  return prVerificationInstructions(mode) +
    '\nFor material uncertainty or failed required checks, explain the gap in a review with approve set to false. Keep the existing held-approval process for missing checks.' +
    (mode === 'quick' ? '' :
      '\nUse isolated copies of pinned revisions in a fresh private directory in the allowed OS temp folder. No shared dependencies, hooks, credentials or nested worktrees. Never write to the helper, shared Git state or project, commit or push. Stop any processes you started and remove copies and tests in finally. If the sandbox prevents this, disclose the limitation.')
}
