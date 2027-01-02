import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
  type DesktopConfig,
  readDesktopConfig,
} from './desktop-config.js'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import {
  CODEX_SIDE_CHAT_ARGS,
  codexBuiltInMcpOffArgs,
} from './side-chat.js'
import type { RestoredTab } from './types.js'
import {
  fixture,
  FORK,
  type Harness,
} from './main-lifecycle.harness.suite.js'
import {
  CODEX_FORK,
  configure,
  SOURCE,
} from './main-lifecycle.helpers.suite.js'

const CLAUDE_RESTRICTIONS = ['--tools', 'Read,Grep,Glob', '--strict-mcp-config']

function assertSideChatEnvironment(env: NodeJS.ProcessEnv | undefined): void {
  assert.ok(!env?.COPILOT_DESKTOP_PR_TOOLS, 'a side chat gets no PR workflow helpers')
  assert.ok(!env?.COPILOT_DESKTOP_PR_STATE)
}

test('a Claude Code tab forks a side chat that keeps its restrictions, its fork and its folder on every restart', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const { folders } = h.mockOtherCliSideChat()
  profile.otherCli = { claude: { approval: 'allow-all', model: 'opus' } }
  const created = await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'claude' })
  const mainId = created.activeTabId!
  const main = created.tabs.find((tab) => tab.id === mainId)!
  const source = main.lastSessionId!
  assert.equal(main.canFork, true)
  assert.ok(h.spawns[0]!.args.includes('--dangerously-skip-permissions'))

  // An unstored id that is not the tab's own may be mistyped: it is refused, never opened empty.
  await assert.rejects(h.request('desktop:fork-side-chat', mainId, CODEX_FORK, 'Side'), /has not stored session .* yet/)
  folders.set(`claude:${source}`, join(directory, 'elsewhere'))
  await assert.rejects(h.request('desktop:fork-side-chat', mainId, source, 'Side'), /ran in .*elsewhere, not in/)
  folders.set(`claude:${source}`, directory)
  // The tab's own id in another case is looked up, and forked, as the desktop spelled it.
  const opened = await h.request('desktop:fork-side-chat', mainId, source.toUpperCase(), 'Side')
  const side = opened.tabs.find((tab) => tab.sideChat)!
  const child = side.lastSessionId!
  assert.notEqual(child, source)
  assert.equal(side.cli, 'claude')
  assert.equal(side.sideParentTabId, mainId)
  assert.equal(side.sideForkSourceId, source)
  assert.equal(side.canFork, false)
  assert.match(side.permissionWarning ?? '', /Read, Grep and Glob only; no MCP servers/)
  assert.deepEqual(side.otherCliConfig, { model: 'opus' }, 'only the model reaches the side chat, never the approval mode')
  assert.equal(opened.tabs.find((tab) => tab.id === mainId)!.canFork, true)
  const forkArgs = ['--model', 'opus', ...CLAUDE_RESTRICTIONS, '--resume', source, '--fork-session', '--session-id', child]
  assert.deepEqual(h.spawns.at(-1)!.args, forkArgs)
  assertSideChatEnvironment(h.spawns.at(-1)!.env)
  await assert.rejects(h.request('desktop:fork-side-chat', mainId, source, 'Again'), /already has a side chat/)

  // Never used: it forks again into the same id. Once stored, it resumes it.
  await h.request('desktop:restart-tab', side.id)
  assert.deepEqual(h.spawns.at(-1)!.args, forkArgs)
  folders.set(`claude:${child}`, directory)
  profile.otherCli = { claude: { approval: 'allow-all' } }
  const restarted = await h.request('desktop:restart-tab', side.id)
  assert.deepEqual(h.spawns.at(-1)!.args, ['--model', 'opus', ...CLAUDE_RESTRICTIONS, '--resume', child])
  assertSideChatEnvironment(h.spawns.at(-1)!.env)
  const after = restarted.tabs.find((tab) => tab.id === side.id)!
  assert.equal(after.canFork, false)
  assert.match(after.permissionWarning ?? '', /Read, Grep and Glob only/)
  assert.equal(restarted.tabs.find((tab) => tab.id === mainId)!.canFork, true)

  await h.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  const savedSide = saved.profiles[0]!.tabs.find((tab) => tab.sideChat)!
  assert.equal(savedSide.cli, 'claude')
  assert.equal(savedSide.sideForkSourceId, source)
  assert.equal(savedSide.sideParentSessionId, source)
  assert.deepEqual(savedSide.otherCliConfig, { model: 'opus' })

  // A session filed under another folder is never resumed or forked into.
  const spawned = h.spawns.length
  folders.set(`claude:${child}`, join(directory, 'elsewhere'))
  await assert.rejects(h.request('desktop:restart-tab', side.id), /ran in .*elsewhere/)
  assert.equal(h.spawns.length, spawned)
  folders.set(`claude:${child}`, null)
  await assert.rejects(h.request('desktop:restart-tab', side.id), /Could not read which folder/)
  assert.equal(h.spawns.length, spawned)

  // Never used, and its source is gone: it is refused, never started empty.
  folders.delete(`claude:${child}`)
  folders.delete(`claude:${source}`)
  await assert.rejects(h.request('desktop:restart-tab', side.id), /never used and its source session is no longer stored/)
  assert.equal(h.spawns.length, spawned)
}))

test('a Claude Code tab with no prompt yet forks an empty side chat that stays empty until used', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const { folders } = h.mockOtherCliSideChat()
  profile.otherCli = { claude: { approval: 'allow-all', model: 'opus' } }
  const created = await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'claude' })
  const mainId = created.activeTabId!
  const source = created.tabs.find((tab) => tab.id === mainId)!.lastSessionId!

  const opened = await h.request('desktop:fork-side-chat', mainId, source, 'Side')
  const side = opened.tabs.find((tab) => tab.sideChat)!
  const child = side.lastSessionId!
  assert.notEqual(child, source)
  assert.equal(side.sideParentTabId, mainId)
  assert.equal(side.sideForkSourceId, undefined, 'an empty side chat never forks the parent later')
  assert.match(side.permissionWarning ?? '', /Read, Grep and Glob only; no MCP servers/)
  const emptyArgs = ['--model', 'opus', ...CLAUDE_RESTRICTIONS, '--session-id', child]
  assert.deepEqual(h.spawns.at(-1)!.args, emptyArgs)
  assertSideChatEnvironment(h.spawns.at(-1)!.env)

  // Never used: it starts empty again under the same id, even once the parent has stored its session.
  folders.set(`claude:${source}`, directory)
  await h.request('desktop:restart-tab', side.id)
  assert.deepEqual(h.spawns.at(-1)!.args, emptyArgs)
  assertSideChatEnvironment(h.spawns.at(-1)!.env)
  // Once used, it resumes its own session, and only one stored in its folder.
  folders.set(`claude:${child}`, directory)
  await h.request('desktop:restart-tab', side.id)
  assert.deepEqual(h.spawns.at(-1)!.args, ['--model', 'opus', ...CLAUDE_RESTRICTIONS, '--resume', child])
  const spawned = h.spawns.length
  folders.set(`claude:${child}`, join(directory, 'elsewhere'))
  await assert.rejects(h.request('desktop:restart-tab', side.id), /ran in .*elsewhere/)
  assert.equal(h.spawns.length, spawned)

  await h.flushConfig()
  const saved = JSON.parse(await readFile(join(directory, 'desktop.json'), 'utf8')) as DesktopConfig
  const savedSide = saved.profiles[0]!.tabs.find((tab) => tab.sideChat)!
  assert.equal(savedSide.sideParentSessionId, source)
  assert.equal('sideForkSourceId' in savedSide, false)
}))

test('a restored Claude Code side chat that was opened empty starts empty again beside its parent', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.mockOtherCliSideChat()
  profile.tabs = [
    { title: 'Claude', lastSessionId: SOURCE, cli: 'claude' },
    { title: 'Side', lastSessionId: FORK, cli: 'claude', sideChat: true, sideParentSessionId: SOURCE, otherCliConfig: { model: 'opus' } },
  ]
  await h.restore()
  const state = await h.request('desktop:get-state')
  const main = state.tabs.find((tab) => tab.lastSessionId === SOURCE)!
  const side = state.tabs.find((tab) => tab.sideChat)!
  assert.equal(side.sideParentTabId, main.id)
  assert.equal(side.lastSessionId, FORK)
  assert.match(side.permissionWarning ?? '', /Read, Grep and Glob only/)
  const sideSpawn = h.spawns.find((spawn) => spawn.args.includes(FORK))!
  assert.deepEqual(sideSpawn.args, ['--model', 'opus', ...CLAUDE_RESTRICTIONS, '--session-id', FORK])
  assertSideChatEnvironment(sideSpawn.env)
}))

for (const inlineHelp of ['supported', 'missing', 'unavailable'] as const) {
  test(`a fresh or resumed Codex tab launches with ${inlineHelp} inline-mode help`, async () => fixture(async (h, directory) => {
    const { profile } = configure(h, directory)
    h.mockOtherCliSideChat(inlineHelp)
    profile.tabs = [{ title: 'Saved Codex', lastSessionId: SOURCE, cli: 'codex' }]
    await h.restore()
    const inlineArgs = inlineHelp === 'unavailable' ? [] : ['--no-daemon', ...(inlineHelp === 'supported' ? ['--no-alt-screen'] : [])]
    assert.deepEqual(h.spawns.at(-1)!.args, [...inlineArgs, 'resume', SOURCE])
    await h.request('desktop:create-tab', 'new', profile.id, null, { cli: 'codex' })
    const codexArgs = h.spawns.at(-1)!.args
    const withoutSettingsMcp: string[] = []
    let settingsOverrides = 0
    for (let i = 0; i < codexArgs.length; i++) {
      if (codexArgs[i] === '-c' && /^mcp_servers\.desktop-settings-[a-f0-9]+\./.test(codexArgs[i + 1] ?? '')) {
        settingsOverrides++
        i++
        continue
      }
      withoutSettingsMcp.push(codexArgs[i]!)
    }
    assert.equal(settingsOverrides, 2, 'interactive Codex launch includes settings MCP overrides')
    assert.deepEqual(withoutSettingsMcp, inlineArgs)
  }))
}

test('a Codex side chat forks without the TUI flag and always resumes the fork inline', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const { folders, codex } = h.mockOtherCliSideChat()
  profile.tabs = [{ title: 'Codex', lastSessionId: SOURCE, cli: 'codex', otherCliConfig: { approval: 'allow-all', model: 'gpt-x' } }]
  await h.restore()
  const main = (await h.request('desktop:get-state')).tabs[0]!
  assert.equal(main.canFork, true)
  assert.ok(h.spawns[0]!.args.includes('--dangerously-bypass-approvals-and-sandbox'))
  folders.set(`codex:${SOURCE}`, directory)

  codex.fork = async () => { throw new Error('Codex could not fork the session: thread not found') }
  await assert.rejects(h.request('desktop:fork-side-chat', main.id, SOURCE, 'Side'), /thread not found/)
  assert.equal((await h.request('desktop:get-state')).tabs.some((tab) => tab.sideChat), false)
  assert.equal(h.spawns.length, 1)

  codex.fork = async () => CODEX_FORK
  codex.calls.length = 0
  const opened = await h.request('desktop:fork-side-chat', main.id, SOURCE, 'Side')
  const side = opened.tabs.find((tab) => tab.sideChat)!
  assert.equal(side.lastSessionId, CODEX_FORK)
  assert.equal(side.cli, 'codex')
  assert.equal(side.sideForkSourceId, undefined)
  assert.match(side.permissionWarning ?? '', /Read-only sandbox; approval requests refused/)
  const [probe, forked] = codex.calls
  assert.deepEqual(codex.calls.map((call) => call.kind), ['probe', 'fork'])
  assert.deepEqual(probe!.configArgs, ['--model', 'gpt-x'], 'the parent\'s approval mode never reaches the side chat')
  assert.equal(probe!.cwd, directory)
  assert.equal(forked!.source, SOURCE)
  assert.equal(forked!.model, 'gpt-x')
  assert.equal(forked!.cwd, directory)
  assert.ok(!probe!.prTools)
  assert.ok(!forked!.prTools)
  assert.ok(!forked!.rootArgs!.includes('--no-alt-screen'))
  assert.deepEqual(h.spawns.at(-1)!.args, [...forked!.rootArgs!, '--no-alt-screen', 'resume', CODEX_FORK])
  assertSideChatEnvironment(h.spawns.at(-1)!.env)

  codex.calls.length = 0
  await h.request('desktop:restart-tab', side.id)
  assert.deepEqual(codex.calls.map((call) => call.kind), ['probe'], 'a restart checks the MCP servers again and never forks again')
  assert.deepEqual(codex.calls[0]!.configArgs, [], 'the fork keeps its own model')
  assert.deepEqual(h.spawns.at(-1)!.args, [...forked!.rootArgs!.slice(2), '--no-alt-screen', 'resume', CODEX_FORK], 'the flags that were checked are the flags that run')
}))

test('a restored Claude Code side chat keeps its restrictions and pairing, and Antigravity cannot fork one', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const { folders } = h.mockOtherCliSideChat()
  profile.tabs = [
    { title: 'Agy', lastSessionId: CODEX_FORK, cli: 'antigravity' },
    { title: 'Claude', lastSessionId: SOURCE, cli: 'claude', otherCliConfig: { approval: 'allow-all' } },
    { title: 'Side', lastSessionId: FORK, cli: 'claude', sideChat: true, sideParentSessionId: SOURCE, sideForkSourceId: SOURCE, otherCliConfig: { model: 'opus' } },
  ]
  folders.set(`claude:${SOURCE}`, directory)
  await h.restore()
  const state = await h.request('desktop:get-state')
  const main = state.tabs.find((tab) => tab.lastSessionId === SOURCE)!
  const side = state.tabs.find((tab) => tab.sideChat)!
  const agy = state.tabs.find((tab) => tab.cli === 'antigravity')!
  assert.equal(side.sideParentTabId, main.id)
  assert.equal(side.canFork, false)
  assert.equal(main.canFork, true)
  assert.equal(agy.canFork, false)
  assert.match(side.permissionWarning ?? '', /Read, Grep and Glob only/)
  // On screen with its parent, it starts at once; never used, it forks again from its source.
  const sideSpawn = h.spawns.find((spawn) => spawn.args.includes(FORK))!
  assert.deepEqual(sideSpawn.args, ['--model', 'opus', ...CLAUDE_RESTRICTIONS, '--resume', SOURCE, '--fork-session', '--session-id', FORK])
  assertSideChatEnvironment(sideSpawn.env)
  await assert.rejects(h.request('desktop:fork-side-chat', agy.id, CODEX_FORK, 'Side'), /Select a local main Copilot, Claude Code or Codex session/)
  await assert.rejects(h.request('desktop:fork-side-chat', side.id, FORK, 'Side'), /Select a local main Copilot, Claude Code or Codex session/)
}))

test('Antigravity forks only the live saved ID into an independent normal tab', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  h.mockSwitchClis()
  const { agy } = h.mockOtherCliSideChat()
  const parent = (await h.request('desktop:create-tab', 'new', profile.id, undefined, { cli: 'antigravity' })).tabs[0]!
  const open = () => h.request('desktop:fork-antigravity-tab', parent.id, SOURCE, 'Separate')
  await assert.rejects(open(), /saved ID/)
  h.updateSessionId(parent.id, SOURCE)
  await assert.rejects(open(), /Antigravity/)
  h.setCloseSummaryOwnershipHook(id => id === SOURCE)
  agy.copy = async (cwd, source) => {
    assert.equal(cwd, directory)
    assert.equal(source, SOURCE)
    return FORK
  }
  agy.stored.add(FORK)
  const result = await open()
  const fork = result.tabs.find(t => t.id !== parent.id)!
  assert.equal(result.tabs.find(t => t.id === parent.id)?.lastSessionId, SOURCE)
  assert.deepEqual([fork.lastSessionId, fork.title, fork.cli, !!fork.sideChat], [FORK, 'Separate', 'antigravity', false])
  assert.equal(result.activeTabId, fork.id)
  const args = h.spawns.at(-1)!.args
  assert.ok(args.includes('--no-server'))
  assert.deepEqual(args.slice(-2), ['--conversation', FORK])
  assert.ok(!args.includes(SOURCE))
  await assert.rejects(open(), /already in use/)
  await assert.rejects(h.request('desktop:fork-side-chat', parent.id, SOURCE, 'Side'), /Select a local main/)
  agy.copy = async () => CODEX_FORK
  await assert.rejects(open(), /Missing Antigravity child/)
  assert.equal(h.spawns.length, 2)
}))

/** What Linux answers for the WSL side chat tests: verified forks, and commands with the restrictions of each CLI. */
function linuxSideChats(h: Harness) {
  const calls: { op: string; root: string | undefined; session?: import('./wsl-protocol.js').WslSession; sourceId?: string; own?: boolean; config?: unknown }[] = []
  const linux = {
    calls, worktrees: [] as unknown[], stored: new Set<string>(), version: '1.0.120',
    fork: (_request: import('./wsl-protocol.js').LinuxSideForkRequest): unknown => { throw new Error('No fork expected') },
    /** What the launch command of a side chat turns into on its way back. */
    tamper: (args: string[]): string[] => args,
  }
  h.stubWsl((_profileId, request, root) => {
    calls.push({ ...request, root } as never)
    if (request.op === 'worktrees') return linux.worktrees
    if (request.op === 'antigravity-fork') return FORK
    if (request.op === 'side-fork') return linux.fork(request as never)
    if (request.op !== 'launch') throw new Error('No Linux here')
    const { session } = request as unknown as { session: import('./wsl-protocol.js').WslSession }
    const { cli, id, side } = session
    const program = '/usr/bin/' + cli
    if (session.antigravityFork) return { program, args: linux.tamper(['--no-server', '--conversation', id!]), sessionId: id, version: linux.version, warning: null }
    if (!side) return { program, args: [], sessionId: id, version: linux.version, warning: null }
    const open = cli === 'copilot' ? ['--resume=' + id] : cli === 'codex' ? ['resume', id!]
      : linux.stored.has(id!) ? ['--resume', id!] : side.forkFrom ? ['--resume', side.forkFrom, '--fork-session', '--session-id', id!] : ['--session-id', id!]
    const restricted = cli === 'copilot' ? [...open, '--available-tools=view,glob,grep,ask_user', '--mode=interactive']
      : cli === 'claude' ? [...CLAUDE_RESTRICTIONS, ...open] : [...CODEX_SIDE_CHAT_ARGS, ...codexBuiltInMcpOffArgs(), ...open]
    return { program, args: linux.tamper(restricted), sessionId: id, version: linux.version, warning: null }
  }, path => path)
  h.startableWsl()
  return linux
}

const WSL_FEATURE = { path: '/home/u/repo.worktrees/feature', name: 'feature', branch: 'feature' }
function wslSideChatConfig(directory: string, tabs: RestoredTab[]) {
  const location = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }
  // The workspace gives its own sessions full access. No side chat may inherit it.
  const project = createWorkspaceProfile(location, 'full-access', 'continue')
  project.otherCli = { claude: { approval: 'allow-all', model: 'workspace' }, codex: { approval: 'allow-all' } }
  project.tabs = tabs
  return { project, location, config: { ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }, path: join(directory, 'desktop.json') }
}

for (const worktree of [false, true]) test('WSL Antigravity forks into a normal tab ' + (worktree ? 'in the linked worktree' : 'in the project'), async () => fixture(async (h, directory) => {
  const { config } = wslSideChatConfig(directory, [{ title: 'Main', lastSessionId: SOURCE, cli: 'antigravity',
    ...(worktree ? { wslWorktree: WSL_FEATURE } : {}) }])
  h.configure(config, EMPTY_COPILOT_CAPABILITIES)
  const linux = linuxSideChats(h)
  linux.version = '1.6.4'
  linux.worktrees = worktree ? [WSL_FEATURE] : []
  await h.restore()
  const mainId = (await h.request('desktop:get-state')).tabs[0]!.id
  await h.request('desktop:restart-tab', mainId)
  const result = await h.request('desktop:fork-antigravity-tab', mainId, SOURCE, 'Fork')
  const copy = result.tabs.find(t => t.id !== mainId)!
  assert.deepEqual([copy.lastSessionId, copy.wslWorktree?.path, !!copy.sideChat, !!copy.ownsLaunchWorktree],
    [FORK, worktree ? WSL_FEATURE.path : undefined, false, false])
  const request = linux.calls.find(c => c.op === 'antigravity-fork')!
  assert.deepEqual([request.sourceId, request.root], [SOURCE, worktree ? WSL_FEATURE.path : undefined])
  assert.ok(linux.calls.some(c => c.session?.antigravityFork && c.session.requireStored && c.session.id === FORK))
}))

for (const cli of ['copilot', 'claude', 'codex'] as const) for (const worktree of [false, true]) {
  test(`a WSL ${cli} session ${worktree ? 'in a linked worktree ' : ''}forks a changed source into a side chat that stays restricted`, async () => fixture(async (h, directory) => {
    const root = worktree ? WSL_FEATURE.path : undefined
    const { config, path } = wslSideChatConfig(directory, [{ title: 'Main', lastSessionId: SOURCE, ...(cli === 'copilot' ? {} : { cli, otherCliConfig: { model: 'mine', approval: 'allow-all' } }),
      ...(worktree ? { wslWorktree: WSL_FEATURE } : {}) }])
    h.configure(config, EMPTY_COPILOT_CAPABILITIES)
    const linux = linuxSideChats(h)
    linux.worktrees = worktree ? [WSL_FEATURE] : []
    await h.restore()
    const mainId = (await h.request('desktop:get-state')).tabs[0]!.id
    assert.equal((await h.request('desktop:get-state')).tabs[0]!.canFork, false, 'the installed CLI is not known before the session starts')
    const started = await h.request('desktop:restart-tab', mainId)
    assert.equal(started.tabs[0]!.canFork, true)

    // The person typed another conversation: Linux is asked for exactly that one, in this folder.
    const typed = '44444444-4444-4444-8444-444444444444', child = '55555555-5555-4555-8555-555555555555'
    const ownFork = '66666666-6666-4666-8666-666666666666'
    linux.fork = request => ({ id: child, ...(request.cli === 'claude' ? { forkFrom: typed } : {}) })
    const opened = await h.request('desktop:fork-side-chat', mainId, typed, 'Side')
    const asked = linux.calls.find(call => call.op === 'side-fork')!
    assert.deepEqual([asked.sourceId, asked.own, asked.root], [typed, false, root])
    assert.deepEqual(asked.config, cli === 'copilot' ? undefined : { model: 'mine' }, 'never the approval mode')
    const side = opened.tabs.find(tab => tab.sideChat)!
    assert.equal(side.lastSessionId, child)
    assert.equal(side.sideParentTabId, mainId)
    assert.equal(side.sideForkSourceId, cli === 'claude' ? typed : undefined)
    assert.deepEqual([side.canFork, side.wslDistro, side.wslWorktree?.path], [false, 'Ubuntu', root])
    assert.ok(side.permissionWarning)
    assert.equal(side.wslSessionTools === 'ready', false)
    assert.equal(opened.tabs.find(tab => tab.id === mainId)!.lastSessionId, SOURCE, 'the main session is untouched')
    const launch = () => linux.calls.filter(call => call.op === 'launch').at(-1)!
    const restricted = () => {
      const { session, root: from } = launch()
      assert.equal(from, root)
      assert.equal(session!.preset, 'read-only')
      assert.deepEqual(session!.config, cli === 'copilot' ? undefined : { model: 'mine' })
      assert.deepEqual(session!.side, cli === 'claude' ? { forkFrom: typed } : {})
      assert.equal(session!.id, child)
      assert.equal('skills' in launch(), false)
    }
    restricted()
    await assert.rejects(h.request('desktop:fork-side-chat', mainId, SOURCE, 'Again'), /already has a side chat/)
    linux.stored.add(child)
    await h.request('desktop:restart-tab', side.id)
    restricted()

    // Desktop restarts: the pair comes back, asleep, and its restrictions with it.
    await h.flushConfig()
    const saved = (await readDesktopConfig(path)).profiles[0]!.tabs
    const savedSide = saved.find(tab => tab.sideChat)!
    assert.deepEqual([savedSide.sideParentSessionId, savedSide.wslWorktree?.path], [SOURCE, root])
    assert.deepEqual(savedSide.otherCliConfig, cli === 'copilot' ? undefined : { model: 'mine' })

    // Closing the side chat leaves the main session running, and it can fork again: its own conversation this time.
    await h.request('desktop:close-tab', side.id)
    linux.fork = request => ({ id: ownFork, ...(request.cli === 'claude' ? { forkFrom: SOURCE } : {}) })
    const again = await h.request('desktop:fork-side-chat', mainId, SOURCE.toUpperCase(), 'Second')
    assert.equal(linux.calls.filter(call => call.op === 'side-fork').at(-1)!.own, true)
    assert.equal(linux.calls.filter(call => call.op === 'side-fork').at(-1)!.sourceId, SOURCE)
    const second = again.tabs.find(tab => tab.sideChat)!
    // Closing the main session leaves the side chat running by itself, still restricted.
    const alone = await h.request('desktop:close-tab', mainId)
    assert.deepEqual(alone.tabs.map(tab => [tab.id, tab.sideChat, tab.status]), [[second.id, true, 'running']])
    await h.request('desktop:restart-tab', second.id)
    assert.ok(launch().session!.side)
  }))
}

test('a WSL side chat opens nothing when its fork fails, is not independent or comes back without its restrictions', async () => fixture(async (h, directory) => {
  const { config } = wslSideChatConfig(directory, [{ title: 'Main', lastSessionId: SOURCE }, { title: 'Claude', lastSessionId: CODEX_FORK, cli: 'claude' }])
  h.configure(config, EMPTY_COPILOT_CAPABILITIES)
  const linux = linuxSideChats(h)
  await h.restore()
  const [main, claude] = (await h.request('desktop:get-state')).tabs
  await h.request('desktop:restart-tab', main!.id)
  await h.request('desktop:restart-tab', claude!.id)
  const spawned = h.spawns.length
  const fails = async (id: string, source: string, message: RegExp) => {
    await assert.rejects(h.request('desktop:fork-side-chat', id, source, 'Side'), message)
    assert.equal(h.spawns.length, spawned, 'no process was started')
    assert.equal((await h.request('desktop:get-state')).tabs.length, 2)
  }
  linux.fork = () => { throw new Error('Could not verify that conversation is saved') }
  await fails(main!.id, SOURCE, /Could not verify/)
  for (const answer of [{ id: SOURCE }, { id: 'not-an-id' }, { id: FORK, forkFrom: SOURCE }]) {
    linux.fork = () => answer
    await fails(main!.id, SOURCE, /independent copy/)
  }
  // Claude Code would start empty instead of copying the conversation the person chose.
  for (const answer of [{ id: FORK }, { id: FORK, forkFrom: CODEX_FORK }]) {
    linux.fork = () => answer
    await fails(claude!.id, SOURCE, /independent copy/)
  }
  linux.fork = () => ({ id: FORK })
  linux.tamper = args => args.filter(arg => !arg.startsWith('--available-tools'))
  await fails(main!.id, SOURCE, new RegExp(`Fork ${FORK} was saved.*could not verify the read-only restrictions.*Resume that ID in Ubuntu`))
  linux.tamper = args => args
  assert.ok((await h.request('desktop:fork-side-chat', main!.id, SOURCE, 'Side')).tabs.some(tab => tab.sideChat))
  // An older CLI in the distribution cannot fork, and the button knows.
  linux.version = '1.0.81'
  await h.request('desktop:close-tab', (await h.request('desktop:get-state')).tabs.find(tab => tab.sideChat)!.id)
  assert.equal((await h.request('desktop:restart-tab', main!.id)).tabs.find(tab => tab.id === main!.id)!.canFork, false)
}))

test('a saved WSL side chat is paired again after a Desktop restart and a workspace repair, and stays asleep and restricted', async () => fixture(async (h, directory) => {
  // Saved before its main session, by a workspace with full access. The file claims more than a side chat may have.
  const tabs: RestoredTab[] = [
    { title: 'Side', lastSessionId: FORK, cli: 'codex', sideChat: true, sideParentSessionId: SOURCE, wslWorktree: WSL_FEATURE,
      sessionPermissionPreset: 'full-access', otherCliConfig: { approval: 'allow-all', model: 'mine' }, requireStoredWslSession: true },
    { title: 'Main', lastSessionId: SOURCE, cli: 'codex', wslWorktree: WSL_FEATURE },
  ]
  const { config } = wslSideChatConfig(directory, tabs)
  h.configure(config, EMPTY_COPILOT_CAPABILITIES)
  const linux = linuxSideChats(h)
  linux.worktrees = [WSL_FEATURE]
  await h.restore()
  const pair = async () => {
    const all = (await h.request('desktop:get-state')).tabs
    const side = all.find(tab => tab.sideChat)!, main = all.find(tab => !tab.sideChat)!
    assert.equal(side.sideParentTabId, main.id)
    assert.deepEqual([side.status, main.status], ['dormant', 'dormant'])
    assert.deepEqual([side.canFork, side.wslWorktree?.path], [false, WSL_FEATURE.path])
    assert.match(side.permissionWarning ?? '', /Read-only sandbox/)
    return side
  }
  const side = await pair()
  assert.deepEqual(linux.calls, [], 'restoring starts nothing in Linux')
  await h.request('desktop:restart-tab', side.id)
  const { session, root } = linux.calls.at(-1)! as { session: import('./wsl-protocol.js').WslSession; root?: string }
  assert.equal(root, WSL_FEATURE.path)
  assert.deepEqual([session.preset, session.config, session.side, session.requireStored, session.id], ['read-only', { model: 'mine' }, {}, true, FORK])
  await h.request('desktop:unload-tab', side.id)
  await h.flushConfig()

  // A repaired workspace is listed again from the file, in whatever order it saved the pair.
  const repaired = structuredClone(config)
  repaired.profiles[0]!.wsl = { ...repaired.profiles[0]!.wsl!, root: '/home/u/moved' }
  repaired.profiles[0]!.tabs = tabs
  h.reloadMigration(repaired)
  await pair()
}))
