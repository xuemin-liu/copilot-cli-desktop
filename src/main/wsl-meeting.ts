import type { LocalReview } from '../../resources/pr-workflows/local-review-snapshot.mjs'
import { validReviewerOverrides } from './reviewer-settings.js'
import { validVerification, validWslLocalReview } from './wsl-local-review.js'
import { MEETING_ID_PATTERN } from './meeting.js'
import { GUEST_MATERIAL, handleGuestRequest, type GuestDeps, type GuestMailbox, type GuestSeat } from './meeting-guests.js'
import { MAX_MEETING_POST_CHARS, MAX_MEETING_REPLY_CHARS, MAX_MEETING_ROLE_CHARS, MAX_MEETING_TOPIC_CHARS } from './meeting-messages.js'
import type { WslRelayEndpoint } from './wsl-client.js'
import type { WslInvitation } from './wsl-meeting-invitation.js'
import type { WslHostPrompt, WslMeetingRequest, WslMeetingResponse, WslPrAction } from './wsl-protocol.js'
import { matchesWslPlan, validWslPr } from './wsl-pr-review.js'
import { readDeliveryTarget, type DeliveryTarget } from './deliver-pr.js'
import { validGithubRepository } from './workflow-github.js'

const validPost = (text: unknown): text is string => typeof text === 'string' && !!text.trim() && text.length <= MAX_MEETING_POST_CHARS && !text.includes('\0')
type Start = Extract<WslMeetingRequest, { command: 'start' }>
const REVIEW_START_MS = 5 * 60_000
interface ReviewConsent { share: boolean; current(): boolean }

function validRequest(value: unknown): value is WslMeetingRequest {
  if (!value || typeof value !== 'object') return false
  const request = value as WslMeetingRequest
  if ('reviewerOverrides' in request && request.command !== 'pr-reviewers'
    && (request.command !== 'start' || !request.reviewers || !validReviewerOverrides(request.reviewerOverrides))) return false
  if ('localReview' in request && (request.command !== 'start' && request.command !== 'round'
    || !validWslLocalReview(request.localReview) || request.changes !== false)) return false
  if ('verifySnapshot' in request && (request.command !== 'show'
    || !validVerification(request.name, request.offset, request.verifySnapshot))) return false
  switch (request.command) {
    case 'pr-start': {
      const loop = request.loop
      if (!Number.isSafeInteger(request.offset) || request.offset < 0 || !loop) return false
      if (loop.kind === 'queue-on' || loop.kind === 'queue-off') return true
      return (loop.kind === 'review' || loop.kind === 'fix')
        && (loop.number === null || (Number.isSafeInteger(loop.number) && loop.number > 0))
        && (loop.repository === null || (typeof loop.repository === 'string' && validGithubRepository(loop.repository)))
    }
    case 'pr-reviewers': return validWslPr(request, validPost)
    case 'accept':
      return typeof request.invitation === 'string' && /^[a-f0-9]{32}$/.test(request.invitation)
        && Number.isSafeInteger(request.offset) && request.offset >= 0
    case 'join':
      return typeof request.id === 'string' && MEETING_ID_PATTERN.test(request.id)
        && (request.role === null || (typeof request.role === 'string' && request.role.length <= MAX_MEETING_ROLE_CHARS && !/[\p{Cc}\p{Cf}]/u.test(request.role)))
        && Number.isSafeInteger(request.offset) && request.offset >= 0
    case 'show':
      return GUEST_MATERIAL.some(name => name === request.name) && Number.isSafeInteger(request.round)
        && request.round > 0 && Number.isSafeInteger(request.offset) && request.offset >= 0
    case 'reply': return typeof request.text === 'string' && !!request.text.trim() && request.text.length <= MAX_MEETING_REPLY_CHARS
    case 'start':
      return validPost(request.text) && typeof request.topic === 'string' && !!request.topic.trim()
        && request.topic.length <= MAX_MEETING_TOPIC_CHARS && !/[\p{Cc}\p{Cf}]/u.test(request.topic)
        && typeof request.changes === 'boolean' && typeof request.reviewers === 'boolean' && typeof request.coWork === 'boolean'
        && !(request.coWork && request.reviewers) && Number.isSafeInteger(request.prompt?.offset) && request.prompt.offset >= 0
        && (request.requireCode === undefined || (typeof request.requireCode === 'boolean' && request.reviewers && request.prompt.intent !== 'deliver-pr'))
        && !('reviewDigest' in request.prompt)
        && (request.localReview
          ? request.requireCode === true && request.reviewers && !request.coWork
            && (request.prompt.intent === 'review-and-fix-local' || request.prompt.intent === 'confirm')
          : ['host-meeting', 'review-meeting', 'co-work', 'deliver-pr', 'other', 'confirm'].includes(request.prompt.intent))
    case 'propose-close': case 'round':
      return validPost(request.text) && typeof request.changes === 'boolean' && (!request.changes || request.command === 'round')
    case 'retry-reviewer': return typeof request.seatId === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(request.seatId)
    case 'end': case 'status': case 'leave': case 'next': return true
    default: return false
  }
}

const refuse = (message: string): WslMeetingResponse => ({ ok: false, message })

export interface WslHost {
  external?: boolean
  prStart?(request: Extract<WslMeetingRequest, {command:'pr-start'}>, current: () => boolean): Promise<WslMeetingResponse>
  prReviewers?(request: WslPrAction, current: () => boolean, signal: AbortSignal): Promise<WslMeetingResponse>
  disconnect?(): void
  approve(request: WslMeetingRequest | { command: 'share-changes'; meetingId: string; wanted(): boolean }, current: () => boolean, wanted?: () => boolean): Promise<boolean | string>
  /** Only Desktop can issue this grant, for the exact opening it validated. */
  reviewConsent?(request: Start): ReviewConsent | undefined
  abandonReview?(): void
  changes(signal?: AbortSignal, local?: LocalReview): Promise<string>
  validateLocal?(local: LocalReview, patch: string): Promise<void>
  validateUnattended?(): Promise<void>
  reviewersCurrent?(request: Start): boolean
  reviewers?(seat: GuestSeat, request: Start, current: () => boolean): Promise<string>
}

/** A launch owns one seat at a time. Only Desktop knows the seat and tab behind it. */
export class WslMeeting implements WslRelayEndpoint {
  invitation?: WslInvitation
  get available(): boolean { return this.live() }
  private seat: GuestSeat | undefined
  private consumed = -1
  private reviewPrompt?: WslHostPrompt | undefined
  private plan: DeliveryTarget | null = null
  private disposed = false
  private question: { key: string; result: Promise<boolean | string>; expires: number; waiting: number } | undefined
  private starting: { key: string; seat: GuestSeat; expires: number; consent?: ReviewConsent | undefined } | undefined
  private review: { seat: GuestSeat; id: string; consent: ReviewConsent } | undefined

  constructor(private readonly mailbox: GuestMailbox, private readonly deps: GuestDeps,
    private readonly current: () => { title: string; tag: string } | null, private readonly host?: WslHost) {}

  private live = (): boolean => !this.disposed && !!this.current()

  // A slow modal must not outlive the helper socket and silently perform the action. A retry
  // with identical arguments collects the answer and rechecks the live launch before acting.
  // `open`: what the request is about is still there. A question about a meeting that closed is withdrawn.
  private async permission(request: WslMeetingRequest, signal: AbortSignal, open = () => true, opening?: { expires: number }): Promise<WslMeetingResponse | null> {
    if (!this.host) return refuse('Desktop approval is unavailable.')
    const key = JSON.stringify(request)
    // A different command abandons the old prompt. Late clicks cannot grant it authority.
    if (this.question && (this.question.key !== key || this.question.expires <= Date.now())) this.question = undefined
    const current = (): boolean => this.live() && this.question === question && Date.now() < question.expires
    const question: NonNullable<typeof this.question> = this.question ??= {
      key, expires: opening?.expires ?? Infinity, waiting: 0,
      result: Promise.resolve().then(() => current() && this.host!.approve(request, () => current() && open(),
        () => current() && question.waiting > 0)).catch(() => false),
    }
    if (opening) opening.expires = question.expires
    question.waiting++
    const cancel = () => { if (this.question === question) this.question = undefined }
    signal.addEventListener('abort', cancel, { once: true })
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 20_000) })
    const answer = await Promise.race([timeout, question.result]).finally(() => {
      question.waiting--
      signal.removeEventListener('abort', cancel)
      clearTimeout(timer)
    })
    if (signal.aborted || !current()) {
      if (this.question === question) this.question = undefined
      return refuse('This request was cancelled.')
    }
    if (!open()) {
      this.question = undefined
      return refuse('That meeting is no longer open. Nothing was done.')
    }
    if (answer === null) return refuse('Desktop is still preparing the request or waiting for approval. Repeat the same command to finish. Do not run next yet.')
    this.question = undefined
    if (answer === 'busy') return refuse('Desktop was busy. Repeat the same command to finish.')
    return answer === true ? null : refuse(typeof answer === 'string' ? answer : 'The person did not allow this action in Desktop.')
  }

  private hostDeps(signal: AbortSignal, opening?: Start): GuestDeps {
    const deps = this.deps
    const pending = this.starting
    const review = this.review
    const active = (seat: GuestSeat) => this.live() && seat.closed === null && (opening
      ? !!pending && this.starting === pending && pending.seat === seat && Date.now() < pending.expires
        && pending.consent?.current() !== false
        && (!opening.reviewers || this.host?.reviewersCurrent?.(opening) !== false)
      : this.seat === seat && (!review || (review.seat === seat && review.id === seat.meetingId && review.consent.current())))
    return {
      ...deps,
      start: (...args) => {
        if (signal.aborted || !active(args[0])) return { error: 'This launch ended or its review permission changed.' }
        return deps.start(...args)
      },
      post: (...args) => !signal.aborted && active(args[0]) ? deps.post(...args) : refuse('This launch ended or its review permission changed.'),
      // A Linux patch must come from the same live session. Busy is retried by the mailbox.
      approveChanges: async (seat, wanted = () => true) => {
        // The helper can time out and retry while a question is visible. Only open a
        // question for a waiting caller, but keep its answer for the same live seat.
        const current = () => !signal.aborted && active(seat)
        if (!current() || !wanted()) return 'denied'
        if (opening && pending?.consent?.share) return 'allowed'
        if (!opening && review?.consent.share) return 'allowed'
        const answer = await this.host?.approve({ command: 'share-changes', meetingId: seat.meetingId, wanted }, current)
        if (!current()) return 'denied'
        return answer === 'busy' ? 'busy' : answer === true ? 'allowed' : 'denied'
      },
      ...(this.host?.validateLocal ? { wslLocalHost: {
        live: active,
        validate: this.host.validateLocal,
        ...(this.host.validateUnattended ? { validateUnattended: this.host.validateUnattended } : {}),
      } } : {}),
      changes: async (seat, signal, local) => {
        if (!this.host || signal?.aborted || !active(seat)) throw new Error('This WSL session ended or its review permission changed.')
        return this.host.changes(signal, local)
      },
    }
  }

  private abandonStart(): void {
    if (this.starting) this.mailbox.close(this.starting.seat.id, 'This start is no longer current.')
    this.starting = undefined
    this.host?.abandonReview?.()
  }

  private async start(value: Start, signal: AbortSignal): Promise<WslMeetingResponse> {
    if (!this.deps.ready() || !this.host) return refuse('Desktop is not ready to host meetings.')
    const { text, topic, changes, coWork, reviewers, prompt } = value
    if ((prompt.intent === 'confirm') !== !!this.host.external) return refuse('Invalid launch for this meeting request.')
    const plan = prompt.intent === 'deliver-pr' ? readDeliveryTarget(text) : null
    if (prompt.intent === 'deliver-pr' && (!plan || changes || !reviewers || coWork)) {
      return refuse('Start the delivery plan with -Reviewers, the required repository and branch header, and no patch.')
    }
    if (coWork !== (prompt.intent === 'co-work') && prompt.intent !== 'confirm') return refuse('Ask for /co-work in a new message to host a co-work meeting.')
    if (reviewers && !this.host.reviewers) return refuse('Desktop reviewers are unavailable.')
    if (this.seat?.closed === null) return refuse('Finish meeting ' + this.seat.meetingId + ' first.')
    if (!this.host.external && prompt.offset <= this.consumed) return refuse('Ask to host in a new message.')
    const key = JSON.stringify(value)
    if (this.starting && (key !== this.starting.key || Date.now() >= this.starting.expires)) this.abandonStart()
    if (!this.starting) {
      this.review = undefined
      const scoped = reviewers && !!this.host.reviewConsent
      const opening = { expires: scoped ? Date.now() + REVIEW_START_MS : Infinity }
      const denied = await this.permission(value, signal, undefined, opening)
      if (denied) return denied
      const tab = this.current()
      const consent = scoped ? this.host.reviewConsent?.(value) : undefined
      if (!tab || signal.aborted || this.disposed || Date.now() >= opening.expires || (scoped && !consent?.current())) {
        this.abandonStart()
        return refuse('The launch ended or its review permission changed.')
      }
      const { seat } = this.mailbox.invite('', tab.title, null, { kind: 'host', wsl: true, granted: false })
      this.mailbox.setDesktopTag(seat, tab.tag)
      this.starting = { key, seat, expires: opening.expires, consent }
    }
    const { seat, consent } = this.starting
    if (this.mailbox.startRunning(seat.id)) return refuse('A start is pending. Repeat the same command to finish.')
    // A manual host may take time to answer an active question. Only bound the wait between retries.
    if (!consent) this.starting.expires = Infinity
    const result = await handleGuestRequest(this.mailbox, this.hostDeps(signal, value), seat, 'start', { topic, text, coWork,
      ...(value.localReview ? { localReview: value.localReview } : { changes }) }, signal)
    if (this.starting?.seat !== seat) return refuse('This start was superseded.')
    if (!result.ok || !seat.meetingId) {
      const changed = reviewers && (consent?.current() === false || this.host.reviewersCurrent?.(value) === false)
      if (!result.retryStart || changed || signal.aborted || Date.now() >= this.starting.expires) this.abandonStart()
      else if (!consent) this.starting.expires = Date.now() + REVIEW_START_MS
      if (changed) return refuse('The request or reviewer settings changed. Ask again in a new message.')
      return { ok: result.ok, message: result.message }
    }
    this.starting = undefined
    this.seat = seat
    if (consent) this.review = { seat, id: seat.meetingId, consent }
    this.plan = plan
    this.consumed = prompt.offset
    if (this.disposed || !this.current()) {
      this.close()
      return refuse('This WSL session ended.')
    }
    if (reviewers) {
      const current = () => this.live() && seat.closed === null && this.seat === seat
      result.message += ' ' + await this.host.reviewers!(seat, value, current)
    }
    return result
  }

  private requesting = 0
  get meetingActive(): boolean {
    return this.requesting > 0 || !!this.invitation?.pending || (!!this.starting && Date.now() < this.starting.expires) || this.seat?.closed === null
  }

  async request(value: unknown, signal: AbortSignal): Promise<WslMeetingResponse> {
    this.requesting++
    try { return await this.dispatch(value, signal) } finally { this.requesting-- }
  }

  private join(tab: { title: string; tag: string }, id: string, role: string | null, offset: number, reserved = false): string | null {
    if (!this.deps.isOpen(id) || this.deps.isChat?.(id)) return `There is no open meeting ${id}.`
    // Neither an invitation nor joining by ID grants access to changes.
    const { seat } = this.mailbox.invite(id, tab.title, role, { wsl: true, granted: false })
    this.mailbox.setDesktopTag(seat, tab.tag)
    const failure = this.deps.join(seat, reserved)
    if (failure) {
      this.mailbox.close(seat.id, failure)
      return failure
    }
    this.mailbox.joined(seat)
    this.seat = seat
    this.review = undefined
    this.plan = null
    this.consumed = offset
    return null
  }

  private joined(seat: GuestSeat): WslMeetingResponse {
    this.mailbox.seen(seat)
    const id = seat.meetingId
    const joined = this.deps.isCoWork?.(id) ? `Joined co-work meeting ${id} as an attendee.` : `Joined meeting ${id} as a reviewer.`
    return { ok: true, message: joined + ' Stay in this turn. Run sh "$COPILOT_DESKTOP_MEETING_HELPER" next now and after each reply until the meeting closes.' }
  }

  private async dispatch(value: unknown, signal: AbortSignal): Promise<WslMeetingResponse> {
    if (!validRequest(value)) return refuse('Invalid WSL meeting command.')
    const tab = this.current()
    if (!tab || this.disposed || signal.aborted) return refuse('This WSL session is no longer available. Restart the tab.')
    if (value.command === 'accept') {
      // Claude Code, Codex and Antigravity have no message offsets. Their invitation is bound to this launch and used once.
      if (!this.deps.ready() || !this.invitation || this.seat?.closed === null
        || this.starting || (!this.host?.external && value.offset <= this.consumed)) return refuse('No live invitation. Stop and ask the host to retry in Desktop.')
      const error = this.invitation.accept(value.invitation, value.offset, (id, role) => this.join(tab, id, role, value.offset, true))
      return error ? refuse(error) : this.joined(this.seat!)
    }
    if (this.invitation?.pending) return refuse('A Desktop invitation is pending. Finish it before using other meeting commands.')
    if (value.command === 'pr-start') {
      if (!this.deps.ready() || this.host?.external || !this.host?.prStart || value.offset <= this.consumed
        || this.seat?.closed === null || this.starting) return refuse('Ask in a new Copilot message outside any meeting.')
      this.consumed = value.offset
      return this.host.prStart(value, () => this.live() && !signal.aborted && this.seat?.closed !== null && this.consumed === value.offset)
    }
    if (value.command === 'join' || (value.command === 'pr-reviewers' && value.action === 'start')) {
      if (this.starting) this.abandonStart()
      if (this.question && Number.isFinite(this.question.expires)) this.question = undefined
    }
    if (value.command === 'pr-reviewers') {
      if (!this.deps.ready() || !this.host?.prReviewers) return refuse('Desktop PR reviewers are unavailable.')
      if (value.action === 'start') {
        if ((value.prompt.intent === 'confirm') !== !!this.host.external) return refuse('Invalid launch for this review.')
        if (this.seat?.closed === null) return refuse('Finish the current meeting first.')
        if (value.retryOf !== undefined) {
          if (this.reviewPrompt?.offset !== value.prompt.offset || this.reviewPrompt.intent !== value.prompt.intent
            || value.prompt.offset !== this.consumed) return refuse('Retry in the original review turn.')
        } else if (!this.host.external && (value.prompt.intent === 'deliver-pr'
          ? !this.plan || value.prompt.offset !== this.consumed : value.prompt.offset <= this.consumed)) {
          return refuse('Ask for a new review or complete the agreed delivery in its original turn.')
        }
      }
      if (value.action !== 'status' && value.action !== 'wait') {
        const denied = await this.permission(value, signal)
        if (denied) return denied
      }
      const result = await this.host.prReviewers(value, () => this.live() && !signal.aborted, signal)
      if (result.ok && value.action === 'start') {
        this.reviewPrompt = value.retryOf ? undefined : value.prompt
        this.consumed = value.prompt.offset
        this.plan = null
      }
      return result
    }
    if (value.command === 'start') return this.start(value, signal)
    if (value.command === 'join') {
      if (!this.deps.ready()) return refuse('Desktop is still starting. Try again shortly.')
      const { id, role, offset } = value
      if (this.seat?.closed === null) {
        if (this.seat.kind === 'host' || this.seat.meetingId !== id) return refuse('Finish meeting ' + this.seat.meetingId + ' before joining another.')
        this.consumed = Math.max(offset, this.consumed)
      } else {
        if (!this.host?.external && offset <= this.consumed) return refuse('That seat is closed. Ask to join in a new message.')
        if (this.host?.external && this.deps.isOpen(id)) {
          const denied = await this.permission(value, signal, () => this.deps.isOpen(id))
          if (denied) return denied
        }
        const failure = this.join(tab, id, role, offset)
        if (failure) return refuse(failure)
      }
      return this.joined(this.seat!)
    }
    if (!this.seat) return refuse('You are not in a meeting. Ask to join by meeting ID in a new message.')
    if (this.seat.kind === 'host' && value.command === 'leave') return refuse('Use end to stop the meeting you host.')
    const openHost = this.seat.kind === 'host' && this.seat.closed === null && this.deps.isOpen(this.seat.meetingId)
    if ('localReview' in value || 'verifySnapshot' in value) {
      if (!openHost || !this.mailbox.localReview.active(this.seat)) return refuse('This action requires a live verified local review host.')
    }
    if (openHost && value.command === 'propose-close' && this.plan && !matchesWslPlan(this.plan, value.text)) {
      return refuse('Repeat the original delivery repository and branch header in the closing proposal.')
    }
    const review = this.review
    if (openHost && review && ['round', 'propose-close', 'retry-reviewer'].includes(value.command)
      && (review.seat !== this.seat || review.id !== this.seat.meetingId || !review.consent.current())) {
      return refuse('This review permission changed. End this meeting and start again.')
    }
    if (openHost && value.command === 'propose-close' && this.mailbox.localReview.active(this.seat)) {
      const seat = this.seat
      const round = this.deps.reviewRound?.(seat.meetingId)
      const local = round?.group.linuxReview
      if (!round || !local || local.host !== seat) return refuse('Missing Linux reviewer coverage. End without sign-off.')
      try {
        const descriptor = local.attached(this.mailbox)
        const changes = await this.deps.material(seat.meetingId, 'changes', round.view.round)
        if (!changes) return refuse('Missing local review material. Request a fresh round.')
        await local.validate(descriptor, changes)
        const receipt = this.mailbox.localReview.verify(this.mailbox, seat, this.deps.reviewRound?.(seat.meetingId) ?? null,
          round.view.round, changes, descriptor.snapshot)
        if (!receipt.ok || !JSON.parse(receipt.message).complete) return refuse('Incomplete reviewer coverage. Request a fresh full round.')
      } catch { return refuse('Linux review changed. Check the snapshot and review again.') }
    }
    if (openHost && !review && this.host?.external && ['round', 'propose-close', 'end', 'retry-reviewer'].includes(value.command)) {
      const seat = this.seat
      const denied = await this.permission(value, signal, () => this.seat === seat && seat.closed === null && this.deps.isOpen(seat.meetingId))
      if (denied) return denied
    }
    // Never forward arbitrary fields or a guest-selected wait time into Desktop's general guest command handler.
    const fields = value.command === 'show' ? { name: value.name, round: value.round, offset: value.offset, verifySnapshot: value.verifySnapshot }
      : value.command === 'round' || value.command === 'propose-close' ? { text: value.text, ...(value.localReview ? { localReview: value.localReview } : { changes: value.changes }) }
      : value.command === 'retry-reviewer' ? { seatId: value.seatId }
      : value.command === 'reply' ? { text: value.text } : value.command === 'next' ? { wait: 30 } : {}
    return handleGuestRequest(this.mailbox, this.seat.kind === 'host' ? this.hostDeps(signal) : this.deps, this.seat, value.command, fields, signal)
  }

  close(): void {
    if (this.disposed) return
    this.disposed = true
    this.invitation?.fail('disconnected')
    this.question = undefined
    this.host?.disconnect?.()
    if (this.starting) this.mailbox.close(this.starting.seat.id, 'The WSL session disconnected.')
    if (this.seat?.closed === null) {
      if (this.seat.kind === 'host') this.deps.end(this.seat)
      else this.deps.leave(this.seat)
      this.mailbox.close(this.seat.id, 'The WSL session disconnected. Restart the tab and ask to join again.')
    }
  }
}
