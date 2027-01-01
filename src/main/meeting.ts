import { DEFAULT_REVIEWER_LIMITS, MAX_MEETING_PARTICIPANTS } from './reviewer-capacity.js'
import { randomInt, randomUUID, createHash } from 'node:crypto'
import { join } from 'node:path'
import {
  MAX_MEETING_PATCH_CHARS,
  MAX_MEETING_POST_CHARS,
  MAX_MEETING_REPLY_CHARS,
  agreedMessage,
  attendeeReminderMessage,
  cleanRole,
  cleanTopic,
  digestMessage,
  discussionMessage,
  parseVote,
  partyLabel,
  postMessage,
  reminderMessage,
  repliesDocument,
  roundPaths,
  shareablePatch,
  transcriptEntry,
  voteMessage,
  type MeetingParty,
  type MeetingReplyView,
  type MeetingVote,
} from './meeting-messages.js'
import { meetingResumeGuidance, type GuestContact } from './meeting-contact.js'
import { MAX_MEETING_MAX_ROUNDS } from './meeting-settings.js'
import { minorDeferralActive } from './review-deferral.js'
import type { MeetingUsage } from './meeting-turns.js'
import { MAX_SESSION_CHAT_POST_CHARS, SESSION_CHAT_IDLE_MINUTES, type SessionChatMessage, type SessionChatView } from './session-chat-types.js'

/**
 * Review meetings between sessions (docs/session-meeting-plan.md). One host session owns the material; participants review
 * it in rounds. The desktop delivers each host post to every participant, collects their replies, and hands them to the host
 * in one message, until the host proposes to close and everyone agrees, the host ends it, or the person stops it.
 *
 * This class is the state machine only. What it asks for (typing a message into a session, writing a file, telling the
 * renderer) goes through `MeetingEffects`, so it runs on a fake clock in tests.
 *
 * An open meeting is saved to `meeting.json` in its folder after every change, with its sessions named by their Copilot
 * session ids (tab ids are new on every launch). After a restart `restore` maps them back to the restored tabs and sends
 * again whatever a session had been given and not finished answering.
 */

/** No 0/O, 1/I/L: an id the person reads in one session and types in another. */
export const MEETING_ID_ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ'
export const MEETING_ID_PATTERN = new RegExp(`^[${MEETING_ID_ALPHABET}]{4}$`)

/** Rounds added by the person's "More rounds" when a meeting pauses at its cap. */
export const MEETING_EXTRA_ROUNDS = 3
/** Copilot CLI counts usage in nano AI units; its `--max-ai-credits` multiplies credits by this (`NANO_AIU_PER_AIU`). */
export const NANO_AIU_PER_AI_CREDIT = 1e9
export const MEETING_STATE_FILE = 'meeting.json'
const MAX_TRANSCRIPT_CHARS = 4 * 1024 * 1024
/** A closed meeting stays listed (for its transcript) this long. */
const CLOSED_MEETING_LINGER_MS = 30 * 60_000
const MAX_CHAT_HISTORY_CHARS = 256 * 1024
const MAX_CHAT_HISTORY_MESSAGES = 100

/**
 * - `waiting`: open, nobody has joined (or everyone left); the opening post waits for the first participant.
 * - `reviewing`: a round was delivered to the participants; their replies are being collected.
 * - `host`: the replies went to the host; the meeting waits for its next post, a vote proposal, or the end.
 * - `paused`: the round cap was reached or the host did not answer; the person decides.
 * - `closed`: over; kept for a while so its transcript can be opened.
 */
export type MeetingStage = 'waiting' | 'reviewing' | 'host' | 'paused' | 'closed'
export type MeetingOutcome = 'agreed' | 'ended' | 'stopped' | 'host-left'
export type MeetingRole = 'host' | 'participant'
export type MeetingDeliveryKind = 'add-dir' | 'post' | 'vote' | 'discussion' | 'digest' | 'agreed' | 'reminder'
type HostBlock = 'unanswered' | 'model' | 'delivery' | 'discarded'
const STAGES: readonly MeetingStage[] = ['waiting', 'reviewing', 'host', 'paused', 'closed']
const OUTCOMES: readonly MeetingOutcome[] = ['agreed', 'ended', 'stopped', 'host-left']
const DELIVERY_KINDS: readonly MeetingDeliveryKind[] = ['post', 'vote', 'discussion', 'digest', 'agreed', 'reminder']

/**
 * `guest`: an outside agent (meeting-guests.ts), whose `tabId` is its seat id; filled in by main, which knows the seats.
 * `desktopTabId`: the desktop tab that guest runs in (a Claude Code or Codex tab), when there is one.
 */
export interface MeetingParticipantView { tabId: string; title: string; role: string | null; replied: boolean; guest?: GuestContact; desktopTabId?: string }

/** An outside agent invited to the meeting that has not asked for its first message yet. */
export interface MeetingInviteView { id: string; name: string; role: string | null }

/** What the meeting's sessions used since they joined it. */
export interface MeetingCost { aiCredits: number; premiumRequests: number }

export interface MeetingView {
  id: string
  coWork?: true
  hostTabId: string
  hostTitle: string
  /** An outside agent hosts it; filled in by main, like a participant's `guest`. */
  hostGuest?: GuestContact
  /** The desktop tab that outside host runs in, like a participant's `desktopTabId`. */
  hostDesktopTabId?: string
  topic: string
  stage: MeetingStage
  round: number
  maxRounds: number
  vote: boolean
  /** The round's reviews are in and the reviewers are answering each other. */
  discussing: boolean
  participants: MeetingParticipantView[]
  /** Tab ids whose reply the round waits for. */
  waitingFor: string[]
  pauseReason: 'round-limit' | 'host-silent' | null
  hostBlock?: HostBlock
  outcome: MeetingOutcome | null
  folder: string
  cost: MeetingCost
  /** Filled in by main. */
  invited?: MeetingInviteView[]
  wslInvitations?: import('./wsl-meeting-invitation.js').WslInvitationView[]
  /** Direct invitations are controlled from the host window only. */
  canInviteWsl?: boolean
  /** Hidden reviewers among the guests and invitations. Only their run's window may remove them. */
  reviewerGuestIds?: string[]
  /** Messages waiting to be typed into a session for longer than a moment, and why; filled in by main. */
  undelivered?: Array<{ tabId: string; reason: string; since: number; hasAnswer: boolean }>
}

/** `round` is the round the message belongs to: a reply counts only for that round, however late its turn ends. */
export interface MeetingDelivery { meetingId: string; round: number; kind: MeetingDeliveryKind; text: string; id?:string; recovered?:true
  /** Trusted meeting policy, independent of the host's post. */
  deferral?: true
  /** Captured when Desktop queues a managed Linux review, before the worker reads the material. */
  roundTimeoutMinutes?: number
  /** It goes in again after a turn that gave no answer; `superseded` tells if that is still wanted when it is typed. */
  again?:true }

export interface MeetingEffects {
  chatSeatStarting?(id: string): boolean
  /** Queue a message (or, for `add-dir`, a command) for the session; it is typed when the session can take it. */
  deliver(tabId: string, delivery: MeetingDelivery): void
  /** Drop anything not yet typed for this meeting, in one session or in all of them. */
  cancel(meetingId: string, tabId?: string): void
  write(meetingId: string, path: string, text: string): void
  changed(): void
  notify(meetingId: string, message: string): void
  /** The Copilot session id of a tab now (an outside agent's seat id for a guest), which is what a saved meeting remembers it by. */
  sessionIdOf(tabId: string): string | null
  /** A meeting folder by that id exists already (an older meeting's, kept for a week): its id is not reused. */
  folderExists?(id: string): boolean
  /**
   * A party the meeting takes out after it lets two rounds in a row time out (an outside agent that stopped polling). A
   * Copilot tab is never taken out: the person sees it and decides.
   */
  dropsWhenSilent?(tabId: string): boolean
  /** A party was taken out for its silence; it is told why. */
  dropped?(tabId: string, message: string): void
  /** This party's message for the meeting has not been typed yet, so it has had nothing to answer. */
  undelivered?(tabId: string, meetingId: string, delivery?: MeetingDelivery): boolean
  /** A native session is still in the turn started by this receipt. */
  inTurn?(tabId: string, delivery: MeetingDelivery): boolean
  /** This seat's transport can signal the same pending receipt again without duplicating its queue entry. */
  canNudgePending?(tabId: string): boolean
  /** The model failed in a turn the desktop started in this session. `retrying`: what it owes goes in again shortly. */
  turnFailed?(meetingId: string, tabId: string, error: string, retrying: boolean): void
}

/** Rounds in a row a party that `dropsWhenSilent` may let time out before it is taken out. */
export const MAX_SILENT_ROUNDS = 2

/** Model-error retry count for reviews, also the total automatic reminder budget for a Co-work host. */
export const MEETING_TURN_RETRIES = 2
export const MEETING_TURN_RETRY_MS = 15_000
export const CO_WORK_GRACE_MS = 60_000

export interface MeetingTimers {
  now(): number
  set(callback: () => void, ms: number): () => void
}

export const realMeetingTimers: MeetingTimers = {
  now: () => Date.now(),
  set: (callback, ms) => { const timer = setTimeout(callback, ms); timer.unref?.(); return () => clearTimeout(timer) },
}

/**
 * `discussion`: after a review round's replies are in, reviewers answer each other before the host sees them.
 * `minorDeferralRounds`: from this many review rounds on, minor findings may be deferred as follow-ups (null: off).
 */
export interface MeetingSettings { meetingParticipantLimit?: number; maxRounds: number; roundTimeoutMinutes: number; discussion?: boolean; minorDeferralRounds?: number | null }

export class MeetingError extends Error {
  override name = 'MeetingError'
}

/** A session in the meeting; `counted` is its usage totals already added to the meeting's cost. */
type Party = MeetingParty & { tabId: string; counted: MeetingUsage }

/** `missed`: rounds in a row it was waited for and did not answer before the timeout. */
interface Participant extends Party { joinedRound: number; missed: number }

interface Reply { text: string | null; vote: MeetingVote | null }

type HeldPost = { kind: 'round' | 'propose-close'; text: string; changes: string | null; verifiedVoters?: string[] }

interface Meeting {
  id: string
  coWork: boolean
  chat: ChatState | null
  folder: string
  topic: string
  host: Party
  participants: Map<string, Participant>
  stage: MeetingStage
  round: number
  /**
   * Review rounds sent so far, the one under way included; a close vote is a round but not a review round. Minor-finding
   * deferral counts these, so an early vote does not bring it on.
   */
  reviewRounds: number
  /**
   * The round under way is the close vote minor-finding deferral let past the round limit. Anything posted in its place
   * is past the limit without the person having allowed it, so it waits for them. Rounds the person allowed are not this.
   */
  overCapVote: boolean
  maxRounds: number
  vote: boolean
  post: string
  hasChanges: boolean
  /** The replies being collected: the round's reviews, or while `discussing`, what the reviewers answer each other. */
  replies: Map<string, Reply>
  awaiting: Set<string>
  late: MeetingReplyView[]
  /** The round's reviews are in and each reviewer is answering the others (`reviewed`); the host sees both together. */
  discussing: boolean
  reviewed: MeetingReplyView[] | null
  /** A post the host made past the round cap, delivered if the person allows more rounds. */
  held: HeldPost | null
  pauseReason: 'round-limit' | 'host-silent' | null
  remindedHost: boolean
  hostRetries: number
  hostBlock: HostBlock | null
  graceUntil: number | null
  outcome: MeetingOutcome | null
  closedAt: number | null
  cancelTimer: (() => void) | null
  transcript: string
  /** What each session was given and has not finished answering; sent again after a restart. */
  outstanding: Map<string, MeetingDelivery>
  /** Sessions whose model failed on what they owe now. Not saved: after a restart they simply get it again. */
  failedTurns: Map<string, FailedTurn>
  cost: MeetingUsage
  /**
   * The first round is held back (`hold`): reviewers the desktop is starting join one by one, and the round opens for
   * all of them together once `release` is called. Not saved: after a restart nothing is being started any more.
   */
  gathering: boolean
  /**
   * Who a vote was put to, while it is open: a vote is agreed by exactly these. One who joins meanwhile waits for the
   * next round, and one who leaves is kept in `gone`, so the vote cannot pass with fewer voices than it was put to.
   * Not saved: a vote restored after a restart counts whoever is back, as before.
   */
  voters: Set<string> | null
  gone: MeetingReplyView[]
  /**
   * Who is in the meeting without having been asked anything in the round under way (one who joined during a vote, a
   * seat that replaces another): the round's replies are not theirs to be missing from.
   */
  skipping: Set<string>
}

type SaveChatImage = (folder: string) => string

interface ChatState {
  imagePath?: string | undefined
  idleClosed?: boolean
  startId?: string
  ownerTabId: string
  messages: SessionChatMessage[]
  nextMessageId: number
  historyChars: number
  closeReason: string | null
}

interface FailedTurn { round: number; kind: MeetingDeliveryKind; tries: number; exhausted: boolean; error: string; since: number }

export interface StartMeeting { topic: string; post: string; changes: string | null; coWork?: boolean }

export interface JoinOptions {
  /** The host already counted this invitation or hidden seat before a possible decrease. */
  reserved?: boolean
  role?: string | null
  usage?: MeetingUsage | null
  /** It takes no part in a round that is under way: its first message is the next round. For a seat that replaces another. */
  nextRound?: boolean
  /** Only the Desktop-managed seats are admitted to a session chat. */
  chatSeat?: true
}

/** A session as `restore` needs it: the tab now holding a saved Copilot session. A null folder keeps the saved one. */
export type RestoredParty = MeetingParty & { tabId: string }

interface SavedParty { sessionId: string | null; title: string; folder: string | null; role: string | null; counted: MeetingUsage }

interface SavedMeeting {
  version: 1
  id: string
  coWork?: true
  topic: string
  host: SavedParty
  participants: Array<SavedParty & { joinedRound: number; reply: Reply | null; awaited: boolean; missed: number }>
  stage: MeetingStage
  round: number
  /** Absent in meetings saved before it existed: those count from 0 again, so deferral can only come later, never early. */
  reviewRounds?: number
  overCapVote?: true
  maxRounds: number
  vote: boolean
  post: string
  hasChanges: boolean
  late: MeetingReplyView[]
  discussing: boolean
  reviewed: MeetingReplyView[] | null
  held: HeldPost | null
  pauseReason: 'round-limit' | 'host-silent' | null
  remindedHost: boolean
  hostRetries?: number
  hostBlock?: HostBlock
  graceUntil?: number
  outcome: MeetingOutcome | null
  cost: MeetingUsage
  outstanding: Array<{ sessionId: string; delivery: MeetingDelivery }>
}

const NO_USAGE: MeetingUsage = { nanoAiu: 0, premiumRequests: 0 }

export class MeetingHub {
  private readonly meetings = new Map<string, Meeting>()
  // Keep just the last timed-out conversation per live owner after its meeting and strip entry expire.
  private readonly idleChats = new Map<string, { view: SessionChatView; folder: string }>()

  constructor(
    /** Read when a meeting starts: the app's data folder is known only once Electron is set up. */
    private readonly root: () => string,
    private readonly effects: MeetingEffects,
    private readonly settings: () => MeetingSettings,
    private readonly timers: MeetingTimers = realMeetingTimers,
    private readonly newId: (taken: (id: string) => boolean) => string = randomMeetingId,
  ) {}

  /** Skip checking terminal prompts on every snapshot when no meeting can invite a tab. */
  hasOpenMeeting(): boolean {
    for (const meeting of this.meetings.values()) if (!meeting.chat && meeting.stage !== 'closed') return true
    return false
  }

  /** The open (not closed) meeting a session hosts or takes part in. */
  meetingOf(tabId: string): { id: string; role: MeetingRole } | null {
    for (const meeting of this.meetings.values()) {
      if (meeting.stage === 'closed') continue
      if (meeting.host.tabId === tabId) return { id: meeting.id, role: 'host' }
      if (meeting.participants.has(tabId)) return { id: meeting.id, role: 'participant' }
    }
    return null
  }

  isOpen(id: string): boolean {
    const meeting = this.meetings.get(id)
    return meeting !== undefined && meeting.stage !== 'closed'
  }

  folderOf(id: string): string | null {
    return this.meetings.get(id)?.folder ?? this.idleChats.get(id)?.folder ?? null
  }

  /** Whether the hub still holds this meeting or chat (closed ones are forgotten a while after they close; see prune). */
  has(id: string): boolean {
    return this.meetings.has(id)
  }

  /** Forget closed meetings that are past their linger time, before a caller reads anything tied to them. */
  prune(): void {
    this.forgetOldMeetings()
  }

  /** When the next closed meeting is due to be forgotten, so a view can be refreshed then; null when none is closed. */
  nextForgetAt(): number | null {
    let next: number | null = null
    for (const meeting of this.meetings.values()) {
      if (meeting.closedAt === null) continue
      const at = meeting.closedAt + CLOSED_MEETING_LINGER_MS + 1
      if (next === null || at < next) next = at
    }
    return next
  }

  isCoWork(id: string): boolean {
    return this.meetings.get(id)?.coWork === true
  }

  isChat(id: string): boolean {
    return this.meetings.get(id)?.chat != null || this.idleChats.has(id)
  }

  chatViews(ownerTabId?: string): SessionChatView[] {
    this.forgetOldMeetings()
    const views: SessionChatView[] = []
    for (const meeting of this.meetings.values()) {
      if (meeting.chat && (ownerTabId === undefined || meeting.chat.ownerTabId === ownerTabId)) {
        views.push(this.chatView(meeting, meeting.chat))
      }
    }
    for (const { view } of this.idleChats.values()) {
      if (ownerTabId === undefined || view.ownerTabId === ownerTabId) views.push(view)
    }
    return views
  }

  private chatView(meeting: Meeting, chat: ChatState): SessionChatView {
    let stage: SessionChatView['stage'] = 'waiting'
    if (meeting.stage === 'closed') stage = 'closed'
    else if (meeting.gathering) stage = 'starting'
    else if (meeting.stage === 'reviewing') stage = meeting.discussing ? 'discussing' : 'answering'
    else if (meeting.stage === 'host' && meeting.participants.size > 0) stage = 'ready'
    return {
      id: meeting.id,
      ...(chat.startId ? { startId: chat.startId } : {}),
      ownerTabId: chat.ownerTabId,
      round: meeting.round,
      stage,
      messages: [...chat.messages],
      earlierMessages: chat.messages[0]?.id !== 1,
      closeReason: chat.closeReason,
    }
  }

  private forgetIdleChat(ownerTabId: string): void {
    for (const [id, { view }] of this.idleChats) {
      if (view.ownerTabId === ownerTabId) this.idleChats.delete(id)
    }
  }

  startChat(owner: MeetingParty & { tabId: string }, text: string, saveImage?: SaveChatImage, startId?: string): string {
    const post = this.chatPost(text, !!saveImage)
    const host = { ...owner, tabId: `chat:${owner.tabId}` }
    if (this.meetingOf(host.tabId)) throw new MeetingError('A chat is already open for this session.')
    const chat: ChatState = { ownerTabId: owner.tabId, messages: [], nextMessageId: 1, historyChars: 0, closeReason: null }
    if (startId) chat.startId = startId
    return this.startMeeting(host, { topic: 'Session chat', post, changes: null }, null, chat, saveImage).id
  }

  sendChat(ownerTabId: string, id: string, round: number, text: string, saveImage?: SaveChatImage): void {
    const meeting = this.ownedChat(ownerTabId, id)
    if (meeting.stage !== 'host' || meeting.round !== round || meeting.participants.size === 0) {
      throw new MeetingError('Wait for the current chat question to finish and for a session to be available.')
    }
    const post = this.chatPost(text, !!saveImage)
    meeting.chat!.imagePath = saveImage?.(meeting.folder)
    this.nextRound(meeting, 'round', post, null)
  }

  stopChat(ownerTabId: string, id: string): void {
    // A close confirmation can race the idle deadline for this exact chat.
    if (this.chatViews(ownerTabId).some(view => view.id === id && view.stage === 'closed')) return
    this.close(this.ownedChat(ownerTabId, id), 'stopped')
  }

  closeChat(id: string, reason: string): void {
    const meeting = this.meetings.get(id)
    if (!meeting?.chat || meeting.stage === 'closed') return
    meeting.chat.closeReason = reason
    this.close(meeting, 'stopped')
  }

  closeChatsForOwner(tabId: string): void {
    this.forgetIdleChat(tabId)
    for (const meeting of this.meetings.values()) {
      if (meeting.chat?.ownerTabId !== tabId) continue
      if (meeting.stage !== 'closed') this.close(meeting, 'host-left')
      else if (meeting.chat.idleClosed) this.meetings.delete(meeting.id)
    }
  }

  closeChatsForShutdown(): void {
    for (const meeting of this.meetings.values()) {
      if (meeting.chat && meeting.stage !== 'closed') this.closeChat(meeting.id, 'Desktop closed the chat.')
    }
  }

  private ownedChat(ownerTabId: string, id: string): Meeting {
    const meeting = this.meetings.get(id)
    if (meeting?.chat?.ownerTabId !== ownerTabId || meeting.stage === 'closed') throw new MeetingError('This chat is no longer open for this session.')
    return meeting
  }

  private chatPost(text: string, image: boolean): string {
    const post = text.trim()
    if ((!post && !image) || post.length > MAX_SESSION_CHAT_POST_CHARS) throw new MeetingError(`Enter a chat message of 1 to ${MAX_SESSION_CHAT_POST_CHARS} characters.`)
    return image ? [post, '[Pasted image]'].filter(Boolean).join('\n') : post
  }

  private addChatMessage(chat: ChatState, kind: SessionChatMessage['kind'], author: string, text: string): void {
    chat.messages.push({ id: chat.nextMessageId++, kind, author, text })
    chat.historyChars += text.length
    while (chat.historyChars > MAX_CHAT_HISTORY_CHARS || chat.messages.length > MAX_CHAT_HISTORY_MESSAGES) {
      chat.historyChars -= chat.messages.shift()!.text.length
    }
  }

  /** Updates a co-work host's or attendee's recorded workspace folder when its Desktop tab binds or changes. */
  setPartyFolder(tabId: string, folder: string | null): void {
    for (const meeting of this.meetings.values()) {
      if (meeting.stage === 'closed' || !meeting.coWork) continue
      if (meeting.host.tabId === tabId) {
        if (meeting.host.folder === folder) return
        meeting.host.folder = folder
        this.changed(meeting)
        return
      }
      const participant = meeting.participants.get(tabId)
      if (participant) {
        if (participant.folder === folder) return
        participant.folder = folder
        this.changed(meeting)
        return
      }
    }
  }

  /** The exact proposal that received a positive vote in this host's meeting. */
  agreedPost(id: string, hostTabId: string): string | null {
    const meeting = this.meetings.get(id)
    return meeting?.host.tabId === hostTabId && !meeting.coWork && !meeting.chat && meeting.outcome === 'agreed' ? meeting.post : null
  }

  /** A pointer to existing material only. Someone joining during the vote is a participant but did not vote. */
  coWorkHandoffRound(id: string, tabId: string): number | null {
    this.forgetOldMeetings()
    const meeting = this.meetings.get(id)
    return meeting?.coWork && !meeting.chat && meeting.outcome === 'agreed' && meeting.vote &&
      meeting.participants.has(tabId) && meeting.replies.get(tabId)?.vote === 'agree' ? meeting.round : null
  }

  views(): MeetingView[] {
    this.forgetOldMeetings()
    return [...this.meetings.values()].map((meeting) => ({
      id: meeting.id,
      ...(meeting.coWork ? { coWork: true as const } : {}),
      hostTabId: meeting.host.tabId,
      hostTitle: meeting.host.title,
      topic: meeting.topic,
      stage: meeting.stage,
      round: meeting.round,
      maxRounds: meeting.maxRounds,
      vote: meeting.vote,
      discussing: meeting.discussing,
      participants: [...meeting.participants.values()].map((participant) => ({
        tabId: participant.tabId, title: participant.title, role: participant.role ?? null, replied: meeting.replies.has(participant.tabId),
      })),
      waitingFor: [...meeting.awaiting],
      pauseReason: meeting.pauseReason,
      ...(meeting.stage === 'host' && meeting.hostBlock ? { hostBlock: meeting.hostBlock } : {}),
      outcome: meeting.outcome,
      folder: meeting.folder,
      cost: { aiCredits: meeting.cost.nanoAiu / NANO_AIU_PER_AI_CREDIT, premiumRequests: meeting.cost.premiumRequests },
    }))
  }

  validateStart(tabId: string, text: string): string {
    const current = this.meetingOf(tabId)
    if (current) throw new MeetingError(`This session is already in meeting ${current.id}. End it first.`)
    const post = bound(text, MAX_MEETING_POST_CHARS)
    if (!post.trim()) throw new MeetingError('A meeting needs something to discuss: pass -File with the plan or notes.')
    return post
  }

  start(host: MeetingParty & { tabId: string }, request: StartMeeting, usage: MeetingUsage | null = null): MeetingView {
    return this.startMeeting(host, request, usage, null)
  }

  private startMeeting(host: MeetingParty & { tabId: string }, request: StartMeeting, usage: MeetingUsage | null, chat: ChatState | null, saveImage?: SaveChatImage): MeetingView {
    const post = this.validateStart(host.tabId, request.post)
    const id = this.newId((candidate) => this.meetings.has(candidate) || this.idleChats.has(candidate) || this.effects.folderExists?.(candidate) === true)
    const meeting: Meeting = {
      id,
      coWork: request.coWork === true,
      chat,
      folder: join(this.root(), id),
      topic: cleanTopic(request.topic),
      host: { tabId: host.tabId, title: host.title, folder: host.folder, role: null, counted: usage ?? NO_USAGE },
      participants: new Map(),
      stage: 'waiting',
      round: 1,
      reviewRounds: 1,
      overCapVote: false,
      maxRounds: this.settings().maxRounds,
      vote: false,
      post,
      hasChanges: false,
      replies: new Map(),
      awaiting: new Set(),
      late: [],
      discussing: false,
      reviewed: null,
      held: null,
      pauseReason: null,
      remindedHost: false,
      hostRetries: 0,
      hostBlock: null,
      graceUntil: null,
      failedTurns: new Map(),
      outcome: null,
      closedAt: null,
      cancelTimer: null,
      transcript: `# ${chat ? 'Session chat' : request.coWork ? 'Co-work meeting' : 'Meeting'} ${id}\n\nHost: session ${partyLabel(host)}\nTopic: ${cleanTopic(request.topic) || 'not given'}\n`,
      outstanding: new Map(),
      cost: { ...NO_USAGE },
      gathering: chat !== null,
      voters: null,
      gone: [],
      skipping: new Set(),
    }
    if (chat) {
      chat.imagePath = saveImage?.(meeting.folder)
      this.forgetIdleChat(chat.ownerTabId)
      for (const previous of this.meetings.values()) {
        if (previous.chat?.ownerTabId === chat.ownerTabId && previous.stage === 'closed') this.meetings.delete(previous.id)
      }
    }
    this.meetings.set(id, meeting)
    this.writePost(meeting, 'Opening post', request.changes)
    if (!chat) this.send(meeting, host.tabId, 'add-dir', meeting.folder)
    this.changed(meeting)
    return this.view(meeting)
  }

  join(participant: MeetingParty & { tabId: string }, id: string, options: JoinOptions = {}): MeetingView {
    const meeting = this.meetings.get(id)
    if (!meeting || meeting.stage === 'closed') throw new MeetingError(`There is no open meeting ${id}.`)
    if (meeting.chat && !options.chatSeat) throw new MeetingError('Session chats are open to their Desktop participants only.')
    if (meeting.host.tabId === participant.tabId) throw new MeetingError(`This session hosts meeting ${id}.`)
    if (meeting.participants.has(participant.tabId)) return this.view(meeting)
    const current = this.meetingOf(participant.tabId)
    if (current) throw new MeetingError(`This session is already in meeting ${current.id}.`)
    const limit = options.reserved ? MAX_MEETING_PARTICIPANTS
      : this.settings().meetingParticipantLimit ?? DEFAULT_REVIEWER_LIMITS.meetingParticipantLimit
    if (meeting.participants.size >= limit) throw new MeetingError(`Meeting ${id} already has ${limit} participants.`)
    const joinedLate = meeting.round > 1 || meeting.stage !== 'waiting'
    const role = options.role ? cleanRole(options.role) || null : null
    const joined: Participant = { tabId: participant.tabId, title: participant.title, folder: participant.folder, role, counted: options.usage ?? NO_USAGE, joinedRound: meeting.round, missed: 0 }
    meeting.participants.set(participant.tabId, joined)
    this.appendTranscript(meeting, `Session ${partyLabel(joined)} joined`, `In round ${meeting.round}.`)
    this.send(meeting, participant.tabId, 'add-dir', meeting.folder)
    if (meeting.stage === 'waiting') {
      // While reviewers are being gathered the round waits for `release`, so a fast one cannot finish it alone.
      if (!meeting.gathering) this.openRound(meeting)
    } else if (meeting.chat || options.nextRound === true || (meeting.stage === 'reviewing' && meeting.voters !== null) || (meeting.stage === 'paused' && meeting.vote)) {
      // A vote is answered by those it was put to, and a seat that replaces another starts with the next round, whatever
      // the meeting is doing now: it is in the meeting, and gets nothing until the host posts again. Nor is one who joins
      // a meeting paused after a vote asked to vote on it: that vote is over or being replaced, and the round the person
      // lets go on reaches it with everyone else.
      if (meeting.stage === 'reviewing') meeting.skipping.add(participant.tabId)
    } else {
      // Mid-round it answers this round; otherwise (host thinking, paused) its reply joins the next digest as a late one.
      // During a discussion it has no review for the others to answer: its review joins the next digest as a late one.
      if (meeting.stage === 'reviewing' && !meeting.discussing) meeting.awaiting.add(participant.tabId)
      this.deliverRound(meeting, participant.tabId, joinedLate)
    }
    this.changed(meeting)
    return this.view(meeting)
  }

  /**
   * Hold the first round back while the desktop starts reviewers for this meeting: each joins as it comes up, and none
   * is sent the post until `release`. Only a meeting nobody has been sent a round in can be held.
   */
  hold(id: string): boolean {
    const meeting = this.meetings.get(id)
    if (!meeting || meeting.coWork || meeting.stage !== 'waiting' || meeting.participants.size > 0) return false
    meeting.gathering = true
    this.changed(meeting)
    return true
  }

  /** The reviewers being started are all in, failed or let go: the held round opens for whoever has joined. */
  release(id: string): void {
    const meeting = this.meetings.get(id)
    if (!meeting || !meeting.gathering) return
    meeting.gathering = false
    if (meeting.stage === 'waiting' && meeting.participants.size > 0) this.openRound(meeting)
    this.changed(meeting)
  }

  /** Whether the first round is being held back for reviewers that are still starting. */
  isGathering(id: string): boolean {
    return this.meetings.get(id)?.gathering === true
  }

  /** The host's next round, or its proposal to close (a vote). */
  post(hostTabId: string, kind: 'round' | 'propose-close', text: string, changes: string | null, verifiedVote = false): string {
    const meeting = this.hostedBy(hostTabId)
    if (meeting.chat) throw new MeetingError('Use the Chat dialog to send messages.')
    const post = bound(text, MAX_MEETING_POST_CHARS)
    if (!post.trim()) throw new MeetingError('Pass -File with what to post.')
    if (meeting.stage === 'reviewing') throw new MeetingError('The reviewers have not all answered yet. End your turn; their replies arrive as your next message.')
    if (meeting.stage === 'paused') throw new MeetingError(`The meeting is paused. ${meetingResumeGuidance(meeting)}`)
    if (meeting.stage === 'waiting') {
      if (kind === 'propose-close') throw new MeetingError('Nobody has joined yet, so there is nobody to agree.')
      // The close vote deferral let past the round limit, that everyone left: a review post in its place would be a
      // review round past the limit the person never allowed, so they decide first. A round past the limit the person
      // allowed with More rounds is revised in place as before.
      if (meeting.overCapVote) return this.holdAtLimit(meeting, kind, post, changes)
      meeting.post = post
      // A proposal to close that everyone left is waiting here too. What replaces it is a post to review: without this,
      // the next reviewer would be asked to vote on it, and one AGREE would close the meeting. That review is a review
      // round the vote was not, so it counts toward minor-finding deferral.
      if (meeting.vote) meeting.reviewRounds++
      meeting.vote = false
      this.writePost(meeting, 'Opening post (revised before anyone joined)', changes)
      this.changed(meeting)
      return `Nobody has joined meeting ${meeting.id} yet; the revised post will be the first thing they see. End your turn.`
    }
    // With minor-finding deferral on and reached, the close vote right after the last allowed round still goes out: the
    // deferral needs no extra review round. Only after a review round at the cap, so only once per cap: a review round,
    // or another proposal after a failed vote (even one held at the cap itself), still pauses here.
    const closeAtCap = kind === 'propose-close' && !meeting.vote && meeting.round === meeting.maxRounds && this.deferralActive(meeting)
    if (meeting.round >= meeting.maxRounds && !closeAtCap) return this.holdAtLimit(meeting, kind, post, changes, verifiedVote)
    if (meeting.participants.size === 0) {
      // The last reviewer left after its round ended. A round opened now would wait its whole timeout for nobody.
      if (kind === 'propose-close') throw new MeetingError('Nobody is in the meeting now, so there is nobody to agree. Post a round; whoever joins next reviews it.')
      this.clearHostDigest(meeting)
      this.keepForNextReviewer(meeting, kind, post, changes)
      return `Nobody is in meeting ${meeting.id} now. Your post is kept as round ${meeting.round} and is the first thing the next reviewer sees. End your turn.`
    }
    this.clearHostDigest(meeting)
    this.nextRound(meeting, kind, post, changes, closeAtCap)
    return `Sent round ${meeting.round} to ${meeting.participants.size} reviewer${meeting.participants.size === 1 ? '' : 's'}. Their replies arrive as your next message; end your turn now.`
  }

  /** The host's post past the round limit waits for the person's "More rounds". */
  private holdAtLimit(meeting: Meeting, kind: 'round' | 'propose-close', post: string, changes: string | null, verifiedVote = false): string {
    // Saved with the meeting, in the folder every reviewer can read: filtered like any shared patch before it is kept.
    meeting.held = { kind, text: post, changes: changes === null ? null : sharedChanges(changes) }
    if (verifiedVote) meeting.held.verifiedVoters = [...meeting.participants.keys()]
    this.clearHostDigest(meeting)
    this.pause(meeting, 'round-limit')
    return `Meeting ${meeting.id} reached its limit of ${meeting.maxRounds} rounds. The person decides whether it continues; end your turn.`
  }

  /** The host closes the meeting without a vote. */
  end(hostTabId: string): void {
    this.close(this.hostedBy(hostTabId), 'ended')
  }

  /** The person stops a meeting from the desktop. */
  stop(id: string): void {
    const meeting = this.meetings.get(id)
    if (meeting && meeting.stage !== 'closed') this.close(meeting, 'stopped')
  }

  /** The person lets a paused meeting go on. */
  resume(id: string): void {
    const meeting = this.meetings.get(id)
    if (!meeting) return
    if (meeting.coWork && meeting.stage === 'host' && meeting.hostBlock && meeting.hostBlock !== 'delivery') {
      const tabId = meeting.host.tabId
      const outstanding = meeting.outstanding.get(tabId)
      const pending = outstanding && this.effects.canNudgePending?.(tabId) &&
        this.effects.undelivered?.(tabId, meeting.id, outstanding) ? outstanding : undefined
      meeting.hostRetries = 0
      meeting.failedTurns.delete(tabId)
      this.retryCoWorkHost(meeting, 'unanswered', 0, pending)
      return
    }
    if (meeting.stage !== 'paused') return
    const reason = meeting.pauseReason
    meeting.pauseReason = null
    if (reason === 'round-limit') {
      // The person decided: what follows is allowed, wherever it is.
      meeting.overCapVote = false
      // A close vote let past the cap already used a round beyond it: the extra rounds count from where the meeting is.
      meeting.maxRounds = Math.min(MAX_MEETING_MAX_ROUNDS, Math.max(meeting.maxRounds, meeting.round) + MEETING_EXTRA_ROUNDS)
      const held = meeting.held
      meeting.held = null
      // A replacement gets a new guest ID. Only the exact seats with verified delivery
      // may vote, even when the person allows more rounds after a long pause.
      if (held?.verifiedVoters && (held.verifiedVoters.length !== meeting.participants.size
        || held.verifiedVoters.some(id => !meeting.participants.has(id)))) {
        // Keep the host's reminder deliverable even when the last reviewer left.
        meeting.stage = 'host'
        this.send(meeting, meeting.host.tabId, 'reminder', 'The verified reviewers changed. Retry missing reviewers and request a fresh full review round before voting, or end without sign-off.')
        this.changed(meeting)
        return
      }
      if (held && meeting.participants.size) { this.nextRound(meeting, held.kind, held.text, held.changes); return }
      // Everyone left during the pause. The host was told its post is waiting, so it is what the next reviewer gets.
      if (held) { this.keepForNextReviewer(meeting, held.kind, held.text, held.changes); return }
      meeting.stage = meeting.participants.size ? 'host' : 'waiting'
    } else {
      meeting.stage = 'host'
      meeting.remindedHost = true
      meeting.failedTurns.delete(meeting.host.tabId)
      if (meeting.coWork) {
        this.retryCoWorkHost(meeting, 'unanswered', 0)
        return
      }
      this.send(meeting, meeting.host.tabId, 'reminder', reminderMessage(meeting.id, roundPaths(meeting.folder, meeting.round).replies, meeting.coWork))
    }
    this.changed(meeting)
  }

  /**
   * A turn the desktop started in this session ended. For a participant its reply is the turn's final answer; for the host it
   * means the turn that received the replies (or a reminder) is over. A reply to an earlier round (its turn outlasted that
   * round's timeout) never counts for the current one, even of the same kind: it joins the next digest as a late reply.
   */
  turnCompleted(tabId: string, delivery: MeetingDelivery, reply: string): void {
    const { kind } = delivery
    const meeting = this.meetings.get(delivery.meetingId)
    if (!meeting || meeting.stage === 'closed') return
    const owed = this.owes(meeting, tabId, delivery)
    const current = meeting.outstanding.get(tabId)
    if (meeting.chat && (!owed || current?.id !== delivery.id)) return
    if (meeting.coWork && owed && tabId !== meeting.host.tabId && !reply.trim()) {
      if (meeting.graceUntil !== null && current?.id === delivery.id && current && !current.again) {
        this.retryCoWorkAttendee(meeting, tabId, current, 0)
        this.changed(meeting)
      }
      return
    }
    if (!meeting.coWork || owed) meeting.failedTurns.delete(tabId)
    // An original answer still satisfies the phase after a follow-up was queued for it.
    if (meeting.coWork && owed && tabId !== meeting.host.tabId && current?.again && current.id !== delivery.id) {
      this.cancel(meeting, tabId)
    }
    this.settleOutstanding(meeting, tabId, delivery)
    if (meeting.host.tabId === tabId) {
      if (owed) this.hostSilent(meeting)
      else this.changed(meeting)
      return
    }
    const participant = meeting.participants.get(tabId)
    if (!participant || (kind !== 'post' && kind !== 'vote' && kind !== 'discussion')) return
    const text = bound(reply.trim(), MAX_MEETING_REPLY_CHARS) || (meeting.chat ? '' : '(an empty reply)')
    const heading = `Round ${delivery.round}${kind === 'discussion' ? ' discussion' : ''}: ${partyLabel(participant)}`
    this.appendTranscript(meeting, `${heading}${owed ? '' : ` (late, read in round ${meeting.round})`}`, text)
    // Any reply, late too, shows it is there: only rounds of true silence count toward being taken out.
    participant.missed = 0
    if (!owed) {
      meeting.late.push({ title: participant.title, folder: participant.folder, role: participant.role ?? null, text })
      this.changed(meeting)
      return
    }
    meeting.awaiting.delete(tabId)
    meeting.replies.set(tabId, { text: text || null, vote: meeting.vote ? parseVote(text) : null })
    if (meeting.chat && text) this.addChatMessage(meeting.chat, kind === 'discussion' ? 'discussion' : 'answer', participant.title, text)
    if (meeting.awaiting.size === 0) this.finishRound(meeting)
    else this.changed(meeting)
  }

  /**
   * The model failed in a turn the desktop started (a provider's error, an exhausted balance), and the session is back at its
   * prompt. That is no reply, and no silence either. What it still owes goes in again, a few times, and then the person is told
   * why. A host that posted its round before its model failed owes nothing: the replies to that round reach it as usual.
   */
  turnFailed(tabId: string, delivery: MeetingDelivery, error: string): void {
    const meeting = this.meetings.get(delivery.meetingId)
    if (!meeting || meeting.stage === 'closed') return
    if (!this.owes(meeting, tabId, delivery)) {
      this.settleOutstanding(meeting, tabId, delivery)
      this.changed(meeting)
      return
    }
    if (meeting.coWork && meeting.outstanding.get(tabId)?.id !== delivery.id) return
    const earlier = meeting.failedTurns.get(tabId)
    const same = earlier?.round === delivery.round && earlier.kind === delivery.kind
    const tries = same ? earlier.tries + 1 : 1
    const host = meeting.host.tabId === tabId
    const retrying = meeting.coWork
      ? (host ? meeting.hostRetries < MEETING_TURN_RETRIES : !delivery.again)
      : tries <= MEETING_TURN_RETRIES
    meeting.failedTurns.set(tabId, { round: delivery.round, kind: delivery.kind, tries, exhausted: !retrying, error, since: same ? earlier.since : this.timers.now() })
    this.effects.turnFailed?.(meeting.id, tabId, error, retrying)
    if (meeting.coWork) {
      if (host) this.retryCoWorkHost(meeting, 'model', MEETING_TURN_RETRY_MS)
      else {
        if (retrying) this.retryCoWorkAttendee(meeting, tabId, delivery, MEETING_TURN_RETRY_MS)
        this.changed(meeting)
      }
      return
    }
    if (host && !retrying) {
      this.settleOutstanding(meeting, tabId, delivery)
      this.pause(meeting, 'host-silent')
      return
    }
    const again = this.renew(meeting, tabId, delivery)
    if (retrying) this.sendAgainSoon(meeting, tabId, again)
    this.changed(meeting)
  }

  /**
   * The person typed in this session during the turn of a meeting's message, so its answer goes to them and none reaches the
   * meeting. What it still owes goes in again (`askAgain`), or the round would only run out; null when it owes nothing.
   */
  takenOver(tabId: string, delivery: MeetingDelivery): MeetingDelivery | null {
    const meeting = this.meetings.get(delivery.meetingId)
    if (!meeting || !this.owes(meeting, tabId, delivery)) return null
    if (meeting.coWork && tabId === meeting.host.tabId) {
      // The host may answer in the person's turn. Keep the receipt for reconciliation and let the watchdog check again.
      this.watchCoWorkHost(meeting)
      return null
    }
    if (meeting.coWork && (delivery.again || meeting.outstanding.get(tabId)?.id !== delivery.id)) return null
    const again = this.renew(meeting, tabId, meeting.coWork ? { ...delivery, text: this.coWorkAttendeeReminder(meeting) } : delivery)
    this.changed(meeting)
    return again
  }

  /** The session is free now. Not at once: its host may have a post on the way from a command that is still running. */
  askAgain(tabId: string, again: MeetingDelivery): void {
    const meeting = this.meetings.get(again.meetingId)
    if (meeting) this.sendAgainSoon(meeting, tabId, again)
  }

  /** A queued message that is no longer owed, so it must not be typed: a stale digest would draw a round nobody needs. */
  superseded(tabId: string, delivery: MeetingDelivery): boolean {
    const meeting = this.meetings.get(delivery.meetingId)
    if (!meeting?.chat && !delivery.again && delivery.kind !== 'digest' && delivery.kind !== 'reminder') return false
    if (delivery.kind === 'add-dir') return meeting?.stage === 'closed'
    if (meeting && this.owes(meeting, tabId, delivery) &&
      (!meeting.coWork || !delivery.again || meeting.outstanding.get(tabId)?.id === delivery.id)) return false
    if (meeting) this.settleOutstanding(meeting, tabId, delivery)
    return true
  }

  /** An open meeting's still-relevant delivery for this party, for a manual retry from Handoffs after it left the outbox. */
  outstandingDelivery(tabId: string, meetingId: string, deliveryId: string): MeetingDelivery | null {
    const meeting = this.meetings.get(meetingId)
    if (!meeting || meeting.stage === 'closed') return null
    const delivery = meeting.outstanding.get(tabId)
    if (!delivery || delivery.id !== deliveryId) return null
    if (this.owes(meeting, tabId, delivery)) return delivery
    // A late-joining reviewer is not in `awaiting` yet, so it is still relevant while its round is current and unanswered.
    if (meeting.participants.has(tabId) && delivery.round === meeting.round && !meeting.replies.has(tabId)
      && (delivery.kind === 'post' || delivery.kind === 'vote')) return delivery
    return null
  }

  /** The delivery id currently outstanding for this meeting's host, if any. */
  outstandingHostDeliveryId(meetingId: string): string | null {
    const meeting = this.meetings.get(meetingId)
    return meeting ? meeting.outstanding.get(meeting.host.tabId)?.id ?? null : null
  }

  /** A prompt that was stuck in delivery has now been observed in its host's conversation. */
  hostDeliveryConfirmed(tabId: string, delivery: MeetingDelivery): void {
    const meeting = this.meetings.get(delivery.meetingId)
    if (!meeting?.coWork || meeting.host.tabId !== tabId || meeting.hostBlock !== 'delivery' ||
      !this.owes(meeting, tabId, delivery)) return
    meeting.hostBlock = null
    this.watchCoWorkHost(meeting)
    this.changed(meeting)
  }

  /** The person discarded this exact receipt. Give them the option to send a new reminder. */
  hostDeliveryDiscarded(tabId: string, meetingId: string, deliveryId: string): void {
    const meeting = this.meetings.get(meetingId)
    if (!meeting?.coWork || meeting.stage !== 'host' || meeting.host.tabId !== tabId ||
      meeting.outstanding.get(tabId)?.id !== deliveryId) return
    meeting.outstanding.delete(tabId)
    this.blockCoWorkHost(meeting, 'discarded')
  }

  /**
   * What the session owes under a receipt of its own, saved as what is outstanding. The old receipt is about to be settled and a
   * restart drops a settled one, so this must be saved first: a restart in the wait then types the new one. It has never been
   * typed, so it is not `recovered`, whatever the message it repeats was.
   */
  private renew(meeting: Meeting, tabId: string, { round, kind, text, deferral }: Pick<MeetingDelivery, 'round' | 'kind' | 'text' | 'deferral'>): MeetingDelivery {
    const again: MeetingDelivery = { meetingId: meeting.id, round, kind, text, id: randomUUID(), again: true }
    if (deferral) again.deferral = true
    meeting.outstanding.set(tabId, again)
    return again
  }

  private sendAgainSoon(meeting: Meeting, tabId: string, again: MeetingDelivery, delay = MEETING_TURN_RETRY_MS): void {
    this.timers.set(() => {
      if (this.meetings.get(meeting.id) !== meeting || meeting.outstanding.get(tabId)?.id !== again.id) return
      if (this.owes(meeting, tabId, again)) this.effects.deliver(tabId, again)
      else {
        meeting.outstanding.delete(tabId)
        this.changed(meeting)
      }
    }, delay)
  }

  /** Sessions whose model kept failing on what they owe now, after every retry. */
  failedTurns(meetingId: string): Array<{ tabId: string; error: string; since: number }> {
    const meeting = this.meetings.get(meetingId)
    if (!meeting || meeting.stage === 'closed') return []
    return [...meeting.failedTurns].flatMap(([tabId, failed]) => {
      const waiting = meeting.host.tabId === tabId
        ? (meeting.stage === 'paused' && meeting.pauseReason === 'host-silent') || (meeting.stage === 'host' && meeting.hostBlock === 'model')
        : this.owes(meeting, tabId, failed)
      return failed.exhausted && failed.round === meeting.round && waiting ? [{ tabId, error: failed.error, since: failed.since }] : []
    })
  }

  /** The meeting still waits for this party's answer to this message. False once its round timed out or moved on, or it left. */
  awaits(tabId: string, delivery: MeetingDelivery): boolean {
    const meeting = this.meetings.get(delivery.meetingId)
    return meeting !== undefined && meeting.stage !== 'closed' && this.owes(meeting, tabId, delivery)
  }

  /** What this message asked of the session is still wanted now: the host's answer to its round, or a reviewer's reply to it. */
  private owes(meeting: Meeting, tabId: string, { round, kind, id }: { round: number; kind: MeetingDeliveryKind; id?: string | undefined }): boolean {
    if (round !== meeting.round) return false
    if (meeting.chat && id !== undefined && meeting.outstanding.get(tabId)?.id !== id) return false
    if (meeting.host.tabId === tabId) {
      if (meeting.stage !== 'host' || (kind !== 'digest' && kind !== 'reminder')) return false
      const currentId = meeting.outstanding.get(tabId)?.id
      if (meeting.coWork && id !== undefined) return id === currentId
      return id === undefined || currentId === undefined || id === currentId
    }
    const expected: MeetingDeliveryKind = meeting.discussing ? 'discussion' : meeting.vote ? 'vote' : 'post'
    return meeting.stage === 'reviewing' && meeting.awaiting.has(tabId) && kind === expected
  }

  private settleOutstanding(meeting: Meeting, tabId: string, { round, kind, id }: MeetingDelivery): void {
    const outstanding = meeting.outstanding.get(tabId)
    if (outstanding && outstanding.round === round && outstanding.kind === kind &&
      (!(meeting.coWork || meeting.chat) || outstanding.id === id)) meeting.outstanding.delete(tabId)
  }

  /** Once the host posts its next round or closes, any prior digest/reminder it held is answered and must not replay. */
  private clearHostDigest(meeting: Meeting): void {
    if (meeting.coWork) {
      meeting.cancelTimer?.()
      meeting.cancelTimer = null
      meeting.hostBlock = null
    }
    const outstanding = meeting.outstanding.get(meeting.host.tabId)
    if (outstanding && (outstanding.kind === 'digest' || outstanding.kind === 'reminder')) {
      meeting.outstanding.delete(meeting.host.tabId)
    }
  }

  /** Whether this session is a reviewer owing a reply now, which is when `postAnswer` takes one. */
  owesReply(tabId: string): boolean {
    for (const meeting of this.meetings.values()) {
      if (meeting.stage === 'closed' || !meeting.participants.has(tabId)) continue
      return ['post', 'vote', 'discussion'].includes(meeting.outstanding.get(tabId)?.kind ?? '')
    }
    return false
  }

  /**
   * The person hands in what a reviewer already answered. When a message could not be typed they may ask the session themselves,
   * and the desktop does not take such a turn for a reply on its own: it may be about anything. False when nothing is owed.
   */
  postAnswer(tabId: string, text: string): boolean {
    for (const meeting of this.meetings.values()) {
      if (meeting.stage === 'closed' || !meeting.participants.has(tabId)) continue
      if (!this.owesReply(tabId)) return false
      const delivery = meeting.outstanding.get(tabId)!
      // What was waiting to be typed has been answered. The folder still goes in, for the rounds to come.
      this.cancel(meeting, tabId)
      this.send(meeting, tabId, 'add-dir', meeting.folder)
      this.turnCompleted(tabId, delivery, text)
      return true
    }
    return false
  }

  /**
   * A session's usage totals changed (a `session.usage_checkpoint`). What it used since it was last counted is added to its
   * meeting's cost. Totals that went down started over (a new process), so all of the new value counts.
   */
  usage(tabId: string, totals: MeetingUsage): void {
    for (const meeting of this.meetings.values()) {
      if (meeting.stage === 'closed') continue
      const party = meeting.host.tabId === tabId ? meeting.host : meeting.participants.get(tabId)
      if (!party) continue
      const delta = (now: number, before: number): number => now >= before ? now - before : now
      meeting.cost = {
        nanoAiu: meeting.cost.nanoAiu + delta(totals.nanoAiu, party.counted.nanoAiu),
        premiumRequests: meeting.cost.premiumRequests + delta(totals.premiumRequests, party.counted.premiumRequests),
      }
      party.counted = { ...totals }
      this.changed(meeting)
    }
  }

  /** The session closed or its process ended for good. */
  leave(tabId: string): void {
    for (const meeting of this.meetings.values()) {
      if (meeting.stage === 'closed') continue
      if (meeting.host.tabId === tabId) { this.close(meeting, 'host-left'); continue }
      const participant = meeting.participants.get(tabId)
      if (!participant) continue
      this.removeParticipant(meeting, participant, `Session ${partyLabel(participant)} left`)
    }
  }

  /**
   * Bring back a meeting saved before the app closed. `find` gives the tab now holding a saved Copilot session, or null. A
   * meeting whose host is not back closes; a participant that is not back leaves. Each session gets the meeting folder again
   * and whatever it had been given and not finished answering; a round being reviewed starts its timeout over. Returns the
   * tabs taking part, which the caller starts, or null when nothing was restored.
   */
  restore(saved: unknown, transcript: string, find: (sessionId: string) => RestoredParty | null): string[] | null {
    const state = readSavedMeeting(saved)
    if (!state || state.stage === 'closed' || this.meetings.has(state.id)) return null
    const folder = join(this.root(), state.id)
    const host = state.host.sessionId ? find(state.host.sessionId) : null
    if (!host) {
      const note = transcriptEntry('Closed', 'The host session was not open after the app restarted.')
      this.effects.write(state.id, roundPaths(folder, state.round).transcript, bound(transcript + note, MAX_TRANSCRIPT_CHARS))
      this.effects.write(state.id, join(folder, MEETING_STATE_FILE), JSON.stringify({ ...state, stage: 'closed', outcome: 'host-left', outstanding: [] }))
      return null
    }
    const bySession = new Map<string, string>()
    const meeting: Meeting = {
      id: state.id,
      coWork: state.coWork === true,
      chat: null,
      folder,
      topic: state.topic,
      host: { tabId: host.tabId, title: host.title, folder: host.folder ?? state.host.folder, role: null, counted: state.host.counted },
      participants: new Map(),
      stage: state.stage,
      round: state.round,
      reviewRounds: state.reviewRounds ?? 0,
      overCapVote: state.overCapVote === true,
      maxRounds: state.maxRounds,
      vote: state.vote,
      post: state.post,
      hasChanges: state.hasChanges,
      replies: new Map(),
      awaiting: new Set(),
      late: state.late,
      discussing: state.discussing,
      reviewed: state.reviewed,
      held: state.held,
      pauseReason: state.pauseReason,
      remindedHost: state.remindedHost,
      hostRetries: state.hostRetries ?? 0,
      hostBlock: state.hostBlock ?? null,
      graceUntil: state.graceUntil ?? null,
      failedTurns: new Map(),
      outcome: null,
      closedAt: null,
      cancelTimer: null,
      transcript: transcript || `# Meeting ${state.id}\n`,
      outstanding: new Map(),
      cost: state.cost,
      gathering: false,
      voters: null,
      gone: [],
      skipping: new Set(),
    }
    bySession.set(state.host.sessionId!, host.tabId)
    this.meetings.set(meeting.id, meeting)
    this.appendTranscript(meeting, 'Restored', `The app restarted; the meeting goes on in round ${meeting.round}.`)
    const missing: SavedParty[] = []
    for (const entry of state.participants) {
      const tab = entry.sessionId ? find(entry.sessionId) : null
      if (!tab || tab.tabId === host.tabId || meeting.participants.has(tab.tabId)) { missing.push(entry); continue }
      bySession.set(entry.sessionId!, tab.tabId)
      meeting.participants.set(tab.tabId, { tabId: tab.tabId, title: tab.title, folder: tab.folder ?? entry.folder, role: entry.role, counted: entry.counted, joinedRound: entry.joinedRound, missed: entry.missed })
      if (entry.reply) meeting.replies.set(tab.tabId, entry.reply)
      if (entry.awaited && meeting.stage === 'reviewing') meeting.awaiting.add(tab.tabId)
    }
    for (const entry of missing) this.appendTranscript(meeting, `Session ${partyLabel(entry)} left`, 'It was not open after the app restarted.')
    for (const tabId of [host.tabId, ...meeting.participants.keys()]) this.send(meeting, tabId, 'add-dir', meeting.folder)
    for (const { sessionId, delivery } of state.outstanding) {
      const tabId = bySession.get(sessionId)
      if (tabId) {
        // Stable across repeated upgrades/restarts even when the old file has no delivery identity.
        const legacy=createHash('sha256').update(JSON.stringify([meeting.id,sessionId,delivery.round,delivery.kind,delivery.text])).digest('hex')
        const id=delivery.id??`${legacy.slice(0,8)}-${legacy.slice(8,12)}-${legacy.slice(12,16)}-${legacy.slice(16,20)}-${legacy.slice(20,32)}`
        this.send(meeting, tabId, delivery.kind, delivery.text, delivery.round,id,!delivery.id||delivery.recovered===true,delivery.again===true,delivery.deferral)
      }
    }
    if (meeting.stage === 'reviewing') {
      if (meeting.participants.size === 0) this.backToWaiting(meeting)
      else if (meeting.awaiting.size === 0) { this.finishRound(meeting); return [host.tabId, ...meeting.participants.keys()] }
      else {
        const timeout = meeting.graceUntil === null ? this.roundTimeoutMs()
          : Math.max(0, Math.min(CO_WORK_GRACE_MS, meeting.graceUntil - this.timers.now()))
        meeting.cancelTimer = this.timers.set(() => this.timeOut(meeting), timeout)
      }
    } else if (meeting.stage === 'waiting' && meeting.participants.size > 0) {
      // A first round held back for reviewers being started (`hold`) is not saved as held, and they are not started
      // again: those that joined before the restart would wait for a round nothing opens. It opens for them, as `join` would.
      this.openRound(meeting)
    }
    if (meeting.coWork && meeting.stage === 'host' && !meeting.hostBlock) this.watchCoWorkHost(meeting)
    this.changed(meeting)
    return [host.tabId, ...meeting.participants.keys()]
  }

  dispose(): void {
    this.idleChats.clear()
    for (const meeting of this.meetings.values()) meeting.cancelTimer?.()
    this.meetings.clear()
  }

  private hostedBy(tabId: string): Meeting {
    for (const meeting of this.meetings.values()) {
      if (meeting.stage !== 'closed' && meeting.host.tabId === tabId) return meeting
    }
    throw new MeetingError('This session does not host an open meeting. Start one first.')
  }

  private view(meeting: Meeting): MeetingView {
    return this.views().find((view) => view.id === meeting.id)!
  }

  /** Every message goes through here, so what a session has not finished answering is known (and saved). */
  private send(meeting: Meeting, tabId: string, kind: MeetingDeliveryKind, text: string, round = meeting.round,id:string=randomUUID(),recovered=false,again=false,deferral=false): void {
    // Keep the delivery decision stable across retries and restored sessions.
    const delivery: MeetingDelivery = { meetingId: meeting.id, round, kind, text,...(kind!=='add-dir'?{id}:{}),...(recovered?{recovered:true as const}:{}),...(again?{again:true as const}:{}) }
    if (deferral) delivery.deferral = true
    if (kind !== 'add-dir') meeting.outstanding.set(tabId, delivery)
    this.effects.deliver(tabId, delivery)
  }

  private cancel(meeting: Meeting, tabId: string): void {
    meeting.outstanding.delete(tabId)
    this.effects.cancel(meeting.id, tabId)
  }

  // The host stage shares the round timer slot. Opening a round, closing and disposal already cancel it.
  private syncChatIdleTimer(meeting: Meeting, chat: ChatState): void {
    if (meeting.participants.size === 0) {
      meeting.cancelTimer?.()
      meeting.cancelTimer = null
      return
    }
    meeting.cancelTimer ??= this.timers.set(() => {
      if (meeting.stage !== 'host' || !meeting.participants.size) return
      meeting.cancelTimer = null
      if (this.effects.chatSeatStarting?.(meeting.id)) {
        this.syncChatIdleTimer(meeting, chat)
        return
      }
      chat.idleClosed = true
      this.closeChat(meeting.id, `Chat closed after ${SESSION_CHAT_IDLE_MINUTES} minutes without a new message.`)
    }, SESSION_CHAT_IDLE_MINUTES * 60_000)
  }

  /** The renderer is told, and the meeting is saved, after every change. */
  private changed(meeting: Meeting): void {
    if (meeting.chat && meeting.stage === 'host') this.syncChatIdleTimer(meeting, meeting.chat)
    // Session chats have no restorable host or seats. Their transcript and round material are still written.
    if (!meeting.chat) this.effects.write(meeting.id, join(meeting.folder, MEETING_STATE_FILE), JSON.stringify(this.snapshot(meeting)))
    this.effects.changed()
  }

  private snapshot(meeting: Meeting): SavedMeeting {
    const saved = (party: Party): SavedParty => ({ sessionId: this.effects.sessionIdOf(party.tabId), title: party.title, folder: party.folder, role: party.role ?? null, counted: party.counted })
    return {
      version: 1,
      id: meeting.id,
      ...(meeting.coWork ? { coWork: true as const } : {}),
      topic: meeting.topic,
      host: saved(meeting.host),
      participants: [...meeting.participants.values()].map((participant) => ({
        ...saved(participant), joinedRound: participant.joinedRound, missed: participant.missed,
        reply: meeting.replies.get(participant.tabId) ?? null, awaited: meeting.awaiting.has(participant.tabId),
      })),
      stage: meeting.stage,
      round: meeting.round,
      reviewRounds: meeting.reviewRounds,
      ...(meeting.overCapVote ? { overCapVote: true as const } : {}),
      maxRounds: meeting.maxRounds,
      vote: meeting.vote,
      post: meeting.post,
      hasChanges: meeting.hasChanges,
      late: meeting.late,
      discussing: meeting.discussing,
      reviewed: meeting.reviewed,
      held: meeting.held,
      pauseReason: meeting.pauseReason,
      remindedHost: meeting.remindedHost,
      ...(meeting.coWork && meeting.stage === 'host' && meeting.hostRetries ? { hostRetries: meeting.hostRetries } : {}),
      ...(meeting.coWork && meeting.stage === 'host' && meeting.hostBlock ? { hostBlock: meeting.hostBlock } : {}),
      ...(meeting.coWork && meeting.stage === 'reviewing' && meeting.graceUntil !== null ? { graceUntil: meeting.graceUntil } : {}),
      outcome: meeting.outcome,
      cost: meeting.cost,
      outstanding: [...meeting.outstanding].flatMap(([tabId, delivery]) => {
        const sessionId = this.effects.sessionIdOf(tabId)
        return sessionId ? [{ sessionId, delivery }] : []
      }),
    }
  }

  private removeParticipant(meeting: Meeting, participant: Participant, heading: string): void {
    const tabId = participant.tabId
    // One a vote was put to and who leaves before it ends stays counted, without a vote: the others cannot agree for it.
    if (meeting.stage === 'reviewing' && meeting.voters?.has(tabId)) {
      meeting.gone.push({ title: participant.title, folder: participant.folder, role: participant.role ?? null, text: null, vote: null })
    }
    meeting.participants.delete(tabId)
    meeting.replies.delete(tabId)
    meeting.skipping.delete(tabId)
    this.cancel(meeting, tabId)
    this.appendTranscript(meeting, heading, `In round ${meeting.round}.`)
    const wasAwaited = meeting.awaiting.delete(tabId)
    if (meeting.participants.size === 0 && meeting.stage === 'reviewing' && meeting.voters !== null) {
      // The last of those a vote was put to is gone. The vote has failed, and the host is told: left waiting, it would be
      // put to whoever joins next (the seat that replaces this one, say), whose single AGREE would close the meeting.
      this.finishRound(meeting)
      return
    }
    if (meeting.participants.size === 0 && meeting.stage === 'reviewing') {
      this.backToWaiting(meeting)
    } else if (wasAwaited && meeting.awaiting.size === 0 && meeting.stage === 'reviewing') {
      this.finishRound(meeting)
      return
    }
    this.changed(meeting)
  }

  private nextRound(meeting: Meeting, kind: 'round' | 'propose-close', post: string, changes: string | null, overCapVote = false): void {
    meeting.overCapVote = overCapVote
    meeting.round++
    if (kind === 'round') meeting.reviewRounds++
    meeting.vote = kind === 'propose-close'
    meeting.post = post
    meeting.remindedHost = false
    this.writePost(meeting, meeting.vote ? `Round ${meeting.round}: the host proposes to close` : `Round ${meeting.round}: host`, meeting.vote ? null : changes)
    this.openRound(meeting)
    this.changed(meeting)
  }

  /** The host's next post when nobody is in the meeting: it becomes the next round, opened when someone joins. */
  private keepForNextReviewer(meeting: Meeting, kind: 'round' | 'propose-close', post: string, changes: string | null): void {
    meeting.overCapVote = false
    meeting.round++
    if (kind === 'round') meeting.reviewRounds++
    meeting.vote = kind === 'propose-close'
    meeting.post = post
    meeting.remindedHost = false
    this.writePost(meeting, meeting.vote ? `Round ${meeting.round}: the host proposes to close (nobody was in the meeting)` : `Round ${meeting.round}: host (nobody was in the meeting)`, meeting.vote ? null : changes)
    this.backToWaiting(meeting)
    this.changed(meeting)
  }

  /**
   * Nobody is left to answer the round: it starts over for whoever joins next. A discussion in progress is abandoned with
   * it; otherwise the next review would be taken for a discussion answer, and the old reviews would reach the host with it.
   * Whether the round is a vote stays as it is: a proposal nobody answered is still the host's proposal. A post the host
   * then makes while waiting is a new post to review, and clears it (see `post`).
   */
  private backToWaiting(meeting: Meeting): void {
    meeting.cancelTimer?.()
    meeting.cancelTimer = null
    meeting.graceUntil = null
    meeting.replies.clear()
    meeting.discussing = false
    meeting.reviewed = null
    meeting.voters = null
    meeting.gone = []
    meeting.skipping.clear()
    meeting.stage = 'waiting'
  }

  private openRound(meeting: Meeting): void {
    meeting.stage = 'reviewing'
    meeting.graceUntil = null
    meeting.discussing = false
    meeting.reviewed = null
    meeting.replies.clear()
    meeting.awaiting = new Set(meeting.participants.keys())
    meeting.voters = meeting.vote ? new Set(meeting.participants.keys()) : null
    meeting.gone = []
    meeting.skipping.clear()
    meeting.cancelTimer?.()
    meeting.cancelTimer = this.timers.set(() => this.timeOut(meeting), this.roundTimeoutMs())
    for (const tabId of meeting.participants.keys()) this.deliverRound(meeting, tabId, false)
  }

  private deliverRound(meeting: Meeting, tabId: string, joinedLate: boolean): void {
    const host = meeting.host
    const participant = meeting.participants.get(tabId)
    const role = participant?.role ?? null
    const deferral = this.deferralActive(meeting)
    const text = meeting.vote
      ? voteMessage({ id: meeting.id, round: meeting.round, host, summary: meeting.post, folder: meeting.folder, joinedLate, role, deferral, coWork: meeting.coWork })
      : postMessage({ id: meeting.id, round: meeting.round, topic: meeting.topic, host, post: meeting.post, folder: meeting.folder, hasChanges: meeting.hasChanges, previousReplies: meeting.round > 1, joinedLate, role, deferral, coWork: meeting.coWork, chat: Boolean(meeting.chat), chatImage: meeting.chat?.imagePath, workspace: participant?.folder ?? null })
    this.send(meeting, tabId, meeting.vote ? 'vote' : 'post', text, meeting.round, undefined, false, false, deferral)
  }

  private timeOut(meeting: Meeting): void {
    meeting.cancelTimer = null
    if (meeting.stage !== 'reviewing') return
    if (meeting.coWork) {
      this.coWorkTimeOut(meeting)
      return
    }
    // A reviewer that was never asked has not missed anything. Ending the round now would drop its message and tell the host
    // nobody answered, so the round waits for the delivery, which the person is told about.
    if (!meeting.chat && [...meeting.awaiting].some((tabId) => this.effects.undelivered?.(tabId, meeting.id) === true)) {
      meeting.cancelTimer = this.timers.set(() => this.timeOut(meeting), this.roundTimeoutMs())
      return
    }
    for (const tabId of meeting.awaiting) this.cancel(meeting, tabId)
    // Those that may be taken out for silence count the round they let pass; the round ends as usual first.
    const silent = [...meeting.awaiting].flatMap((tabId) => {
      const participant = meeting.participants.get(tabId)
      if (!participant || this.effects.dropsWhenSilent?.(tabId) !== true) return []
      participant.missed++
      return participant.missed >= MAX_SILENT_ROUNDS ? [participant] : []
    })
    this.finishRound(meeting)
    for (const participant of silent) {
      if (!this.isOpen(meeting.id) || !meeting.participants.has(participant.tabId)) continue
      this.removeParticipant(meeting, participant, `Session ${partyLabel(participant)} was taken out: no reply in ${MAX_SILENT_ROUNDS} rounds in a row`)
      this.effects.dropped?.(participant.tabId, `You were taken out of meeting ${meeting.id}: no reply in ${MAX_SILENT_ROUNDS} rounds in a row.`)
    }
  }

  private roundTimeoutMs(): number {
    return this.settings().roundTimeoutMinutes * 60_000
  }

  private coWorkTimeOut(meeting: Meeting): void {
    if (meeting.graceUntil === null) {
      meeting.graceUntil = this.timers.now() + CO_WORK_GRACE_MS
      meeting.cancelTimer = this.timers.set(() => this.timeOut(meeting), CO_WORK_GRACE_MS)
      for (const tabId of meeting.awaiting) {
        const delivery = meeting.outstanding.get(tabId)
        if (!delivery || delivery.again || !this.owes(meeting, tabId, delivery)) continue
        if (this.effects.undelivered?.(tabId, meeting.id, delivery) || this.effects.inTurn?.(tabId, delivery)) continue
        this.retryCoWorkAttendee(meeting, tabId, delivery, 0)
      }
      this.changed(meeting)
      return
    }

    const phase = meeting.discussing ? 'the discussion' : meeting.vote ? 'the vote' : 'this round'
    for (const tabId of meeting.awaiting) {
      const participant = meeting.participants.get(tabId)!
      this.appendTranscript(meeting, `Round ${meeting.round}: no reply from ${partyLabel(participant)}`, `No reply in time for ${phase}.`)
      this.cancel(meeting, tabId)
    }
    this.finishRound(meeting)
  }

  private coWorkAttendeeReminder(meeting: Meeting): string {
    const kind = meeting.discussing ? 'discussion' : meeting.vote ? 'vote' : 'post'
    return attendeeReminderMessage(meeting.id, meeting.round, kind, meeting.folder)
  }

  private retryCoWorkAttendee(meeting: Meeting, tabId: string, delivery: MeetingDelivery, delay: number): void {
    const again = this.renew(meeting, tabId, { ...delivery, text: this.coWorkAttendeeReminder(meeting) })
    if (delay === 0) this.effects.deliver(tabId, again)
    else this.sendAgainSoon(meeting, tabId, again, delay)
  }

  /** Everything collected is in (or the round timed out): on to the discussion, the host, or the close. */
  private finishRound(meeting: Meeting): void {
    meeting.cancelTimer?.()
    meeting.cancelTimer = null
    meeting.graceUntil = null
    const view = (participant: Participant): MeetingReplyView => {
      const reply = meeting.replies.get(participant.tabId)
      return { title: participant.title, folder: participant.folder, role: participant.role ?? null, text: reply?.text ?? null, vote: reply?.vote ?? null }
    }
    // A vote counts those it was put to: not one who joined since, and also one who left since (who did not vote).
    // Nor does any round count one who is here without having been asked in it: they have no reply to be missing.
    const voters = meeting.voters
    const asked = [...meeting.participants.values()].filter(({ tabId }) => !meeting.skipping.has(tabId) &&
      (!(meeting.coWork || meeting.chat) || !meeting.discussing || meeting.awaiting.has(tabId) || meeting.replies.has(tabId)))
    const collected = voters === null
      ? asked.map(view)
      : [...asked.filter((participant) => voters.has(participant.tabId)).map(view), ...meeting.gone]
    meeting.voters = null
    meeting.gone = []
    // `skipping` stays as it is through a discussion, which is still this round; the next round to open clears it.
    meeting.awaiting.clear()
    const paths = roundPaths(meeting.folder, meeting.round)
    if (meeting.discussing) {
      const reviewed = meeting.reviewed ?? []
      const late = meeting.late
      meeting.late = []
      meeting.discussing = false
      meeting.reviewed = null
      this.effects.write(meeting.id, paths.replies, repliesDocument(meeting.id, meeting.round, reviewed, late, collected, meeting.coWork))
      this.toHost(meeting, reviewed, late, collected)
      return
    }
    // Co-work attendees always have a pass to answer peer requests. Reviews use the discussion setting.
    const responders = [...meeting.participants.values()].filter((participant) => meeting.replies.get(participant.tabId)?.text)
    if (!meeting.vote && (meeting.chat || meeting.coWork || this.settings().discussion === true) && responders.length >= 2) {
      this.effects.write(meeting.id, paths.replies, repliesDocument(meeting.id, meeting.round, collected, [], null, meeting.coWork))
      const replyOf = new Map(responders.map((participant) => [participant.tabId, view(participant)]))
      meeting.discussing = true
      meeting.reviewed = collected
      meeting.replies = new Map()
      meeting.awaiting = new Set(responders.map((participant) => participant.tabId))
      meeting.cancelTimer = this.timers.set(() => this.timeOut(meeting), this.roundTimeoutMs())
      this.appendTranscript(meeting, `Round ${meeting.round}: discussion`, `${responders.length} ${meeting.coWork ? 'attendees' : 'reviewers'} answer each other.`)
      for (const participant of responders) {
        const others = responders.filter((other) => other.tabId !== participant.tabId).map((other) => replyOf.get(other.tabId)!)
        this.send(meeting, participant.tabId, 'discussion', discussionMessage({ id: meeting.id, round: meeting.round, others, folder: meeting.folder, role: participant.role ?? null, coWork: meeting.coWork, chat: Boolean(meeting.chat), workspace: participant.folder }))
      }
      this.changed(meeting)
      return
    }
    const late = meeting.late
    meeting.late = []
    this.effects.write(meeting.id, paths.replies, repliesDocument(meeting.id, meeting.round, collected, late, null, meeting.coWork))
    if (meeting.vote && collected.length > 0 && collected.every((reply) => reply.vote === 'agree')) {
      // The votes may carry follow-ups even if the setting was turned off while they were cast: point the host at them.
      const followUps = !meeting.coWork && (this.deferralActive(meeting) || collected.some((reply) => /^\s*(?:[-*]\s+)?Follow-up:/im.test(reply.text ?? '')))
      this.send(meeting, meeting.host.tabId, 'agreed', agreedMessage(meeting.id, meeting.round, collected.length, meeting.folder, followUps, meeting.coWork))
      this.close(meeting, 'agreed')
      return
    }
    this.toHost(meeting, collected, late, null)
  }

  private toHost(meeting: Meeting, replies: MeetingReplyView[], late: MeetingReplyView[], discussion: MeetingReplyView[] | null): void {
    meeting.stage = 'host'
    if (meeting.chat) {
      for (const reply of replies) {
        if (!reply.text) this.addChatMessage(meeting.chat, 'status', reply.title, 'No answer received.')
      }
      for (const reply of discussion ?? []) {
        if (!reply.text) this.addChatMessage(meeting.chat, 'status', reply.title, 'No discussion reply received.')
      }
      this.changed(meeting)
      return
    }
    meeting.remindedHost = false
    meeting.hostRetries = 0
    meeting.hostBlock = null
    this.send(meeting, meeting.host.tabId, 'digest', digestMessage({ id: meeting.id, round: meeting.round, vote: meeting.vote,
      folder: meeting.folder, replies, late, discussion, replacements: meeting.skipping.size,
      deferral: this.deferralActive(meeting), coWork: meeting.coWork, workspace: meeting.host.folder }))
    if (meeting.coWork) this.watchCoWorkHost(meeting)
    this.changed(meeting)
  }

  /**
   * Minor findings may be deferred: the setting is on and the meeting has had that many review rounds. For a review round
   * the count includes it; for a vote it is the review rounds before it. Read live, as the setting can change.
   */
  private deferralActive(meeting: Meeting): boolean {
    return !meeting.coWork && !meeting.chat && minorDeferralActive(this.settings().minorDeferralRounds, meeting.reviewRounds)
  }

  private hostSilent(meeting: Meeting): void {
    if (meeting.coWork) {
      this.retryCoWorkHost(meeting, 'unanswered', MEETING_TURN_RETRY_MS)
      return
    }
    if (!meeting.remindedHost) {
      meeting.remindedHost = true
      this.send(meeting, meeting.host.tabId, 'reminder', reminderMessage(meeting.id, roundPaths(meeting.folder, meeting.round).replies, meeting.coWork))
      this.changed(meeting)
      return
    }
    this.pause(meeting, 'host-silent')
  }

  private watchCoWorkHost(meeting: Meeting, backoff = 0): void {
    meeting.cancelTimer?.()
    meeting.cancelTimer = this.timers.set(() => {
      meeting.cancelTimer = null
      if (meeting.stage !== 'host' || meeting.hostBlock) return
      const tabId = meeting.host.tabId
      const outstanding = meeting.outstanding.get(tabId)
      // An ongoing turn keeps its receipt. Still check later for a turn that ends without confirmation.
      if (outstanding && this.effects.inTurn?.(tabId, outstanding)) {
        this.watchCoWorkHost(meeting)
        return
      }
      if (outstanding && this.effects.undelivered?.(tabId, meeting.id, outstanding)) {
        if (this.effects.canNudgePending?.(tabId)) this.retryCoWorkHost(meeting, 'unanswered', 0, outstanding)
        else this.blockCoWorkHost(meeting, 'delivery')
        return
      }
      this.retryCoWorkHost(meeting, 'unanswered', 0)
    }, this.roundTimeoutMs() + backoff)
  }

  private retryCoWorkHost(meeting: Meeting, reason: 'unanswered' | 'model', delay: number, pending?: MeetingDelivery): void {
    const tabId = meeting.host.tabId
    if (meeting.hostRetries >= MEETING_TURN_RETRIES) {
      if (!pending) this.cancel(meeting, tabId)
      this.blockCoWorkHost(meeting, reason)
      return
    }
    meeting.hostRetries++
    meeting.hostBlock = null
    if (pending) this.effects.deliver(tabId, pending)
    else {
      const text = reminderMessage(meeting.id, roundPaths(meeting.folder, meeting.round).replies, true)
      const again = this.renew(meeting, tabId, { round: meeting.round, kind: 'reminder', text })
      if (delay === 0) this.effects.deliver(tabId, again)
      else this.sendAgainSoon(meeting, tabId, again, delay)
    }
    this.watchCoWorkHost(meeting, delay)
    this.changed(meeting)
  }

  private blockCoWorkHost(meeting: Meeting, reason: HostBlock): void {
    meeting.cancelTimer?.()
    meeting.cancelTimer = null
    if (meeting.hostBlock !== reason) {
      meeting.hostBlock = reason
      const text = reason === 'delivery' ? 'The host delivery is still pending or needs reconciliation.'
        : reason === 'discarded' ? 'The outstanding host handoff was discarded.'
        : reason === 'model' ? 'The host model failed after the automatic reminders.'
        : 'The host has not answered after the automatic reminders.'
      this.appendTranscript(meeting, `Round ${meeting.round}: waiting for the host`, text)
      this.effects.notify(meeting.id, `Co-work meeting ${meeting.id}: ${text}`)
    }
    this.changed(meeting)
  }

  private pause(meeting: Meeting, reason: 'round-limit' | 'host-silent'): void {
    meeting.stage = 'paused'
    meeting.pauseReason = reason
    this.effects.notify(meeting.id, reason === 'round-limit'
      ? `Meeting ${meeting.id} reached ${meeting.maxRounds} rounds. ${meetingResumeGuidance(meeting)}`
      : `Meeting ${meeting.id} is paused: its host did not answer the round. ${meetingResumeGuidance(meeting)}`)
    this.changed(meeting)
  }

  private close(meeting: Meeting, outcome: MeetingOutcome): void {
    meeting.cancelTimer?.()
    meeting.cancelTimer = null
    meeting.graceUntil = null
    meeting.stage = 'closed'
    meeting.outcome = outcome
    meeting.closedAt = this.timers.now()
    meeting.awaiting.clear()
    meeting.gathering = false
    meeting.voters = null
    meeting.gone = []
    meeting.skipping.clear()
    meeting.held = null
    // The agreed notice to the host was queued just before; everything else not yet typed is dropped.
    for (const tabId of meeting.participants.keys()) this.cancel(meeting, tabId)
    if (outcome !== 'agreed' && !meeting.chat) this.cancel(meeting, meeting.host.tabId)
    meeting.outstanding.clear()
    const how: Record<MeetingOutcome, string> = {
      agreed: 'Everyone agreed; the meeting is closed.',
      ended: 'The host ended the meeting.',
      stopped: 'The person stopped the meeting.',
      'host-left': 'The host session closed.',
    }
    if (meeting.chat) {
      meeting.chat.closeReason ??= outcome === 'host-left' ? 'The host session closed.' : 'You stopped the chat.'
      this.appendTranscript(meeting, 'Closed', meeting.chat.closeReason)
    } else {
      this.appendTranscript(meeting, 'Closed', how[outcome])
      this.effects.notify(meeting.id, `Meeting ${meeting.id}: ${how[outcome]}`)
    }
    this.changed(meeting)
  }

  private writePost(meeting: Meeting, heading: string, changes: string | null): void {
    const paths = roundPaths(meeting.folder, meeting.round)
    meeting.hasChanges = changes !== null && changes.trim().length > 0
    const body = meeting.chat?.imagePath ? meeting.post + '\n' + meeting.chat.imagePath : meeting.post
    this.effects.write(meeting.id, paths.post, body)
    if (meeting.chat) this.addChatMessage(meeting.chat, 'question', 'You', meeting.post)
    if (meeting.hasChanges) this.effects.write(meeting.id, paths.changes, sharedChanges(changes!))
    this.appendTranscript(meeting, heading, body + (meeting.hasChanges ? `\n\n(Changes: ${paths.changes})` : ''))
  }

  private appendTranscript(meeting: Meeting, heading: string, body: string): void {
    if (meeting.transcript.length >= MAX_TRANSCRIPT_CHARS) return
    meeting.transcript = bound(meeting.transcript + transcriptEntry(heading, body), MAX_TRANSCRIPT_CHARS, '\n\n(The transcript stops here: it reached its size limit.)\n')
    this.effects.write(meeting.id, roundPaths(meeting.folder, meeting.round).transcript, meeting.transcript)
  }

  private forgetOldMeetings(): void {
    const now = this.timers.now()
    for (const [id, meeting] of this.meetings) {
      if (meeting.closedAt === null || now - meeting.closedAt <= CLOSED_MEETING_LINGER_MS) continue
      if (meeting.chat?.idleClosed) this.idleChats.set(id, { view: this.chatView(meeting, meeting.chat), folder: meeting.folder })
      this.meetings.delete(id)
    }
  }
}

/**
 * A patch as it may be kept anywhere in the meeting folder, which every reviewer can read: secret files withheld and
 * credentials masked first, then cut to size, so a secret file's section is withheld whole, never cut in the middle.
 * Filtering an already filtered patch changes nothing.
 */
function sharedChanges(changes: string): string {
  return bound(shareablePatch(changes), MAX_MEETING_PATCH_CHARS, '\n# The patch stops here: it exceeded the meeting limit.\n')
}

function bound(text: string, limit: number, note = ''): string {
  return text.length <= limit ? text : text.slice(0, limit) + note
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value)
const text = (value: unknown, limit: number): string | null => typeof value === 'string' ? value.slice(0, limit) : null
const count = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0
const usageOf = (value: unknown): MeetingUsage => isRecord(value) ? { nanoAiu: count(value.nanoAiu), premiumRequests: count(value.premiumRequests) } : { ...NO_USAGE }
/** A Copilot session id, or an outside agent's seat id (meeting-guests.ts), which is what a saved meeting remembers it by. */
const sessionIdOf = (value: unknown): string | null => typeof value === 'string' && /^(?:[0-9a-f-]{36}|guest:[0-9a-f]{16})$/i.test(value) ? value : null
const roundOf = (value: unknown): number | null => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 1000 ? value : null

function partyOf(value: unknown): SavedParty | null {
  if (!isRecord(value)) return null
  return {
    sessionId: sessionIdOf(value.sessionId),
    title: text(value.title, 200) ?? 'A session',
    folder: text(value.folder, 4096),
    role: typeof value.role === 'string' ? cleanRole(value.role) || null : null,
    counted: usageOf(value.counted),
  }
}

/** Replies as the host reads them (a label and the text), saved for late replies and a round under discussion. */
function replyViewsOf(values: readonly unknown[]): MeetingReplyView[] {
  return values.slice(0, MAX_MEETING_PARTICIPANTS * 4).flatMap((entry) => {
    const party = partyOf(entry)
    if (!party || !isRecord(entry)) return []
    return [{ title: party.title, folder: party.folder, role: party.role, text: text(entry.text, MAX_MEETING_REPLY_CHARS), vote: entry.vote === 'agree' || entry.vote === 'object' ? entry.vote : null }]
  })
}

function replyOf(value: unknown): Reply | null {
  if (!isRecord(value)) return null
  return { text: text(value.text, MAX_MEETING_REPLY_CHARS), vote: value.vote === 'agree' || value.vote === 'object' ? value.vote : null }
}

function deliveryOf(value: unknown, meetingId: string): MeetingDelivery | null {
  if (!isRecord(value)) return null
  const round = roundOf(value.round)
  const kind = DELIVERY_KINDS.find((candidate) => candidate === value.kind)
  const body = text(value.text, MAX_MEETING_POST_CHARS + MAX_MEETING_REPLY_CHARS * MAX_MEETING_PARTICIPANTS)
  if(value.id!==undefined&&(typeof value.id!=='string'||!/^[a-f0-9-]{36}$/.test(value.id)))return null
  return round && kind && body !== null ? { meetingId, round, kind, text: body,...(value.deferral===true?{deferral:true as const}:{}),...(typeof value.id==='string'?{id:value.id}:{}),...(value.recovered===true?{recovered:true as const}:{}),...(value.again===true?{again:true as const}:{}) } : null
}

/** A saved meeting as written by `snapshot`; anything malformed is not restored. The file is the desktop's own, but on disk. */
function readSavedMeeting(value: unknown): SavedMeeting | null {
  if (!isRecord(value) || value.version !== 1 || typeof value.id !== 'string' || !MEETING_ID_PATTERN.test(value.id)) return null
  if (value.coWork !== undefined && value.coWork !== true) return null
  const id = value.id
  const stage = STAGES.find((candidate) => candidate === value.stage)
  const round = roundOf(value.round)
  const maxRounds = roundOf(value.maxRounds)
  const host = partyOf(value.host)
  const post = text(value.post, MAX_MEETING_POST_CHARS)
  if (!stage || !round || !maxRounds || !host || post === null || !Array.isArray(value.participants)) return null
  const participants = value.participants.slice(0, MAX_MEETING_PARTICIPANTS).flatMap((entry) => {
    const party = partyOf(entry)
    if (!party || !isRecord(entry)) return []
    const missed = typeof entry.missed === 'number' && Number.isInteger(entry.missed) && entry.missed >= 0 ? Math.min(entry.missed, MAX_SILENT_ROUNDS) : 0
    return [{ ...party, joinedRound: roundOf(entry.joinedRound) ?? 1, reply: replyOf(entry.reply), awaited: entry.awaited === true, missed }]
  })
  const held = isRecord(value.held) && (value.held.kind === 'round' || value.held.kind === 'propose-close') && typeof value.held.text === 'string'
    ? { kind: value.held.kind, text: value.held.text.slice(0, MAX_MEETING_POST_CHARS), changes: typeof value.held.changes === 'string' ? sharedChanges(value.held.changes) : null } as HeldPost
    : null
  const late = Array.isArray(value.late) ? replyViewsOf(value.late) : []
  const outstanding = Array.isArray(value.outstanding) ? value.outstanding.flatMap((entry) => {
    if (!isRecord(entry)) return []
    const sessionId = sessionIdOf(entry.sessionId)
    const delivery = deliveryOf(entry.delivery, id)
    return sessionId && delivery ? [{ sessionId, delivery }] : []
  }) : []
  return {
    version: 1,
    id,
    ...(value.coWork === true ? { coWork: true as const } : {}),
    topic: cleanTopic(text(value.topic, 1000) ?? ''),
    host,
    participants,
    stage,
    round,
    ...(typeof value.reviewRounds === 'number' && Number.isInteger(value.reviewRounds) && value.reviewRounds >= 0 && value.reviewRounds <= round
      ? { reviewRounds: value.reviewRounds } : {}),
    ...(value.overCapVote === true ? { overCapVote: true as const } : {}),
    maxRounds,
    vote: value.vote === true,
    post,
    hasChanges: value.hasChanges === true,
    late,
    // A discussion is only ever part of a review round being collected.
    discussing: value.discussing === true && stage === 'reviewing' && Array.isArray(value.reviewed),
    reviewed: value.discussing === true && Array.isArray(value.reviewed) ? replyViewsOf(value.reviewed) : null,
    held,
    pauseReason: value.pauseReason === 'round-limit' || value.pauseReason === 'host-silent' ? value.pauseReason : null,
    remindedHost: value.remindedHost === true,
    ...(value.coWork === true && stage === 'host' && typeof value.hostRetries === 'number' && Number.isInteger(value.hostRetries) &&
      value.hostRetries >= 0 && value.hostRetries <= MEETING_TURN_RETRIES ? { hostRetries: value.hostRetries } : {}),
    ...(value.coWork === true && stage === 'host' && (value.hostBlock === 'unanswered' || value.hostBlock === 'model' ||
      value.hostBlock === 'delivery' || value.hostBlock === 'discarded') ? { hostBlock: value.hostBlock } : {}),
    ...(value.coWork === true && stage === 'reviewing' && typeof value.graceUntil === 'number' &&
      Number.isSafeInteger(value.graceUntil) && value.graceUntil > 0 ? { graceUntil: value.graceUntil } : {}),
    outcome: OUTCOMES.find((candidate) => candidate === value.outcome) ?? null,
    cost: usageOf(value.cost),
    outstanding,
  }
}

export function randomMeetingId(taken: (id: string) => boolean): string {
  for (;;) {
    let id = ''
    for (let index = 0; index < 4; index++) id += MEETING_ID_ALPHABET[randomInt(MEETING_ID_ALPHABET.length)]
    if (!taken(id)) return id
  }
}

const JOIN_REQUEST = /\bjoin\b[^\n]{0,40}?\b(?:meeting|chat)\b\s*(?:id\s*)?[#:]?\s*([a-z0-9]{4})\b([^\n]*)/i
const JOIN_ROLE = /^\s*,?\s*as\s+(?:an?\s+|the\s+)?(\S[^\n]*)$/i

/** The meeting id (and the role, "join meeting K7QF as security reviewer") in a message the person typed, or null. */
export function joinRequest(text: string): { id: string; role: string | null } | null {
  const match = JOIN_REQUEST.exec(text)
  const id = match?.[1]?.toUpperCase()
  if (!id || !MEETING_ID_PATTERN.test(id)) return null
  const role = JOIN_ROLE.exec(match![2] ?? '')?.[1]
  return { id, role: role ? cleanRole(role) || null : null }
}
