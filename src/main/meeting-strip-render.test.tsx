import assert from 'node:assert/strict'
import test from 'node:test'
import { isValidElement, type JSX, type ReactNode } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { joinRequest, type MeetingView } from './meeting.js'
import { canCopyWslSkills } from './session-tools-policy.js'
import type { DesktopSessionTab, TempReviewerGroupView } from './types.js'
import { HistoryDetails, MeetingDetails, RunDetails, MeetingStrip, chipsThatFit, type StripActions, type StripDrafts } from '../renderer/components/MeetingStrip.js'
import {
  buildStripModel, formatMeetingCost, meetingRoundLabel, stripAnnouncement, stripAttention, stripHideRequest, stripItemLabel, stripMount,
  wslJoinEligible, wslJoinRequest, type StripMountState,
} from '../renderer/meeting-strip-model.js'
import { documentMeeting } from './meeting-windows.js'
import { activeWorkspaceRegularTab, sessionPaneTabs } from '../renderer/peek-state.js'

const drafts: StripDrafts = {
  roles: {}, setRole: () => undefined, inviting: null, setInviting: () => undefined, guestName: 'Claude Code', setGuestName: () => undefined,
  guestRole: '', setGuestRole: () => undefined, invited: null, setInvited: () => undefined, joinCopied: null, setJoinCopied: () => undefined,
}
const actions: StripActions = {
  meeting: () => undefined, invite: () => undefined, run: () => undefined, peek: () => undefined, openUrl: () => undefined, copy: () => undefined, copyJoin: () => undefined, hide: () => undefined,
}

/** The details the strip would offer for each meeting it shows for this tab; '' when it shows none. */
function StripMeetings({ meetings, tabs, activeTabId, focusedPeekTabId = null, now = 0 }: {
  meetings: MeetingView[]; tabs: DesktopSessionTab[]; activeTabId: string | null; focusedPeekTabId?: string | null; onError?: unknown; now?: number
}): JSX.Element {
  const model = buildStripModel({ meetings, groups: [], tabs, activeTabId, focusedPeekTabId, peekHostTabId: activeTabId, activeProfileId: null, now })
  return <>{[...model.live, ...model.history].flatMap((item) => item.kind === 'meeting' ? [
    <MeetingDetails key={item.key} meeting={item.meeting} meetings={meetings} tabs={tabs} activeTabId={activeTabId} focusedPeekTabId={focusedPeekTabId}
      now={now} toolsUrl={null} toolsFallback={false} drafts={drafts} actions={actions} />,
  ] : [])}</>
}

function tab(id: string, title: string, extra: Partial<DesktopSessionTab> = {}): DesktopSessionTab {
  return {
    id, title, workspaceProfileId: 'p', lastSessionId: null, status: 'running', activity: 'idle', processId: 1, cliVersion: '1.0.103',
    sessionPermissionPreset: 'read-only', sessionPermissionMode: null, permissionWarning: null, remote: false, lastActivityAt: 0, ...extra,
  }
}

const meeting: MeetingView = {
  id: 'K7QF', hostTabId: 'tab-host', hostTitle: 'host', topic: 'plan', stage: 'reviewing', round: 1, maxRounds: 6, vote: false, discussing: false,
  participants: [{ tabId: 'tab-b', title: 'reviewer', role: 'security reviewer', replied: false }], waitingFor: ['tab-b'], pauseReason: null, outcome: null, folder: 'C:\\m\\K7QF',
  cost: { aiCredits: 1.2345, premiumRequests: 0 },
}

test('a paused host gets an explicit resume action separate from the round limit decision', () => {
  const render = (pauseReason: MeetingView['pauseReason']): string => renderToStaticMarkup(
    <StripMeetings meetings={[{ ...meeting, stage: 'paused', pauseReason }]} tabs={[tab('tab-host', 'host')]} activeTabId="tab-host" />,
  )
  assert.match(render('host-silent'), />Resume meeting</)
  assert.match(render(null), />Resume meeting</)
  assert.doesNotMatch(render('host-silent'), />Remind the host</)
  assert.match(render('round-limit'), />Allow 3 more rounds</)
})

test('co-work can show a blocked host and a manual reminder while it stays active', () => {
  const tabs = [tab('tab-host', 'host'), tab('tab-b', 'attendee')]
  const blocked: MeetingView = { ...meeting, coWork: true, stage: 'host', hostBlock: 'model' }
  const render = (view: MeetingView): string => renderToStaticMarkup(
    <StripMeetings meetings={[view]} tabs={tabs} activeTabId="tab-host" onError={() => undefined} />,
  )
  assert.match(render(blocked), /Waiting for the host.*model retries exhausted/)
  assert.match(render(blocked), />Remind the host</)
  assert.match(render(blocked), />Stop meeting</)
  assert.doesNotMatch(render({ ...blocked, hostBlock: 'delivery' }), />Remind the host</)
})

test('Add session lists only sessions whose CLI is running and that are in no meeting', () => {
  const tabs = [
    tab('tab-host', 'host'), tab('tab-b', 'reviewer'),
    tab('tab-ready', 'ready reviewer'),
    tab('tab-approval', 'waiting for approval', { status: 'approval-needed' }),
    tab('tab-dormant', 'not running', { status: 'dormant', processId: null }),
    tab('tab-stopped', 'stopped session', { status: 'completed', processId: null }),
    tab('tab-remote', 'remote session', { remote: true }),
  ]
  const html = renderToStaticMarkup(<StripMeetings meetings={[meeting]} tabs={tabs} activeTabId="tab-host" onError={() => undefined} />)
  const options = [...html.matchAll(/<option value="([^"]*)">([^<]*)<\/option>/g)].map((match) => match[1])
  assert.deepEqual(options, ['tab-ready', 'tab-approval'], 'the "Add session…" placeholder is rendered as selected and not counted')
  assert.match(html, /Host · round 1 of 6 · Reviewing · waiting for reviewer · reviewers: reviewer \(security reviewer\) · 1\.23 AI credits used/)
  assert.match(html, /placeholder="Role \(optional\)"/)
})

const wslTab = (id: string, extra: Partial<DesktopSessionTab> = {}): DesktopSessionTab =>
  tab(id, 'linux session', { wslDistro: 'Rocky10', sessionPermissionPreset: 'default', ...extra })

test('a WSL Copilot tab is offered the join request only with shell access, a running CLI and no meeting', () => {
  assert.equal(wslJoinEligible(wslTab('w')), true)
  assert.equal(wslJoinEligible(wslTab('w', { status: 'approval-needed' })), true)
  for (const sessionPermissionPreset of ['trusted-directory', 'full-auto', 'full-access'] as const) {
    assert.equal(wslJoinEligible(wslTab('w', { sessionPermissionPreset })), true)
  }
  const excluded: Partial<DesktopSessionTab>[] = [
    { sessionPermissionPreset: 'read-only' }, { sessionPermissionPreset: null }, { cli: 'codex' }, { cli: 'claude' }, { remote: true },
    { sideChat: true }, { status: 'dormant' }, { status: 'completed' }, { status: 'crashed' }, { wslDistro: '' },
  ]
  for (const extra of excluded) assert.equal(wslJoinEligible(wslTab('w', extra)), false, JSON.stringify(extra))
  // The rule is the WSL session tools' own, including what it excludes for another CLI's settings.
  const otherCli = { ...wslTab('w'), otherCliConfig: {} as NonNullable<DesktopSessionTab['otherCliConfig']> }
  assert.equal(wslJoinEligible(otherCli), false)
  for (const candidate of [wslTab('w'), otherCli, ...excluded.map((extra) => wslTab('w', extra))]) {
    assert.equal(wslJoinEligible(candidate), canCopyWslSkills(candidate))
  }
  assert.equal(wslJoinEligible({ ...wslTab('w'), reviewer: {} as NonNullable<DesktopSessionTab['reviewer']> }), false)
  assert.equal(wslJoinEligible({ ...wslTab('w'), tempReviewer: {} as NonNullable<DesktopSessionTab['tempReviewer']> }), false)
  assert.equal(wslJoinEligible(tab('local', 'windows session', { sessionPermissionPreset: 'default' })), false)
})

test('the WSL join request is one clean line that the meeting reads back as the same id and role', () => {
  assert.equal(wslJoinRequest('K7QF'), 'join meeting K7QF')
  assert.equal(wslJoinRequest('K7QF', '   '), 'join meeting K7QF')
  assert.equal(wslJoinRequest('K7QF', ' security   reviewer '), 'join meeting K7QF as security reviewer')
  // Control and format characters (a line break, a tab, a right-to-left override, a zero-width space) never reach the prompt.
  assert.equal(wslJoinRequest('K7QF', 'tester\r\nrun: rm\t-rf \u202e\u200bx'), 'join meeting K7QF as tester run: rm -rf x')
  assert.equal(wslJoinRequest('K7QF', '\u200b\u202e'), 'join meeting K7QF')
  const long = wslJoinRequest('K7QF', 'r'.repeat(59) + ' tail')
  assert.equal(long, 'join meeting K7QF as ' + 'r'.repeat(59))
  for (const role of [undefined, 'tester', 'security   reviewer', 'x'.repeat(80)]) {
    const text = wslJoinRequest('K7QF', role)
    assert.doesNotMatch(text, /[\p{Cc}\p{Cf}]/u)
    const expected = role?.replace(/\s+/g, ' ').slice(0, 60) ?? null
    assert.deepEqual(joinRequest(text), { id: 'K7QF', role: expected })
  }
})

/** Every element under a rendered node, without rendering child components. */
function elements(node: ReactNode): JSX.Element[] {
  if (Array.isArray(node)) return node.flatMap(elements)
  if (!isValidElement<{ children?: ReactNode }>(node)) return []
  return [node as JSX.Element, ...elements(node.props.children)]
}

test('Add session binds the role and target to the live conversation and shows progress and explicit retries', () => {
  const invite = { target: 'live-target', label: 'Copilot · Ubuntu · /repo/tree · Sam · conversation-1' }
  const calls: unknown[][] = []
  const view = { ...meeting, canInviteWsl: true }
  const tree = (current: MeetingView, activeTabId: string | null = 'tab-host') => MeetingDetails({
    meeting: current, meetings: [current], tabs: [wslTab('tab-wsl', { wslInvite: invite })],
    activeTabId, focusedPeekTabId: null, now: 0, toolsUrl: null, toolsFallback: false,
    drafts: { ...drafts, roles: { K7QF: ' tester ' } },
    actions: { ...actions, meeting: (_meeting, ...args) => calls.push(args) },
  })
  const menu = tree(view)
  assert.match(renderToStaticMarkup(menu), /Copilot · Ubuntu · \/repo\/tree · Sam · conversation-1/)
  const select = elements(menu).find(item => item.type === 'select')!
  select.props.onChange({ target: { value: 'stale-target' } })
  select.props.onChange({ target: { value: invite.target } })
  assert.deepEqual(calls, [['invite-wsl', 'tab-wsl', 'tester', invite.target]])
  assert.doesNotMatch(renderToStaticMarkup(tree(view, 'tab-b')), /Add session/)
  assert.doesNotMatch(renderToStaticMarkup(tree({ ...view, canInviteWsl: false })), /Add session/)
  const outside = { ...view, hostTabId: 'guest:outside', hostGuest: { lastSeenAt: 0, waiting: true, holding: false, reviewPending: false } }
  const tabs = [tab('tab-host', 'host'), tab('tab-b', 'participant')]
  const render = (host: MeetingView, documentId: string | null, groups: TempReviewerGroupView[] = []) =>
    renderToStaticMarkup(tree(documentMeeting(host, tabs, groups, documentId), documentId))
  assert.match(render(outside, null), /live-target/)
  assert.doesNotMatch(render(outside, 'tab-b'), /live-target/)
  assert.doesNotMatch(render(outside, 'tab-host', [run('review')]), /live-target/)
  assert.match(render({ ...outside, hostDesktopTabId: 'tab-host' }, 'tab-host'), /live-target/)
  const reservation = { ...invite, tabId: 'tab-wsl', role: 'reviewer', state: 'waiting' as const }
  const waiting = renderToStaticMarkup(tree({ ...view, wslInvitations: [reservation] }))
  assert.match(waiting, /Waiting for the session to join/)
  assert.doesNotMatch(waiting, /Add session|Retry invitation|Copy WSL/)
  const declined = tree({ ...view, wslInvitations: [{ ...reservation, state: 'declined' }] })
  assert.match(renderToStaticMarkup(declined), /Invitation declined/)
  const retry = elements(declined).find(item => item.props.children === 'Retry invitation')!
  retry.props.onClick()
  assert.deepEqual(calls.at(-1), ['invite-wsl', 'tab-wsl', 'reviewer', invite.target])
  const replaced = tree({ ...view, wslInvitations: [{ ...reservation, state: 'disconnected', target: 'old' }] })
  assert.match(renderToStaticMarkup(replaced), /Session disconnected/)
  assert.doesNotMatch(renderToStaticMarkup(replaced), /Retry invitation/)
})

test('Add session offers the WSL Claude Code, Codex and Antigravity launches that Desktop published, and says what the person has to do', () => {
  const invite = { target: 'launch-target', label: 'Claude Code · Ubuntu · /repo · Sam · started as conversation-1' }
  const calls: unknown[][] = []
  const view = { ...meeting, canInviteWsl: true }
  // These launches have no Copilot permission preset. Only main knows whether one can be invited.
  const claude = (extra: Partial<DesktopSessionTab> = {}) => tab('tab-claude', 'Claude', { wslDistro: 'Ubuntu', cli: 'claude', sessionPermissionPreset: null, ...extra })
  const tree = (current: MeetingView, tabs: DesktopSessionTab[]) => MeetingDetails({
    meeting: current, meetings: [current], tabs, activeTabId: 'tab-host', focusedPeekTabId: null, now: 0, toolsUrl: null, toolsFallback: false,
    drafts, actions: { ...actions, meeting: (_meeting, ...args) => calls.push(args) },
  })
  const menu = tree(view, [claude({ wslInvite: invite })])
  const html = renderToStaticMarkup(menu)
  assert.match(html, /<option value="launch-target">Claude Code · Ubuntu · \/repo · Sam · started as conversation-1<\/option>/)
  assert.doesNotMatch(html, /Copy WSL join request/, 'the typed join request is read from Copilot’s log only')
  elements(menu).find(item => item.type === 'select')!.props.onChange({ target: { value: invite.target } })
  assert.deepEqual(calls, [['invite-wsl', 'tab-claude', undefined, invite.target]])
  for (const hidden of [claude(), claude({ wslInvite: invite, status: 'approval-needed' }), claude({ wslInvite: invite, status: 'completed' })]) {
    assert.doesNotMatch(renderToStaticMarkup(tree(view, [hidden])), /launch-target|Add session/)
  }
  for (const cli of ['codex', 'antigravity'] as const) {
    assert.match(renderToStaticMarkup(tree(view, [claude({ cli, wslInvite: invite })])), /<option value="launch-target">/)
  }
  assert.doesNotMatch(renderToStaticMarkup(tree({ ...view, canInviteWsl: false }, [claude({ wslInvite: invite })])), /Add session/)
  const reservation = { ...invite, tabId: 'tab-claude', role: null }
  // The prompt is in the box and the invitation still holds the launch, so the tab is not offered a second time.
  const pasted = renderToStaticMarkup(tree({ ...view, wslInvitations: [{ ...reservation, state: 'pasted' }] }, [claude({ wslInvite: invite })]))
  assert.match(pasted, /started as conversation-1 · Check the prompt in that tab and press Enter\./)
  assert.doesNotMatch(pasted, /Add session|Retry invitation/)
  // These CLIs can ask the person before they run the helper. A Copilot invitation needs no such answer.
  const waiting = (tab: DesktopSessionTab) => renderToStaticMarkup(tree({ ...view, wslInvitations: [{ ...reservation, state: 'waiting' }] }, [tab]))
  assert.match(waiting(claude({ wslInvite: invite })), /Waiting for the session to join\. If it asks to run the meeting helper, answer in that tab\./)
  assert.doesNotMatch(waiting(tab('tab-claude', 'Copilot', { wslDistro: 'Ubuntu', wslInvite: invite })), /answer in that tab/)
  const refused = tree({ ...view, wslInvitations: [{ ...reservation, state: 'refused' }] }, [claude({ wslInvite: invite })])
  assert.match(renderToStaticMarkup(refused), /Not sent: the session was busy, its prompt was not empty, or it could not be verified\. Retry when it is idle\./)
  elements(refused).find(item => item.props.children === 'Retry invitation')!.props.onClick()
  assert.deepEqual(calls.at(-1), ['invite-wsl', 'tab-claude', undefined, invite.target])
})

test('Copy WSL join request shows for an eligible WSL tab, copies only text, and never joins for the tab', () => {
  const render = (tabs: DesktopSessionTab[], view: MeetingView = meeting, state: Partial<StripDrafts> = {}): string => renderToStaticMarkup(
    <MeetingDetails meeting={view} meetings={[view]} tabs={tabs} activeTabId="tab-host" focusedPeekTabId={null}
      now={0} toolsUrl={null} toolsFallback={false} drafts={{ ...drafts, ...state }} actions={actions} />,
  )
  const hosts = [tab('tab-host', 'host'), tab('tab-b', 'reviewer')]
  const withWsl = render([...hosts, wslTab('tab-wsl')])
  assert.match(withWsl, />Copy WSL join request</)
  // No Windows session can be added here, so the role field is for the copied request alone, and WSL is not in the list.
  assert.match(withWsl, /placeholder="Role \(optional\)"/)
  assert.doesNotMatch(withWsl, /Add session…/)
  assert.doesNotMatch(withWsl, /Join request copied/)
  assert.doesNotMatch(render(hosts), /Copy WSL join request|placeholder="Role \(optional\)"/)
  assert.doesNotMatch(render([...hosts, wslTab('tab-wsl', { sessionPermissionPreset: 'read-only' })]), /Copy WSL join request/)
  assert.doesNotMatch(render([...hosts, wslTab('tab-wsl', { cli: 'codex' })]), /Copy WSL join request/)
  assert.doesNotMatch(render([...hosts, wslTab('tab-wsl')], { ...meeting, stage: 'closed', outcome: 'agreed' }), /Copy WSL join request|Join request copied/)
  // A WSL guest in this meeting, or hosting another open one, is already in a meeting.
  const joined: MeetingView = { ...meeting, participants: [...meeting.participants, { tabId: 'guest-1', desktopTabId: 'tab-wsl', title: 'WSL · linux session', role: null, replied: false, guest: { lastSeenAt: 0, waiting: true, holding: false, reviewPending: false } }] }
  assert.doesNotMatch(render([...hosts, wslTab('tab-wsl')], joined), /Copy WSL join request/)
  // Once it has joined, a note about the request copied for it would have nothing left to dismiss it.
  assert.doesNotMatch(render([...hosts, wslTab('tab-wsl')], joined, { joinCopied: 'K7QF' }), /Join request copied/)
  assert.doesNotMatch(render(hosts, meeting, { joinCopied: 'K7QF' }), /Join request copied/)
  assert.match(render([...hosts, wslTab('tab-wsl'), tab('tab-ready', 'ready reviewer')]), /Add session….*Copy WSL join request/s)
  assert.match(render([...hosts, wslTab('tab-wsl')], meeting, { joinCopied: 'K7QF' }),
    /role="status">Join request copied\. Paste it into the WSL Copilot tab and send it\.</)
  assert.doesNotMatch(render([...hosts, wslTab('tab-wsl')], meeting, { joinCopied: 'OTHR' }), /Join request copied/)

  const calls: string[] = []
  const spy: StripActions = {
    meeting: (_meeting, action) => { calls.push('meeting:' + action) }, invite: () => { calls.push('invite') }, run: () => { calls.push('run') },
    peek: () => { calls.push('peek') }, openUrl: () => { calls.push('openUrl') }, copy: () => { calls.push('copy') },
    copyJoin: (view, text) => { calls.push('copyJoin:' + view.id + ':' + text) }, hide: () => { calls.push('hide') },
  }
  const cleared: (string | null)[] = []
  const tree = MeetingDetails({
    meeting, meetings: [meeting], tabs: [...hosts, wslTab('tab-wsl')], activeTabId: 'tab-host', focusedPeekTabId: null, now: 0, toolsUrl: null,
    toolsFallback: false, actions: spy,
    drafts: { ...drafts, roles: { K7QF: ' tester ' }, joinCopied: 'K7QF', setJoinCopied: (id) => { cleared.push(id) } },
  })
  const all = elements(tree)
  const button = all.find((element) => element.type === 'button' && element.props.children === 'Copy WSL join request')
  assert.ok(button)
  button.props.onClick()
  assert.deepEqual(calls, ['copyJoin:K7QF:join meeting K7QF as tester'])
  // Editing the role withdraws the note about the request copied before it.
  const role = all.find((element) => element.type === 'input' && element.props.placeholder === 'Role (optional)')
  assert.ok(role)
  role.props.onChange({ target: { value: 'reviewer' } })
  assert.deepEqual(cleared, [null])
})

test('outside agents are listed with Remove, a quiet one says since when, and invitations not yet used can be cancelled', () => {
  const now = Date.UTC(2026, 9, 28, 12, 0)
  const withGuests: MeetingView = {
    ...meeting,
    participants: [
      ...meeting.participants,
      { tabId: 'guest:0123456789abcdef', title: 'Claude Code (guest)', role: 'performance', replied: false, guest: { lastSeenAt: now - 30_000, waiting: false, holding: false, reviewPending: false } },
      { tabId: 'guest:fedcba9876543210', title: 'Codex (guest)', role: null, replied: false, guest: { lastSeenAt: now - 10 * 60_000, waiting: false, holding: false, reviewPending: false } },
    ],
    waitingFor: ['tab-b', 'guest:0123456789abcdef'],
    invited: [{ id: 'guest:1111111111111111', name: 'Gemini', role: 'security' }],
  }
  const html = renderToStaticMarkup(<StripMeetings meetings={[withGuests]} tabs={[tab('tab-host', 'host'), tab('tab-b', 'reviewer')]} activeTabId="tab-host" onError={() => undefined} now={now} />)
  assert.match(html, /waiting for reviewer, Claude Code \(guest\) · reviewers: reviewer \(security reviewer\), Claude Code \(guest\) \(performance\), Codex \(guest\)/, 'a guest is named by its seat, not as a closed session')
  assert.match(html, /AI credits used \(Copilot sessions only\)/)
  assert.match(html, /<li>Claude Code \(guest\) \(performance\)<button[^>]*>Remove<\/button><\/li>/, 'a guest that polls is not flagged')
  assert.match(html, /<li>Codex \(guest\)<span class="meeting-bar-quiet"> · no contact since [^<]+<\/span><button[^>]*>Remove<\/button><\/li>/)
  assert.match(html, /Gemini \(security\) · invited, not connected yet<button[^>]*>Cancel<\/button>/)
  assert.match(html, />Invite outside agent…<\/button>/)
  const managed = { ...withGuests, reviewerGuestIds: ['guest:0123456789abcdef', 'guest:1111111111111111'] }
  const participant = renderToStaticMarkup(<MeetingDetails ownsReviewers={false} meeting={managed} meetings={[managed]} tabs={[]}
    activeTabId="tab-b" focusedPeekTabId={null} now={now} toolsUrl={null} toolsFallback={false} drafts={drafts} actions={actions} />)
  assert.equal(participant.match(/>Remove<\/button>/g)?.length, 1, 'only the independent guest has a Remove button')
  assert.doesNotMatch(participant, />Cancel<\/button>/)
})

test('a woken hidden reviewer and a polling peer show delivery details without a stall warning', () => {
  const now = Date.UTC(2026, 9, 28, 12, 0)
  const lastSeenAt = now - 8 * 60_000
  const review: MeetingView = {
    ...meeting, waitingFor: ['guest:1111111111111111'],
    participants: [
      { tabId: 'guest:1111111111111111', title: 'Claude Code (guest)', role: null, replied: false,
        guest: { lastSeenAt, waiting: false, holding: true, reviewPending: true, wokenAt: now - 4 * 60_000 } },
      { tabId: 'guest:2222222222222222', title: 'Codex CLI (guest)', role: null, replied: true,
        guest: { lastSeenAt, waiting: true, holding: false, reviewPending: false } },
    ],
  }
  const model = buildStripModel(context([review], [], { now }))
  assert.equal(stripAttention(model.live[0]!, now), null)
  assert.equal(stripAnnouncement(model.live, now), '')
  const html = renderToStaticMarkup(<StripMeetings meetings={[review]} tabs={[tab('tab-host', 'host')]} activeTabId="tab-host" now={now} />)
  assert.match(html, /Claude Code \(guest\)<span class="meeting-bar-quiet"> · last contact [^<]+, message delivered/)
  assert.doesNotMatch(html, /no contact since/)
})

test('a quiet guest is told apart by what it holds, an open wait is not quiet, and an outside host is listed too', () => {
  const now = Date.UTC(2026, 9, 28, 12, 0)
  const quiet = now - 10 * 60_000
  const hosted: MeetingView = {
    ...meeting, hostTabId: 'guest:0123456789abcdef', hostTitle: 'Codex (guest)', hostGuest: { lastSeenAt: quiet, waiting: false, holding: false, reviewPending: false }, stage: 'host', waitingFor: [],
    participants: [
      { tabId: 'guest:1111111111111111', title: 'Holding (guest)', role: null, replied: false, guest: { lastSeenAt: quiet, waiting: false, holding: true, reviewPending: false } },
      { tabId: 'guest:2222222222222222', title: 'Waiting (guest)', role: null, replied: false, guest: { lastSeenAt: quiet, waiting: true, holding: false, reviewPending: false } },
    ],
  }
  const html = renderToStaticMarkup(<StripMeetings meetings={[hosted]} tabs={[tab('tab-a', 'some session')]} activeTabId="tab-a" onError={() => undefined} now={now} />)
  assert.match(html, /Hosted by Codex \(guest\) · round 1 of 6 · Waiting for the host&#x27;s answer/, 'the details do not claim the host is doing anything')
  assert.match(html, /<li>Codex \(guest\) · host<span class="meeting-bar-quiet"> · no contact since [^<]+<\/span><\/li>/, 'no Remove: a host is not a reviewer')
  assert.match(html, /<li>Holding \(guest\)<span class="meeting-bar-quiet"> · last contact [^<]+, message delivered<\/span><button/)
  assert.match(html, /<li>Waiting \(guest\)<button/)
})

test('a message that cannot be typed says so in the meeting details, naming the session and why', () => {
  const stuck: MeetingView = { ...meeting, undelivered: [{ tabId: 'tab-b', reason: 'Its prompt box may hold text.', since: 1, hasAnswer: false }] }
  const html = renderToStaticMarkup(<StripMeetings meetings={[stuck]} tabs={[tab('tab-host', 'host'), tab('tab-b', 'reviewer')]} activeTabId="tab-host" onError={() => undefined} />)
  assert.match(html, />Not delivered to reviewer: Its prompt box may hold text\.<\/p>/)
  const answered: MeetingView = { ...meeting, undelivered: [{ tabId: 'tab-b', reason: 'x', since: 1, hasAnswer: true }] }
  assert.match(renderToStaticMarkup(<StripMeetings meetings={[answered]} tabs={[tab('tab-host', 'host'), tab('tab-b', 'reviewer')]} activeTabId="tab-host" onError={() => undefined} />), />Send its last answer as the reply<\/button>/)
  assert.doesNotMatch(html, /Send its last answer/, 'nothing to hand in yet')
  const fine = renderToStaticMarkup(<StripMeetings meetings={[meeting]} tabs={[tab('tab-host', 'host'), tab('tab-b', 'reviewer')]} activeTabId="tab-host" onError={() => undefined} />)
  assert.doesNotMatch(fine, /Not delivered/)
})

test('the meeting cost reads as AI credits, with premium requests only when there are any', () => {
  assert.equal(formatMeetingCost({ aiCredits: 0, premiumRequests: 0 }), '0.00 AI credits used')
  assert.equal(formatMeetingCost({ aiCredits: 0.004, premiumRequests: 0 }), '<0.01 AI credits used')
  assert.equal(formatMeetingCost({ aiCredits: 12.345, premiumRequests: 1 }), '12.35 AI credits used · 1 premium request')
  assert.equal(formatMeetingCost({ aiCredits: 2, premiumRequests: 3 }), '2.00 AI credits used · 3 premium requests')
})

test('a meeting an outside agent hosts shows above any tab until a Copilot session joins it', () => {
  const hosted: MeetingView = {
    ...meeting, hostTabId: 'guest:0123456789abcdef', hostTitle: 'Claude Code (guest)', stage: 'waiting', participants: [], waitingFor: [],
  }
  const html = renderToStaticMarkup(<StripMeetings meetings={[hosted]} tabs={[tab('tab-a', 'some session')]} activeTabId="tab-a" onError={() => undefined} />)
  assert.match(html, /Hosted by Claude Code \(guest\) · round 1 of 6 · Waiting for someone to join/)
  assert.match(html, /<option value="tab-a">some session<\/option>/, 'the person adds Copilot sessions from it')
  const joined: MeetingView = { ...hosted, participants: [{ tabId: 'tab-b', title: 'reviewer', role: null, replied: false }] }
  const elsewhere = renderToStaticMarkup(<StripMeetings meetings={[joined]} tabs={[tab('tab-a', 'some session'), tab('tab-b', 'reviewer')]} activeTabId="tab-a" onError={() => undefined} />)
  assert.equal(elsewhere, '', 'once a session is in it, it shows above that session only')
})

test('switching to an empty workspace hides meeting controls from a retained foreign-workspace activeTabId', () => {
  const tabs = [tab('tab-host', 'host', { workspaceProfileId: 'ws-a' }), tab('tab-b', 'reviewer', { workspaceProfileId: 'ws-a' })]
  const inWorkspaceA = activeWorkspaceRegularTab(tabs, 'tab-host', 'ws-a')?.id ?? null
  assert.equal(inWorkspaceA, 'tab-host')
  const visibleHtml = renderToStaticMarkup(<StripMeetings meetings={[meeting]} tabs={tabs} activeTabId={inWorkspaceA} onError={() => undefined} />)
  assert.match(visibleHtml, /Stop meeting/)

  const inEmptyWorkspaceB = activeWorkspaceRegularTab(tabs, 'tab-host', 'ws-b')?.id ?? null
  assert.equal(inEmptyWorkspaceB, null)
  const hiddenHtml = renderToStaticMarkup(<StripMeetings meetings={[meeting]} tabs={tabs} activeTabId={inEmptyWorkspaceB} onError={() => undefined} />)
  assert.equal(hiddenHtml, '', 'foreign workspace meeting controls are hidden when active workspace has no regular tab')
})

test('a focused temporary Copilot reviewer joined to an outside-hosted meeting shows meeting controls with or without a regular tab', () => {
  const tempReviewerInfo = {
    groupId: '11111111-1111-4111-8111-111111111111',
    hostTabId: null,
    seatId: 'copilot',
    cli: 'copilot' as const,
    prLabel: 'Meeting K7QF',
    prNumber: null,
    repository: 'local',
    prUrl: null,
  }
  const reviewer = tab('tab-rev', 'Meeting Reviewer', {
    workspaceProfileId: 'ws-b',
    tempReviewer: tempReviewerInfo,
  })
  const outsideJoined: MeetingView = {
    ...meeting,
    hostTabId: 'guest:0123456789abcdef',
    hostTitle: 'Claude Code (guest)',
    participants: [{ tabId: 'tab-rev', title: 'Meeting Reviewer', role: 'reviewer', replied: false }],
    waitingFor: ['tab-rev'],
  }

  // Standalone peek in an empty workspace (no regular tab):
  const standaloneHtml = renderToStaticMarkup(
    <StripMeetings meetings={[outsideJoined]} tabs={[reviewer]} activeTabId={null} focusedPeekTabId="tab-rev" onError={() => undefined} />,
  )
  assert.match(standaloneHtml, /Reviewer · round 1 of 6/)
  assert.match(standaloneHtml, />Transcript</)
  assert.match(standaloneHtml, />Stop meeting</)

  // With an unrelated regular tab open in the same workspace while the joined reviewer peek has focus:
  const unrelated = tab('tab-other', 'Other session', { workspaceProfileId: 'ws-b' })
  const withOtherHtml = renderToStaticMarkup(
    <StripMeetings meetings={[outsideJoined]} tabs={[unrelated, reviewer]} activeTabId="tab-other" focusedPeekTabId="tab-rev" onError={() => undefined} />,
  )
  assert.match(withOtherHtml, /Reviewer · round 1 of 6/)
  assert.match(withOtherHtml, />Transcript</)
  assert.match(withOtherHtml, />Stop meeting</)

  // Peeking an unrelated PR reviewer while the active regular tab hosts a meeting keeps the host's meeting visible:
  const host = tab('tab-host', 'host', { workspaceProfileId: 'ws-a' })
  const prReviewer = tab('tab-pr-rev', 'PR Reviewer', { workspaceProfileId: 'ws-a', tempReviewer: tempReviewerInfo })
  const hostWithPrPeekHtml = renderToStaticMarkup(
    <StripMeetings meetings={[meeting]} tabs={[host, prReviewer]} activeTabId="tab-host" focusedPeekTabId="tab-pr-rev" onError={() => undefined} />,
  )
  assert.match(hostWithPrPeekHtml, /Host · round 1 of 6/)
  assert.doesNotMatch(hostWithPrPeekHtml, /<option value="tab-pr-rev">/, 'tempReviewer tabs are not offered in Add session')
})

test('MCP-hosted and MCP-joined Desktop tabs anchor the meeting to their own tab and peeked hidden non-Copilot reviewers show Reviewer', () => {
  const agHost = tab('tab-ag-host', 'Antigravity Host', { cli: 'antigravity', workspaceProfileId: 'ws-a' })
  const claudeRev = tab('tab-claude-rev', 'Claude Desktop', { cli: 'claude', workspaceProfileId: 'ws-a' })
  const unrelated = tab('tab-unrelated', 'Unrelated Copilot', { workspaceProfileId: 'ws-a' })
  const hiddenClaude = tab('tab-hidden-claude', 'Meeting K7QF · Claude Code', {
    cli: 'claude',
    workspaceProfileId: 'ws-a',
    tempReviewer: {
      groupId: '22222222-2222-4222-8222-222222222222',
      hostTabId: 'tab-ag-host',
      seatId: 'claude',
      cli: 'claude',
      prLabel: 'Meeting K7QF',
      prNumber: null,
      repository: 'local',
      prUrl: null,
      meetingId: 'K7QF',
    },
  })
  const mcpHosted: MeetingView = {
    ...meeting,
    hostTabId: 'guest:aaaaaaaaaaaaaaaa',
    hostDesktopTabId: 'tab-ag-host',
    hostTitle: 'Antigravity (guest)',
    hostGuest: { lastSeenAt: 1_000, waiting: true, holding: false, reviewPending: false },
    participants: [
      {
        tabId: 'guest:bbbbbbbbbbbbbbbb',
        desktopTabId: 'tab-claude-rev',
        title: 'Claude Code (guest)',
        role: 'security',
        replied: false,
        guest: { lastSeenAt: 1_000, waiting: true, holding: false, reviewPending: false },
      },
      {
        tabId: 'guest:cccccccccccccccc',
        desktopTabId: 'tab-hidden-claude',
        title: 'Claude Hidden (guest)',
        role: null,
        replied: false,
        guest: { lastSeenAt: 1_000, waiting: true, holding: false, reviewPending: false },
      },
    ],
    waitingFor: ['guest:bbbbbbbbbbbbbbbb'],
  }
  const allTabs = [agHost, claudeRev, unrelated, hiddenClaude]

  // Shows as Host on the hosting Desktop tab:
  const hostHtml = renderToStaticMarkup(
    <StripMeetings meetings={[mcpHosted]} tabs={allTabs} activeTabId="tab-ag-host" onError={() => undefined} now={1_500} />,
  )
  assert.match(hostHtml, /Host · round 1 of 6/)
  assert.match(hostHtml, /<option value="tab-unrelated">Unrelated Copilot<\/option>/)

  // Shows as Reviewer on the foreground Desktop tab that joined via MCP:
  const participantHtml = renderToStaticMarkup(
    <StripMeetings meetings={[mcpHosted]} tabs={allTabs} activeTabId="tab-claude-rev" onError={() => undefined} now={1_500} />,
  )
  assert.match(participantHtml, /Reviewer · round 1 of 6/)

  // Does NOT leak onto an unrelated tab because hostDesktopTabId is a foreground Desktop tab:
  const unrelatedHtml = renderToStaticMarkup(
    <StripMeetings meetings={[mcpHosted]} tabs={allTabs} activeTabId="tab-unrelated" onError={() => undefined} now={1_500} />,
  )
  assert.equal(unrelatedHtml, '')

  // Peeking a hidden non-Copilot reviewer tab linked via desktopTabId renders as Reviewer:
  const peekHiddenHtml = renderToStaticMarkup(
    <StripMeetings meetings={[mcpHosted]} tabs={allTabs} activeTabId="tab-unrelated" focusedPeekTabId="tab-hidden-claude" onError={() => undefined} now={1_500} />,
  )
  assert.match(peekHiddenHtml, /Reviewer · round 1 of 6/)

  // External outside-Desktop host with ONLY hidden tempReviewer participants still shows on foreground tabs when unpeeked:
  const { hostDesktopTabId: _omitted, ...externalBase } = mcpHosted
  const externalWithHiddenOnly: MeetingView = {
    ...externalBase,
    participants: [mcpHosted.participants[1]!],
  }
  const externalUnpeekedHtml = renderToStaticMarkup(
    <StripMeetings meetings={[externalWithHiddenOnly]} tabs={[unrelated, hiddenClaude]} activeTabId="tab-unrelated" onError={() => undefined} now={1_500} />,
  )
  assert.match(externalUnpeekedHtml, /Hosted by Antigravity \(guest\) · round 1 of 6/)
})

test('a round past the limit says so, and is called a close vote only when it is one', () => {
  assert.equal(meetingRoundLabel({ round: 3, maxRounds: 6, vote: false }), 'round 3 of 6')
  assert.equal(meetingRoundLabel({ round: 6, maxRounds: 6, vote: true }), 'round 6 of 6')
  assert.equal(meetingRoundLabel({ round: 7, maxRounds: 6, vote: true }), 'round 7, a close vote past the 6-round limit')
  assert.equal(meetingRoundLabel({ round: 31, maxRounds: 30, vote: false }), 'round 31, past the 30-round limit')
})

const run = (id: string, extra: Partial<TempReviewerGroupView> = {}): TempReviewerGroupView => ({
  id, hostTabId: 'tab-host', profileId: 'p', repository: 'o/r', prLabel: `Meeting ${extra.meetingId ?? 'K7QF'}`, prNumber: null, prUrl: null, round: 0,
  head: 'a'.repeat(40), base: '', stage: 'active', outcome: null, notice: null, meetingId: 'K7QF',
  seats: [{ id: 'claude', label: 'Claude Code', cli: 'claude', tabId: 'tab-rev', verdict: 'reviewing', checkedOut: null, needsAttention: false, error: null, keptCheckoutPath: null }],
  ...extra,
})
const prRun = (id: string, extra: Partial<TempReviewerGroupView> = {}): TempReviewerGroupView => {
  const { meetingId: _meetingId, ...base } = run(id)
  return { ...base, prLabel: 'PR #42', prNumber: 42, prUrl: 'https://github.com/o/r/pull/42', round: 2, base: 'b'.repeat(40), ...extra }
}
const context = (meetings: MeetingView[], groups: TempReviewerGroupView[], extra: Partial<Parameters<typeof buildStripModel>[0]> = {}): Parameters<typeof buildStripModel>[0] => ({
  meetings, groups, tabs: [tab('tab-host', 'host'), tab('tab-b', 'reviewer')], activeTabId: 'tab-host', focusedPeekTabId: null,
  peekHostTabId: 'tab-host', activeProfileId: 'p', now: 0, ...extra,
})

test('documents show their own meetings, runs and terminals independently of the active session and side parent', () => {
  const reviewer = (id: string, hostTabId: string | null) => tab(id, id, {
    tempReviewer: { hostTabId, groupId: id, seatId: 's', cli: 'claude', repository: 'o/r', prLabel: 'PR #1', prNumber: 1, prUrl: null },
  })
  const tabs = [tab('tab-host', 'host'), tab('tab-b', 'reviewer'), tab('side', 'side', { sideChat: true, sideParentTabId: 'tab-host' }),
    reviewer('bound', 'tab-host'), reviewer('unbound', null)]
  const groups = [run('review'), prRun('pr'), prRun('outside', { hostTabId: null }),
    prRun('finished', { hostTabId: 'gone', hostTabClosedAt: 9, stage: 'ended' })]
  const coWork: MeetingView = { ...meeting, id: 'CO42', coWork: true, hostTabId: 'guest:outside', hostDesktopTabId: 'tab-b',
    participants: [{ ...meeting.participants[0]!, tabId: 'guest:side', desktopTabId: 'side' }] }
  const outside = { ...meeting, id: 'OUT1', hostTabId: 'guest:outside', participants: [] }
  const model = (documentId: string | null) => buildStripModel(context([meeting, coWork, outside], groups, { tabs, documentId }))
  const keys = (id: string | null) => model(id).live.map(item => item.key)
  assert.deepEqual(keys('tab-host'), ['meeting:K7QF', 'group:pr'])
  assert.deepEqual(keys('tab-b'), ['meeting:K7QF', 'meeting:CO42'])
  const joined = model('tab-b').live[0]!
  assert.ok(joined.kind === 'meeting' && joined.run === null)
  assert.deepEqual(keys('side'), ['meeting:CO42'])
  assert.deepEqual(keys(null), ['meeting:OUT1', 'group:outside'])
  assert.deepEqual(model(null).history.map(item => item.key), ['group:finished'])
  assert.deepEqual(model('tab-host').history, [])
  const panes = (windowSessionId?: string) => sessionPaneTabs({ tabs, multipleDocuments: true, ...(windowSessionId ? { windowSessionId } : {}) }).map(tab => tab.id)
  assert.deepEqual(panes(), ['tab-host', 'tab-b', 'side', 'unbound'])
  assert.deepEqual(panes('tab-host'), ['tab-host', 'bound'])
  assert.deepEqual(panes('side'), ['side'])
  assert.equal(sessionPaneTabs({ tabs, multipleDocuments: false }), tabs)
})

test('outside meetings keep unbound runs in the launcher, and untagged hosts retain their meeting after reviewers end', () => {
  const outside = { ...meeting, hostTabId: 'guest:outside' }
  const tabs = [tab('tab-host', 'host'), tab('tab-b', 'participant')]
  const unbound = run('outside', { hostTabId: null })
  const show = (documentId: string | null, group: TempReviewerGroupView) => {
    const view = documentMeeting(outside, tabs, [group])
    return buildStripModel(context([view], [group], { tabs, documentId })).live
  }
  const launcher = show(null, unbound)[0]!
  assert.ok(launcher.kind === 'meeting' && launcher.run === unbound)
  const participant = show('tab-b', unbound)[0]!
  assert.ok(participant.kind === 'meeting' && !participant.run)
  assert.deepEqual(show('tab-host', unbound), [])
  const ended = run('last', { stage: 'ended', endedAt: 100 })
  assert.deepEqual(show(null, ended), [])
  const hosted = show('tab-host', ended)[0]!
  assert.ok(hosted.kind === 'meeting' && hosted.meeting.hostDesktopTabId === 'tab-host' && hosted.run === ended)
  assert.equal(documentMeeting({ ...outside, hostDesktopTabId: 'tab-b' }, tabs, [ended]).hostDesktopTabId, 'tab-b')
})

test('a meeting and its hidden reviewers are one chip; the current run is kept and earlier runs fold into its details', () => {
  const earlier = run('r-old', { stage: 'ended', outcome: 'stopped', endedAt: 100 })
  const latestEnded = run('r-ended', { stage: 'ended', outcome: 'stopped', endedAt: 200 })
  const current = run('r-now')
  const model = buildStripModel(context([meeting], [earlier, current, latestEnded]))
  assert.equal(model.live.length, 1)
  const item = model.live[0]!
  assert.equal(item.kind, 'meeting')
  if (item.kind !== 'meeting') return
  assert.equal(item.run?.id, 'r-now', 'the run still going is the meeting\'s run')
  assert.deepEqual(item.earlierRuns.map((group) => group.id), ['r-ended', 'r-old'], 'then the ones that ended last')
  // A meeting whose reviewers were stopped keeps that ended run in its details while it stays open.
  const stoppedOnly = buildStripModel(context([meeting], [latestEnded]))
  assert.equal(stoppedOnly.live[0]?.kind === 'meeting' && stoppedOnly.live[0].run?.id, 'r-ended')
  assert.equal(stoppedOnly.history.length, 0)
})

test('a run whose meeting is not shown keeps its own chip, and workspace runs show with no tab at all', () => {
  const unmatched = run('r-1', { meetingId: 'ZZZZ' })
  const model = buildStripModel(context([], [unmatched]))
  assert.deepEqual(model.live.map((item) => item.key), ['group:r-1'])
  assert.equal(stripItemLabel(model.live[0]!), 'Reviewers · Meeting ZZZZ · 1/1 in')
  const untagged = prRun('pr-1', { hostTabId: null })
  const empty = buildStripModel(context([], [untagged], { activeTabId: null, peekHostTabId: null }))
  assert.deepEqual(empty.live.map((item) => item.key), ['group:pr-1'], 'an untagged run shows in its workspace with no tab open')
  const foreign = buildStripModel(context([], [untagged], { activeTabId: null, peekHostTabId: null, activeProfileId: 'other' }))
  assert.equal(foreign.live.length + foreign.history.length, 0)
})

test('a finished run whose host tab closed shows only in its workspace history', () => {
  const closedHost = prRun('pr-closed', { hostTabId: 'tab-gone', stage: 'ended', outcome: 'approved', endedAt: 5, hostTabClosedAt: 9 })
  const model = buildStripModel(context([], [closedHost], { activeTabId: 'tab-other', peekHostTabId: 'tab-other' }))
  assert.deepEqual(model.history.map((item) => item.key), ['group:pr-closed'])
  assert.equal(model.live.length, 0)
  const elsewhere = buildStripModel(context([], [closedHost], { activeProfileId: 'other', activeTabId: null, peekHostTabId: null }))
  assert.equal(elsewhere.history.length, 0, 'not in another workspace')
  const { hostTabClosedAt: _closed, ...openHost } = closedHost
  const stillOpenHost = buildStripModel(context([], [openHost], { activeTabId: 'tab-other', peekHostTabId: 'tab-other' }))
  assert.equal(stillOpenHost.history.length, 0, 'a run whose host is open shows on that host only')
})

test('what needs the person is written on the chip, and those chips come first', () => {
  const now = Date.UTC(2026, 9, 28, 12, 0)
  const at = (view: MeetingView, groups: TempReviewerGroupView[] = []): string | null => {
    const model = buildStripModel(context([view], groups, { now }))
    return stripAttention(model.live[0]!, now)
  }
  assert.equal(at(meeting), null)
  assert.equal(at({ ...meeting, stage: 'paused', pauseReason: 'round-limit' }), 'paused')
  assert.equal(at({ ...meeting, stage: 'host', hostBlock: 'model' }), 'needs you')
  assert.equal(at({ ...meeting, undelivered: [{ tabId: 'tab-b', reason: 'x', since: 1, hasAnswer: false }] }), 'not delivered')
  assert.equal(at(meeting, [run('r', { awaitingConsent: true })]), 'needs approval')
  const failedSeat = { ...run('r').seats[0]!, id: 'codex', verdict: 'failed' as const, needsAttention: true }
  assert.equal(at(meeting, [run('r', { seats: [...run('r').seats, failedSeat] })]), '1 failed')
  const quiet: MeetingView = { ...meeting, participants: [{ tabId: 'guest:0123456789abcdef', title: 'Codex (guest)', role: null, replied: false, guest: { lastSeenAt: now - 10 * 60_000, waiting: false, holding: false, reviewPending: false } }] }
  assert.equal(at(quiet), 'Codex quiet')
  const guest = quiet.participants[0]!
  const claude = { ...guest, title: 'Claude Code (opus, high effort) (guest)' }
  assert.equal(at({ ...quiet, participants: [claude] }), 'Claude Code… quiet')
  for (const name of ['Dev (Mac)', 'Dev (Win)']) {
    assert.equal(at({ ...quiet, participants: [{ ...guest, title: `${name} (guest)` }] }), `${name} quiet`)
  }
  assert.equal(at({ ...quiet, participants: [{ ...guest, title: 'W'.repeat(40) + ' (guest)' }] }), 'WWWWWWWWWWW… quiet')
  assert.equal(at({ ...meeting, hostGuest: guest.guest! }), 'host quiet')
  assert.equal(at({ ...quiet, hostGuest: guest.guest! }), '2 agents quiet')
  assert.equal(at(quiet, [run('r', { awaitingConsent: true })]), 'needs approval')
  assert.equal(stripAnnouncement(buildStripModel(context([quiet], [], { now })).live, now), 'Meeting K7QF: Codex quiet.')
  assert.equal(stripAttention({ kind: 'run', key: 'group:x', group: prRun('x', { seats: [{ ...failedSeat, verdict: 'timed-out' }] }) }, now), '1 failed')

  const calm: MeetingView = { ...meeting, id: 'AAAA' }
  const paused: MeetingView = { ...meeting, id: 'BBBB', stage: 'paused', pauseReason: 'round-limit' }
  const ordered = buildStripModel(context([calm, paused], [], { now }))
  assert.deepEqual(ordered.live.map((item) => item.key), ['meeting:BBBB', 'meeting:AAAA'])
  assert.equal(stripAnnouncement(ordered.live, now), 'Meeting BBBB: paused.')
  const failedFirst = (item: { key: string }): string | null => item.key === 'meeting:BBBB' ? 'action failed' : null
  assert.equal(stripAnnouncement(ordered.live, now, failedFirst), 'Meeting BBBB: action failed.', 'a failure is announced ahead of the pause')
})

test('chip labels are short: where the meeting or run stands, with the round', () => {
  const label = (view: MeetingView): string => stripItemLabel({ kind: 'meeting', key: 'k', meeting: view, run: null, earlierRuns: [] })
  assert.equal(label(meeting), 'Meeting K7QF · R1/6 · reviewing · 0/1 replied')
  assert.equal(label({ ...meeting, round: 7, maxRounds: 6, vote: true }), 'Meeting K7QF · R7 (past 6) · voting · 0/1 replied')
  assert.equal(label({ ...meeting, coWork: true, stage: 'closed', outcome: 'agreed' }), 'Co-work K7QF · R1/6 · agreed')
  assert.equal(stripItemLabel({ kind: 'run', key: 'k', group: prRun('p') }), 'PR #42 · R2 · 0/1 approved')
  assert.equal(stripItemLabel({ kind: 'run', key: 'k', group: prRun('p', { stage: 'ended', outcome: 'merged' }) }), 'PR #42 · merged')
})

test('chips that do not fit go behind "+N", keeping room for it', () => {
  assert.equal(chipsThatFit([100, 100], 206), 2, 'both fit with the gap')
  assert.equal(chipsThatFit([100, 100, 100], 250), 1, 'room for +N is kept once not all fit')
  assert.equal(chipsThatFit([300], 120), 0, 'a narrow window shows only +N')
  assert.equal(chipsThatFit([], 0), 0)
})

test('removing a history entry takes the meeting with all its finished runs, or the run on its own', () => {
  const closed: MeetingView = { ...meeting, stage: 'closed', outcome: 'agreed' }
  const model = buildStripModel(context([closed], [
    run('r-1', { stage: 'ended', outcome: 'closed', endedAt: 2 }), run('r-0', { stage: 'ended', outcome: 'stopped', endedAt: 1 }),
    prRun('pr-1', { stage: 'ended', outcome: 'approved', endedAt: 3 }),
  ]))
  assert.equal(model.history.length, 2, 'one entry for the meeting, not one per run')
  assert.deepEqual(stripHideRequest(model.history), { meetings: ['K7QF'], groups: ['r-1', 'r-0', 'pr-1'] })
  assert.deepEqual(stripHideRequest([model.history[1]!]), { meetings: [], groups: ['pr-1'] })
})

test('the strip stays for its tab once shown, goes on a switch or when the person clears it, and a peek can show it first', () => {
  const none: StripMountState = { sticky: null, released: null }
  // Nothing yet on this tab: no strip, so no row taken from the terminal.
  assert.deepEqual(stripMount(none, 'p|tab-a', []), { mounted: false, sticky: null, released: null })
  // Its first item (a peeked reviewer's meeting counts) shows it.
  const shown = stripMount(none, 'p|tab-a', ['meeting:K7QF'])
  assert.deepEqual(shown, { mounted: true, sticky: 'p|tab-a', released: null })
  // Everything expires: it stays, empty, so the terminal is not resized at a random moment.
  assert.deepEqual(stripMount({ sticky: shown.sticky, released: null }, 'p|tab-a', []), { mounted: true, sticky: 'p|tab-a', released: null })
  // A switch to a tab with nothing shows no strip, and the empty strip is not waiting on the first tab to come back to.
  const away = stripMount({ sticky: 'p|tab-a', released: null }, 'p|tab-b', [])
  assert.deepEqual(away, { mounted: false, sticky: null, released: null })
  assert.deepEqual(stripMount({ sticky: away.sticky, released: null }, 'p|tab-a', []), { mounted: false, sticky: null, released: null })
  // A switch to a tab with items keeps the strip; the first tab's is not needed then.
  assert.deepEqual(stripMount({ sticky: 'p|tab-a', released: null }, 'p|tab-b', ['group:b']), { mounted: true, sticky: 'p|tab-b', released: null })
})

test('clearing the last of the strip releases it at once, and only that once', () => {
  // Clearing the last of it releases it at once, before the state even catches up.
  const released = { mountKey: 'p|tab-a', keys: new Set(['meeting:K7QF']) }
  const pending = stripMount({ sticky: 'p|tab-a', released }, 'p|tab-a', ['meeting:K7QF'])
  assert.deepEqual(pending, { mounted: false, sticky: null, released }, 'kept while the removed item is still listed')
  // The state catches up: the clear is done, and dropped.
  const done = stripMount({ sticky: pending.sticky, released: pending.released }, 'p|tab-a', [])
  assert.deepEqual(done, { mounted: false, sticky: null, released: null })
  // A later run on the same tab shows the strip, and its expiry keeps it like any other.
  const later = stripMount(done, 'p|tab-a', ['group:later'])
  assert.deepEqual(later, { mounted: true, sticky: 'p|tab-a', released: null })
  assert.deepEqual(stripMount(later, 'p|tab-a', []), { mounted: true, sticky: 'p|tab-a', released: null }, 'an expiry after an earlier clear does not resize')
  // Something new arriving while a clear is pending shows it again, and the clear is dropped.
  assert.deepEqual(stripMount({ sticky: null, released }, 'p|tab-a', ['meeting:K7QF', 'group:new']), { mounted: true, sticky: 'p|tab-a', released: null })
  // A clear on another tab does not apply here.
  assert.deepEqual(stripMount({ sticky: 'p|tab-b', released }, 'p|tab-b', ['meeting:K7QF']), { mounted: true, sticky: 'p|tab-b', released: null })
})

test('the strip renders one line of chips with the history behind one chip, and no details until one is opened', () => {
  const closed: MeetingView = { ...meeting, id: 'DONE', stage: 'closed', outcome: 'agreed' }
  const html = renderToStaticMarkup(
    <MeetingStrip meetings={[meeting, closed]} groups={[run('r-now')]} tabs={[tab('tab-host', 'host'), tab('tab-b', 'reviewer')]} activeTabId="tab-host"
      peekHostTabId="tab-host" peekTabId={null} activeProfileId="p" onPeek={() => undefined} dock={{ takeover: false, sessionColumn: null }} now={0} />,
  )
  assert.match(html, /class="meeting-strip"/)
  assert.match(html, /<span class="meeting-strip-chip-name">Meeting K7QF · R1\/6 · reviewing · 0\/1 replied<\/span>/)
  assert.match(html, /aria-label="1 finished: show or remove"[^>]*>1 ended<\/button>/)
  assert.doesNotMatch(html, /Hidden reviewers for/, 'the reviewers are inside the meeting chip, not a second bar')
  assert.doesNotMatch(html, /meeting-strip-details/, 'details render only when a chip is opened')
  assert.equal(renderToStaticMarkup(
    <MeetingStrip meetings={[]} groups={[]} tabs={[]} activeTabId="tab-host" peekHostTabId="tab-host" peekTabId={null} activeProfileId="p"
      onPeek={() => undefined} dock={{ takeover: false, sessionColumn: null }} now={0} />,
  ), '', 'nothing to show takes no room')
})

test('history lists each finished item with its transcript or pull request, and removing never reads as un-peeking', () => {
  const closed: MeetingView = { ...meeting, stage: 'closed', outcome: 'agreed' }
  const model = buildStripModel(context([closed], [prRun('pr-1', { stage: 'ended', outcome: 'approved', endedAt: 3 })]))
  const html = renderToStaticMarkup(<HistoryDetails items={model.history} actions={actions} />)
  assert.match(html, /Meeting K7QF<\/span><span class="meeting-strip-history-outcome">Closed: everyone agreed<\/span>/)
  assert.match(html, />Transcript<\/button>/)
  assert.match(html, /title="Open https:\/\/github.com\/o\/r\/pull\/42"[^>]*>Open PR<\/button>/)
  assert.match(html, /aria-label="Remove Meeting K7QF from the strip"/)
  assert.match(html, /aria-label="Remove PR #42 from the strip"/)
  assert.doesNotMatch(html, /aria-label="Hide/, 'Hide already means un-peek')
  assert.match(html, />Clear all<\/button>/)
  assert.doesNotMatch(html, />Details<\/button>/, 'no details offered where they cannot open')
  const withDetails = renderToStaticMarkup(<HistoryDetails items={model.history} actions={actions} onOpen={() => undefined} />)
  assert.match(withDetails, /aria-label="Details of PR #42"[^>]*>Details<\/button>/, 'a finished run keeps its seats and stop reason reachable')
  assert.match(withDetails, /aria-label="Details of Meeting K7QF"[^>]*>Details<\/button>/)
  assert.doesNotMatch(withDetails, /action failed/)
  const flagged = renderToStaticMarkup(<HistoryDetails items={model.history} actions={actions} onOpen={() => undefined}
    errorOf={(item) => item.kind === 'meeting' ? 'The meeting is no longer listed.' : undefined} />)
  assert.equal(flagged.match(/action failed/g)?.length, 1, 'only the entry whose action failed is flagged')
  assert.match(flagged, /Meeting K7QF<\/span>.*action failed.*no longer listed.*Dismiss.*<\/li>.*PR #42/s, 'its error, with Dismiss, is on its own row')
})

test('an interrupted PR review separates the previous verdicts from the next author action', () => {
  const group = prRun('pr', { notice: 'Internal diagnostic', pause: { state: 'conflict', waitingForSeats: false, atLimit: false } })
  const seat = group.seats[0]!
  seat.verdict = 'incomplete'
  seat.explained = true
  group.seats.push({ ...seat, id: 'other', label: 'Second reviewer', verdict: 'approved' })
  const item = { kind: 'run' as const, key: 'group:pr', group }
  const html = () => renderToStaticMarkup(<RunDetails group={group} peekTabId={null} busy={false} actions={actions} />)
  const details = html()
  assert.match(stripItemLabel(item), /paused · merge conflict/)
  assert.doesNotMatch(stripItemLabel(item), /approved|failed/)
  assert.equal(stripAttention(item, 0), null)
  assert.match(details, /Review paused — merge conflict detected/)
  assert.match(details, /Waiting for the author to push a resolution/)
  assert.match(details, /Previous revision.*commented · no verdict.*approved/)
  assert.match(details, /<details[^>]*><summary>Technical details.*Internal diagnostic.*<\/details>/)
  assert.doesNotMatch(details.split('<details')[0]!, /Internal diagnostic|aaaaaaa|no PR post|>Retry<|>Dismiss</)
  assert.match(details, />Stop reviewers</)
  assert.match(details, />Peek</)
  assert.match(details, />Check again</)
  group.pause!.state = 'checking'
  assert.match(html(), /Desktop is checking the updated target/)
  assert.doesNotMatch(html(), /merge conflict/)
  group.pause!.state = 'clean'
  assert.match(html(), /merges cleanly.*fresh round/)
  group.pause!.atLimit = true
  assert.match(html(), /round limit reached.*handoff/)
  assert.doesNotMatch(html(), /controls return|fresh round/)
  seat.verdict = 'reviewing'
  seat.needsAttention = true
  assert.equal(stripAttention(item, 0), 'needs approval')
  assert.match(html(), /needs approval/)
  delete group.pause
  seat.verdict = 'failed'
  assert.equal(stripAttention(item, 0), '1 failed')
  assert.match(html(), />Retry<.*>Dismiss</)
})

test('test evidence is on demand for eligible live and retained PR runs only', () => {
  const details = (group: TempReviewerGroupView) => renderToStaticMarkup(
    <RunDetails group={group} peekTabId={null} busy={false} actions={actions} />,
  )
  assert.match(details(prRun('pr', { hasTestEvidenceSource: true })), /Test evidence/)
  assert.match(details(prRun('pr', { hasTestEvidenceSource: true, stage: 'ended' })), /Test evidence/)
  assert.doesNotMatch(details(run('meeting')), /Test evidence/)
  assert.doesNotMatch(details(prRun('other')), /Test evidence/)
})
