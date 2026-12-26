import { MEETING_MARKER_PREFIX } from './meeting-messages.js'
import { SessionActivityTracker } from './session-activity.js'

/**
 * Reads one session's live event-log records to tell what each prompt was and what Copilot answered.
 *
 * Observed in local logs (CLI 1.0.80 to 1.0.103): a `user.message` and every `assistant.message` it caused share
 * `data.interactionId`; one prompt spans several `assistant.turn_end` records (one per model call), so the answer is complete
 * only when the session goes idle. Newer CLIs mark the answer with `phase: "final_answer"`; older ones do not, and there the
 * answer is the last message with text and no tool requests. A `session.error` that the activity tracker takes for the turn's
 * end means the model failed: the session goes idle with nothing answered, whatever text came before it. One during a running
 * turn changes nothing, for the tracker or here. Records of subagents (`agentId`, `parentToolCallId`) are not the session's own
 * conversation and are skipped, as the activity tracker does.
 */

interface TurnRecord {
  id?: unknown
  type?: unknown
  agentId?: unknown
  data?: {
    parentToolCallId?: unknown
    content?: unknown
    interactionId?: unknown
    turnId?: unknown
    messageId?: unknown
    phase?: unknown
    toolRequests?: unknown
    chunkIndex?: unknown
    chunkCount?: unknown
    totalNanoAiu?: unknown
    totalPremiumRequests?: unknown
    message?: unknown
  }
}

/** What a session has used so far, from its latest `session.usage_checkpoint` (running totals for the session). */
export interface MeetingUsage { nanoAiu: number; premiumRequests: number }

export interface PromptSeen {
  content: string
  /** The desktop typed it (a meeting message); otherwise the person did. */
  desktop: boolean
}

/** How an interaction ended: a final answer, a model failure (`session.error`), or an abort (Ctrl+C / Esc). */
export type TurnEnd = 'final' | 'error' | 'abort'

/**
 * `failure`: the model's error when the turn failed instead of answering; its `reply` is then no answer.
 * The rest serves desktop sends that need exact provenance (keep going, scheduled prompts):
 * - `nonce`: the exact first line the desktop expected and the prompt carried, or null;
 * - `interactionId`: the CLI's id of the interaction, or null when it recorded none;
 * - `rootTool`: whether the session itself (not a subagent) started a tool in this interaction;
 * - `finalMessage`: the answer marked `final_answer`, or else the last root message if it asked for no tools; never an
 *   earlier message, so a line in a message the agent moved on from does not count.
 * - `confirmedDeliveryId`: the expected Desktop delivery this prompt positively matched, or null on the marker fallback.
 */
export interface CompletedTurn extends PromptSeen {
  confirmedDeliveryId: string | null
  reply: string
  failure: string | null
  end: TurnEnd
  nonce: string | null
  interactionId: string | null
  rootTool: boolean
  finalMessage: string | null
}

/** The reply a finished turn gives to the delivery the desktop typed, or null when that prompt was never confirmed. */
export function confirmedMeetingReply(turn: CompletedTurn | null): string | null {
  return turn?.desktop ? turn.reply : null
}

/**
 * Whether a finished turn answers exactly this round message, for a receipt that must not guess. The recorded prompt
 * has to be this delivery and carry its meeting and round heading: an older CLI's paste placeholder matches the
 * expectation and proves neither. The turn has to end with an answer of its own, not an earlier remark it moved on from.
 */
export function verifiedMeetingReply(turn: CompletedTurn | null, delivery: { id?: string | undefined; meetingId: string; round: number }): boolean {
  if (!turn?.desktop || delivery.id === undefined || turn.confirmedDeliveryId !== delivery.id) return false
  if (turn.end !== 'final' || turn.failure !== null || !turn.finalMessage?.trim()) return false
  return promptFirstLine(turn.content) === `${MEETING_MARKER_PREFIX}${delivery.meetingId} · round ${delivery.round} · from the desktop]`
}

interface Interaction extends PromptSeen {
  id: string | null
  recordEnd: number | null
  /** The expected Desktop delivery id positively matched by this prompt (not the generic meeting-marker fallback). */
  confirmedDeliveryId: string | null
  final: string | null
  last: string | null
  /** The latest root message, whatever it was, and whether it asked for tools. */
  latest: { content: string; tools: boolean } | null
  failure: string | null
  aborted: boolean
  rootTool: boolean
  nonce: string | null
  chunks: Map<string, { count: number; parts: string[] }>
}

const MAX_CHUNKS = 64
const SIGNATURE_CHARS = 200
const MAX_FAILURE_CHARS = 300

/** The first non-empty line of a prompt, trimmed, as an exact desktop send's nonce line is compared. */
export function promptFirstLine(text: string): string {
  return (text.replace(/\r\n?/g, '\n').split('\n').find(line => line.trim()) ?? '').trim()
}

/** The start of a prompt's first line, compared the way the CLI records a bracketed paste. */
function promptSignature(text: string): string {
  return (text.replace(/\r\n?/g, '\n').split('\n').find(line => line.trim()) ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, SIGNATURE_CHARS)
}
/** Older CLIs recorded a large paste as a placeholder instead of its text. */
const PASTE_PLACEHOLDER = /^\[Paste(?:d text| #\d)/

/** Metadata only: never retain prompt, reply, tool arguments, or arbitrary record fields here. */
interface TurnEventDiagnostic { type: string; live: boolean; eventId: string | null; interactionId: string | null; turnId: string | null }

export interface MeetingTurnDiagnostic {
  live: boolean | null
  currentInteractionId: string | null
  currentDesktop: boolean | null
  expectingDesktop: boolean
  lastEvent: TurnEventDiagnostic | null
  lastClearedCurrent: { reason: string; event: TurnEventDiagnostic | null } | null
}

export class MeetingTurnReader {
  private current: Interaction | null = null
  private expectingDesktop = false
  private expectedSignature: string | null = null
  /** An exact desktop send: only a prompt whose whole first line is this counts, never a placeholder or a prefix. */
  private expectedExact: string | null = null
  private expectedDeliveryId: string | null = null
  private desktopPrompts = 0
  private usageValue: MeetingUsage | null = null
  private usageChanged = false
  private lastEvent: TurnEventDiagnostic | null = null
  private lastClearedCurrent: MeetingTurnDiagnostic['lastClearedCurrent'] = null
  /** Decides when an error ends a turn, so this never disagrees with the session's activity. */
  private readonly activity = new SessionActivityTracker()

  get diagnostic(): MeetingTurnDiagnostic {
    return {
      live: this.lastEvent?.live ?? null,
      currentInteractionId: this.current?.id?.slice(0, 128) ?? null,
      currentDesktop: this.current?.desktop ?? null,
      expectingDesktop: this.expectingDesktop,
      lastEvent: this.lastEvent,
      lastClearedCurrent: this.lastClearedCurrent,
    }
  }

  get startRejection(): string | null {
    if (this.answeringPerson) return null
    return this.current?.desktop
      ? 'Cannot start a meeting while answering this Desktop-generated turn. A requested follow-up needs Desktop confirmation during the original meeting\'s agreed close. Ask the person for a new message to start another meeting.'
      : 'Cannot start a meeting: no active user turn observed in the monitored session. Start a meeting only when the person asks for one in their own message.'
  }

  /** A new monitor/process, or a gap in the log, cannot inherit authorization or an expected Desktop prompt. */
  reset(reason: string): void {
    this.lastClearedCurrent = { reason, event: this.lastEvent }
    this.lastEvent = null
    this.current = null
    this.expectingDesktop = false
    this.expectedSignature = null
    this.expectedExact = null
    this.expectedDeliveryId = null
    this.usageValue = null
    this.usageChanged = false
    this.activity.reset()
  }

  /** The session's latest usage totals, from its history or since; null before any checkpoint. */
  get usage(): MeetingUsage | null { return this.usageValue }

  /** The totals, once, when a record read live changed them. */
  takeUsageChange(): MeetingUsage | null {
    if (!this.usageChanged) return null
    this.usageChanged = false
    return this.usageValue
  }

  /**
   * The desktop is about to type `text`. Only a recorded prompt that matches it is the desktop's: typed input can be lost,
   * and the person's next, unrelated message must not be taken as the answer to it.
   */
  expectDesktopPrompt(text?: string, deliveryId?: string): void {
    this.expectingDesktop = true
    this.expectedSignature = text === undefined ? null : promptSignature(text)
    this.expectedExact = null
    this.expectedDeliveryId = typeof deliveryId === 'string' && deliveryId.length > 0 ? deliveryId : null
  }
  /**
   * The desktop is about to type a prompt whose first line is `firstLine`, a line with a nonce of its own. Only a recorded prompt
   * whose first line is exactly that is the desktop's: a paste placeholder, a matching prefix or the meeting marker is not.
   */
  expectExactDesktopPrompt(firstLine: string): void {
    this.expectingDesktop = true
    this.expectedSignature = null
    this.expectedExact = firstLine.trim()
    this.expectedDeliveryId = null
  }
  /** A cancelled paste must not consume the next prompt the person sends. */
  cancelExpectedDesktopPrompt():void { this.expectingDesktop=false; this.expectedSignature=null; this.expectedExact=null; this.expectedDeliveryId=null }

  /** How many prompts were recorded as the desktop's; a delivery is confirmed when this grows. */
  get desktopPromptCount(): number { return this.desktopPrompts }

  /** The expected delivery id positively matched by the live Desktop turn being answered, or null on marker fallback or idle. */
  get confirmedDesktopDeliveryId(): string | null {
    return this.current?.desktop ? this.current.confirmedDeliveryId : null
  }

  private matchesExpected(content: string): boolean {
    if (!this.expectingDesktop) return false
    if (this.expectedExact !== null) return this.expectedExact !== '' && promptFirstLine(content) === this.expectedExact
    if (this.expectedSignature === null) return true
    const recorded = promptSignature(content)
    return PASTE_PLACEHOLDER.test(recorded) || (this.expectedSignature !== '' && recorded.startsWith(this.expectedSignature))
  }

  /** Whether the prompt being answered now came from the person. */
  get answeringPerson(): boolean {
    return this.activePersonPrompt !== null
  }

  /** The live user prompt, for commands authorized by what the person asked. */
  get activePersonPrompt(): string | null {
    return this.current && !this.current.desktop ? this.current.content : null
  }

  get activePersonPromptEnd(): number | null {
    return this.current && !this.current.desktop ? this.current.recordEnd : null
  }

  /** Stable for this interaction, distinct even for identical prompts without a log offset. */
  get activePersonTurn(): object | null {
    return this.current && !this.current.desktop ? this.current : null
  }

  /**
   * Returns the prompt when the record is a new one, so joins can be read from what the person typed. History read when the
   * session (re)starts is not `live`: it only tells the usage so far, never a prompt to act on.
   */
  consume(line: string, live = true, recordEnd: number | null = null, onMalformedPrompt?: () => void): PromptSeen | null {
    let record: TurnRecord
    try { record = JSON.parse(line) } catch { return null }
    if (!record || typeof record !== 'object' || record.agentId || record.data?.parentToolCallId) return null
    const activity = this.activity.consume(line)
    const data = record.data ?? {}
    // Only known event names, and bounded identifiers, go into rejection diagnostics.
    const type = typeof record.type === 'string' && /^(?:user\.message|assistant\.(?:message|turn_start|turn_end)|session\.(?:start|resume|usage_checkpoint|error)|tool\.execution_(?:start|complete)|abort)$/.test(record.type) ? record.type : 'other'
    const identifier = (value: unknown): string | null => typeof value === 'string' ? value.slice(0, 128) : null
    this.lastEvent = { type, live, eventId: identifier(record.id), interactionId: identifier(data.interactionId), turnId: identifier(data.turnId) }
    if (record.type === 'session.usage_checkpoint') {
      const count = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
      this.usageValue = { nanoAiu: count(data.totalNanoAiu), premiumRequests: count(data.totalPremiumRequests) }
      this.usageChanged = live
      return null
    }
    if (!live) return null
    if (record.type === 'user.message') {
      if (typeof data.content !== 'string') {
        onMalformedPrompt?.()
        return null
      }
      const exact = this.expectedExact
      const matched = this.matchesExpected(data.content)
      const confirmedDeliveryId = matched ? this.expectedDeliveryId : null
      const desktop = matched || data.content.startsWith(MEETING_MARKER_PREFIX)
      // A recorded prompt settles the expectation either way: an unmatched one means the typed input never arrived.
      this.cancelExpectedDesktopPrompt()
      if (desktop) this.desktopPrompts++
      this.current = { id: typeof data.interactionId === 'string' ? data.interactionId : null, recordEnd, content: data.content, desktop, confirmedDeliveryId, final: null, last: null,
        latest: null, failure: null, aborted: false, rootTool: false, nonce: matched && exact !== null ? exact : null, chunks: new Map() }
      return { content: data.content, desktop }
    }
    if (record.type === 'abort') {
      if (this.current) this.current.aborted = true
      return null
    }
    if (record.type === 'tool.execution_start') {
      if (this.current) this.current.rootTool = true
      return null
    }
    if (record.type === 'session.error') {
      if (this.current && activity === 'idle') this.current.failure = (typeof data.message === 'string' ? data.message.trim().slice(0, MAX_FAILURE_CHARS) : '') || 'The model failed.'
      return null
    }
    if (record.type === 'assistant.turn_start' && this.current) this.current.failure = null
    if (record.type !== 'assistant.message' || !this.current) return null
    const interaction = this.current
    if (interaction.id !== null && typeof data.interactionId === 'string' && data.interactionId !== interaction.id) return null
    const content = this.joinChunks(interaction, data)
    if (content === null) return null
    const tools = Array.isArray(data.toolRequests) && data.toolRequests.length > 0
    interaction.latest = { content, tools }
    if (data.phase === 'final_answer') interaction.final = content
    else if (content.trim() && !tools) interaction.last = content
    return null
  }

  /** The session went idle: the prompt being answered is done. Null when there was none (or it was already reported). */
  finish(reason = 'idle'): CompletedTurn | null {
    const interaction = this.current
    this.current = null
    if (!interaction) return null
    this.lastClearedCurrent = { reason, event: this.lastEvent }
    const latest = interaction.latest
    const finalMessage = interaction.final ?? (latest && !latest.tools && latest.content.trim() ? latest.content : null)
    return {
      content: interaction.content, desktop: interaction.desktop, confirmedDeliveryId: interaction.confirmedDeliveryId,
      reply: interaction.final ?? interaction.last ?? '', failure: interaction.failure,
      end: interaction.aborted ? 'abort' : interaction.failure !== null ? 'error' : 'final',
      nonce: interaction.nonce, interactionId: interaction.id, rootTool: interaction.rootTool, finalMessage,
    }
  }

  /** A message split into chunks (none observed so far, but the fields exist) counts once all its chunks are in. */
  private joinChunks(interaction: Interaction, data: NonNullable<TurnRecord['data']>): string | null {
    if (typeof data.content !== 'string') return null
    const count = typeof data.chunkCount === 'number' && Number.isInteger(data.chunkCount) ? data.chunkCount : 1
    if (count <= 1 || typeof data.messageId !== 'string') return data.content
    const index = typeof data.chunkIndex === 'number' && Number.isInteger(data.chunkIndex) ? data.chunkIndex : -1
    if (count > MAX_CHUNKS || index < 0 || index >= count) return null
    const entry = interaction.chunks.get(data.messageId) ?? { count, parts: [] }
    entry.parts[index] = data.content
    interaction.chunks.set(data.messageId, entry)
    if (entry.parts.filter((part) => part !== undefined).length < count) return null
    interaction.chunks.delete(data.messageId)
    return entry.parts.join('')
  }
}
