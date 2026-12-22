export type WindowsProbeErrorReason =
  | 'handle-query-failed'
  | 'too-many-handles'
  | 'too-many-descendants'
  | 'process-open-failed'
  | 'root-resolve-failed'
  | 'probe-error'

export type WindowsOwnershipDiagnosticReason =
  | WindowsProbeErrorReason
  | 'probe-timeout'
  | 'probe-queue-full'
  | 'helper-exited'
  | 'owner-exited'
  | 'no-store-handle'
  | 'multiple-store-handles'
  | 'store-id-mismatch'
  | 'invalid-pid'
  | 'unsupported-platform'

export interface WindowsStoreProbeOutcome {
  ids: string[] | null
  reason?: WindowsOwnershipDiagnosticReason
}

const ALLOWED_REASONS = new Set<string>([
  'handle-query-failed',
  'too-many-handles',
  'too-many-descendants',
  'process-open-failed',
  'root-resolve-failed',
  'probe-timeout',
  'probe-queue-full',
  'helper-exited',
  'owner-exited',
  'no-store-handle',
  'multiple-store-handles',
  'store-id-mismatch',
  'invalid-pid',
  'unsupported-platform',
  'probe-error',
])

export class WindowsProbeError extends Error {
  readonly reason: WindowsProbeErrorReason

  constructor(reason: WindowsProbeErrorReason, message: string) {
    super(message)
    this.name = 'WindowsProbeError'
    this.reason = reason
  }
}

export function classifyWindowsProbeError(error: unknown): WindowsProbeErrorReason {
  return error instanceof WindowsProbeError ? error.reason : 'probe-error'
}

export function isRetryableWindowsProbeError(error: unknown): boolean {
  return classifyWindowsProbeError(error) === 'handle-query-failed'
}

export function sanitizeWindowsOwnershipDiagnosticReason(reason: unknown): WindowsOwnershipDiagnosticReason | undefined {
  return typeof reason === 'string' && ALLOWED_REASONS.has(reason)
    ? reason as WindowsOwnershipDiagnosticReason
    : undefined
}

/**
 * Retry a Windows handle-ownership pass at most once on transient handle-churn
 * failures (`handle-query-failed`). The caller must keep the owner process
 * handle pinned across attempts and discard attempt-local handles and IDs when
 * an attempt throws.
 */
export function runWindowsStoreProbeWithRetry(options: {
  isOwnerAlive: () => boolean
  runAttempt: (attempt: number) => string[]
  maxRetries?: number
}): WindowsStoreProbeOutcome {
  const maxRetries = options.maxRetries ?? 1
  for (let attempt = 0; ; attempt++) {
    try {
      const ids = options.runAttempt(attempt)
      if (!options.isOwnerAlive()) return { ids: [], reason: 'owner-exited' }
      return { ids }
    } catch (error) {
      let ownerAlive: boolean
      try {
        ownerAlive = options.isOwnerAlive()
      } catch {
        return { ids: null, reason: classifyWindowsProbeError(error) }
      }
      if (!ownerAlive) return { ids: [], reason: 'owner-exited' }
      const reason = classifyWindowsProbeError(error)
      if (attempt < maxRetries && isRetryableWindowsProbeError(error)) continue
      return { ids: null, reason }
    }
  }
}
