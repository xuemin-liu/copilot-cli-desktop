import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import {
  mkdir,
  readFile,
  realpath,
  rename,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { promisify } from 'node:util'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import { DEFAULT_DESKTOP_CONFIG } from './desktop-config.js'
import { findGitForTests } from './fixtures/git-fixture.js'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  type LaunchControl,
  type LaunchLocation,
  type LaunchRequest,
} from './mcp-session-launch.js'
import { FORK } from './main-lifecycle.harness.suite.js'
import {
  configure,
  switchFixture,
  worktreeRepository,
} from './main-lifecycle.helpers.suite.js'

function task(workspace: string, cli: LaunchRequest['cli'] = 'codex'): LaunchRequest {
  return { workspace, cli, title: 'Architecture', prompt: 'Describe the architecture <script>alert("x")</script>\nRead only.', newWorktree: false, requestId: null }
}

function control() {
  const folders: LaunchLocation[] = []
  const starts: number[] = []
  const controller = new AbortController()
  const hooks: LaunchControl = { signal: controller.signal, location: info => folders.push(info), handoff: () => { starts.push(1) } }
  return { starts, folders, controller, hooks }
}

test('MCP Codex uses an explicit non-YOLO profile, asks once in a scriptless window and reads only a verified live launch', () =>
  switchFixture(async (h, root, project) => {
    const args = task(root)
    const { hooks, starts } = control()
    const cliSettings = { approval: 'allow-all', sandbox: 'danger-full-access' }
    project.otherCli = { codex: cliSettings }
    const meetings = h.mockMeetingArgs(['--mcp-config', 'forbidden'])
    const approval = await h.prepareMcpSession(args, null)
    const answer = approval.approve(hooks.signal)
    const page = h.decideMcpLaunch(true)
    assert.equal(await answer, true)
    assert.ok(page.includes('&lt;script&gt;') && !page.includes('<script>'))
    assert.ok(page.includes(root) && page.includes('read-only') && page.includes('private recovery key'))
    assert.equal(h.spawns.length, 0)
    const live = await approval.launch(hooks)
    const spawn = h.spawns[0]!
    spawn.pid = 9393
    assert.deepEqual(starts, [1])
    assert.deepEqual(spawn.args.slice(-2), ['--', args.prompt])
    assert.deepEqual(spawn.written, [])
    assert.ok(!spawn.args.some(arg => arg.includes('danger') || arg.includes('forbidden')))
    assert.ok(spawn.args.includes('read-only') && spawn.args.includes('on-request') && spawn.args.includes('--no-daemon'))
    assert.ok(spawn.args.includes('mcp_servers.codex_tui.enabled=false'))
    assert.ok(!Object.keys(spawn.env).some(key => /^COPILOT_DESKTOP_(?:PR_|MEETING_|BROWSER_|CONTROL_|TERMINAL_)/i.test(key)))
    assert.equal(meetings.count, 0)
    assert.equal(cliSettings.approval, 'allow-all')
    const [tab] = (await h.request('desktop:get-state')).tabs
    assert.equal(tab!.title, args.title)
    assert.equal(tab!.otherCliConfig?.approval, 'on-request')
    assert.equal(tab!.otherCliConfig?.sandbox, 'read-only')
    assert.equal(tab!.lastSessionId, null)
    assert.equal(await live.read(), null)

    const date = new Date().toISOString().slice(0, 10)
    const folder = join(process.env.CODEX_HOME!, 'sessions', ...date.split('-'))
    await mkdir(folder, { recursive: true })
    const line = (type: string, payload: object) => JSON.stringify({ type, payload }) + '\n'
    await writeFile(join(folder, 'rollout-' + date + 'T12-00-00-' + FORK + '.jsonl'),
      line('session_meta', { id: FORK, cwd: root, source: 'cli', thread_source: 'user' })
      + line('event_msg', { type: 'task_started', turn_id: 'a' })
      + line('event_msg', { type: 'user_message', turn_id: 'a', message: args.prompt })
      + line('response_item', { type: 'message', role: 'assistant', phase: 'final_answer', content: [{ type: 'output_text', text: 'Done' }] })
      + line('event_msg', { type: 'task_complete', turn_id: 'a' }))
    h.updateSessionId(tab!.id, FORK)
    h.setCloseSummaryOwnershipHook(() => false)
    assert.equal((await live.read())?.view.kind, 'unverified')
    h.setCloseSummaryOwnershipHook(id => id === FORK)
    assert.deepEqual(await live.read(), {
      sessionId: FORK, view: { kind: 'ready', turns: [{ prompts: [args.prompt], updates: [], state: 'complete', answer: 'Done' }] },
    })
    h.setCloseSummaryOwnershipHook(() => false)
    assert.equal((await live.read())?.view.kind, 'unverified', 'a cached answer still requires fresh proof')
    h.updateSessionId(tab!.id, '33333333-3333-4333-8333-333333333333')
    h.updateSessionId(tab!.id, FORK)
    assert.equal(await live.read(), null)
    assert.equal(live.status().state, 'unavailable')
  }))

test('a hidden Desktop window reports a retryable error without a decline cooldown', () =>
  switchFixture(async (h, root) => {
    const registry = h.mcpLaunchRegistry
    const start = async (request_id: string) => {
      const args = { workspace: root, cli: 'codex', prompt: 'Read the project', newWorktree: false, request_id }
      const receipt = await registry.call('client', 'session_start', args, h.prepareMcpSession, null)
      receipt.finishWrite!(true)
      await setImmediate()
      const { handle } = receipt.data as { handle: string }
      return (await registry.call('client', 'session_status', { handle }, undefined, null)).data as { state: string; error?: string }
    }
    try {
      h.setTestWindowVisible(false)
      const hidden = await start('hidden')
      assert.equal(hidden.state, 'failed')
      assert.match(hidden.error!, /Show the Desktop window/)
      h.setTestWindowVisible(true)
      assert.equal((await start('visible')).state, 'awaiting-approval')
      h.decideMcpLaunch(false)
      assert.equal(h.spawns.length, 0)
    } finally {
      registry.release()
    }
  }))

test('a Copilot tab in a linked project keeps its answer when the CLI reports the real path', () =>
  switchFixture(async (h, root) => {
    const alias = join(root, 'alias')
    const project = join(root, 'project')
    await mkdir(project)
    await symlink(project, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const { capabilities } = configure(h, alias)
    capabilities.supportedOptions.push('--interactive')
    const request = task(alias, 'copilot')
    const live = await (await h.prepareMcpSession(request, null)).launch(control().hooks)
    const tab = (await h.request('desktop:get-state')).tabs[0]!
    const id = tab.lastSessionId!
    const folder = join(root, 'session-state', id)
    const cwd = await realpath(project)
    await mkdir(folder, { recursive: true })
    const event = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
    await writeFile(join(folder, 'events.jsonl'),
      event('session.start', { sessionId: id, context: { cwd }, startTime: new Date().toISOString() })
      + event('user.message', { interactionId: 'i', content: request.prompt })
      + event('assistant.turn_start', { turnId: 'a' })
      + event('assistant.message', { phase: 'final_answer', interactionId: 'i', content: 'Done' })
      + event('assistant.turn_end', { turnId: 'a' }))
    const pid = process.pid
    await writeFile(join(folder, 'inuse.' + pid + '.lock'), '')
    h.spawns[0]!.pid = pid
    h.configureBinding(tab.id, pid, [pid])
    await h.refreshRecords(tab.id)
    assert.equal(live.status().state, 'running')
    const result = await live.read()
    assert.equal(result?.view.kind, 'ready')
    assert.equal(result.view.turns[0]!.answer, 'Done')
    await rename(project, join(root, 'old-project'))
    await mkdir(project)
    assert.equal(await live.read(), null, 'replacing the target must invalidate even a previously verified answer')
    assert.equal(live.status().state, 'unavailable')
  }))

test('MCP checks a known CLI quota again before launch without fetching usage itself', () =>
  switchFixture(async (h, root, profile) => {
    const asked = h.mockLimits({ codex: 0 })
    const prepared = await h.prepareMcpSession(task(root), null)
    assert.equal(asked.length, 0)
    await h.request('desktop:auto-cli', profile.id, true)
    assert.ok(asked.includes('codex'))
    await assert.rejects(prepared.launch(control().hooks), /quota/)
    assert.equal(h.spawns.length, 0)
  }))

test('a temporary Antigravity reviewer cannot start another tab through the shared MCP address', async t => {
  if (!['win32', 'linux', 'darwin'].includes(process.platform)) { t.skip('No loopback peer lookup'); return }
  await switchFixture(async (h, root, profile) => {
    await h.addBackgroundReviewer(profile.id, null, undefined, 'antigravity')
    h.spawns[0]!.pid = process.pid
    const server = h.testMcpServer()
    try {
      await server.listen(0)
      const send = (method: string, params: object, id?: string) => fetch(server.url()!, {
        method: 'POST', headers: { 'content-type': 'application/json', ...(id ? { 'mcp-session-id': id } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      })
      for (const init of [{ clientInfo: { name: 'antigravity-cli' } }, {}]) {
        const handshake = await send('initialize', init)
        await handshake.text()
        const reply = await send('tools/call', {
          name: 'session_start', arguments: { workspace: root, cli: 'codex', newWorktree: false, prompt: 'Read this project' },
        }, handshake.headers.get('mcp-session-id')!)
        const { result } = await reply.json() as { result: { isError?: boolean; content: [{ text: string }] } }
        assert.equal(result.isError, true)
        assert.match(result.content[0].text, /cannot request another Desktop launch/)
      }
      // An npm wrapper can own the PTY while its child opens the shared MCP connection.
      const child = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', `
        const send = (method, params, id) => fetch(process.argv[1], {
          method: 'POST', headers: { 'content-type': 'application/json', ...(id ? { 'mcp-session-id': id } : {}) },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
        const init = await send('initialize', { clientInfo: { name: 'codex' } })
        await init.text()
        const answer = await send('tools/call', {
          name: 'session_start', arguments: { workspace: process.argv[2], cli: 'codex', prompt: 'Review', newWorktree: false },
        }, init.headers.get('mcp-session-id'))
        const { result } = await answer.json()
        console.log(result.isError ? result.content[0].text : 'unexpected receipt')
      `, server.url()!, root], { windowsHide: true, timeout: 30_000 })
      assert.match(child.stdout, /cannot request another Desktop launch/)
      assert.throws(() => h.decideMcpLaunch(false), /Missing consent window/)
      // Once the reviewer has exited an outside caller can ask the person.
      h.spawns[0]!.emitExit(0)
      const init = await send('initialize', {})
      await init.text()
      const receipt = await send('tools/call', {
        name: 'session_start', arguments: { workspace: root, cli: 'codex', newWorktree: false, prompt: 'Read this project' },
      }, init.headers.get('mcp-session-id')!)
      assert.match(await receipt.text(), /awaiting-approval/)
      h.decideMcpLaunch(false)
      assert.equal(h.spawns.length, 1)
    } finally {
      await server.close()
    }
  })
})

test('MCP preflight and consent decline, disconnect, disabled tools, and project removal block launch', () =>
  switchFixture(async (h, root, profile) => {
    const request = task(profile.name)
    await assert.rejects(h.prepareMcpSession({ ...request, newWorktree: true }, null), /Git repository/)
    await assert.rejects(h.prepareMcpSession(request, 'a'.repeat(32)), /cannot request/)
    const prepared = await h.prepareMcpSession(request, null)
    const { controller, hooks } = control()
    const denied = prepared.approve(hooks.signal)
    h.decideMcpLaunch(false)
    assert.equal(await denied, false)
    const closed = prepared.approve(hooks.signal)
    controller.abort()
    assert.equal(await closed, false)
    await assert.rejects(prepared.launch(hooks))
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id, disabledClis: ['codex'] }, EMPTY_COPILOT_CAPABILITIES)
    await assert.rejects(prepared.launch(control().hooks), /disabled/)
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [] }, EMPTY_COPILOT_CAPABILITIES)
    await assert.rejects(prepared.launch(control().hooks), /registered/)
    assert.equal(h.spawns.length, 0)
  }))

for (const cli of ['copilot', 'codex'] as const) test('MCP ' + cli + ' launches once in a real isolated worktree and leaves the project unchanged', async t =>
  switchFixture(async (h, directory) => {
    const git = await findGitForTests()
    if (!git) { t.skip('No Git'); return }
    const { repo, plain } = await worktreeRepository(directory, git.path)
    await writeFile(join(repo, 'a.txt'), 'local change')
    const { capabilities, profile } = configure(h, repo)
    capabilities.supportedOptions.push('--interactive')
    profile.permissionPreset = 'full-access'
    profile.launch = { ...profile.launch, agent: 'unsafe', mode: 'autopilot', remoteControl: 'enable', remoteExport: 'enable' }
    const req = { ...task(repo, cli), newWorktree: true }
    const { hooks, starts, folders } = control()
    const launch = await h.prepareMcpSession(req, null)
    const live = await launch.launch(hooks)
    const spawn = h.spawns[0]!
    spawn.pid = 1111
    assert.deepEqual(starts, [1])
    assert.equal(folders[0]?.cwd, spawn.cwd)
    assert.notEqual(spawn.cwd, repo)
    assert.equal(plain(spawn.cwd, 'branch', '--show-current').trim(), folders[0]!.branch)
    assert.equal(plain(spawn.cwd, 'rev-parse', 'HEAD'), plain(repo, 'rev-parse', 'HEAD'))
    assert.equal((await readFile(join(spawn.cwd, 'a.txt'), 'utf8')).replace(/\r\n/g, '\n'), 'one\n')
    assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'local change')
    assert.equal(spawn.args.at(-1), cli === 'copilot' ? '--interactive=' + req.prompt : req.prompt)
    assert.ok(!spawn.args.some(arg => /--(allow-all|agent|autopilot|worktree|remote)/.test(arg)))
    const [tab] = (await h.request('desktop:get-state')).tabs
    assert.equal(tab!.launchWorktreePath, spawn.cwd)
    assert.ok(tab!.ownsLaunchWorktree)
    assert.deepEqual(h.restoredMcpWorktree(profile.id), { saved: false, restored: false, slots: 0 })
    if (cli === 'copilot') {
      assert.equal(tab!.sessionPermissionPreset, 'read-only')
      assert.ok(spawn.args.includes('--available-tools=view,glob,grep,ask_user'))
    }
    spawn.emitExit(0)
    assert.equal(live.status().state, 'unavailable')
    assert.equal(await live.read(), null)
  }))

for (const cli of ['claude', 'antigravity'] as const) test('MCP ' + cli + ' uses plan mode with no extra meeting arguments or input replay', () =>
  switchFixture(async (h, root, profile) => {
    profile.otherCli = { [cli]: { approval: 'allow-all' } }
    if (cli === 'claude') {
      await mkdir(process.env.CLAUDE_CONFIG_DIR!, { recursive: true })
      await writeFile(join(process.env.CLAUDE_CONFIG_DIR!, '.claude.json'), JSON.stringify({ projects: { [root.replaceAll('\\', '/')]: { hasTrustDialogAccepted: true } } }))
    } else h.mockOtherCliHelp('Options: --mode --no-server --conversation --prompt-interactive')
    const meetings = h.mockMeetingArgs(['--mcp-config', 'forbidden'])
    const req = task(root, cli)
    const live = await (await h.prepareMcpSession(req, null)).launch(control().hooks)
    const spawn = h.spawns[0]!
    spawn.pid = 4242
    assert.ok(spawn.args.includes('plan'))
    assert.equal(spawn.args.at(-1), cli === 'claude' ? req.prompt : '--prompt-interactive=' + req.prompt)
    assert.equal(meetings.count, 0)
    assert.deepEqual(spawn.written, [])
    if (cli === 'claude') assert.ok(spawn.args.includes('--strict-mcp-config'))
    const tabId = (await h.request('desktop:get-state')).tabs[0]!.id
    await h.request('desktop:restart-tab', tabId)
    assert.equal(h.spawns.length, 2)
    assert.ok(!h.spawns[1]!.args.some(item => item.includes(req.prompt)))
    assert.equal(live.status().state, 'unavailable')
  }))
