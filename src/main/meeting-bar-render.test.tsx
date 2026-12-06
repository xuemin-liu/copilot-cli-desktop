import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { MeetingView } from './meeting.js'
import type { DesktopSessionTab } from './types.js'
import { MeetingBar, formatMeetingCost, meetingRoundLabel } from '../renderer/components/MeetingBar.js'
import { activeWorkspaceRegularTab } from '../renderer/peek-state.js'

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

test('co-work can show a blocked host and a manual reminder while it stays active', () => {
  const tabs = [tab('tab-host', 'host'), tab('tab-b', 'attendee')]
  const blocked: MeetingView = { ...meeting, coWork: true, stage: 'host', hostBlock: 'model' }
  const render = (view: MeetingView): string => renderToStaticMarkup(
    <MeetingBar meetings={[view]} tabs={tabs} activeTabId="tab-host" onError={() => undefined} />,
  )
  assert.match(render(blocked), /Waiting for the host.*model retries exhausted/)
  assert.match(render(blocked), />Remind the host</)
  assert.match(render(blocked), />Stop</)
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
  const html = renderToStaticMarkup(<MeetingBar meetings={[meeting]} tabs={tabs} activeTabId="tab-host" onError={() => undefined} />)
  const options = [...html.matchAll(/<option value="([^"]*)">([^<]*)<\/option>/g)].map((match) => match[1])
  assert.deepEqual(options, ['tab-ready', 'tab-approval'], 'the "Add session…" placeholder is rendered as selected and not counted')
  assert.match(html, /Host · round 1 of 6 · Reviewing · waiting for reviewer · reviewers: reviewer \(security reviewer\) · 1\.23 AI credits used/)
  assert.match(html, /placeholder="Role \(optional\)"/)
})

test('outside agents are listed with Remove, a quiet one says since when, and invitations not yet used can be cancelled', () => {
  const now = Date.UTC(2026, 9, 28, 12, 0)
  const withGuests: MeetingView = {
    ...meeting,
    participants: [
      ...meeting.participants,
      { tabId: 'guest:0123456789abcdef', title: 'Claude Code (guest)', role: 'performance', replied: false, guest: { lastSeenAt: now - 30_000, waiting: false, holding: false } },
      { tabId: 'guest:fedcba9876543210', title: 'Codex (guest)', role: null, replied: false, guest: { lastSeenAt: now - 10 * 60_000, waiting: false, holding: false } },
    ],
    waitingFor: ['tab-b', 'guest:0123456789abcdef'],
    invited: [{ id: 'guest:1111111111111111', name: 'Gemini', role: 'security' }],
  }
  const html = renderToStaticMarkup(<MeetingBar meetings={[withGuests]} tabs={[tab('tab-host', 'host'), tab('tab-b', 'reviewer')]} activeTabId="tab-host" onError={() => undefined} now={now} />)
  assert.match(html, /waiting for reviewer, Claude Code \(guest\) · reviewers: reviewer \(security reviewer\), Claude Code \(guest\) \(performance\), Codex \(guest\)/, 'a guest is named by its seat, not as a closed session')
  assert.match(html, /AI credits used \(Copilot sessions only\)/)
  assert.match(html, /<li>Claude Code \(guest\) \(performance\)<button[^>]*>Remove<\/button><\/li>/, 'a guest that polls is not flagged')
  assert.match(html, /<li>Codex \(guest\)<span class="meeting-bar-quiet"> · no contact since [^<]+<\/span><button[^>]*>Remove<\/button><\/li>/)
  assert.match(html, /Gemini \(security\) · invited, not connected yet<button[^>]*>Cancel<\/button>/)
  assert.match(html, />Invite outside agent…<\/button>/)
})

test('a quiet guest is told apart by what it holds, an open wait is not quiet, and an outside host is listed too', () => {
  const now = Date.UTC(2026, 9, 28, 12, 0)
  const quiet = now - 10 * 60_000
  const hosted: MeetingView = {
    ...meeting, hostTabId: 'guest:0123456789abcdef', hostTitle: 'Codex (guest)', hostGuest: { lastSeenAt: quiet, waiting: false, holding: false }, stage: 'host', waitingFor: [],
    participants: [
      { tabId: 'guest:1111111111111111', title: 'Holding (guest)', role: null, replied: false, guest: { lastSeenAt: quiet, waiting: false, holding: true } },
      { tabId: 'guest:2222222222222222', title: 'Waiting (guest)', role: null, replied: false, guest: { lastSeenAt: quiet, waiting: true, holding: false } },
    ],
  }
  const html = renderToStaticMarkup(<MeetingBar meetings={[hosted]} tabs={[tab('tab-a', 'some session')]} activeTabId="tab-a" onError={() => undefined} now={now} />)
  assert.match(html, /Hosted by Codex \(guest\) · round 1 of 6 · Waiting for the host&#x27;s answer/, 'the bar does not claim the host is doing anything')
  assert.match(html, /<li>Codex \(guest\) · host<span class="meeting-bar-quiet"> · no contact since [^<]+<\/span><\/li>/, 'no Remove: a host is not a reviewer')
  assert.match(html, /<li>Holding \(guest\)<span class="meeting-bar-quiet"> · last contact [^<]+, message delivered<\/span><button/)
  assert.match(html, /<li>Waiting \(guest\)<button/)
})

test('a message that cannot be typed says so on the bar, naming the session and why', () => {
  const stuck: MeetingView = { ...meeting, undelivered: [{ tabId: 'tab-b', reason: 'Its prompt box may hold text.', since: 1, hasAnswer: false }] }
  const html = renderToStaticMarkup(<MeetingBar meetings={[stuck]} tabs={[tab('tab-host', 'host'), tab('tab-b', 'reviewer')]} activeTabId="tab-host" onError={() => undefined} />)
  assert.match(html, /role="status">Not delivered to reviewer: Its prompt box may hold text\.<\/span>/)
  const answered: MeetingView = { ...meeting, undelivered: [{ tabId: 'tab-b', reason: 'x', since: 1, hasAnswer: true }] }
  assert.match(renderToStaticMarkup(<MeetingBar meetings={[answered]} tabs={[tab('tab-host', 'host'), tab('tab-b', 'reviewer')]} activeTabId="tab-host" onError={() => undefined} />), />Send its last answer as the reply<\/button>/)
  assert.doesNotMatch(html, /Send its last answer/, 'nothing to hand in yet')
  const fine = renderToStaticMarkup(<MeetingBar meetings={[meeting]} tabs={[tab('tab-host', 'host'), tab('tab-b', 'reviewer')]} activeTabId="tab-host" onError={() => undefined} />)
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
  const html = renderToStaticMarkup(<MeetingBar meetings={[hosted]} tabs={[tab('tab-a', 'some session')]} activeTabId="tab-a" onError={() => undefined} />)
  assert.match(html, /Hosted by Claude Code \(guest\) · round 1 of 6 · Waiting for someone to join/)
  assert.match(html, /<option value="tab-a">some session<\/option>/, 'the person adds Copilot sessions from it')
  const joined: MeetingView = { ...hosted, participants: [{ tabId: 'tab-b', title: 'reviewer', role: null, replied: false }] }
  const elsewhere = renderToStaticMarkup(<MeetingBar meetings={[joined]} tabs={[tab('tab-a', 'some session'), tab('tab-b', 'reviewer')]} activeTabId="tab-a" onError={() => undefined} />)
  assert.equal(elsewhere, '', 'once a session is in it, it shows above that session only')
})

test('switching to an empty workspace hides meeting controls from a retained foreign-workspace activeTabId', () => {
  const tabs = [tab('tab-host', 'host', { workspaceProfileId: 'ws-a' }), tab('tab-b', 'reviewer', { workspaceProfileId: 'ws-a' })]
  const inWorkspaceA = activeWorkspaceRegularTab(tabs, 'tab-host', 'ws-a')?.id ?? null
  assert.equal(inWorkspaceA, 'tab-host')
  const visibleHtml = renderToStaticMarkup(<MeetingBar meetings={[meeting]} tabs={tabs} activeTabId={inWorkspaceA} onError={() => undefined} />)
  assert.match(visibleHtml, /Stop/)

  const inEmptyWorkspaceB = activeWorkspaceRegularTab(tabs, 'tab-host', 'ws-b')?.id ?? null
  assert.equal(inEmptyWorkspaceB, null)
  const hiddenHtml = renderToStaticMarkup(<MeetingBar meetings={[meeting]} tabs={tabs} activeTabId={inEmptyWorkspaceB} onError={() => undefined} />)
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
    <MeetingBar meetings={[outsideJoined]} tabs={[reviewer]} activeTabId={null} focusedPeekTabId="tab-rev" onError={() => undefined} />,
  )
  assert.match(standaloneHtml, /Reviewer · round 1 of 6/)
  assert.match(standaloneHtml, />Transcript</)
  assert.match(standaloneHtml, />Stop</)

  // With an unrelated regular tab open in the same workspace while the joined reviewer peek has focus:
  const unrelated = tab('tab-other', 'Other session', { workspaceProfileId: 'ws-b' })
  const withOtherHtml = renderToStaticMarkup(
    <MeetingBar meetings={[outsideJoined]} tabs={[unrelated, reviewer]} activeTabId="tab-other" focusedPeekTabId="tab-rev" onError={() => undefined} />,
  )
  assert.match(withOtherHtml, /Reviewer · round 1 of 6/)
  assert.match(withOtherHtml, />Transcript</)
  assert.match(withOtherHtml, />Stop</)

  // Peeking an unrelated PR reviewer while the active regular tab hosts a meeting keeps the host's meeting bar visible:
  const host = tab('tab-host', 'host', { workspaceProfileId: 'ws-a' })
  const prReviewer = tab('tab-pr-rev', 'PR Reviewer', { workspaceProfileId: 'ws-a', tempReviewer: tempReviewerInfo })
  const hostWithPrPeekHtml = renderToStaticMarkup(
    <MeetingBar meetings={[meeting]} tabs={[host, prReviewer]} activeTabId="tab-host" focusedPeekTabId="tab-pr-rev" onError={() => undefined} />,
  )
  assert.match(hostWithPrPeekHtml, /Host · round 1 of 6/)
  assert.doesNotMatch(hostWithPrPeekHtml, /<option value="tab-pr-rev">/, 'tempReviewer tabs are not offered in Add session')
})

test('MCP-hosted and MCP-joined Desktop tabs anchor the meeting bar to their own tab and peeked hidden non-Copilot reviewers show Reviewer', () => {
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
    hostGuest: { lastSeenAt: 1_000, waiting: true, holding: false },
    participants: [
      {
        tabId: 'guest:bbbbbbbbbbbbbbbb',
        desktopTabId: 'tab-claude-rev',
        title: 'Claude Code (guest)',
        role: 'security',
        replied: false,
        guest: { lastSeenAt: 1_000, waiting: true, holding: false },
      },
      {
        tabId: 'guest:cccccccccccccccc',
        desktopTabId: 'tab-hidden-claude',
        title: 'Claude Hidden (guest)',
        role: null,
        replied: false,
        guest: { lastSeenAt: 1_000, waiting: true, holding: false },
      },
    ],
    waitingFor: ['guest:bbbbbbbbbbbbbbbb'],
  }
  const allTabs = [agHost, claudeRev, unrelated, hiddenClaude]

  // Shows as Host on the hosting Desktop tab:
  const hostHtml = renderToStaticMarkup(
    <MeetingBar meetings={[mcpHosted]} tabs={allTabs} activeTabId="tab-ag-host" onError={() => undefined} now={1_500} />,
  )
  assert.match(hostHtml, /Host · round 1 of 6/)
  assert.match(hostHtml, /<option value="tab-unrelated">Unrelated Copilot<\/option>/)

  // Shows as Reviewer on the foreground Desktop tab that joined via MCP:
  const participantHtml = renderToStaticMarkup(
    <MeetingBar meetings={[mcpHosted]} tabs={allTabs} activeTabId="tab-claude-rev" onError={() => undefined} now={1_500} />,
  )
  assert.match(participantHtml, /Reviewer · round 1 of 6/)

  // Does NOT leak onto an unrelated tab because hostDesktopTabId is a foreground Desktop tab:
  const unrelatedHtml = renderToStaticMarkup(
    <MeetingBar meetings={[mcpHosted]} tabs={allTabs} activeTabId="tab-unrelated" onError={() => undefined} now={1_500} />,
  )
  assert.equal(unrelatedHtml, '')

  // Peeking a hidden non-Copilot reviewer tab linked via desktopTabId renders as Reviewer:
  const peekHiddenHtml = renderToStaticMarkup(
    <MeetingBar meetings={[mcpHosted]} tabs={allTabs} activeTabId="tab-unrelated" focusedPeekTabId="tab-hidden-claude" onError={() => undefined} now={1_500} />,
  )
  assert.match(peekHiddenHtml, /Reviewer · round 1 of 6/)

  // External outside-Desktop host with ONLY hidden tempReviewer participants still shows on foreground tabs when unpeeked:
  const { hostDesktopTabId: _omitted, ...externalBase } = mcpHosted
  const externalWithHiddenOnly: MeetingView = {
    ...externalBase,
    participants: [mcpHosted.participants[1]!],
  }
  const externalUnpeekedHtml = renderToStaticMarkup(
    <MeetingBar meetings={[externalWithHiddenOnly]} tabs={[unrelated, hiddenClaude]} activeTabId="tab-unrelated" onError={() => undefined} now={1_500} />,
  )
  assert.match(externalUnpeekedHtml, /Hosted by Antigravity \(guest\) · round 1 of 6/)
})

test('a round past the limit says so, and is called a close vote only when it is one', () => {
  assert.equal(meetingRoundLabel({ round: 3, maxRounds: 6, vote: false }), 'round 3 of 6')
  assert.equal(meetingRoundLabel({ round: 6, maxRounds: 6, vote: true }), 'round 6 of 6')
  assert.equal(meetingRoundLabel({ round: 7, maxRounds: 6, vote: true }), 'round 7, a close vote past the 6-round limit')
  assert.equal(meetingRoundLabel({ round: 31, maxRounds: 30, vote: false }), 'round 31, past the 30-round limit')
})
