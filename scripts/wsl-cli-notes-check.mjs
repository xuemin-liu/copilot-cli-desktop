// Optional: node scripts/wsl-cli-notes-check.mjs <distribution|Windows> <claude|codex> [approval mode], after a build. Set WSL_CHECK_CLI to
// the absolute path of a native Linux Claude Code or Codex, or leave it out to use the installed one.
// Real Desktop, terminal, CLI, sandbox and notes helper. Only the model is a stand-in on the Linux loopback, so this proves that
// notes arrive, not how well a model writes them. The CLI runs in a private home without the person's settings or sign-in.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { listWslDistributions, wslLaunch } from '../dist/src/main/wsl-process.js'

const [name, cli, approval = '', workdir, temporary, port] = process.argv.slice(2)
assert.equal(process.platform, 'win32', 'This check needs Windows and a local WSL distribution.')
assert.ok(['claude', 'codex'].includes(cli), 'Pass a distribution and claude or codex.')
const host = name === 'Windows'
const distro = host ? null : (await listWslDistributions()).find(d => d.name === name)
assert.ok(host || distro, 'Choose an installed WSL distribution, or Windows.')
const KEY = 'local-check-only-0123456789abcdef'

// Runs in Linux Node, or here for Windows. All writes stay in the private folder.
function fixture() {
  const fs = require('node:fs')
  const { execFileSync } = require('node:child_process')
  const [, action, cli, base, program, port, key] = process.argv
  const windows = process.platform === 'win32'
  const parent = windows ? fs.realpathSync.native(require('node:os').tmpdir()).replaceAll('\\', '/') : '/tmp'
  if (action === 'create') return process.stdout.write(fs.mkdtempSync(parent + '/desktop-cli-notes-').replaceAll('\\', '/'))
  if (base.slice(0, base.lastIndexOf('/')) !== parent || !/\/desktop-cli-notes-[a-zA-Z0-9]{6}$/.test(base) || fs.lstatSync(base).isSymbolicLink()) throw Error('Invalid test directory.')
  if (action === 'cleanup') return fs.rmSync(base, { recursive: true, maxRetries: 10, retryDelay: 300 })
  const root = base + '/project'
  const write = (path, text) => { fs.mkdirSync(path.replace(/\/[^/]*$/, ''), { recursive: true }); fs.writeFileSync(path, text) }
  const git = (...args) => execFileSync('git', args, { cwd: root, env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: '1' } })
  write(root + '/a.txt', 'One\nreturn counter\n')
  write(root + '/b.txt', 'Two\n')
  git('init', '-q')
  git('config', '--global', 'user.name', 'Check')
  git('config', '--global', 'user.email', 'check@example.invalid')
  git('add', '.')
  git('commit', '-q', '-m', 'Start')
  write(root + '/a.txt', 'One\nreturn counter + 42\n')
  write(root + '/b.txt', 'Two changed\n')
  const bin = base + '/.local/bin'
  const path = windows ? '' : program || execFileSync('sh', ['-c', 'command -v ' + cli], { encoding: 'utf8' }).trim()
  if (!windows) {
    if (!path.startsWith('/') || path.startsWith('/mnt/')) throw Error('Install a native Linux ' + cli + ' or set WSL_CHECK_CLI.')
    fs.mkdirSync(bin, { recursive: true })
    fs.symlinkSync(process.execPath, bin + '/node')
    fs.symlinkSync(path, bin + '/' + cli)
  }
  if (cli === 'claude') {
    write(base + (windows ? '/.claude' : '') + '/.claude.json', JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', autoUpdates: false,
      customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
      projects: { [root]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }))
    // Auto mode asks a real server whether each command is safe.
    write(base + '/.claude/settings.json', JSON.stringify({ permissions: { defaultMode: 'default', allow: ['Bash'] } }))
  } else {
    write(base + '/.codex/config.toml', `model = "gpt-5-codex"\nmodel_provider = "check"\ncheck_for_update_on_startup = false\n`
      + `[model_providers.check]\nname = "Check"\nbase_url = "http://127.0.0.1:${port}/v1"\nenv_key = "OPENAI_API_KEY"\nwire_api = "responses"\n`
      + [root, root.replaceAll('/', '\\'), root.replaceAll('/', '\\').toLowerCase()].filter((path, at) => windows || !at)
        .map(path => `[projects.'${path}']\ntrust_level = "trusted"\n`).join(''))
  }
}

// Serialized into Linux. Speaks as much of both streaming protocols as these CLIs need.
function serveModel() {
  const { createServer } = require('node:http')
  const { appendFileSync } = require('node:fs')
  const cli = process.argv[1]
  const log = process.argv[2]
  const windows = process.platform === 'win32'
  // Like a real answer: list, read each file, add its notes, then save the summary.
  const next = (prompt, results) => {
    const flat = results.map(text => text.replaceAll('\\', '').replace(/\s/g, ''))
    const questionId = prompt.match(/\(questionId: `([^`]+)`\)/)?.[1]
    if (questionId) {
      const reply = { action: 'reply', noteId: prompt.match(/in thread `([^`]+)`/)[1], questionId }
      const fix = prompt.includes('What the person says is wrong')
      if (fix && !flat.length) return { shell: windows && cli === 'codex' ? "(Get-Content a.txt) -replace '\\+ 42', '+ 43' | Set-Content a.txt"
        : "sed -i 's/+ 42/+ 43/' a.txt && grep -c 'counter + 43' a.txt" }
      if (flat.length === (fix ? 1 : 0)) return { request: fix ? { ...reply, text: 'Fixed as asked. Not tested.',
        fixed: { startLine: 2, endLine: 2, title: 'Fixed by the check', body: 'The answer is 43 higher.' } } : { ...reply, text: 'Answered by the check.' } }
      return { text: 'CHECK-DONE question' }
    }
    const id = prompt.match(/(?:review|notes)-[0-9a-f]{32}/)[0]
    const note = (startLine, side = 'new') => ({ side, startLine, endLine: startLine, title: 'Explained by the check', body: 'Requested note. Not tested.' })
    const list = contextId => ({ action: 'list', contextId })
    const failed = flat.findIndex(text => !/"(?:contextId|reviewId|added|saved)"/.test(text))
    if (failed >= 0) return { text: 'CHECK-FAILED at step ' + failed + ': ' + results[failed].slice(0, 400) }
    if (id.startsWith('notes-')) {
      if (!flat.length) return { request: list(id) }
      if (flat.length === 1) return { request: { action: 'add', contextId: id, notes: [note(2)] } }
      return { text: 'CHECK-DONE notes' }
    }
    if (!flat.length) return { request: list(id) }
    const files = [...flat[0].matchAll(/"contextId":"(review-[0-9a-f]{32}\.\d+)","path":"([^"]*)","staged":(?:true|false),"changes":\d+,"explained":\d+,"unexplained":\[(.*?)\]/g)]
      .map(match => ({ contextId: match[1], ranges: JSON.parse('[' + match[3] + ']') })).filter(file => file.ranges.length)
    const step = flat.length - 1
    const file = files[Math.floor(step / 2)]
    if (file) return { request: step % 2 === 0 ? list(file.contextId)
      : { action: 'add', contextId: file.contextId, notes: file.ranges.map(range => ({ ...note(range.startLine, range.side), endLine: range.endLine })) } }
    if (step === files.length * 2) return { request: { action: 'summary', contextId: id, text: 'Asked with the button: the test texts changed. Not tested.' } }
    return { text: 'CHECK-DONE all' }
  }
  // Claude Code gets the shell command that Copilot uses.
  const command = request => {
    const helper = (windows ? 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File' : 'sh') + ' "$COPILOT_DESKTOP_GIT_NOTES_HELPER" '
    if (request.action === 'list') return helper + 'list ' + request.contextId
    if (request.action === 'summary') return `echo '${request.text}' | ${helper}summary ${request.contextId}`
    return `echo '${JSON.stringify(request)}' | ${helper}${request.action}`
  }
  const textOf = value => typeof value === 'string' ? value : Array.isArray(value) ? value.map(part => part.text ?? '').join('\n') : JSON.stringify(value ?? '')
  const asks = /(?:review|notes)-[0-9a-f]{32}|\(questionId: `/
  let calls = 0
  const claude = body => {
    const messages = body.messages ?? []
    const parts = messages.flatMap(message => (Array.isArray(message.content) ? message.content : [{ type: 'text', text: message.content }]).map(part => ({ ...part, role: message.role })))
    const at = parts.findLastIndex(part => part.role === 'user' && part.type === 'text' && asks.test(part.text) && /Desktop's Git diff panel|this Git diff in thread/.test(part.text))
    if (at < 0 || !body.tools?.some(tool => tool.name === 'Bash')) return { text: 'Ready.' }
    const answer = next(parts[at].text, parts.slice(at).filter(part => part.type === 'tool_result').map(part => textOf(part.content)))
    return answer.request || answer.shell ? { tool: { id: 'toolu_check' + ++calls, name: 'Bash', input: { command: answer.shell ?? command(answer.request), description: 'Explain the test change' } } } : answer
  }
  const codex = body => {
    const items = body.input ?? []
    const at = items.findLastIndex(item => item.role === 'user' && asks.test(textOf(item.content)))
    if (at < 0) return { text: 'Ready.' }
    const answer = next(textOf(items[at].content), items.slice(at).filter(item => item.type === 'function_call_output').map(item => textOf(item.output?.content ?? item.output)))
    if (answer.shell) {
      const tool = (body.tools ?? []).find(entry => ['exec_command', 'shell_command'].includes(entry.name))
      return tool ? { tool: { name: tool.name, arguments: JSON.stringify({ [tool.name === 'exec_command' ? 'cmd' : 'command']: answer.shell }) } }
        : { text: 'CHECK-FAILED: Codex offers no shell but ' + JSON.stringify((body.tools ?? []).map(entry => entry.name ?? entry.type)) }
    }
    if (!answer.request) return answer
    const wanted = 'session_git_notes_' + (answer.request.action === 'list' ? 'read' : 'write')
    for (const tool of body.tools ?? []) {
      if (tool.name?.endsWith(wanted)) return { tool: { name: tool.name, arguments: JSON.stringify(answer.request) } }
      const inner = tool.tools?.find(entry => entry.name?.endsWith(wanted))
      if (inner) return { tool: { name: inner.name, namespace: tool.name, arguments: JSON.stringify(answer.request) } }
    }
    return { text: 'CHECK-FAILED: Codex does not offer ' + wanted + ' but ' + JSON.stringify((body.tools ?? []).map(tool => tool.name ?? tool.type)) }
  }
  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => setTimeout(() => {
      const url = request.url.split('?')[0]
      let body = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* A probe without a body. */ }
      const json = value => { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(value)) }
      const answers = url.endsWith('/messages') || url.endsWith('/responses')
      if (!answers) return json(url.endsWith('count_tokens') ? { input_tokens: 10 } : { object: 'list', data: [], models: [] })
      let answer
      try { answer = (cli === 'claude' ? claude : codex)(body) } catch (error) { answer = { text: 'CHECK-FAILED: ' + error.stack } }
      const outputs = (body.input ?? []).filter(item => item.type === 'function_call_output').map(item => textOf(item.output?.content ?? item.output).slice(0, 1500))
      appendFileSync(log, JSON.stringify({ url, answer, output: outputs.at(-1), tools: (body.tools ?? []).map(tool => tool.name ?? tool.type) }) + '\n')
      const id = 'check' + ++calls
      if (cli === 'claude') {
        const block = answer.tool ? { type: 'tool_use', ...answer.tool } : { type: 'text', text: answer.text }
        const stop = answer.tool ? 'tool_use' : 'end_turn'
        const message = { id: 'msg_' + id, type: 'message', role: 'assistant', model: body.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 10, output_tokens: 1 } }
        if (!body.stream) return json({ ...message, content: [block], stop_reason: stop })
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        const send = event => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
        send({ type: 'message_start', message })
        send({ type: 'content_block_start', index: 0, content_block: answer.tool ? { ...block, input: {} } : { ...block, text: '' } })
        send({ type: 'content_block_delta', index: 0, delta: answer.tool ? { type: 'input_json_delta', partial_json: JSON.stringify(answer.tool.input) } : { type: 'text_delta', text: answer.text } })
        send({ type: 'content_block_stop', index: 0 })
        send({ type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } })
        send({ type: 'message_stop' })
        return response.end()
      }
      response.writeHead(200, { 'Content-Type': 'text/event-stream' })
      const send = event => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
      const item = answer.tool ? { type: 'function_call', id: 'fc_' + id, call_id: 'call_' + id, ...answer.tool }
        : { type: 'message', id: 'msg_' + id, role: 'assistant', content: [{ type: 'output_text', text: answer.text }] }
      send({ type: 'response.created', response: { id: 'resp_' + id } })
      send({ type: 'response.output_item.done', output_index: 0, item })
      send({ type: 'response.completed', response: { id: 'resp_' + id, usage: { input_tokens: 10, input_tokens_details: null, output_tokens: 5, output_tokens_details: null, total_tokens: 15 } } })
      response.end()
      // A turn shorter than Desktop's look at the screen would leave it waiting for that turn. No real model is that fast.
    }, 500))
  })
  server.listen(0, '127.0.0.1', () => console.log(server.address().port))
  process.stdin.resume()
  process.stdin.on('end', () => process.exit(0))
}

const node = (code, ...args) => host ? { file: process.execPath, args: ['-e', '(' + code.toString() + ')()', ...args], cwd: tmpdir(), env: process.env } : wslLaunch({ ...distro, root: '/' }, 'node', ['-e', '(' + code.toString() + ')()', ...args])
const linux = (...args) => {
  const launch = node(fixture, ...args)
  return execFileSync(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, encoding: 'utf8', timeout: 20_000, windowsHide: true })
}

if (!process.versions.electron) {
  const directory = resolve('test-results/wsl-cli-notes/' + [cli, approval, Date.now()].filter(Boolean).join('-'))
  await mkdir(directory, { recursive: true })
  const base = linux('create')
  let model
  try {
    const launch = node(serveModel, cli, base + '/model.log')
    model = spawn(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, windowsHide: true })
    const listening = String((await once(model.stdout, 'data', { signal: AbortSignal.timeout(15_000) }))[0]).trim()
    assert.match(listening, /^\d+$/)
    linux('setup', cli, base, process.env.WSL_CHECK_CLI ?? '', listening, KEY)
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const electron = (await import('electron')).default
    const child = spawn(electron, [fileURLToPath(import.meta.url), name, cli, approval, directory, base, listening], { env, stdio: 'inherit', windowsHide: true })
    const timer = setTimeout(() => { console.error('Timed out'); child.kill() }, 240_000)
    try { assert.equal((await once(child, 'exit'))[0], 0) } finally { clearTimeout(timer) }
    console.log(`PASS: Git notes with ${cli}${approval ? ' (' + approval + ')' : ''} in ${name}`)
  } catch (error) {
    if (host) console.error('The model saw: ' + (await readFile(base + '/model.log', 'utf8').catch(() => '')).trim().split('\n').slice(-3).join('\n'))
    throw error
  } finally {
    if (model) { model.stdin.end(); await once(model, 'exit') }
    linux('cleanup', cli, base)
  }
} else {
  const { app, BrowserWindow, dialog } = await import('electron')
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  assert.match(temporary, /\/desktop-cli-notes-\w{6}$/)
  const root = temporary + '/project'
  const variables = [...(host ? ['CLAUDE_CONFIG_DIR=' + temporary + '/.claude', 'CODEX_HOME=' + temporary + '/.codex'] : ['HOME=' + temporary]), ...(cli === 'claude'
    ? ['ANTHROPIC_BASE_URL=http://127.0.0.1:' + port, 'ANTHROPIC_API_KEY=' + KEY, 'DISABLE_AUTOUPDATER=1', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1']
    : ['OPENAI_API_KEY=' + KEY])]
  // The computer's own sign-in must not reach the stand-in.
  if (host) for (const key of Object.keys(process.env)) if (/^(?:ANTHROPIC|CLAUDE|OPENAI|CODEX)/i.test(key)) delete process.env[key]
  if (host) for (const variable of variables) process.env[variable.slice(0, variable.indexOf('='))] = variable.slice(variable.indexOf('=') + 1)
  // Only the environment differs from the product's launch.
  const moduleUrl = new URL('../dist/src/main/wsl-process.js', import.meta.url).href
  const isolated = 'data:text/javascript,' + encodeURIComponent(`
    import * as real from ${JSON.stringify(moduleUrl)}
    export * from ${JSON.stringify(moduleUrl)}
    export function wslLaunch(...args) {
      const actual = real.wslLaunch(...args)
      const index = actual.args.indexOf('--exec')
      if (index < 0) throw Error('Expected a native WSL launch.')
      actual.args.splice(index + 1, 0, '/usr/bin/env', ...${JSON.stringify(variables)})
      return actual
    }`)
  const { registerHooks } = await import('node:module')
  registerHooks({ resolve: (specifier, context, nextResolve) => specifier === './wsl-process.js'
    ? { shortCircuit: true, url: isolated } : nextResolve(specifier, context) })
  const data = join(workdir, 'userdata')
  await mkdir(data, { recursive: true })
  app.setPath('userData', data)
  app.setPath('documents', workdir)
  process.env.COPILOT_HOME = join(workdir, 'copilot-home')
  process.env.COPILOT_DISABLE_KEYTAR = '1'
  process.env.COPILOT_DESKTOP_MEETING_MCP_PORT = '0'
  if (!host) process.env.PATH = join(process.env.SystemRoot, 'System32')
  await mkdir(process.env.COPILOT_HOME, { recursive: true })
  const { DEFAULT_DESKTOP_CONFIG, writeDesktopConfig, createWorkspaceProfile } = await import('../dist/src/main/desktop-config.js')
  const settings = approval ? { otherCli: { [cli]: { approval, ...(cli === 'codex' ? { sandbox: 'workspace-write' } : {}) } } } : {}
  await writeDesktopConfig(join(data, 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG,
    profiles: [{ ...createWorkspaceProfile(host ? root : { ...distro, root }), manualSessionStart: true, ...settings }],
    closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false })
  dialog.showErrorBox = (title, content) => { console.error(title, content); app.exit(1) }

  let win, tabId, state = () => ''
  const ui = code => win.webContents.executeJavaScript(code)
  const ipc = (method, ...args) => ui('window.copilotDesktop.' + method + '(...' + JSON.stringify(args) + ')')
  const tab = async () => (await ipc('getState')).tabs.find(entry => entry.id === tabId)
  const screen = async () => (tabId ? await ipc('getTabBacklog', tabId) : '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\s+/g, ' ').slice(-1500)
  const until = async (check, label, timeout = 60_000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await delay(200)) {
      const value = await check()
      if (value) return value
    }
    const panel = await ui('document.querySelector(".git-panel")?.innerText.slice(0, 1200) ?? ""')
    throw Error(`Timed out waiting for ${label}\nPanel: ${panel}\nSession: ${state()}\nTab: ${JSON.stringify(await tab())}\nTerminal: ${await screen()}`)
  }
  const click = async (selector, label = selector) => {
    await until(() => ui(`!!document.querySelector(${JSON.stringify(selector)})`), label)
    await ui(`document.querySelector(${JSON.stringify(selector)}).click()`)
  }

  const run = async () => {
    await import('../dist/src/main/main.js')
    await app.whenReady()
    win = await until(() => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('index.html')), 'main window')
    win.webContents.setBackgroundThrottling(false)
    win.setContentSize(1360, 900)
    await until(() => ui('!!document.querySelector(".workspace-new-session:enabled")'), 'the workspace')
    const profile = (await ipc('getState')).profiles.find(entry => host ? entry.path && resolve(entry.path) === resolve(root) : entry.wsl?.root === root)
    await ipc('createTab', null, profile.id, null, { cli, worktree: false })
    tabId = (await until(async () => (await ipc('getState')).tabs.find(entry => entry.workspaceProfileId === profile.id && entry.status === 'running'), cli + ' tab', 90_000)).id
    const { managedTabs } = await import('../dist/src/main/main-state.js')
    const { sessionLastOutputAt } = await import('../dist/src/main/main-meeting-delivery.js')
    const session = managedTabs.get(tabId).session
    state = () => JSON.stringify({ activity: session.screenActivity, composer: session.composer, quietMs: Date.now() - (sessionLastOutputAt.get(tabId) ?? 0) })
    const idle = label => until(() => session.screenActivity !== 'working' && session.composer?.state === 'empty'
      && Date.now() - sessionLastOutputAt.get(tabId) > 2000, 'an idle, empty prompt box ' + label, 40_000)
    await until(async () => (await tab()).gitNotesReady, 'notes for this session')
    // Claude Code can first ask whether auto mode should be the default, also after it showed its prompt box. Escape declines.
    // One pressed before the question takes keys is lost, so press again while it stands.
    await until(async () => {
      if (cli === 'claude' && session.composer?.state !== 'empty' && /esc to decline/.test(session.screen?.currentRows()?.join('\n') ?? '')) {
        await delay(1000)
        if (session.composer?.state !== 'empty') await ipc('writeTab', tabId, '\x1b')
        await delay(1000)
      }
      return Date.now() - sessionLastOutputAt.get(tabId) > 3000 && session.composer?.state === 'empty'
    }, 'the first prompt box')
    await idle('at the start')
    console.log('Started', cli, (await tab()).cliVersion, 'conversation known:', !!session.lastSessionId)

    const { gitCommitNotes } = await import('../dist/src/main/main-git-notes.js')
    const service = gitCommitNotes()
    const handle = service.handleCliRequest.bind(service)
    const seen = []
    let approvals = 0, asked = false
    const watch = setInterval(() => { const now = session.screenActivity === 'approval-needed'; if (now && !asked) approvals++; asked = now }, 100)
    // Without its own sandbox on Windows, Codex asks before it changes a file, or refuses with Never prompt. Notes need neither.
    const asksToEdit = host && cli === 'codex'
    service.handleCliRequest = async (tabOf, of, owner, request) => {
      const step = { action: request.action }
      seen.push(step)
      try { return await handle(tabOf, of, owner, request) } catch (error) { step.error = String(error); throw error }
    }
    const answered = async (done, label) => {
      await until(async () => {
        const failure = (await screen()).match(/CHECK-FAILED[^]{0,500}/)?.[0]
        if (failure) throw Error(label + ': ' + failure + '\n' + JSON.stringify(seen))
        return await ui(done)
      }, label + ' ' + JSON.stringify(seen), 40_000)
      assert.deepEqual(seen.filter(step => step.error), [])
      await idle('after ' + label)
      console.log(label, JSON.stringify(seen.splice(0).map(step => step.action)), 'approvals:', approvals)
      assert.equal(approvals, asksToEdit && label === 'This is wrong' ? 1 : 0, label + ' asks for no approval')
    }

    await click('.session-git-toggle')
    await click('.git-group[aria-label="Changes"] .git-entry[title^="a.txt"]')
    const ask = async (scope, form, open, question) => {
      await click(scope + ' ' + open, open)
      await until(() => ui(`!!document.querySelector(${JSON.stringify(scope + ' ' + form + ' textarea')})`), 'the editor for ' + question)
      await ui(`(() => {
        const area = document.querySelector(${JSON.stringify(scope + ' ' + form + ' textarea')})
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(area, ${JSON.stringify(question)})
        area.dispatchEvent(new Event('input', { bubbles: true }))
      })()`)
      await click(`${scope} ${form} ${form.includes('comment') ? '.git-diff-ask' : 'button:first-child'}:enabled`, 'send ' + question)
    }
    const shows = text => `[...document.querySelectorAll(".git-diff-note")].some(node => node.textContent.includes(${JSON.stringify(text)}))`
    // The first prompt of the conversation, which Codex has no ID for yet.
    const added = '.git-diff-row:has(> .git-diff-add)'
    await ask(added, '.git-diff-comment-editor', '.git-diff-gutter:enabled', 'Do you want to continue with this name?')
    await answered(shows('Answered by the check.'), 'Ask about a line')
    console.log('Conversation known:', !!session.lastSessionId)
    await click('.git-diff-add-notes:enabled', 'Add notes')
    await answered('[...document.querySelectorAll(".git-diff-note-body")].some(node => node.textContent.includes("Requested note"))', 'Add notes')
    await click('.git-notes-explain-all:enabled', 'Explain all changes')
    await answered('/^Notes explain all [1-9]/.test(document.querySelector(".git-notes-coverage")?.textContent ?? "") && !!document.querySelector(".git-notes-summary-text")?.textContent.startsWith("Asked with the button")', 'Explain all changes')
    console.log('The panel says:', await ui('document.querySelector(".git-notes-coverage").textContent'))
    if (asksToEdit && approval === 'never') { clearInterval(watch); console.log('Skipped This is wrong: Codex refuses to change the file'); return }
    const noted = '.git-diff-lines .git-diff-note:has(.git-diff-note-body)'
    await ask(noted, '.git-diff-note-ask-form', '.git-diff-note-wrong:enabled', 'It should add 43.')
    if (asksToEdit) {
      await until(() => session.screenActivity === 'approval-needed', 'the question of Codex before its edit')
      await ipc('writeTab', tabId, 'y')
    }
    await answered(shows('Fixed by the check'), 'This is wrong')
    assert.match(await ui('document.querySelector(".git-diff-lines").innerText'), /return counter \+ 43/)
    clearInterval(watch)
  }
  run().then(() => app.quit(), async error => {
    console.error(error)
    try { await writeFile(join(workdir, 'failed.png'), (await win.webContents.capturePage()).toPNG()) } catch { /* The window can be gone. */ }
    app.exit(1)
  })
}
