import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
  readDesktopConfig,
} from './desktop-config.js'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import type { DesktopState } from './types.js'
import type {
  ToolsState,
  ToolTab,
} from './tool-tabs.js'
import type {
  ClosedDesktopSession,
  DesktopSessionsPage,
} from './desktop-session-catalog.js'
import { workspaceIdentity } from './wsl-location.js'
import type { SessionTransfer } from './session-transfer-format.js'
import { WslReviewIntent } from './wsl-review-intent.js'
import { terminalQuote } from './terminal-quote.js'
import { taskPasteSequence } from './session-task.js'
import type { SessionCli } from './session-cli.js'
import {
  fixture,
  FORK,
  type Harness,
} from './main-lifecycle.harness.suite.js'
import {
  checkoutGate,
  configure,
  configureWsl,
  pause,
  SOURCE,
  waitFor,
  wslCreationPlan,
} from './main-lifecycle.helpers.suite.js'

test('WSL remote connect binds the workspace and ID, excludes local permissions, tools and history, and reconnects explicitly', async () => fixture(async h => {
  const profile = configureWsl(h)
  profile.permissionPreset = 'read-only'
  h.createTestWindow()
  const id = 'remote-123'
  const workspace = workspaceIdentity(profile)
  const connect = async (value = id) => h.request('desktop:connect-remote-session', value, workspace)
  let mode = 'unsupported'
  const calls: string[] = []
  h.stubWsl((_id, raw) => {
    const request = raw as import('./wsl-protocol.js').WslRequest
    calls.push(request.op)
    if (request.op === 'session-folder') return profile.wsl!.root
    assert.deepEqual(request, { op: 'connect', id })
    if (mode === 'unsupported') throw new Error('Update Linux Copilot CLI')
    const args = ['--mouse=on', '--connect=' + id]
    if (mode === 'permission') args.push('--allow-all')
    if (mode === 'replace') profile.wsl = { ...profile.wsl!, guid: randomUUID() }
    return { program: '/bin/copilot', args, sessionId: null, version: '1.0.105', warning: null }
  }, path => path)
  h.startableWsl()
  await assert.rejects(connect('--resume'), /valid remote/)
  await assert.rejects(connect(), /Update Linux Copilot/)
  mode = 'permission'
  await assert.rejects(connect(), /requested remote connection/)
  mode = 'replace'
  const target = profile.wsl
  await assert.rejects(connect(), /workspace changed/)
  await assert.rejects(connect(), /workspace changed/)
  profile.wsl = target!
  assert.equal(h.spawns.length, 0)
  mode = 'supported'
  h.answerMessageBoxes(1)
  const paths = ['/opt/copilot/bin']
  const save = (value: string[]) => h.request('desktop:wsl-save-tool-paths', target!, value)
  assert.deepEqual(await save(paths), { active: paths, saved: paths })
  for (let count = 1; count <= 2; count++) {
    const tab = (await connect()).tabs.at(-1)!
    const pty = h.spawns.at(-1)!
    assert.equal(h.spawns.length, count)
    assert.deepEqual(pty.args, ['tool-dir', ...paths, '/bin/copilot', '--mouse=on', '--connect=' + id])
    assert.deepEqual(await save([]), { active: paths, saved: [] })
    assert.equal(tab.remote, true)
    assert.equal(tab.wslDistro, 'Ubuntu')
    assert.equal(tab.wslCliCheck, undefined)
    await assert.rejects(async () => h.request('desktop:wsl-recheck-cli', tab.id), /running WSL tab/)
    assert.equal(tab.canFork, false)
    assert.equal(tab.sessionPermissionPreset, null)
    assert.equal(tab.lastSessionId, null)
    assert.deepEqual(tab.wslSkills, [])
    pty.emitData('Session ID: ' + SOURCE + '\r\n')
    await h.request('desktop:rename-tab', tab.id, 'Remote label')
    await h.refreshNames()
    assert.equal((await h.request('desktop:get-state')).tabs.at(-1)?.lastSessionId, null)
    await assert.rejects(async () => h.request('desktop:restart-tab', tab.id), /remote session cannot be restarted/i)
    await assert.rejects(async () => h.request('desktop:fork-side-chat', tab.id, SOURCE, 'Side'), /local main/)
    await assert.rejects(async () => h.request('desktop:copy-wsl-skills', tab.id), /WSL Copilot/)
    await assert.rejects(async () => h.request('desktop:wsl-files', { tabId: tab.id }), /Choose a WSL/)
    await assert.rejects(async () => h.request('desktop:skill-packs', tab.id))
    assert.deepEqual(pty.written, [])
    await h.request('desktop:close-tab', tab.id)
    assert.ok(pty.stopped)
    assert.deepEqual(profile.tabs, [])
    const query = { text: '', workspaceId: profile.id, cli: null, status: null, offset: 0 }
    assert.deepEqual((await h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', query)).rows, [])
  }
  assert.ok(calls.every(op => op === 'connect' || op === 'session-folder'))
  assert.deepEqual(await save([]), { active: [], saved: [] })
}))

test('a WSL new session in a worktree starts as a tab of the same workspace, in the folder Linux confirms', async () => fixture(async (harness) => {
  const distro = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555' }
  const project = createWorkspaceProfile({ ...distro, root: '/home/u/repo' }, 'read-only', 'continue')
  project.name = 'repo'
  const config = { ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }
  harness.configure(config, EMPTY_COPILOT_CAPABILITIES)
  const feature = { path: '/home/u/repo.worktrees/feature-login', name: 'feature-login', branch: 'feature/login' }
  const sibling = { path: '/home/u/repo.worktrees/other', name: 'other', branch: null }
  const asked: { op: string; path?: string; root: string | undefined }[] = []
  let chosen: (path: string) => unknown = path => [path === feature.path ? feature : { ...sibling, path }]
  let made: (name: string) => unknown = name => ({ path: wslCreationPlan(name).path, proof: 'c'.repeat(64) })
  harness.stubWsl((profileId, request, root) => {
    asked.push({ op: request.op, ...(request.path === undefined ? {} : { path: request.path }), root })
    assert.equal(profileId, project.id, 'every request is for the one workspace')
    if (request.op === 'worktree-prepare') return wslCreationPlan((request as unknown as { name: string }).name)
    if (request.op === 'worktree') return made((request as unknown as { name: string }).name)
    if (request.op === 'launch') {
      const { session } = request as unknown as { session: import('./wsl-protocol.js').WslSession }
      assert.equal(session.preset, 'read-only', 'new sessions keep the owning workspace restriction')
    }
    if (request.op !== 'worktrees') throw new Error('No Linux here')
    assert.equal(root, undefined, 'the workspace\'s own worker says what is a worktree of its repository')
    // The workspace itself, the file system root and a name no label may show are never offered.
    return request.path === undefined ? [feature, sibling, { ...feature, path: '/home/u/repo' }, { ...feature, path: '/' }, { ...sibling, path: '/home/u/x', name: 'a\u202eb' }] : chosen(request.path)
  }, path => path)
  const start = async (path: string, resume: unknown = 'new') => harness.request('desktop:create-tab', resume, project.id, 'Review login', { worktreePath: path })
  /** Nothing but the one workspace, still selected, and no tab left behind by a start that failed. */
  const unchanged = async (what: string) => {
    const state = await harness.request('desktop:get-state')
    assert.deepEqual(config.profiles.map(profile => profile.id), [project.id], `${what}: no workspace was added`)
    assert.equal(state.activeProfileId, project.id, what)
    assert.equal(state.profiles.length, 1, what)
    assert.equal(state.tabs.length, 0, what)
  }

  assert.deepEqual(await harness.request('desktop:list-session-worktrees', project.id), [feature, sibling])
  assert.deepEqual(asked, [{ op: 'worktrees', root: undefined }])

  // Refused before Linux is asked: not a Linux folder, the workspace itself, the root, or anything but a new session.
  for (const path of ['D:\\repo.worktrees\\feature', 'repo.worktrees/feature', '/home/u/repo', '/']) {
    await assert.rejects(start(path), /That folder is no longer a worktree of this project's repository/)
  }
  await assert.rejects(start(feature.path, null), /A WSL worktree session is always a new session/)
  assert.equal(asked.length, 1)

  // Linux follows links: a listed folder that became a link to a sibling answers with the sibling, and nothing starts.
  for (const answer of [() => [sibling], () => [], () => [feature, sibling]]) {
    chosen = answer
    await assert.rejects(start(feature.path), { message: 'That folder is no longer a worktree of this project\'s repository' })
  }
  assert.deepEqual(asked.slice(1), Array.from({ length: 3 }, () => ({ op: 'worktrees', path: feature.path, root: undefined })))
  await unchanged('a folder Linux does not confirm')

  // Confirmed: the session is launched through a connection rooted in the worktree, for the same workspace. Its launch
  // needs Linux, which is not here, and for an existing worktree the failure is told as it is.
  chosen = () => [feature]
  await assert.rejects(start(feature.path), { message: 'No Linux here' })
  assert.deepEqual(asked.slice(-2), [{ op: 'worktrees', path: feature.path, root: undefined }, { op: 'launch', root: feature.path }])
  await unchanged('an existing worktree')

  // A session at the workspace's folder is launched through the workspace's own connection, as before.
  await assert.rejects(async () => harness.request('desktop:create-tab', 'new', project.id, 'At the root', {}), { message: 'No Linux here' })
  assert.deepEqual(asked.at(-1), { op: 'launch', root: undefined })

  // A new worktree: Linux Git makes it, Linux confirms exactly that folder, and the session is launched there.
  chosen = path => [{ path, name: path.split('/').at(-1)!, branch: path.split('/').at(-1)! }]
  const before = asked.length
  await assert.rejects(async () => harness.request('desktop:create-tab', 'new', project.id, 'Fix login', { worktree: true }),
    /^Error: The worktree (\S+) was created at \/home\/u\/repo\.worktrees\/\1, but its session did not start: No Linux here\. Choose Start in or check Git → Branches\.$/)
  const created: { op: string; path?: string; root: string | undefined }[] = asked.slice(before)
  assert.deepEqual(created.map(request => request.op), ['worktree-prepare', 'worktree', 'worktrees', 'launch'])
  assert.match(created[2]!.path!, /^\/home\/u\/repo\.worktrees\/desktop-fix-login-[0-9a-f]+$/)
  assert.deepEqual(created.map(request => request.root), [undefined, undefined, undefined, created[2]!.path], 'made and confirmed by the workspace, launched in the worktree')
  // Made, but Linux then does not confirm it, or names a folder Desktop cannot use: said with where it is, and nothing is launched.
  chosen = () => []
  await assert.rejects(async () => harness.request('desktop:create-tab', 'new', project.id, 'Fix login', { worktree: true }),
    /was created at \/home\/u\/repo\.worktrees\/desktop-fix-login-[0-9a-f]+, but its session did not start: That folder is no longer a worktree of this project's repository\. Choose Start in/)
  made = () => ({ path: '/somewhere/else' })
  await assert.rejects(async () => harness.request('desktop:create-tab', 'new', project.id, 'Fix login', { worktree: true }),
    /Could not verify creation of desktop-fix-login-[0-9a-f]+.*Git → Branches/)
  assert.equal(asked.at(-1)!.op, 'worktree')
  await unchanged('a new worktree')
}))

for (const cli of ['copilot', 'codex'] as const) test('WSL File quotes verify the ' + cli + ' recipient, checkout and draft without submitting', async () => fixture(async h => {
  const location = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }
  const project = createWorkspaceProfile(location, 'default', 'continue')
  const worktree = { path: '/home/u/repo.worktrees/feature', name: 'feature', branch: 'feature' }
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  let focused = true
  Object.assign(h.windowFor(), { isFocused: () => focused })
  const path = 'src/雪.ts', revision = 'a'.repeat(64)
  let reads = 0, changed = false
  let duringRead: (() => void) | undefined
  h.stubWsl((_id, request, root) => {
    if (request.op === 'worktrees') return [worktree]
    if (request.op === 'open') return { ok: true, path: request.path }
    if (request.op === 'quote-source') {
      assert.equal(root, worktree.path)
      assert.deepEqual(request, { op: 'quote-source', path, revision })
      reads++
      duringRead?.()
      if (changed) throw new Error('The file changed. Select the text again.')
      return { path, text: 'before\none\ntwo\nafter' }
    }
    throw new Error('Unexpected operation ' + request.op)
  }, path => path)
  const id = await h.createWslCli(project.id, cli, undefined, worktree)
  const spawn = h.spawns[0]!
  spawn.pid = 4242
  const line = '─'.repeat(32)
  const rows = cli === 'copilot' ? [line, '❯', line, '← open sidebar · Interactive · Manual Approval · / commands']
    : [line, '›', line, '? for shortcuts']
  spawn.emitData('\x1b[?2004h\x1b[2J\x1b[H' + rows.join('\r\n'))
  await waitFor(async () => (await h.request('desktop:get-state')).tabs.find(tab => tab.id === id)?.screenActivity,
    value => value === 'idle', cli + ' idle')
  const open = async (name: string) => {
    assert.deepEqual(await h.request('desktop:open-file', { tabId: id }, name, null), { ok: true })
    return (await h.request<{ projects: { activeId: string }[] }>('desktop:tools-state', 800)).projects[0]!.activeId
  }
  const other = await open(location.root + '/' + path)
  const file = await open(path)
  if (cli === 'codex') h.updateSessionId(id, null)
  const tab = (await h.request('desktop:get-state')).tabs.find(item => item.id === id)!
  const target = { id, processId: spawn.pid, lastSessionId: tab.lastSessionId }
  const quote = {
    target, path, revision, root: 'wsl:' + location.guid + ':' + worktree.path,
    selection: { start: { line: 2, column: 0 }, end: { line: 3, column: 3 } }, excerpt: 'one\ntwo',
  }
  const send = (value = quote, fileId = file) => h.request<string>('desktop:file-quote', project.id, fileId, value)
  const select = (id: string) => h.request('desktop:tools-action', project.id, { type: 'select', id })
  await pause(350)
  const cancelled = h.answerMessageBoxes(0)
  assert.equal(await send(), '')
  assert.equal(cancelled[0]?.title, 'Quote in prompt')
  if (cli === 'codex') {
    assert.equal(target.lastSessionId, null)
    assert.match(cancelled[0]!.detail, /Confirm this is the intended conversation/)
  }
  focused = false
  assert.match(await send(), /idle prompt/)
  focused = true
  await select(other)
  assert.match(await send({ ...quote, root: 'wsl:' + location.guid + ':' + location.root }, other), /Linux checkout/)
  await select(file)
  assert.match(await send({ ...quote, target: { ...target, processId: -1 } }), /intended session/)
  h.answerMessageBoxes(1, async () => { await select(other); await select(file) })
  assert.match(await send(), /changed/)
  assert.equal(reads, 0)
  h.answerMessageBoxes(1)
  changed = true
  assert.match(await send(), /file changed/)
  changed = false
  assert.match(await send({ ...quote, excerpt: 'stale' }), /file changed/)
  h.answerMessageBoxes(1, async () => { await h.request('desktop:write-tab', id, 'Explain') })
  assert.match(await send(), /changed|ordinary prompt/)
  assert.deepEqual(spawn.written, ['Explain'])
  h.answerMessageBoxes(1)
  assert.match(await send(), /Quote added/)
  const fence = String.fromCharCode(96).repeat(3)
  assert.deepEqual(spawn.written, ['Explain', '\x1b[200~\n\nFrom src/雪.ts:2–3\n' + fence + '\none\ntwo\n' + fence + '\x1b[201~'])
  duringRead = () => h.updateSessionId(id, '99999999-2222-4333-8444-555555555555')
  assert.match(await send(), /intended session|changed/)
  assert.equal(spawn.written.length, 2)
  if (cli === 'copilot') {
    h.updateSessionId(id, null)
    assert.match(await send({ ...quote, target: { ...target, lastSessionId: null } }), /idle prompt/)
    assert.equal(spawn.written.length, 2)
  }
}))

for (const cli of ['copilot', 'codex'] as const) test('a Git tab in its own window adds to the prompt of its WSL ' + cli + ' session, unsent and only at an idle Linux prompt', async () => fixture(async h => {
  const location = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }
  const project = createWorkspaceProfile(location, 'default', 'continue')
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  h.stubWsl((_id, request) => { throw new Error('Unexpected operation ' + request.op) }, path => path)
  // A session owns its Git tab by this id, as every tab the app creates does.
  const id = await h.createWslCli(project.id, cli, undefined, undefined, randomUUID())
  const spawn = h.spawns[0]!
  const line = '─'.repeat(32)
  const prompt = '\x1b[?2004h\x1b[2J\x1b[H' + (cli === 'copilot' ? [line, '❯', line, '← open sidebar · Interactive · Manual Approval · / commands']
    : [line, '›', line, '? for shortcuts']).join('\r\n')
  spawn.emitData(prompt)
  const activity = async () => (await h.request('desktop:get-state')).tabs.find(tab => tab.id === id)?.screenActivity
  await waitFor(activity, value => value === 'idle', cli + ' idle')
  h.notesRepo(id, location.root)
  let selected = true
  h.wslGitSelection(() => selected)
  const action = (request: unknown) => h.request<{ projects: { tabs: { id: string; kind: string }[] }[] }>('desktop:tools-action', project.id, request)
  const tools = await action({ type: 'add', kind: 'git' })
  const git = tools.projects[0]!.tabs.find(tab => tab.kind === 'git')!.id
  await action({ type: 'pop-out', id: git })
  const state = await h.requestTool(git, 'desktop:tool-window-state')
  assert.deepEqual([state.wsl, state.promptTarget?.id, state.promptTarget?.manualOnly, state.promptTarget?.gitNotesRefused], [true, id, cli !== 'copilot', false])
  const insert = (request: Record<string, unknown> = {}) => h.requestTool(git, 'desktop:tool-prompt-insert', { tabId: id, text: 'Look at src/a.ts', repoId: 'repo-1', ...request })
  /** The session's window takes the request as soon as main sends it. The test window records only the request's id. */
  Object.assign(h.windowFor().webContents, { isLoading: () => false })
  const accepting = () => {
    const window = h.windowFor()
    const seen = window.messages.length
    return waitFor(() => window.messages.slice(seen).find(message => message.channel === 'desktop:tool-prompt-request'), Boolean, 'request to the session window')
      .then(message => h.request<boolean>('desktop:tool-prompt-accept', message!.payload, id))
  }
  await pause(350)

  // Cancel types nothing.
  const cancelled = h.answerMessageBoxes(0)
  assert.deepEqual(await insert(), { result: 'cancelled' })
  assert.equal(cancelled[0]?.title, 'Add to session prompt')
  // WSL has no resolver claim, and the repository must be the one this window shows through an open connection.
  const never = h.answerMessageBoxes(1)
  assert.match((await insert({ resolve: true })).message, /send it yourself/)
  selected = false
  assert.match((await insert()).message, /no longer available/)
  selected = true
  // A CLI that is working has no prompt to paste into.
  spawn.emitData('\x1b[2J\x1b[H' + (cli === 'copilot' ? '● Thinking (Esc to cancel · 1.2 KiB)' : '• Working (3s • esc to interrupt)'))
  await waitFor(activity, value => value !== 'idle', cli + ' working')
  assert.match((await insert()).message, /Wait for an idle Linux prompt/)
  assert.equal(never.length, 0, 'refused before any confirmation')
  spawn.emitData(prompt)
  await waitFor(activity, value => value === 'idle', cli + ' idle again')
  await pause(350)
  assert.deepEqual(spawn.written, [])

  // The repository leaves the panel while the person decides.
  h.answerMessageBoxes(1, () => { selected = false })
  const left = accepting()
  assert.match((await insert()).message, /Git repository changed during confirmation/)
  assert.equal(await left, false)
  selected = true
  // The CLI starts working while the person decides.
  h.answerMessageBoxes(1, () => { spawn.emitData('\x1b[2J\x1b[H' + (cli === 'copilot' ? '● Thinking (Esc to cancel · 1.2 KiB)' : '• Working (3s • esc to interrupt)')) })
  const busy = accepting()
  assert.match((await insert()).message, /Wait for an idle Linux prompt/)
  assert.equal(await busy, false)
  assert.deepEqual(spawn.written, [])
  await waitFor(activity, value => value !== 'idle', cli + ' seen working')
  spawn.emitData(prompt)
  await waitFor(activity, value => value === 'idle', cli + ' idle for the paste')
  await pause(350)

  h.answerMessageBoxes(1)
  const accepted = accepting()
  assert.deepEqual(await insert(), { result: 'pasted' })
  assert.equal(await accepted, true)
  assert.deepEqual(spawn.written, ['\x1b[200~Look at src/a.ts\x1b[201~'], 'pasted once, with no Enter')

  // With another session in front, its own session is brought forward first, and only that one is typed into.
  const other = await h.createWslCli(project.id, cli, undefined, undefined, randomUUID())
  assert.equal((await h.request('desktop:activate-tab', other)).activeTabId, other)
  h.answerMessageBoxes(1)
  const forward = accepting()
  assert.deepEqual(await insert({ text: 'Second' }), { result: 'pasted' })
  assert.equal(await forward, true)
  assert.equal((await h.request('desktop:get-state')).activeTabId, id)
  assert.deepEqual(spawn.written.slice(1), ['\x1b[200~Second\x1b[201~'])
  assert.deepEqual(h.spawns[1]!.written, [])
}))

async function terminalWindowFixture(h: Harness, cli: SessionCli, documents = false) {
  const project = configureWsl(h)
  if (documents) h.configure({ ...DEFAULT_DESKTOP_CONFIG, multipleDocuments: true, profiles: [project],
    activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  h.skipWslDistributionCheck()
  h.stubWsl(() => { throw new Error('Unexpected Linux operation') }, path => path)
  const intent = new WslReviewIntent()
  const id = await h.createWslCli(project.id, cli, intent, undefined, randomUUID())
  if (documents) await h.request('desktop:activate-tab', id)
  const owner = h.spawns[0]!
  const unbound = cli === 'codex' || cli === 'antigravity'
  if (unbound) h.updateSessionId(id, null)
  const line = '─'.repeat(32)
  const glyph = cli === 'codex' ? '›' : cli === 'antigravity' ? '>' : '❯'
  const footer = cli === 'copilot' ? '← open sidebar · Interactive · Manual Approval · / commands'
    : cli === 'antigravity' ? 'auto · Gemini 4 Neon · high' : '? for shortcuts'
  const screen = (enabled: boolean) => owner.emitData((enabled ? '\x1b[?2004h' : '\x1b[?2004l')
    + '\x1b[2J\x1b[H' + [line, glyph, line, footer].join('\r\n') + '\x1b[2;3H')
  const idle = () => waitFor(async () => (await h.request('desktop:get-state')).tabs.find(tab => tab.id === id)?.screenActivity,
    value => value === 'idle', cli + ' idle')
  screen(true)
  await idle()
  const act = (action: object): Promise<ToolsState> => documents
    ? h.requestIn(id, 'desktop:tools-action', project.id, action) : h.request('desktop:tools-action', project.id, action)
  // All PTYs in this harness are inert. A native SSH tab also works on non-Windows CI.
  const source = process.platform === 'win32' && cli === 'copilot' ? { kind: 'wsl' }
    : process.platform === 'win32' && cli === 'codex' ? { kind: 'local', windowsShell: true }
    : { kind: 'ssh', terminal: { host: 'test.invalid' } }
  const tools = await act({ type: 'add', ...source })
  const terminal = tools.projects[0]!.tabs.find(t => t.kind === source.kind)!
  await act({ type: 'pop-out', id: terminal.id })
  const state = () => h.requestTool(terminal.id, 'desktop:tool-window-state')
  const recipient = (await state()).promptTarget?.terminalRecipient
  assert.ok(recipient)
  const text = 'ok\x1b[201~\nsecond line'
  const request = { tabId: id, text, terminal: { recipient, excerpt: 'selection' } }
  const insert = async (change = {}) => h.requestTool(terminal.id, 'desktop:tool-prompt-insert', { ...request, ...change })
  await pause(300)
  return { project, id, owner, terminal, intent, unbound, screen, idle, act, state, recipient, text, request, insert }
}

for (const cli of ['copilot', 'codex', 'claude', 'antigravity'] as const) test('a terminal window quotes only to its WSL ' + cli + ' owner without submitting', async () => fixture(async h => {
  const { project, id, owner, terminal, intent, unbound, screen, idle, state, recipient, text, request, insert } = await terminalWindowFixture(h, cli)
  const other = await h.createWslCli(project.id, cli, undefined, undefined, randomUUID())
  const second = h.spawns.at(-1)!
  await h.request('desktop:activate-tab', other)
  assert.equal((await state()).promptTarget.terminalRecipient, recipient, 'another session does not change the recipient')
  const cancelled = h.answerMessageBoxes(0)
  for (const invalid of [{ resolve: true }, { repoId: 'repo-1' }, { terminal: { recipient, excerpt: 'invalid' } }]) {
    await assert.rejects(insert(invalid), /Invalid tool prompt request/)
  }
  for (const invalid of [{ tabId: other }, { terminal: undefined }, { terminal: { ...request.terminal, recipient: randomUUID() } },
    { text: 'TOKEN=example' }, { text: 'x'.repeat(11001) }]) assert.equal((await insert(invalid)).result, 'refused')
  screen(false)
  assert.equal((await insert()).result, 'refused')
  assert.equal(cancelled.length, 0)
  screen(true)
  await idle()
  await pause(300)
  assert.deepEqual(await insert(), { result: 'cancelled' })
  assert.equal(cancelled[0]?.defaultId, 0)
  assert.equal(cancelled[0]?.cancelId, 0)
  assert.ok(cancelled[0]?.message.includes((await state()).ownerTitle))
  assert.equal(cancelled[0]?.detail.includes('cannot verify'), unbound)
  const held = h.holdMessageBoxes()
  const pending = insert()
  await waitFor(() => held.length, count => count === 1, 'open dialog')
  assert.match((await insert()).message, /already open/)
  held[0]!.answer(0)
  assert.deepEqual(await pending, { result: 'cancelled' })

  const window = h.windowFor()
  Object.assign(window.webContents, { isLoading: () => false })
  const accept = async (during?: () => void) => {
    const start = window.messages.length
    const result = insert()
    const message = await waitFor(() => window.messages.slice(start).find(event => event.channel === 'desktop:tool-prompt-request'),
      Boolean, 'destination acknowledgment')
    assert.equal(await h.request<boolean>('desktop:tool-prompt-accept', message!.payload, other), false)
    during?.()
    const written = await h.request<boolean>('desktop:tool-prompt-accept', message!.payload, id)
    assert.equal(await h.request<boolean>('desktop:tool-prompt-accept', message!.payload, id), false)
    assert.equal(written, !during)
    return result
  }
  h.answerMessageBoxes(1)
  assert.equal((await accept(() => screen(false))).result, 'refused')
  screen(true)
  await idle()
  await pause(300)
  assert.deepEqual(owner.written, [])
  const review = intent.capture('review-meeting')!
  assert.deepEqual(await accept(), { result: 'pasted' })
  assert.equal(review.current(), false, 'terminal output cannot authorize a pending review launch')
  assert.deepEqual(owner.written, [taskPasteSequence(terminalQuote(terminal, 'selection', text).quote)])
  assert.deepEqual(second.written, [])
  assert.equal((await insert()).result, 'refused', 'no second paste into the existing draft')
}))

test('WSL terminal window refuses changed input, launch, conversation and ownership during confirmation', async () => fixture(async h => {
  const { id, owner, terminal, act, state, recipient, insert } = await terminalWindowFixture(h, 'copilot')
  const draft = h.promptDraft(id)
  const asked = h.answerMessageBoxes(1)
  draft.note('draft', Date.now() - 3000)
  assert.equal((await insert()).result, 'refused')
  draft.confirmEmptyInput()
  h.setDesktopSendStarting(id, true)
  assert.equal((await insert()).result, 'refused')
  h.setDesktopSendStarting(id, false)
  assert.equal(asked.length, 0)

  const changeDuringConfirmation = async (change: () => void | Promise<void>) => {
    const current = (await state()).promptTarget.terminalRecipient
    const dialogs = h.answerMessageBoxes(1, change)
    assert.equal((await insert({ terminal: { recipient: current, excerpt: 'recent' } })).result, 'refused')
    assert.equal(dialogs.length, 1)
    assert.deepEqual(owner.written, [])
  }
  // An edit followed by a clear still requires a new confirmation.
  await changeDuringConfirmation(() => { draft.note('x', Date.now() - 3000); draft.confirmEmptyInput() })
  await changeDuringConfirmation(() => h.prepareLinuxTab(id))
  assert.notEqual((await state()).promptTarget.terminalRecipient, recipient)
  assert.equal((await insert()).result, 'refused', 'stale preview')
  await changeDuringConfirmation(() => h.updateSessionId(id, randomUUID()))
  await changeDuringConfirmation(async () => { await act({ type: 'promote', id: terminal.id }) })
  assert.equal((await state()).promptTarget, null, 'no active-session fallback for a shared terminal')
}))

test('WSL terminal window refuses busy prompts, pending bindings and duplicate owners', async () => fixture(async h => {
  const { id, project, owner, terminal, state, screen, idle, insert } = await terminalWindowFixture(h, 'copilot')
  const asked = h.answerMessageBoxes(1)
  owner.emitData('\x1b[2J\x1b[H● Thinking (Esc to cancel · 1.2 KiB)')
  await waitFor(async () => (await h.request('desktop:get-state')).tabs[0]?.screenActivity, value => value !== 'idle', 'busy')
  assert.equal((await insert()).result, 'refused')
  screen(true)
  await idle()
  await pause(300)
  h.updateSession(id, 'pending')
  assert.equal((await insert()).result, 'refused')
  await h.createWslCli(project.id, 'copilot', undefined, undefined, terminal.ownerId)
  assert.equal((await state()).promptTarget, null)
  assert.equal((await insert()).result, 'refused')
  assert.equal(asked.length, 0)
  assert.deepEqual(owner.written, [])
}))

test('WSL terminal window loses the request when its owner closes during confirmation', async () => fixture(async h => {
  const { id, owner, insert } = await terminalWindowFixture(h, 'copilot')
  const held = h.holdMessageBoxes()
  const result = insert()
  await waitFor(() => held.length, count => count === 1, 'confirmation')
  h.answerMessageBoxes(1)
  await h.request('desktop:close-tab', id)
  held[0]!.answer(1)
  assert.equal((await result).result, 'refused')
  assert.deepEqual(owner.written, [])
}))

test('WSL terminal window reopens its own document and checks the recipient at acknowledgment', async () => fixture(async h => {
  const { id, owner, terminal, text, insert } = await terminalWindowFixture(h, 'copilot', true)
  h.windowFor(id).close()
  h.answerMessageBoxes(1)
  const result = insert()
  const document = await waitFor(() => h.windowFor(id), Boolean, 'reopened document')
  const message = () => document.messages.find(event => event.channel === 'desktop:tool-prompt-request')
  assert.equal(message(), undefined)
  document.webContents.emit('did-finish-load')
  const token = (await waitFor(message, Boolean, 'document request'))!.payload
  assert.equal(await h.request('desktop:tool-prompt-accept', token, id), false)
  assert.equal(await h.requestIn(id, 'desktop:tool-prompt-accept', token, id), true)
  assert.deepEqual(await result, { result: 'pasted' })
  assert.deepEqual(owner.written, [taskPasteSequence(terminalQuote(terminal, 'selection', text).quote)])
}))

test('WSL terminal window refuses late acknowledgments after input, restart, or return to the panel', async () => fixture(async h => {
  const { id, project, owner, terminal, state, insert } = await terminalWindowFixture(h, 'copilot')
  const window = h.windowFor()
  Object.assign(window.webContents, { isLoading: () => false })
  h.answerMessageBoxes(1)
  const refuse = async (change: () => void | Promise<void>) => {
    const start = window.messages.length
    const recipient = (await state()).promptTarget.terminalRecipient
    const result = insert({ terminal: { recipient, excerpt: 'split-selection' } })
    const message = await waitFor(() => window.messages.slice(start).find(event => event.channel === 'desktop:tool-prompt-request'),
      Boolean, 'pending paste')
    await change()
    assert.equal(await h.request('desktop:tool-prompt-accept', message!.payload, id), false)
    assert.equal((await result).result, 'refused')
    assert.deepEqual(owner.written, [])
  }
  await refuse(() => h.promptDraft(id).confirmEmptyInput())
  await refuse(() => h.prepareLinuxTab(id))
  await refuse(() => h.updateSessionId(id, randomUUID()))
  await refuse(() => h.setDesktopSendStarting(id, true))
  h.setDesktopSendStarting(id, false)
  await refuse(async () => { await h.requestTool(terminal.id, 'desktop:tools-action', project.id, { type: 'return', id: terminal.id }) })
  await h.request('desktop:tools-action', project.id, { type: 'pop-out', id: terminal.id })
  await refuse(() => h.seedHeldInputForTest(id, ['\r']))
  assert.deepEqual(h.readHeldInputForTest(id), ['\r'], 'a pending Enter was neither sent nor consumed')
}))

test('WSL Files follows the selected checkout and rejects stale listings and opens without falling back', async () => fixture(async h => {
  const location = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }
  const project = createWorkspaceProfile(location, 'default', 'continue')
  const key = (folder: string) => 'wsl:' + location.guid + ':' + folder
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  const first = { path: '/home/u/repo.worktrees/first', name: 'first', branch: 'first' }
  const second = { path: '/home/u/repo.worktrees/second', name: 'second', branch: 'second' }
  let confirmed = true, existing = false
  const calls: string[] = []
  let duringList: (() => Promise<unknown>) | undefined
  h.stubWsl(async (_id, request, root) => {
    calls.push(request.op + ' ' + (root ?? 'workspace'))
    if (request.op === 'worktrees') return confirmed ? [first, second].filter(tree => tree.path === request.path) : []
    if (request.op === 'file-worktree') {
      assert.equal((request as { workspace?: string }).workspace, location.root)
      return confirmed ? [first, second].filter(tree => tree.path === root) : []
    }
    if (request.op === 'list') {
      await duringList?.()
      return { entries: [{ name: root, kind: 'file' }], truncated: false }
    }
    if (request.op === 'open') return { ok: true, path: request.path }
    if (request.op === 'read') {
      assert.equal((request as { poll?: boolean }).poll, true)
      return { status: 'unchanged' }
    }
    throw new Error('Unexpected operation ' + request.op)
  }, path => path, () => true, { existing: () => existing })
  const one = await h.createWslCopilot(project.id, undefined, first, 'first-owner')
  const two = await h.createWslCopilot(project.id, undefined, second)
  const activate = (id: string) => h.request('desktop:activate-tab', id)
  const folder = async () => (await h.request<{ projects: { activeId: string }[] }>('desktop:tools-action',
    project.id, { type: 'add', kind: 'folder' })).projects[0]!.activeId
  const list = (id: string, path: string) => h.request('desktop:workspace-folder-list', project.id, id, '', false, key(path))
  await activate(one)
  const a = await folder()
  assert.deepEqual(await list(a, first.path), { entries: [{ name: first.path, kind: 'file' }], truncated: false })
  duringList = () => h.request('desktop:tools-action', project.id, { type: 'select', id: a })
  assert.deepEqual(await list(a, first.path), { entries: [{ name: first.path, kind: 'file' }], truncated: false },
    'selecting the active Files tab again must keep the pending listing')
  duringList = () => activate(two)
  assert.equal(await list(a, first.path), null)
  duringList = undefined
  const b = await folder()
  assert.deepEqual(await list(b, second.path), { entries: [{ name: second.path, kind: 'file' }], truncated: false })
  const open = (path: string) => h.request<{ ok: boolean }>('desktop:workspace-folder-open', project.id, b, '文档.md', key(path))
  assert.deepEqual(await open(first.path), { ok: false, reason: 'canceled' })
  confirmed = false
  await assert.rejects(list(b, second.path), /worktree/)
  await assert.rejects(open(second.path), /worktree/)
  assert.ok(!calls.includes('list workspace') && !calls.some(call => call.startsWith('open ')))
  confirmed = true
  // The stubbed worker can still answer an old file request during removal.
  const release = h.reserveWslRemoval(location.guid, second.path)
  try {
    await assert.rejects(open(second.path), /checkout is being removed/)
    assert.deepEqual(h.wslToolFolders(project.id).files, [])
  } finally { release() }
  assert.equal((await open(second.path)).ok, true)
  const panel = await h.request<{ projects: { activeId: string; tabs: { id: string; file?: { root: string } }[] }[] }>('desktop:tools-state', 800)
  const { activeId, tabs } = panel.projects[0]!
  assert.equal(tabs.find(tab => tab.id === activeId)?.file?.root, key(second.path))
  calls.length = 0
  const poll = () => h.request<{ status: string }>('desktop:file-read', project.id, activeId, 'r1', false, true)
  await assert.rejects(poll(), /disconnected/)
  assert.deepEqual(calls, [])
  existing = true
  assert.equal((await poll()).status, 'unchanged')
  confirmed = false
  assert.equal((await poll()).status, 'root-missing')
  assert.deepEqual(calls, ['file-worktree ' + second.path, 'read ' + second.path, 'file-worktree ' + second.path])
  await h.request('desktop:close-tab', two)
  assert.deepEqual(h.wslToolFolders(project.id).files, [second.path], 'the workspace File tab still holds its checkout')
  await h.request('desktop:tools-action', project.id, { type: 'close', id: activeId })
  assert.deepEqual(h.wslToolFolders(project.id).files, [])
}))

test('a WSL folder can refresh deliberately but repeated passive listings never request a launch', async () => fixture(async h => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  const asked: string[] = []
  h.stubWsl((_id, request) => {
    asked.push(request.op)
    return { entries: [], truncated: false }
  }, path => path, () => false)
  await h.restore()
  assert.deepEqual(asked, [], 'even a legacy empty workspace cannot auto-start a session')
  const panel = await h.request<{ projects: { activeId: string }[] }>('desktop:tools-action', project.id, { type: 'add', kind: 'folder' })
  const list = async (refresh?: unknown) => h.request('desktop:workspace-folder-list', project.id, panel.projects[0]!.activeId, '', refresh)
  for (const flag of [undefined, false, 'true']) await assert.rejects(list(flag), /WSL disconnected/)
  assert.deepEqual(asked, [])
  assert.deepEqual(await list(true), { entries: [], truncated: false })
  await assert.rejects(list(), /WSL disconnected/)
  assert.deepEqual(asked, ['list'])
}))

test('WSL Sessions ranks output ahead of unload, quit order and restoring the selected tab', async () => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: randomUUID(), root: '/home/u/project' })
  const filter = { text: '', workspaceId: project.id, cli: null, status: null, offset: 0 }
  let saved = ''
  let latest = ''
  await fixture(async (h, directory) => {
    h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
    h.createTestWindow()
    const first = await h.createWslCopilot(project.id)
    const idle = await h.createWslCopilot(project.id)
    const selected = await h.createWslCopilot(project.id)
    h.registerAndSaveTab(project.id)
    const list = () => h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', filter)
    const before = (await list()).rows.find(row => row.tabId === selected)!
    await waitFor(() => Date.now(), now => now > before.lastActivityAt!, 'distinct output timestamp')
    h.spawns[0]!.emitData('newer output')
    const active = (await list()).rows.find(row => row.tabId === first)!
    latest = active.id
    assert.equal((await list()).latestWslId, latest)
    await waitFor(() => Date.now(), now => now > active.lastActivityAt!, 'distinct stop timestamp')
    h.spawns[1]!.onKill = () => h.spawns[1]!.emitData('WSL shutdown')
    await h.request('desktop:unload-tab', idle)
    assert.ok((await h.readSessionLog(idle)).includes('WSL shutdown'))
    assert.ok(!h.windowFor().messages.some(m => m.channel === 'desktop:tab-output' && m.payload.data === 'WSL shutdown'))
    assert.equal((await list()).latestWslId, latest)
    h.beginQuit()
    await h.waitForQuit()
    await h.flushConfig()
    const config = await readDesktopConfig(join(directory, 'desktop.json'))
    const tabs = config.profiles.find(p => p.id === project.id)!.tabs
    assert.equal(tabs.length, 3)
    assert.equal(tabs.find(tab => tab.active)?.catalogId, before.id)
    assert.equal(tabs.find(tab => tab.catalogId === latest)?.lastActivityAt, active.lastActivityAt)
    saved = JSON.stringify(config)
  })
  await fixture(async h => {
    h.configure(JSON.parse(saved), EMPTY_COPILOT_CAPABILITIES)
    h.createTestWindow()
    await h.restoreSaved()
    assert.equal((await h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', filter)).latestWslId, latest)
    assert.equal(h.spawns.length, 0)
  })
})

test('WSL tool paths require a trusted main window, native consent and a successful directory check', async () => fixture(async h => {
  const distro = { name: 'Ubuntu', guid: randomUUID() }
  h.configure(structuredClone(DEFAULT_DESKTOP_CONFIG), EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.startableWsl()
  const paths = ['/home/u/.nvm/versions/node/v24/bin', '/home/u/cli tools']
  const save = (value: string[]) => h.request('desktop:wsl-save-tool-paths', distro, value)
  for (const name of ['desktop:wsl-tool-preferences', 'desktop:wsl-save-tool-paths', 'desktop:wsl-inspect-tools', 'desktop:wsl-recheck-cli']) {
    await assert.rejects(async () => h.requestWithFrame(name, 'https://untrusted.test'), /untrusted renderer/i)
    await assert.rejects(async () => h.requestSettings(name, distro, paths), /untrusted renderer/i)
  }
  const cancelled = h.answerMessageBoxes(0)
  await assert.rejects(save(['/tmp:/bin']), /absolute Linux/)
  assert.equal(cancelled.length, 0)
  await assert.rejects(save(paths), /not changed/)
  assert.equal(cancelled[0]?.defaultId, 0)
  assert.equal(cancelled[0]?.cancelId, 0)
  assert.ok(cancelled[0]?.detail.includes(paths.join('\n')))
  const confirmed = h.answerMessageBoxes(1)
  await assert.rejects(save(['/missing']), /Missing directory/)
  assert.deepEqual(await h.request('desktop:wsl-tool-preferences', distro), { active: [], saved: [] })
  assert.deepEqual(await save(paths), { active: paths, saved: paths })
  assert.deepEqual(await save([]), { active: [], saved: [] })
  assert.equal(confirmed.length, 2)
  assert.equal(h.spawns.length, 0)
}))

test('a WSL tab sees the installed version change and stages path edits without changing its running version', async () => fixture(async h => {
  const distro = { name: 'Ubuntu', guid: randomUUID() }
  const project = createWorkspaceProfile({ ...distro, root: '/home/u/project' }, 'read-only')
  project.tabs = [{ title: 'Saved', lastSessionId: SOURCE }]
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  let probes = 0
  h.stubWsl((_id, request) => {
    if (request.op === 'cli-version') { probes++; return '1.2.4' }
    if (request.op === 'launch') return { program: '/bin/copilot', args: ['--resume=' + SOURCE], sessionId: SOURCE, warning: null, version: '1.2.3' }
    return null
  }, path => path)
  h.startableWsl(true)
  await h.restoreSaved()
  const current = async () => (await h.request('desktop:get-state')).tabs[0]!
  const id = (await current()).id
  const recheck = () => h.request('desktop:wsl-recheck-cli', id)
  await assert.rejects(async () => recheck(), /running WSL tab/)
  await h.request('desktop:restart-tab', id)
  assert.equal((await current()).wslCliCheck?.version, '1.2.3')
  await recheck()
  assert.equal(probes, 1)
  assert.equal((await current()).cliVersion, '1.2.3')
  assert.equal((await current()).wslCliCheck?.version, '1.2.4')
  h.answerMessageBoxes(1)
  const paths = ['/opt/node/bin']
  assert.deepEqual(await h.request('desktop:wsl-save-tool-paths', distro, paths), { active: [], saved: paths })
  assert.equal((await current()).wslCliCheck?.version, '1.2.4')
}))

test('WSL Sessions Continue launches the newest ID after passive selection and focuses it after failed validation', async () => fixture(async h => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: randomUUID(), root: '/home/u/project' }, 'read-only')
  project.tabs = [
    { title: 'Older', lastSessionId: SOURCE, lastActivityAt: 1000, active: true },
    { title: 'Newer', lastSessionId: FORK, lastActivityAt: 2000 },
  ]
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  const requests: (string | null)[] = []
  h.stubWsl((_id, request) => {
    assert.equal(request.op, 'launch')
    const { session } = request as unknown as { session: import('./wsl-protocol.js').WslSession }
    requests.push(session.id)
    if (session.id === SOURCE) throw new Error('missing conversation')
    return { program: '/bin/copilot', args: ['--resume=' + session.id], sessionId: session.id, warning: null, version: '1' }
  }, path => path)
  h.startableWsl()
  const filter = { text: '', workspaceId: project.id, cli: null, status: null, offset: 0 }
  const list = () => h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', filter)
  const latest = () => h.request('desktop:continue-wsl-session', filter)
  await h.restoreSaved()
  const rows = (await list()).rows
  const older = rows.find(row => row.title === 'Older')!
  const newer = rows.find(row => row.title === 'Newer')!
  assert.deepEqual(requests, [])
  assert.equal((await latest()).activeTabId, newer.tabId)
  assert.deepEqual(requests, [FORK])
  await assert.rejects(h.request('desktop:open-desktop-session', older.id), /missing conversation/)
  assert.equal((await list()).rows.find(row => row.id === older.id)?.lastActivityAt, 1000)
  assert.equal((await latest()).activeTabId, newer.tabId)
  assert.deepEqual(requests, [FORK, SOURCE])
}))

test('WSL Sessions keeps the most recently active conversation when an older tab closes', async () => fixture(async h => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: randomUUID(), root: '/home/u/project' })
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  const older = await h.createWslCopilot(project.id)
  const newer = await h.createWslCopilot(project.id)
  const filter = { text: '', workspaceId: project.id, cli: null, status: null, offset: 0 }
  const list = () => h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', filter)
  const initial = (await list()).rows.find(row => row.tabId === older)!
  await waitFor(() => Date.now(), now => now > initial.lastActivityAt!, 'separate activity times')
  h.spawns[1]!.emitData('new output')
  const latest = (await list()).rows.find(row => row.tabId === newer)!
  assert.ok(latest.lastActivityAt! > initial.lastActivityAt!)
  await h.request('desktop:close-tab', older)
  const page = await list()
  assert.equal(page.rows.find(row => row.id === initial.id)?.lastActivityAt, initial.lastActivityAt)
  assert.equal(page.latestWslId, latest.id)
  assert.equal((await h.request('desktop:continue-wsl-session', filter)).activeTabId, newer)
  assert.equal(h.spawns.length, 2)
}))

test('WSL Sessions keeps the only saved record when the user closes during a failed resume', async () => fixture(async (h, directory) => {
  const profile = createWorkspaceProfile({ name: 'Ubuntu', guid: randomUUID(), root: '/home/u/project' }, 'read-only')
  profile.tabs = [{ title: 'Saved', lastSessionId: SOURCE }]
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.stubWsl((_id, request) => {
    assert.equal(request.op, 'launch')
    return { program: '/bin/copilot', args: ['--resume=' + SOURCE], sessionId: SOURCE, warning: null, version: '1' }
  }, path => path)
  h.startableWsl()
  const list = () => h.request<DesktopSessionsPage>('desktop:list-desktop-sessions',
    { text: '', workspaceId: profile.id, cli: null, status: null, offset: 0 })
  const id = (await list()).rows[0]!.id
  const hold = checkoutGate(), entered = checkoutGate()
  h.setNextSpawn(async () => { entered.release(); await hold.wait; throw new Error('failed launch') })
  const launch = assert.rejects(h.request('desktop:open-desktop-session', id), /failed launch/)
  await entered.wait
  const close = h.request('desktop:close-tab', (await h.request('desktop:get-state')).tabs[0]!.id)
  hold.release()
  await Promise.all([launch, close])
  await h.flushConfig()
  assert.deepEqual((await list()).rows.map(row => [row.id, row.status]), [[id, 'closed']])
  const saved = await readDesktopConfig(join(directory, 'desktop.json'))
  assert.equal((saved.sessionArchive as { closed: ClosedDesktopSession[] }).closed[0]?.id, id)
  await assert.rejects(h.request('desktop:reopen-session'), /No recently closed/)
}))

test('WSL Sessions failed resume during startup retains only the still pending tabs', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  profile.tabs = [{ title: 'Original', lastSessionId: SOURCE }]
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: randomUUID(), root: '/home/u/project' }, 'read-only')
  project.tabs = [{ title: 'A', lastSessionId: SOURCE, active: true }, { title: 'B', lastSessionId: FORK }]
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile, project], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.stubWsl((_id, request) => {
    assert.equal(request.op, 'launch')
    const { session } = request as unknown as { session: import('./wsl-protocol.js').WslSession }
    return { program: '/bin/copilot', args: ['--resume=' + session.id], sessionId: session.id, warning: null, version: '1' }
  }, path => path)
  h.startableWsl()
  let release!: () => void, started!: () => void
  const starting = new Promise<void>(resolve => { started = resolve })
  h.setNextSpawn(() => { started(); return new Promise<void>(resolve => { release = resolve }) })
  const restore = h.restoreSaved()
  await starting
  const filter = { text: '', workspaceId: project.id, cli: null, status: null, offset: 0 }
  const list = () => h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', filter)
  const { rows } = await list()
  const a = rows.find(row => row.title === 'A')!
  const b = rows.find(row => row.title === 'B')!
  let fail!: (error: Error) => void, entered!: () => void
  const pending = new Promise<void>(resolve => { entered = resolve })
  h.setNextSpawn(() => { entered(); return new Promise<void>((_, reject) => { fail = reject }) })
  const launch = assert.rejects(h.request('desktop:open-desktop-session', a.id), /failed launch/)
  await pending
  release()
  await restore
  fail(new Error('failed launch'))
  await launch
  await h.flushConfig()
  const saved = (await readDesktopConfig(join(directory, 'desktop.json'))).profiles.find(p => p.id === project.id)!.tabs
  assert.deepEqual(saved.map(tab => tab.catalogId).sort(), [a.id, b.id].sort())
  assert.equal(saved.find(tab => tab.active)?.catalogId, a.id)
  assert.equal((await list()).rows.length, 2)
  await h.request('desktop:open-desktop-session', b.id)
  assert.equal((await list()).rows.find(row => row.id === b.id)?.status, 'running')
}))

test('WSL Sessions triage never connects to a stopped distribution or recreates a missing workspace', async () => fixture(async (h, directory) => {
  const host = createWorkspaceProfile(directory)
  const linux = createWorkspaceProfile({ name: 'Ubuntu', guid: randomUUID(), root: '/home/u/project' })
  const missing: ClosedDesktopSession = {
    workspacePath: null, wsl: { name: 'Debian', guid: randomUUID(), root: '/home/u/project' },
    id: randomUUID(), workspaceId: randomUUID(), workspaceName: 'Gone', cwd: '/home/u/project', closedAt: 1,
    tab: { title: 'Plan', lastSessionId: SOURCE },
  }
  host.tabs = [{ ...missing.tab }]
  linux.tabs = [{ ...missing.tab }]
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [host, linux], activeProfileId: host.id,
    sessionArchive: { version: 1, summaries: {}, closed: [missing] } }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  let calls = 0
  h.stubWsl(() => { calls++; throw new Error('Distribution stopped') }, path => path, () => false, { opened: () => { calls++ } })
  const list = () => h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', { text: '', workspaceId: null, status: null, cli: null, offset: 0 })
  const set = (id: string, action: string) => h.request('desktop:set-session-triage', id, action)
  const rows = (await list()).rows
  assert.equal(rows.length, 3)
  const id = rows.find(row => row.workspaceId === linux.id)!.id
  await set(id, '15m')
  await set(missing.id, 'done')
  const after = (await list()).rows
  assert.equal(after.find(row => !row.wsl)!.triage, undefined)
  assert.equal(after.find(row => row.id === id)!.triage?.state, 'snoozed')
  const gone = after.find(row => row.id === missing.id)!
  assert.equal(gone.triage?.state, 'done')
  assert.match(gone.openBlocked!, /unavailable/)
  await set(missing.id, 'active')
  await set(id, 'active')
  assert.deepEqual((await list()).rows, rows)
  assert.equal((await readDesktopConfig(join(directory, 'desktop.json'))).profiles.length, 2)
  assert.equal(calls, 0)
  assert.equal(h.spawns.length, 0)
}))

test('WSL Sessions keeps cold collections and dormant tabs separate from host History and other distributions', async () => fixture(async (h, directory) => {
  const projects = ['Ubuntu', 'Debian'].map(name => {
    const project = createWorkspaceProfile({ name, guid: randomUUID(), root: '/home/u/project' })
    project.tabs = [{ title: 'Same name', lastSessionId: SOURCE }]
    return project
  })
  const primary = projects[0]!
  const host = createWorkspaceProfile(directory)
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [...projects, host], activeProfileId: primary.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  const calls: string[] = []
  h.stubWsl(id => { calls.push(id); throw new Error('Disconnected') }, path => path)
  h.startableWsl()
  const query = { text: '', workspaceId: null, cli: null, status: null, offset: 0 }
  const list = () => h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', query)
  const edit = (action: unknown) => h.request('desktop:edit-session-collection', action)
  const { rows } = await list()
  assert.equal(rows.length, 2)
  await edit({ type: 'create', name: 'Review' })
  const id = (await list()).collections[0]!.id
  for (const row of rows) await edit({ type: 'add', id, sessionId: row.id })
  await h.restore()
  const live = (await list()).rows.find(row => row.workspaceId === primary.id)!
  assert.equal(live.id, rows.find(row => row.workspaceId === primary.id)!.id)
  assert.equal(live.status, 'dormant')
  await assert.rejects(async () => h.request('desktop:open-session-history', SOURCE), /no longer stored/)
  assert.deepEqual(calls, [])
  await assert.rejects(async () => h.request('desktop:open-desktop-session', live.id, id), /reconnect/)
  assert.deepEqual(calls, [primary.id])
  const retry = (await list()).rows.find(row => row.id === live.id)!
  assert.equal(retry.tabId, live.tabId)
  assert.equal(retry.wsl?.distro, 'Ubuntu')
  await h.request('desktop:set-session-triage', retry.id, 'done')
  assert.equal((await h.request('desktop:activate-tab', retry.tabId)).activeTabId, retry.tabId)
  assert.deepEqual(calls, [primary.id], 'selecting the failed tab from an alert does not retry a launch')
}))

test('Reopen last closed WSL session previews offline after restart and requires stored history on Resume', async () => {
  const location = { name: 'ReopenFixture', guid: randomUUID(), root: '/home/u/repo' }
  const profile = createWorkspaceProfile(location, 'read-only', 'continue')
  const tree = { path: '/home/u/Feature', name: 'Feature', branch: 'feature' }
  const config = { ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [profile], activeProfileId: profile.id }
  await fixture(async h => {
    h.configure(config, EMPTY_COPILOT_CAPABILITIES)
    h.createTestWindow()
    const id = await h.createWslCopilot(profile.id, undefined, tree)
    await h.request('desktop:close-tab', id)
    await h.flushConfig()
  })
  for (const stored of [false, true]) await fixture(async h => {
    const restored = JSON.parse(JSON.stringify(config))
    const closed = restored.sessionArchive.closed[0] as ClosedDesktopSession
    h.configure(restored, EMPTY_COPILOT_CAPABILITIES)
    h.createTestWindow()
    let calls = 0
    h.stubWsl((profileId, request, root) => {
      calls++
      assert.equal(profileId, profile.id)
      if (request.op === 'worktrees') return [tree]
      assert.equal(request.op, 'launch')
      assert.equal(root, tree.path)
      const { session } = request as unknown as { session: import('./wsl-protocol.js').WslSession }
      assert.equal(session.id, closed.tab.lastSessionId)
      assert.equal(session.requireStored, true)
      const args = [(stored ? '--resume=' : '--session-id=') + session.id]
      return { program: '/bin/copilot', args, sessionId: session.id, warning: null, version: '1' }
    }, path => path)
    await h.restore()
    h.startableWsl()
    const reopen = () => h.request('desktop:reopen-session')
    const questions = h.answerMessageBoxes(1)
    await reopen()
    assert.equal(calls, 0)
    assert.deepEqual(questions[0]?.buttons, ['Resume', 'Cancel'])
    assert.equal(questions[0]?.defaultId, 1)
    assert.ok(questions[0]?.detail.includes(location.name) && questions[0]?.detail.includes(tree.path))
    assert.equal((await h.request('desktop:get-state')).tabs.length, 0)
    h.answerMessageBoxes(0)
    if (stored) await reopen()
    else await assert.rejects(reopen(), /could not resume/)
    assert.equal(calls, 2)
    const state = await h.request('desktop:get-state')
    assert.deepEqual(state.tabs.map(tab => tab.lastSessionId), stored ? [closed.tab.lastSessionId] : [])
    if (stored) assert.equal(state.tabs[0]?.wslWorktree?.path, tree.path)
    await assert.rejects(reopen(), /No recently closed/)
  })
})

test('WSL Sessions keeps history asleep and resumes one exact worktree conversation after close and restart', async () => {
  const location = { name: 'CatalogFixture', guid: randomUUID(), root: '/home/u/repo' }
  const project = createWorkspaceProfile(location, 'read-only', 'continue')
  const feature = { path: '/home/u/Feature', name: 'Feature', branch: 'feature' }
  const query = { text: '', workspaceId: project.id, cli: null, status: null, offset: 0 }
  const config = { ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }
  let saved = ''
  await fixture(async h => {
    h.configure(config, EMPTY_COPILOT_CAPABILITIES)
    h.createTestWindow()
    const tab = await h.createWslCopilot(project.id, undefined, feature)
    h.registerAndSaveTab(project.id)
    const [row] = (await h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', query)).rows
    assert.equal(row?.tabId, tab)
    await h.request('desktop:save-session-summary', row!.id, 'Continue here')
    await h.request('desktop:set-session-triage', row!.id, 'done')
    await h.request('desktop:rename-tab', tab, 'Name pending at exit')
    await h.request('desktop:close-tab', tab)
    await h.flushConfig()
    const closed = (await h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', query)).rows[0]!
    assert.equal(closed.status, 'closed')
    assert.equal(closed.id, row!.id)
    assert.equal(closed.summary, 'Continue here')
    assert.equal(closed.triage?.state, 'done')
    saved = JSON.stringify(config)
  })
  await fixture(async h => {
    const restored = JSON.parse(saved)
    const closed = restored.sessionArchive.closed[0] as ClosedDesktopSession
    assert.equal(closed.tab.renamePending, true)
    h.configure(restored, EMPTY_COPILOT_CAPABILITIES)
    h.createTestWindow()
    let available = false
    let mode = 'fresh'
    let calls = 0
    h.stubWsl((profileId, request, root) => {
      calls++
      assert.equal(profileId, project.id)
      if (request.op === 'worktrees') return available ? [feature] : []
      if (request.op === 'session-export') {
        assert.equal(root, feature.path)
        assert.deepEqual(request, { op: 'session-export', source: { cli: 'copilot', id: closed.tab.lastSessionId, launchId: null } })
        return { version: 1, cli: 'copilot', partial: false, text: 'Saved Linux conversation' }
      }
      assert.equal(request.op, 'launch')
      assert.equal(root, feature.path)
      const { session } = request as unknown as { session: import('./wsl-protocol.js').WslSession }
      assert.equal(session.id, closed.tab.lastSessionId)
      assert.equal(session.requireStored, true)
      const args = [mode === 'fresh' ? '--session-id=' + session.id : '--resume=' + session.id]
      if (mode === 'exit') args.push('--fixture-early-exit')
      return { program: '/bin/copilot', args, sessionId: session.id, warning: null, version: '1' }
    }, path => path)
    await h.restore()
    const list = async () => (await h.request<DesktopSessionsPage>('desktop:list-desktop-sessions', query)).rows
    h.startableWsl()
    const open = async () => h.request('desktop:open-desktop-session', closed.id)
    const latest = async () => h.request('desktop:continue-wsl-session', query)
    assert.deepEqual((await list())[0]?.wsl, { distro: location.name, cwd: feature.path })
    assert.equal((await list())[0]?.triage?.state, 'done')
    assert.equal(calls, 0, 'passive listings do not wake Linux')
    const preview = async () => h.request<SessionTransfer>('desktop:preview-session-transfer', closed.id)
    await assert.rejects(preview(), /original WSL worktree/)
    await assert.rejects(latest(), /no longer a worktree/)
    available = true
    assert.equal((await preview()).text, 'Saved Linux conversation')
    await assert.rejects(open(), /could not resume/)
    mode = 'exit'
    await assert.rejects(open(), /exited|failed/)
    mode = 'resume'
    h.setNextSpawn(async () => { throw new Error('spawn failed') })
    await assert.rejects(open(), /spawn failed/)
    assert.equal((await list())[0]?.status, 'closed')
    assert.equal((await h.request('desktop:get-state')).tabs.length, 0)
    const before = calls
    await Promise.all([open(), latest()])
    await open()
    assert.equal(calls, before + 2)
    const rows = await list()
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.id, closed.id)
    assert.equal(rows[0]?.status, 'running')
    assert.equal(rows[0]?.summary, 'Continue here')
    assert.equal(rows[0]?.triage?.state, 'done')
    const resumed = (await h.request('desktop:get-state')).tabs[0]!
    assert.equal(resumed.title, 'Name pending at exit')
    assert.equal(resumed.renamePending, true)
    assert.ok(h.spawns.at(-1)?.args.includes('--resume=' + closed.tab.lastSessionId))
  })
})

test('a WSL tab saved in a worktree starts there only after Linux confirms the folder again', async () => fixture(async (harness) => {
  const distro = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555' }
  const project = createWorkspaceProfile({ ...distro, root: '/home/u/repo' }, 'default', 'continue')
  const feature = { path: '/home/u/repo.worktrees/feature-login', name: 'feature-login', branch: 'feature/login' }
  project.tabs = [
    { title: 'In the worktree', lastSessionId: null, wslWorktree: feature },
    // What a saved file may claim: the workspace itself, the root, a Windows path, a name no label may show.
    { title: 'Workspace itself', lastSessionId: null, wslWorktree: { ...feature, path: '/home/u/repo' } },
    { title: 'Root', lastSessionId: null, wslWorktree: { ...feature, path: '/' } },
    { title: 'Windows', lastSessionId: null, wslWorktree: { ...feature, path: 'D:\\repo' } },
    { title: 'Unshown', lastSessionId: null, wslWorktree: { ...feature, name: 'a\u202eb' } },
  ]
  const config = { ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }
  harness.configure(config, EMPTY_COPILOT_CAPABILITIES)
  const asked: { op: string; path?: string; root: string | undefined }[] = []
  let confirmed: unknown = []
  harness.stubWsl((_profileId, request, root) => {
    asked.push({ op: request.op, ...(request.path === undefined ? {} : { path: request.path }), root })
    if (request.op === 'worktrees') return confirmed
    throw new Error('No Linux here')
  }, path => path)
  await harness.restore()
  const tabs = async () => (await harness.request('desktop:get-state')).tabs
  const listed = await tabs()
  assert.deepEqual(listed.map(tab => [tab.title, tab.wslWorktree?.path]), [
    ['In the worktree', feature.path], ['Workspace itself', undefined], ['Root', undefined], ['Windows', undefined], ['Unshown', undefined]])
  assert.deepEqual(asked, [], 'restoring WSL tabs never starts a worker')
  assert.ok(listed.every(tab => tab.status === 'dormant'))
  const saved = listed[0]!
  assert.equal(saved.worktree ?? null, null, 'never a worktree on this computer')
  assert.equal(saved.launchWorktreePath, undefined)
  assert.deepEqual(harness.wslFacts(project.id).worktrees, [], 'a saved tab confirms nothing')

  // Linux says the folder is not a worktree of the repository any more: nothing is launched, and the tab says why.
  asked.length = 0
  await assert.rejects(async () => harness.request('desktop:restart-tab', saved.id),
    { message: `That folder is no longer a worktree of this project's repository: ${feature.path}. Close this tab and start a new session.` })
  assert.deepEqual(asked, [{ op: 'worktrees', path: feature.path, root: undefined }])
  const refused = (await tabs()).find(tab => tab.id === saved.id)!
  assert.match(refused.wslLaunchProblem ?? '', /no longer a worktree/)
  assert.deepEqual(refused.wslWorktree, feature, 'the tab still names where it was')

  // Confirmed, with the branch it has now: launched through a connection rooted in the worktree.
  confirmed = [{ ...feature, branch: 'feature/renamed' }]
  asked.length = 0
  await assert.rejects(async () => harness.request('desktop:restart-tab', saved.id), { message: 'No Linux here' })
  assert.deepEqual(asked, [{ op: 'worktrees', path: feature.path, root: undefined }, { op: 'launch', root: feature.path }])
  // Invalid worktree metadata cannot silently turn a saved conversation into a workspace-root launch.
  asked.length = 0
  await assert.rejects(async () => harness.request('desktop:restart-tab', listed[1]!.id), /cannot be started/)
  assert.deepEqual(asked, [])
  assert.deepEqual(harness.wslFacts(project.id).worktrees, [], 'a launch that failed runs nowhere')

  // What is written for the next start: the worktree with the tab that names it, and nothing for the others.
  await harness.request('desktop:rename-tab', saved.id, 'Renamed')
  await harness.flushConfig()
  const written = config.profiles[0]!.tabs
  assert.deepEqual(written.map(tab => tab.wslWorktree?.path), [feature.path, undefined, undefined, undefined, undefined])
  assert.equal(written.some(tab => tab.launchWorktreePath !== undefined), false)
}))

test('Windows shells in WSL preserve worktree ownership, isolate broadcasts and restore disconnected', { skip: process.platform !== 'win32' }, async () => fixture(async h => {
  const project = configureWsl(h)
  h.createTestWindow()
  h.windowFor().emit('show')
  const feature = { path: '/home/u/repo.worktrees/feature-login', name: 'feature-login', branch: 'feature/login' }
  h.stubWsl((_id, request) => {
    assert.equal(request.op, 'worktrees')
    return [feature]
  }, path => path)
  const owner = randomUUID()
  const session = await h.createWslCopilot(project.id, new WslReviewIntent(), feature, owner)
  const term = <T = { id: string }>(request: object) => h.request<T>('desktop:tool-terminal', project.id, request)
  const act = (action: object) => h.request<ToolsState>('desktop:tools-action', project.id, action)
  const agent = (request: object) => h.wslPaneRequest(project.id, owner, request)
  await h.request('desktop:tools-state', 800)
  // The fixture hasn't enabled a distribution check. Even an unavailable distro must allow this launch.
  const added = await act({ type: 'add', kind: 'local', windowsShell: true, terminal: { distro: 'Ignored' } })
  const host = added.projects[0]!.tabs.find(t => t.windowsShell)!
  assert.equal(added.windowsHome, homedir())
  assert.deepEqual([host.kind, host.ownerId, host.localCwd, host.wslCwd], ['local', owner, undefined, undefined])
  const windows = h.spawns.at(-1)!
  assert.deepEqual([windows.cwd, windows.args], [homedir(), ['-NoLogo']])
  const child = await term({ action: 'split', id: host.id })
  assert.equal(h.spawns.at(-1)!.cwd, homedir())
  h.skipWslDistributionCheck()
  const linux = await term<ToolTab>({ action: 'create', kind: 'local', config: { windowsShell: true } })
  assert.deepEqual([linux.kind, linux.ownerId, linux.wslCwd], ['wsl', owner, feature.path])
  const shell = h.spawns.at(-1)!
  assert.ok(shell.args.includes(feature.path))
  assert.deepEqual((await agent({ action: 'list' }) as ToolTab[]).map(t => t.id), [linux.id])
  for (const id of [host.id, child.id]) {
    for (const action of ['write', 'read', 'interrupt']) await assert.rejects(agent({ action, id, text: 'test' }), /does not belong/)
  }
  await act({ type: 'broadcast', enabled: true })
  await term({ action: 'broadcast', id: linux.id, text: 'linux' })
  await act({ type: 'select', id: host.id })
  await term({ action: 'broadcast', id: host.id, text: 'windows' })
  assert.deepEqual(shell.written, ['linux'])
  assert.deepEqual(windows.written, ['windows'])
  await act({ type: 'promote', id: host.id })
  await act({ type: 'visible', visible: false })
  assert.deepEqual((await agent({ action: 'list' }) as ToolTab[]).map(t => t.id), [linux.id])
  const before = h.spawns.length
  await h.reloadToolPanels()
  const list = await term<(ToolTab & { status: string })[]>({ action: 'list' })
  const saved = list.find(t => t.id === host.id)!
  assert.deepEqual([saved.status, saved.windowsShell, saved.ownerId, saved.localCwd], ['disconnected', true, undefined, undefined])
  assert.equal(list.find(t => t.id === linux.id)?.ownerId, owner)
  assert.ok(!list.some(t => t.id === child.id))
  assert.equal(h.spawns.length, before)
  await term({ action: 'start', id: host.id })
  assert.equal(h.spawns.at(-1)!.cwd, homedir())
  h.skipWslDistributionCheck()
  await term({ action: 'start', id: linux.id })
  assert.ok(h.spawns.at(-1)!.args.includes(feature.path))
  assert.deepEqual((await h.request<DesktopState>('desktop:get-state')).tabs.find(t => t.id === session)!.wslWorktree, feature)
}))

// A WSL shell is opened on Windows only: elsewhere the request is refused before any folder is chosen.
test('a shell opened by a WSL worktree session keeps that folder when it is moved to the workspace, split or restarted', { skip: process.platform !== 'win32' }, async () => fixture(async (h) => {
  const distro = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555' }
  const project = createWorkspaceProfile({ ...distro, root: '/home/u/repo' }, 'default', 'continue')
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  h.skipWslDistributionCheck()
  const feature = { path: '/home/u/repo.worktrees/feature-login', name: 'feature-login', branch: 'feature/login' }
  let confirmed: unknown = [feature]
  const asked: (string | undefined)[] = []
  h.stubWsl((_profileId, request) => {
    if (request.op !== 'worktrees') throw new Error('No Linux here')
    asked.push(request.path)
    return confirmed
  }, path => path)
  const terminal = <T = unknown>(request: Record<string, unknown>) => h.request<T>('desktop:tool-terminal', project.id, request)
  let count = 0
  /** The folder the shell that was just started runs in, as it was handed to wsl.exe. */
  const launched = (what: string): string | undefined => {
    assert.equal(h.spawns.length, ++count, what)
    const args = h.spawns.at(-1)!.args
    assert.deepEqual([args[0], args[1], args.at(-1)], ['--distribution', 'Ubuntu', 'shell'], what)
    return args[args.indexOf('desktop') + 1]
  }

  // A shell of the workspace itself runs in the workspace's folder, before and after a restart.
  const plain = await terminal<{ id: string; ownerId?: string }>({ action: 'create', kind: 'wsl' })
  assert.equal(plain.ownerId, undefined)
  assert.equal(launched('the workspace\'s shell'), '/home/u/repo')
  await terminal({ action: 'restart', id: plain.id })
  assert.equal(launched('its restart'), '/home/u/repo')
  assert.deepEqual(asked, [], 'no worktree is asked about for it')

  const tabId = await h.createWslCopilot(project.id, new WslReviewIntent(), feature)
  const owner = (await h.request('desktop:get-state')).tabs.find(candidate => candidate.id === tabId)!.browserProfileId ?? tabId
  count = h.spawns.length
  asked.length = 0
  const shell = await terminal<{ id: string; ownerId?: string }>({ action: 'create', kind: 'wsl' })
  assert.equal(shell.ownerId, owner, 'the shell belongs to the session')
  assert.equal(launched('the session\'s shell'), feature.path)
  // Moved to the workspace: no session owns it now. It is still the shell of that worktree, and so are its panes.
  await h.request('desktop:tools-action', project.id, { type: 'promote', id: shell.id })
  const moved = ((await h.request('desktop:tools-state', 800)) as { projects: { profileId: string; tabs: { id: string; ownerId?: string; wslCwd?: string }[] }[] })
    .projects.find(entry => entry.profileId === project.id)!.tabs.find(entry => entry.id === shell.id)!
  assert.deepEqual([moved.ownerId, moved.wslCwd], [undefined, feature.path], 'the tab itself holds the folder, which is what is saved with it')
  asked.length = 0
  await terminal({ action: 'split', id: shell.id })
  assert.equal(launched('its split, after the move'), feature.path)
  assert.deepEqual(h.wslToolFolders(project.id).terminals, [feature.path, feature.path], 'both panes prevent worktree cleanup')
  await terminal({ action: 'restart', id: shell.id })
  assert.equal(launched('its restart, after the move'), feature.path)
  assert.deepEqual(asked, [feature.path, feature.path], 'Linux confirmed the folder before each launch')
  // The session closes: the shell stays what it was.
  await h.request('desktop:close-tab', tabId)
  count = h.spawns.length
  await terminal({ action: 'restart', id: shell.id })
  assert.equal(launched('its restart, with the session gone'), feature.path)
  assert.ok(h.wslToolFolders(project.id).terminals.includes(feature.path), 'the moved terminal survives closing its session')
  // The folder is no longer a worktree of the repository: nothing starts, least of all in the workspace's own folder.
  confirmed = []
  await assert.rejects(terminal({ action: 'restart', id: shell.id }), /no longer a worktree of this project/)
  assert.equal(h.spawns.length, count)
}))

test('a WSL question closes with its request, lets the next one through, and is not remembered as a refusal', async () => fixture(async h => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  h.stubWsl(() => { throw new Error('No Linux here') }, path => path)
  const intent = new WslReviewIntent()
  const tabId = await h.createWslCopilot(project.id, intent)
  const host = h.wslHost(project.id, tabId, undefined, intent)
  const boxes = h.holdMessageBoxes()
  const shown = async (count: number) => { for (let i = 0; i < 100 && boxes.length < count; i++) await pause(20); assert.equal(boxes.length, count) }
  let wanted = true, live = true
  const share = { command: 'share-changes' as const, meetingId: 'M1', wanted: () => wanted }

  // Between two retries of the helper nobody waits, and the question stays for the next one.
  const first = host.approve(share, () => live)
  await shown(1)
  wanted = false
  await pause(1_400)
  assert.equal(boxes[0]!.closed, false)
  wanted = true
  boxes[0]!.answer(1)
  assert.equal(await first, true)

  // The request ends: its question goes, and the one queued behind it is asked.
  const second = host.approve(share, () => live)
  await shown(2)
  const next = host.approve(share, () => true)
  await pause(50)
  assert.equal(boxes.length, 2, 'one question at a time')
  live = false
  await shown(3)
  assert.equal(boxes[1]!.closed, true)
  assert.equal(await second, false)
  boxes[2]!.answer(1)
  assert.equal(await next, true)

}))

test('a WSL session running in a worktree keeps its files, its Git panel, discard checks and meeting consent in that folder', async () => fixture(async (h, directory) => {
  const distro = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555' }
  const project = createWorkspaceProfile({ ...distro, root: '/home/u/repo' }, 'default', 'continue')
  // Workspaces a person may have open beside it: the worktree by itself, the folder above the project, another distribution.
  const standalone = createWorkspaceProfile({ ...distro, root: '/home/u/repo.worktrees/feature-login' }, 'default', 'continue')
  const above = createWorkspaceProfile({ ...distro, root: '/home/u' }, 'default', 'continue')
  const elsewhere = createWorkspaceProfile({ name: 'Debian', guid: '99999999-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  const config = { ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [project, standalone, above, elsewhere], activeProfileId: project.id }
  h.configure(config, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  const feature = { path: standalone.wsl!.root, name: 'feature-login', branch: 'feature/login' }
  const sibling = '/home/u/repo.worktrees/other'
  const key = (root: string) => `wsl:${distro.guid}:${root}`
  const asked: { op: string; path?: string; root: string | undefined }[] = []
  let connected = true
  let confirmed: unknown = [feature]
  // Exercise passive reads through the workspace when there is no live worktree worker.
  h.stubWsl((profileId, request, root) => {
    assert.equal(profileId, project.id)
    asked.push({ op: request.op, ...(typeof request.path === 'string' ? { path: request.path } : {}), root })
    if (request.op === 'worktrees') return confirmed
    if (request.op === 'open') return { ok: true, path: request.path }
    if (request.op === 'read') return { status: 'ok', kind: 'text', text: `read in ${root ?? 'the workspace'}`, revision: 'r1' }
    if (request.op === 'meeting-changes') return `patch of ${root ?? 'the workspace'}`
    throw new Error('No Linux here')
  }, path => path, () => connected, { existing: () => false })
  const facts = (id = project.id) => h.wslFacts(id)

  // Discard checks. Nothing runs yet: no workspace is busy.
  assert.deepEqual([project, standalone, above, elsewhere].map(profile => facts(profile.id).busy), [false, false, false, false])
  const intent = new WslReviewIntent()
  const tabId = await h.createWslCopilot(project.id, intent, feature)
  assert.deepEqual(facts().worktrees, [feature.path])
  // The session works in the worktree: a discard there waits in its own workspace, in a workspace opened on that
  // worktree and in one around it, and nowhere else.
  assert.deepEqual([project, standalone, above, elsewhere].map(profile => facts(profile.id).busy), [true, true, true, false])
  const tab = (await h.request('desktop:get-state')).tabs.find(candidate => candidate.id === tabId)!
  assert.deepEqual(tab.wslWorktree, feature)
  assert.equal(tab.workspaceProfileId, project.id)

  // A path clicked in its terminal starts at the worktree, and is read through a connection rooted there, once Linux
  // has confirmed the folder again.
  const open = (source: unknown, path: string) => h.request('desktop:open-file', source, path, null) as Promise<{ ok: boolean; reason?: string }>
  asked.length = 0
  assert.deepEqual(await open({ tabId }, 'src/a.ts'), { ok: true })
  assert.deepEqual(asked, [{ op: 'worktrees', path: feature.path, root: undefined }, { op: 'open', path: 'src/a.ts', root: feature.path }])
  // The same relative path in the workspace's folder is another file, in another tab, read by the workspace's worker.
  asked.length = 0
  assert.deepEqual(await open({ tabId }, '/home/u/repo/src/a.ts'), { ok: true })
  assert.deepEqual(asked, [{ op: 'open', path: 'src/a.ts', root: undefined }])
  // Above both, or in a sibling worktree no session runs in: outside what this session may open.
  assert.deepEqual(await open({ tabId }, '/home/u/notes.txt'), { ok: false, reason: 'outside-workspace' })
  assert.deepEqual(await open({ tabId }, sibling + '/x.ts'), { ok: false, reason: 'outside-workspace' })
  const fileTabs = async () => ((await h.request('desktop:tools-state', 800)) as { projects: { profileId: string; tabs: { id: string; kind: string; file?: { root: string; path: string } }[] }[] })
    .projects.find(entry => entry.profileId === project.id)!.tabs.filter(entry => entry.kind === 'file')
  let files = await fileTabs()
  assert.deepEqual(files.map(entry => entry.file), [{ root: key(feature.path), path: 'src/a.ts' }, { root: key('/home/u/repo'), path: 'src/a.ts' }])
  const [inWorktree, inWorkspace] = files as [typeof files[number], typeof files[number]]

  connected = false
  asked.length = 0
  await h.request('desktop:file-watch', project.id, inWorktree.id, true)
  assert.equal(await h.request('desktop:file-asset', project.id, inWorktree.id, 'image.png'), null)
  for (const file of [inWorktree, inWorkspace]) {
    await assert.rejects(async () => h.request('desktop:file-read', project.id, file.id, null), /WSL disconnected/)
  }
  assert.equal(asked.length, 0, 'a passive read cannot even start the worktree check')
  await h.request('desktop:file-read', project.id, inWorktree.id, null, true)
  assert.deepEqual(asked.map(item => item.op), ['worktrees', 'read'], 'Reload checks the worktree and reads once')
  connected = true

  // Reading: each tab in its own folder, and the worktree's only after Linux confirmed it for this read.
  asked.length = 0
  assert.equal(((await h.request('desktop:file-read', project.id, inWorktree.id, null)) as { text: string }).text, `read in ${feature.path}`)
  assert.deepEqual(asked, [{ op: 'worktrees', path: feature.path, root: undefined }, { op: 'read', path: 'src/a.ts', root: feature.path }])
  asked.length = 0
  assert.equal(((await h.request('desktop:file-read', project.id, inWorkspace.id, null)) as { text: string }).text, 'read in the workspace')
  assert.deepEqual(asked, [{ op: 'read', path: 'src/a.ts', root: undefined }])
  // A link in the worktree's file starts beside that file, in the worktree.
  asked.length = 0
  assert.deepEqual(await open({ profileId: project.id, fileTabId: inWorktree.id }, './b.md'), { ok: true })
  assert.deepEqual(asked.filter(request => request.op === 'open'), [{ op: 'open', path: 'src/b.md', root: feature.path }])
  // The Git panel names a repository folder: a worktree a session runs in is its own root, anything else the workspace's.
  asked.length = 0
  assert.deepEqual(await open({ profileId: project.id, folder: feature.path }, 'c.txt'), { ok: true })
  assert.deepEqual(asked.at(-1), { op: 'open', path: 'c.txt', root: feature.path })
  assert.deepEqual(await open({ profileId: project.id, folder: sibling }, 'c.txt'), { ok: false, reason: 'outside-workspace' })
  assert.deepEqual(await open({ profileId: project.id, folder: '/home/u/repo/packages' }, 'c.txt'), { ok: true })
  assert.deepEqual(asked.at(-1), { op: 'open', path: 'packages/c.txt', root: undefined })

  // The folder is replaced while the tab stays open: Linux no longer confirms it. Nothing more is read there, the File
  // tab says its folder is gone, and the worktree leaves the Git panel's list and the discard checks of other workspaces.
  confirmed = []
  asked.length = 0
  assert.deepEqual(await h.request('desktop:file-read', project.id, inWorktree.id, null), { status: 'root-missing' })
  if (process.platform === 'win32') {
    await h.request('desktop:tools-action', project.id, { type: 'select', id: inWorktree.id })
    await assert.rejects(h.request('desktop:file-command', project.id, inWorktree.id, 'copy-file', 'a'.repeat(64)), /worktree/)
  }
  assert.deepEqual(await open({ tabId }, 'src/a.ts'), { ok: false, reason: 'outside-workspace' })
  assert.deepEqual(await open({ profileId: project.id, fileTabId: inWorktree.id }, './b.md'), { ok: false, reason: 'outside-workspace' })
  assert.equal(asked.some(request => request.op !== 'worktrees'), false, 'only the question whether it is still a worktree was sent')
  assert.deepEqual(facts().worktrees, [])
  assert.deepEqual(await open({ profileId: project.id, folder: feature.path }, 'c.txt'), { ok: false, reason: 'outside-workspace' })
  // The workspace's own file is unaffected.
  assert.equal(((await h.request('desktop:file-read', project.id, inWorkspace.id, null)) as { text: string }).text, 'read in the workspace')
  // The tab still names the folder, which stays the cautious reading for a discard in a workspace opened on it.
  assert.equal(facts(standalone.id).busy, true)

  // Meetings. The patch of a worktree session is read in the worktree, after the same check, every time.
  const inFeature = h.wslHost(project.id, tabId, feature.path, intent)
  await assert.rejects(inFeature.changes(), /no longer a worktree/)
  assert.equal(asked.some(request => request.op === 'meeting-changes'), false)
  confirmed = [feature]
  asked.length = 0
  assert.equal(await inFeature.changes(), `patch of ${feature.path}`)
  assert.deepEqual(asked, [{ op: 'worktrees', path: feature.path, root: undefined }, { op: 'meeting-changes', root: feature.path }])
  assert.deepEqual(facts().worktrees, [feature.path], 'confirmed again for the tab that runs there')
  const rootIntent = new WslReviewIntent()
  const rootTab = await h.createWslCopilot(project.id, rootIntent)
  const atRoot = h.wslHost(project.id, rootTab, undefined, rootIntent)
  asked.length = 0
  assert.equal(await atRoot.changes(), 'patch of the workspace')
  assert.deepEqual(asked, [{ op: 'meeting-changes', root: undefined }])

  // A manual meeting still asks, even with old saved WSL choices on disk.
  const dialogs = h.answerMessageBoxes(1)
  const share = { command: 'share-changes' as const, meetingId: 'M1', wanted: () => true }
  assert.equal(await inFeature.approve(share, () => true), true)
  assert.equal(dialogs.length, 1)
  assert.ok(dialogs[0]!.detail.includes(feature.path))

  // The tab closes: the worktree leaves the list, and with it the Git panel and the approvals for that folder.
  await h.request('desktop:close-tab', tabId)
  assert.deepEqual(facts().worktrees, [])
}))

test('disabling a CLI after WSL stops the old process leaves a dormant tab instead of spawning', async () => fixture(async h => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: randomUUID(), root: '/home/u/project' }, 'read-only')
  project.tabs = [{ title: 'Saved', lastSessionId: SOURCE }]
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  let launches = 0
  h.stubWsl(async (_id, request) => {
    if (request.op !== 'launch') return null
    if (++launches === 3) await h.requestSettings('desktop-settings:update-preferences', { disabledClis: ['copilot'] })
    return { program: '/bin/copilot', args: ['--resume=' + SOURCE], sessionId: SOURCE, warning: null, version: '1.2.3' }
  }, path => path)
  h.startableWsl(true)
  await h.restoreSaved()
  const current = async () => (await h.request('desktop:get-state')).tabs[0]!
  const id = (await current()).id
  await h.request('desktop:restart-tab', id)
  await assert.rejects(h.request('desktop:restart-tab', id), /Copilot CLI is disabled/)
  assert.equal(h.spawns.length, 1)
  assert.equal((await current()).status, 'dormant')
  assert.equal((await current()).lastSessionId, SOURCE)
  await h.requestSettings('desktop-settings:update-preferences', { disabledClis: [] })
  await h.request('desktop:restart-tab', id)
  assert.equal(h.spawns.length, 2)
}))
