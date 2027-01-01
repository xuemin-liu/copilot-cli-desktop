/**
 * IPC registrations for meetings: session chat, hidden strip items, meeting actions and invitations.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { meetingEntries } from './main-wsl-meetings.js'
import {
  mkdir,
  stat,
} from 'node:fs/promises'
import {
  isAbsolute,
  join,
} from 'node:path'
import {
  clipboard,
  ipcMain,
  nativeImage,
  shell,
} from 'electron'
import {
  isLocalFilesystemPath,
  isSessionTabId,
} from './external-targets.js'
import { sessionCliLabel } from './session-cli.js'
import { parseStripHideRequest } from './strip-retention.js'
import { isValidSessionId } from './session-id.js'
import {
  MEETING_ID_PATTERN,
  MeetingError,
} from './meeting.js'
import {
  MAX_SESSION_CHAT_POST_CHARS,
  WSL_CHAT_IMAGE_ERROR,
} from './session-chat-types.js'
import {
  chatImagePng,
  saveChatImage,
} from './session-chat-image.js'
import { chatReviewerOverride } from './session-chat-reviewers.js'
import {
  guestHelperCommand,
  guestInvitation,
  guestSeatFolder,
} from './meeting-guests.js'
import {
  coWorkMeetingParty,
  meetingParty,
  meetingReaders,
  sessionAnswers,
} from './main-meeting-delivery.js'
import {
  guestRoot,
  inviteWslSession,
} from './main-wsl-meetings.js'
import {
  meetingPlaceProblem,
  onMeetingReviewerSeatGone,
  resolveMeetingHostTab,
  startMeetingReviewers,
} from './main-meeting-reviewers.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import { assertTrustedIpcSender } from './main-paths.js'
import { chatOwnerGeneration } from './main-session-windows.js'
import {
  canControlSessionChat,
  startWslChat,
} from './main-side-chats.js'
import {
  assertMeetingWindow,
  assertRunWindow,
  inviteHost,
} from './main-meeting-windows.js'
import {
  broadcastState,
  guestMailbox,
  guestMcp,
  meetingControl,
  meetingHub,
  meetingReviewers,
  meetingWrites,
  nativeHosts,
  stripRetention,
  tempReviewers,
} from './main.js'
import {
  deliveryJournal,
  desktopConfig,
  guestEndpointWrite,
  tabsState,
} from './main-variables.js'
import { deliveryViews } from './main-workflow-stores.js'
import { scheduleMeetingPump } from './main-reviewer-seats.js'

export function registerMeetingIpc(): void {
  ipcMain.handle('desktop:session-chat-action', async (event, tabId: unknown, request: unknown): Promise<void> => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId) || !canControlSessionChat(event, tabId)) {
      throw new Error('Select the host session to control this chat.')
    }
    if (!request || typeof request !== 'object') throw new Error('Invalid chat action.')
    const action = request as Record<string, unknown>
    if ('reviewerKey' in action && (action.type !== 'start' || typeof action.reviewerKey !== 'string')) {
      throw new Error('Invalid chat reviewer.')
    }
    const saveImage = action.image === undefined ? undefined : (folder: string) => {
      const owner = tabsState.tabs.find(tab => tab.id === tabId)
      if (!owner || owner.wslDistro) throw new Error(WSL_CHAT_IMAGE_ERROR)
      return saveChatImage(folder, chatImagePng(action.image, nativeImage))
    }
    if (action.type === 'start' || action.type === 'send') {
      if (typeof action.text !== 'string' || action.text.length > MAX_SESSION_CHAT_POST_CHARS) throw new Error('Invalid chat message.')
      if (action.type === 'start') {
        const { startId, ownerGeneration } = action
        if (startId !== undefined && (typeof startId !== 'string' || !isValidSessionId(startId))) throw new Error('Invalid chat start.')
        if (ownerGeneration !== undefined && ownerGeneration !== chatOwnerGeneration(tabId)) throw new Error('The session changed. Reopen Chat.')
        const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
        if (tab?.wslDistro) {
          if (saveImage) throw new Error(WSL_CHAT_IMAGE_ERROR)
          return startWslChat(tab, action.wslTarget, action.text, action.reviewerKey, startId)
        }
        if (action.wslTarget !== undefined) throw new Error('The Linux session changed. Reopen Chat.')
        const host = resolveMeetingHostTab(tabId)
        if (shuttingDown() || !host.ok || !host.hostTab || !managedTabs.has(tabId) ||
          (host.hostTab.status !== 'running' && host.hostTab.status !== 'approval-needed')) {
          throw new Error('Start a local project session before opening a chat.')
        }
        const entries = meetingEntries(host.profile)
        if (typeof entries === 'string') throw new Error(entries)
        const reviewerOverrides = chatReviewerOverride(host.profile, desktopConfig.reviewerEntries, action.reviewerKey)
        const id = meetingHub.startChat(meetingParty(tabId), action.text, saveImage, startId)
        void startMeetingReviewers({ meetingId: id, desktopTag: null, folder: null, hostTabId: tabId, reviewerOverrides })
          .catch((error: unknown) => meetingHub.closeChat(id, error instanceof Error ? error.message : String(error)))
        return
      }
    }
    const { chatId } = action
    if (typeof chatId !== 'string' || !MEETING_ID_PATTERN.test(chatId)) throw new Error('Invalid chat.')
    if (action.type === 'send' && typeof action.text === 'string' && typeof action.round === 'number' && Number.isSafeInteger(action.round)) {
      if (meetingReviewers.forMeeting(chatId)?.wslReviewCurrent?.() === false) throw new Error('The Linux session changed. Start a new chat.')
      meetingHub.sendChat(tabId, chatId, action.round, action.text, saveImage)
    } else if (action.type === 'stop') {
      meetingHub.stopChat(tabId, chatId)
    } else if (action.type === 'transcript' && meetingHub.chatViews(tabId).some(chat => chat.id === chatId)) {
      const folder = meetingHub.folderOf(chatId)
      if (!folder) throw new Error('The chat transcript is unavailable.')
      await meetingWrites.get(chatId)
      const error = await shell.openPath(join(folder, 'transcript.md'))
      if (error) throw new Error(error)
    } else {
      throw new Error('Invalid chat action.')
    }
  })

  /** The person's controls for a meeting: stop it, let a paused one go on, add a session, open its transcript. */
  // The meeting strip's × and Clear all: every member of a history entry at once (a closed meeting and all its runs), so
  // no half of it comes back on its own. Display only: the hub and the registries keep their records and final results.
  ipcMain.handle('desktop:hide-strip-items', async (event, request: unknown): Promise<void> => {
    assertTrustedIpcSender(event)
    const { meetings, groups } = parseStripHideRequest(request)
    for (const meetingId of meetings) {
      if (!MEETING_ID_PATTERN.test(meetingId) || !meetingHub.has(meetingId) || meetingHub.isChat(meetingId)) throw new Error('That meeting is no longer listed.')
      assertMeetingWindow(event, meetingId)
      if (meetingHub.isOpen(meetingId)) throw new Error('Only a closed meeting can be removed from the strip.')
    }
    for (const groupId of groups) {
      if (!isValidSessionId(groupId)) throw new Error('Unknown reviewer run.')
      const meetingGroup = meetingReviewers.group(groupId)
      const group = meetingGroup ?? tempReviewers.group(groupId)
      if (!group) throw new Error('That reviewer run is no longer listed.')
      assertRunWindow(event, group)
      if (group.stage !== 'ended') throw new Error('Only a finished reviewer run can be removed from the strip.')
      if (meetingGroup?.chat && (!meetingGroup.hostTabId || !canControlSessionChat(event, meetingGroup.hostTabId))) {
        throw new Error('Chat controls belong to the host session window.')
      }
    }
    stripRetention.hide({ meetings, groups })
    broadcastState()
  })

  ipcMain.handle('desktop:meeting-action', async (event, meetingId: unknown, action: unknown, tabId: unknown, role: unknown, target?: unknown): Promise<void> => {
    assertTrustedIpcSender(event)
    if (typeof meetingId !== 'string' || !MEETING_ID_PATTERN.test(meetingId)) throw new Error('Invalid meeting')
    if (meetingHub.isChat(meetingId)) throw new Error('Use the Chat dialog to control this session chat.')
    assertMeetingWindow(event, meetingId)
    if (action === 'stop') meetingHub.stop(meetingId)
    else if (action === 'invite-wsl') await inviteWslSession(event, meetingId, tabId, role, target)
    else if (action === 'resume') meetingHub.resume(meetingId)
    else if (action === 'remove') {
      // An outside agent, joined or only invited: it leaves the round, and its token answers why from now on.
      const seat = typeof tabId === 'string' ? guestMailbox.seat(tabId) : null
      if (!seat || seat.meetingId !== meetingId) throw new Error('That guest is not in this meeting')
      const reviewer = meetingReviewers.seatByGuest(seat.id)
      if (reviewer) assertRunWindow(event, reviewer.group)
      if (seat.joined) meetingHub.leave(seat.id)
      guestMailbox.close(seat.id, 'The person removed you from the meeting.')
      onMeetingReviewerSeatGone(seat.id, 'You removed it from the meeting.')
    } else if (action === 'join') {
      if (!isSessionTabId(tabId)) throw new Error('Invalid session')
      const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
      if (!tab || tab.wslDistro || tab.remote) throw new Error('Only a local session can join a meeting')
      if (tab.cli) throw new Error(`${sessionCliLabel(tab.cli)} joins as an outside agent: ask it to join the meeting by its id.`)
      // Nothing can be typed into a session without a running CLI: it would sit in the round as a reviewer that never answers.
      if (!managedTabs.has(tabId) || (tab.status !== 'running' && tab.status !== 'approval-needed')) {
        throw new Error(`"${tab.title}" is not running. Resume it, then add it to the meeting.`)
      }
      if (role !== undefined && role !== null && (typeof role !== 'string' || role.length > 200)) throw new Error('Invalid role')
      if (nativeHosts.hosting(tabId)) throw new Error(`"${tab.title}" hosts a local review. End that review before adding it to another meeting.`)
      const meeting = meetingHub.views().find((candidate) => candidate.id === meetingId)
      const capacity = meetingPlaceProblem(meetingId, meeting)
      if (capacity && !meeting?.participants.some(participant => participant.tabId === tabId)) throw new Error(capacity)
      const party = meetingHub.isCoWork(meetingId) ? coWorkMeetingParty(tabId) : meetingParty(tabId)
      nativeHosts.release(tabId)
      try { meetingHub.join(party, meetingId, { role: role || null, usage: meetingReaders.get(tabId)?.usage ?? null }) }
      catch (error) { throw error instanceof MeetingError ? new Error(error.message) : error }
    } else if (action === 'use-answer') {
      if (!isSessionTabId(tabId) || meetingHub.meetingOf(tabId)?.id !== meetingId) throw new Error('Invalid session')
      const answer = sessionAnswers.get(tabId)
      if (!answer) throw new Error('That session has no answer to hand in.')
      if (!meetingHub.postAnswer(tabId, answer.text)) throw new Error('That session owes the meeting no reply now.')
      sessionAnswers.delete(tabId)
      // The person has settled what that session owed, so a handoff left uncertain no longer holds up the rounds to come.
      const sessionId = tabsState.tabs.find((candidate) => candidate.id === tabId)?.lastSessionId
      for (const delivery of deliveryViews()) if (delivery.scope === `meeting/${meetingId}` && delivery.sessionId === sessionId && delivery.state === 'uncertain') deliveryJournal?.discard(delivery.id)
      scheduleMeetingPump(0)
    } else if (action === 'transcript') {
      const folder = meetingHub.folderOf(meetingId)
      if (!folder) throw new Error('That meeting is no longer listed')
      const failure = await shell.openPath(join(folder, 'transcript.md'))
      if (failure) throw new Error(failure)
    } else throw new Error('Invalid meeting action')
  })

  /**
   * The person invites an outside agent (Claude Code, Codex CLI, …) to review: a seat with its own token, and the invitation
   * to paste into that agent, also put on the clipboard. An agent with the meeting tools needs none: it joins by meeting id.
   */
  ipcMain.handle('desktop:meeting-invite', async (event, meetingId: unknown, name: unknown, role: unknown, short: unknown): Promise<string> => {
    assertTrustedIpcSender(event)
    if (typeof meetingId !== 'string' || !MEETING_ID_PATTERN.test(meetingId)) throw new Error('Invalid meeting')
    if (meetingHub.isChat(meetingId)) throw new Error('Session chats are open to their Desktop participants only.')
    if (typeof name !== 'string' || name.length > 200) throw new Error('Invalid name')
    if (role !== undefined && role !== null && (typeof role !== 'string' || role.length > 200)) throw new Error('Invalid role')
    if (short !== undefined && typeof short !== 'boolean') throw new Error('Invalid invitation kind')
    if (short && guestMcp.url() === null) throw new Error('The meeting tools are not served, so the agent needs the full invitation.')
    // The endpoint file must be there before the guest's first call, even if no session has started the server yet.
    await meetingControl.port()
    await guestEndpointWrite
    if (!meetingHub.isOpen(meetingId)) throw new Error(`There is no open meeting ${meetingId}.`)
    assertMeetingWindow(event, meetingId)
    const capacity = meetingPlaceProblem(meetingId)
    if (capacity) throw new Error(capacity)
    const { seat, token } = guestMailbox.invite(meetingId, name, typeof role === 'string' ? role : null)
    try {
      await mkdir(guestSeatFolder(guestRoot(), seat.id), { recursive: true })
      const helper = join(guestRoot(), process.platform === 'win32' ? 'meeting-guest.ps1' : 'meeting-guest.sh')
      const invitation = guestInvitation({
        meetingId, role: seat.role, token, helper: guestHelperCommand(helper), tools: guestMcp.url() !== null, toolsOnly: short === true, coWork: meetingHub.isCoWork(meetingId),
      })
      clipboard.writeText(invitation)
      return invitation
    } catch (error) {
      guestMailbox.close(seat.id, 'The invitation could not be created.')
      throw error
    }
  })

  ipcMain.handle('desktop:meeting-host-invite', async (event, folder: unknown, short: unknown): Promise<string> => {
    assertTrustedIpcSender(event)
    if (folder !== null && (typeof folder !== 'string' || !isAbsolute(folder) || folder.length > 4096)) throw new Error('Invalid folder')
    if (short !== undefined && typeof short !== 'boolean') throw new Error('Invalid invitation kind')
    // Checked before anything touches it: a network path would be opened by the stat below.
    if (folder !== null && !isLocalFilesystemPath(folder)) throw new Error(`${folder} is not on this computer. Pick a local project folder.`)
    if (folder !== null && !(await stat(folder).then((info) => info.isDirectory(), () => false))) throw new Error(`${folder} is not a folder`)
    return inviteHost(folder, short === true)
  })
}
