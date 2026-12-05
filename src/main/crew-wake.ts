import { randomBytes } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { Socket } from 'node:net'
import type { CrewIdentity } from './crew.js'
import { queueCodexWake } from './meeting-guest-wake.js'

export const CREW_WAKE_PATH = /^\/crew-wake\/([0-9a-f]{64})$/
export const CREW_WAKE_NOTICE = '[Copilot CLI Desktop] Crew activity may be available. Check the Crew inbox or try crew_wait once. No task has been claimed.'

const ended = (reason: string): string => `[Copilot CLI Desktop] Crew wake ended. ${reason} Nothing to do. Wait for the person before arming again.`

export interface CrewWakeOutcome {
  state: 'armed' | 'delivered' | 'ended' | 'unavailable'
  detail: string
}

interface WakeTarget {
  identity: CrewIdentity
  provider: 'claude' | 'codex'
  sessionId: string
  isCurrent(): boolean
  authorize(socket: Socket): Promise<void>
}

interface Registration {
  target: WakeTarget
  handle: string
  afterSeq: number | undefined
  expiresAt: number
  timer: ReturnType<typeof setTimeout>
  response?: ServerResponse
  triggered: boolean
}

export type CrewWakeQueue = (threadId: string, text: string, current: () => boolean) => Promise<boolean>

export class CrewWakes {
  private readonly pending = new Map<string, Registration>()
  private readonly handles = new Map<string, Registration>()
  private readonly outcomes = new Map<string, CrewWakeOutcome>()

  constructor(private readonly now: () => number, private readonly queue: CrewWakeQueue =
    (threadId, text, current) => queueCodexWake(threadId, text, undefined, current)) {}

  outcome(memberId: string): CrewWakeOutcome | null { return this.outcomes.get(memberId) ?? null }

  isArmed(memberId: string): boolean { return this.pending.has(memberId) }

  unavailable(memberId: string, detail: string) {
    this.outcomes.set(memberId, { state: 'unavailable', detail })
    return { status: 'unavailable', reason: detail }
  }

  arm(target: WakeTarget, seconds: number, afterSeq: number | undefined, port: number) {
    const { memberId } = target.identity
    if (this.pending.has(memberId)) throw new Error('This Crew member already has an armed wake.')
    const handle = randomBytes(32).toString('hex')
    const expiresAt = this.now() + seconds * 1000
    const timer = setTimeout(() => this.cancel(memberId, 'The lease expired.'), seconds * 1000)
    timer.unref()
    const registration = { target, handle, afterSeq, expiresAt, timer, triggered: false }
    this.pending.set(memberId, registration)
    this.outcomes.set(memberId, { state: 'armed', detail: 'Waiting for Crew activity.' })
    if (target.provider === 'codex') return { status: 'armed', expiresAt }
    this.handles.set(handle, registration)
    const curl = process.platform === 'win32' ? 'curl.exe' : 'curl'
    const command = `${curl} -q -sS --noproxy '*' --max-time ${seconds} -X POST http://127.0.0.1:${port}/crew-wake/${handle}`
    return { status: 'armed', expiresAt, command }
  }

  cancel(memberId: string, reason: string): void {
    const registration = this.pending.get(memberId)
    if (!registration) return
    this.finish(registration, { state: 'ended', detail: reason })
    if (registration.response && !registration.response.writableEnded) this.reply(registration.response, 200, ended(reason))
  }

  forget(memberId: string): void {
    this.cancel(memberId, 'The member was removed.')
    this.outcomes.delete(memberId)
  }

  close(): void {
    for (const memberId of this.pending.keys()) this.cancel(memberId, 'Desktop is shutting down.')
  }

  private isActive(registration: Registration): boolean {
    const { target } = registration
    const { memberId } = target.identity
    if (this.pending.get(memberId) !== registration) return false
    if (!target.isCurrent()) this.cancel(memberId, 'The paired connection ended.')
    else if (registration.expiresAt <= this.now()) this.cancel(memberId, 'The lease expired.')
    return this.pending.get(memberId) === registration
  }

  private finish(registration: Registration, outcome: CrewWakeOutcome): void {
    const { memberId } = registration.target.identity
    if (this.pending.get(memberId) !== registration) return
    clearTimeout(registration.timer)
    this.pending.delete(memberId)
    this.handles.delete(registration.handle)
    this.outcomes.set(memberId, outcome)
  }

  observe(kind: 'task' | 'inbox', crewIds: readonly string[],
    read: (identity: CrewIdentity, after: number | undefined) => { slots: number; inbox: boolean } | null): void {
    const used = new Map<string, number>()
    for (const registration of this.pending.values()) {
      const { identity } = registration.target
      if (registration.triggered || !crewIds.includes(identity.crewId) || !this.isActive(registration)) continue
      if (kind === 'inbox' && registration.afterSeq === undefined) continue
      const availability = read(identity, registration.afterSeq)
      if (!availability) continue
      if (kind === 'task') {
        const taken = used.get(identity.crewId) ?? 0
        if (availability.slots <= taken) continue
        used.set(identity.crewId, taken + 1)
      } else if (!availability.inbox) continue
      registration.triggered = true
      if (registration.target.provider === 'codex') void this.dispatchCodex(registration)
      else if (registration.response) this.reply(registration.response, 200, CREW_WAKE_NOTICE)
    }
  }

  private async dispatchCodex(registration: Registration): Promise<void> {
    const current = (): boolean => this.isActive(registration)
    const accepted = current() && await this.queue(registration.target.sessionId, CREW_WAKE_NOTICE, current).catch(() => false)
    this.finish(registration, accepted
      ? { state: 'delivered', detail: 'Codex accepted the notice. The worker can check Crew.' }
      : { state: 'unavailable', detail: 'Codex could not queue the notice. Check Crew in the session.' })
  }

  private reply(response: ServerResponse, status: number, body: string): void {
    if (response.destroyed || response.writableEnded) return
    response.writeHead(status, { 'cache-control': 'no-store', 'content-type': 'text/plain; charset=utf-8' })
    response.end(body)
  }

  async hold(handle: string, request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (request.method !== 'POST') {
      response.setHeader('allow', 'POST')
      this.reply(response, 405, ended('Use the background command from Crew.'))
      return
    }
    const registration = this.handles.get(handle)
    if (!registration) { this.reply(response, 404, ended('The lease is no longer active.')); return }
    try { await registration.target.authorize(request.socket) }
    catch { this.reply(response, 403, ended('The process is outside the paired session.')); return }
    if (!this.isActive(registration)) { this.reply(response, 404, ended('The lease is no longer active.')); return }
    if (registration.response) { this.reply(response, 409, ended('A background command is already waiting.')); return }
    if (response.destroyed) {
      this.finish(registration, { state: 'ended', detail: 'The background command disconnected.' })
      return
    }
    registration.response = response
    response.once('finish', () => this.finish(registration, { state: 'delivered', detail: 'Notice sent. The worker can check Crew.' }))
    response.once('close', () => {
      if (!response.writableFinished) this.finish(registration, { state: 'ended', detail: 'The background command disconnected.' })
    })
    if (registration.triggered) this.reply(response, 200, CREW_WAKE_NOTICE)
  }
}
