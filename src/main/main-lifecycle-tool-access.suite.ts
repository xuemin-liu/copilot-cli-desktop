import assert from 'node:assert/strict'
import {
  access,
  readdir,
  readFile,
} from 'node:fs/promises'
import {
  dirname,
  join,
} from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import { DEFAULT_DESKTOP_CONFIG } from './desktop-config.js'
import type { DesktopState } from './types.js'
import { SESSION_CLIS } from './session-cli.js'
import { RecordingLog } from './browser-recording.js'
import {
  fixture,
  FORK,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  configureWsl,
  SOURCE,
  waitFor,
} from './main-lifecycle.helpers.suite.js'

test('WSL terminal helper scopes saved panes to one session and distribution and cannot reconnect them', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const request = h.savedWslTerminals(profile.id)
  assert.deepEqual(await request('first', { action: 'list' }), [])
  for (const id of ['shared', 'other', 'different']) {
    for (const action of ['read', 'write', 'interrupt']) {
      await assert.rejects(request('first', action === 'write' ? { action, id, text: 'ls -A\r' } : { action, id }), /does not belong/)
    }
  }
  const list = await request('second', { action: 'list' })
  assert.ok(Array.isArray(list))
  assert.deepEqual(list.map(t => [t.id, t.status]), [['other', 'disconnected']])
  assert.deepEqual(await request('second', { action: 'read', id: 'other' }),
    { id: 'other', status: 'disconnected', generation: '', cursor: 0, start: 0, output: '' })
  await assert.rejects(request('second', { action: 'write', id: 'other', text: 'ls -A\r' }), /not connected/)
  await assert.rejects(request('second', { action: 'restart', id: 'other' }), /permits only/)
}))

const wslTerminal = (action: string, id?: string, text?: string) => ({ kind: 'terminal', request: { action, ...(id ? { id } : {}), ...(text === undefined ? {} : { text }) } })
const wslBrowser = (command: string, ...args: string[]) => ({ kind: 'browser', command, args })

for (const cli of SESSION_CLIS) test(`WSL ${cli} tools follow its own permissions, whichever raw request a process sends`, async () => fixture(async h => {
  const profile = configureWsl(h)
  const id = await h.createWslCli(profile.id, cli)
  const tab = async () => (await h.request<DesktopState>('desktop:get-state')).tabs.find(t => t.id === id)!
  assert.equal((await tab()).wslSessionTools, cli === 'copilot' ? 'restart' : 'restricted', 'the harness tab starts with a Copilot permission preset')
  for (const launch of [{ cli: cli === 'claude' ? 'codex' as const : 'claude' as const }, { root: '/home/u/repo.worktrees/other' }]) {
    assert.equal(h.wslTools(id, launch), null, 'a launch of another CLI or folder gets no tools')
  }
  const tools = h.wslTools(id)!
  assert.equal((await tab()).wslSessionTools, 'ready')
  assert.equal(tools.terminal, cli === 'copilot' || cli === 'codex')
  assert.match((await tools.ask(wslBrowser('tabs'))).message, /Open a Browser tab/)
  assert.deepEqual(JSON.parse((await tools.ask(wslBrowser('recordings'))).message).recordings, [])
  const listed = await tools.ask(wslTerminal('list'))
  if (cli === 'copilot') assert.deepEqual(JSON.parse(listed.message).map((t: { id: string }) => t.id), ['own', 'pane'])
  else {
    assert.deepEqual([listed.ok, listed.rejected], [false, true])
    assert.match(listed.message, cli === 'codex' ? /Allow terminal.*Ubuntu/ : /launched it with Allow all/)
    assert.equal((await tools.ask(wslTerminal('write', 'own', 'pwd\r'))).ok, false)
    assert.deepEqual(tools.writes, [])
  }
  // Every CLI can write notes on the Git diff, but Codex only through the tools that its sandbox does not block.
  const notes = await tools.ask({ kind: 'git-notes', request: { action: 'current' } })
  assert.equal(/Codex needs its Desktop session tools/.test(notes.message), cli === 'codex', 'only Codex waits until it accepted its tools')
  if (cli === 'codex') {
    for (const accepted of [false, true]) {
      assert.equal((await tab()).gitNotesReady, false)
      tools.codexTools(accepted)
    }
    assert.doesNotMatch((await tools.ask({ kind: 'git-notes', request: { action: 'current' } })).message, /needs its Desktop session tools/)
  }
  assert.equal((await tab()).gitNotesReady, true)
  await assert.doesNotReject(tools.ask(wslTerminal('close', 'own')))
  tools.close()
  assert.equal((await tab()).wslSessionTools, 'restart')
  assert.equal((await tab()).gitNotesReady, false)
  assert.match((await tools.ask(wslBrowser('recordings'))).message, /original running WSL session/)
}))

for (const cli of ['codex', 'claude', 'antigravity'] as const) test(`WSL ${cli} launched with Allow all reaches only its own panes, and nothing after its process or conversation changed`, async () => fixture(async h => {
  const profile = configureWsl(h)
  const launch = async (sessionId?: string | null) => {
    const id = await h.createWslCli(profile.id, cli)
    return { id, tools: h.wslTools(id, { config: { approval: 'allow-all' }, ...(sessionId === undefined ? {} : { sessionId }) })! }
  }
  const { id, tools } = await launch(null)
  assert.equal(tools.terminal, true)
  assert.deepEqual(JSON.parse((await tools.ask(wslTerminal('list'))).message).map((t: { id: string }) => t.id), ['own', 'pane'])
  for (const target of ['shared', 'foreign', 'ssh', 'windows', 'rocky']) {
    assert.match((await tools.ask(wslTerminal('write', target, 'bad'))).message, /does not belong/)
  }
  for (const action of ['create', 'close', 'restart', 'broadcast', 'split']) assert.equal((await tools.ask(wslTerminal(action, 'own'))).ok, false)
  assert.equal((await tools.ask(wslTerminal('write', 'pane', 'pwd\r'))).ok, true)
  assert.deepEqual(tools.writes, ['pane:pwd\r'])
  // The first ID of a new conversation belongs to this process. Any other ends its access for good.
  h.updateSessionId(id, FORK)
  assert.equal((await tools.ask(wslTerminal('list'))).ok, true)
  h.updateSessionId(id, SOURCE)
  assert.equal((await tools.ask(wslTerminal('list'))).ok, false)
  h.updateSessionId(id, FORK)
  assert.equal((await tools.ask(wslTerminal('list'))).ok, false, 'returning to the first conversation restores nothing')

  const second = await launch()
  second.tools.during = () => { second.tools.replaceProcess(); second.tools.during = undefined }
  const late = await second.tools.ask(wslTerminal('read', 'own'))
  assert.deepEqual([late.ok, late.rejected], [false, undefined])
  assert.doesNotMatch(late.message, /ready/, 'output read while the process was replaced stays in Desktop')
  assert.equal((await second.tools.ask(wslTerminal('write', 'own', 'bad'))).ok, false)
  assert.deepEqual(second.tools.writes, [])
}))

test('a WSL Codex terminal grant names its distribution and ends with revoke, disconnect or a replaced process', async () => fixture(async h => {
  const profile = configureWsl(h)
  h.createTestWindow()
  const id = await h.createWslCli(profile.id, 'codex')
  const tools = h.wslTools(id, { sessionId: null })!
  const access = async () => (await h.request<DesktopState>('desktop:get-state')).tabs.find(t => t.id === id)!.terminalAccess
  const set = (enabled: boolean) => h.request('desktop:codex-terminal-access', id, enabled)
  const list = async () => (await tools.ask(wslTerminal('list'))).ok
  assert.equal(await access(), 'available')
  tools.codexTools(false)
  assert.equal((await h.request<DesktopState>('desktop:get-state')).tabs.find(t => t.id === id)!.terminalShellOnly, true)
  h.answerMessageBoxes(0)
  await set(true)
  assert.equal(await list(), false)
  const asked = h.answerMessageBoxes(1) as { message: string; detail: string }[]
  await set(true)
  assert.match(asked[0]!.message, /WSL terminals in Ubuntu/)
  assert.match(asked[0]!.detail, /outside its sandbox.*\/clear, \/resume or \/permissions.*does not revoke/)
  assert.equal(await access(), 'granted')
  assert.equal(await list(), true)
  assert.match((await tools.ask(wslTerminal('write', 'shared', 'bad'))).message, /does not belong/)
  h.updateSessionId(id, FORK)
  assert.equal(await list(), true, 'finding the first conversation keeps the grant')
  tools.during = () => { tools.during = undefined; void set(false) }
  assert.equal((await tools.ask(wslTerminal('read', 'own'))).ok, false, 'a revoke during a read withholds its output')
  assert.equal(await list(), false)
  await set(true)
  assert.equal(await list(), true)
  h.updateSessionId(id, SOURCE)
  assert.equal(await list(), false)
  assert.equal(await access(), 'restart')
  await assert.rejects(set(true), /cannot be changed/)

  const other = await h.createWslCli(profile.id, 'codex')
  const replaced = h.wslTools(other)!
  h.answerMessageBoxes(1, () => { replaced.replaceProcess() })
  await assert.rejects(h.request('desktop:codex-terminal-access', other, true), /connection changed|Invalid terminal access target/)
  assert.equal((await replaced.ask(wslTerminal('list'))).ok, false)
}))

test('a WSL session reads only the recording added to its prompt, also with no page open, and not after a restart', async () => fixture(async h => {
  const profile = configureWsl(h)
  const recording = (id: string) => new RecordingLog(id, { labels: true, includeText: false }, Date.now(), 'Open a study')
  for (const cli of SESSION_CLIS) {
    const id = await h.createWslCli(profile.id, cli)
    const tools = h.wslTools(id)!
    tools.codexTools(cli === 'codex')
    const { prompt, share } = tools.record(recording('r100001'))
    const read = () => tools.ask(wslBrowser('recording', 'r100001'))
    assert.match((await read()).message, /Only recordings the user added/)
    assert.throws(share, /restarted before the recording was shared/, 'nothing is shared before its text went to this process')
    assert.match(prompt(), cli === 'codex' ? /session_browser_inspect with command recording and args \["r100001"\]/ : /COPILOT_DESKTOP_BROWSER_HELPER with recording r100001/)
    assert.equal((await read()).ok, false)
    share()
    assert.equal(JSON.parse((await read()).message).name, 'Open a study')
    assert.deepEqual(JSON.parse((await tools.ask(wslBrowser('recordings'))).message).recordings.map((r: { id: string }) => r.id), ['r100001'])
    const late = tools.record(recording('r100002'))
    late.prompt()
    tools.close()
    const next = h.wslTools(id)!
    assert.throws(late.share, /restarted before the recording was shared/)
    for (const id of ['r100001', 'r100002']) assert.equal((await next.ask(wslBrowser('recording', id))).ok, false, 'the next process did not get it')
    assert.deepEqual(JSON.parse((await next.ask(wslBrowser('recordings'))).message).recordings, [])
    next.close()
  }
}))

test('Windows Codex General terminal discovery and input follow the live grant across restarts', { skip: process.platform !== 'win32' }, async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [{ ...profile, general: true }], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.mockOtherCliSideChat()
  h.mockMeetingArgs(['-c', 'mcp_servers.copilot-meeting.url=http://localhost'])
  h.allowTerminalMcp(true)
  const id = (await h.request<DesktopState>('desktop:create-tab', 'new', profile.id, undefined, { cli: 'codex' })).activeTabId!
  const latest = () => h.spawns.at(-1)!
  const scriptArg = () => latest().args.find(arg => arg.includes('terminal-mcp.ps1'))
  const original = scriptArg()
  assert.ok(original)
  const path = latest().env.COPILOT_DESKTOP_TERMINAL_STATE!
  const { port, token } = JSON.parse(await readFile(path, 'utf8'))
  assert.ok(!latest().args.join(' ').includes(token))
  assert.ok(!Object.values(latest().env).includes(token))
  const call = async (action: string, args: object = {}) => {
    const response = await fetch(`http://127.0.0.1:${port}/terminal/mcp`, {
      method: 'POST', headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'session_terminal', arguments: { action, ...args } } }),
    })
    assert.equal(response.status, 200)
    return (await response.json() as { result: { content: { text: string }[] } }).result.content[0]!.text
  }
  assert.match(await call('list'), /Allow terminal.*WSL/)
  const notes = async (action: string) => {
    const response = await fetch(`http://127.0.0.1:${port}/terminal/mcp`, {
      method: 'POST', headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'session_git_notes_read', arguments: { action } } }),
    })
    return (await response.json() as { result: { isError?: boolean; content: { text: string }[] } }).result
  }
  const listed = await notes('list')
  assert.doesNotMatch(listed.content[0]!.text, /Allow terminal|unavailable|eligible/, 'notes need no terminal grant: ' + listed.content[0]!.text)
  h.answerMessageBoxes(1)
  await h.request('desktop:codex-terminal-access', id, true)
  assert.equal(await call('list'), '[]')
  const writes = h.mockSessionTerminals(profile.id, id)
  assert.deepEqual(JSON.parse(await call('list')).map((tab: { id: string }) => tab.id), ['own', 'pane'])
  assert.match(await call('read', { id: 'pane' }), /ready/)
  for (const target of ['rocky', 'foreign', 'shared', 'remote']) assert.match(await call('write', { id: target, text: 'bad' }), /does not belong/)
  await call('write', { id: 'pane', text: 'ls -A' })
  await h.request('desktop:codex-terminal-access', id, false)
  assert.match(await call('write', { id: 'pane', text: '\r' }), /Allow terminal/)
  assert.deepEqual(writes, ['pane:ls -A'])
  h.answerMessageBoxes(1)
  await h.request('desktop:codex-terminal-access', id, true)
  const restarted = await h.request<DesktopState>('desktop:restart-tab', id)
  assert.ok(scriptArg() && scriptArg() !== original)
  assert.ok(latest().args.includes('mcp_servers.copilot-meeting.url=http://localhost'))
  assert.equal(restarted.tabs.find(tab => tab.id === id)?.terminalAccess, 'available')
  await assert.rejects(access(path))
  h.allowTerminalMcp(false)
  const fallback = await h.request<DesktopState>('desktop:restart-tab', id)
  assert.equal(scriptArg(), undefined)
  assert.equal(fallback.tabs.find(tab => tab.id === id)?.terminalShellOnly, true)
  await access(latest().env.COPILOT_DESKTOP_TERMINAL_HELPER!)
}))

test('Codex voice retries require fresh output and the same focused process and stop after three writes', { skip: process.platform !== 'win32' }, async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.createTestWindow()
  h.mockOtherCliSideChat()
  const state = await h.request<DesktopState>('desktop:create-tab', 'new', profile.id, undefined, { cli: 'codex' })
  const id = state.activeTabId!
  const terminal = h.spawns.at(-1)!
  terminal.pid = 1234
  const win = h.windowFor() as unknown as { isFocused(): boolean }
  win.isFocused = () => true
  const type = (data: string) => h.request<{ voiceArmed?: boolean }>('desktop:write-tab', id, data)
  const retry = (seq: number, pid = 1234) => h.request('desktop:retry-codex-voice', id, pid, seq)
  const draw = (rows: string) => terminal.emitData('\x1b[?2004h\x1b[2J\x1b[H' + rows)
  const submit = async (command: string) => {
    await type(command)
    draw('› /voice')
    await waitFor(() => h.voiceFrame(id), frame => !!frame?.command, 'Codex command echo')
    assert.equal((await type('\r')).voiceArmed === true, command === '/voice')
  }
  const fail = async (count: number) => {
    draw('■ Failed to start voice mode: voice transport could not connect\r\n\r\n'.repeat(count)
      + '  Local  ctrl+x b cycle\r\n\r\n› \x1b[2mAsk Codex to do anything\x1b[0m\x1b[3G')
    await waitFor(() => h.voiceFrame(id), frame => !!frame?.failed && frame.failures === count, 'Codex voice error')
    return (await h.request<{ sequence: number }>('desktop:get-tab-snapshot', id)).sequence
  }
  await submit('\x1b[A')
  assert.equal(await retry(await fail(1)), false)
  await submit('/voice stop')
  assert.equal(await retry(await fail(1)), false)
  await submit('/voice')
  const seq = await fail(1)
  assert.equal(await retry(seq - 1), false)
  assert.equal(await retry(seq, 999), false)
  win.isFocused = () => false
  assert.equal(await retry(seq), false)
  win.isFocused = () => true
  await type('draft')
  assert.equal(await retry(seq), false)
  await type('\x03')
  await submit('/voice')
  const before = terminal.written.length
  for (const count of [1, 2, 3]) {
    assert.equal(await retry(await fail(count)), true)
    assert.equal(await retry(await fail(count)), false, 'redraw is not a new failure')
  }
  assert.equal(await retry(await fail(4)), false)
  assert.deepEqual(terminal.written.slice(before), Array(3).fill('\x1b[200~/voice\x1b[201~\r'))

  // The PTY headless terminal keeps no scrollback. Move the old failure and
  // end notice off screen by appending lines without clearing or homing.
  await type('/voice')
  const error = '■ Failed to start voice mode: voice transport could not connect\r\n\r\n'
  terminal.emitData('\r\n' + error + '• Voice conversation ended.\r\n'
    + 'transcript\r\n'.repeat(terminal.rows - 4) + '› /voice')
  await waitFor(() => h.voiceFrame(id), frame => !!frame?.command && frame.failures === 1, 'inline command')
  assert.equal((await type('\r')).voiceArmed, true)
  terminal.emitData('\r\n' + error + '  Local  ctrl+x b cycle\r\n\r\n› \x1b[2mAsk Codex to do anything\x1b[0m\x1b[3G')
  await waitFor(() => h.voiceFrame(id), frame => !!frame?.failed && frame.failures === 1, 'scrolled failure')
  assert.equal(await retry((await h.request<{ sequence: number }>('desktop:get-tab-snapshot', id)).sequence), true)
}))

test('Codex terminal grants apply only to the confirmed process and its own local terminals', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.createTestWindow()
  h.mockOtherCliSideChat()
  const launch = async () => (await h.request<DesktopState>('desktop:create-tab', 'new', profile.id, undefined, { cli: 'codex' })).activeTabId!
  const endpoint = async () => {
    const { port, token } = JSON.parse(await readFile(h.spawns.at(-1)!.env.COPILOT_DESKTOP_TERMINAL_STATE!, 'utf8'))
    return (action = 'list', id = 'own') => fetch(`http://127.0.0.1:${port}/terminal`, {
      method: 'POST', headers: { authorization: `Bearer ${token}` },
      body: JSON.stringify({ action, id, text: 'hello' }),
    })
  }
  await launch()
  const other = await endpoint()
  const id = await launch()
  const call = await endpoint()
  const writes = h.mockSessionTerminals(profile.id, id)
  const set = (enabled: boolean) => h.request('desktop:codex-terminal-access', id, enabled)
  const status = async () => (await h.request<DesktopState>('desktop:get-state')).tabs.find(t => t.id === id)?.terminalAccess
  assert.equal(await status(), 'available')
  assert.match(await (await call()).text(), /Allow terminal/)
  h.answerMessageBoxes(0)
  await set(true)
  assert.equal((await call('write')).status, 409)
  h.answerMessageBoxes(1)
  await set(true)
  assert.equal(await status(), 'granted')
  assert.equal((await other()).status, 409)
  assert.deepEqual((await (await call()).json() as { id: string }[]).map(t => t.id), ['own', 'pane'])
  assert.equal((await (await call('read')).json() as { output: string }).output, 'ready')
  assert.equal((await call('write')).status, 200)
  for (const target of ['shared', 'foreign', 'remote', 'rocky']) assert.equal((await call('write', target)).status, 409)
  for (const action of ['create', 'close', 'restart', 'broadcast', 'split']) assert.equal((await call(action)).status, 409)
  await set(false)
  assert.equal((await call('write')).status, 409)
  assert.deepEqual(writes, ['own:hello'])
  await set(true)
  const restart = async () => { await h.request('desktop:restart-tab', id) }
  await restart()
  assert.equal((await (await endpoint())()).status, 409)
  h.answerMessageBoxes(0, restart)
  await set(true)
  assert.equal(await status(), 'available')
  h.answerMessageBoxes(1, restart)
  await assert.rejects(set(true), /Invalid terminal access target|connection changed/)
  assert.equal(await status(), 'available')
}))

test('local harnesses receive a process-owned browser helper and rotate it on restart', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  harness.createTestWindow()
  harness.mockOtherCliSideChat()
  const inherited = 'COPILOT_DESKTOP_CONTROL_STATE'
  const previous = process.env[inherited]
  process.env[inherited] = join(directory, 'unrelated-control.json')
  const call = async (path: string, route: string, method = 'GET') => {
    const { port, token } = JSON.parse(await readFile(path, 'utf8'))
    return fetch(`http://127.0.0.1:${port}${route}`, { method, headers: {
      authorization: `Bearer ${token}`, ...(method === 'POST' ? { 'content-type': 'application/json' } : {}),
    }, ...(method === 'POST' ? { body: '{"action":"list"}' } : {}) })
  }
  try {
    for (const cli of [undefined, 'codex', 'claude', 'antigravity'] as const) {
      const state = await harness.request<DesktopState>('desktop:create-tab', 'new', profile.id, undefined, cli ? { cli } : undefined)
      const tabId = state.activeTabId!
      const original = harness.spawns.at(-1)!
      const path = original.env.COPILOT_DESKTOP_BROWSER_STATE!
      await access(original.env.COPILOT_DESKTOP_BROWSER_HELPER!)
      assert.match(await readFile(original.env.COPILOT_DESKTOP_BROWSER_GUIDE!, 'utf8'), /reading|recording r123456/i)
      assert.equal(original.env.COPILOT_DESKTOP_TERMINAL_STATE, cli && cli !== 'codex' ? undefined : path)
      if (cli === 'codex') {
        await access(original.env.COPILOT_DESKTOP_TERMINAL_HELPER!)
        assert.match(await readFile(original.env.COPILOT_DESKTOP_TERMINAL_GUIDE!, 'utf8'), /Allow terminal/)
      } else if (cli) await assert.rejects(harness.request('desktop:codex-terminal-access', tabId, true))
      assert.equal(original.env[inherited], undefined)
      assert.equal((await call(path, '/read/recordings')).status, 200)
      assert.equal((await call(path, '/terminal', 'POST')).status, cli ? 409 : 200)
      harness.failNextSessionToolPreparation()
      await assert.rejects(harness.request('desktop:restart-tab', tabId), /Session tool endpoint unavailable/)
      assert.equal(original.stopped, false)
      assert.equal((await call(path, '/read/recordings')).status, 200)
      await harness.request('desktop:restart-tab', tabId)
      const restarted = harness.spawns.at(-1)!.env.COPILOT_DESKTOP_BROWSER_STATE!
      assert.notEqual(restarted, path)
      assert.equal(original.stopped, true)
      await assert.rejects(access(path))
      assert.equal((await call(restarted, '/read/recordings')).status, 200)
      await harness.request('desktop:unload-tab', tabId)
      await assert.rejects(access(restarted))
      harness.failNextSessionToolPreparation()
      const withoutHelper = await harness.request<DesktopState>('desktop:restart-tab', tabId)
      assert.equal(withoutHelper.tabs.find(tab => tab.id === tabId)?.status, 'running')
      assert.equal(harness.spawns.at(-1)!.env.COPILOT_DESKTOP_BROWSER_STATE, undefined)
      if (cli === 'codex') {
        assert.equal(withoutHelper.tabs.find(tab => tab.id === tabId)?.terminalAccess, 'restart')
        await assert.rejects(harness.request('desktop:codex-terminal-access', tabId, true))
      }
      const helperlessProcess = harness.spawns.at(-1)!
      harness.failNextSessionToolPreparation()
      const helperlessRestart = await harness.request<DesktopState>('desktop:restart-tab', tabId)
      assert.equal(helperlessRestart.tabs.find(tab => tab.id === tabId)?.status, 'running')
      assert.equal(helperlessProcess.stopped, true)
      assert.equal(harness.spawns.at(-1)!.env.COPILOT_DESKTOP_BROWSER_STATE, undefined)
      await harness.request('desktop:restart-tab', tabId)
      const resumed = harness.spawns.at(-1)!.env.COPILOT_DESKTOP_BROWSER_STATE!
      assert.notEqual(resumed, restarted)
      assert.equal((await call(resumed, '/read/recordings')).status, 200)
      harness.setNextSpawn(async () => { throw new Error('Launch failed') })
      await assert.rejects(harness.request('desktop:restart-tab', tabId), /Launch failed/)
      await assert.rejects(access(resumed))
      const processDirectories = (await readdir(dirname(dirname(resumed)))).filter(name => name.startsWith('process-'))
      assert.deepEqual(processDirectories, [], 'the failed process keeps no helper directory')
      await harness.request('desktop:close-tab', tabId)
    }
  } finally {
    if (previous === undefined) delete process.env[inherited]
    else process.env[inherited] = previous
  }
}))

test('WSL diff notes follow their process into a new conversation, while every other tool stops there', async () => fixture(async h => {
  const profile = configureWsl(h)
  const id = await h.createWslCli(profile.id, 'copilot')
  const tab = async () => (await h.request<DesktopState>('desktop:get-state')).tabs.find(t => t.id === id)!
  const tools = h.wslTools(id, { sessionId: SOURCE })!
  const notes = (caller?: string) => tools.ask({ kind: 'git-notes', request: { action: 'current' } }, caller)
  // No diff is open here, so the notes service itself answers. A refused connection says to use the original session.
  const reached = /No file diff is currently open/
  assert.match((await notes('process')).message, reached)
  assert.equal((await tools.ask(wslTerminal('list'))).ok, true)
  // As after /new or /clear.
  h.updateSessionId(id, FORK)
  assert.match((await notes('process')).message, reached)
  assert.equal((await tab()).gitNotesReady, true, 'the panel still offers this session')
  for (const other of [wslTerminal('list'), wslBrowser('tabs')]) {
    assert.match((await tools.ask(other)).message, /original running WSL session/)
    assert.equal((await tools.ask(other, 'process')).ok, false)
  }
  tools.replaceProcess()
  assert.match((await notes('process')).message, /original running WSL session/)
  assert.equal((await tab()).gitNotesReady, false)
}))
