import assert from 'node:assert/strict'
import { shardedTest as test } from './fixtures/sharded-test.js'
import { DEFAULT_DESKTOP_CONFIG } from './desktop-config.js'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import { fixture } from './main-lifecycle.harness.suite.js'
import {
  configure,
  meetingProject,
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
