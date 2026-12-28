/** Only these identifiers and bounded numbers cross the worker and automation history boundaries. */
const operations = {
  resolve: 'Git detection', config: 'Git config', list: 'Git worktree list', add: 'Git worktree add',
  origin: 'Git remote get-url', revision: 'Git rev-parse', branch: 'Git symbolic-ref', ref: 'Git show-ref',
  status: 'Git status', fetch: 'Git fetch', objects: 'Git object verification', checkout: 'Git checkout check',
  preflight: 'WSL preflight', prepare: 'WSL worktree preparation', create: 'WSL worktree creation',
  verify: 'WSL checkout verification',
}
const reasons = {
  timeout: 'timed out', cancelled: 'was cancelled', missing: 'failed because Git was not found',
  unsupported: 'requires a newer Git version', exit: 'failed with a nonzero exit',
  invalid: 'found an invalid checkout', truncated: 'returned too much output', failed: 'could not complete',
}
export type CheckoutOperation = keyof typeof operations
export type CheckoutReason = keyof typeof reasons
export interface CheckoutDiagnostic {
  operation: CheckoutOperation
  reason: CheckoutReason
  elapsedMs: number
  timeoutMs: number
  exitCode?: number
}

export function validCheckoutDiagnostic(value: unknown): value is CheckoutDiagnostic {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const d = value as CheckoutDiagnostic
  const duration = (ms: number) => Number.isSafeInteger(ms) && ms >= 0 && ms <= 2_147_483_647
  return typeof d.operation === 'string' && Object.hasOwn(operations, d.operation)
    && typeof d.reason === 'string' && Object.hasOwn(reasons, d.reason)
    && duration(d.elapsedMs) && duration(d.timeoutMs) && d.timeoutMs > 0
    && (d.exitCode === undefined || (d.reason === 'exit' && Number.isSafeInteger(d.exitCode) && d.exitCode !== 0))
    && Object.keys(d).every(key => ['operation', 'reason', 'elapsedMs', 'timeoutMs', 'exitCode'].includes(key))
}

export function checkoutMessage(diagnostic: CheckoutDiagnostic): string {
  if (!validCheckoutDiagnostic(diagnostic)) return 'Git checkout check failed.'
  const { operation, reason, elapsedMs, timeoutMs, exitCode } = diagnostic
  const code = exitCode === undefined ? '' : ' (' + exitCode + ')'
  return operations[operation] + ' ' + reasons[reason] + code + ' after ' + elapsedMs + ' ms (limit ' + timeoutMs / 1000 + ' s).'
}

export class CheckoutFailure extends Error {
  constructor(readonly diagnostic: CheckoutDiagnostic) { super(checkoutMessage(diagnostic)) }
}

export function checkoutFailure(operation: CheckoutOperation, reason: CheckoutReason, timeoutMs: number, elapsedMs = 0, exitCode?: number | null): CheckoutFailure {
  return new CheckoutFailure({ operation, reason, timeoutMs, elapsedMs: Math.max(0, Math.round(elapsedMs)),
    ...(reason === 'exit' && exitCode ? { exitCode } : {}) })
}
