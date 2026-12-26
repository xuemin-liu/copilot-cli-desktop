import type { MeetingView } from './meeting.js'
import type { DesktopSessionTab, TempReviewerGroupView } from './types.js'

/** A document belongs to a live session even when its window is closed. Only unbound runs use the launcher. */
export function reviewerDocumentId(tabs: readonly DesktopSessionTab[], hostTabId: string | null): string | null {
  return hostTabId && tabs.some(tab => tab.id === hostTabId && !tab.tempReviewer && !tab.reviewer) ? hostTabId : null
}

export function runInWindow(
  tabs: readonly DesktopSessionTab[], group: Pick<TempReviewerGroupView, 'hostTabId' | 'profileId'>,
  documentId: string | null, profileId: string | null,
): boolean {
  return reviewerDocumentId(tabs, group.hostTabId) === documentId && (documentId !== null || group.profileId === profileId)
}

export function meetingHasTab(meeting: MeetingView, id: string): boolean {
  return meeting.hostTabId === id || meeting.hostDesktopTabId === id
    || meeting.participants.some(party => party.tabId === id || party.desktopTabId === id)
}

/** An outside host with no foreground Desktop party yet. Hidden seats do not count as foreground tabs. */
export function outsideHostedWithoutTabs(meeting: MeetingView, tabs: readonly DesktopSessionTab[]): boolean {
  if (!meeting.hostTabId.startsWith('guest:')) return false
  const foreground = (id: string | undefined): boolean => Boolean(id && reviewerDocumentId(tabs, id))
  return !foreground(meeting.hostDesktopTabId) && !meeting.participants.some(party =>
    foreground(party.desktopTabId) || (!party.guest && (!tabs.length || foreground(party.tabId))))
}

type MeetingRun = Pick<TempReviewerGroupView, 'hostTabId' | 'profileId' | 'meetingId'>

/** An untagged guest (e.g. Antigravity) can still have a known host via the launch of its reviewers.
 * Use the most recent run, even after it ends. This attribution is for the strip only. */
export function documentMeeting(
  meeting: MeetingView, tabs: readonly DesktopSessionTab[], groups: readonly MeetingRun[], documentId: string | null = null,
): MeetingView {
  if (!meeting.hostTabId.startsWith('guest:') || meeting.hostDesktopTabId) return meeting
  const run = groups.findLast(group => group.meetingId === meeting.id)
  const hostDesktopTabId = run && reviewerDocumentId(tabs, run.hostTabId)
  const view = hostDesktopTabId ? { ...meeting, hostDesktopTabId } : meeting
  // An untagged host can invite only from the launcher. A run identifies where to show
  // the meeting, but cannot authorize that document (or a participant's) to invite.
  return documentId !== null && view.canInviteWsl ? { ...view, canInviteWsl: false } : view
}

/** Each participant gets meeting controls. A launcher-owned run keeps its meeting there even after a session joins. */
export function meetingInWindow(
  meeting: MeetingView, tabs: readonly DesktopSessionTab[], groups: readonly MeetingRun[],
  documentId: string | null, profileId: string | null,
): boolean {
  if (documentId !== null) return meetingHasTab(meeting, documentId)
  const runs = groups.filter(group => group.meetingId === meeting.id)
  if (runs.length) return runs.some(group => runInWindow(tabs, group, null, profileId))
  return outsideHostedWithoutTabs(meeting, tabs)
}
