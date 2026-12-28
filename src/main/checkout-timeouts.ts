/** Per-command limits for rule launches. This module is also used by Settings and the Linux worker. */
export const DEFAULT_CHECKOUT_TIMEOUTS = { gitReadTimeoutSeconds: 30, gitFetchTimeoutSeconds: 180 } as const
export const MAX_GIT_READ_SECONDS = 300
export const MAX_GIT_FETCH_SECONDS = 1800

export type CheckoutTimeouts = { [K in keyof typeof DEFAULT_CHECKOUT_TIMEOUTS]: number }

function seconds(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max
}
export const isGitReadSeconds = (value: unknown): value is number => seconds(value, MAX_GIT_READ_SECONDS)
export const isGitFetchSeconds = (value: unknown): value is number => seconds(value, MAX_GIT_FETCH_SECONDS)

export function checkoutTimeouts(values: { gitReadTimeoutSeconds?: unknown; gitFetchTimeoutSeconds?: unknown }): CheckoutTimeouts {
  const { gitReadTimeoutSeconds, gitFetchTimeoutSeconds } = values
  return {
    gitReadTimeoutSeconds: isGitReadSeconds(gitReadTimeoutSeconds) ? gitReadTimeoutSeconds : DEFAULT_CHECKOUT_TIMEOUTS.gitReadTimeoutSeconds,
    gitFetchTimeoutSeconds: isGitFetchSeconds(gitFetchTimeoutSeconds) ? gitFetchTimeoutSeconds : DEFAULT_CHECKOUT_TIMEOUTS.gitFetchTimeoutSeconds,
  }
}
