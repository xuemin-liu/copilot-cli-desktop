// A review meeting in the real app, across an app restart. Run 1: a host session (full auto, with uncommitted changes) starts
// a meeting through its helper, the person invites an outside agent, and the app quits with the meeting open. Run 2, on the
// same data: the meeting is restored and its host started again; the outside agent (the guest helper, run as another harness
// would run it) joins with its first `next`; a second outside agent is invited and joins through the meeting tools over MCP;
// a read-only session in another project joins because the person typed "join meeting <id> as security reviewer"; the
// desktop delivers the plan and the patch to all three, collects their reviews, hands them to the host (whose helper now
// talks to the new app), runs the vote, and closes the meeting when everyone agrees. Then an outside agent hosts a meeting of
// its own through the tools, with the host project's changes; the person adds the read-only session from the bar, and that
// meeting closes by agreement too.
// Real CLI and real helpers; the loopback mock model plays both sessions (no paid requests).
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { app, BrowserWindow, clipboard } from 'electron'
import { MEETING_REVIEW_MARK } from './meeting-check-model.mjs'

// The meeting strip shows one chip per meeting; its text (guests, roles, cost, outcome) is in the details the chip opens.
// Polled: a first call opens the chip and answers '', a later one reads the open details.
const stripText = (label) => `(() => {
  const chip = [...document.querySelectorAll('.meeting-strip-chip')].find(candidate => candidate.textContent.includes(${JSON.stringify(label)}))
  if (!chip) return ''
  if (chip.getAttribute('aria-expanded') !== 'true') { chip.click(); return '' }
  return document.querySelector('.meeting-strip-details')?.innerText || ''
})()`

const GUEST_REVIEW_MARK = 'guest-review-mark-5150'
const TOOL_REVIEW_MARK = 'tool-review-mark-6261'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(action, label, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) { const result = await action(); if (result) return result; await delay(250) }
  throw new Error(`Timed out: ${label}`)
}

export async function runMeetingCheck() {
  await app.whenReady()
  const phase = process.env.DESKTOP_UI_MEETING_PHASE ?? '1'
  const window = await until(() => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('/index.html')), 'renderer')
  const ui = code => window.webContents.executeJavaScript(code)
  const state = () => ui('window.copilotDesktop.getState()')
  const artifacts = process.env.DESKTOP_UI_CHECK_ARTIFACTS
  await mkdir(artifacts, { recursive: true })
  const screenshot = async name => writeFile(join(artifacts, `${name}.png`), (await window.webContents.capturePage()).toPNG())
  const backlog = tabId => ui(`window.copilotDesktop.getTabBacklog(${JSON.stringify(tabId)})`)
  const type = async (tabId, line) => {
    await ui(`window.copilotDesktop.writeTab(${JSON.stringify(tabId)}, ${JSON.stringify(line)})`)
    await delay(400)
    await ui(`window.copilotDesktop.writeTab(${JSON.stringify(tabId)}, "\\r")`)
  }
  const ready = (tab, label) => until(async () => (await backlog(tab.id)).includes('open sidebar'), `${label} prompt`, 90_000)
  try {
    await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: false }))
    const initial = await until(async () => { const current = await state(); return current.profiles.length === 2 ? current : null }, 'both projects')
    if (phase === '1') await firstRun(initial)
    else await secondRun()
  } catch (error) {
    console.error(`[meeting] run ${phase} failed:`, error)
    await screenshot(`failure-${phase}`).catch(cause => console.error('[meeting] no failure screenshot:', cause))
    const current = await state().catch(() => null)
    console.error('[meeting] meetings', JSON.stringify(current?.meetings ?? null))
    for (const tab of current?.tabs ?? []) {
      const lines = (await backlog(tab.id).catch(() => '')).replace(/\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007]*\u0007/g, '').split(/\r?\n/).map(line => line.trimEnd()).filter(Boolean)
      console.error(`[meeting] ${tab.title} (${tab.status}, session ${tab.lastSessionId}) screen:\n` + lines.slice(-30).join('\n'))
    }
    const appLog = (await readFile(join(app.getPath('userData'), 'logs', 'app.log'), 'utf8').catch(() => '')).split('\n')
    console.error('[meeting] app log tail:\n' + appLog.slice(-25).join('\n'))
    console.error('[meeting] diagnostics:\n' + appLog.filter(line => line.includes('DEBUG')).slice(0, 60).join('\n'))
    throw error
  } finally { app.quit() }

  async function firstRun(initial) {
    const hostProfile = initial.profiles.find(profile => profile.name === 'Meeting host')
    const reviewerProfile = initial.profiles.find(profile => profile.name === 'Meeting reviewer')
    const opened = async (profileId, title) => {
      const before = new Set((await state()).tabs.map(tab => tab.id))
      await ui(`window.copilotDesktop.createTab("new", ${JSON.stringify(profileId)}, ${JSON.stringify(title)})`)
      // By title too: the fresh tab the app opens for an empty workspace can appear after the snapshot above.
      const tab = await until(async () => (await state()).tabs.find(tab => !before.has(tab.id) && tab.title === title), `${title} tab`)
      await ready(tab, title)
      return tab
    }
    const host = await opened(hostProfile.id, 'meeting host')
    const reviewer = await opened(reviewerProfile.id, 'meeting reviewer')
    // The reviewer's session exists in Copilot's store once it has a turn, so the next run can resume it.
    await ui(`window.copilotDesktop.activateTab(${JSON.stringify(reviewer.id)})`)
    await type(reviewer.id, 'Hello')
    await until(async () => (await backlog(reviewer.id)).includes('The saved marker is desktop-side-chat-42.'), 'reviewer answered once')
    await ui(`window.copilotDesktop.activateTab(${JSON.stringify(host.id)})`)

    // Submit the invocation inserted by the Skills picker. The loopback model opens the meeting through the helper.
    assert.deepEqual(await ui(`window.copilotDesktop.insertSkill(${JSON.stringify(host.id)}, 'host-meeting', true)`), { ok: true, text: '/host-meeting ' })
    await type(host.id, 'Host a meeting to review the plan in plan.md and attach the uncommitted changes')
    const opening = await until(async () => (await state()).meetings?.find(meeting => meeting.hostTabId === host.id), 'meeting opened by the host', 90_000)
    assert.match(opening.id, /^[2-9A-HJ-NP-Z]{4}$/)
    assert.equal(opening.stage, 'waiting')
    assert.deepEqual(opening.participants, [], 'attendees join the manual meeting themselves')
    assert.equal((await state()).tempReviewerGroups?.some(group => group.meetingId === opening.id) ?? false, false, 'the manual meeting opens without hidden reviewer seats')
    await until(async () => (await backlog(host.id)).includes(`join meeting ${opening.id}`), 'host shared the meeting ID')
    const folder = opening.folder
    assert.equal((await readFile(join(folder, 'round-1', 'post.md'), 'utf8')).replace(/\r\n/g, '\n'), '# Plan\n\n1. Retry the login.\n2. Clear the token on logout.\n')
    assert.match(await readFile(join(folder, 'round-1', 'changes.patch'), 'utf8'), /\+retry = 3/, 'the host\'s uncommitted change is attached')
    await until(async () => (await backlog(host.id)).includes('Added directory to allowed list'), 'the meeting folder added to the host', 90_000)
    const saved = await until(async () => {
      const value = JSON.parse(await readFile(join(folder, 'meeting.json'), 'utf8').catch(() => 'null'))
      return value?.stage === 'waiting' && value.host.sessionId ? value : null
    }, 'meeting saved with its host\'s session id')
    assert.equal(saved.host.sessionId, (await state()).tabs.find(tab => tab.id === host.id).lastSessionId)
    const historyPath = join(process.env.COPILOT_HOME, 'session-state', saved.host.sessionId, 'events.jsonl')
    const history = await readFile(historyPath, 'utf8')
    const events = history.trim().split('\n').map(line => JSON.parse(line))
    assert.ok(events.some(event => event.type === 'skill.invoked' && event.data?.name === 'host-meeting'), 'Copilot loaded the host-meeting skill')

    // The person invites an outside agent; it is used only after the restart, so the seat must survive it.
    const savedClipboard = await clipboard.readText()
    const invitation = await ui(`window.copilotDesktop.meetingInvite(${JSON.stringify(opening.id)}, 'Script agent', 'performance reviewer')`)
    // Windows hands text back from the clipboard with CRLF line ends.
    const copied = (await clipboard.readText()).replace(/\r\n/g, '\n')
    clipboard.writeText(savedClipboard)
    assert.equal(copied, invitation, 'the invitation is on the clipboard')
    assert.match(invitation, new RegExp(`review meeting ${opening.id} in Copilot CLI Desktop as performance reviewer`))
    const token = /next -Token ([a-f0-9]{64})/.exec(invitation)?.[1]
    assert.ok(token, 'the invitation carries the guest token')
    const guestRoot = join(app.getPath('userData'), 'meeting-guest')
    assert.ok(JSON.parse(await readFile(join(guestRoot, 'endpoint.json'), 'utf8')).port > 0, 'the endpoint file names the port')
    const seats = await until(async () => { const text = await readFile(join(guestRoot, 'seats.json'), 'utf8').catch(() => ''); return text.includes('Script agent') ? text : null }, 'guest seat saved')
    assert.ok(!seats.includes(token), 'no token on disk')
    await until(() => ui(`/Script agent \\(performance reviewer\\) · invited, not connected yet/.test(${stripText(`Meeting ${opening.id}`)})`), 'the meeting details show the invitation')
    await writeFile(join(artifacts, 'guest-invitation.txt'), invitation)
    await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: true, meeting: opening.id }))
    console.log(`[meeting] run 1: meeting ${opening.id} is open with an outside agent invited; quitting with it open`)
  }

  /** An outside agent with the meeting tools: a minimal MCP client, as a harness speaks to the desktop's endpoint. */
  function mcpClient(url) {
    let session = null
    let id = 0
    const post = async (body) => {
      const response = await fetch(url, { method: 'POST', body: JSON.stringify(body),
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(session ? { 'mcp-session-id': session } : {}) } })
      session ??= response.headers.get('mcp-session-id')
      return response.status === 202 ? null : response.json()
    }
    return {
      async initialize() {
        await post({ jsonrpc: '2.0', id: ++id, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'meeting-check', version: '1' } } })
        await post({ jsonrpc: '2.0', method: 'notifications/initialized' })
      },
      async call(name, args) {
        const answer = await post({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params: { name, arguments: args } })
        if (answer.result.isError) throw new Error(`${name}: ${answer.result.content[0].text}`)
        return answer.result.content[0].text
      },
    }
  }

  /** The outside agent: the helper from the invitation, run as another harness would run it. */
  function guestHelper(invitation) {
    const token = /next -Token ([a-f0-9]{64})/.exec(invitation)[1]
    const path = /(?:-File|sh) "([^"]+meeting-guest\.(?:ps1|sh))"/.exec(invitation)[1]
    const [shell, ...shellArgs] = process.platform === 'win32' ? ['powershell.exe', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File'] : ['sh']
    return (...args) => new Promise((resolveRun) => execFile(shell, [...shellArgs, path, ...args, '-Token', token], { encoding: 'utf8', timeout: 120_000 },
      (error, out, err) => resolveRun({ code: error ? Number(error.code ?? 1) : 0, out: out.trim(), err: err.trim() })))
  }

  async function secondRun() {
    const id = process.env.DESKTOP_UI_MEETING_ID
    assert.ok(id, 'the first run named its meeting')
    // Restored with the app: its host is the restored "meeting host" tab, started for the meeting, and gets the folder again.
    const restored = await until(async () => (await state()).meetings?.find(meeting => meeting.id === id), 'meeting restored', 90_000)
    assert.equal(restored.stage, 'waiting')
    const tabs = (await state()).tabs
    const host = tabs.find(tab => tab.title === 'meeting host')
    const reviewer = tabs.find(tab => tab.title === 'meeting reviewer')
    assert.equal(restored.hostTabId, host.id, 'the saved host session was found among the restored tabs')
    await until(async () => (await backlog(host.id)).includes('Added directory to allowed list'), 'the meeting folder added to the restored host', 90_000)
    const folder = restored.folder
    assert.match(await readFile(join(folder, 'transcript.md'), 'utf8'), /## Restored/)

    // The outside agent invited before the restart asks for its first message: that joins it, and round 1 opens for it.
    const guest = guestHelper(await readFile(join(artifacts, 'guest-invitation.txt'), 'utf8'))
    const post = await until(async () => { const next = await guest('next', '-Wait', '60'); return next.out.startsWith('[meeting ') ? next : null }, 'guest\'s first message', 90_000)
    assert.match(post.out, new RegExp(`^\\[meeting ${id} · round 1 · from the desktop\\]`))
    assert.match(post.out, /You review as: performance reviewer/)
    assert.match(post.out, /the output of: show -Name changes -Round 1/, 'a show command, not a path, for the patch')
    assert.ok(!post.out.split('\n-----\n')[0].includes(folder), 'no meeting folder path in what the guest reads')
    const replyPath = /To answer, write your whole reply to (.+?) and run the reply command/.exec(post.out)?.[1]
    assert.ok(replyPath?.includes('meeting-guest'), 'the reply file is in the app\'s guest folder, not in a project')
    assert.match((await guest('show', '-Name', 'changes', '-Round', '1')).out, /\+retry = 3[\s\S]*\[end\]$/)

    // A second outside agent uses the meeting tools over MCP: invited now, it joins the same round with its invitation.
    const toolsUrl = (await state()).meetingToolsUrl
    assert.match(toolsUrl ?? '', /^http:\/\/127\.0\.0\.1:\d+\/mcp$/, 'the meeting tools are served')
    const savedClipboard = await clipboard.readText()
    // The short invitation: this agent has the tools, so it gets only the steps with them.
    const toolInvitation = await ui(`window.copilotDesktop.meetingInvite(${JSON.stringify(id)}, 'Tool agent', null, true)`)
    clipboard.writeText(savedClipboard)
    assert.match(toolInvitation, /^Review meeting [2-9A-HJ-NP-Z]{4} in Copilot CLI Desktop with the copilot-meeting tools/, 'the short invitation')
    assert.ok(!toolInvitation.includes('meeting-guest'), 'no helper in the short invitation')
    const tools = mcpClient(toolsUrl)
    await tools.initialize()
    assert.match(await tools.call('meeting_join', { invitation: /meeting_join with invitation "([a-f0-9]{64})"/.exec(toolInvitation)[1] }), new RegExp(`^Joined meeting ${id}\\.`))
    const toolPost = await tools.call('meeting_next', { wait_seconds: 30 })
    assert.match(toolPost, new RegExp(`^\\[meeting ${id} · round 1 · from the desktop\\]`))
    assert.match(toolPost, /the result of meeting_show\(name: "changes", round: 1\)/, 'material named as a tool call')
    assert.ok(toolPost.endsWith('To answer, call meeting_reply with your whole reply.'), 'no reply file for an agent with the tools')
    assert.match(await tools.call('meeting_show', { name: 'changes', round: 1 }), /\+retry = 3[\s\S]*\[end\]$/)

    // The person asks the reviewer, in another project, to join with a role; the desktop does the rest. It joins the round
    // the guest is in, so the round waits for both.
    await ui(`window.copilotDesktop.activateTab(${JSON.stringify(reviewer.id)})`)
    await ui(`window.copilotDesktop.restartTab(${JSON.stringify(reviewer.id)})`)
    await ready(reviewer, 'restored reviewer')
    await type(reviewer.id, `join meeting ${id} as security reviewer`)
    const joined = await until(async () => (await state()).meetings?.find(meeting => meeting.id === id)?.participants.find(participant => participant.tabId === reviewer.id), 'reviewer joined')
    assert.equal(joined.role, 'security reviewer')
    await until(() => ui(`/reviewers: Script agent \\(guest\\) \\(performance reviewer\\), Tool agent \\(guest\\), meeting reviewer \\(security reviewer\\)[\\s\\S]*AI credits used \\(Copilot sessions only\\)/.test(${stripText(`Meeting ${id}`)})`), 'the meeting details show the guests, the role and the cost')
    await screenshot('01-joined-after-restart').catch(cause => console.error('[meeting] no screenshot:', cause))
    await until(async () => (await backlog(reviewer.id)).includes('Added directory to allowed list'), 'the meeting folder added to the reviewer', 90_000)

    await mkdir(dirname(replyPath), { recursive: true })
    await writeFile(replyPath, `Guest review: three retries is fine. ${GUEST_REVIEW_MARK}\n`)
    assert.equal((await guest('reply', '-File', replyPath)).out, 'Reply sent. Run next for the next message; do not end your turn until the meeting is closed, unless the person tells you to.')
    assert.equal(await tools.call('meeting_reply', { text: `Tool review: the lock looks right. ${TOOL_REVIEW_MARK}` }), 'Reply sent. Call meeting_next for the next message; do not end your turn until the meeting is closed, unless the person tells you to.')
    // The vote: each guest polls until it comes, then agrees.
    const vote = await until(async () => { const next = await guest('next', '-Wait', '30'); return / · vote · from the desktop\]/.test(next.out) ? next : null }, 'vote reached the guest', 150_000)
    const votePath = /To answer, write your whole reply to (.+?) and run the reply command/.exec(vote.out)[1]
    await writeFile(votePath, 'AGREE: the guest agrees.\n')
    assert.equal((await guest('reply', '-File', votePath)).out, 'Reply sent. Run next for the next message; do not end your turn until the meeting is closed, unless the person tells you to.')
    await until(async () => / · vote · from the desktop\]/.test(await tools.call('meeting_next', { wait_seconds: 30 })), 'vote reached the tool agent', 150_000)
    await tools.call('meeting_reply', { text: 'AGREE: the tool agent agrees.' })

    const closed = await until(async () => {
      const meeting = (await state()).meetings?.find(candidate => candidate.id === id)
      return meeting?.stage === 'closed' ? meeting : null
    }, 'meeting closed by agreement', 150_000)
    assert.equal(closed.outcome, 'agreed', JSON.stringify(closed))
    assert.equal(closed.round, 2, 'one review round, then the vote')
    // The desktop writes the transcript in order but asynchronously: wait for the entry that closed the meeting.
    const transcript = await until(async () => { const text = await readFile(join(folder, 'transcript.md'), 'utf8'); return /## Closed/.test(text) ? text : null }, 'transcript written to the close')
    assert.match(transcript, /"meeting reviewer" \([^)]*\), as security reviewer joined/)
    assert.match(transcript, new RegExp(MEETING_REVIEW_MARK), 'the review reached the transcript')
    assert.match(transcript, /the host proposes to close/)
    assert.match(transcript, /AGREE: the lock is now in the plan/)
    assert.match(transcript, /"Script agent \(guest\)", as performance reviewer joined/)
    assert.match(transcript, new RegExp(GUEST_REVIEW_MARK), 'the guest\'s review reached the transcript')
    assert.match(transcript, /AGREE: the guest agrees/)
    assert.equal((await guest('next', '-Wait', '5')).out, 'The meeting is closed.', 'the guest hears that the meeting closed')
    assert.match(transcript, /"Tool agent \(guest\)" joined/)
    assert.match(transcript, new RegExp(TOOL_REVIEW_MARK), 'the tool agent\'s review reached the transcript')
    assert.match(transcript, /AGREE: the tool agent agrees/)
    assert.equal(await tools.call('meeting_next', { wait_seconds: 5 }), 'The meeting is closed.', 'the tool agent hears that the meeting closed')
    assert.match((await readFile(join(folder, 'round-2', 'post.md'), 'utf8')).replace(/\r\n/g, '\n'), /Take the lock on logout too/, 'the restored host\'s helper reached the new app')
    assert.equal(JSON.parse(await readFile(join(folder, 'meeting.json'), 'utf8')).stage, 'closed', 'saved as closed: it will not be restored again')
    await until(async () => (await backlog(host.id)).includes('Everyone agreed; here is the outcome.'), 'host told the meeting agreed', 60_000)
    await ui(`window.copilotDesktop.activateTab(${JSON.stringify(host.id)})`)
    await until(() => ui(`/everyone agreed/i.test(${stripText(' ended')})`), 'closed meeting shown in the host\'s history')
    await screenshot('02-agreed').catch(cause => console.error('[meeting] no screenshot:', cause))

    // Phase 3: an outside agent hosts a meeting of its own. The person makes a host invitation for the host project's
    // folder; the agent starts the meeting with the tools and that folder's changes; the person adds the Copilot reviewer.
    const hostFolder = (await state()).profiles.find(profile => profile.name === 'Meeting host').path
    const hostSavedClipboard = await clipboard.readText()
    const hostInvitation = await ui(`window.copilotDesktop.meetingHostInvite(${JSON.stringify(hostFolder)}, true)`)
    clipboard.writeText(hostSavedClipboard)
    assert.match(hostInvitation, /^Host a review meeting in Copilot CLI Desktop with the copilot-meeting tools/, 'the short host invitation')
    assert.ok(hostInvitation.includes(hostFolder), 'the invitation names the folder the person picked')
    const outsideHost = mcpClient(toolsUrl)
    await outsideHost.initialize()
    const opened = await outsideHost.call('meeting_start', { invitation: /meeting_start with invitation "([a-f0-9]{64})"/.exec(hostInvitation)[1], topic: 'outside plan', post: '# Plan\n\nRetry the login three times.', changes: true })
    const hostedId = /^Meeting ([2-9A-HJ-NP-Z]{4}) is open\./.exec(opened)?.[1]
    assert.ok(hostedId, opened)
    const hosted = (await state()).meetings.find(meeting => meeting.id === hostedId)
    assert.equal(hosted.hostTitle, 'Outside agent (guest)')
    // Written in order but asynchronously, like the transcript.
    const hostedPatch = await until(() => readFile(join(hosted.folder, 'round-1', 'changes.patch'), 'utf8').catch(() => null), 'the hosted meeting\'s patch written')
    assert.match(hostedPatch, /\+retry = 3/, 'the desktop attached the picked folder\'s changes')
    await until(() => ui(`/Meeting ${hostedId}[\\s\\S]*Hosted by Outside agent \\(guest\\)/.test(${stripText(`Meeting ${hostedId}`)})`), 'the outside host\'s meeting shown on a tab not in it')
    await screenshot('03-outside-host').catch(cause => console.error('[meeting] no screenshot:', cause))
    await ui(`window.copilotDesktop.meetingAction(${JSON.stringify(hostedId)}, 'join', ${JSON.stringify(reviewer.id)})`)
    const digest = await until(async () => { const next = await outsideHost.call('meeting_next', { wait_seconds: 30 }); return / · replies · from the desktop\]/.test(next) ? next : null }, 'the review reached the outside host', 150_000)
    assert.match(digest, new RegExp(MEETING_REVIEW_MARK), 'the Copilot reviewer\'s review')
    assert.match(digest, /meeting_propose_close\(items: "<the agreed items>"\)/, 'worded for the host\'s tools')
    assert.match(await outsideHost.call('meeting_propose_close', { items: 'Take the lock on logout too.' }), /^Sent round 2 to 1 reviewer\./)
    const agreed = await until(async () => { const next = await outsideHost.call('meeting_next', { wait_seconds: 30 }); return / · closed · from the desktop\]/.test(next) ? next : null }, 'the outside host told everyone agreed', 150_000)
    assert.match(agreed, /All 1 reviewers agreed/)
    assert.equal(await outsideHost.call('meeting_next', { wait_seconds: 5 }), 'The meeting is closed.')
    assert.equal((await state()).meetings.find(meeting => meeting.id === hostedId).outcome, 'agreed')

    await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: true, meeting: id, cli: (await state()).resolution.version,
      checks: ['host helper starts a meeting with plan and patch', 'meeting saved with session ids and restored after the app restarts', 'restored host started and given the folder again',
        'join with a role by typed request from a read-only session in another project', 'role and cost in the meeting details', 'review collected and delivered to the host',
        'restored host proposes to close through the new endpoint', 'reviewer agrees and the meeting closes, saved as closed', 'host told',
        'outside agent invited, its seat restored after the restart', 'guest reads show commands and pages the patch', 'guest review and vote counted', 'guest told the meeting closed',
        'second outside agent joins, reviews and votes through the meeting tools over MCP',
        'an outside agent hosts a meeting with the picked folder\'s changes, a Copilot tab reviews, and it closes by agreement'] }, null, 2))
    console.log(`[meeting] PASS: meeting ${id} survived a restart, took a reviewer with a role and an outside agent, and closed by agreement`)
  }
}
