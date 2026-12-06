import { useEffect, useState } from 'react'
import type { JSX } from 'react'
import { guestQuiet, guestStalled, type GuestContact } from '../../main/meeting-contact.js'
import type { MeetingView } from '../../main/meeting.js'
import type { DesktopSessionTab } from '../../main/types.js'

export interface MeetingBarProps {
  meetings: readonly MeetingView[]
  tabs: readonly DesktopSessionTab[]
  activeTabId: string | null
  /** Workspace-scoped focused temporary reviewer peek, if any, so meetings joined by a peeked reviewer stay controllable. */
  focusedPeekTabId?: string | null
  onError(message: string): void
  /** Now, for how long ago a guest last asked for a message; tests fix it, otherwise the bar keeps its own clock. */
  now?: number
  /** Where agents reach the meeting tools over MCP; null when they are not served (the helper still works). */
  toolsUrl?: string | null
  /** The tools are on a fallback port this run, so an agent set up earlier may have a stale address. */
  toolsFallback?: boolean
}

/**
 * A meeting an outside agent hosts, with no foreground Desktop tab in it yet: it belongs to no foreground tab, so its bar
 * shows above every tab until the person adds a session (or hosts/joins from a Desktop tab) or dismisses it.
 */
export function outsideHostedWithoutTabs(meeting: MeetingView, tabs: readonly DesktopSessionTab[] = []): boolean {
  if (!meeting.hostTabId.startsWith('guest:')) return false
  const isForegroundTab = (tabId: string | undefined): boolean => (
    Boolean(tabId && tabs.some((tab) => tab.id === tabId && !tab.tempReviewer && !tab.reviewer))
  )
  if (isForegroundTab(meeting.hostDesktopTabId)) return false
  if (meeting.participants.some((participant) => !participant.guest && (tabs.length === 0 || isForegroundTab(participant.tabId)))) return false
  if (meeting.participants.some((participant) => isForegroundTab(participant.desktopTabId))) return false
  return true
}

/** The command that gives Claude Code the meeting tools, once; other agents take the same URL in their settings. */
export function meetingToolsSetup(url: string): string {
  return `claude mcp add --transport http copilot-meeting ${url}`
}

const OUTCOME: Record<NonNullable<MeetingView['outcome']>, string> = {
  agreed: 'Closed: everyone agreed',
  ended: 'Closed by the host',
  stopped: 'Stopped',
  'host-left': 'Closed: the host session closed',
}

/** A guest that stops polling also stops the state updates that re-render the bar, so the bar ticks on its own. */
const GUEST_CLOCK_MS = 30_000

/** What the desktop knows of a quiet guest, and no more: one holding a message may be working on it, or may have stopped. */
function GuestQuietNote({ contact, now }: { contact: GuestContact; now: number }): JSX.Element | null {
  if (!guestQuiet(contact, now)) return null
  const time = new Date(contact.lastSeenAt!).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
  return <span className="meeting-bar-quiet"> · {guestStalled(contact, now) ? `no contact since ${time}` : `last contact ${time}, message delivered`}</span>
}

/**
 * "round 3 of 6". Past the round limit (a close vote let through by minor-finding deferral, or rounds the person allowed
 * beyond the highest limit) it says so instead of "round 7 of 6", and calls it a close vote only when it is one.
 */
export function meetingRoundLabel(meeting: Pick<MeetingView, 'round' | 'maxRounds' | 'vote'>): string {
  if (meeting.round <= meeting.maxRounds) return `round ${meeting.round} of ${meeting.maxRounds}`
  return `round ${meeting.round}, ${meeting.vote ? 'a close vote ' : ''}past the ${meeting.maxRounds}-round limit`
}

/** Where the meeting stands, in a few words. */
export function meetingStageLabel(meeting: MeetingView, titleOf: (tabId: string) => string): string {
  switch (meeting.stage) {
    case 'waiting': return meeting.participants.length ? 'Waiting for the host' : 'Waiting for someone to join'
    case 'reviewing': {
      const waiting = meeting.waitingFor.map(titleOf)
      const stage = meeting.discussing ? (meeting.coWork ? 'Attendees answering each other' : 'Reviewers answering each other')
        : meeting.vote ? 'Voting' : meeting.coWork ? 'Working' : 'Reviewing'
      return `${stage}${waiting.length ? ` · waiting for ${waiting.join(', ')}` : ''}`
    }
    case 'host': {
      const need = meeting.hostBlock === 'delivery' ? ' · delivery pending'
        : meeting.hostBlock === 'discarded' ? ' · handoff discarded'
        : meeting.hostBlock === 'model' ? ' · model retries exhausted'
        : meeting.hostBlock === 'unanswered' ? ' · automatic reminders exhausted' : ''
      return `Waiting for the host's answer${need}`
    }
    case 'paused': return meeting.pauseReason === 'round-limit' ? `Paused at the ${meeting.maxRounds}-round limit` : 'Paused: the host did not answer'
    case 'closed': return meeting.outcome ? OUTCOME[meeting.outcome] : 'Closed'
  }
}

/**
 * What the meeting's sessions used since they joined: AI credits as the CLI counts them, and premium requests if any. An
 * outside agent's use is billed by its own provider and not known here.
 */
export function formatMeetingCost(cost: MeetingView['cost'], withGuests = false): string {
  const credits = cost.aiCredits > 0 && cost.aiCredits < 0.01 ? '<0.01' : cost.aiCredits.toFixed(2)
  const requests = cost.premiumRequests > 0 ? ` · ${cost.premiumRequests} premium request${cost.premiumRequests === 1 ? '' : 's'}` : ''
  return `${credits} AI credits used${requests}${withGuests ? ' (Copilot sessions only)' : ''}`
}

/**
 * The meetings the active session hosts or takes part in, with the person's controls: add a session, invite an outside
 * agent, remove a guest, open the transcript, let a paused meeting go on, stop it.
 */
export function MeetingBar({ meetings, tabs, activeTabId, focusedPeekTabId = null, onError, now: fixedNow, toolsUrl = null, toolsFallback = false }: MeetingBarProps): JSX.Element | null {
  const [clock, setClock] = useState(() => Date.now())
  const ticking = fixedNow === undefined && meetings.some((meeting) => meeting.stage !== 'closed' && (meeting.hostGuest || meeting.participants.some((participant) => participant.guest)))
  useEffect(() => {
    if (!ticking) return undefined
    setClock(Date.now())
    const timer = setInterval(() => setClock(Date.now()), GUEST_CLOCK_MS)
    return () => clearInterval(timer)
  }, [ticking])
  const now = fixedNow ?? clock
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set())
  // The role the next added session reviews as, per meeting; cleared once it is used.
  const [roles, setRoles] = useState<Readonly<Record<string, string>>>({})
  // The meeting whose invite form is open, what it holds, and what happened to the last invitation.
  const [inviting, setInviting] = useState<string | null>(null)
  const [guestName, setGuestName] = useState('Claude Code')
  const [guestRole, setGuestRole] = useState('')
  const [invited, setInvited] = useState<string | null>(null)
  const contextTabIds = [focusedPeekTabId, activeTabId].filter((id): id is string => Boolean(id))
  if (contextTabIds.length === 0) return null
  const isHostTab = (meeting: MeetingView, tabId: string): boolean => (
    meeting.hostTabId === tabId || meeting.hostDesktopTabId === tabId
  )
  const isParticipantTab = (meeting: MeetingView, tabId: string): boolean => (
    meeting.participants.some((participant) => participant.tabId === tabId || participant.desktopTabId === tabId)
  )
  const shown = meetings.filter((meeting) => !dismissed.has(meeting.id)
    && (contextTabIds.some((id) => isHostTab(meeting, id) || isParticipantTab(meeting, id))
      || outsideHostedWithoutTabs(meeting, tabs)))
  if (!shown.length) return null
  const busy = new Set(meetings.filter((meeting) => meeting.stage !== 'closed')
    .flatMap((meeting) => [
      meeting.hostTabId,
      ...(meeting.hostDesktopTabId ? [meeting.hostDesktopTabId] : []),
      ...meeting.participants.flatMap((participant) => (
        participant.desktopTabId ? [participant.tabId, participant.desktopTabId] : [participant.tabId]
      )),
    ]))
  const act = (meeting: MeetingView, action: 'stop' | 'resume' | 'join' | 'remove' | 'transcript' | 'use-answer', tabId?: string, role?: string): void => {
    void window.copilotDesktop.meetingAction(meeting.id, action, tabId, role).catch((error: unknown) => onError(error instanceof Error ? error.message : String(error)))
  }
  /** `short`: for an agent that already has the meeting tools; the invitation names only them. */
  const invite = (meeting: MeetingView, short = false): void => {
    void window.copilotDesktop.meetingInvite(meeting.id, guestName.trim(), guestRole.trim() || undefined, short).then(() => {
      setInvited(meeting.id)
      setGuestRole('')
    }, (error: unknown) => onError(error instanceof Error ? error.message : String(error)))
  }
  return (
    <div className="meeting-bars">
      {shown.map((meeting) => {
        const open = meeting.stage !== 'closed'
        // A guest is not a tab: its name is the one the meeting knows it by.
        const titleOf = (tabId: string): string => tabs.find((tab) => tab.id === tabId)?.title
          ?? meeting.participants.find((participant) => participant.tabId === tabId)?.title ?? 'a closed session'
        const named = (participant: MeetingView['participants'][number]): string => `${titleOf(participant.tabId)}${participant.role ? ` (${participant.role})` : ''}`
        const guests = meeting.participants.filter((participant) => participant.guest)
        const pending = meeting.invited ?? []
        // Only a session whose CLI is running can take the material; a stopped one has to be resumed first.
        // A tab running another CLI joins as an outside agent, by the meeting's id, not from this list.
        const candidates = tabs.filter((tab) => !tab.remote && !tab.cli && !tab.tempReviewer && !tab.reviewer && !busy.has(tab.id) && (tab.status === 'running' || tab.status === 'approval-needed'))
        const roleFor = (tabId: string | null): 'Host' | 'Reviewer' | 'Attendee' | null => (
          !tabId ? null
            : isHostTab(meeting, tabId) ? 'Host'
            : isParticipantTab(meeting, tabId) ? (meeting.coWork ? 'Attendee' : 'Reviewer')
            : null
        )
        const role = roleFor(focusedPeekTabId) ?? roleFor(activeTabId) ?? `Hosted by ${meeting.hostTitle}`
        return (
          <section key={meeting.id} className={`meeting-bar meeting-bar-${meeting.stage}`} aria-label={`Meeting ${meeting.id}`}>
            <span className="meeting-bar-id">{meeting.coWork ? 'Co-work' : 'Meeting'} {meeting.id}</span>
            <span className="meeting-bar-detail">
              {role} · {meetingRoundLabel(meeting)} · {meetingStageLabel(meeting, titleOf)}
              {meeting.participants.length > 0 && ` · ${meeting.coWork ? 'attendees' : 'reviewers'}: ${meeting.participants.map(named).join(', ')}`}
              {` · ${formatMeetingCost(meeting.cost, guests.length > 0)}`}
            </span>
            {open && candidates.length > 0 && (<>
              <input className="meeting-bar-role" type="text" maxLength={60} placeholder="Role (optional)"
                aria-label={`Role of the next session added to meeting ${meeting.id}`} value={roles[meeting.id] ?? ''}
                onChange={(event) => { const value = event.target.value; setRoles((previous) => ({ ...previous, [meeting.id]: value })) }} />
              <select className="meeting-bar-add" aria-label={`Add a session to meeting ${meeting.id}`} value=""
                onChange={(event) => {
                  if (!event.target.value) return
                  act(meeting, 'join', event.target.value, roles[meeting.id]?.trim() || undefined)
                  setRoles((previous) => ({ ...previous, [meeting.id]: '' }))
                }}>
                <option value="">Add session…</option>
                {candidates.map((tab) => <option key={tab.id} value={tab.id}>{tab.title}</option>)}
              </select>
            </>)}
            {open && (
              <button type="button" className="meeting-bar-button" aria-expanded={inviting === meeting.id}
                onClick={() => { setInviting(inviting === meeting.id ? null : meeting.id); setInvited(null) }}>Invite outside agent…</button>
            )}
            {(meeting.stage === 'paused' || (meeting.stage === 'host' && meeting.hostBlock && meeting.hostBlock !== 'delivery')) && (
              <button type="button" className="meeting-bar-button" onClick={() => act(meeting, 'resume')}>
                {meeting.pauseReason === 'round-limit' ? 'Allow 3 more rounds' : 'Remind the host'}
              </button>
            )}
            <button type="button" className="meeting-bar-button" onClick={() => act(meeting, 'transcript')}>Transcript</button>
            {open
              ? <button type="button" className="meeting-bar-button meeting-bar-stop" onClick={() => act(meeting, 'stop')}>{meeting.stage === 'paused' ? 'End' : 'Stop'}</button>
              : <button type="button" className="icon-button" aria-label={`Dismiss meeting ${meeting.id}`}
                  onClick={() => setDismissed((previous) => new Set([...previous, meeting.id]))}>×</button>}
            {open && meeting.undelivered?.map((delivery) => (
              <span key={delivery.tabId} className="meeting-bar-note meeting-bar-quiet" role="status">
                Not delivered to {titleOf(delivery.tabId)}: {delivery.reason}
                {delivery.hasAnswer && (
                  <>
                    {' '}
                    <button type="button" className="meeting-bar-button" title="If you asked that session yourself, this hands its latest answer to the meeting as its reply"
                      onClick={() => act(meeting, 'use-answer', delivery.tabId)}>Send its last answer as the reply</button>
                  </>
                )}
              </span>
            ))}
            {open && (meeting.hostGuest || guests.length > 0 || pending.length > 0) && (
              <ul className="meeting-bar-guests" aria-label={`Outside agents in meeting ${meeting.id}`}>
                {meeting.hostGuest && <li>{meeting.hostTitle} · host<GuestQuietNote contact={meeting.hostGuest} now={now} /></li>}
                {guests.map((guest) => (
                  <li key={guest.tabId}>
                    {named(guest)}
                    {guest.guest && <GuestQuietNote contact={guest.guest} now={now} />}
                    <button type="button" className="meeting-bar-button" onClick={() => act(meeting, 'remove', guest.tabId)}>Remove</button>
                  </li>
                ))}
                {pending.map((guest) => (
                  <li key={guest.id}>
                    {guest.name}{guest.role ? ` (${guest.role})` : ''} · invited, not connected yet
                    <button type="button" className="meeting-bar-button" onClick={() => act(meeting, 'remove', guest.id)}>Cancel</button>
                  </li>
                ))}
              </ul>
            )}
            {open && inviting === meeting.id && (
              <div className="meeting-bar-invite">
                <input className="meeting-bar-role" type="text" maxLength={40} placeholder="Agent name"
                  aria-label={`Name of the outside agent invited to meeting ${meeting.id}`} value={guestName} onChange={(event) => setGuestName(event.target.value)} />
                <input className="meeting-bar-role" type="text" maxLength={60} placeholder="Role (optional)"
                  aria-label={`Role of the outside agent invited to meeting ${meeting.id}`} value={guestRole} onChange={(event) => setGuestRole(event.target.value)} />
                <button type="button" className="meeting-bar-button" onClick={() => invite(meeting)}>Copy invitation</button>
                {toolsUrl && (
                  <button type="button" className="meeting-bar-button" title="For an agent that already has the copilot-meeting tools: only the steps with them"
                    onClick={() => invite(meeting, true)}>Copy short invitation</button>
                )}
                <span className="meeting-bar-note">
                  {invited === meeting.id
                    ? 'Invitation copied. Paste it into the agent on this computer; unused, it expires in 15 minutes.'
                    : meeting.coWork
                      ? 'The agent’s model provider sees the goal, attached changes and other replies. Give the agent its own workspace and work scope.'
                      : 'The agent\'s own model provider sees the plan, the patch and the other reviews. Run it in a mode that asks before editing files.'}
                </span>
                {toolsUrl && (
                  <span className="meeting-bar-note meeting-bar-tools">
                    An agent with the meeting tools needs no invitation: tell it &ldquo;join meeting {meeting.id}&rdquo;. Add them once:{' '}
                    <code>{meetingToolsSetup(toolsUrl)}</code>{' '}
                    <button type="button" className="meeting-bar-button"
                      onClick={() => { void window.copilotDesktop.copyText(meetingToolsSetup(toolsUrl)).catch((error: unknown) => onError(error instanceof Error ? error.message : String(error))) }}>Copy</button>
                    {' '}Other agents take <code>{toolsUrl}</code> as a streamable HTTP server in their settings.
                    {toolsFallback && ' The usual port was taken, so this run uses another one, which can change when the desktop restarts: give agents set up with an older address this one.'}
                  </span>
                )}
              </div>
            )}
          </section>
        )
      })}
    </div>
  )
}
