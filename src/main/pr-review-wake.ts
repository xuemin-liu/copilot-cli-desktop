import { randomBytes } from 'node:crypto'
import type { TempReviewerGroup, TempReviewerRegistry } from './pr-temp-reviewers.js'

export const PR_WAKE_CHECK = 'Call pr_reviewers_wait with wait_seconds: 1 for current Desktop status before continuing. Check the PR for verdicts.'
const SUPERSEDED = 'This PR wake-up was superseded. No action is needed for the old command.'

/** A single wait-only capability per group. Its baseline belongs to the status reply, not the later curl connection. */
export class PrReviewWake {
  readonly key = `pr-${randomBytes(16).toString('hex')}`
  asks = 0
  private readonly round: number
  private readonly dismissed: number
  private readonly settled: boolean
  private readonly pause: string | undefined
  private readonly generations: string
  private attention: Set<string>
  private result: string | null = null
  private end: ((text: string | null) => void) | null = null

  constructor(private readonly registry: TempReviewerRegistry, private readonly group: TempReviewerGroup) {
    this.round = group.round
    this.dismissed = group.dismissedReviewerTags.length
    this.settled = registry.allSeatsSettledForRound(group)
    this.pause = JSON.stringify(group.pause)
    this.generations = this.attempts()
    this.attention = this.attentionEvents()
  }

  private attempts(): string {
    return [...this.group.requiredSeats.values()].map(s => s.generation).join(',')
  }

  private attentionEvents(): Set<string> {
    const seats = this.registry.view(this.group).seats
    return new Set(seats.filter(s => s.needsAttention || s.verdict === 'stopped').map(s =>
      `${s.id}:${this.group.requiredSeats.get(s.id)!.generation}:${s.verdict}`))
  }

  get needed(): boolean {
    return !this.settled || this.group.pause?.state === 'checking' || this.attention.size > 0 || this.group.skippedSeatsForHead.size > 0
  }
  get watching(): boolean { return this.end !== null }
  get ready(): boolean { return this.result !== null }

  /** Latch even before a listener connects. A partial verdict or a Retry click alone is not a wake. */
  check(): void {
    if (this.ready) return
    const group = this.group
    if (group.round !== this.round || group.outcome === 'approved' || group.outcome === 'round-limit') {
      this.result = SUPERSEDED
    } else {
      const attention = this.attentionEvents()
      if (group.stage === 'ended' || group.dismissedReviewerTags.length !== this.dismissed || JSON.stringify(group.pause) !== this.pause ||
          [...attention].some(event => !this.attention.has(event)) ||
          (this.registry.allSeatsSettledForRound(group) && (!this.settled || this.attempts() !== this.generations))) {
        this.result = PR_WAKE_CHECK
      }
      this.attention = attention
    }
    if (this.result) this.end?.(this.result)
  }

  watch(signal: AbortSignal): Promise<string | null> {
    this.check()
    if (signal.aborted || this.result) return Promise.resolve(this.result)
    this.end?.(SUPERSEDED)
    this.asks = 0
    return new Promise(resolve => {
      const abort = (): void => finish(null)
      const finish = (text: string | null): void => {
        signal.removeEventListener('abort', abort)
        this.end = null
        resolve(text)
      }
      this.end = finish
      signal.addEventListener('abort', abort, { once: true })
    })
  }
}
