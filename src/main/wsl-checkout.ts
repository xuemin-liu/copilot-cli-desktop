import { checkoutFailure, CheckoutFailure, type CheckoutOperation } from './checkout-failure.js'
import type { CheckoutContext } from './checkout-git.js'
import { checkoutTimeouts } from './checkout-timeouts.js'
import { normalizeWorktreeTimeoutMinutes } from './worktree-timeout.js'
import type { WslClient } from './wsl-client.js'
import type { WslRequest, WslResponse } from './wsl-protocol.js'

type CheckoutRequest = Extract<WslRequest, { op: 'rule-preflight' | 'worktree-prepare' | 'worktree' | 'workflow-checkout' | 'rule-worktree' }>

/** Keep the signal local. Only send the read limit to Linux, which never fetches for a rule. */
export function callCheckout<T extends CheckoutRequest>(client: WslClient, context: CheckoutContext | undefined,
  request: T, beforeSend?: () => void): Promise<WslResponse<T>> {
  return client.call(context ? { ...request, gitReadTimeoutSeconds: context.gitReadTimeoutSeconds } : request,
    beforeSend, undefined, context?.signal)
}

/** Only tagged rule requests use these budgets. Manual worktrees and PR follow-ups share the same operations. */
export function checkoutBudget(request: WslRequest) {
  if (!('gitReadTimeoutSeconds' in request)) return null
  const limits = checkoutTimeouts({ gitReadTimeoutSeconds: request.gitReadTimeoutSeconds })
  const reads = 3 * limits.gitReadTimeoutSeconds * 1000 + 30_000
  let operation: CheckoutOperation
  let workerMs = reads
  switch (request.op) {
    case 'rule-preflight':
      operation = 'preflight'
      workerMs += 60_000 // CLI, gh and skill installation retain their own caps.
      break
    case 'worktree-prepare': operation = 'prepare'; break
    case 'worktree':
      operation = 'create'
      workerMs += normalizeWorktreeTimeoutMinutes(request.timeoutMinutes) * 60_000
      break
    case 'workflow-checkout':
    case 'rule-worktree': operation = 'verify'; break
    default: return null
  }
  return { limits, operation, reads, workerMs, hostMs: workerMs + 30_000 }
}

/** One controller per request. Never abort the shared workspace client to stop one launch. */
export class WslCheckoutRequests {
  private active = new Map<number, AbortController>()

  cancel(id: number): void { this.active.get(id)?.abort() }
  stop(): void { for (const controller of this.active.values()) controller.abort() }

  async run<T>(id: number, request: WslRequest, work: (context?: CheckoutContext) => Promise<T>): Promise<T> {
    const budget = checkoutBudget(request)
    if (!budget) return work()
    const { limits, operation, workerMs } = budget
    const started = performance.now()
    const controller = new AbortController()
    this.active.set(id, controller)
    const failure = (reason: 'cancelled' | 'timeout' | 'invalid') => checkoutFailure(operation, reason, workerMs, performance.now() - started)
    const timer = setTimeout(() => controller.abort(failure('timeout')), workerMs)
    const { signal } = controller
    try {
      const result = await work({ ...limits, signal })
      signal.throwIfAborted()
      if (request.op === 'workflow-checkout' && result === false) throw failure('invalid')
      return result
    } catch (error) {
      if (signal.reason instanceof CheckoutFailure) throw signal.reason
      if (error instanceof CheckoutFailure) throw error
      if (signal.aborted) throw failure('cancelled')
      // Filesystem failures can contain private paths. Keep the stage and duration only.
      throw checkoutFailure(operation, 'failed', workerMs, performance.now() - started)
    } finally {
      clearTimeout(timer)
      this.active.delete(id)
    }
  }
}
