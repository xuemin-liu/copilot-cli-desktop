import type { MeetingDelivery } from './meeting.js'

/**
 * A follow-up review meeting the person asked for in the same message that started the meeting before it (issue #396):
 * "Start a hidden-reviewer meeting to review the plan. After the meeting agrees, implement and test the change, then start a
 * separate hidden-reviewer meeting for the uncommitted patch."
 *
 * Only the person starts a meeting, so `start` is refused while a session answers a Desktop-generated turn. The second
 * meeting of such a request is started while answering the first meeting's agreed close, which is such a turn. The person's
 * own prompt is therefore read once, when it authorizes the first `start`, and a one-shot grant carries that authority to
 * the first meeting's agreed close. Meeting messages, reviewer replies and the closure text are never read here, and a
 * meeting started from a grant never records another one.
 */

/** Same lifetime as a `/deliver-pr` grant. */
export const FOLLOW_UP_GRANT_MS = 2 * 60 * 60_000
/** A message too long to read whole is no request: a restriction past any cut could be missed. */
const MAX_PROMPT_CHARS = 8_000

const QUALIFIER = String.raw`(?:second|separate|another|follow[- ]?up)`
const START = String.raw`(?:start|open|host|run|hold|begin|launch|set\s+up|kick\s+off)`
/** Up to four words between the qualifier and the noun: "a separate hidden-reviewer meeting". */
const WORDS = String.raw`(?:[\w'’-]+\s+){0,4}?`

/** "start a separate hidden-reviewer meeting": an instruction that governs a qualified meeting. */
const SINGULAR = new RegExp(String.raw`\b${START}\s+(?:(?:a|an|the)\s+)?${QUALIFIER}\s+${WORDS}meeting\b`, 'i')
/** "start two review meetings": the whole request in one instruction. */
const PLURAL = new RegExp(String.raw`\b(?:start|open|host|run|hold)\s+two\s+${WORDS}meetings\b`, 'i')
/** Any mention of a qualified (or "two") meeting, to check what the clause says about it. */
const MENTION = new RegExp(String.raw`\b(?:${QUALIFIER}|two)\s+${WORDS}meetings?\b`, 'i')
/** The first meeting the same prompt asks for: "start a hidden-reviewer meeting", "review the plan in a meeting", "/review-meeting". */
const FIRST = [
  new RegExp(String.raw`\b${START}\s+(?:(?:a|an|the|one)\s+)?${WORDS}meeting\b`, 'i'),
  /\breview\b(?:\s+[\w'’-]+){0,6}?\s+in\s+a\s+(?:[\w-]+\s+){0,2}?meeting\b/i,
  /(?:^|\s)[/$]review-meeting\b/i,
]

/** Negations, including negated auxiliaries: "won't", "shouldn't", "cannot". */
const NEGATION = /\b(?:no|not|never|without|skip|avoid|cannot|instead\s+of|rather\s+than|don['’]?t|do\s+not|[a-z]+n['’]t)\b/i
/** A start inside a subordinate clause ("before you start a separate meeting, …") is not an instruction to start it. */
const SUBORDINATE = /\b(?:before|until|unless|whether|in\s+case|prior\s+to)\b/i
const CLAUSE_HEDGE = /\b(?:if\s+needed|if\s+necessary|maybe|perhaps)\b/i
const SENTENCE_CONDITION = /\b(?:whether|should\s+we|do\s+we\s+need|if\s+(?:i|we|you)|once\s+i|when\s+i|unless|only\s+if)\b/i
const ONE_MEETING = /\b(?:only\s+one\s+meeting|single\s+meeting|one\s+meeting\s+only|no\s+(?:second|other|another|separate|follow[- ]?up|more)\s+meetings?)\b/i
/** The person keeps the decision for later: nothing in the message authorizes the follow-up now. */
const FRESH_APPROVAL = /\b(?:ask\s+me|check\s+with\s+me|confirm\s+with\s+me|let\s+me\s+(?:know|decide|confirm|approve)|wait\s+for\s+(?:me|my)|my\s+(?:approval|ok|okay|go-ahead|confirmation|sign-off|permission|consent)|(?:ask|get|need|obtain|request)\s+(?:for\s+)?(?:my\s+|the\s+person['’]s\s+)?(?:permission|approval|consent|sign-off|go-ahead)|(?:if|once|when|after|until)\s+i\s+(?:approve|confirm|say|agree|review|give)|say\s+yes)\b/i

/** Quoted or code material is an example, not an instruction. */
function instructionText(prompt: string): string {
  return prompt
    .replace(/\r\n?/g, '\n')
    .replace(/(```|~~~)[\s\S]*?(?:\1|$)/g, ' ')
    .replace(/`[^`\n]*`/g, ' ')
    .replace(/"[^"\n]*"/g, ' ')
    .replace(/“[^”\n]*”/g, ' ')
    .split('\n').filter((line) => !/^\s*>/.test(line)).join('\n')
}

const sentencesOf = (text: string): string[] => text.split(/(?<=[.!?;])\s+|\n+/).map((sentence) => sentence.trim()).filter(Boolean)
const clausesOf = (sentence: string): string[] => sentence.split(/[,:]|\s(?:but|and|then)\s/i).map((clause) => clause.trim()).filter(Boolean)

/**
 * Whether the person's own prompt asks, as an instruction, for a separate meeting after the one being started now. Read like
 * `prLoopRequest`: conservative, so a missed request only means the agent asks the person again.
 *
 * Not a request: a standalone "start a follow-up meeting" (that is the one meeting being started now), a mention of a past
 * meeting, a question, a condition on the person ("if I approve", "ask me first"), a negation, quoted or code examples, and
 * two-phase phrasing without a qualifier ("then start a code review meeting").
 */
export function followUpMeetingRequested(prompt: string | null): boolean {
  if (typeof prompt !== 'string' || prompt.length > MAX_PROMPT_CHARS) return false
  const text = instructionText(prompt)
  if (ONE_MEETING.test(text) || FRESH_APPROVAL.test(text)) return false
  let firstRequested = false
  let requested = false
  for (const sentence of sentencesOf(text)) {
    const conditional = sentence.endsWith('?') || SENTENCE_CONDITION.test(sentence)
    for (const clause of clausesOf(sentence)) {
      const mention = MENTION.exec(clause)
      if (mention) {
        const lead = clause.slice(0, mention.index + mention[0].length)
        if (conditional || CLAUSE_HEDGE.test(clause) || NEGATION.test(lead) || SUBORDINATE.test(lead)) return false
        if (PLURAL.test(clause) || (firstRequested && SINGULAR.test(clause))) requested = true
      } else if (!conditional && FIRST.some((pattern) => {
        // A negated or hypothetical earlier meeting is not a first request.
        const first = pattern.exec(clause)
        return first !== null && !NEGATION.test(clause.slice(0, first.index + first[0].length))
      })) firstRequested = true
    }
  }
  return requested
}

export interface FollowUpMeetingGrant {
  /** The meeting whose agreed close may start the follow-up. */
  meetingId: string
  sessionId: string
  profileId: string
  expiresAt: number
  /** Latched when the meeting closed with agreement: the hub forgets closed meetings long before the grant expires. */
  agreed?: true
}

/** What `start` sees when it runs from a Desktop-generated turn; main gathers it, so every condition is tested here. */
export interface FollowUpMatchContext {
  now: number
  /** A Copilot tab of the desktop's own (not another CLI's). */
  native: boolean
  /** The bound CLI session id, or null when the tab's binding is not `bound`. */
  boundSessionId: string | null
  bindingReady: boolean
  profileId: string
  /** The journal run of the meeting turn being answered. */
  journal: {
    /** The run's session is the tab's current session process. */
    sameSession: boolean
    sessionId: string
    meetingId: string
    stopping: boolean
    promptsBefore?: number | undefined
    deliveryId?: string | undefined
  } | null
  desktopPromptCount: number
  /** The session is answering the person, not the desktop. */
  personPromptActive: boolean
  /** The meeting delivery whose turn is running. */
  wake: Pick<MeetingDelivery, 'meetingId' | 'kind' | 'id'> | null
}

/** One grant per tab, used at most once, from exactly the agreed close of the meeting it was recorded for. */
export class FollowUpMeetingGrants {
  private readonly grants = new Map<string, FollowUpMeetingGrant>()

  get(tabId: string): FollowUpMeetingGrant | undefined { return this.grants.get(tabId) }

  record(tabId: string, input: { meetingId: string; sessionId: string; profileId: string; now: number }): FollowUpMeetingGrant {
    const grant: FollowUpMeetingGrant = { meetingId: input.meetingId, sessionId: input.sessionId, profileId: input.profileId, expiresAt: input.now + FOLLOW_UP_GRANT_MS }
    this.grants.set(tabId, grant)
    return grant
  }

  match(tabId: string, context: FollowUpMatchContext): FollowUpMeetingGrant | null {
    const grant = this.grants.get(tabId)
    const { journal, wake } = context
    if (!grant || grant.agreed !== true || grant.expiresAt <= context.now) return null
    if (!context.native || !context.bindingReady || context.boundSessionId !== grant.sessionId || context.profileId !== grant.profileId) return null
    if (!journal || !journal.sameSession || journal.sessionId !== grant.sessionId || journal.meetingId !== grant.meetingId || journal.stopping) return null
    if (journal.promptsBefore === undefined || !(context.desktopPromptCount > journal.promptsBefore)) return null
    if (context.personPromptActive) return null
    if (!wake || wake.kind !== 'agreed' || wake.meetingId !== grant.meetingId) return null
    if (typeof wake.id !== 'string' || wake.id.length === 0 || journal.deliveryId !== wake.id) return null
    return grant
  }

  /** The follow-up meeting exists: this grant is spent. */
  consume(tabId: string, grant: FollowUpMeetingGrant): void {
    if (this.grants.get(tabId) === grant) this.grants.delete(tabId)
  }

  clear(tabId: string): void { this.grants.delete(tabId) }

  /** Latch agreement when the grant's meeting closes; any other close, or expiry, ends the grant. */
  meetingChanged(now: number, isOpen: (meetingId: string) => boolean, agreedPost: (meetingId: string, tabId: string) => string | null): void {
    for (const [tabId, grant] of this.grants) {
      if (now >= grant.expiresAt) this.grants.delete(tabId)
      else if (grant.agreed !== true && !isOpen(grant.meetingId)) {
        if (agreedPost(grant.meetingId, tabId) === null) this.grants.delete(tabId)
        else grant.agreed = true
      }
    }
  }

  /** The agreed close's turn ended (answered, failed or unconfirmed): a closed meeting is never asked again. */
  wakeEnded(tabId: string, delivery: Pick<MeetingDelivery, 'meetingId' | 'kind'> | null): void {
    const grant = this.grants.get(tabId)
    if (grant && delivery?.kind === 'agreed' && delivery.meetingId === grant.meetingId) this.grants.delete(tabId)
  }
}
