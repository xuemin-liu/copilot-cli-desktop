/**
 * Meeting commands in the main process: permission grants, native local review, the guest MCP endpoint, and the
 * commands a session's helper or the MCP tools send (start, round, close, follow-up).
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { readPrFeedbackPage } from './pr-feedback-page.js'
import { tabSupportsTaskReporting } from './workflow-capabilities.js'
import type { FollowupGrant } from './workflow-followups.js'
import { PrPostRejected } from './pr-loop-posts.js'
import {
  prLoopRequest,
  prQueueRequest,
} from './pr-loop-request.js'
import { reviewCheckoutState } from './pr-review-launch.js'
import { githubCliApi } from './workflow-github.js'
import { settleHostDelivery } from './workflow-meeting-journal.js'
import { WorkflowTaskLimitError } from './workflow-store.js'
import {
  readFile,
  rm,
} from 'node:fs/promises'
import {
  join,
  resolve,
} from 'node:path'
import {
  app,
  dialog,
} from 'electron'
import { isSameFolder } from './file-view.js'
import type { PtySession } from './pty-session.js'
import type { MeetingReviewerSeat } from './meeting-reviewers.js'
import { isValidSessionId } from './session-id.js'
import {
  joinRequest,
  type MeetingDelivery,
  MeetingError,
  type MeetingView,
} from './meeting.js'
import {
  DELIVERY_GRANT_MS,
  isDeliverPrRequest,
  readDeliveryTarget,
} from './deliver-pr.js'
import type {
  FollowUpMatchContext,
  FollowUpMeetingConfirmation,
} from './meeting-follow-up.js'
import {
  type GuestContact,
  meetingWaitingOn,
} from './meeting-contact.js'
import {
  type CompletedTurn,
  confirmedMeetingReply,
  type MeetingTurnReader,
  verifiedMeetingReply,
} from './meeting-turns.js'
import type {
  NativeHostOwner,
  NativeHostTab,
  NativeRelayCommand,
} from './native-local-host.js'
import {
  MEETING_MARKER_PREFIX,
  nativeChangesCall,
  nativeLocalReviewMessage,
} from './meeting-messages.js'
import {
  GUEST_SEATS_FILE,
  materialPage,
  PAGE_OFFSET_ERROR,
} from './meeting-guests.js'
import { DEFAULT_GUEST_MCP_PORT } from './meeting-guest-mcp.js'
import type {
  MeetingCommand,
  MeetingRequest,
  MeetingResponse,
  MeetingStartReceipt,
} from './meeting-session.js'
import type { DesktopSessionTab } from './types.js'
import { realPathNative } from './real-path.js'
import {
  type GrantAnswer,
  type GrantQuestion,
  MeetingGrants,
} from './meeting-grants.js'
import {
  automationCloses,
  broadcastState,
  followUpConfirmations,
  guestDeps,
  guestMailbox,
  guestMcp,
  meetingGitRunner,
  meetingHub,
  meetingOutbox,
  meetingReviewers,
  meetingStartFailures,
  meetingTabTag,
  meetingWrites,
  NATIVE_LOCAL_REVIEW,
  nativeHosts,
  taskWarnings,
  tempReviewers,
  writeAppLog,
} from './main.js'
import {
  deliveryError,
  deliveryJournal,
  followups,
  mainWindow,
  multipleDocuments,
  prPosts,
  prPostsError,
  tabsState,
  workflowError,
} from './main-variables.js'
import {
  deliveryViews,
  startPrLoopFromChat,
  workflows,
} from './main-workflow-stores.js'
import {
  askFollowUpConfirmation,
  scheduleMeetingPump,
} from './main-reviewer-seats.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import { noteTurn } from './main-git-runtime.js'
import {
  automaticTurns,
  linkTaskContext,
  taskContext,
} from './main-automation.js'
import { endAutomatic } from './main-followups.js'
import {
  missingChecks,
  reviewEnrollments,
  reviewerTasks,
  validReviewerTask,
} from './main-reviewer-tasks.js'
import { setReviewQueueFromChat } from './main-review-launch.js'
import { promptDrafts } from './main-session-names.js'
import {
  desktopSendRecorded,
  desktopSendTakenOver,
  endDesktopSends,
  keepGoingTaskReported,
  settleDesktopSend,
} from './main-desktop-sends.js'
import { showNotification } from './main-window-tray.js'
import {
  meetingTabTags,
  meetingTabTagsFolder,
} from './main-other-cli.js'
import {
  coWorkMeetingParty,
  deferredHostReceipts,
  deliveryGrants,
  endMeetingJournal,
  meetingCommands,
  meetingJournalTurns,
  meetingParty,
  meetingPauseForPerson,
  meetingPromptChecks,
  meetingReader,
  meetingReaders,
  meetingRecipientPause,
  meetingTurnsTakenOver,
  sessionAnswers,
  sessionLastOutputAt,
  stalledMeetingDeliveries,
} from './main-meeting-delivery.js'
import {
  guestRoot,
  wslInvitations,
} from './main-wsl-meetings.js'
import {
  advanceGroupTempReviewers,
  finishGroupTempReviewers,
  prepareNativeDelivery,
  startTempReviewersCommand,
  tempGroupStatusPayload,
  waitHostTempReviewers,
} from './main-pr-reviewers.js'
import {
  meetingCopilotSeatOf,
  meetingPlaceProblem,
  meetingPreflight,
  meetingReviewCommit,
  resolveMeetingHostTab,
  retryHostedReviewer,
  startMeetingReviewers,
} from './main-meeting-reviewers.js'

let sharedMeetingGrants: MeetingGrants | null = null
/** The questions an outside agent's request puts to the person: see `meeting-grants.ts`. */
export function meetingGrants(): MeetingGrants {
  sharedMeetingGrants ??= new MeetingGrants({
    file: join(app.getPath('userData'), 'meeting-change-grants.json'),
    canonical: (folder) => realPathNative(folder),
    ask: askMeetingGrant,
    saveFailed: () => { void writeAppLog('Could not save the meeting permission. Approval applies to this meeting only.').catch(() => {}) },
  })
  return sharedMeetingGrants
}

async function askMeetingGrant(question: GrantQuestion): Promise<GrantAnswer> {
  const owner = mainWindow
  // Nobody to ask is a "no": the request came from a program, and only a person can say yes.
  if (!owner || owner.isDestroyed()) return 'deny'
  if (!owner.isVisible()) owner.show()
  owner.focus()
  if (!owner.isFocused()) owner.flashFrame(true)
  const attach = question.kind === 'attach-changes'
  const { response } = await dialog.showMessageBox(owner, {
    type: 'question',
    title: 'Review meeting',
    message: attach
      ? `Attach the uncommitted changes of this folder to a review meeting?\n\n${question.folder}`
      : `Let “${question.agent}” read the changes shared in meeting ${question.meetingId}?`,
    detail: 'Permission to share uncommitted changes is separate from your hidden reviewer setting.\n\n' + (attach
      ? `An agent that calls itself “${question.agent}” is starting a review meeting and named this folder. It would get the folder's uncommitted changes and up to 100 of its new files, with secrets masked, and so would every reviewer in the meeting.\n\nThe meeting tools need no sign-in, so the name is only what the program said. Allow this only if you asked an agent to host a meeting for this project.`
      : `It joined with the meeting's id only, not with an invitation you made. The post and the replies are already open to it; this is about the uncommitted changes the host attached.\n\nThe meeting tools need no sign-in, so the name is only what the program said. Allow this only if you told an agent to join this meeting.`),
    buttons: attach ? ['Don’t allow', 'Allow for this meeting', 'Always allow for this folder'] : ['Don’t allow', 'Allow'],
    // It can appear while the person is pressing Enter somewhere else.
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  })
  return response === 2 ? 'always' : response === 1 ? 'once' : 'deny'
}

const NATIVE_LOCAL_REVIEW_UNAVAILABLE = 'Verified local review through this helper is available on Windows only.'
const LOCAL_REVIEW_PROMPT = /^\s*[/$]review-and-fix-local(?=\s|$)/i

/** The meeting's host attached a verified local snapshot in this run of the desktop. */
export function localReviewMeeting(meetingId: string, hostId = meetingHub.views().find(meeting => meeting.id === meetingId)?.hostTabId): boolean {
  const host = hostId ? guestMailbox.seat(hostId) : null
  return !!host && host.closed === null && guestMailbox.localReview.active(host)
}

/** The live session whose helper reads count for a hidden Copilot reviewer. A relaunch has another one. */
export function nativeReviewerSession(seat: MeetingReviewerSeat): PtySession | null {
  if (seat.cli !== 'copilot' || seat.lifecycle !== 'joined' || !seat.tabId) return null
  const session = managedTabs.get(seat.tabId)?.session
  return session && session.status === 'running' ? session : null
}

/** A hidden Copilot reviewer of a verified local review is told to read the patch where Desktop can count its pages. */
export function nativeLocalReviewDelivery(tabId: string, delivery: MeetingDelivery): MeetingDelivery {
  if (!NATIVE_LOCAL_REVIEW || delivery.kind !== 'post') return delivery
  const found = meetingReviewers.seatByTabId(tabId)
  if (!found || found.seat.cli !== 'copilot' || found.group.meetingId !== delivery.meetingId || !localReviewMeeting(delivery.meetingId)) return delivery
  const folder = meetingHub.folderOf(delivery.meetingId)
  return folder ? { ...delivery, text: nativeLocalReviewMessage(delivery.text, folder, delivery.round) } : delivery
}

const NATIVE_CALLER_UNVERIFIED = 'This command needs the one verified, running Copilot conversation of this tab. Update Copilot CLI, or ask again in a moment.'

type NativeLocalRoute = 'start' | 'relay' | 'reviewer'

/** Which of the helper's commands belong to a verified local review, and whose: a hosting tab's or a hidden reviewer's. */
function nativeLocalRoute(tabId: string, command: MeetingCommand, request: MeetingRequest): NativeLocalRoute | null {
  if (command === 'start') return request.localReview !== undefined ? 'start' : null
  if (command === 'show') return meetingCopilotSeatOf(tabId) ? 'reviewer' : 'relay'
  if (command === 'next' || request.localReview !== undefined) return 'relay'
  if (command !== 'round' && command !== 'propose-close' && command !== 'end' && command !== 'status' && command !== 'retry-reviewer') return null
  // A closed seat keeps its last reading only until the tab takes part in another meeting.
  const seat = nativeHosts.seatOf(tabId)
  if (!seat && command === 'end' && nativeHosts.hosting(tabId)) return 'relay'
  return seat && (seat.closed === null || !meetingHub.meetingOf(tabId)) ? 'relay' : null
}

/** The helper's caller as one verified conversation: a session id it sent, bound to this tab's running session. */
async function nativeLocalCaller(tabId: string, command: MeetingCommand, request: MeetingRequest): Promise<{ ok: true; tab: DesktopSessionTab; session: PtySession; owner: NativeHostOwner } | { ok: false; response: MeetingResponse }> {
  const checked = await validateMeetingCallerBinding(tabId, command, request)
  if (!checked.ok) return checked
  const { currentTab, callerSession } = checked
  const binding = callerSession?.bindingDiagnostic
  if (!callerSession || managedTabs.get(tabId)?.session !== callerSession || callerSession.status !== 'running'
    || !request.sessionId || binding?.kind !== 'bound' || binding.sessionId !== request.sessionId) {
    return { ok: false, response: { ok: false, message: NATIVE_CALLER_UNVERIFIED } }
  }
  return { ok: true, tab: currentTab, session: callerSession, owner: { session: callerSession, sessionId: request.sessionId } }
}

const nativeCallerSettled = (tabId: string, session: PtySession, sessionId: string): boolean => managedTabs.get(tabId)?.session === session
  && session.status === 'running' && session.sessionBindingReady && tabsState.tabs.find((tab) => tab.id === tabId)?.lastSessionId === sessionId

/** Everything a Copilot tab must be to open a verified local review, checked before a seat exists for it. */
async function prepareNativeLocalStart(tabId: string, request: MeetingRequest, signal?: AbortSignal): Promise<{ ok: true; owner: NativeHostOwner; host: NativeHostTab } | { ok: false; response: MeetingResponse }> {
  const refuse = (message: string) => ({ ok: false as const, response: { ok: false, message } })
  const caller = await nativeLocalCaller(tabId, 'start', request)
  if (!caller.ok) return caller
  const { tab, session, owner } = caller
  if (tab.cli) return refuse('Host a verified local review from this CLI with the Desktop meeting tools.')
  const resolved = resolveMeetingHostTab(tabId)
  if (!resolved.ok) return refuse(`${resolved.message} A verified local review needs a session tab of a local project workspace.`)
  if (!request.reviewers || request.coWork || request.changes !== null) return refuse('Start a local review with -Reviewers and -LocalReview <descriptor.json>, without -Changes.')
  const reader = meetingReader(tabId)
  const prompt = reader.activePersonPrompt
  // The person's own /review-and-fix-local message, still being answered: never a follow-up, a wake or a meeting turn.
  if (reader.startRejection || prompt === null || !LOCAL_REVIEW_PROMPT.test(prompt)) {
    return refuse('A verified local review starts only while you answer the person\'s own message that begins with /review-and-fix-local. Ask them to send it in a new message.')
  }
  if (meetingHub.meetingOf(tabId)) return refuse('This session is in a meeting. Finish or leave it before starting a local review.')
  session.commitSessionBinding()
  if (!nativeCallerSettled(tabId, session, owner.sessionId)) return refuse(NATIVE_CALLER_UNVERIFIED)
  let folder = resolved.checkoutFolder
  const issue = await meetingPreflight(resolved.profile, true, undefined, request.reviewerOverrides)
  if (issue) return refuse(issue)
  const failure = await guestDeps.checkFolder(folder)
  if (failure) return refuse(failure)
  // Kept as the system names it: the person is asked about this folder, and a link must not change which one it was.
  try { folder = await realPathNative(folder) } catch { return refuse(`${folder} is not a folder.`) }
  const moved = await guestDeps.checkFolder(folder)
  if (moved) return refuse(moved)
  if (signal?.aborted) return refuse('The meeting request was cancelled.')
  if (!nativeCallerSettled(tabId, session, owner.sessionId) || meetingReader(tabId).activePersonPrompt !== prompt || meetingHub.meetingOf(tabId)) {
    return refuse('The session or the person\'s request changed. Ask again in a new message.')
  }
  followUpConfirmations.clear(tabId)
  return { ok: true, owner, host: { title: tab.title, tag: meetingTabTag(tabId), folder } }
}

/** One page of a meeting's material for a hidden Copilot reviewer. Pages of a verified snapshot are counted for its session. */
async function nativeReviewerShow(tabId: string, session: PtySession, show: NonNullable<MeetingRequest['show']>, signal?: AbortSignal): Promise<MeetingResponse> {
  const found = meetingCopilotSeatOf(tabId)
  if (!found) return { ok: false, message: 'This session is not a reviewer in an open meeting.' }
  if (show.verifySnapshot !== undefined) return { ok: false, message: 'Only the host can verify a changes attachment.' }
  const { seat, group } = found
  const meetingId = group.meetingId
  const name = show.name as 'post' | 'changes' | 'replies' | 'transcript'
  const text = await guestDeps.material(meetingId, name, show.round)
  // The read took a while: only the same joined seat, in the same live session, in a meeting still open, gets a page.
  if (signal?.aborted || meetingCopilotSeatOf(tabId)?.seat !== seat || managedTabs.get(tabId)?.session !== session
    || session.status !== 'running' || !session.sessionBindingReady || !meetingHub.isOpen(meetingId)) {
    return { ok: false, message: 'This reviewer seat is no longer in the meeting.' }
  }
  if (text === null) return { ok: false, message: name === 'transcript' ? 'There is no transcript yet.' : `Round ${show.round} has no ${name}.` }
  const call = (offset: number): string => name === 'changes' ? nativeChangesCall(show.round, offset)
    : nativeChangesCall(show.round, offset).replace('-Name changes', `-Name ${name}`)
  const page = materialPage(text, show.offset, call)
  if (!page) return { ok: false, message: PAGE_OFFSET_ERROR }
  if (name === 'changes' && localReviewMeeting(meetingId)) guestMailbox.localReview.page(session, show.round, text, show.offset, page.end)
  return { ok: true, message: page.message }
}

/**
 * A local review command of the helper. The caller is verified inside the tab's queue; the command then runs outside
 * it, so a poll or a question on the person's screen never holds back status, end or a retry of the same tab.
 */
async function runNativeLocalCommand(tabId: string, route: NativeLocalRoute, command: MeetingCommand, request: MeetingRequest, signal?: AbortSignal): Promise<MeetingResponse> {
  if (!NATIVE_LOCAL_REVIEW) return { ok: false, message: NATIVE_LOCAL_REVIEW_UNAVAILABLE }
  try {
    if (route === 'start') {
      const prepared = await queueMeetingCommand(tabId, () => prepareNativeLocalStart(tabId, request, signal))
      if (!prepared.ok) return prepared.response
      return await nativeHosts.start(tabId, prepared.owner, prepared.host, { topic: request.topic, text: request.text, localReview: request.localReview, reviewerOverrides: request.reviewerOverrides }, signal)
    }
    const caller = await queueMeetingCommand(tabId, async () => {
      const checked = await nativeLocalCaller(tabId, command, request)
      return checked.ok && !checked.session.sessionBindingReady ? { ok: false as const, response: { ok: false, message: NATIVE_CALLER_UNVERIFIED } } : checked
    })
    if (!caller.ok) return caller.response
    if (route === 'reviewer') {
      if (!request.show) return { ok: false, message: 'Use show -Name changes -Round <n>.' }
      return await nativeReviewerShow(tabId, caller.session, request.show, signal)
    }
    return await nativeHosts.command(tabId, caller.owner, command as NativeRelayCommand, {
      text: request.text, ...(request.seatId !== undefined ? { seatId: request.seatId } : {}),
      ...(request.localReview !== undefined ? { localReview: request.localReview } : {}), ...(request.show ? { show: request.show } : {}),
    }, signal)
  } finally { broadcastState() }
}

const NATIVE_HOST_BUSY = 'This session hosts a local review. End it first with the helper\'s end command.'

export async function startGuestMcp(): Promise<void> {
  const configured = Number(process.env.COPILOT_DESKTOP_MEETING_MCP_PORT ?? DEFAULT_GUEST_MCP_PORT)
  const port = Number.isInteger(configured) && configured >= 0 && configured <= 65535 ? configured : DEFAULT_GUEST_MCP_PORT
  // Claude Code tabs of an earlier run pointed at these; this run gives its tabs new tags.
  await rm(meetingTabTagsFolder(), { recursive: true, force: true }).catch(() => {})
  // A taken port used to leave the tools off for the whole run, which also left temporary PR reviewers unavailable.
  const listening = await guestMcp.listenPreferring(port)
  if (listening === null) {
    await writeAppLog(`The meeting tools could not listen on port ${port} or on any free port; outside agents can still use the helper.`).catch(() => {})
  } else if (listening.fallback) {
    await writeAppLog(`Port ${port} was taken, so the meeting tools listen on port ${listening.port}; tabs started now get that address.`).catch(() => {})
  }
}

/** The hub's views, with what only main knows: which parties are guests, and who is invited but not connected yet. */
export function meetingViews(): MeetingView[] {
  const guests = guestMailbox.views()
  const contactOf = (partyId: string): GuestContact | null => {
    const seat = guests.find((guest) => guest.id === partyId)
    if (!seat) return null
    const { lastSeenAt, waiting, holding, wokenAt, reviewPending } = seat
    return { lastSeenAt, waiting, holding, wokenAt: wokenAt ?? null, reviewPending }
  }
  const tabOfSeat = (partyId: string): string | null => {
    const tag = guests.find((guest) => guest.id === partyId)?.desktopTag
    const taggedTabId = tag ? meetingTabTags.get(tag) : undefined
    const tabId = taggedTabId ?? meetingReviewers.seatByGuest(partyId)?.seat.tabId ?? undefined
    return tabId && tabsState.tabs.some((tab) => tab.id === tabId) ? tabId : null
  }
  const blocked = stalledMeetingDeliveries()
  return meetingHub.views().filter(meeting => !meetingHub.isChat(meeting.id)).map((meeting) => {
    const hostGuest = contactOf(meeting.hostTabId)
    const hostDesktopTabId = tabOfSeat(meeting.hostTabId)
    const invites = [...(wslInvitations.get(meeting.id)?.values() ?? [])].map(invitation => invitation.view)
    const canInviteWsl = meeting.stage !== 'closed' && !localReviewMeeting(meeting.id, meeting.hostTabId)
      && !meetingPlaceProblem(meeting.id, meeting)
    const reviewers = multipleDocuments && meetingReviewers.forMeeting(meeting.id)
    const failed = meetingHub.failedTurns(meeting.id).map(({ tabId, error, since }) => ({ tabId, meetingId: meeting.id, since, reason: `It got the message, but its model failed each time: ${error} Try /model, then ask it yourself.` }))
    const undelivered = [...blocked, ...failed].filter((delivery) => delivery.meetingId === meeting.id).map(({ tabId, reason, since }) => ({ tabId, reason, since, hasAnswer: meetingHub.owesReply(tabId) && (sessionAnswers.get(tabId)?.at ?? 0) >= since }))
    return {
      ...meeting,
      canInviteWsl,
      ...(invites.length ? { wslInvitations: invites } : {}),
      ...(hostGuest ? { hostGuest } : {}),
      ...(hostDesktopTabId ? { hostDesktopTabId } : {}),
      ...(reviewers ? { reviewerGuestIds: [...reviewers.seats.values()].flatMap(seat => seat.guestSeatId ?? []) } : {}),
      ...(undelivered.length ? { undelivered } : {}),
      participants: meeting.participants.map((participant) => {
        const guest = contactOf(participant.tabId)
        const desktopTabId = tabOfSeat(participant.tabId)
        return guest ? { ...participant, guest, ...(desktopTabId ? { desktopTabId } : {}) } : participant
      }),
      invited: guests.filter((guest) => guest.meetingId === meeting.id && !guest.joined).map(({ id, name, role }) => ({ id, name, role })),
    }
  })
}

export async function restoreGuestSeats(): Promise<void> {
  try { guestMailbox.restore(JSON.parse(await readFile(join(guestRoot(), GUEST_SEATS_FILE), 'utf8'))) } catch { /* None saved yet. */ }
}

export const stoppedMeetingSession = 'This session is stopped. Resume it from the desktop, then ask to start the meeting again.'

function rejectMeetingStart(reason: keyof typeof meetingStartFailures): MeetingResponse {
  // Only fixed reason codes belong here. Neither the request nor terminal output is safe to log.
  void writeAppLog(`Meeting start rejected: ${reason}`).catch(() => {})
  return { ok: false, message: meetingStartFailures[reason] }
}

function rejectMissingMeetingSession(tab: DesktopSessionTab | undefined): MeetingResponse {
  if (!tab || tab.remote || tab.wslDistro) return rejectMeetingStart('missing-tab')
  const { status } = tab
  return rejectMeetingStart(status === 'running' || status === 'approval-needed' ? 'missing-session' : status)
}

async function validateMeetingCallerBinding(
  tabId: string,
  command: MeetingCommand,
  request: MeetingRequest,
): Promise<{ ok: true; currentTab: DesktopSessionTab; callerSession: PtySession | undefined } | { ok: false; response: MeetingResponse }> {
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  const unavailable = (reason: 'missing-tab' | 'replaced') => ({
    ok: false as const,
    response: command === 'start' ? rejectMeetingStart(reason) : { ok: false, message: meetingStartFailures['missing-tab'] },
  })
  if (!tab || tab.wslDistro || tab.remote) return unavailable('missing-tab')
  const committedSessionId = tab.lastSessionId
  const callerSession = managedTabs.get(tabId)?.session
  const taskCommand = command === 'task-status' || command === 'task-report'
  const rejectTaskBinding = () => {
    const current = tabsState.tabs.find(candidate => candidate.id === tabId)
    if (current && current.lastSessionId === committedSessionId && callerSession &&
        managedTabs.get(tabId)?.session === callerSession && !callerSession.sessionBindingPending &&
        taskWarnings.warn(current, 'binding')) broadcastState()
    return { ok: false as const, response: { ok: false, message: 'Task reports require one verified foreground CLI session.' } }
  }
  const canRebind = command === 'start' || command === 'join'
  try {
    if (request.sessionId !== undefined && !canRebind && request.sessionId !== tab.lastSessionId) {
      return { ok: false, response: { ok: command === 'status', message: 'This CLI session is not bound to an open meeting in this tab.' } }
    }
    if (canRebind || command === 'retry-reviewer' || request.sessionId !== undefined) await callerSession?.refreshSessionRecords(request.sessionId)
    const currentTab = tabsState.tabs.find(candidate => candidate.id === tabId)
    if (!currentTab || currentTab.remote || (command === 'start' && currentTab.wslDistro)) return unavailable('missing-tab')
    const currentSession = managedTabs.get(tabId)?.session
    if (command === 'start' && !currentSession) return { ok: false, response: rejectMissingMeetingSession(currentTab) }
    if (currentSession !== callerSession) return unavailable('replaced')
    if (command === 'start') {
      // A stopped tab may no longer have a process or binding. For live sessions, verify
      // the caller's identity below before reporting any pending approval or transition.
      const status = callerSession?.status
      if (status === 'dormant' || status === 'completed' || status === 'crashed') {
        return { ok: false, response: rejectMeetingStart(status) }
      }
    }
    if (!canRebind && (currentTab.lastSessionId !== committedSessionId ||
      (request.sessionId !== undefined && request.sessionId !== currentTab.lastSessionId))) {
      return { ok: false, response: { ok: command === 'status', message: 'This CLI session is not bound to an open meeting in this tab.' } }
    }
    if (request.sessionId !== undefined) {
      const session = callerSession
      const binding = session?.bindingDiagnostic
      if (!session || managedTabs.get(tabId)?.session !== session || binding?.kind !== 'bound' || binding.sessionId !== request.sessionId) {
        if (taskCommand) return rejectTaskBinding()
        const diagnostic = JSON.stringify({ tabId, requestSessionId: isValidSessionId(request.sessionId) ? request.sessionId : '<invalid>',
          binding: binding ?? null, ownership: session?.bindingOwnershipDiagnostic ?? null })
        void writeAppLog(`Meeting request binding rejected: ${diagnostic}`).catch(() => {})
        return { ok: false, response: { ok: false, message: `The meeting request could not be bound to this tab's CLI session. Ask again after the session has finished switching.\nDiagnostics: ${diagnostic}` } }
      }
      if (!canRebind) session.commitSessionBinding()
    }
    return { ok: true, currentTab, callerSession }
  } catch {
    if (taskCommand) return rejectTaskBinding()
    return { ok: false, response: { ok: false, message: 'The desktop could not verify this session binding.' } }
  }
}

function queueMeetingCommand<T>(tabId: string, run: () => Promise<T>): Promise<T> {
  const previous = meetingCommands.get(tabId) ?? Promise.resolve()
  const next = previous.catch(() => {}).then(run)
  meetingCommands.set(tabId, next)
  const release = (): void => { if (meetingCommands.get(tabId) === next) meetingCommands.delete(tabId) }
  void next.then(release, release)
  return next
}

const FOLLOW_UP_CONFIRMATION_PENDING: MeetingResponse = { ok: false, message: 'Desktop is already asking about a follow-up meeting.' }
const FOLLOW_UP_CONFIRMATION_EXPIRED: MeetingResponse = { ok: false, message: 'The follow-up confirmation is no longer current. Start a new meeting from a new message from the person.' }

export function captureMeetingStart(tabId: string, sessionHint?: string): MeetingStartReceipt {
  const session = managedTabs.get(tabId)?.session
  const wake = meetingOutbox.inTurn(tabId)
  const destinationSessionId = sessionHint ?? session?.lastSessionId ?? null
  return {
    confirmationPending: followUpConfirmations.isConfirming(tabId),
    agreed: session && wake?.kind === 'agreed'
      ? { wake, sessionId: meetingJournalTurns.get(tabId)?.sessionId ?? session.lastSessionId, destinationSessionId,
        promptWasOnDisk: session.captureSessionRecordBoundary(destinationSessionId) }
      : null,
  }
}

export function handleMeetingCommand(tabId: string, command: MeetingCommand, request: MeetingRequest, signal?: AbortSignal,
  startReceipt = command === 'start' ? captureMeetingStart(tabId, request.sessionId) : null): Promise<MeetingResponse> {
  if (command === 'start' && (startReceipt?.confirmationPending || followUpConfirmations.isConfirming(tabId))) {
    return Promise.resolve(FOLLOW_UP_CONFIRMATION_PENDING)
  }
  if (command === 'retry-reviewer') {
    // Pin the generation before queuing. The first retry can fail again while a concurrent helper waits for binding.
    const seatId = request.seatId ?? ''
    // A Copilot tab's local review is hosted by the seat Desktop keeps for it, not by the tab itself.
    const relaySeat = nativeHosts.seatOf(tabId)
    if (NATIVE_LOCAL_REVIEW && relaySeat && relaySeat.closed === null) {
      const pinned = meetingReviewers.forMeeting(relaySeat.meetingId)?.seats.get(seatId)
      const expected = pinned ? { generation: pinned.generation, lifecycle: pinned.lifecycle } : null
      return queueMeetingCommand(tabId, async () => {
        const caller = await nativeLocalCaller(tabId, command, request)
        if (!caller.ok) return caller.response
        if (!caller.session.sessionBindingReady) return { ok: false, message: NATIVE_CALLER_UNVERIFIED }
        const host = nativeHosts.openSeatOf(tabId, caller.owner)
        if (host !== relaySeat) return { ok: false, message: 'Retry a reviewer from the conversation that hosts this local review.' }
        return retryHostedReviewer(host.id, seatId, expected)
      }).finally(() => broadcastState())
    }
    const meeting = meetingHub.meetingOf(tabId)
    const seat = meeting?.role === 'host' ? meetingReviewers.forMeeting(meeting.id)?.seats.get(seatId) : undefined
    const expected = seat ? { generation: seat.generation, lifecycle: seat.lifecycle } : null
    return queueMeetingCommand(tabId, async () => {
      const checked = await validateMeetingCallerBinding(tabId, command, request)
      if (!checked.ok) return checked.response
      const { currentTab, callerSession } = checked
      if (currentTab.tempReviewer || currentTab.reviewer || currentTab.sideChat || callerSession?.status !== 'running'
        || !callerSession.sessionBindingReady || callerSession.lastSessionId !== currentTab.lastSessionId) {
        return { ok: false, message: 'Retry a reviewer from the active meeting host conversation.' }
      }
      return retryHostedReviewer(tabId, seatId, expected)
    })
  }
  const nativeRoute = nativeLocalRoute(tabId, command, request)
  if (nativeRoute) return runNativeLocalCommand(tabId, nativeRoute, command, request, signal)
  // Long-polling wait commands validate session binding atomically inside the per-tab queue, then await changes outside
  // the queue so status/stop commands in the same tab are never blocked behind an open wait.
  if (command === 'pr-reviewers' && (request.action ?? 'status').toLowerCase() === 'wait') {
    return queueMeetingCommand(tabId, () => validateMeetingCallerBinding(tabId, command, request)).then(async (checked) => {
      if (!checked.ok) return checked.response
      return waitHostTempReviewers(tabId, request.wait ?? 45, signal)
    })
  }
  // A refresh can stage a new binding. Keep its validation and publication atomic with respect to other helpers in this tab.
  return queueMeetingCommand(tabId, () => runMeetingCommand(tabId, command, request, signal, startReceipt?.agreed ?? null))
    .then((result) => 'confirm' in result ? result.confirm() : result)
}

function followUpContext(tabId: string, session: PtySession): FollowUpMatchContext | null {
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  if (!tab || tab.wslDistro || tab.remote || shuttingDown() || managedTabs.get(tabId)?.session !== session || session.status !== 'running') return null
  const binding = session.bindingDiagnostic
  const journal = meetingJournalTurns.get(tabId)
  const reader = meetingReader(tabId)
  return {
    now: Date.now(),
    native: !tab.cli,
    boundSessionId: binding.kind === 'bound' ? binding.sessionId : null,
    bindingReady: session.sessionBindingReady,
    profileId: tab.workspaceProfileId,
    journal: journal ? { sameSession: journal.session === session, sessionId: journal.sessionId, meetingId: journal.meetingId,
      stopping: journal.stopping, promptsBefore: journal.promptsBefore, deliveryId: journal.deliveryId } : null,
    desktopPromptCount: reader.desktopPromptCount,
    confirmedDeliveryId: reader.confirmedDesktopDeliveryId,
    personPromptActive: reader.activePersonPrompt !== null,
    wake: meetingOutbox.inTurn(tabId),
  }
}

function followUpCheckout(tabId: string): string | null {
  const host = resolveMeetingHostTab(tabId)
  return host.ok ? host.checkoutFolder : meetingParty(tabId).folder
}

export type NativeDelivery = Awaited<ReturnType<typeof prepareNativeDelivery>>

async function startHostedMeeting(tab: DesktopSessionTab, session: PtySession, request: MeetingRequest, fromPerson: boolean, delivery?: NativeDelivery): Promise<MeetingResponse> {
  const tabId = tab.id
  session.commitSessionBinding()
  if (shuttingDown()) throw new Error('Desktop is closing.')
  if (request.reviewers && !request.coWork) {
    const host = resolveMeetingHostTab(tabId)
    if (!host.ok) return host
    const original = session.bindingDiagnostic
    const conversation = session.lastSessionId
    const profileId = host.profile.id
    const problem = await meetingPreflight(host.profile, false, tabId, request.reviewerOverrides)
    if (problem) return { ok: false, message: problem }
    if (request.changes !== null && (!request.changesRoot || !await isSameFolder(request.changesRoot, (await meetingReviewCommit(host.checkoutFolder)).project))) {
      return { ok: false, message: 'Run -Changes from the host checkout.' }
    }
    // The same PTY can resume a different conversation while Git is reading the checkout.
    const live = resolveMeetingHostTab(tabId)
    const current = session.bindingDiagnostic
    if (managedTabs.get(tabId)?.session !== session || session.status !== 'running' || shuttingDown()
      || !live.ok || live.profile.id !== profileId || live.checkoutFolder !== host.checkoutFolder
      || session.sessionBindingPending || session.lastSessionId !== conversation || current.kind !== original.kind
      || (original.kind === 'bound' && (current.kind !== 'bound' || current.sessionId !== original.sessionId))) {
      return { ok: false, message: 'The meeting host changed.' }
    }
  }
  const meeting = meetingHub.start(request.coWork === true ? coWorkMeetingParty(tabId) : meetingParty(tabId), {
    topic: request.topic, post: request.text, changes: request.changes, coWork: request.coWork === true,
  }, meetingReader(tabId).usage)
  if (delivery) deliveryGrants.set(tabId, { ...delivery, meetingId: meeting.id, expiresAt: Date.now() + DELIVERY_GRANT_MS })
  const binding = session.bindingDiagnostic
  if (fromPerson && !meeting.coWork && !delivery && !tab.cli && binding.kind === 'bound' && session.sessionBindingReady) {
    followUpConfirmations.record(tabId, { meetingId: meeting.id, sessionId: binding.sessionId, profileId: tab.workspaceProfileId, now: Date.now() })
  } else followUpConfirmations.clear(tabId)
  linkTaskContext(tabId,{meetingId:meeting.id})
  const pause = meetingRecipientPause(session)
  // No reply can arrive until the person acts or the desktop verifies the recipient.
  const nextStep = (tell: string): string => pause
    ? `${tell}, and tell them this: "${meetingPauseForPerson(pause)}" Then end your turn; the replies arrive as your next message once messages can be sent to this conversation.`
    : `${tell}, then end your turn; the replies arrive as your next message.`
  if (request.reviewers === true) {
    // Hold the first round from the moment the meeting exists.
    const reviewers = await startMeetingReviewers({ meetingId: meeting.id, desktopTag: null, folder: null, hostTabId: tabId, reviewerOverrides: request.reviewerOverrides }).catch((error) => `Hidden reviewers could not be started: ${error instanceof Error ? error.message : String(error)}`)
    return { ok: true, message: `Meeting ${meeting.id} is open. ${reviewers} ${nextStep('Tell the person the meeting id')}` }
  }
  const meetingName = meeting.coWork ? 'Co-work meeting' : 'Meeting'
  const purpose = meeting.coWork ? 'work on it' : 'review it'
  return { ok: true, message: `${meetingName} ${meeting.id} is open. ${nextStep(`Tell the person to say "join meeting ${meeting.id}" in each session that should ${purpose}`)}` }
}

/** Wait for the person outside the command queue, then refresh and start inside it. */
async function confirmFollowUpStart(tabId: string, session: PtySession, request: MeetingRequest, attempt: FollowUpMeetingConfirmation,
  scope: { cwd: string | null; checkout: string | null }, connection?: AbortSignal): Promise<MeetingResponse> {
  const deadline = AbortSignal.timeout(Math.max(0, Math.min(120_000, attempt.expiresAt - Date.now())))
  const signal = AbortSignal.any(connection ? [attempt.signal, deadline, connection] : [attempt.signal, deadline])
  const stillCurrent = (): boolean => {
    const context = followUpContext(tabId, session)
    return context !== null && followUpConfirmations.isCurrent(tabId, attempt, context)
      && session.sessionCwd === scope.cwd && followUpCheckout(tabId) === scope.checkout && !meetingHub.meetingOf(tabId)
  }
  try {
    const approved = await askFollowUpConfirmation(tabId, attempt.meetingId, scope.checkout, request, signal, stillCurrent)
    if (signal.aborted || !stillCurrent()) return FOLLOW_UP_CONFIRMATION_EXPIRED
    if (!approved) return { ok: false, message: 'Desktop did not approve the follow-up meeting. Ask the person for a new message to start another meeting.' }
    return await queueMeetingCommand(tabId, async () => {
      if (signal.aborted) return FOLLOW_UP_CONFIRMATION_EXPIRED
      await session.refreshSessionRecords(request.sessionId)
      const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
      if (!tab || signal.aborted || !stillCurrent()) {
        return FOLLOW_UP_CONFIRMATION_EXPIRED
      }
      return startHostedMeeting(tab, session, request, false)
    })
  } catch (error) {
    if (error instanceof MeetingError) return { ok: false, message: error.message }
    return { ok: false, message: 'Desktop could not confirm the follow-up meeting. Ask the person for a new message to start another meeting.' }
  } finally {
    followUpConfirmations.finish(tabId, attempt)
  }
}

async function runMeetingCommand(tabId: string, command: Exclude<MeetingCommand, 'retry-reviewer'>, request: MeetingRequest, signal: AbortSignal | undefined,
  agreedStart: MeetingStartReceipt['agreed']): Promise<MeetingResponse | { confirm: () => Promise<MeetingResponse> }> {
  const validated = await validateMeetingCallerBinding(tabId, command, request)
  if (!validated.ok) return validated.response
  const { currentTab, callerSession } = validated
  try {
    switch (command) {
      case 'pr-reviewers': {
        const action = (request.action ?? 'status').toLowerCase()
        if (!currentTab.cli) {
          const binding = callerSession?.bindingDiagnostic
          if (!request.sessionId || binding?.kind !== 'bound' || binding.sessionId !== request.sessionId || !callerSession?.sessionBindingReady) {
            return { ok: false, message: 'Temporary PR reviewers require one verified foreground CLI session.' }
          }
        }
        if (action === 'start') {
          return startTempReviewersCommand(currentTab, request.sessionId, request)
        }
        if (action === 'status') {
          const group = tempReviewers.latestForHost(tabId)
          if (!group) return { ok: false, message: 'No temporary PR reviewers have been started for this session.' }
          const settled = tempReviewers.waitStateKey(group)
          if (settled !== null) group.lastObservedHostSettledKey = settled
          return { ok: true, message: tempGroupStatusPayload(group) }
        }
        if (action === 'wait') {
          return waitHostTempReviewers(tabId, request.wait ?? 45, signal)
        }
        if (action === 'round') {
          const group = tempReviewers.activeForHost(tabId)
          if (!group) return { ok: false, message: 'No active temporary PR reviewers for this session.' }
          const folder = managedTabs.get(tabId)?.session.sessionCwd ?? currentTab.worktree?.path ?? currentTab.launchWorktreePath ?? group.projectPath
          return advanceGroupTempReviewers(group, folder, request.head ?? '', request.base, request.text, request.force ? { force: true } : undefined)
        }
        if (action === 'finish' || action === 'round-limit') {
          const group = tempReviewers.latestForHost(tabId)
          if (!group) return { ok: false, message: 'No temporary PR reviewers have been started for this session.' }
          return finishGroupTempReviewers(group, action === 'finish' ? 'approved' : 'round-limit', request)
        }
        if (action === 'stop') {
          const group = tempReviewers.activeForHost(tabId)
          if (!group) {
            const latest = tempReviewers.latestForHost(tabId)
            return latest
              ? { ok: true, message: tempGroupStatusPayload(latest) }
              : { ok: true, message: JSON.stringify({ done: true, outcome: 'stopped', group: null }) }
          }
          return finishGroupTempReviewers(group, 'stopped')
        }
        return { ok: false, message: 'Unknown pr-reviewers action; expected start, status, wait, round, finish, round-limit, or stop.' }
      }
      case 'pr-start': {
        if (currentTab.tempReviewer || currentTab.reviewer) return { ok: false, message: 'Start a PR loop from a regular session tab.' }
        // Like a meeting join: only what the person typed in this conversation starts a loop.
        const binding = callerSession?.bindingDiagnostic
        if (!request.sessionId || binding?.kind !== 'bound' || binding.sessionId !== request.sessionId || !callerSession?.sessionBindingReady)
          return { ok: false, message: 'Starting a PR loop requires one verified foreground CLI session.' }
        const prompt = meetingReader(tabId).activePersonPrompt
        const queue = prompt === null ? null : prQueueRequest(prompt)
        if (queue) return setReviewQueueFromChat(currentTab, queue.kind === 'queue-on')
        const asked = prompt === null ? null : prLoopRequest(prompt)
        if (!asked) return { ok: false, message: 'Ask in a new message of your own, for example "review PR 287", "watch PR 286 and fix the review feedback" or "review new PRs in this repo".' }
        return startPrLoopFromChat(currentTab, request.sessionId, asked)
      }
      case 'pr-review':
      case 'pr-read': {
        const binding = callerSession?.bindingDiagnostic
        if (!request.sessionId || binding?.kind !== 'bound' || binding.sessionId !== request.sessionId || !callerSession?.sessionBindingReady)
          return { ok: false, message: 'PR reviews require one verified foreground CLI session.' }
        if (!followups || !prPosts) return { ok: false, message: 'PR loops are not running in the desktop.' }
        const findGrant = (): FollowupGrant | null => followups?.list().find((candidate) => candidate.enabled && candidate.role === 'reviewer' && candidate.sessionId === request.sessionId) ?? null
        let grant = findGrant()
        // The first review prompt is typed before the loop can be enrolled (the session is proven only by its first
        // prompt), so a first-turn call waits for that enrollment instead of failing.
        const enrolling = grant ? undefined : reviewEnrollments.get(request.sessionId)
        if (enrolling) { await Promise.race([enrolling, new Promise((resolveWait) => setTimeout(resolveWait, 60_000))]); grant = findGrant() }
        if (command === 'pr-read') {
          if (!grant || !validReviewerTask(grant.taskId, currentTab)) return { ok: false, message: 'This session has no active review loop.' }
          try { return { ok: true, message: await readPrFeedbackPage(await githubCliApi(app.getPath('userData')), grant.repository, grant.number, request.page) } } catch { return { ok: false, message: 'The page could not be read. If the PR changed, restart pr-read from page one.' } }
        }
        let parsed: unknown
        try { parsed = JSON.parse(request.text) } catch { return { ok: false, message: 'The review file must be JSON: {"body": "...", "comments": [...], "approve": false}.' } }
        const fields = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
        if (!fields || Object.keys(fields).some((key) => !['body', 'comments', 'approve', 'checks', 'approveAnyway'].includes(key)) || (fields.approve !== undefined && typeof fields.approve !== 'boolean')
          || (fields.approveAnyway !== undefined && typeof fields.approveAnyway !== 'boolean'))
          return { ok: false, message: 'The review file takes only "body", "comments", "approve", "checks" and "approveAnyway".' }
        // An approval says which checks ran. One that could not run here turns it into a comment, until the person says
        // "approve anyway" in this tab, in a message of their own: the code under review cannot say it for them.
        const list = (value: unknown): string[] | null => Array.isArray(value) && value.length <= 50 && value.every((item) => typeof item === 'string' && item.trim() && item.length <= 200) ? value.map((item) => (item as string).trim()) : null
        const checks = fields.checks && typeof fields.checks === 'object' && !Array.isArray(fields.checks) ? fields.checks as Record<string, unknown> : null
        const ran = checks ? list(checks.ran ?? []) : null, missing = checks ? list(checks.missing ?? []) : null
        if (fields.checks !== undefined && (!ran || !missing || Object.keys(checks!).some((key) => key !== 'ran' && key !== 'missing'))) return { ok: false, message: '"checks" is {"ran": [...], "missing": [...]}: the checks you ran, and the ones that could not run here.' }
        if (fields.approve === true && !ran?.length) return { ok: false, message: 'An approval says which checks you ran: add "checks": {"ran": [...], "missing": [...]}.' }
        let approve = fields.approve === true, body = typeof fields.body === 'string' ? fields.body : ''
        if (approve && missing?.length) {
          const personSaid = /^\s*(?:ok(?:ay)?[\s,]+)?(?:please\s+)?approve\s+(?:it\s+)?anyway\b/i.test(meetingReader(tabId).activePersonPrompt ?? '') && !/\b(?:don'?t|do\s+not|not)\b/i.test(meetingReader(tabId).activePersonPrompt ?? '')
          if (fields.approveAnyway === true && !personSaid) return { ok: false, message: 'Only the person approves despite missing checks: they say "approve anyway" in this tab themselves.' }
          if (fields.approveAnyway === true && grant && missingChecks.get(grant.id) !== grant.checkedOut) return { ok: false, message: 'Post the review with its missing checks for this head first; the person decides after seeing it.' }
          if (fields.approveAnyway === true) body = `${body.trim()}\n\nApproved anyway by the person; these checks could not run in the sandbox: ${missing.join(', ')}.`
          else {
            approve = false
            const head = grant?.checkedOut ?? ''
            body = `Not approved yet at ${head.slice(0, 12)}: nothing to change was found, but these checks could not run in the sandbox: ${missing.join(', ')}.\nRan: ${ran!.join(', ')}.\nThe person can say "approve anyway" in the review tab.`
          }
        }
        // The checkout must still be clean and at the head the desktop presented when the review is posted.
        const review = grant ? reviewerTasks.get(grant.taskId) : undefined, runner = await meetingGitRunner()
        if (grant && review && validReviewerTask(grant.taskId, currentTab) && runner) {
          const { checkedOut: head, checkedOutBase: base } = grant
          const checkout = head && base ? await reviewCheckoutState(runner, review.area, { head, base }).catch(() => null) : null
          if (!checkout || checkout.head !== grant.checkedOut || !checkout.clean) return { ok: false, message: 'Your checkout has local changes or is not at the head the desktop prepared. Remove the files you added and restore the ones you changed (git show HEAD:<path> > <path>), then review again.' }
        } else if (grant) return { ok: false, message: 'This review loop\'s checkout is not known to the desktop; start a new review.' }
        try {
          const held = fields.approve === true && !approve
          const receipt = await prPosts.review(grant, request.sessionId, { body,
            comments: (Array.isArray(fields.comments) ? fields.comments : fields.comments === undefined ? [] : null) as never, approve, heldApproval: held },
          (head, base) => { if (grant) followups?.markReviewed(grant.id, head, base) },
          () => { const current = grant ? followups?.grant(grant.id) : null; return Boolean(current?.enabled && current.role === 'reviewer' && current.sessionId === request.sessionId && followups?.authorized(current)) })
          if (grant) { if (held && receipt.head) missingChecks.set(grant.id, receipt.head); else missingChecks.delete(grant.id) }
          broadcastState()
          if (held) return { ok: true, message: `Posted as a comment, not an approval, because ${missing!.join(', ')} could not run here: ${receipt.url ?? receipt.head}. Tell the person which checks are missing and that they can say "approve anyway" in this tab; then post the approval again with "approveAnyway": true.` }
          return { ok: true, message: `Posted the ${receipt.kind === 'approval' ? 'approval' : 'review'} of ${receipt.head}${receipt.url ? `: ${receipt.url}` : '.'}` }
        } catch (error) {
          broadcastState()
          return { ok: false, message: error instanceof PrPostRejected ? error.message : 'The desktop could not post the review.' }
        }
      }
      case 'pr-reply': {
        const binding = callerSession?.bindingDiagnostic
        if (!request.sessionId || binding?.kind !== 'bound' || binding.sessionId !== request.sessionId || !callerSession?.sessionBindingReady)
          return { ok: false, message: 'PR replies require one verified foreground CLI session.' }
        if (!followups || !prPosts) return { ok: false, message: prPostsError ?? 'PR loops are not running in the desktop.' }
        const grant = followups.list().find((candidate) => candidate.enabled && (candidate.role === 'author' || candidate.role === 'reviewer') && candidate.sessionId === request.sessionId) ?? null
        try {
          const sessionId = request.sessionId
          const live = (): boolean => { const current = grant ? followups?.grant(grant.id) : null; return Boolean(current?.enabled && current.role === grant?.role && current.sessionId === sessionId && followups?.authorized(current)) }
          const receipt = await prPosts.reply(grant, sessionId, { to: request.to ?? '', body: request.text }, live)
          broadcastState()
          return { ok: true, message: `Posted${receipt.url ? `: ${receipt.url}` : '.'}` }
        } catch (error) {
          broadcastState()
          return { ok: false, message: error instanceof PrPostRejected ? error.message : 'The desktop could not post the reply.' }
        }
      }
      case 'task-status':
      case 'task-report': {
        if (!tabSupportsTaskReporting(currentTab)) return { ok: false, message: 'This session does not support task reporting.' }
        const binding = callerSession?.bindingDiagnostic
        if (!request.sessionId || binding?.kind !== 'bound' || binding.sessionId !== request.sessionId || !callerSession?.sessionBindingReady) {
          if (callerSession && !callerSession.sessionBindingPending && taskWarnings.warn(currentTab, 'binding')) broadcastState()
          return { ok: false, message: 'Task reports require one verified foreground CLI session.' }
        }
        const store = workflows()
        if (!store) {
          broadcastState()
          return { ok: false, message: workflowError ?? 'Task tracking is unavailable.' }
        }
        const tracked=store.active(request.sessionId)
        if (tracked?.repositoryPath?.startsWith('wsl:'))
          return {ok:false,message:'Open the original task conversation.'}
        const reporting = command === 'task-report'
        let task
        try {
          task = reporting ? store.report(request.sessionId, JSON.parse(request.text.replace(/^\uFEFF/, ''))) : store.active(request.sessionId)
        } catch {
          if (taskWarnings.warn(currentTab, reporting ? 'report' : 'status')) broadcastState()
          return { ok: false, message: reporting ? 'Invalid, stale, or foreign task report.' : 'Task status could not be read.' }
        }
        taskWarnings.clear(tabId, 'binding', 'status')
        if (reporting && task) {
          taskWarnings.clear(tabId, 'report')
          keepGoingTaskReported(request.sessionId, task)
        }
        broadcastState()
        return { ok: Boolean(task), message: task ? JSON.stringify({ version:1,taskId: task.id, assignmentId: task.assignmentId, scopeRevision: task.scopeRevision, outcome: task.outcome }) : 'No active task is tracked.' }
      }
      case 'join': {
        const session = callerSession
        if (nativeHosts.hosting(tabId)) return { ok: false, message: NATIVE_HOST_BUSY }
        if (!session || currentTab.cli || session.status !== 'running') return { ok: false, message: 'This Copilot session is not running. Resume it from the desktop.' }
        if (request.sessionId === undefined && !session.sessionBindingReady) {
          return { ok: false, message: meetingRecipientPause(session) === 'retained'
            ? 'The helper could not identify this Copilot conversation. Close the other running conversations in the Copilot CLI sidebar, then ask to join again.'
            : 'The helper could not identify this Copilot conversation, and the desktop has not verified it yet. Update Copilot CLI, or ask to join again in a moment.' }
        }
        const reader = meetingReader(tabId)
        const prompt = reader.activePersonPrompt
        const join = prompt === null ? null : joinRequest(prompt)
        if (!join) return { ok: false, message: 'Ask to join by meeting ID in a new message in this conversation.' }
        const target = meetingHub.views().find(meeting => meeting.id === join.id && meeting.stage !== 'closed')
        if (!target) return { ok: false, message: `There is no open meeting ${join.id}.` }
        if (target.hostTabId === tabId) return { ok: false, message: `This tab hosts meeting ${join.id}.` }
        // Reject a full meeting before publishing a switch that would remove the preceding conversation's seat.
        const capacity = meetingPlaceProblem(join.id, target)
        if (capacity && !target.participants.some(participant => participant.tabId === tabId)) return { ok: false, message: capacity }
        session.commitSessionBinding()
        nativeHosts.release(tabId)
        joinMeetingFromPrompt(tabId, join, reader.usage)
        const pause = meetingRecipientPause(session)
        const joined = target.coWork
          ? `Joined co-work meeting ${join.id} as an attendee. Make changes only in your own workspace unless your person explicitly specifies and authorizes another workspace. Work within the scope your person authorized.`
          : `Joined meeting ${join.id} as a reviewer.`
        return { ok: true, message: `${joined}${pause ? ` Tell the person this, then end your turn: "${meetingPauseForPerson(pause)}"` : ''}` }
      }
      case 'start': {
        const session = callerSession
        const currentSession = managedTabs.get(tabId)?.session
        if (nativeHosts.hosting(tabId)) return { ok: false, message: NATIVE_HOST_BUSY }
        if (!currentSession) return rejectMissingMeetingSession(tabsState.tabs.find(tab => tab.id === tabId))
        if (!session || currentSession !== session) return rejectMeetingStart('replaced')
        if (session.status !== 'running') return rejectMeetingStart(session.status)
        if (request.sessionId === undefined && !session.sessionBindingReady) {
          return { ok: false, message: meetingRecipientPause(session) === 'retained'
            ? 'This tab has several retained CLI sessions, but the helper did not identify its session. Update Copilot CLI, or close the other running conversations in the Copilot CLI sidebar, then ask again.'
            : 'The helper did not identify its session, and the desktop has not verified this conversation yet. Update Copilot CLI, or ask again in a moment.' }
        }
        const reader = meetingReader(tabId)
        const rejection = reader.startRejection
        if (signal?.aborted) return { ok: false, message: 'The meeting request was cancelled.' }
        if (request.coWork && (request.reviewers || agreedStart || rejection ||
          !/^\s*(?:[/$]co-work(?:\s|$)|(?:please\s+)?(?:start|host|open)\s+(?:a\s+)?co-work meeting\b)/i.test(reader.activePersonPrompt ?? ''))) {
          return { ok: false, message: 'Start co-work from a new request from the person, using the co-work skill and manual invitations.' }
        }
        if (agreedStart) {
          const binding = session.bindingDiagnostic
          if (binding.kind !== 'bound' || binding.sessionId !== agreedStart.destinationSessionId) return FOLLOW_UP_CONFIRMATION_EXPIRED
          const promptEnd = reader.activePersonPromptEnd
          const identifiedTurn = rejection
            ? binding.sessionId === agreedStart.sessionId && meetingOutbox.inTurn(tabId) === agreedStart.wake
            : promptEnd !== null && agreedStart.promptWasOnDisk?.(promptEnd)
          if (!identifiedTurn) return FOLLOW_UP_CONFIRMATION_EXPIRED
        }
        if (rejection) {
          const context = followUpContext(tabId, session)
          if (context?.wake?.kind === 'agreed') {
            if (followUpConfirmations.isConfirming(tabId)) return FOLLOW_UP_CONFIRMATION_PENDING
            meetingHub.validateStart(tabId, request.text)
            const attempt = followUpConfirmations.begin(tabId, context)
            if (attempt) {
              const scope = { cwd: session.sessionCwd, checkout: followUpCheckout(tabId) }
              return { confirm: () => confirmFollowUpStart(tabId, session, request, attempt, scope, signal) }
            }
          }
          const diagnostic = JSON.stringify({ tabId, tabSessionId: tabsState.tabs.find(candidate => candidate.id === tabId)?.lastSessionId ?? null,
            sessionId: session.lastSessionId, monitor: session.monitorDiagnostic, binding: session.bindingDiagnostic,
            ownership: session.bindingOwnershipDiagnostic, ...reader.diagnostic })
          void writeAppLog(`Meeting start rejected: ${diagnostic}`).catch(() => {})
          return { ok: false, message: `${rejection}\nDiagnostics: ${diagnostic}` }
        }
        const prompt = reader.activePersonPrompt
        let delivery: NativeDelivery | undefined
        if (!currentTab.cli && isDeliverPrRequest(prompt)) {
          const target = readDeliveryTarget(request.text)
          const binding = session.bindingDiagnostic
          const cwd = session.sessionCwd
          if (request.coWork || !target || !request.reviewers || request.changes !== null || binding.kind !== 'bound' || !session.sessionBindingReady || cwd === null) {
            return { ok: false, message: 'Start the delivery meeting with reviewers, a bound plan target, and no attached changes.' }
          }
          delivery = await prepareNativeDelivery(resolve(cwd), currentTab.workspaceProfileId, binding.sessionId, target)
          const currentCwd = session.sessionCwd
          if (reader.activePersonPrompt !== prompt || managedTabs.get(tabId)?.session !== session
            || session.bindingDiagnostic.kind !== 'bound' || session.bindingDiagnostic.sessionId !== binding.sessionId
            || currentCwd === null || resolve(currentCwd) !== delivery.checkout) {
            return { ok: false, message: 'The session or user request changed during delivery preflight.' }
          }
        }
        nativeHosts.release(tabId)
        return await startHostedMeeting(currentTab, session, request, true, delivery)
      }
      case 'round':
      case 'propose-close': {
        const current = meetingHub.meetingOf(tabId)
        const delivery = deliveryGrants.get(tabId)
        if (command === 'propose-close' && delivery && current?.id === delivery.meetingId) {
          const target = readDeliveryTarget(request.text)
          if (!target || target.repository !== delivery.target.repository || target.base !== delivery.target.base || target.head !== delivery.target.head) {
            return { ok: false, message: 'The closing proposal must include the same delivery repository, base and task branch as the opening plan.' }
          }
        }
        const hostSessionId = currentTab.lastSessionId
        const scope = current ? `meeting/${current.id}` : null
        const priorIds = scope && hostSessionId && deliveryJournal && !deliveryError
          ? new Set(deliveryViews().filter(d => d.scope === scope && d.sessionId === hostSessionId && (d.state === 'queued' || d.state === 'uncertain')).map(d => d.id))
          : null
        const session = managedTabs.get(tabId)?.session
        const reviewers = current && meetingReviewers.forMeeting(current.id)
        if (reviewers && request.changes !== null && (!request.changesRoot || !await isSameFolder(request.changesRoot, reviewers.projectPath)
          || managedTabs.get(tabId)?.session !== session || meetingHub.meetingOf(tabId)?.id !== current?.id)) {
          return { ok: false, message: 'Run -Changes from the host checkout.' }
        }
        const message = meetingHub.post(tabId, command, request.text, request.changes)
        const pendingWrite = current ? meetingWrites.get(current.id) : undefined
        if (current && scope && hostSessionId && priorIds && priorIds.size > 0) {
          // Wait for the new round's durable snapshot before cancelling the prior digest, so a write failure or abrupt exit
          // cannot leave a restored meeting in the old host round with an already-cancelled handoff.
          await pendingWrite
          if (meetingWrites.blocked(current.id)) {
            deferredHostReceipts.add({ meetingId: current.id, sessionId: hostSessionId, ids: priorIds })
          } else if (deliveryJournal && !deliveryError) {
            settleHostDelivery(deliveryJournal, scope, hostSessionId, priorIds)
            broadcastState()
          }
        }
        scheduleMeetingPump(0)
        return { ok: true, message }
      }
      case 'end':
        if (followUpConfirmations.isConfirming(tabId)) {
          followUpConfirmations.clear(tabId)
          return { ok: true, message: 'The follow-up confirmation was cancelled.' }
        }
        meetingHub.end(tabId)
        deliveryGrants.delete(tabId)
        followUpConfirmations.clear(tabId)
        scheduleMeetingPump(0)
        return { ok: true, message: 'The meeting is closed.' }
      case 'status': {
        const hosted = meetingHub.meetingOf(tabId)
        const reviewers = hosted ? meetingReviewers.statusText(hosted.id) : ''
        return { ok: true, message: reviewers ? `${meetingStatus(tabId)}\n${reviewers}` : meetingStatus(tabId) }
      }
      // Routed to the local review commands before this point.
      case 'next':
      case 'show':
        return { ok: false, message: NATIVE_LOCAL_REVIEW_UNAVAILABLE }
    }
  } catch (error) {
    if (error instanceof MeetingError) return { ok: false, message: error.message }
    throw error
  }
}

/** Where a party's meeting stands, for its `status` command: a tab's, or an outside host's. */
export function meetingStatus(partyId: string): string {
  const current = meetingHub.meetingOf(partyId)
  const view = current ? meetingHub.views().find((meeting) => meeting.id === current.id) : undefined
  if (!view) return 'You are not in an open meeting.'
  const rounds = view.round > view.maxRounds
    ? `round ${view.round}, ${view.vote ? 'a close vote ' : ''}past the limit of ${view.maxRounds}`
    : `round ${view.round} of at most ${view.maxRounds}`
  const stage = view.coWork && view.stage === 'reviewing' && !view.vote ? (view.discussing ? 'discussion' : 'working') : view.stage
  const waiting = meetingWaitingOn(view, partyId, meetingReviewers.forMeeting(view.id))
  return `${view.coWork ? 'Co-work meeting' : 'Meeting'} ${view.id}: you are the ${current!.role}; ${rounds}, ${stage}${view.vote ? ' (vote)' : ''}; ${view.participants.length} ${view.coWork ? 'attendee(s)' : 'reviewer(s)'}. ${waiting}`
}

function joinMeetingFromPrompt(tabId: string, request: NonNullable<ReturnType<typeof joinRequest>>, usage: MeetingTurnReader['usage']): void {
  const party = meetingHub.isCoWork(request.id) ? coWorkMeetingParty(tabId) : meetingParty(tabId)
  meetingHub.join(party, request.id, { role: request.role, usage })
  linkTaskContext(tabId, { meetingId: request.id })
}

/**
 * A record of a session's event log. Live ones may be a prompt the person typed asking to join a meeting, and usage totals
 * add to the session's meeting cost. History supplies usage and diagnostic metadata, never authorization or joins.
 */
export function onMeetingRecord(tabId: string, line: string, live: boolean, recordEnd: number): void {
  const reader = meetingReader(tabId)
  const prompt = reader.consume(line, live, recordEnd, () => {
    const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
    if (tab && managedTabs.get(tabId)?.session.sessionBindingReady && taskWarnings.warn(tab, 'prompt')) broadcastState()
  })
  const usage = reader.takeUsageChange()
  // Every prompt the CLI records is one the terminal sent, whatever conversation the tab is bound to; it may prove the last
  // command started a turn. This holds while a switch waits for a helper call too, and whether that call is accepted or not.
  if (prompt) promptDrafts.get(tabId)?.promptRecorded(prompt.content)
  if (managedTabs.get(tabId)?.session.sessionBindingPending) return
  if (usage) meetingHub.usage(tabId, usage)
  // A live user.message proves the submitted prompt started a conversation turn rather than opening a slash-command dialog.
  if (prompt) promptDrafts.get(tabId)?.commandOpensNoDialog()
  // Every live prompt starts a turn, the desktop's and a meeting's too: any of them can end in edited files.
  if (prompt) noteTurn((turns) => turns.promptStarted(tabId, prompt.content))
  if (prompt && !prompt.desktop) { deliveryGrants.delete(tabId); followUpConfirmations.clear(tabId); desktopSendTakenOver(tabId) }
  if (prompt?.desktop) {
    desktopSendRecorded(tabId, prompt.content)
    const delivery = meetingOutbox.inTurn(tabId)
    if (delivery?.id && reader.confirmedDesktopDeliveryId === delivery.id) meetingHub.hostDeliveryConfirmed(tabId, delivery)
  }
  if (!prompt || prompt.desktop || prompt.content.startsWith(MEETING_MARKER_PREFIX)) return
  endAutomatic(tabId,false)
  const journalRun=meetingJournalTurns.get(tabId)
  // A message the session recorded did arrive, whatever the person asks it next: only one it never recorded may be lost.
  if(journalRun){
    const arrived=journalRun.promptsBefore!==undefined&&reader.desktopPromptCount>journalRun.promptsBefore
    const delivery=meetingOutbox.turnEnded(tabId)
    const again=arrived&&delivery?meetingHub.takenOver(tabId,delivery):null
    if(again)meetingTurnsTakenOver.set(tabId,again)
    endMeetingJournal(tabId,arrived)
    reader.cancelExpectedDesktopPrompt()
  }
  const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
  const session = managedTabs.get(tabId)?.session
  if (tab?.lastSessionId && session?.sessionBindingReady && tabSupportsTaskReporting(tab)) {
    const store = workflows()
    if (store) {
      try {
        store.submitted(tab.lastSessionId, tab.workspaceProfileId, prompt.content, taskContext(tab))
        taskWarnings.clear(tabId)
      } catch (error) {
        taskWarnings.warn(tab, error instanceof WorkflowTaskLimitError ? 'capacity' : 'save')
      }
    }
    broadcastState()
  }
  const request = joinRequest(prompt.content)
  if (!request) return
  const { id } = request
  if (!meetingHub.isOpen(id)) { showNotification('Copilot CLI Desktop', `There is no open meeting ${id}.`); return }
  const capacity = meetingPlaceProblem(id)
  if (capacity && meetingHub.meetingOf(tabId)?.id !== id) { showNotification('Copilot CLI Desktop', capacity); return }
  if (!nativeHosts.release(tabId)) { showNotification('Copilot CLI Desktop', 'This session hosts a local review. End that review before it joins another meeting.'); return }
  try { joinMeetingFromPrompt(tabId, request, reader.usage) }
  catch (error) {
    if (!(error instanceof MeetingError)) throw error
    showNotification('Copilot CLI Desktop', error.message)
  }
}

/**
 * A session's answer to a meeting message. A local review's receipt counts it only when it is provably this round's:
 * the recorded prompt, a final answer of its own, and a reply the meeting still owed. Anything less is recorded as any
 * reply is and leaves the seat uncounted, as a manual "use this answer" does.
 */
export function completeMeetingTurn(tabId: string, delivery: MeetingDelivery, reply: string, turn: CompletedTurn | null): void {
  const counted = delivery.kind === 'post' && verifiedMeetingReply(turn, delivery) && meetingHub.awaits(tabId, delivery)
  const reviewer = counted ? meetingCopilotSeatOf(tabId) : null
  const reader = reviewer && reviewer.group.meetingId === delivery.meetingId ? nativeReviewerSession(reviewer.seat) : null
  meetingHub.turnCompleted(tabId, delivery, reply)
  if (reader) guestMailbox.localReview.reply(reader, delivery.round)
}

/** The session went idle: a prompt the desktop typed (if that is what it answered) is done. */
export function onMeetingIdle(tabId: string): CompletedTurn | null {
  const turn = meetingReaders.get(tabId)?.finish() ?? null
  settleDesktopSend(tabId, turn, managedTabs.get(tabId)?.session.sessionBindingPending === true)
  if (turn && !turn.desktop && !turn.failure && turn.reply.trim()) { sessionAnswers.set(tabId, { text: turn.reply, at: Date.now() }); broadcastState() }
  if (managedTabs.get(tabId)?.session.sessionBindingPending) return turn
  const delivery = meetingOutbox.turnEnded(tabId)
  // A closed meeting is never asked again: its agreed close's turn, however it ended, was the follow-up's only chance.
  followUpConfirmations.wakeEnded(tabId, delivery)
  // WSL turn completion is proved by the Linux log, independently of terminal activity.
  if (!automaticTurns.get(tabId)?.digest) endAutomatic(tabId,Boolean(turn?.desktop)&&!turn?.failure)
  // Only a turn confirmed as the typed prompt answers it; otherwise the reviewer stays awaited and the handoff uncertain.
  const reply = confirmedMeetingReply(turn)
  if (delivery && reply !== null && turn?.failure) meetingHub.turnFailed(tabId, delivery, turn.failure)
  else if (delivery && reply !== null) completeMeetingTurn(tabId, delivery, reply, turn)
  else if (delivery) {
    clearTimeout(meetingPromptChecks.get(tabId)); meetingPromptChecks.delete(tabId)
    meetingReaders.get(tabId)?.cancelExpectedDesktopPrompt()
    void writeAppLog(`Meeting ${delivery.meetingId}: session ${tabId} went idle without recording the typed message; the handoff is uncertain.`).catch(() => {})
  }
  endMeetingJournal(tabId,reply !== null)
  const takenOver = meetingTurnsTakenOver.get(tabId)
  if (takenOver) { meetingTurnsTakenOver.delete(tabId); meetingHub.askAgain(tabId, takenOver) }
  scheduleMeetingPump(0)
  return turn
}

export function forgetMeetingSession(tabId: string): void {
  automationCloses.forget(tabId)
  nativeHosts.end(tabId)
  meetingHub.closeChatsForOwner(tabId)
  endDesktopSends(tabId, 'closed')
  deliveryGrants.delete(tabId)
  followUpConfirmations.clear(tabId)
  meetingTurnsTakenOver.delete(tabId)
  clearTimeout(meetingPromptChecks.get(tabId)); meetingPromptChecks.delete(tabId)
  endAutomatic(tabId,false)
  endMeetingJournal(tabId,false)
  sessionLastOutputAt.delete(tabId)
  meetingHub.leave(tabId)
  meetingOutbox.forget(tabId)
  taskWarnings.clear(tabId)
  meetingReaders.delete(tabId)
  sessionAnswers.delete(tabId)
}
