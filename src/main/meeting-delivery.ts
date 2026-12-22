import type { SessionTaskSend } from './session-task.js'
import type { MeetingDelivery } from './meeting.js'

/**
 * One queue per session of what meetings want typed into it. A message is typed only through the same gate as every other
 * desktop-composed prompt (idle, empty and quiet prompt box); `busy` keeps it queued for the next try. After a message is
 * typed, nothing else goes to that session until its turn ends, so one session never gets two meeting prompts at once.
 */

export interface MeetingOutboxDeps {
  sendTask(tabId: string, text: string,delivery:MeetingDelivery): SessionTaskSend
  /** A person discarded it or its durable receipt is already settled. Never type that item again. */
  settled?(tabId:string,delivery:MeetingDelivery):boolean
  /** Types a one-line slash command; false when the session cannot take it now. */
  sendCommand(tabId: string, command: string): boolean
  /** A prompt was typed; its turn's answer belongs to this delivery. */
  sent(tabId: string, delivery: MeetingDelivery): void
  refused(tabId: string, delivery: MeetingDelivery, message: string): void
  now(): number
  /** Why the session cannot take its next message now, in words for the person; a refusal alone may say little. */
  blockReason?(tabId: string): string | null
  /** Synchronous check of the actual head after skips, cancellations and session verification. */
  deliveryBlocked?(delivery: MeetingDelivery): string | null
}

/** A message that is waiting to be typed, and why. A session stays blocked with no error, so this is the only trace of it. */
export interface BlockedDelivery {
  tabId: string; meetingId: string; reason: string; since: number
  /** It waits behind a turn that is still running, which is usually just a session working: worth telling only much later. */
  behindTurn: boolean
}

export const BEHIND_TURN_REASON = 'It has not finished answering an earlier message. If it is stuck, restart that session.'

/** A slash command makes no turn; give the CLI a moment before typing the next thing. */
const COMMAND_SETTLE_MS = 1_500

interface Queue {
  items: MeetingDelivery[]
  /** The delivery whose turn is running. */
  inTurn: MeetingDelivery | null
  settleUntil: number
  blocked: { reason: string; since: number } | null
}

export class MeetingOutbox {
  private readonly queues = new Map<string, Queue>()

  constructor(private readonly deps: MeetingOutboxDeps) {}

  enqueue(tabId: string, delivery: MeetingDelivery): void {
    const queue = this.queues.get(tabId) ?? { items: [], inTurn: null, settleUntil: 0, blocked: null }
    this.queues.set(tabId, queue)
    queue.items.push(delivery)
  }

  cancel(meetingId: string, tabId?: string): void {
    for (const [id, queue] of this.queues) {
      if (tabId !== undefined && id !== tabId) continue
      if (queue.items[0]?.meetingId === meetingId) queue.blocked = null
      queue.items = queue.items.filter((item) => item.meetingId !== meetingId)
    }
  }

  /** The delivery whose turn is running in this session, if any. */
  inTurn(tabId: string): MeetingDelivery | null {
    return this.queues.get(tabId)?.inTurn ?? null
  }
  next(tabId:string):MeetingDelivery|null {return this.queues.get(tabId)?.items[0]??null}
  /** Whether this delivery is already queued or running for the tab, so a manual retry never queues a second copy. */
  hasDelivery(tabId: string, deliveryId: string): boolean {
    const queue = this.queues.get(tabId)
    return queue?.inTurn?.id === deliveryId || queue?.items.some((item) => item.id === deliveryId) === true
  }
  hasMeetingWork(meetingId:string):boolean {
    return [...this.queues.values()].some(queue=>queue.inTurn?.meetingId===meetingId||queue.items.some(item=>item.meetingId===meetingId))
  }

  /**
   * This session still has this meeting's message waiting to be typed, so it has not been asked yet. Not while a turn of its is
   * running: that session was asked something, and a turn that never ends must not hold a round open with it.
   */
  undelivered(tabId: string, meetingId: string): boolean {
    const queue = this.queues.get(tabId)
    return !queue?.inTurn && queue?.items.some((item) => item.meetingId === meetingId && item.kind !== 'add-dir') === true
  }

  /** Every message the last pump could not type, longest waiting first. */
  blockedDeliveries(): BlockedDelivery[] {
    return [...this.queues].flatMap(([tabId, queue]) => {
      const next = queue.items[0]
      return next && queue.blocked ? [{ tabId, meetingId: next.meetingId, reason: queue.blocked.reason, since: queue.blocked.since, behindTurn: queue.inTurn !== null }] : []
    }).sort((a, b) => a.since - b.since)
  }

  private block(tabId: string, queue: Queue, fallback: string): void {
    const reason = this.deps.blockReason?.(tabId) ?? fallback
    queue.blocked = { reason, since: queue.blocked?.since ?? this.deps.now() }
  }

  /** The session's prompt finished (it went idle). Returns the delivery that turn answered. */
  turnEnded(tabId: string): MeetingDelivery | null {
    const queue = this.queues.get(tabId)
    if (!queue) return null
    const delivery = queue.inTurn
    queue.inTurn = null
    // That wait is over. A short refusal right after it is a new one, not a stall that has gone on since.
    queue.blocked = null
    return delivery
  }

  forget(tabId: string): void {
    this.queues.delete(tabId)
  }

  hasWork(): boolean {
    for (const queue of this.queues.values()) if (queue.items.length) return true
    return false
  }

  /** The next pump could type something here: a message no person discarded and nothing settled, with no turn of its own running. */
  canDeliver(tabId: string): boolean {
    const queue = this.queues.get(tabId)
    const next = queue && !queue.inTurn && queue.items.find(delivery => !this.deps.settled?.(tabId, delivery))
    return !!next && !this.deps.deliveryBlocked?.(next)
  }

  /** Recipients that could receive an item on the next pump; no inventory work for running turns or settling commands. */
  readyTabs(): string[] {
    return [...this.queues].filter(([, queue]) => queue.items.length && !queue.inTurn && this.deps.now() >= queue.settleUntil)
      .map(([tabId]) => tabId)
  }

  /** Tries the next item of every session that is free; returns true when something is still waiting. */
  pump(): boolean {
    for (const [tabId, queue] of this.queues) {
      while (queue.items.length && !queue.inTurn && this.deps.now() >= queue.settleUntil) {
        const delivery = queue.items[0]!
        if (this.deps.settled?.(tabId, delivery)) { queue.items.shift(); queue.blocked = null; continue }
        const blocked = this.deps.deliveryBlocked?.(delivery)
        if (blocked) {
          queue.blocked = { reason: blocked, since: queue.blocked?.since ?? this.deps.now() }
          break
        }
        if (delivery.kind === 'add-dir') {
          if (!this.deps.sendCommand(tabId, `/add-dir ${delivery.text}`)) { this.block(tabId, queue, 'The session cannot take a command now.'); break }
          queue.blocked = null
          queue.items.shift()
          queue.settleUntil = this.deps.now() + COMMAND_SETTLE_MS
          break
        }
        const result = this.deps.sendTask(tabId, delivery.text,delivery)
        if (result.result === 'busy') { this.block(tabId, queue, result.message); break }
        queue.blocked = null
        queue.items.shift()
        if (result.result === 'refused') { this.deps.refused(tabId, delivery, result.message); continue }
        queue.inTurn = delivery
        this.deps.sent(tabId, delivery)
      }
      if (queue.items.length && queue.inTurn) queue.blocked = { reason: BEHIND_TURN_REASON, since: queue.blocked?.since ?? this.deps.now() }
      if (!queue.items.length && !queue.inTurn) this.queues.delete(tabId)
    }
    return this.hasWork()
  }
}
