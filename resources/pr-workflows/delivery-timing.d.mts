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
export function appendTiming(root: string, row: DesktopEvent): Promise<boolean>
export function validTiming(row: unknown): boolean
export function deliveryKey(name: string): string
export function mergeTime(pull: unknown, repository: string, pr: number, head: string, target: string): number | undefined
