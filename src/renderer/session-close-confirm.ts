import type { DesktopSessionTab, SessionLifecycleStatus } from '../main/types.js'

export type SessionCloseSource = 'header' | 'sidebar'

export interface SessionCloseOptions {
  /** Skip the confirmation dialog (only set for Shift+pointer click). */
  skipConfirm?: boolean
  /** Where the close button was clicked, so Cancel/Escape can restore focus accurately. */
  source?: SessionCloseSource
}

export interface SessionClosePromptContext {
  /** Whether closing this tab also stops an active temporary reviewer group it hosts. */
  hasActiveTempReviewers?: boolean
  /** Whether this tab currently has a paired side chat that stays open after this tab closes. */
  hasSideChat?: boolean
}

export interface SessionClosePromptCopy {
  title: string
  message: string
  hint: string
  confirmLabel: string
}

const LIVE_STATUSES: ReadonlySet<SessionLifecycleStatus> = new Set(['starting', 'running', 'approval-needed', 'stopping'])

export const CLOSE_SHORTCUT_HINT = 'Hold Shift while clicking × to skip this confirmation.'

/**
 * Only a pointer click with Shift held skips the confirmation dialog.
 * Keyboard-synthesized clicks (Shift+Enter, Shift+Space) have `detail === 0` and still confirm.
 */
export function shouldSkipCloseConfirm(event: { shiftKey: boolean; detail: number }): boolean {
  return event.shiftKey && event.detail > 0
}

export function sessionCloseButtonTitle(tab: Pick<DesktopSessionTab, 'sideChat' | 'tempReviewer' | 'reviewer'>): string {
  const base = tab.sideChat
    ? 'Close side chat — keep the main session running'
    : tab.tempReviewer
      ? 'Close temporary reviewer'
      : tab.reviewer
        ? 'Close PR reviewer'
        : 'Close session'
  return `${base} (Shift+click to skip confirmation)`
}

export function describeSessionClosePrompt(
  tab: Pick<DesktopSessionTab, 'title' | 'status' | 'sideChat' | 'remote' | 'tempReviewer' | 'reviewer'>,
  context: SessionClosePromptContext = {},
): SessionClosePromptCopy {
  if (tab.tempReviewer) {
    return {
      title: 'Close temporary reviewer?',
      message: `Close temporary reviewer “${tab.title}”? Its review session will stop and its reviewer seat will be closed.`,
      hint: CLOSE_SHORTCUT_HINT,
      confirmLabel: 'Close reviewer',
    }
  }
  if (tab.reviewer) {
    return {
      title: 'Close PR reviewer?',
      message: `Close PR reviewer “${tab.title}”? Its review session will stop.`,
      hint: CLOSE_SHORTCUT_HINT,
      confirmLabel: 'Close reviewer',
    }
  }
  if (tab.sideChat) {
    return {
      title: 'Close side chat?',
      message: `Close side chat “${tab.title}”? The main session will keep running.`,
      hint: CLOSE_SHORTCUT_HINT,
      confirmLabel: 'Close side chat',
    }
  }
  const sentences: string[] = [`Close session “${tab.title}”?`]
  if (tab.remote) {
    sentences.push('This disconnects from the remote session.')
  } else if (LIVE_STATUSES.has(tab.status)) {
    sentences.push('Its running process will stop.')
  }
  if (context.hasActiveTempReviewers) {
    sentences.push('Active temporary reviewers hosted by this session will also stop.')
  }
  if (context.hasSideChat) {
    sentences.push('Its side chat will stay open.')
  }
  return {
    title: 'Close session?',
    message: sentences.join(' '),
    hint: CLOSE_SHORTCUT_HINT,
    confirmLabel: 'Close session',
  }
}
