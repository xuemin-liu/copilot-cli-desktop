import { documentMeeting } from '../../main/meeting-windows.js'
import { pauseAdvice, pauseNextStep, requiresReviewStop } from '../../main/pr-review-pause.js'
import { PrTestEvidence } from './PrTestEvidence.js'
import { PrVerificationProgress } from './PrVerificationProgress.js'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { CSSProperties, JSX, ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { guestQuiet, guestStalled, meetingResumeLabel, type GuestContact } from '../../main/meeting-contact.js'
import type { MeetingView } from '../../main/meeting.js'
import type { DesktopSessionTab, TempReviewerGroupView, TempReviewerSeatVerdict } from '../../main/types.js'
import {
  buildStripModel, formatMeetingCost, meetingRoundLabel, meetingStageLabel, meetingToolsSetup, stripAnnouncement, stripAttention,
  stripHideRequest, stripItemLabel, stripMount, wslJoinEligible, wslJoinRequest, type StripItem, type StripMountState,
} from '../meeting-strip-model.js'

/**
 * Meetings and reviewer runs, as one line of chips above the terminal (replacing the stacked meeting and reviewer bars,
 * which grew with every meeting and changed height with every reply, so the terminal kept resizing and the CLI kept
 * repainting). The line has a fixed height; a chip's details open over the terminal, never in the layout, so nothing
 * here changes the terminal's size once the strip is showing.
 */

/** A guest that stops polling also stops the state updates that re-render the strip, so the strip ticks on its own. */
const GUEST_CLOCK_MS = 30_000
/** Room kept for the "+N" chip when not every chip fits. */
const MORE_CHIP_WIDTH = 64
const CHIP_GAP = 6
const DETAILS_MAX_WIDTH = 580

export interface StripDock {
  /** The tools panel fills the window: the session column is hidden, so details show under the strip instead. */
  takeover: boolean
  /** The session column, which the details stay inside so they never cover the dock's browser view. */
  sessionColumn: HTMLElement | null
}

export interface MeetingStripProps {
  documentId?: string | null
  meetings: readonly MeetingView[]
  groups: readonly TempReviewerGroupView[]
  tabs: readonly DesktopSessionTab[]
  /** The workspace's active regular tab. */
  activeTabId: string | null
  /** The focused peeked reviewer, so meetings it joined stay controllable. */
  focusedPeekTabId?: string | null
  /** The tab whose reviewer runs show (the host of an active side chat or peeked reviewer). */
  peekHostTabId: string | null
  /** The reviewer being peeked, for its Peek/Hide toggle. */
  peekTabId: string | null
  activeProfileId: string | null
  onPeek(tabId: string | null): void
  toolsUrl?: string | null
  toolsFallback?: boolean
  dock: StripDock
  /** Now; tests fix it, otherwise the strip keeps its own clock. */
  now?: number
}

/** What the person typed into a details form: kept by the strip, so closing the details does not lose it. */
export interface StripDrafts {
  roles: Readonly<Record<string, string>>
  setRole(meetingId: string, value: string): void
  inviting: string | null
  setInviting(meetingId: string | null): void
  guestName: string
  setGuestName(value: string): void
  guestRole: string
  setGuestRole(value: string): void
  invited: string | null
  setInvited(meetingId: string | null): void
  /** The meeting whose WSL join request was just copied. */
  joinCopied: string | null
  setJoinCopied(meetingId: string | null): void
}

export interface StripActions {
  meeting(meeting: MeetingView, action: 'stop' | 'resume' | 'join' | 'invite-wsl' | 'remove' | 'transcript' | 'use-answer', tabId?: string, role?: string, target?: string): void
  invite(meeting: MeetingView, short: boolean): void
  run(group: TempReviewerGroupView, action: 'stop' | 'retry' | 'dismiss' | 'check-revision', seatId?: string): void
  peek(tabId: string | null): void
  openUrl(url: string): void
  copy(text: string): void
  /** Copies the request a person sends in a WSL Copilot tab. Only the clipboard changes: nothing joins and nothing is typed. */
  copyJoin(meeting: MeetingView, text: string): void
  hide(items: readonly StripItem[]): void
}

/** What a quiet guest's last contact tells, and no more: one holding a message may be working on it, or may have stopped. */
function GuestQuietNote({ contact, now }: { contact: GuestContact; now: number }): JSX.Element | null {
  if (!guestQuiet(contact, now)) return null
  const time = new Date(contact.lastSeenAt!).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return <span className="meeting-bar-quiet"> · {guestStalled(contact, now) ? `no contact since ${time}` : `last contact ${time}, message delivered`}</span>
}

function DetailsError({ message, onDismiss }: { message: string | null | undefined; onDismiss(): void }): JSX.Element | null {
  if (!message) return null
  return (
    <p className="meeting-strip-error" role="alert">
      {message}{' '}
      <button type="button" className="meeting-bar-button" onClick={onDismiss}>Dismiss</button>
    </p>
  )
}

export interface MeetingDetailsProps {
  ownsReviewers?: boolean
  meeting: MeetingView
  meetings: readonly MeetingView[]
  tabs: readonly DesktopSessionTab[]
  activeTabId: string | null
  focusedPeekTabId: string | null
  now: number
  toolsUrl: string | null
  toolsFallback: boolean
  drafts: StripDrafts
  actions: StripActions
}

const invitationLabels = {
  confirming: 'Awaiting your decision', sending: 'Sending invitation', waiting: 'Waiting for the session to join',
  pasted: 'Check the prompt in that tab and press Enter.',
  joined: 'Joined', declined: 'Invitation declined', disconnected: 'Session disconnected',
  failed: 'Delivery unconfirmed. Check the session before retrying.',
  refused: 'Not sent: the session was busy, its prompt was not empty, or it could not be verified. Retry when it is idle.',
  cancelled: 'Invitation cancelled',
  expired: 'Invitation expired', unanswered: 'Session finished without joining',
}

/** A meeting's own controls: who is in it, adding a session, inviting an outside agent, transcript, resume, stop. */
export function MeetingDetails({ ownsReviewers = true, meeting, meetings, tabs, activeTabId, focusedPeekTabId, now, toolsUrl, toolsFallback, drafts, actions }: MeetingDetailsProps): JSX.Element {
  const open = meeting.stage !== 'closed'
  const busy = new Set(meetings.filter((candidate) => candidate.stage !== 'closed')
    .flatMap((candidate) => [
      candidate.hostTabId,
      ...(candidate.hostDesktopTabId ? [candidate.hostDesktopTabId] : []),
      ...(candidate.wslInvitations ?? []).filter(i => ['confirming', 'sending', 'waiting', 'pasted'].includes(i.state)).map(i => i.tabId),
      ...candidate.participants.flatMap((participant) => (
        participant.desktopTabId ? [participant.tabId, participant.desktopTabId] : [participant.tabId]
      )),
    ]))
  // A guest is not a tab: its name is the one the meeting knows it by.
  const titleOf = (tabId: string): string => tabs.find((tab) => tab.id === tabId)?.title
    ?? meeting.participants.find((participant) => participant.tabId === tabId)?.title ?? 'a closed session'
  const named = (participant: MeetingView['participants'][number]): string => `${titleOf(participant.tabId)}${participant.role ? ` (${participant.role})` : ''}`
  const guests = meeting.participants.filter((participant) => participant.guest)
  const pending = meeting.invited ?? []
  const canRemove = (id: string): boolean => ownsReviewers || !meeting.reviewerGuestIds?.includes(id)
  const host = meeting.hostDesktopTabId ?? meeting.hostTabId
  const canInvite = meeting.canInviteWsl && (host === activeTabId || (meeting.hostGuest && !meeting.hostDesktopTabId))
  const candidates = tabs.filter(tab => !busy.has(tab.id) && (tab.wslDistro
    // Main decides which Claude Code, Codex and Antigravity launches can be invited. The Copilot rule is repeated here.
    ? canInvite && tab.wslInvite && tab.status === 'running' && (tab.cli ? true : wslJoinEligible(tab))
    : !tab.remote && !tab.cli && !tab.tempReviewer && !tab.reviewer && (tab.status === 'running' || tab.status === 'approval-needed')))
  // Bind the selection to a conversation, even when the same tab is restarted while the menu is open.
  const optionId = (tab: DesktopSessionTab) => tab.wslInvite?.target ?? tab.id
  const wslJoin = tabs.some((tab) => wslJoinEligible(tab) && !busy.has(tab.id))
  const isHost = (tabId: string): boolean => meeting.hostTabId === tabId || meeting.hostDesktopTabId === tabId
  const isParticipant = (tabId: string): boolean => meeting.participants.some((participant) => participant.tabId === tabId || participant.desktopTabId === tabId)
  const roleFor = (tabId: string | null): 'Host' | 'Reviewer' | 'Attendee' | null => (
    !tabId ? null : isHost(tabId) ? 'Host' : isParticipant(tabId) ? (meeting.coWork ? 'Attendee' : 'Reviewer') : null
  )
  const role = roleFor(focusedPeekTabId) ?? roleFor(activeTabId) ?? `Hosted by ${meeting.hostTitle}`
  return (
    <section className={`meeting-strip-section meeting-strip-meeting-${meeting.stage}`} aria-label={`Meeting ${meeting.id}`}>
      <div className="meeting-strip-row">
        <span className="meeting-bar-id">{meeting.coWork ? 'Co-work' : 'Meeting'} {meeting.id}</span>
        <span className="meeting-bar-detail">
          {role} · {meetingRoundLabel(meeting)} · {meetingStageLabel(meeting, titleOf)}
          {meeting.participants.length > 0 && ` · ${meeting.coWork ? 'attendees' : 'reviewers'}: ${meeting.participants.map(named).join(', ')}`}
          {` · ${formatMeetingCost(meeting.cost, guests.length > 0)}`}
        </span>
      </div>
      <div className="meeting-strip-row">
        {open && (candidates.length > 0 || wslJoin) && (
          <input className="meeting-bar-role" type="text" maxLength={60} placeholder="Role (optional)"
            aria-label={`Role of the next session added to meeting ${meeting.id}`} value={drafts.roles[meeting.id] ?? ''}
            onChange={(event) => { drafts.setRole(meeting.id, event.target.value); drafts.setJoinCopied(null) }} />
        )}
        {open && candidates.length > 0 && (
          <select className="meeting-bar-add" aria-label={`Add a session to meeting ${meeting.id}`} value=""
            onChange={(event) => {
              const tab = candidates.find(candidate => optionId(candidate) === event.target.value)
              if (!tab) return
              const role = drafts.roles[meeting.id]?.trim() || undefined
              if (tab.wslInvite) actions.meeting(meeting, 'invite-wsl', tab.id, role, tab.wslInvite.target)
              else actions.meeting(meeting, 'join', tab.id, role)
              drafts.setRole(meeting.id, '')
              drafts.setJoinCopied(null)
            }}>
            <option value="">Add session…</option>
            {candidates.map(tab => <option key={optionId(tab)} value={optionId(tab)}>{tab.wslInvite?.label ?? tab.title}</option>)}
          </select>
        )}
        {open && wslJoin && (
          <button type="button" className="meeting-bar-button" title="Copies the request to paste and send in a WSL Copilot tab. That tab joins from its own conversation"
            onClick={() => actions.copyJoin(meeting, wslJoinRequest(meeting.id, drafts.roles[meeting.id]))}>Copy WSL join request</button>
        )}
        {open && (
          <button type="button" className="meeting-bar-button" aria-expanded={drafts.inviting === meeting.id}
            onClick={() => { drafts.setInviting(drafts.inviting === meeting.id ? null : meeting.id); drafts.setInvited(null); drafts.setJoinCopied(null) }}>Invite outside agent…</button>
        )}
        {(meeting.stage === 'paused' || (meeting.stage === 'host' && meeting.hostBlock && meeting.hostBlock !== 'delivery')) && (
          <button type="button" className="meeting-bar-button" onClick={() => actions.meeting(meeting, 'resume')}
            title={meeting.stage === 'paused' && meeting.pauseReason !== 'round-limit' ? 'Resume this round and remind the host to answer' : undefined}>
            {meetingResumeLabel(meeting)}
          </button>
        )}
        <button type="button" className="meeting-bar-button" onClick={() => actions.meeting(meeting, 'transcript')}>Transcript</button>
        {open && (
          <button type="button" className="meeting-bar-button meeting-bar-stop" onClick={() => actions.meeting(meeting, 'stop')}>
            {meeting.stage === 'paused' ? 'End meeting' : 'Stop meeting'}
          </button>
        )}
      </div>
      {/* Only while the request can still be used: once the WSL tab has joined, the button and this note both go. */}
      {open && wslJoin && drafts.joinCopied === meeting.id && (
        <p className="meeting-bar-note" role="status">Join request copied. Paste it into the WSL Copilot tab and send it.</p>
      )}
      {open && meeting.wslInvitations?.map(invitation => {
        if (invitation.state === 'joined' || isParticipant(invitation.tabId)) return null
        const retry = candidates.find(tab => tab.id === invitation.tabId && tab.wslInvite?.target === invitation.target)
        return <p className="meeting-bar-note" role="status" key={invitation.tabId}>
          {invitation.label}{invitation.role && ` (${invitation.role})`} · {invitationLabels[invitation.state]}
          {/* Codex and Antigravity ask before the helper may leave their sandbox, and Desktop does not always see that question. */}
          {invitation.state === 'waiting' && tabs.some(tab => tab.id === invitation.tabId && tab.cli)
            && '. If it asks to run the meeting helper, answer in that tab.'}
          {retry && <button type="button" className="meeting-bar-button"
            onClick={() => actions.meeting(meeting, 'invite-wsl', invitation.tabId, invitation.role ?? undefined, invitation.target)}>Retry invitation</button>}
        </p>
      })}
      {open && meeting.undelivered?.map((delivery) => (
        <p key={delivery.tabId} className="meeting-bar-note meeting-bar-quiet">
          Not delivered to {titleOf(delivery.tabId)}: {delivery.reason}
          {delivery.hasAnswer && (
            <>
              {' '}
              <button type="button" className="meeting-bar-button" title="If you asked that session yourself, this hands its latest answer to the meeting as its reply"
                onClick={() => actions.meeting(meeting, 'use-answer', delivery.tabId)}>Send its last answer as the reply</button>
            </>
          )}
        </p>
      ))}
      {open && (meeting.hostGuest || guests.length > 0 || pending.length > 0) && (
        <ul className="meeting-bar-guests" aria-label={`Outside agents in meeting ${meeting.id}`}>
          {meeting.hostGuest && <li>{meeting.hostTitle} · host<GuestQuietNote contact={meeting.hostGuest} now={now} /></li>}
          {guests.map((guest) => (
            <li key={guest.tabId}>
              {named(guest)}
              {guest.desktopTabId && meeting.wslInvitations?.some(i => i.tabId === guest.desktopTabId && i.state === 'joined') && ' · Joined'}
              {guest.guest && <GuestQuietNote contact={guest.guest} now={now} />}
              {canRemove(guest.tabId) && <button type="button" className="meeting-bar-button" onClick={() => actions.meeting(meeting, 'remove', guest.tabId)}>Remove</button>}
            </li>
          ))}
          {pending.map((guest) => (
            <li key={guest.id}>
              {guest.name}{guest.role ? ` (${guest.role})` : ''} · invited, not connected yet
              {canRemove(guest.id) && <button type="button" className="meeting-bar-button" onClick={() => actions.meeting(meeting, 'remove', guest.id)}>Cancel</button>}
            </li>
          ))}
        </ul>
      )}
      {open && drafts.inviting === meeting.id && (
        <div className="meeting-bar-invite">
          <input className="meeting-bar-role" type="text" maxLength={40} placeholder="Agent name"
            aria-label={`Name of the outside agent invited to meeting ${meeting.id}`} value={drafts.guestName} onChange={(event) => drafts.setGuestName(event.target.value)} />
          <input className="meeting-bar-role" type="text" maxLength={60} placeholder="Role (optional)"
            aria-label={`Role of the outside agent invited to meeting ${meeting.id}`} value={drafts.guestRole} onChange={(event) => drafts.setGuestRole(event.target.value)} />
          <button type="button" className="meeting-bar-button" onClick={() => actions.invite(meeting, false)}>Copy invitation</button>
          {toolsUrl && (
            <button type="button" className="meeting-bar-button" title="For an agent that already has the copilot-meeting tools: only the steps with them"
              onClick={() => actions.invite(meeting, true)}>Copy short invitation</button>
          )}
          <span className="meeting-bar-note">
            {drafts.invited === meeting.id
              ? 'Invitation copied. Paste it into the agent on this computer; unused, it expires in 15 minutes.'
              : meeting.coWork
                ? 'The agent’s model provider sees the goal, attached changes and other replies. Give the agent its own workspace and work scope.'
                : 'The agent\'s own model provider sees the plan, the patch and the other reviews. Run it in a mode that asks before editing files.'}
          </span>
          {toolsUrl && (
            <span className="meeting-bar-note meeting-bar-tools">
              An agent with the meeting tools needs no invitation: tell it &ldquo;join meeting {meeting.id}&rdquo;. Add them once:{' '}
              <code>{meetingToolsSetup(toolsUrl)}</code>{' '}
              <button type="button" className="meeting-bar-button" onClick={() => actions.copy(meetingToolsSetup(toolsUrl))}>Copy</button>
              {' '}Other agents take <code>{toolsUrl}</code> as a streamable HTTP server in their settings.
              {toolsFallback && ' The usual port was taken, so this run uses another one, which can change when the desktop restarts: give agents set up with an older address this one.'}
            </span>
          )}
        </div>
      )}
    </section>
  )
}

const VERDICT_LABEL: Record<TempReviewerSeatVerdict, string> = {
  starting: 'starting…',
  reviewing: 'reviewing on PR…',
  approved: 'approved',
  findings: 'posted findings',
  incomplete: 'incomplete (no PR post)',
  'timed-out': 'timed out',
  failed: 'failed',
  stopped: 'stopped',
}

const OUTCOME_LABEL: Record<NonNullable<TempReviewerGroupView['outcome']>, string> = {
  approved: 'Approved on PR',
  merged: 'PR merged',
  closed: 'PR closed',
  stopped: 'Stopped',
  'round-limit': 'Review round limit reached',
}

/** The same seats for a review meeting, which has no pull request: a seat is in the meeting or it is not. */
const MEETING_VERDICT_LABEL: Record<TempReviewerSeatVerdict, string> = {
  ...VERDICT_LABEL,
  starting: 'joining…',
  reviewing: 'in the meeting',
  incomplete: 'left (session ended)',
}

const MEETING_OUTCOME_LABEL: Record<NonNullable<TempReviewerGroupView['outcome']>, string> = {
  ...OUTCOME_LABEL,
  closed: 'Meeting closed',
}

/** Where a run stands, in a few words. */
export function runStageSummary(group: TempReviewerGroupView): string {
  const ended = group.stage === 'ended'
  const meeting = group.meetingId !== undefined
  if (group.sessionChat) return ended ? 'Chat closed' : group.awaitingConsent ? 'Waiting for approval' : group.stage === 'starting' ? 'Starting background sessions…' : 'Background sessions'
  if (ended) return group.outcome ? (meeting ? MEETING_OUTCOME_LABEL : OUTCOME_LABEL)[group.outcome] : 'Ended'
  if (group.pause) return group.pause.state === 'conflict' ? 'Review paused — merge conflict detected' : 'Review paused'
  if (group.stage === 'starting') return meeting ? 'Starting reviewers; round 1 waits for them…' : 'Starting reviewers…'
  return meeting ? 'Reviewers in the meeting' : 'Reviewing on PR'
}

export interface RunDetailsProps {
  group: TempReviewerGroupView
  peekTabId: string | null
  busy: boolean
  actions: StripActions
  /** Shown inside a meeting's details: headed as its reviewers rather than by the run's own name. */
  inMeeting?: boolean
}

/** A reviewer run's seats with Peek, Retry and Dismiss, and stopping the reviewers (which leaves a meeting running). */
export function RunDetails({ group, peekTabId, busy, actions, inMeeting = false }: RunDetailsProps): JSX.Element {
  const ended = group.stage === 'ended'
  const meeting = group.meetingId !== undefined
  const verdictLabel = meeting ? MEETING_VERDICT_LABEL : VERDICT_LABEL
  const pause = group.pause
  return (
    <section className={`meeting-strip-section reviewer-run reviewer-run-${ended ? 'ended' : 'active'}`}
      aria-label={meeting ? `Hidden reviewers for ${group.prLabel}` : `Temporary PR reviewers for ${group.prLabel}`}>
      <div className="meeting-strip-row">
        {inMeeting ? <span className="reviewer-bar-pr">{group.sessionChat ? 'Background sessions' : 'Hidden reviewers'}</span>
          : group.prUrl ? (
            <button type="button" className="meeting-bar-button reviewer-bar-pr" title={`Open ${group.prUrl}`} onClick={() => actions.openUrl(group.prUrl!)}>
              {group.prLabel}
            </button>
          ) : (
            <span className="reviewer-bar-pr" title={group.repository}>{group.prLabel}</span>
          )}
        {pause ? <span className="reviewer-bar-meta">Round {group.round}</span> : <span className="reviewer-bar-meta">
          {meeting
            ? <>{group.head ? <><code title="The commit each reviewer's checkout is pinned to">{group.head.slice(0, 7)}</code> · </> : 'no checkout · '}{runStageSummary(group)}</>
            : <><code>{group.head.slice(0, 7)}</code> · R{group.round} · {runStageSummary(group)}</>}
        </span>}
        {!ended && (
          <button type="button" className="meeting-bar-button meeting-bar-stop" disabled={busy} onClick={() => actions.run(group, 'stop')}>
            {group.sessionChat ? 'Stop chat' : 'Stop reviewers'}
          </button>
        )}
      </div>
      {pause && <div className="reviewer-pause">
        <div role="status">
          <strong>{runStageSummary(group)}</strong>
          <p>{pauseAdvice(pause)}</p>
          {!requiresReviewStop(pause) &&
            <p className="meeting-bar-note">{pauseNextStep(pause)}</p>}
        </div>
        {pause.state !== 'checking' && !requiresReviewStop(pause) &&
          <button type="button" className="meeting-bar-button" disabled={busy} onClick={() => actions.run(group, 'check-revision')}>Check again</button>}
      </div>}
      {pause && <strong>Previous revision</strong>}
      <ul className="reviewer-bar-seats" aria-label={`Reviewer seats for ${group.prLabel}`}>
        {group.seats.map((seat) => {
          const peeking = seat.tabId !== null && peekTabId === seat.tabId
          return (
            <li key={seat.id} className={`reviewer-seat reviewer-seat-${pause ? 'previous' : seat.verdict}${seat.needsAttention ? ' reviewer-seat-attention' : ''}`} title={pause ? undefined : seat.error ?? undefined}>
              <span className="reviewer-seat-name">{seat.label}</span>
              <span className="reviewer-seat-verdict">
                {pause && seat.verdict === 'incomplete' ? seat.explained ? 'commented · no verdict' : 'interrupted · no verdict'
                  : group.sessionChat && seat.verdict === 'reviewing' ? 'joined' : seat.needsAttention && seat.verdict === 'reviewing' ? 'needs approval' : verdictLabel[seat.verdict]}
              </span>
              {seat.tabId !== null && (
                <button type="button" className="meeting-bar-button" aria-pressed={peeking} onClick={() => actions.peek(peeking ? null : seat.tabId)}>
                  {peeking ? 'Hide' : 'Peek'}
                </button>
              )}
              {!ended && !pause && seat.verdict !== 'starting' && (
                <button type="button" className="meeting-bar-button" disabled={busy} onClick={() => actions.run(group, 'retry', seat.id)}>Retry</button>
              )}
              {!ended && !pause && (
                <button type="button" className="meeting-bar-button" disabled={busy} title={`Remove ${seat.label} from required reviewers for this run`}
                  onClick={() => actions.run(group, 'dismiss', seat.id)}>Dismiss</button>
              )}
            </li>
          )
        })}
      </ul>
      {!meeting && !group.sessionChat && group.verificationMode && (
        <PrVerificationProgress key={group.id + ':' + group.round} group={group} />
      )}
      {!meeting && !group.sessionChat && group.hasTestEvidenceSource && (
        <PrTestEvidence key={group.id + group.head} id={group.id} head={group.head} openUrl={actions.openUrl} />
      )}
      {pause && <details className="reviewer-pause-details">
        <summary>Technical details</summary>
        <p>Reviewed head <code>{group.head}</code> · base <code>{group.base}</code></p>
        {pause.live && <p>Last checked head <code>{pause.live.head}</code> · base <code>{pause.live.base}</code></p>}
        {group.notice && <p>Original notice — {group.notice}</p>}
        {group.seats.filter(seat => seat.error).map(seat => <p key={seat.id}>{seat.label} — {seat.error}</p>)}
      </details>}
      {!pause && group.notice && <p className="meeting-bar-note reviewer-bar-notice">{group.notice}</p>}
      {!ended && !pause && group.seats.filter((seat) => seat.error).map((seat) => (
        <p key={`${seat.id}-err`} className="meeting-bar-note meeting-bar-quiet">{seat.label}: {seat.error}</p>
      ))}
    </section>
  )
}

export interface HistoryDetailsProps {
  items: readonly StripItem[]
  /** For what concerns the whole list ("Clear all"). */
  actions: StripActions
  /** For one entry's own controls, so a failure is kept with that entry; the list's actions when not given. */
  actionsOf?: (item: StripItem) => StripActions
  /** Opens an entry's own details: its seats, verdicts and the reason a run stopped stay reachable after it ended. */
  onOpen?: (item: StripItem) => void
  /** An entry's failed action, not yet dismissed: told on its row, so the person can find it and dismiss it there. */
  errorOf?: (item: StripItem) => string | undefined
  onDismissError?: (item: StripItem) => void
}

function historyOutcome(item: StripItem): string {
  if (item.kind === 'meeting') return meetingStageLabel(item.meeting, (tabId) => tabId)
  return runStageSummary(item.group)
}

/** Finished meetings and runs: one entry each, with its transcript or pull request, and removing it from the strip. */
export function HistoryDetails({ items, actions, actionsOf = () => actions, onOpen, errorOf, onDismissError }: HistoryDetailsProps): JSX.Element {
  return (
    <section className="meeting-strip-section" aria-label="Finished meetings and reviewers">
      <ul className="meeting-strip-history-list">
        {items.map((item) => {
          const name = item.kind === 'meeting' ? `${item.meeting.coWork ? 'Co-work' : 'Meeting'} ${item.meeting.id}` : item.group.prLabel
          const own = actionsOf(item)
          const error = errorOf?.(item)
          return (
            <li key={item.key}>
              <span className="meeting-strip-history-name">{name}</span>
              <span className="meeting-strip-history-outcome">{historyOutcome(item)}</span>
              {error && <span className="meeting-strip-history-failed">action failed</span>}
              {item.kind === 'meeting' && item.meeting.topic && <span className="meeting-strip-history-topic" title={item.meeting.topic}>{item.meeting.topic}</span>}
              {onOpen && <button type="button" className="meeting-bar-button" aria-label={`Details of ${name}`} onClick={() => onOpen(item)}>Details</button>}
              {item.kind === 'meeting' && <button type="button" className="meeting-bar-button" onClick={() => own.meeting(item.meeting, 'transcript')}>Transcript</button>}
              {item.kind === 'run' && item.group.prUrl && (
                <button type="button" className="meeting-bar-button" title={`Open ${item.group.prUrl}`} onClick={() => own.openUrl(item.group.prUrl!)}>Open PR</button>
              )}
              <button type="button" className="icon-button" aria-label={`Remove ${name} from the strip`} title="Remove from the strip" onClick={() => own.hide([item])}>×</button>
              {error && <DetailsError message={error} onDismiss={() => onDismissError?.(item)} />}
            </li>
          )
        })}
      </ul>
      {items.length > 1 && (
        <div className="meeting-strip-row">
          <button type="button" className="meeting-bar-button" onClick={() => actions.hide(items)}>Clear all</button>
        </div>
      )}
    </section>
  )
}

function ChipFace({ item, attention }: { item: StripItem; attention: string | null }): JSX.Element {
  return <>
    <span className="meeting-strip-chip-name">{stripItemLabel(item)}</span>
    {attention && <span className="meeting-strip-chip-reason">· {attention}</span>}
  </>
}

function chipTitle(item: StripItem, tabs: readonly DesktopSessionTab[]): string {
  if (item.kind === 'meeting') {
    const titleOf = (tabId: string): string => tabs.find((tab) => tab.id === tabId)?.title
      ?? item.meeting.participants.find((participant) => participant.tabId === tabId)?.title ?? 'a closed session'
    return `${item.meeting.coWork ? 'Co-work' : 'Meeting'} ${item.meeting.id}: ${item.meeting.topic ? `${item.meeting.topic} · ` : ''}${meetingRoundLabel(item.meeting)} · ${meetingStageLabel(item.meeting, titleOf)}`
  }
  return `${item.group.prLabel}: ${runStageSummary(item.group)}`
}

/** How many chips fit, in order, in a row this wide; room is kept for "+N" when not all of them do. */
export function chipsThatFit(widths: readonly number[], available: number): number {
  const total = widths.reduce((sum, width, index) => sum + width + (index ? CHIP_GAP : 0), 0)
  if (total <= available) return widths.length
  const room = available - MORE_CHIP_WIDTH - CHIP_GAP
  let used = 0
  let count = 0
  for (const width of widths) {
    const next = used + (count ? CHIP_GAP : 0) + width
    if (next > room) break
    used = next
    count++
  }
  return count
}

const OVERFLOW_KEY = 'overflow'
const HISTORY_KEY = 'history'

export function MeetingStrip({
  documentId, meetings: allMeetings, groups, tabs, activeTabId, focusedPeekTabId = null, peekHostTabId, peekTabId, activeProfileId, onPeek, toolsUrl = null,
  toolsFallback = false, dock, now: fixedNow,
}: MeetingStripProps): JSX.Element | null {
  const [clock, setClock] = useState(() => Date.now())
  const now = fixedNow ?? clock
  const meetings = documentId === undefined ? allMeetings : allMeetings.map(meeting => documentMeeting(meeting, tabs, groups, documentId))
  const model = buildStripModel({ ...(documentId !== undefined ? { documentId } : {}), meetings, groups, tabs, activeTabId, focusedPeekTabId, peekHostTabId, activeProfileId, now })
  const { live, history } = model
  const ticking = fixedNow === undefined && live.some((item) => item.kind === 'meeting'
    && (item.meeting.hostGuest || item.meeting.participants.some((participant) => participant.guest)))
  useEffect(() => {
    if (!ticking) return undefined
    setClock(Date.now())
    const timer = setInterval(() => setClock(Date.now()), GUEST_CLOCK_MS)
    return () => clearInterval(timer)
  }, [ticking])

  // Drafts outlive the details, so closing them loses nothing typed.
  const [roles, setRoles] = useState<Readonly<Record<string, string>>>({})
  const [inviting, setInviting] = useState<string | null>(null)
  const [guestName, setGuestName] = useState('Claude Code')
  const [guestRole, setGuestRole] = useState('')
  const [invited, setInvited] = useState<string | null>(null)
  const [joinCopied, setJoinCopied] = useState<string | null>(null)
  const drafts: StripDrafts = {
    roles, setRole: (meetingId, value) => setRoles((previous) => ({ ...previous, [meetingId]: value })),
    inviting, setInviting, guestName, setGuestName, guestRole, setGuestRole, invited, setInvited, joinCopied, setJoinCopied,
  }
  const [busyGroupIds, setBusyGroupIds] = useState<ReadonlySet<string>>(() => new Set())
  // A failed action is told inside the details (and on its chip), never by a row added above the terminal.
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({})
  // What each error is about: its own entry, or for one on the whole list ("Clear all"), the entries of that request.
  const errorAboutRef = useRef<Record<string, readonly string[]>>({})
  const fail = useCallback((key: string, about: readonly string[] = [key]) => (error: unknown): void => {
    errorAboutRef.current[key] = about
    setErrors((previous) => ({ ...previous, [key]: error instanceof Error ? error.message : String(error) }))
  }, [])
  const clearError = (key: string): void => {
    // Its entries go with its message, here rather than in the updater, which may run after a new failure recorded them.
    delete errorAboutRef.current[key]
    dropError(key)
  }
  const dropError = (key: string): void => setErrors((previous) => {
    if (!(key in previous)) return previous
    const { [key]: _removed, ...rest } = previous
    return rest
  })

  const [openKey, setOpenKey] = useState<string | null>(null)
  const stripRef = useRef<HTMLDivElement>(null)
  const rowRef = useRef<HTMLDivElement>(null)
  const measureRef = useRef<HTMLDivElement>(null)
  const detailsRef = useRef<HTMLDivElement>(null)
  const moreRef = useRef<HTMLButtonElement>(null)
  const historyRef = useRef<HTMLButtonElement>(null)
  const chipRefs = useRef(new Map<string, HTMLButtonElement>())
  // Removals that succeeded while their items may still be listed: two removals in a row together can clear the strip.
  const removedRef = useRef(new Set<string>())

  // Once shown for this workspace and tab, the strip stays (see stripMount), so the terminal is not resized at random.
  const mountKey = `${activeProfileId ?? ''}|${activeTabId ?? ''}`
  const itemKeys = [...live, ...history].map((item) => item.key)
  const [sticky, setSticky] = useState<string | null>(null)
  const [released, setReleased] = useState<StripMountState['released']>(null)
  const { mounted, sticky: nextSticky, released: nextReleased } = stripMount({ sticky, released }, mountKey, itemKeys)
  useEffect(() => { if (nextSticky !== sticky) setSticky(nextSticky) }, [nextSticky, sticky])
  useEffect(() => { if (nextReleased !== released) setReleased(nextReleased) }, [nextReleased, released])

  const itemKeysRef = useRef(itemKeys)
  itemKeysRef.current = itemKeys
  const mountKeyRef = useRef(mountKey)
  mountKeyRef.current = mountKey
  useEffect(() => {
    for (const itemKey of removedRef.current) if (!itemKeys.includes(itemKey)) removedRef.current.delete(itemKey)
  })
  // An error is kept until it is dismissed, even while what it is about is out of this view (another tab, a peek that
  // lost focus); it goes with the meetings or runs themselves, so a refused "Clear all" never lands on later entries.
  useEffect(() => {
    const exists = (itemKey: string): boolean => meetings.some((meeting) => itemKey === `meeting:${meeting.id}`)
      || groups.some((group) => itemKey === `group:${group.id}`)
    const kept = (key: string): boolean => (errorAboutRef.current[key] ?? [key]).some(exists)
    // (Only by record: a failure recorded since this render has its entries here before its message is in `errors`.)
    for (const key of Object.keys(errorAboutRef.current)) if (!kept(key)) delete errorAboutRef.current[key]
    if (Object.keys(errors).every(kept)) return
    setErrors((previous) => Object.fromEntries(Object.entries(previous).filter(([key]) => kept(key))))
  })

  // Which chips fit is measured off-row: it changes which chips show, never the strip's height.
  const [fitCount, setFitCount] = useState<number>(Number.POSITIVE_INFINITY)
  const liveKey = live.map((item) => `${item.key}:${stripItemLabel(item)}:${stripAttention(item, now) ?? ''}:${errors[item.key] ? 1 : 0}`).join('|')
  useLayoutEffect(() => {
    const row = rowRef.current
    const measure = measureRef.current
    if (!row || !measure) return undefined
    const fit = (): void => {
      const widths = [...measure.children].map((child) => (child as HTMLElement).offsetWidth)
      const next = chipsThatFit(widths, row.clientWidth)
      setFitCount((previous) => previous === next ? previous : next)
    }
    fit()
    const observer = new ResizeObserver(fit)
    observer.observe(row)
    return () => observer.disconnect()
  }, [liveKey, mounted])
  const shownLive = live.slice(0, Math.min(fitCount, live.length))
  const overflow = live.slice(shownLive.length)

  // What is open has to still be there; a meeting that closes keeps its key and its details.
  const openItem = openKey && openKey !== OVERFLOW_KEY && openKey !== HISTORY_KEY ? [...live, ...history].find((item) => item.key === openKey) ?? null : null
  const openGone = openKey !== null && (openKey === OVERFLOW_KEY ? overflow.length === 0 : openKey === HISTORY_KEY ? history.length === 0 : openItem === null)
  useEffect(() => { if (openGone || !mounted) setOpenKey(null) }, [openGone, mounted])
  // "Copied" is about the details as they were when the button was pressed: closing or changing them withdraws it.
  useEffect(() => { setJoinCopied(null) }, [openKey])
  // A switch between side by side and the tools panel taking over the window closes the details.
  const takeoverRef = useRef(dock.takeover)
  useEffect(() => {
    if (takeoverRef.current !== dock.takeover) setOpenKey(null)
    takeoverRef.current = dock.takeover
  }, [dock.takeover])

  // The chip, +N or history chip that stands for an item now: an open item can move into +N while its details are open.
  const anchorOf = (key: string | null): HTMLElement | null => {
    if (!key) return null
    if (key === HISTORY_KEY) return historyRef.current
    if (key === OVERFLOW_KEY) return moreRef.current
    return chipRefs.current.get(key) ?? (overflow.some((item) => item.key === key) ? moreRef.current : historyRef.current)
  }
  const anchorOfRef = useRef(anchorOf)
  anchorOfRef.current = anchorOf
  // The overlay's place: under the strip, inside the session column, over the terminal.
  const [placement, setPlacement] = useState<CSSProperties | null>(null)
  useLayoutEffect(() => {
    if (!openKey || dock.takeover) { setPlacement(null); return undefined }
    const place = (): void => {
      const strip = stripRef.current?.getBoundingClientRect()
      if (!strip) return
      const column = dock.sessionColumn?.getBoundingClientRect()
      const left = column && column.width > 0 ? column.left : strip.left
      const right = column && column.width > 0 ? column.right : strip.right
      const width = Math.max(240, Math.min(DETAILS_MAX_WIDTH, right - left - 16))
      const anchor = anchorOf(openKey)?.getBoundingClientRect()
      const wanted = anchor ? anchor.left : left + 8
      const x = Math.min(Math.max(wanted, left + 8), Math.max(left + 8, right - 8 - width))
      const top = strip.bottom + 4
      setPlacement({ position: 'fixed', top, left: x, width, maxHeight: Math.max(160, window.innerHeight - top - 12) })
    }
    place()
    window.addEventListener('resize', place)
    const observer = new ResizeObserver(place)
    if (dock.sessionColumn) observer.observe(dock.sessionColumn)
    return () => { window.removeEventListener('resize', place); observer.disconnect() }
  }, [openKey, dock.takeover, dock.sessionColumn])

  // Esc in the strip or its details closes them and gives focus back to the chip. In the terminal Esc stays the
  // terminal's (the CLI cancels a turn with it). A press outside closes them and leaves focus where it landed.
  useEffect(() => {
    if (!openKey) return undefined
    const onKey = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      const focused = document.activeElement
      const lost = !focused || focused === document.body
      if (!lost && !(detailsRef.current?.contains(focused) || stripRef.current?.contains(focused))) return
      event.preventDefault()
      const anchor = anchorOfRef.current(openKey)
      setOpenKey(null)
      anchor?.focus()
    }
    const onPointer = (event: PointerEvent): void => {
      const target = event.target as Node | null
      if (target && (detailsRef.current?.contains(target) || stripRef.current?.contains(target))) return
      setOpenKey(null)
    }
    // A click in the docked browser lands in its own view and never reaches this document; the window losing focus
    // to it (or to another app) is what tells of it.
    const onBlur = (): void => setOpenKey(null)
    document.addEventListener('keydown', onKey)
    document.addEventListener('pointerdown', onPointer, true)
    window.addEventListener('blur', onBlur)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.removeEventListener('pointerdown', onPointer, true)
      window.removeEventListener('blur', onBlur)
    }
  }, [openKey])

  // Opening the details, or choosing an item from +N (which replaces the list under the focused button), moves the
  // keyboard into them: they are portaled to the end of the page, so Tab from the chip would never reach them.
  const shown = openKey !== null && (dock.takeover || placement !== null)
  useEffect(() => {
    if (!shown) return
    const panel = detailsRef.current
    if (panel && !panel.contains(document.activeElement)) panel.focus({ preventScroll: true })
  }, [shown, openKey])
  // An action whose button goes away (Remove, Dismiss, one of several history entries) leaves focus on the page body.
  useEffect(() => {
    if (!shown) return
    const focused = document.activeElement
    if (!focused || focused === document.body) detailsRef.current?.focus({ preventScroll: true })
  })

  if (!mounted) return null

  const actions = (key: string): StripActions => ({
    meeting: (meeting, action, tabId, role, target) => {
      clearError(key)
      void window.copilotDesktop.meetingAction(meeting.id, action, tabId, role, target).catch(fail(key))
    },
    invite: (meeting, short) => {
      clearError(key)
      void window.copilotDesktop.meetingInvite(meeting.id, guestName.trim(), guestRole.trim() || undefined, short).then(() => {
        setInvited(meeting.id)
        setGuestRole('')
      }, fail(key))
    },
    run: (group, action, seatId) => {
      clearError(key)
      setBusyGroupIds((current) => new Set([...current, group.id]))
      void window.copilotDesktop.tempReviewerAction(group.id, action, seatId, group.round)
        .catch(fail(key))
        .finally(() => setBusyGroupIds((current) => {
          if (!current.has(group.id)) return current
          const next = new Set(current)
          next.delete(group.id)
          return next
        }))
    },
    peek: (tabId) => {
      // Peek hands focus to the reviewer's terminal: the details close without taking it back.
      setOpenKey(null)
      onPeek(tabId)
    },
    openUrl: (url) => { void window.copilotDesktop.openExternalUrl(url).catch(fail(key)) },
    copy: (text) => { void window.copilotDesktop.copyText(text).catch(fail(key)) },
    copyJoin: (meeting, text) => {
      clearError(key)
      const report = fail(key)
      // Say it was copied, and drop the role, only once it was: a failed copy keeps what the person typed.
      void window.copilotDesktop.copyText(text).then(() => {
        setJoinCopied(meeting.id)
        setRoles((previous) => ({ ...previous, [meeting.id]: '' }))
      }, (cause: unknown) => {
        setJoinCopied(null)
        report(cause)
      })
    },
    hide: (items) => {
      clearError(key)
      const request = stripHideRequest(items)
      const removing = items.map((item) => item.key)
      const asked = mountKey
      // A removal that leaves nothing listed but what was removed releases the strip: the person is clicking here, not
      // typing. It is decided when the answer comes, against the list as it is then, so another removal still on its way
      // or refused keeps the strip, its details and its error, and the terminal its size.
      void window.copilotDesktop.hideStripItems(request).then(() => {
        for (const itemKey of removing) removedRef.current.add(itemKey)
        const listed = itemKeysRef.current
        if (mountKeyRef.current === asked && listed.every((itemKey) => removedRef.current.has(itemKey))) {
          setReleased({ mountKey: asked, keys: new Set([...listed, ...removing]) })
        }
      }, fail(key, removing))
    },
  })

  const meetingBody = (item: Extract<StripItem, { kind: 'meeting' }>): ReactNode => <>
    <MeetingDetails ownsReviewers={documentId === undefined || (item.run !== null && item.run.stage !== 'ended')} meeting={item.meeting} meetings={meetings} tabs={tabs} activeTabId={activeTabId} focusedPeekTabId={focusedPeekTabId} now={now}
      toolsUrl={toolsUrl} toolsFallback={toolsFallback} drafts={drafts} actions={actions(item.key)} />
    {item.run && <RunDetails group={item.run} peekTabId={peekTabId} busy={busyGroupIds.has(item.run.id)} actions={actions(item.key)} inMeeting />}
    {item.earlierRuns.map((run) => (
      <p key={run.id} className="meeting-bar-note">Earlier reviewer run: {runStageSummary(run)}{run.notice ? ` · ${run.notice}` : ''}</p>
    ))}
  </>

  // A failed action is told on the chip until it is dismissed, ahead of any other reason (a paused meeting whose
  // "Allow 3 more rounds" failed still says the action failed).
  const chipAttention = (item: StripItem): string | null => errors[item.key] ? 'action failed' : stripAttention(item, now)
  // Each "Clear all" has its own error, about the entries of that request: one on another tab's history neither clears
  // nor replaces it, and it is told only with a history that still lists what it was about.
  const listKey = `${HISTORY_KEY}:${history.map((item) => item.key).join('|')}`
  const listErrorKeys = Object.keys(errors).filter((key) => key.startsWith(`${HISTORY_KEY}:`)
    && (errorAboutRef.current[key] ?? []).some((itemKey) => history.some((item) => item.key === itemKey)))
  const listError = listErrorKeys.length > 0 ? listErrorKeys.map((key) => errors[key]).join(' ') : undefined
  let details: ReactNode = null
  if (openKey === HISTORY_KEY) {
    details = <>
      <DetailsError message={listError} onDismiss={() => { for (const key of listErrorKeys) clearError(key) }} />
      <HistoryDetails items={history} actions={actions(listKey)} actionsOf={(item) => actions(item.key)} onOpen={(item) => setOpenKey(item.key)}
        errorOf={(item) => errors[item.key]} onDismissError={(item) => clearError(item.key)} />
    </>
  } else if (openKey === OVERFLOW_KEY) {
    details = (
      <section className="meeting-strip-section" aria-label="More meetings and reviewers">
        <ul className="meeting-strip-history-list">
          {overflow.map((item) => {
            const attention = chipAttention(item)
            return (
              <li key={item.key}>
                <button type="button" className={`meeting-strip-chip${attention ? ' meeting-strip-chip-attention' : ''}`} onClick={() => setOpenKey(item.key)}>
                  <ChipFace item={item} attention={attention} />
                </button>
              </li>
            )
          })}
        </ul>
      </section>
    )
  } else if (openItem) {
    details = <>
      <DetailsError message={errors[openItem.key]} onDismiss={() => clearError(openItem.key)} />
      {openItem.kind === 'meeting' ? meetingBody(openItem)
        : <RunDetails group={openItem.group} peekTabId={peekTabId} busy={busyGroupIds.has(openItem.group.id)} actions={actions(openItem.key)} />}
    </>
  }

  const attentionCount = (items: readonly StripItem[]): number => items.filter((item) => stripAttention(item, now) !== null || errors[item.key]).length
  const overflowAttention = attentionCount(overflow)
  // A failed action on a finished entry (opened from History) stays told on the history chip and in the live region
  // after its details close, like one on a live chip.
  const historyFailed = history.filter((item) => errors[item.key])
  const historyFailures = historyFailed.length + listErrorKeys.length
  const listAnnouncement = listErrorKeys.length === 0 ? ''
    : listErrorKeys.length === 1 ? 'Clearing the finished list failed.' : `Clearing the finished list failed ${listErrorKeys.length} times.`
  const announcement = [stripAnnouncement([...live, ...historyFailed], now, chipAttention), listAnnouncement]
    .filter(Boolean).join(' ')
  const toggle = (key: string): void => setOpenKey((current) => current === key ? null : key)
  const panel = details && (dock.takeover
    ? <div ref={detailsRef} className="meeting-strip-details meeting-strip-details-inflow" role="dialog" aria-label="Meeting details" tabIndex={-1}>{details}</div>
    : placement && createPortal(
      <div ref={detailsRef} className="meeting-strip-details" role="dialog" aria-label="Meeting details" tabIndex={-1} style={placement}>{details}</div>,
      document.body,
    ))

  return <>
    <div ref={stripRef} className="meeting-strip" role="region" aria-label="Meetings and reviewers">
      <div ref={rowRef} className="meeting-strip-chips">
        {shownLive.map((item) => {
          const attention = chipAttention(item)
          return (
            <button key={item.key} type="button" ref={(element) => { if (element) chipRefs.current.set(item.key, element); else chipRefs.current.delete(item.key) }}
              className={`meeting-strip-chip${attention ? ' meeting-strip-chip-attention' : ''}`} aria-expanded={openKey === item.key} aria-haspopup="dialog"
              title={chipTitle(item, tabs)} onClick={() => toggle(item.key)}>
              <ChipFace item={item} attention={attention} />
            </button>
          )
        })}
        {overflow.length > 0 && (
          <button ref={moreRef} type="button" className={`meeting-strip-chip meeting-strip-more${overflowAttention ? ' meeting-strip-chip-attention' : ''}`}
            aria-expanded={openKey === OVERFLOW_KEY} aria-haspopup="dialog"
            aria-label={`${overflow.length} more meeting${overflow.length === 1 ? '' : 's'} and reviewers${overflowAttention ? `, ${overflowAttention} need${overflowAttention === 1 ? 's' : ''} attention` : ''}`}
            onClick={() => toggle(OVERFLOW_KEY)}>+{overflow.length}{overflowAttention ? <span className="meeting-strip-chip-reason"> !</span> : null}</button>
        )}
        {live.length === 0 && history.length === 0 && <span className="meeting-strip-empty">No meetings or reviewers</span>}
      </div>
      {history.length > 0 && (
        <button ref={historyRef} type="button" className={`meeting-strip-chip meeting-strip-history${historyFailures ? ' meeting-strip-chip-attention' : ''}`}
          aria-expanded={openKey === HISTORY_KEY} aria-haspopup="dialog"
          aria-label={`${history.length} finished: show or remove${historyFailures ? `, ${historyFailures === 1 ? 'an action' : `${historyFailures} actions`} failed` : ''}`}
          onClick={() => toggle(HISTORY_KEY)}>{history.length} ended{historyFailures ? <span className="meeting-strip-chip-reason"> · action failed</span> : null}</button>
      )}
      <div ref={measureRef} className="meeting-strip-measure" aria-hidden="true">
        {live.map((item) => (
          <span key={item.key} className={`meeting-strip-chip${stripAttention(item, now) || errors[item.key] ? ' meeting-strip-chip-attention' : ''}`}>
            <ChipFace item={item} attention={chipAttention(item)} />
          </span>
        ))}
      </div>
      <div className="visually-hidden" role="status" aria-live="polite">{announcement}</div>
    </div>
    {panel}
  </>
}
