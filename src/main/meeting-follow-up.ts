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
/** Modifiers that can sit between the start verb / qualifier and "meeting": never arbitrary nouns like "tab for the". */
const MODIFIER = String.raw`(?:hidden[- ]?reviewer|hidden|reviewer|review|plan|code|patch|diff|pr|design|follow[- ]?up|followup|separate|second|another|final|quick|short|brief|full|dedicated|standalone|independent|local|uncommitted|implementation|initial|first)`
const MODIFIERS = String.raw`(?:${MODIFIER}\s+){0,3}`
/** An instruction opens its clause: "then start …", "please start …", not "I previously planned to start …". */
const LEAD = String.raw`^(?:(?:please|then|now|also|next|first|finally|lastly|afterwards|so|and|you\s+can|can\s+you|could\s+you|would\s+you)\s+)*`

/** "then start a separate hidden-reviewer meeting": an instruction that governs a qualified meeting. */
const SINGULAR = new RegExp(String.raw`${LEAD}${START}\s+(?:(?:a|an|the)\s+)?${QUALIFIER}\s+${MODIFIERS}meeting\b`, 'i')
/** "start two review meetings": the whole request in one instruction. */
const PLURAL = new RegExp(String.raw`${LEAD}(?:start|open|host|run|hold)\s+two\s+${MODIFIERS}meetings\b`, 'i')
/** Any mention of a qualified (or "two") meeting, to check what the clause says about it. */
const MENTION = new RegExp(String.raw`\b(?:${QUALIFIER}|two)\s+${MODIFIERS}meetings?\b`, 'i')
/** The first meeting the same prompt asks for: "start a hidden-reviewer meeting", "review the plan in a meeting", "/review-meeting". */
const FIRST = [
  new RegExp(String.raw`${LEAD}${START}\s+(?:(?:a|an|the|one)\s+)?${MODIFIERS}meeting\b`, 'i'),
  new RegExp(String.raw`${LEAD}review\b(?:\s+[\w'’-]+){0,6}?\s+in\s+a\s+${MODIFIERS}meeting\b`, 'i'),
  new RegExp(String.raw`${LEAD}(?:use\s+)?[/$]review-meeting\b`, 'i'),
]
/** Tail allowed after a first-meeting match when a later "it" or "the reviewers" refers back to it without ambiguity. */
const CLEAN_FIRST_TAIL = /^\s*(?:(?:to\s+review|for)\s+(?:(?:the|this|my|our)\s+)?(?:plan|proposal|design|changes|change|patch|diff|pr|code|implementation))?\s*[.!:]?$/i

/** Negations, including negated auxiliaries: "won't", "shouldn't", "cannot". */
const NEGATION = /\b(?:no|not|never|without|skip|avoid|cannot|instead\s+of|rather\s+than|don['’]?t|do\s+not|[a-z]+n['’]t)\b/i
/** A start inside a subordinate clause ("before you start a separate meeting, …") is not an instruction to start it. */
const SUBORDINATE = /\b(?:before|until|unless|whether|in\s+case|prior\s+to)\b/i
const CLAUSE_HEDGE = /\b(?:if\s+needed|if\s+necessary|maybe|perhaps)\b/i
const SENTENCE_CONDITION = /\b(?:whether|should|do\s+we\s+need|only|unless|otherwise|else|except)\b/i
/**
 * The only condition a follow-up may carry is agreement of the first meeting itself. Anything else ("if the plan is
 * rejected", "after I reply", "unless it agrees", "until it agrees", "contingent on CI passing") is not established by the
 * agreed close, so the prompt grants nothing.
 */
const ALWAYS_UNPROVEN = /\b(?:unless|until|in\s+case|before|prior\s+to|upon|await(?:ing)?|wait\s+for|pending|following|requiring|requires|depends?\s+on|(?:contingent|dependent|depending|conditioned)\s+(?:on|upon)|subject\s+to|on\s+condition\s+that|as\s+long\s+as|so\s+long\s+as|given\s+that)\b/i
const CONDITION = new RegExp(String.raw`\b(?:if|once|when|whenever|after|as\s+soon\s+as|provided|assuming)\b|${ALWAYS_UNPROVEN.source}`, 'i')
const CONDITION_GLOBAL = new RegExp(CONDITION.source, 'gi')
const AGREEMENT_VERB = String.raw`(?:(?:has|have|is|are|was|were)\s+)?(?:agree[sd]?|approve[sd]?|accept(?:s|ed)?|signs?\s+off|signed\s+off|reach(?:es|ed)\s+agreement|close[sd]?\s+(?:with\s+agreement|as\s+agreed))`
/** Unambiguous reference to the meeting itself, valid even after another sentence. */
const EXPLICIT_MEETING_SUBJECT = String.raw`(?:the|this|that|our)\s+(?:(?:first|initial|plan(?:[- ]review)?|hidden[- ]?reviewer)\s+)?meeting|(?:the|this|that|our)\s+(?:first|initial|plan)\s+review`
/** Pronouns and group references that are unambiguous only right after a clean first-meeting sentence or clause. */
const CONTEXTUAL_MEETING_SUBJECT = String.raw`it|(?:the\s+)?(?:hidden[- ]?)?reviewers|all\s+(?:the\s+)?(?:hidden[- ]?)?reviewers|(?:the|this|that)\s+plan`
const MET_EXPLICIT_AGREED_CLOSE = new RegExp(String.raw`^\s*(?:${EXPLICIT_MEETING_SUBJECT})\s+${AGREEMENT_VERB}\s*[.!?]?$`, 'i')
const MET_CONTEXTUAL_AGREED_CLOSE = new RegExp(String.raw`^\s*(?:${CONTEXTUAL_MEETING_SUBJECT})\s+${AGREEMENT_VERB}\s*[.!?]?$`, 'i')
/** Block-level markup, multi-backtick spans, or escaped quotes make example boundaries uncertain. */
const UNSAFE_MARKUP = /`{2,}|~~~|\\["'`]|<!--|<\/?(?:pre|code|blockquote)\b|(?:^|\n)(?:\s*>| {4}|\t)/i
/** Example or hypothetical framing means the prompt is illustrating wording, not authorizing a follow-up. */
const EXAMPLE_FRAMING = /\b(?:for\s+example|for\s+instance|e\.g\.|such\s+as|(?:example|sample)\s+wording|hypothetical(?:ly)?|imagine|suppose|pretend|what\s+if)\b|(?:^|\n)\s*(?:example|sample|demo)\s*:/i
/** Verbs that start the post-agreement action step rather than continuing a comma-separated prerequisite list. */
const IMPERATIVE_WORK = /^(?:(?:please|then|now|also|next|finally|afterwards)\s+)*(?:implement|code|apply|write|edit|update|make|build|test|fix|refactor|prepare|start|open|host|run|hold|begin|launch|set\s+up|kick\s+off|use\s+[/$]|review|address|resolve|handle|one\s+for)\b/i
/** Trailing git-safety qualifiers on an action clause ("without pushing") that do not negate starting a meeting. */
const SAFE_TRAILING_WITHOUT = /\s+\bwithout\s+(?:committing|pushing|merging)\b/gi
const ONE_MEETING = /\b(?:only\s+one\s+meeting|single\s+meeting|one\s+meeting\s+only|no\s+(?:second|other|another|separate|follow[- ]?up|more)\s+meetings?)\b/i
/** The person keeps the decision for later: nothing in the message authorizes the follow-up now. */
const FRESH_APPROVAL = new RegExp([
  String.raw`ask\s+me`, String.raw`check\s+with\s+me`, String.raw`confirm\s+with\s+me`, String.raw`hear\s+from\s+me`, String.raw`from\s+me\b`,
  String.raw`let\s+me\s+(?:know|decide|confirm|approve)`, String.raw`wait\s+for\s+(?:me|my)`,
  String.raw`my\s+(?:approval|ok|okay|go-ahead|confirmation|sign-off|permission|consent|reply|answer|response|decision|word)`,
  String.raw`(?:ask|get|need|obtain|request)\s+(?:for\s+)?(?:my\s+|the\s+person['’]s\s+)?(?:permission|approval|consent|sign-off|go-ahead)`,
  String.raw`(?:if|once|when|whenever|after|until|unless|before|as\s+soon\s+as)\s+i(?:['’](?:ve|m|ll|d))?\b`, String.raw`say\s+yes`,
].map((alternative) => String.raw`\b${alternative}`).join('|'), 'i')

const isWord = (char: string | undefined): boolean => char !== undefined && /[\w'’]/.test(char)
const isAlphaNum = (char: string | undefined): boolean => char !== undefined && /\w/.test(char)

/** Linear-time removal of paired inline spans; returns null if a span is unclosed or quotes a meeting reference. */
function stripInlineSpans(text: string, open: string, close: string, apostrophe: boolean): string | null {
  let out = ''
  let cursor = 0
  while (cursor < text.length) {
    const start = text.indexOf(open, cursor)
    if (start === -1) return out + text.slice(cursor)
    if (open === close && (apostrophe ? isWord(text[start - 1]) : isAlphaNum(text[start - 1]))) {
      out += text.slice(cursor, start + 1)
      cursor = start + 1
      continue
    }
    let end = text.indexOf(close, start + 1)
    while (end !== -1 && (
      (apostrophe && isAlphaNum(text[end - 1]) && isAlphaNum(text[end + 1]))
      || (open === close && (apostrophe ? isWord(text[end + 1]) : isAlphaNum(text[end + 1])))
    )) end = text.indexOf(close, end + 1)
    if (end === -1) return null
    const inside = text.slice(start + 1, end)
    if (/\bmeetings?\b/i.test(inside)) return null
    out += `${text.slice(cursor, start)} `
    cursor = end + 1
  }
  return out
}

/**
 * Strip benign inline quotes/code (such as `` `npm test` `` or `"my-plan"`), or return null when the prompt contains
 * block-level code/HTML/quotes, unclosed delimiters, or quoted meeting examples whose boundaries are uncertain.
 */
function instructionText(prompt: string): string | null {
  const normalized = prompt.replace(/\r\n?/g, '\n')
  if (UNSAFE_MARKUP.test(normalized)) return null
  let text: string | null = normalized
  for (const [open, close, apostrophe] of [
    ['`', '`', false],
    ['“', '”', false],
    ['"', '"', false],
    ['‘', '’', true],
    ["'", "'", true],
  ] as const) {
    text = stripInlineSpans(text, open, close, apostrophe)
    if (text === null) return null
  }
  return text
}

function sentencesOf(text: string): string[] {
  // Keep soft line wraps inside the same sentence so conditions and prohibitions before a line break stay attached.
  const unwrapped = text
    .replace(/([,:\-—]|\b(?:and|or|but|if|once|when|after|before|until|unless|not|never|don['’]?t))\s*\n+/gi, '$1 ')
    .replace(/\n(?!\s*\n|\s*(?:[-*+]|\d+[.)])\s)/g, ' ')
  return unwrapped
    .split(/(?<=[.!?;])\s+|\n+/)
    .map((sentence) => sentence.replace(/^(?:[-*+]|\d+[.)])\s+/, '').trim())
    .filter(Boolean)
}

interface Clause { text: string; conj: boolean }

function splitActionClauses(segment: string): Clause[] {
  const clauses: Clause[] = []
  const leading = /^(?:and|or)\s+/i.exec(segment)
  let conj = leading !== null
  let rest = (leading ? segment.slice(leading[0].length) : segment).trim()
  while (rest) {
    const sep = /\s+and\s+/i.exec(rest)
    if (!sep) { clauses.push({ text: rest, conj }); break }
    const head = rest.slice(0, sep.index).trim()
    // Once a condition begins ("Once it agrees and the release manager approves"), keep its compound conjuncts together.
    if (CONDITION.test(head)) { clauses.push({ text: rest, conj }); break }
    if (head) clauses.push({ text: head, conj })
    rest = rest.slice(sep.index + sep[0].length).trim()
    conj = true
  }
  return clauses
}

const clausesOf = (sentence: string): Clause[] =>
  sentence.split(/[,:]|\s(?:but|then)\s/i).flatMap((segment) => splitActionClauses(segment.trim()))

/** Whether every conjunct of a condition predicate is guaranteed by the first meeting's agreed close. */
function provenPredicate(predicate: string, allowContextual: boolean): boolean {
  const conjuncts = predicate.split(/\s+(?:and|or)\s+/i).map((part) => part.trim()).filter(Boolean)
  return conjuncts.length > 0 && conjuncts.every((part) =>
    !NEGATION.test(part) && (MET_EXPLICIT_AGREED_CLOSE.test(part) || (allowContextual && MET_CONTEXTUAL_AGREED_CLOSE.test(part))))
}

/** A condition in a clause that the first meeting's agreed close does not prove. */
function unprovenCondition(clause: string, allowContextual: boolean): boolean {
  for (const condition of clause.matchAll(CONDITION_GLOBAL)) {
    if (ALWAYS_UNPROVEN.test(condition[0])) return true
    if (!provenPredicate(clause.slice(condition.index + condition[0].length), allowContextual)) return true
  }
  return false
}

/** A trailing clause after the follow-up meeting that clearly governs only a separate post-meeting step. */
function safePostMeetingClause(clause: string): boolean {
  const gitStep = /^(?:do\s+not|don['’]?t|never)\s+(?:commit|push|merge|open\s+a\s+pr|create\s+a\s+pr)\b(?:\s+until\s+(.+)|[.!?]?)$/i.exec(clause)
  if (gitStep) return gitStep[1] === undefined || provenPredicate(gitStep[1], true)
  return /^(?:fix|address|resolve|handle)\s+(?:(?:its|the|any)\s+)?(?:review\s+)?(?:findings|comments|feedback|issues)\b(?:\s+if\s+(?:needed|necessary))?[.!]?$/i.test(clause)
}

/**
 * Whether the person's own prompt asks, as an instruction, for a separate meeting after the one being started now. Read like
 * `prLoopRequest`: conservative, so a missed request only means the agent asks the person again.
 *
 * Not a request: a standalone "start a follow-up meeting" (that is the one meeting being started now), a mention of a past
 * meeting, a question, a condition on the person ("if I approve", "ask me first") or on anything but the first meeting
 * agreeing ("if the plan is rejected"), a negation, quoted or code examples, and two-phase phrasing without a qualifier
 * ("then start a code review meeting").
 */
export function followUpMeetingRequested(prompt: string | null): boolean {
  if (typeof prompt !== 'string' || prompt.length > MAX_PROMPT_CHARS) return false
  const text = instructionText(prompt)
  if (text === null) return false
  // A restriction the person wrote counts wherever it is, quoted or not.
  if ([text, prompt].some((candidate) => ONE_MEETING.test(candidate) || FRESH_APPROVAL.test(candidate))) return false
  if (EXAMPLE_FRAMING.test(text)) return false
  let firstRequested = false
  let prevSentenceEndedOnFirstMeeting = false
  let requested = false
  const sentences = sentencesOf(text)
  for (let sentenceIndex = 0; sentenceIndex < sentences.length; sentenceIndex++) {
    const sentence = sentences[sentenceIndex]!
    // Prompt-wide conservatism: any question, sentence-level condition, unproven prerequisite, or non-exempt negation
    // anywhere in the prompt (including list headings and later sentences) vetoes the follow-up grant.
    if (sentence.endsWith('?') || SENTENCE_CONDITION.test(sentence)) return false
    const clauses = clausesOf(sentence)
    const hasMention = clauses.some(({ text: clause }) => MENTION.test(clause))
    let inCondition = false
    let allowContextualInCondition = false
    let onlyFirstContextInSentence = false
    for (let index = 0; index < clauses.length; index++) {
      const { text: clause, conj } = clauses[index]!
      if (safePostMeetingClause(clause)) { inCondition = false; onlyFirstContextInSentence = false; continue }
      const scrubbed = clause.replace(SAFE_TRAILING_WITHOUT, '')
      if (NEGATION.test(scrubbed) || SUBORDINATE.test(clause) || CLAUSE_HEDGE.test(clause)) return false
      // "it", "the reviewers", and "the plan" refer unambiguously to the first meeting only right after a clean
      // first-meeting sentence or clause with no intervening non-meeting clause or outside approver.
      const allowContextual = (index === 0 && prevSentenceEndedOnFirstMeeting) || onlyFirstContextInSentence
      if (CONDITION.test(clause)) {
        if (unprovenCondition(clause, allowContextual)) return false
        // A trailing condition on the meeting clause ("start a follow-up once ...") does not carry forward.
        inCondition = !MENTION.test(clause)
        allowContextualInCondition = allowContextual
      } else if (inCondition) {
        const startsMeeting = SINGULAR.test(clause) || PLURAL.test(clause)
        if (!startsMeeting && (conj || !IMPERATIVE_WORK.test(clause))) {
          if (!provenPredicate(clause, allowContextualInCondition)) return false
          continue
        }
        inCondition = false
      }
      if (MENTION.test(clause)) {
        if (PLURAL.test(clause)) {
          const match = PLURAL.exec(clause)!
          requested = true
          onlyFirstContextInSentence = CLEAN_FIRST_TAIL.test(clause.slice(match.index + match[0].length))
        } else if (firstRequested && SINGULAR.test(clause)) { requested = true; onlyFirstContextInSentence = false }
        else onlyFirstContextInSentence = false
      } else {
        const firstMatch = !clauses.slice(0, index + 1).some(({ text: prior }) => CONDITION.test(prior))
          && (hasMention || !clauses.some(({ text: other }) => CONDITION.test(other)))
          ? FIRST.map((pattern) => pattern.exec(clause)).find((match) => match !== null) ?? null
          : null
        if (firstMatch) {
          firstRequested = true
          onlyFirstContextInSentence = CLEAN_FIRST_TAIL.test(clause.slice(firstMatch.index + firstMatch[0].length))
        } else if (!/^one\s+for\s+(?:the\s+)?plan\b/i.test(clause)) {
          onlyFirstContextInSentence = false
        }
      }
    }
    prevSentenceEndedOnFirstMeeting = onlyFirstContextInSentence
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
  /** The delivery id positively confirmed by the live turn's prompt (not the generic meeting-marker fallback). */
  confirmedDeliveryId: string | null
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
    if (typeof wake.id !== 'string' || wake.id.length === 0 || journal.deliveryId !== wake.id || context.confirmedDeliveryId !== wake.id) return null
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
