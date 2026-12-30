import assert from 'node:assert/strict'
import { shardedTest as test } from './fixtures/sharded-test.js'
import { DEFAULT_DESKTOP_CONFIG } from './desktop-config.js'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import { randomUUID } from 'node:crypto'
import {
  fixture,
  type Harness,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  meetingProject,
  passTime,
  pause,
  SOURCE,
  waitFor,
} from './main-lifecycle.helpers.suite.js'

for (const linuxHost of [false, true]) test('direct WSL meeting invitation from ' + (linuxHost ? 'a WSL host' : 'a Windows host at capacity'), async () => fixture(async (h, directory) => {
  const project = meetingProject()
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [profile, project],
    activeProfileId: linuxHost ? project.id : profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  h.stubWsl(() => { throw new Error('Unexpected Linux operation') }, path => path)
  const hostTab = linuxHost ? await h.createWslCopilot(project.id) : (await h.createMain()).activeTabId!
  h.answerMessageBoxes(1)
  let id: string
  if (linuxHost) {
    const host = h.connectWslMeeting(hostTab)
    const answer = await host.request({ command: 'start', reviewers: false, changes: false, coWork: true,
      topic: 'Working together', text: 'Coordinate', prompt: { intent: 'co-work', offset: 20 } }, new AbortController().signal)
    assert.ok(answer.ok, answer.message)
    id = (await h.request('desktop:get-state')).meetings![0]!.id
  } else id = h.startInvitationHost(hostTab, 7)
  const competitor = h.connectWslMeeting(await h.createWslCopilot(project.id))
  const tab = await h.createWslCopilot(project.id)
  const endpoint = h.connectWslMeeting(tab)
  const spawn = h.spawns.at(-1)!
  const { WslPromptRelay } = await import('./wsl-desktop-send.js')
  const control = h.simulateLinuxPrompt(tab, async () => ({
    idle: true, offset: 512, userMessages: 1, identity: 'a'.repeat(64), version: '1.0.105', mode: 'manual',
    end: null, tool: false, done: false, takeover: false, recorded: false,
  }), false, WslPromptRelay)
  const state = () => h.request('desktop:get-state')
  const view = async () => (await state()).meetings!.find(m => m.id === id)!
  const target = async () => (await state()).tabs.find(t => t.id === tab)!.wslInvite
  h.desktopSendTick()
  await waitFor(target, Boolean, 'idle invitation target')
  const destination = (await target())!
  assert.match(destination.label, /Copilot.*Ubuntu.*\/home\/u\/repo.*WSL Copilot/)
  const invite = (key = destination.target) => h.request('desktop:meeting-action', id, 'invite-wsl', tab, '  schema\n[tester]\u202e ', key)
  await assert.rejects(invite(), /Only the host/)
  await h.request('desktop:activate-tab', hostTab)
  await assert.rejects(invite('wrong'), /changed or is busy/)
  control.screen = 'draft'
  assert.equal(await target(), undefined)
  await assert.rejects(invite(), /changed or is busy/)
  control.screen = 'empty'
  const declined = h.answerMessageBoxes(0)
  await invite()
  assert.equal(declined[0]?.defaultId, 0)
  assert.match(declined[0]!.detail, /schema tester/)
  assert.match(declined[0]!.detail, linuxHost ? /co-work attendee/ : /reviewer/)
  assert.equal((await view()).wslInvitations![0]?.state, 'declined')
  assert.equal(spawn.written.length, 0)
  const signal = new AbortController().signal
  const manual = { command: 'join', id, role: null, offset: 9 }
  const questions = h.answerMessageBoxes(1, async () => {
    assert.equal((await view()).wslInvitations![0]?.state, 'confirming')
    assert.equal(await target(), undefined)
    assert.equal((await endpoint.request(manual, signal)).ok, false)
    await assert.rejects(invite(), /Only the host|changed or is busy|8\/8 meeting places/)
    if (!linuxHost) {
      assert.match((await competitor.request(manual, signal)).message, /8\/8 meeting places.*1 more requested/)
      // The in-flight invitation has already reserved the eighth place.
      await h.requestSettings('desktop-settings:update-preferences', { meetingParticipantLimit: 4 })
    }
    await assert.rejects(async () => h.request('desktop:keep-going-set', tab, true, { recipient: control.recipient }), /review/)
  })
  await invite()
  assert.equal(questions.length, 1)
  const paste = spawn.written.find(data => data.includes('Copilot CLI Desktop meeting invitation'))
  assert.ok(paste)
  assert.doesNotMatch(paste, /schema|tester|guest:|join meeting/)
  assert.equal((await view()).participants.length, 0)
  control.screen = 'draft'
  // Opening the invited tab to watch for shell approval must not revoke the confirmed invitation.
  if (!linuxHost) await h.request('desktop:activate-tab', tab)
  await waitFor(() => spawn.written.includes('\r'), Boolean, 'verified invitation Enter')
  const accept = { command: 'accept', invitation: paste.match(/[0-9a-f]{32}/)![0], offset: 512 }
  assert.equal((await view()).wslInvitations![0]?.state, 'waiting')
  assert.equal((await competitor.request(accept, signal)).ok, false)
  const joined = await endpoint.request(accept, signal)
  assert.ok(joined.ok, joined.message)
  assert.equal((await endpoint.request(accept, signal)).ok, false)
  const after = await view()
  assert.equal(after.wslInvitations![0]?.state, 'joined')
  assert.equal(after.participants.length, 1)
  assert.equal(after.participants[0]?.desktopTabId, tab)
  assert.equal(after.participants[0]?.role, 'schema tester')
  if (!linuxHost) assert.equal(after.invited?.length, 7)
  endpoint.close()
  assert.equal((await view()).wslInvitations![0]?.state, 'disconnected')
  assert.equal((await view()).participants.length, 0)
  await h.request('desktop:meeting-action', id, 'stop')
}))

test('direct WSL meeting invitation survives navigation in the shell approval menu', async () => fixture(async h => {
  const project = meetingProject()
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  const host = await h.createWslCopilot(project.id)
  const id = h.startInvitationHost(host, 0)
  const tab = await h.createWslCopilot(project.id)
  const endpoint = h.connectWslMeeting(tab)
  const spawn = h.spawns.at(-1)!
  let submitted = false
  h.simulateLinuxPrompt(tab, async () => ({
    idle: !submitted, offset: submitted ? 500 : 100, userMessages: submitted ? 2 : 1, identity: 'a'.repeat(64),
    version: '1.0.105', mode: 'manual', tool: submitted, done: false, recorded: submitted, end: null, takeover: false,
  }), true)
  const frame = (text = '') => spawn.emitData('\x1b[?2004h\x1b[2J\x1b[H────────\r\n❯ ' + text + '\r\n────────\r\nInteractive · Manual Approval · / commands')
  const current = async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === tab)!
  await h.request('desktop:activate-tab', host)
  frame()
  h.desktopSendTick()
  const target = await waitFor(async () => (await current()).wslInvite, Boolean, 'idle target with rendered prompt')
  h.answerMessageBoxes(1)
  await h.request('desktop:meeting-action', id, 'invite-wsl', tab, null, target!.target)
  const paste = spawn.written.find(data => data.includes('Copilot CLI Desktop meeting invitation'))!
  spawn.emitData('\x1b[?25l')
  frame(paste.slice(6, -6))
  await waitFor(() => spawn.written.includes('\r'), Boolean, 'invitation submitted')
  submitted = true
  spawn.emitData('\x1b[2J\x1b[HAllow this command?\r\n❯ 1. Yes\r\n2. No')
  await waitFor(async () => (await current()).screenActivity, s => s === 'approval-needed', 'approval menu')
  for (const key of ['\x1b[B', '\x1b[B', '\x1b[A', '\r']) await h.request('desktop:write-tab', tab, key)
  const result = await endpoint.request({ command: 'accept', invitation: paste.match(/[0-9a-f]{32}/)![0], offset: 100 }, new AbortController().signal)
  assert.ok(result.ok, result.message)
  assert.equal(endpoint.invitation?.view.state, 'joined')
}))

for (const reason of ['read-only', 'delivery', 'review', 'switch', 'focus before confirmation', 'close'] as const) test('direct WSL meeting invitation stops on ' + reason, async () => fixture(async h => {
  const project = meetingProject()
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id,
    reviewerEntries: [{ id: 'one', cli: 'codex' }] }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  const host = await h.createWslCopilot(project.id)
  h.connectWslMeeting(host)
  const id = h.startInvitationHost(host, 0)
  const tab = await h.createWslCopilot(project.id)
  const policy = reason === 'read-only' || reason === 'delivery' || reason === 'review' ? reason : undefined
  const endpoint = h.connectWslMeeting(tab, policy)
  const spawn = h.spawns.at(-1)!
  h.simulateLinuxPrompt(tab, async () => ({
    idle: true, offset: 20, userMessages: 1, identity: 'b'.repeat(64), version: '1.0.105', mode: 'manual',
    end: null, tool: false, done: false, takeover: false, recorded: false,
  }))
  h.desktopSendTick()
  await pause(100)
  const target = (await h.request('desktop:get-state')).tabs.find(t => t.id === tab)!
  if (policy) {
    assert.equal(target.wslInvite, undefined)
    assert.ok(target.wslChat && 'problem' in target.wslChat)
    await assert.rejects(h.request('desktop:session-chat-action', tab, { type: 'start', text: 'Hi' }), /shell access|automated work/)
  } else assert.ok(target.wslInvite)
  await h.request('desktop:activate-tab', host)
  const action = () => h.request('desktop:meeting-action', id, 'invite-wsl', tab, null, target.wslInvite?.target)
  const asked = h.answerMessageBoxes(1, async () => {
    if (reason === 'close') await h.request('desktop:meeting-action', id, 'stop')
    else if (reason === 'focus before confirmation') await h.request('desktop:activate-tab', tab)
    else h.updateSessionId(tab, SOURCE)
  })
  if (policy) await assert.rejects(action(), /changed or is busy/)
  else await action()
  assert.equal(asked.length, policy ? 0 : 1)
  assert.equal(endpoint.invitation?.pending ?? false, false)
  assert.equal(spawn.written.length, 0)
  if (reason === 'switch') {
    assert.equal(endpoint.invitation?.view.state, 'disconnected')
    await assert.rejects(action(), /changed or is busy/)
  }
}))

for (const reason of ['takeover', 'unanswered', 'switch before Enter'] as const) test('direct WSL meeting invitation releases its place on ' + reason, async () => fixture(async h => {
  const project = meetingProject()
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  const host = await h.createWslCopilot(project.id)
  const id = h.startInvitationHost(host, 7)
  const tab = await h.createWslCopilot(project.id)
  const endpoint = h.connectWslMeeting(tab)
  const spawn = h.spawns.at(-1)!
  let after = false
  let switchAtProbe = false
  const control = h.simulateLinuxPrompt(tab, async () => {
    if (switchAtProbe) h.updateSessionId(tab, SOURCE)
    return {
      idle: true, offset: after ? 500 : 100, userMessages: after ? 2 : 1, identity: 'a'.repeat(64),
      version: '1.0.105', mode: 'manual', tool: false, done: false, recorded: after,
      end: after && reason === 'unanswered' ? 'final' : null, takeover: after && reason === 'takeover',
    }
  })
  await h.request('desktop:activate-tab', host)
  h.desktopSendTick()
  const state = () => h.request('desktop:get-state')
  const target = await waitFor(async () => (await state()).tabs.find(t => t.id === tab)?.wslInvite, Boolean, 'verified target')
  h.answerMessageBoxes(1)
  await h.request('desktop:meeting-action', id, 'invite-wsl', tab, null, target!.target)
  const paste = spawn.written.find(data => data.includes('Copilot CLI Desktop meeting invitation'))!
  switchAtProbe = reason === 'switch before Enter'
  control.screen = 'draft'
  if (!switchAtProbe) {
    await waitFor(() => spawn.written.includes('\r'), Boolean, 'invitation Enter')
    after = true
    h.desktopSendTick()
  }
  await waitFor(() => endpoint.invitation?.pending, pending => pending === false, 'reservation released')
  assert.equal(spawn.written.includes('\r'), !switchAtProbe)
  assert.equal(endpoint.invitation?.view.state, switchAtProbe ? 'disconnected' : reason === 'takeover' ? 'cancelled' : 'unanswered')
  const late = await endpoint.request({ command: 'accept', invitation: paste.match(/[0-9a-f]{32}/)![0], offset: 100 }, new AbortController().signal)
  assert.equal(late.ok, false)
  const meeting = (await state()).meetings!.find(m => m.id === id)!
  assert.equal(meeting.canInviteWsl, true)
  assert.equal(meeting.participants.length, 0)
}))

const CLI_SCREENS = {
  claude: { name: 'Claude Code', glyph: '❯', idle: '  ⏸ manual mode on · ? for shortcuts', working: ['· Hatching…', '  ⏸ manual mode on · esc to interrupt'] },
  codex: { name: 'Codex CLI', glyph: '›', idle: '  ? for shortcuts', working: ['• Working (3s • esc to interrupt)', '  ? for shortcuts'] },
  antigravity: { name: 'Antigravity CLI', glyph: '>', idle: ' auto · Gemini 4 Neon · high', working: ['', ' esc to cancel'] },
} as const
type InvitedCli = keyof typeof CLI_SCREENS

/**
 * A Windows Copilot tab that hosts a meeting, and an idle Claude Code, Codex or Antigravity in a WSL project. The terminal
 * screen is all that Desktop knows of such a session. `conversation`: whether it already has a conversation ID.
 */
async function cliInvitation(h: Harness, directory: string, cli: InvitedCli, conversation = true) {
  const project = meetingProject()
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [profile, project], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  h.stubWsl(() => { throw new Error('Unexpected Linux operation') }, path => path)
  const hostTab = (await h.createMain()).activeTabId!
  const id = h.startInvitationHost(hostTab, 0)
  const tab = await h.createWslCli(project.id, cli)
  if (!conversation) h.wslTools(tab, { sessionId: null })
  const endpoint = h.connectWslMeeting(tab)
  const spawn = h.spawns.at(-1)!
  const screen = CLI_SCREENS[cli]
  let cols = 120
  // ConPTY lets Claude's full rules wrap into the next row.
  const rule = () => '─'.repeat(cols) + (cli === 'claude' ? '' : '\r\n')
  const draw = (rows: string[], footer: string = screen.idle, above = '') => spawn.emitData('\x1b[2J\x1b[H' + above + '\r\n' + rule() + [screen.glyph + ' ' + (rows[0] ?? ''),
    ...rows.slice(1).map(row => '  ' + row), rule() + footer].join('\r\n') + (rows.length ? '\x1b[?25l' : '\x1b[?25h\x1b[3;3H'))
  const state = () => h.request('desktop:get-state')
  const reach = (wanted: string) => waitFor(async () => (await state()).tabs.find(t => t.id === tab)?.screenActivity,
    value => value === wanted, cli + ' ' + wanted)
  const working = async () => { draw([], screen.working[1], screen.working[0]); await reach('working') }
  /** Desktop waits for a settled screen, and for two seconds after the last key. */
  const idle = async () => { draw([]); await reach('idle'); await passTime(2_100); spawn.written.length = 0 }
  /** After a command that starts no turn, such as /clear: the prompt box is drawn again, and the screen reports nothing. */
  const redrawn = async () => { draw([]); await passTime(2_100); spawn.written.length = 0 }
  const pasted = () => /\x1b\[200~([\s\S]*)\x1b\[201~/.exec(spawn.written.join(''))?.[1]
  /** The CLI shows what was pasted into its prompt box. */
  const echo = () => draw(pasted()!.match(/.{1,70}/g)!)
  spawn.emitData('\x1b[?1049h\x1b[?2004h')
  await h.request('desktop:resize-tab', tab, cols, 40)
  draw([])
  await reach('idle')
  cols = 80
  await h.request('desktop:resize-tab', tab, cols, 40)
  await idle()
  const view = async () => (await state()).meetings!.find(m => m.id === id)!
  const target = async () => (await state()).tabs.find(t => t.id === tab)!.wslInvite
  const invite = (key: string, role?: string) => h.request('desktop:meeting-action', id, 'invite-wsl', tab, role, key)
  /** Answer the dialog with Send, show the paste in the prompt box, and wait for the invitation to be handed over. */
  const send = async (key: string, shown = true) => {
    const questions = h.answerMessageBoxes(1)
    const sent = invite(key)
    const prompt = (await Promise.race([sent.then(() => assert.fail('Nothing was typed')), waitFor(pasted, Boolean, 'the invitation is typed')]))!
    if (shown) echo()
    return { questions, prompt, sent, accept: { command: 'accept', invitation: prompt.match(/accept ([0-9a-f]{32}) now/)![1]!, offset: 0 } }
  }
  return { id, tab, hostTab, endpoint, spawn, screen, draw, idle, redrawn, working, reach, pasted, echo, view, target, invite, send, state,
    invitation: async () => (await view()).wslInvitations?.find(i => i.tabId === tab)?.state,
    write: (data: string) => h.request('desktop:write-tab', tab, data) }
}

for (const cli of ['claude', 'codex', 'antigravity'] as const) test('direct WSL meeting invitation to ' + cli, async () => fixture(async (h, directory) => {
  // Codex and Antigravity get their conversation ID only with the first prompt, which here is the invitation itself.
  const fresh = cli !== 'claude'
  const s = await cliInvitation(h, directory, cli, !fresh)
  const signal = new AbortController().signal
  const destination = (await waitFor(s.target, Boolean, 'the launch is offered'))!
  assert.match(destination.label, new RegExp('^' + s.screen.name + ' · Ubuntu · /home/u/repo · WSL ' + cli + ' · '
    + (fresh ? 'new conversation' : 'started as [0-9a-f-]{36}') + '$'))
  const unasked = h.answerMessageBoxes(1)
  await assert.rejects(s.invite(destination.target), /Only the host/)
  await h.request('desktop:activate-tab', s.hostTab)
  await assert.rejects(s.invite('wrong'), /changed or is busy/)
  // A busy session is still listed, and refused with the reason before the person is asked anything.
  await s.working()
  assert.equal((await s.target())?.target, destination.target)
  await assert.rejects(s.invite(destination.target), new RegExp(s.screen.name + ' is busy'))
  s.draw(['my own draft'])
  await s.reach('idle')
  await passTime(2_100)
  await assert.rejects(s.invite(destination.target), /prompt already contains text/)
  assert.equal(unasked.length, 0)
  assert.equal(await s.invitation(), undefined, 'a refusal reserves nothing')
  assert.deepEqual(s.spawn.written, [])
  await s.idle()
  const declined = h.answerMessageBoxes(0)
  await s.invite(destination.target, '  schema\n[tester]\u202e ')
  assert.equal(declined.length, 1)
  assert.equal(declined[0]!.message, 'Send a meeting invitation to this WSL session?')
  assert.match(declined[0]!.detail, /schema tester/)
  assert.match(declined[0]!.detail, /the conversation now on screen in this session to join as a reviewer/)
  assert.ok(declined[0]!.detail.includes('Session: ' + destination.label))
  assert.equal(await s.invitation(), 'declined')
  assert.deepEqual(s.spawn.written, [])

  const { questions, prompt, sent, accept } = await s.send(destination.target, false)
  // Opening the invited tab to watch it must not revoke the confirmed invitation, also before Enter.
  await h.request('desktop:activate-tab', s.tab)
  s.echo()
  assert.equal(prompt, 'Copilot CLI Desktop meeting invitation. Run sh "$COPILOT_DESKTOP_MEETING_HELPER" accept ' + accept.invitation + ' now.'
    + (cli === 'codex' ? ' It needs to run outside the shell sandbox, like every command of this helper: request approval for that.' : '')
      + ' If the helper refuses, stop. Otherwise stay in this turn and follow the helper until the meeting closes.')
  await sent
  assert.equal(s.spawn.written.at(-1), '\r', 'Enter comes once the prompt box shows the invitation')
  assert.equal(await s.invitation(), 'waiting')
  assert.equal((await s.view()).participants.length, 0)
  assert.equal(await s.target(), undefined, 'a pending invitation takes the launch')
  // A join by ID would ask the person a second time. It is refused while the invitation is pending.
  assert.equal((await s.endpoint.request({ command: 'join', id: s.id, role: null, offset: 0 }, signal)).ok, false)
  if (fresh) {
    // The invitation started the conversation. Its first ID is no other conversation.
    h.wslTools(s.tab, { sessionId: randomUUID() })
    h.desktopSendTick()
    assert.equal(await s.invitation(), 'waiting')
  }
  await s.working()
  await passTime(60_000)
  h.desktopSendTick()
  assert.equal(await s.invitation(), 'waiting')
  assert.equal((await s.endpoint.request({ ...accept, invitation: '0'.repeat(32) }, signal)).ok, false)
  const joined = await s.endpoint.request(accept, signal)
  assert.ok(joined.ok, joined.message)
  assert.match(joined.message, /Joined meeting .* as a reviewer/)
  assert.equal((await s.endpoint.request(accept, signal)).ok, false)
  assert.equal(questions.length, 1, 'the host confirmed once, and the join asks nothing')
  const after = await s.view()
  assert.equal(after.wslInvitations![0]?.state, 'joined')
  assert.equal(after.participants.length, 1)
  assert.equal(after.participants[0]?.desktopTabId, s.tab)
  s.endpoint.close()
  assert.equal(await s.invitation(), 'disconnected')
  assert.equal((await s.view()).participants.length, 0)
  await h.request('desktop:meeting-action', s.id, 'stop')
}))

test('a WSL Claude Code invitation that gets no answer can be retried, and one left in the prompt box waits for Enter', async () => fixture(async (h, directory) => {
  const s = await cliInvitation(h, directory, 'claude')
  const signal = new AbortController().signal
  await h.request('desktop:activate-tab', s.hostTab)
  const destination = (await waitFor(s.target, Boolean, 'the launch is offered'))!

  // Enter, but no turn: Desktop cannot tell what happened to the prompt.
  const lost = await s.send(destination.target)
  await lost.sent
  await passTime(29_000)
  h.desktopSendTick()
  assert.equal(await s.invitation(), 'waiting')
  await passTime(1_100)
  h.desktopSendTick()
  assert.equal(await s.invitation(), 'failed')
  assert.equal((await s.endpoint.request(lost.accept, signal)).ok, false)

  // A turn that ends without the helper leaves it unanswered. The same launch is offered again, so Retry is shown.
  await s.working()
  await s.idle()
  const ignored = await s.send(destination.target)
  await ignored.sent
  assert.notEqual(ignored.accept.invitation, lost.accept.invitation)
  await s.working()
  s.draw([])
  await s.reach('idle')
  await passTime(2_000)
  await s.working()
  await passTime(2_000)
  h.desktopSendTick()
  assert.equal(await s.invitation(), 'waiting', 'an idle prompt between two steps does not end the turn')
  s.draw([])
  await s.reach('idle')
  await passTime(3_100)
  h.desktopSendTick()
  assert.equal(await s.invitation(), 'unanswered')
  assert.equal((await s.endpoint.request(ignored.accept, signal)).ok, false)
  assert.equal((await s.target())?.target, destination.target)

  // The paste is not seen in the prompt box in time: Enter is withheld, and the person is asked to press it.
  await s.idle()
  const left = await s.send(destination.target, false)
  await passTime(15_100)
  await left.sent
  assert.ok(!s.spawn.written.includes('\r'))
  assert.equal(await s.invitation(), 'pasted')
  assert.equal(await s.target(), undefined)
  await passTime(60_000)
  h.desktopSendTick()
  assert.equal(await s.invitation(), 'pasted')
  s.echo()
  await s.working()
  assert.equal(await s.invitation(), 'waiting', 'the person pressed Enter')
  const joined = await s.endpoint.request(left.accept, signal)
  assert.ok(joined.ok, joined.message)
  assert.equal(await s.invitation(), 'joined')
  assert.equal(lost.questions.length + ignored.questions.length + left.questions.length, 3)
  await h.request('desktop:meeting-action', s.id, 'stop')
}))

test('a WSL Claude Code session with a menu that may be open is not typed into, and one after /clear is', async () => fixture(async (h, directory) => {
  const s = await cliInvitation(h, directory, 'claude')
  const destination = (await waitFor(s.target, Boolean, 'the launch is offered'))!
  const unasked = h.answerMessageBoxes(1)
  // /model opens a picker. No turn follows, so Desktop cannot rule out that it is still open.
  await s.write('/model\r')
  await s.redrawn()
  await h.request('desktop:activate-tab', s.hostTab)
  await assert.rejects(s.invite(destination.target), /A menu may be open in Claude Code\. Press Esc in that session/)
  assert.equal(unasked.length, 0)
  assert.deepEqual(s.spawn.written, [])
  await h.request('desktop:activate-tab', s.tab)
  await s.write('\x1b')
  await s.write('/clear\r')
  await s.redrawn()
  await h.request('desktop:activate-tab', s.hostTab)
  const { sent, accept } = await s.send(destination.target)
  await sent
  assert.equal(s.spawn.written.at(-1), '\r')
  await s.working()
  assert.ok((await s.endpoint.request(accept, new AbortController().signal)).ok)
  await h.request('desktop:meeting-action', s.id, 'stop')
}))

test('WSL launches that cannot run the meeting helper are not offered a direct invitation', async () => fixture(async (h, directory) => {
  const s = await cliInvitation(h, directory, 'codex')
  await waitFor(s.target, Boolean, 'Codex with its own settings is offered')
  const offered = async (config: Record<string, string>) => { h.wslTools(s.tab, { config }); return !!await s.target() }
  // Never prompting, Codex cannot ask to leave the sandbox that blocks the helper's socket.
  assert.equal(await offered({ approval: 'never', sandbox: 'workspace-write' }), false)
  assert.equal(await offered({ approval: 'never' }), false)
  assert.equal(await offered({ approval: 'never', sandbox: 'danger-full-access' }), true)
  assert.equal(await offered({ approval: 'on-request', sandbox: 'workspace-write' }), true)
  assert.equal(await offered({ approval: 'allow-all' }), true)
  assert.equal(await offered({ sandbox: 'read-only' }), false)
  assert.equal(await offered({ approval: 'on-request' }), true)
  // Without an open meeting nothing is offered.
  await h.request('desktop:activate-tab', s.hostTab)
  await h.request('desktop:meeting-action', s.id, 'stop')
  assert.equal(await s.target(), undefined)
}))
