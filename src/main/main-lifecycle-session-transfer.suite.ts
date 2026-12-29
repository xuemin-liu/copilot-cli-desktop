import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  mkdir,
  readFile,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
} from './desktop-config.js'
import type {
  DesktopState,
  WorkspaceProfile,
} from './types.js'
import type { DesktopSessionsPage } from './desktop-session-catalog.js'
import {
  MAX_TRANSFER_CHARS,
  type SessionTransfer,
  transferPrompt,
  transferSettings,
} from './session-transfer-format.js'
import {
  SESSION_CLIS,
  type SessionCli,
} from './session-cli.js'
import { WslWorktreeStore } from './wsl-worktree-store.js'
import {
  fixture,
  FORK,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  configureWsl,
  passTime,
  pause,
  SOURCE,
  titleGate,
  waitFor,
  wslCreationPlan,
} from './main-lifecycle.helpers.suite.js'

test('session transfer Windows to WSL worktree and back uses only reviewed text in a fresh, one-shot draft', async () => fixture(async (h, directory) => {
  const { profile: windows, capabilities } = configure(h, directory)
  const linux = createWorkspaceProfile({ name: 'Ubuntu', guid: randomUUID(), root: '/home/u/repo' }, 'read-only', 'continue')
  const tree = { path: '/home/u/feature', branch: 'feature', name: 'feature' }
  const config = { ...structuredClone(DEFAULT_DESKTOP_CONFIG), activeProfileId: windows.id, profiles: [windows, linux] }
  h.configure(config, capabilities)
  h.createTestWindow()
  const row = async (workspaceId: string) => (await h.request<DesktopSessionsPage>('desktop:list-desktop-sessions',
    { text: '', workspaceId, cli: null, status: null, offset: 0 })).rows[0]!
  const preview = async (id: string) => h.request<SessionTransfer>('desktop:preview-session-transfer', id)
  const tab = (await h.request('desktop:create-tab', 'new', windows.id)).tabs[0]!
  const store = join(directory, 'session-state', tab.lastSessionId!)
  await mkdir(store, { recursive: true })
  const history = [
    { type: 'session.start', data: { sessionId: tab.lastSessionId, context: { cwd: directory } } },
    { type: 'user.message', data: { content: 'Windows goal\npassword=SECRET' } },
  ].map(value => JSON.stringify(value)).join('\n') + '\n'
  await writeFile(join(store, 'events.jsonl'), history)
  await h.request('desktop:close-tab', tab.id)
  const source = (await row(windows.id)).id
  const data = await preview(source)
  assert.match(data.text, /Windows goal/)
  assert.doesNotMatch(data.text, /SECRET/)
  data.text = 'Edited before import'
  let valid = false, branch = tree.branch
  let launchId = ''
  const destination = randomUUID()
  h.answerMessageBoxes(1)
  h.stubWsl(async (profileId, raw, cwd) => {
    assert.equal(profileId, linux.id)
    const request = raw as import('./wsl-protocol.js').WslRequest
    if (request.op === 'clis') {
      const paths = ['/opt/new/bin']
      assert.deepEqual(await h.request('desktop:wsl-save-tool-paths', linux.wsl!, paths), { active: [], saved: paths })
      return [{ cli: 'copilot', error: null }]
    }
    if (request.op === 'worktrees') return [{ ...tree, branch }]
    assert.equal(cwd, tree.path)
    if (request.op === 'session-folder') return cwd
    if (request.op === 'launch') {
      assert.equal(request.session.id, null)
      assert.equal(request.session.resumeMode, 'new')
      assert.equal(request.session.preset, 'read-only')
      assert.equal(request.skills, undefined)
      assert.ok(!JSON.stringify(request).includes(data.text))
      return { program: '/bin/copilot', args: ['--session-id=' + destination], sessionId: destination, version: '1', warning: null }
    }
    if (request.op === 'transfer-ready') {
      assert.equal(request.id, destination)
      assert.ok(request.launchId)
      launchId = request.launchId
      return valid
    }
    if (request.op === 'session-export') {
      assert.deepEqual(request.source, { cli: 'copilot', id: destination, launchId })
      return { ...data, text: 'Linux result' }
    }
    throw new Error('Unexpected ' + request.op)
  }, path => path)
  h.startableWsl()
  const start = async (profile: WorkspaceProfile, text: SessionTransfer) => h.request<string>('desktop:start-session-transfer',
    profile.id, 'copilot', text, { settings: transferSettings(profile, 'copilot'), worktree: profile.wsl ? tree : null })
  const id = await start(linux, data)
  const spawned = h.spawns.at(-1)!
  assert.ok(!spawned.args.includes('tool-dir'))
  const paste = async () => h.request('desktop:paste-session-transfer', id, data, true)
  const prompt = h.simulateLinuxPrompt(id, async () => null)
  prompt.screen = 'approval'
  await assert.rejects(paste(), /empty CLI prompt/)
  prompt.screen = 'empty'
  await assert.rejects(paste(), /verify the empty Linux/)
  valid = true
  branch = 'moved'
  await assert.rejects(paste(), /branch changed/)
  branch = tree.branch
  assert.deepEqual(spawned.written, [])
  await paste()
  await assert.rejects(paste(), /changed/)
  assert.deepEqual(spawned.written, ['\x1b[200~' + transferPrompt(data) + '\x1b[201~'])
  assert.equal((await row(linux.id)).wsl?.cwd, tree.path)
  const back = await preview((await row(linux.id)).id)
  assert.equal(back.text, 'Linux result')
  const local = await start(windows, back)
  const localPty = h.spawns.at(-1)!
  localPty.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await h.request('desktop:paste-session-transfer', local, back, true)
  assert.deepEqual(localPty.written, ['\x1b[200~' + transferPrompt(back) + '\x1b[201~'])
  assert.equal(await readFile(join(store, 'events.jsonl'), 'utf8'), history)
  assert.ok((await preview(source)).text.includes('Windows goal'))
}))

test('WSL session transfer rejects an export after an ID change and returns only manual notes for missing history', async () => fixture(async h => {
  const profile = configureWsl(h)
  h.createTestWindow()
  const entered = titleGate<void>()
  const answer = titleGate<SessionTransfer | null>()
  let missing = true
  h.stubWsl((_id, request) => {
    assert.equal(request.op, 'session-export')
    if (missing) return null
    entered.resolve()
    return answer.promise
  }, path => path)
  h.startableWsl()
  const id = await h.createWslCopilot(profile.id)
  const query = { text: '', workspaceId: profile.id, cli: null, status: null, offset: 0 }
  const row = (await h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', query)).rows[0]!
  const preview = async () => h.request<SessionTransfer>('desktop:preview-session-transfer', row.id)
  assert.deepEqual(await preview(), { version: 1, cli: 'copilot', partial: true, text: '' })
  missing = false
  const pending = preview()
  await entered.promise
  h.updateSessionId(id, FORK)
  answer.resolve({ version: 1, cli: 'copilot', partial: false, text: 'Stale reply' })
  await assert.rejects(pending, /changed/)
  await assert.rejects(preview(), /unavailable/)
  assert.deepEqual(h.spawns[0]!.written, [])
}))

test('WSL session transfer rejects stale settings, branch, resume and replacement folders, and reports a retained new worktree', async () => fixture(async (h, directory) => {
  const profile = configureWsl(h)
  profile.permissionPreset = 'read-only'
  h.createTestWindow()
  const original = { ...profile.wsl! }
  const data: SessionTransfer = { version: 1, cli: 'claude', partial: true, text: 'Reviewed' }
  const settings = transferSettings(profile, 'copilot')
  const start = async (worktree: import('./session-transfer-format.js').TransferDestination['worktree']) =>
    h.request<string>('desktop:start-session-transfer', profile.id, 'copilot', data, { settings, worktree })
  let mode = 'missing'
  let made = 0
  let tree = { path: '/home/u/new', name: 'new', branch: 'new' }
  h.stubWsl((_id, raw, root) => {
    const request = raw as import('./wsl-protocol.js').WslRequest
    if (request.op === 'clis') return [{ cli: 'copilot', error: mode === 'missing' ? 'not installed' : null }]
    if (request.op === 'worktree-prepare') {
      if (mode === 'preparing') profile.permissionPreset = 'default'
      return wslCreationPlan(request.name)
    }
    if (request.op === 'worktree') {
      assert.deepEqual(request.plan, wslCreationPlan(request.name))
      made++
      tree = { path: request.plan.path, name: request.name, branch: request.name }
      return { path: tree.path, proof: 'c'.repeat(64) }
    }
    if (request.op === 'worktrees') return [tree]
    if (request.op === 'session-folder') return mode === 'replaced' ? '/home/u/moved' : root ?? original.root
    if (request.op === 'launch') {
      if (mode === 'settings') profile.permissionPreset = 'default'
      const sessionId = randomUUID()
      const args = mode === 'resume' ? ['--resume=' + sessionId] : ['--session-id=' + sessionId]
      return { program: '/bin/copilot', args, sessionId, version: '1', warning: null }
    }
  }, path => path)
  h.startableWsl()
  profile.wsl = { ...original, guid: randomUUID() }
  await assert.rejects(start('new'), /settings changed/)
  profile.wsl = original
  await assert.rejects(start('new'), /Install the selected CLI/)
  mode = 'preparing'
  await assert.rejects(start('new'), /settings changed/)
  profile.permissionPreset = 'read-only'
  assert.equal(made, 0)
  mode = 'resume'
  await assert.rejects(start({ ...tree, branch: 'changed' }), /branch changed/)
  await assert.rejects(start(null), /fresh conversation/)
  mode = 'settings'
  await assert.rejects(start(null), /settings changed/)
  profile.permissionPreset = 'read-only'
  mode = 'replaced'
  await assert.rejects(start('new'), /worktree .* was created.*folder changed/)
  assert.equal(made, 1)
  assert.equal(h.spawns.length, 0)
  assert.deepEqual((await h.request('desktop:get-state')).tabs, [])
  mode = 'ok'
  const id = await start(tree)
  await h.request('desktop:dismiss-session-transfer', id)
  await assert.rejects(async () => h.request('desktop:paste-session-transfer', id, data, true), /changed/)
  assert.equal(made, 1)
  assert.deepEqual(h.spawns.at(-1)!.written, [])
  const created = await start('new')
  const tabs = (await h.request<DesktopState>('desktop:get-state')).tabs
  const records = await new WslWorktreeStore(join(directory, 'wsl-worktrees.json')).list(original)
  assert.equal(records.length, 2)
  const owner = records.find(record => record.plan.path === tree.path)!
  assert.equal(owner.purpose, 'session')
  assert.equal(tabs.find(tab => tab.id === id)!.wslWorktreeOwner, undefined, 'reusing the retained checkout does not claim it')
  assert.equal(tabs.find(tab => tab.id === created)!.wslWorktreeOwner, owner.id, 'only the creating tab owns cleanup')
  assert.deepEqual(h.spawns.at(-1)!.written, [])
}))

for (const cli of SESSION_CLIS) for (const choice of ['Enter', 'Down then Enter', 'recall'] as const) test(
  choice === 'recall' ? 'WSL session transfer refuses ' + cli + ' history recall after folder trust'
    : 'WSL session transfer keeps a fresh ' + cli + ' prompt after folder trust with ' + choice, async () => fixture(async h => {
  const profile = configureWsl(h)
  h.createTestWindow()
  const data: SessionTransfer = { version: 1, cli: 'copilot', partial: false, text: 'Reviewed text' }
  const sessionId = cli === 'copilot' || cli === 'claude' ? SOURCE : null
  h.stubWsl((_id, request) => {
    if (request.op === 'session-folder') return profile.wsl!.root
    if (request.op === 'launch') {
      const args = cli === 'copilot' ? ['--session-id=' + SOURCE] : cli === 'claude' ? ['--session-id', SOURCE] : []
      return { program: '/bin/' + cli, args, sessionId, version: '1', warning: null }
    }
    if (request.op === 'transfer-ready') return true
  }, path => path)
  h.startableWsl()
  h.stubDeliveryHelpers()
  const id = await h.request<string>('desktop:start-session-transfer', profile.id, cli, data, { settings: transferSettings(profile, cli), worktree: null })
  const pty = h.spawns.at(-1)!
  const prompt = cli === 'copilot' ? h.simulateLinuxPrompt(id, async () => null) : null
  if (prompt) prompt.screen = 'unknown'
  const paste = async () => h.request('desktop:paste-session-transfer', id, data, true)
  const key = (input: string) => h.request('desktop:write-tab', id, input)
  pty.emitData('\x1b[?2004hDo you trust this folder?')
  await assert.rejects(paste(), /empty CLI prompt/)
  const navigate = choice !== 'Enter'
  if (navigate) {
    await key('\x1b[B')
    await assert.rejects(paste(), /empty CLI prompt/)
  }
  await key('\r')
  // The trust answer alone does not prove the prompt is ready.
  await assert.rejects(paste(), /empty CLI prompt/)
  pty.emitData('\x1b[2J\x1b[HReady for a prompt')
  if (prompt) prompt.screen = 'empty'
  if (choice === 'recall') {
    // Even while the new prompt is settling, another arrow can now recall a real prompt.
    await key('\x1b[A')
    await key('\r')
    await assert.rejects(paste(), /changed/)
    assert.deepEqual(pty.written, ['\x1b[B', '\r', '\x1b[A', '\r'])
    return
  }
  await pause(350)
  // Navigation should need no extra input to clear a phantom history entry.
  const extra = navigate ? [] : ['\r', '\x1b\r', '\x03']
  for (const input of extra) await key(input)
  if (prompt) await passTime(2100)
  await paste()
  assert.deepEqual(pty.written, [...(navigate ? ['\x1b[B'] : []), '\r', ...extra, '\x1b[200~' + transferPrompt(data) + '\x1b[201~'])
  await assert.rejects(paste(), /changed/)
}))

for (const { keys, composer, enter } of [
  { keys: ['1'] }, { keys: ['2'] }, { keys: ['2', '\r'] },
  { keys: ['2'], enter: 'once' }, { keys: ['\r'], enter: 'once' },
  { keys: ['2'], enter: 'during loading' }, { keys: ['2'], enter: 'before the activity sample' },
  { keys: ['2'], enter: 'twice' }, { keys: ['2'], enter: 'without a relay' },
  { keys: ['2'], enter: 'during a synchronized repaint' }, { keys: ['2'], enter: 'with a loading footer' },
  { keys: ['2'], enter: 'with a loading footer without a relay' },
  { keys: ['2'], enter: 'then a real submission' },
  { keys: ['1', '\r'], composer: true },
]) test('WSL session transfer handles Copilot ' + JSON.stringify(keys)
  + (composer ? ' in the composer' : enter ? ' then Enter ' + enter : ' at folder trust'), () => fixture(async h => {
  const profile = configureWsl(h)
  const readOnly = enter?.endsWith('without a relay')
  const repaint = enter === 'during a synchronized repaint'
  const early = enter === 'before the activity sample' || repaint
  if (readOnly) profile.permissionPreset = 'read-only'
  h.createTestWindow()
  let verified = !readOnly
  const data: SessionTransfer = { version: 1, cli: 'copilot', partial: false, text: 'Reviewed text' }
  h.stubWsl((_id, request) => {
    if (request.op === 'session-folder') return profile.wsl!.root
    if (request.op === 'launch') return { program: '/bin/copilot', args: ['--session-id=' + SOURCE], sessionId: SOURCE, version: '1', warning: null }
    if (request.op === 'transfer-ready') return verified
  }, path => path)
  h.startableWsl()
  h.stubDeliveryHelpers()
  const id = await h.request<string>('desktop:start-session-transfer', profile.id, 'copilot', data,
    { settings: transferSettings(profile, 'copilot'), worktree: null })
  const pty = h.spawns.at(-1)!
  let idle = true, probes = 0
  if (!readOnly) h.simulateLinuxPrompt(id, async () => {
    probes++
    return { identity: '1'.repeat(64), offset: 0, version: null, mode: null, idle, end: null,
      tool: false, done: false, takeover: false, recorded: false, userMessages: 0 }
  }, true)
  const paste = async () => h.request('desktop:paste-session-transfer', id, data, true)
  const menu = 'Do you trust the files in this folder?\r\n❯ 1. Yes\r\n2. Yes, and remember this folder for future sessions\r\n3. No (Esc)'
  const prompt = '────────\r\n❯ \r\n────────\r\nInteractive · Manual Approval · / commands'
  pty.emitData('\x1b[?2004h' + menu + (composer ? '\r\n' + prompt : ''))
  await waitFor(() => h.screenRows(id), rows => !!rows?.includes(composer ? 'Interactive · Manual Approval · / commands' : '3. No (Esc)'), 'Copilot screen')
  for (const key of keys) await h.request('desktop:write-tab', id, key)
  assert.deepEqual(pty.written, keys)
  if (composer) {
    await assert.rejects(paste(), /changed/)
    return
  }
  await assert.rejects(paste(), /empty CLI prompt/)
  const expected = [...keys]
  const pressEnter = async () => {
    await h.request('desktop:write-tab', id, '\r')
    expected.push('\r')
  }
  if (enter === 'during loading') {
    pty.emitData('\x1b[2J\x1b[HLoading...')
    await waitFor(() => h.screenRows(id), rows => !!rows?.includes('Loading...'), 'loading screen')
    await pause(350) // The static line outlives the startup trust settle period.
    await pressEnter()
  }
  const loading = enter?.startsWith('with a loading footer')
  pty.emitData('\x1b[2J\x1b[H' + (loading ? prompt.replace('/ commands', 'Loading…') : prompt))
  if (early) {
    // Wait for the live xterm buffer, without waiting an entire activity sample.
    for (let i = 0; i < 100 && !h.screenRows(id); i++) await pause(1)
    assert.ok(h.screenRows(id)?.includes('Interactive · Manual Approval · / commands'))
  } else await passTime(2200)
  if (enter && enter !== 'during loading') {
    const activity = async () => (await h.request('desktop:get-state')).tabs.find(tab => tab.id === id)?.screenActivity
    if (loading) await assert.rejects(paste(), /empty CLI prompt/)
    else if (!early) await waitFor(activity, value => value === 'idle', 'empty prompt after trust')
    idle = false
    await pressEnter()
    if (repaint) {
      pty.emitData('\x1b[?2026h\x1b[2J')
      await pause(10)
      assert.equal(h.screenRows(id), null)
      await pressEnter()
    }
    if (enter === 'twice' || enter === 'then a real submission') await pressEnter()
    if (enter === 'then a real submission') {
      await h.request('desktop:write-tab', id, 'hi')
      await pressEnter()
      await assert.rejects(paste(), /changed/)
      return
    }
    await assert.rejects(paste(), /empty CLI prompt/)
    pty.emitData('\x1b[2J\x1b[H' + prompt + (repaint ? '\x1b[?2026l' : ''))
    await passTime(2200)
    if (readOnly) {
      await assert.rejects(paste(), /Could not verify the empty Linux conversation/)
      verified = true
    } else {
      const before = probes
      h.desktopSendTick()
      await waitFor(() => probes, count => count > before, 'Linux prompt check')
      await assert.rejects(paste(), /empty CLI prompt/)
      idle = true
      await waitFor(async () => { h.desktopSendTick(); return activity() }, value => value === 'idle', 'empty Enter recovered')
    }
  }
  await paste()
  assert.deepEqual(pty.written, [...expected, '\x1b[200~' + transferPrompt(data) + '\x1b[201~'])
  await assert.rejects(paste(), /changed/)
}))

test('WSL session transfer distinguishes Codex trust shortcuts from typed prompts', async () => fixture(async h => {
  const profile = configureWsl(h)
  h.createTestWindow()
  const data: SessionTransfer = { version: 1, cli: 'copilot', partial: false, text: 'Reviewed text' }
  h.stubWsl((_id, request) => {
    if (request.op === 'session-folder') return profile.wsl!.root
    if (request.op === 'launch') return { program: '/bin/codex', args: [], sessionId: null, version: '1', warning: null }
    if (request.op === 'transfer-ready') return true
  }, path => path)
  h.startableWsl()
  h.stubDeliveryHelpers()
  const menu = 'Trust this folder?\r\n› 1. Trust and continue\r\n  2. Quit\r\nenter continue · esc quit'
  for (const { inputs, allowed, stale } of [
    { inputs: ['1'], allowed: true },
    { inputs: ['j', 'k', 'y'], allowed: true },
    { inputs: ['11'], allowed: false },
    { inputs: ['1', 'a'], allowed: false },
    { inputs: ['1', '\r', '1'], allowed: false },
    { inputs: ['1'], allowed: false, stale: true },
  ]) {
    const id = await h.request<string>('desktop:start-session-transfer', profile.id, 'codex', data,
      { settings: transferSettings(profile, 'codex'), worktree: null })
    const pty = h.spawns.at(-1)!
    const paste = async () => h.request('desktop:paste-session-transfer', id, data, true)
    pty.emitData('\x1b[?2004h' + menu)
    await waitFor(() => h.screenRows(id), rows => !!rows?.includes('enter continue · esc quit'), 'Codex trust menu')
    if (stale) {
      pty.emitData('\x1b[2J\x1b[HReady for a prompt')
      await waitFor(() => h.screenRows(id), rows => !!rows?.includes('Ready for a prompt'), 'trust menu gone')
    }
    for (const input of inputs) await h.request('desktop:write-tab', id, input)
    await h.request('desktop:write-tab', id, '\r')
    if (!allowed) {
      await assert.rejects(paste(), /changed/)
      assert.deepEqual(pty.written, [...inputs, '\r'])
      continue
    }
    await assert.rejects(paste(), /empty CLI prompt/)
    pty.emitData('\x1b[2J\x1b[HReady for a prompt')
    await pause(350)
    await paste()
    assert.deepEqual(pty.written, [...inputs, '\r', '\x1b[200~' + transferPrompt(data) + '\x1b[201~'])
  }
}))

test('WSL session transfer binds first discovery only and refuses a changed draft during the final Linux check', async () => fixture(async h => {
  const profile = configureWsl(h)
  h.createTestWindow()
  const data = { version: 1, cli: 'copilot', partial: true, text: 'Review' }
  let inspect: () => void = () => {}
  h.stubWsl((_id, raw) => {
    const request = raw as import('./wsl-protocol.js').WslRequest
    if (request.op === 'session-folder') return profile.wsl!.root
    if (request.op === 'launch') return { program: '/bin/' + request.session.cli, args: [], sessionId: null, version: '1', warning: null }
    if (request.op === 'transfer-ready') {
      assert.equal(request.id, SOURCE)
      inspect()
      return true
    }
  }, path => path)
  h.startableWsl()
  h.stubDeliveryHelpers()
  for (const cli of ['codex', 'antigravity'] as const) {
    const start = async () => {
      const id = await h.request<string>('desktop:start-session-transfer', profile.id, cli, data, { settings: transferSettings(profile, cli), worktree: null })
      const pty = h.spawns.at(-1)!
      pty.emitData('\x1b[?2004h')
      h.updateSessionId(id, SOURCE)
      return { id, pty, paste: async () => h.request('desktop:paste-session-transfer', id, data, true) }
    }
    const first = await start()
    await first.paste()
    assert.deepEqual(first.pty.written, ['\x1b[200~' + transferPrompt(data) + '\x1b[201~'])
    const changed = await start()
    h.updateSessionId(changed.id, FORK)
    await assert.rejects(changed.paste(), /changed/)
    const pending = await start()
    inspect = () => { void h.request('desktop:write-tab', pending.id, 'a') }
    await assert.rejects(pending.paste(), /empty CLI prompt|verify the empty/)
    assert.deepEqual(pending.pty.written, ['a'])
    await h.request('desktop:write-tab', pending.id, '\r')
    inspect = () => {}
    await assert.rejects(pending.paste(), /changed/)
  }
}))

test('session transfer resolves only catalog entries in the main window and can read closed history offline', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.tabs = [{ title: 'Fixture', lastSessionId: SOURCE }]
  harness.createTestWindow()
  await harness.restore()
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const [entry] = (await harness.request<DesktopSessionsPage>('desktop:list-desktop-sessions', query)).rows
  assert.ok(entry)
  const tab = (await harness.request<DesktopState>('desktop:get-state')).tabs[0]!
  const preview = (id: string) => harness.request<import('./session-transfer-format.js').SessionTransfer>('desktop:preview-session-transfer', id)
  await assert.rejects(async () => preview('../outside'), /Invalid/)
  await assert.rejects(async () => preview(SOURCE), /unavailable/)
  assert.equal((await preview(entry.id)).text, '')
  await harness.request('desktop:pop-out-tab', tab.id)
  await assert.rejects(async () => harness.requestIn(tab.id, 'desktop:preview-session-transfer', entry.id), /main window/)
  harness.windowFor(tab.id).close()
  await harness.request('desktop:close-tab', tab.id)
  const store = join(directory, 'session-state', SOURCE)
  await mkdir(store, { recursive: true })
  await writeFile(join(store, 'events.jsonl'), [
    { type: 'session.start', data: { sessionId: SOURCE, context: { cwd: directory } } },
    { type: 'user.message', data: { content: 'Review the goal' } },
  ].map(value => JSON.stringify(value)).join('\n'))
  assert.equal((await preview(entry.id)).text, 'User\nReview the goal')
  assert.equal((await harness.request<DesktopState>('desktop:get-state')).tabs.length, 0)
}))

test('session transfer targets the created tab despite focus changes and pastes a full reviewed prompt once without Enter', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.createTestWindow()
  const data: SessionTransfer = { version: 1, cli: 'copilot', partial: true, text: 'User\n' + 'a'.repeat(MAX_TRANSFER_CHARS - 10) + '\nDone' }
  const start = () => h.request<string>('desktop:start-session-transfer', profile.id, 'copilot', data, { settings: transferSettings(profile, 'copilot'), worktree: null })
  h.setNextSpawn(async () => { throw new Error('startup failed') })
  await assert.rejects(start(), /startup failed/)
  assert.equal((await h.request('desktop:get-state')).tabs.length, 0)
  let release!: () => void, entered!: () => void
  const started = new Promise<void>(resolve => { entered = resolve })
  h.setNextSpawn(() => { entered(); return new Promise<void>(resolve => { release = resolve }) })
  const opening = start()
  await started
  const other = await h.request('desktop:create-tab', 'new', profile.id)
  release()
  const id = await opening
  const state = await h.request('desktop:get-state')
  assert.equal(state.activeTabId, other.activeTabId)
  assert.notEqual(id, state.activeTabId)
  assert.ok(state.tabs.some(tab => tab.id === id))
  assert.ok(!JSON.stringify(state).includes('a'.repeat(100)))
  const spawn = h.spawns.at(-1)!
  const paste = (confirmed = true) => h.request('desktop:paste-session-transfer', id, data, confirmed)
  await assert.rejects(async () => paste(), /Return to the imported session/)
  await assert.rejects(async () => h.request('desktop:paste-session-transfer', state.activeTabId, data, true), /changed/)
  await h.request('desktop:activate-tab', id)
  await assert.rejects(async () => paste(), /empty CLI prompt/)
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await assert.rejects(async () => paste(false), /empty CLI prompt/)
  await assert.rejects(async () => h.request('desktop:paste-session-transfer', id, { ...data, text: 'different' }, true), /changed/)
  await assert.rejects(async () => h.request('desktop:paste-session-transfer', id, { ...data, text: 'unsafe\x1b[201~' }, true), /Invalid/)
  await h.request('desktop:pop-out-tab', id)
  await assert.rejects(async () => paste(), /main window/)
  await assert.rejects(async () => h.requestIn(id, 'desktop:paste-session-transfer', id, data, true), /main window/)
  h.windowFor(id).close()
  await h.request('desktop:activate-tab', id)
  assert.deepEqual(h.spawns.map(item => item.written), [[], []])
  // A sandboxed email body loads in a subframe of the same page.
  h.windowFor().webContents.emit('did-start-loading')
  h.windowFor().webContents.emit('did-frame-navigate', {}, 'about:srcdoc', -1, '', false)
  await paste()
  await assert.rejects(async () => paste(), /changed/)
  assert.deepEqual(spawn.written, ['\x1b[200~' + transferPrompt(data) + '\x1b[201~'])
  assert.deepEqual(h.spawns[0]!.written, [])
}))

test('session transfer respects trust screens, drafts, approvals, dismissal and conversation changes across CLIs', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.createTestWindow()
  h.mockOtherCliSideChat()
  const data: SessionTransfer = { version: 1, cli: 'copilot', partial: false, text: 'Review this\nnext step' }
  const start = async (cli: SessionCli) => {
    const id = await h.request<string>('desktop:start-session-transfer', profile.id, cli, data, { settings: transferSettings(profile, cli), worktree: null })
    const spawn = h.spawns.at(-1)!
    spawn.emitData('\x1b[?2004h')
    return { id, spawn, paste: async () => h.request('desktop:paste-session-transfer', id, data, true) }
  }
  for (const cli of ['copilot', 'codex'] as const) {
    const { id, spawn, paste } = await start(cli)
    spawn.emitData('Do you trust this folder?')
    await assert.rejects(paste(), /empty CLI prompt/)
    await h.request('desktop:dismiss-session-transfer', id)
    await assert.rejects(paste(), /changed/)
    assert.deepEqual(spawn.written, [])
  }
  const claude = await start('claude')
  const rule = '─'.repeat(32)
  const draw = async (lines: string[], expected: string) => {
    claude.spawn.emitData('\x1b[2J\x1b[H' + lines.join('\r\n'))
    await waitFor(async () => (await h.request('desktop:get-state')).tabs.find(tab => tab.id === claude.id)?.screenActivity,
      state => state === expected, 'Claude screen ' + expected)
  }
  await draw([rule, '❯', rule, '⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt'], 'working')
  await assert.rejects(claude.paste(), /empty CLI prompt/)
  await draw(['Do you want to proceed?', '❯ 1. Yes', '2. No', 'Esc to cancel'], 'approval-needed')
  await assert.rejects(claude.paste(), /empty CLI prompt/)
  await draw([rule, '❯', rule, '? for shortcuts'], 'idle')
  await h.request('desktop:write-tab', claude.id, 'existing draft')
  await assert.rejects(claude.paste(), /empty CLI prompt/)
  await h.request('desktop:write-tab', claude.id, '\x03')
  await claude.paste()
  assert.deepEqual(claude.spawn.written, ['existing draft', '\x03', '\x1b[200~' + transferPrompt(data) + '\x1b[201~'])
  const changed = await start('copilot')
  h.updateSession(changed.id, 'busy')
  await assert.rejects(changed.paste(), /empty CLI prompt/)
  h.updateSession(changed.id, 'idle')
  h.updateSession(changed.id, 'approval')
  await assert.rejects(changed.paste(), /empty CLI prompt/)
  h.updateSessionId(changed.id, SOURCE)
  await assert.rejects(changed.paste(), /changed/)
  assert.deepEqual(changed.spawn.written, [])
  const pending = await start('copilot')
  h.updateSession(pending.id, 'pending')
  await assert.rejects(pending.paste(), /changed/)
  const reloaded = await start('antigravity')
  h.windowFor().webContents.emit('did-navigate')
  await assert.rejects(reloaded.paste(), /changed/)
  const restarted = await start('copilot')
  await h.request('desktop:restart-tab', restarted.id)
  h.spawns.at(-1)!.emitData('\x1b[?2004h')
  await assert.rejects(restarted.paste(), /changed/)
}))
