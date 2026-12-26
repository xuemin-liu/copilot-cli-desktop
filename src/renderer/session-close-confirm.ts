import { ownedSessionWorktree } from '../main/session-tab-machine.js'
import type { MeetingView } from '../main/meeting.js'
import type { DesktopSessionTab, SessionLifecycleStatus, TempReviewerGroupView } from '../main/types.js'

export type SessionCloseSource = 'header' | 'sidebar' | 'window'

export interface SessionCloseOptions {
  /** Skip the confirmation dialog (only set for Shift+pointer click). */
  skipConfirm?: boolean
  /** Where the close button was clicked, so Cancel/Escape can restore focus accurately. */
  source?: SessionCloseSource
}

export interface SessionClosePromptContext {
  /** Whether closing this tab also stops an active temporary PR reviewer group it hosts. */
  hasActiveTempReviewers?: boolean
  /** Whether closing this tab ends an open review meeting it hosts. */
  hostsOpenMeeting?: boolean
  /** Whether an open review meeting hosted by this tab has active hidden reviewers that will also stop. */
  hasOpenMeetingReviewers?: boolean
  /** Whether this tab currently has a paired side chat that stays open after this tab closes. */
  hasSideChat?: boolean
  /** For a side chat tab, whether its paired main session tab is still open and running (not stopping/stopped). */
  hasLiveMainSession?: boolean
  /** Which UI control opened the confirmation dialog, so the Shift+click hint names it accurately. */
  source?: SessionCloseSource
}

export interface SessionClosePromptCopy {
  title: string
  message: string
  hint: string
  confirmLabel: string
}

const LIVE_STATUSES: ReadonlySet<SessionLifecycleStatus> = new Set(['starting', 'running', 'approval-needed', 'stopping'])
const RUNNING_PARENT_STATUSES: ReadonlySet<SessionLifecycleStatus> = new Set(['starting', 'running', 'approval-needed'])

export const CLOSE_SHORTCUT_HINT = 'Hold Shift while clicking × to skip this confirmation.'

export function sessionCloseButtonLabel(tab: Pick<DesktopSessionTab, 'sideChat'>): string {
  return tab.sideChat ? 'Close side chat' : 'Close session'
}

export function sessionCloseShortcutHint(
  tab: Pick<DesktopSessionTab, 'sideChat'>,
  source?: SessionCloseSource,
): string {
  return source === 'window'
    ? `Hold Shift while clicking ${sessionCloseButtonLabel(tab)} to skip this confirmation.`
    : CLOSE_SHORTCUT_HINT
}

/**
 * Only a pointer click with Shift held skips the confirmation dialog.
 * Keyboard-synthesized clicks (Shift+Enter, Shift+Space) have `detail === 0` and still confirm.
 */
export function shouldSkipCloseConfirm(event: { shiftKey: boolean; detail: number }): boolean {
  return event.shiftKey && event.detail > 0
}

/** Whether a side chat tab still has an open, active paired main session tab (excluding stopping/stopped). */
export function hasLiveMainSession(
  tab: Pick<DesktopSessionTab, 'sideChat' | 'sideParentTabId'>,
  tabs: readonly Pick<DesktopSessionTab, 'id' | 'status'>[],
): boolean {
  if (!tab.sideChat || !tab.sideParentTabId) return false
  const parent = tabs.find((candidate) => candidate.id === tab.sideParentTabId)
  return parent !== undefined && RUNNING_PARENT_STATUSES.has(parent.status)
}

/** Derives all cross-tab/meeting/reviewer close consequences for a tab from desktop state. */
export function buildSessionClosePromptContext(
  tab: Pick<DesktopSessionTab, 'id' | 'sideChat' | 'sideParentTabId'>,
  state: {
    tabs: readonly Pick<DesktopSessionTab, 'id' | 'status' | 'sideParentTabId' | 'tempReviewer'>[]
    meetings?: readonly Pick<MeetingView, 'id' | 'stage' | 'hostTabId'>[]
    tempReviewerGroups?: readonly Pick<TempReviewerGroupView, 'hostTabId' | 'stage' | 'meetingId'>[]
  },
): SessionClosePromptContext {
  const groups = state.tempReviewerGroups ?? []
  const hostedOpenMeetingIds = new Set(
    (state.meetings ?? [])
      .filter((meeting) => meeting.stage !== 'closed' && meeting.hostTabId === tab.id)
      .map((meeting) => meeting.id),
  )
  const hostsOpenMeeting = hostedOpenMeetingIds.size > 0
  const hasOpenMeetingReviewers = hostsOpenMeeting && groups.some(
    (group) => group.meetingId !== undefined && hostedOpenMeetingIds.has(group.meetingId) && group.stage !== 'ended',
  )
  const hasActiveTempReviewers = groups.some(
    (group) => !group.meetingId && group.hostTabId === tab.id && group.stage !== 'ended',
  )
  const hasSideChat = state.tabs.some(
    (candidate) => candidate.sideParentTabId === tab.id && !candidate.tempReviewer,
  )
  return {
    hasActiveTempReviewers,
    hostsOpenMeeting,
    hasOpenMeetingReviewers,
    hasSideChat,
    hasLiveMainSession: hasLiveMainSession(tab, state.tabs),
  }
}

/** Matches `cleanUpSessionWorktree` eligibility for Desktop-created worktrees that may be removed automatically. */
export function mayAutoRemoveSessionWorktree(
  tab: Pick<DesktopSessionTab, 'cli' | 'worktree' | 'launchWorktree' | 'launchWorktreePath' | 'ownsLaunchWorktree' | 'sideChat' | 'remote' | 'wslDistro' | 'wslWorktree' | 'wslWorktreeOwner' | 'invalidWslWorktree'>,
): boolean {
  if (tab.wslDistro) return !!tab.wslWorktree && !!tab.wslWorktreeOwner && !tab.invalidWslWorktree && !tab.remote && !tab.sideChat
  return Boolean(ownedSessionWorktree(tab))
}

export function sessionCloseButtonTitle(
  tab: Pick<DesktopSessionTab, 'sideChat' | 'sideParentTabId' | 'tempReviewer' | 'reviewer'>,
  tabs?: readonly Pick<DesktopSessionTab, 'id' | 'status'>[],
): string {
  const keepMainRunning = tab.sideChat && (tabs ? hasLiveMainSession(tab, tabs) : Boolean(tab.sideParentTabId))
  const base = tab.sideChat
    ? (keepMainRunning ? 'Close side chat — keep the main session running' : 'Close side chat')
    : tab.tempReviewer
      ? 'Close temporary reviewer'
      : tab.reviewer
        ? 'Close PR reviewer'
        : 'Close session'
  return `${base} (Shift+click to skip confirmation)`
}

export function describeSessionClosePrompt(
  tab: Pick<DesktopSessionTab, 'title' | 'status' | 'sideChat' | 'sideParentTabId' | 'remote' | 'tempReviewer' | 'reviewer' | 'cli' | 'worktree' | 'launchWorktree' | 'launchWorktreePath' | 'ownsLaunchWorktree' | 'wslDistro' | 'wslWorktree' | 'wslWorktreeOwner' | 'invalidWslWorktree'>,
  context: SessionClosePromptContext = {},
): SessionClosePromptCopy {
  let title: string
  let confirmLabel: string
  const sentences: string[] = []

  if (tab.tempReviewer) {
    title = 'Close temporary reviewer?'
    confirmLabel = 'Close reviewer'
    sentences.push(`Close temporary reviewer “${tab.title}”?`)
    sentences.push('Its review session will stop and its reviewer seat will be closed.')
    if (tab.tempReviewer.meetingId) {
      sentences.push('Its review worktree (including ignored files such as .env) may be removed automatically if Git reports it clean.')
    }
  } else if (tab.reviewer) {
    title = 'Close PR reviewer?'
    confirmLabel = 'Close reviewer'
    sentences.push(`Close PR reviewer “${tab.title}”?`)
    sentences.push('Its review session will stop.')
    sentences.push('Its review worktree (including ignored files such as .env) may be removed automatically if Git reports it clean.')
  } else if (tab.sideChat) {
    title = 'Close side chat?'
    confirmLabel = 'Close side chat'
    sentences.push(`Close side chat “${tab.title}”?`)
    if (LIVE_STATUSES.has(tab.status)) {
      sentences.push('Its running process will stop.')
    }
    if (context.hasLiveMainSession) {
      sentences.push('The main session will keep running.')
    }
  } else {
    title = 'Close session?'
    confirmLabel = 'Close session'
    sentences.push(`Close session “${tab.title}”?`)
    if (tab.remote) {
      sentences.push('This disconnects from the remote session.')
    } else if (LIVE_STATUSES.has(tab.status)) {
      sentences.push('Its running process will stop.')
    }
    if (mayAutoRemoveSessionWorktree(tab)) {
      sentences.push(tab.wslDistro
        ? 'Your cleanup setting may remove this unused WSL worktree and its unchanged generated branch. Desktop keeps checkouts with changes, ignored files or unique commits.'
        : 'Depending on your worktree cleanup setting, its Desktop-created worktree (including ignored files such as .env) may be removed automatically if Git reports it clean.')
    }
  }

  if (context.hostsOpenMeeting) {
    sentences.push(
      context.hasOpenMeetingReviewers
        ? 'Any open review meeting hosted by this session will end, its hidden reviewers will stop, and their clean review worktrees (including ignored files such as .env) may be removed automatically.'
        : 'Any open review meeting hosted by this session will end.',
    )
  }
  if (context.hasActiveTempReviewers) {
    sentences.push('Active temporary reviewers hosted by this session will also stop, and their clean review worktrees (including ignored files such as .env) may be removed automatically.')
  }
  if (context.hasSideChat) {
    sentences.push('Its side chat will stay open.')
  }

  return {
    title,
    message: sentences.join(' '),
    hint: sessionCloseShortcutHint(tab, context.source),
    confirmLabel,
  }
}
