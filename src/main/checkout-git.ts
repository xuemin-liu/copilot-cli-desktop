import { checkoutFailure, CheckoutFailure, type CheckoutOperation } from './checkout-failure.js'
import { checkoutTimeouts, type CheckoutTimeouts } from './checkout-timeouts.js'
import { gitCommandIndex } from './git-env.js'
import { GitCheckoutUnavailableError, GitUnavailableError, probeGitVersion, resolveGitExecutable, VERSION_PROBE_TIMEOUT_MS,
  type GitRunner, type GitRunOptions, type GitRunResult, type ResolveGitOptions } from './git-runner.js'

export type CheckoutContext = CheckoutTimeouts & { signal?: AbortSignal | undefined }
type Runner = Pick<GitRunner, 'run'>

// These two fields travel only with a rule's in-process result. A parser can discover an invalid
// checkout after Git exits successfully. Keep the command's own timing and never quote its output.
type CheckoutResult = GitRunResult & { checkout?: { operation: CheckoutOperation; timeoutMs: number } }

export function invalidCheckout(result: CheckoutResult, fallback: Error): Error {
  return result.checkout
    ? checkoutFailure(result.checkout.operation, 'invalid', result.checkout.timeoutMs, result.durationMs)
    : fallback
}

/** A missing candidate may be followed by a valid fallback. Keep evidence of a failed probe until all have failed. */
export async function resolveCheckoutGit(options: ResolveGitOptions, signal?: AbortSignal) {
  const started = performance.now()
  const failure = (reason: 'missing' | 'failed' | 'cancelled' | 'unsupported' | 'timeout' | 'exit', code?: number) =>
    checkoutFailure('resolve', reason, VERSION_PROBE_TIMEOUT_MS, performance.now() - started, code)
  let problem: CheckoutFailure | undefined
  const executable = await resolveGitExecutable({ ...options, probeVersion: async (path, env) => {
    if (signal?.aborted) throw failure('cancelled')
    try {
      const version = await (options.probeVersion ?? probeGitVersion)(path, env, signal)
      if (!version) problem = failure('failed')
      return version
    } catch (error) {
      const { code, killed } = (error ?? {}) as { code?: string | number; killed?: boolean }
      if (signal?.aborted) throw failure('cancelled')
      if (code !== 'ENOENT' && code !== 'ENOTDIR') problem = killed || code === 'ETIMEDOUT' ? failure('timeout')
        : typeof code === 'number' ? failure('exit', code) : failure('failed')
      return null
    }
  } })
  if (signal?.aborted) throw failure('cancelled')
  if (!executable) throw problem ?? failure('missing')
  if (!executable.supported) throw failure('unsupported')
  return executable
}

function operation(args: readonly string[]): CheckoutOperation {
  const i = gitCommandIndex(args)
  switch (args[i]) {
    case 'worktree': return args[i + 1] === 'add' ? 'add' : 'list'
    case 'config': return 'config'
    case 'rev-parse': return 'revision'
    case 'symbolic-ref': return 'branch'
    case 'show-ref': return 'ref'
    case 'remote': return 'origin'
    case 'status': return 'status'
    case 'fetch': return 'fetch'
    case 'rev-list': return 'objects'
    default: return 'checkout'
  }
}

/** Only probes with a defined "absent" status may let a nonzero result reach the caller. */
function absent(op: CheckoutOperation, args: readonly string[], code: number | null): boolean {
  if (op === 'origin') return code === 2
  if (code !== 1) return false
  if (op === 'config') return args.includes('--get') || args.includes('--get-regexp')
  return (op === 'revision' || op === 'branch' || op === 'ref') && args.includes('--quiet')
}

/** Scope the override to one launch, including reads inside trust scans and the worktree lock. */
export function checkoutRunner(runner: Runner, context: Partial<CheckoutContext> = {}): Runner {
  const limits = checkoutTimeouts(context)
  const run = async (request: GitRunOptions): Promise<CheckoutResult> => {
    const op = operation(request.args)
    const timeoutMs = op === 'add' ? request.timeoutMs ?? 600_000
      : op === 'objects' ? 60_000
      : op === 'fetch' ? limits.gitFetchTimeoutSeconds * 1000 : limits.gitReadTimeoutSeconds * 1000
    const signal = context.signal && request.signal && request.signal !== context.signal
      ? AbortSignal.any([context.signal, request.signal]) : context.signal ?? request.signal
    if (signal?.aborted) throw checkoutFailure(op, 'cancelled', timeoutMs)
    const started = performance.now()
    let result: GitRunResult
    try {
      result = await runner.run({ ...request, timeoutMs, signal, hookConfigRead: run })
    } catch (error) {
      if (error instanceof CheckoutFailure) throw error
      const reason = signal?.aborted ? 'cancelled' : error instanceof GitUnavailableError ? 'missing'
        : error instanceof GitCheckoutUnavailableError ? 'invalid' : 'failed'
      throw checkoutFailure(op, reason, timeoutMs, performance.now() - started)
    }
    const reason = signal?.aborted || result.cancelled ? 'cancelled' : result.timedOut ? 'timeout'
      : result.stdoutTruncated ? 'truncated' : result.exitCode === null ? 'failed'
      : result.exitCode !== 0 && !absent(op, request.args, result.exitCode) ? 'exit' : null
    if (reason) throw checkoutFailure(op, reason, timeoutMs, result.durationMs, result.exitCode)
    return { ...result, checkout: { operation: op, timeoutMs } }
  }
  return { run }
}
