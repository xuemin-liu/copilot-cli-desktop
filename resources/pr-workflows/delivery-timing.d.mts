export type TimingEvent = 'queued' | 'worker' | 'plan-wait' | 'plan-start' | 'plan-settled' | 'plan-release'
  | 'pr-wait' | 'revision' | 'pr-start' | 'pr-retry' | 'pr-settled' | 'pr-obsolete' | 'pr-release' | 'review-timeout'
export type TimingReason = 'initial' | 'head' | 'base' | 'both' | 'repeat' | 'blocker' | 'retry'
export interface DesktopEvent {
  run: string
  source: 'desktop'
  at: number
  event: TimingEvent
  pr?: number
  round?: number
  reason?: TimingReason
  head?: string
  base?: string
  requestedHead?: string
  requestedBase?: string
  reportedBase?: string
}
export type LocalCheckEvent = {
  run: string
  source: 'local'
  at: number
  kind: 'build' | 'electron' | 'wsl'
  operation: string
} & (
  | { event: 'local-queued', retry: boolean }
  | { event: 'local-start', mode: 'limited' | 'disabled' | 'bypass' }
  | { event: 'local-end', reason: 'passed' | 'failed' | 'launch-error' | 'queue-timeout' | 'timeout' | 'cancelled' | 'teardown-incomplete' }
)
export function appendTiming(root: string, row: DesktopEvent | LocalCheckEvent): Promise<boolean>
export function validTiming(row: unknown): boolean
export function deliveryKey(name: string): string
export function mergeTime(pull: unknown, repository: string, pr: number, head: string, target: string): number | undefined
