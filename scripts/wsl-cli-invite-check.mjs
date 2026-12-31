// Optional: node scripts/wsl-cli-invite-check.mjs <distribution> <claude|codex>, after a build. Set WSL_CHECK_CLI to the
// absolute path of a native Linux Claude Code or Codex, or leave it out to use the installed one.
// Real Desktop, terminal, CLI, sandbox, meeting helper and meeting. Only the model is a stand-in on the Linux loopback, so
// this proves that a direct invitation from Add session reaches the session and that its helper call joins. It does not
// prove that a real model follows the invitation, or that a real Codex model asks to leave its sandbox: a stand-in that
// follows the helper's output hid that a real model ends its turn after `accept` unless the prompt asks it to stay.
// The CLI runs in a private home without the person's settings or sign-in. Codex keeps its default sandbox and approval.
// Append --session-history for the history controls. This mode also supports antigravity in stream-json mode.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { listWslDistributions, wslLaunch } from '../dist/src/main/wsl-process.js'
import { checkSessionHistory, historyModelCheck, historyPrompt } from './wsl-session-history-check.mjs'
import { taskPasteSequence } from '../dist/src/main/session-task.js'

const [name, cli, workdir, temporary, port] = process.argv.slice(2)
const mode = (process.versions.electron ? process.argv[7] : workdir) ?? ''
const historyOnly = mode === '--session-history'
assert.equal(process.platform, 'win32', 'This check needs Windows and a local WSL distribution.')
assert.ok(['claude', 'codex'].includes(cli) || (historyOnly && cli === 'antigravity'),
  'Pass a distribution and claude or codex, or antigravity with --session-history.')
const distro = (await listWslDistributions()).find(d => d.name === name)
assert.ok(distro, 'Choose an installed WSL distribution.')
const KEY = 'local-check-only-0123456789abcdef'
const POST = 'wsl-invite-post'
const REPLY = 'wsl-invite-reply'

// Runs in Linux Node. All writes stay in the private folder.
function fixture() {
  const fs = require('node:fs')
  const { execFileSync } = require('node:child_process')
  const [, action, cli, base, program, port, key, mode, historyProvider] = process.argv
  if (action === 'create') return process.stdout.write(fs.mkdtempSync('/tmp/desktop-cli-invite-'))
  if (!/^\/tmp\/desktop-cli-invite-[a-zA-Z0-9]{6}$/.test(base) || fs.lstatSync(base).isSymbolicLink()) throw Error('Invalid test directory.')
  if (action === 'cleanup') return fs.rmSync(base, { recursive: true, maxRetries: 10, retryDelay: 300 })
  if (action === 'log') return process.stdout.write(fs.existsSync(base + '/model.log') ? fs.readFileSync(base + '/model.log', 'utf8') : '')
  if (action === 'indexed') {
    const db = new (require('node:sqlite').DatabaseSync)(base + '/.gemini/antigravity-cli/conversation_summaries.db', { readOnly: true })
    try {
      const row = db.prepare('SELECT step_count, preview FROM conversation_summaries WHERE conversation_id = ?').get(program)
      if (row?.step_count >= 2 && row.preview) process.stdout.write('ready')
    } finally { db.close() }
    return
  }
  const root = base + '/project'
  const write = (path, text) => { fs.mkdirSync(path.replace(/\/[^/]*$/, ''), { recursive: true }); fs.writeFileSync(path, text) }
  write(root + '/a.txt', 'One\n')
  const git = (...args) => execFileSync('git', args, { cwd: root, env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: '1' } })
  git('init', '-q')
  git('config', '--global', 'user.name', 'Check')
  git('config', '--global', 'user.email', 'check@example.invalid')
  git('add', '.')
  git('commit', '-q', '-m', 'Start')
  const bin = base + '/.local/bin'
  const command = cli === 'antigravity' ? 'agy' : cli
  const path = program || execFileSync('sh', ['-c', 'command -v ' + command], { encoding: 'utf8' }).trim()
  if (!path.startsWith('/') || path.startsWith('/mnt/')) throw Error('Install a native Linux ' + cli + ' or set WSL_CHECK_CLI.')
  fs.mkdirSync(bin, { recursive: true })
  fs.symlinkSync(process.execPath, bin + '/node')
  if (cli === 'antigravity') {
    // Keep the native process alive for Desktop's ownership checks, without signing in or accepting onboarding.
    fs.symlinkSync(path, bin + '/agy-native')
    write(base + '/.gemini/antigravity-cli/settings.json', JSON.stringify({ modelProvider: 'gemini' }))
    write(bin + '/agy', `#!/bin/sh
case " $* " in *" --version "*|*" --help "*) exec "$HOME/.local/bin/agy-native" "$@" ;; esac
export GEMINI_API_KEY=${key} GOOGLE_GEMINI_BASE_URL=http://127.0.0.1:${Number(port)}
exec "$HOME/.local/bin/agy-native" --input-format stream-json --output-format stream-json --print-timeout 60s
`)
    fs.chmodSync(bin + '/agy', 0o700)
  } else fs.symlinkSync(path, bin + '/' + cli)
  if (historyProvider === 'model') {
    const copilot = execFileSync('sh', ['-c', 'command -v copilot'], { encoding: 'utf8' }).trim()
    fs.symlinkSync(copilot, bin + '/copilot')
  }
  if (cli === 'claude') {
    write(base + '/.claude.json', JSON.stringify({ hasCompletedOnboarding: true, theme: 'dark', autoUpdates: false,
      customApiKeyResponses: { approved: [key.slice(-20)], rejected: [] },
      projects: { [root]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }))
    // The person allowed the shell. Auto mode would ask a real server whether each command is safe.
    write(base + '/.claude/settings.json', JSON.stringify({ permissions: { defaultMode: 'default', allow: mode === '--session-history' ? [] : ['Bash'] } }))
  } else if (cli === 'codex') {
    // No sandbox or approval setting: a trusted project gets Codex's own defaults, which block the helper's socket.
    write(base + '/.codex/config.toml', `model = "gpt-5-codex"\nmodel_provider = "check"\ncheck_for_update_on_startup = false\n`
      + `[model_providers.check]\nname = "Check"\nbase_url = "http://127.0.0.1:${port}/v1"\nenv_key = "OPENAI_API_KEY"\nwire_api = "responses"\n`
      + `[projects.'${root}']\ntrust_level = "trusted"\n`)
  }
}

// Serialized into Linux. Speaks only the streaming responses needed by these checks.
function serveModel() {
  const { createServer } = require('node:http')
  const { appendFileSync } = require('node:fs')
  const [, cli, log, post, reply, mode] = process.argv
  const helper = 'sh "$COPILOT_DESKTOP_MEETING_HELPER" '
  const invited = /Copilot CLI Desktop meeting invitation\. Run (sh "\$COPILOT_DESKTOP_MEETING_HELPER" accept [0-9a-f]{32}) now\./
  const blocked = /shell sandbox blocked the meeting helper/
  // What an agent does with the invitation: run its command, then follow what the helper says.
  // `sandboxed`: Codex first runs each command inside its sandbox, as it does unless the model asks otherwise.
  const next = (prompt, results, sandboxed) => {
    const accept = invited.exec(prompt)[1]
    const steps = [accept, helper + 'next', helper + "reply <<'ANSWER'\n" + reply + '\nANSWER']
    const expected = [/Joined meeting [0-9A-Z]{4} as a reviewer\. Stay in this turn\. Run sh "\$COPILOT_DESKTOP_MEETING_HELPER" next now/, new RegExp(post), /./]
    let step = 0
    let inside = sandboxed && prompt.includes('outside the shell sandbox')
    for (const result of results) {
      // The first try of the first command stays inside the sandbox, to show what the helper says there.
      if (inside) {
        if (!blocked.test(result)) return { text: 'CHECK-FAILED: the sandboxed helper said: ' + result.slice(0, 400) }
        inside = false
        continue
      }
      if (!expected[step].test(result)) return { text: 'CHECK-FAILED at step ' + step + ': ' + result.slice(0, 600) }
      step++
    }
    // A real model ends its turn after the one command it was asked for, whatever that command printed.
    if (step === 1 && !prompt.includes('stay in this turn and follow the helper until the meeting closes')) return { text: 'Joined.' }
    return step < steps.length ? { shell: steps[step], escalate: sandboxed && !inside } : { text: 'CHECK-DONE invitation' }
  }
  const textOf = value => typeof value === 'string' ? value : Array.isArray(value) ? value.map(part => part.text ?? '').join('\n') : JSON.stringify(value ?? '')
  let calls = 0
  const claude = body => {
    const messages = body.messages ?? []
    const parts = messages.flatMap(message => (Array.isArray(message.content) ? message.content : [{ type: 'text', text: message.content }]).map(part => ({ ...part, role: message.role })))
    const at = parts.findLastIndex(part => part.role === 'user' && part.type === 'text' && invited.test(part.text))
    if (at < 0 || !body.tools?.some(tool => tool.name === 'Bash')) return { text: 'Ready.' }
    const answer = next(parts[at].text, parts.slice(at).filter(part => part.type === 'tool_result').map(part => textOf(part.content)), false)
    return answer.shell ? { tool: { id: 'toolu_check' + ++calls, name: 'Bash', input: { command: answer.shell, description: 'Answer the meeting invitation' } } } : answer
  }
  const codex = body => {
    const items = body.input ?? []
    const at = items.findLastIndex(item => item.role === 'user' && invited.test(textOf(item.content)))
    if (at < 0) return { text: 'Ready.' }
    const answer = next(textOf(items[at].content), items.slice(at).filter(item => item.type === 'function_call_output').map(item => textOf(item.output?.content ?? item.output)), true)
    if (!answer.shell) return answer
    const tool = (body.tools ?? []).find(entry => ['exec_command', 'shell_command'].includes(entry.name))
    if (!tool) return { text: 'CHECK-FAILED: Codex offers no shell but ' + JSON.stringify((body.tools ?? []).map(entry => entry.name ?? entry.type)) }
    const offered = Object.keys(tool.parameters?.properties ?? {})
    const outside = !answer.escalate ? {} : offered.includes('sandbox_permissions')
      ? { sandbox_permissions: 'require_escalated', justification: 'The Desktop meeting helper needs its private socket.' }
      : offered.includes('with_escalated_permissions')
        ? { with_escalated_permissions: true, justification: 'The Desktop meeting helper needs its private socket.' } : null
    if (!outside) return { text: 'CHECK-FAILED: the shell tool of Codex cannot ask to leave the sandbox: ' + JSON.stringify(offered) }
    return { tool: { name: tool.name, arguments: JSON.stringify({ [tool.name === 'exec_command' ? 'cmd' : 'command']: answer.shell, ...outside }) } }
  }
  const server = createServer((request, response) => {
    const chunks = []
    request.on('data', chunk => chunks.push(chunk))
    request.on('end', () => setTimeout(() => {
      const url = request.url.split('?')[0]
      let body = {}
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { /* A probe without a body. */ }
      const json = value => { response.writeHead(200, { 'Content-Type': 'application/json' }); response.end(JSON.stringify(value)) }
      const answers = url.endsWith('/messages') || url.endsWith('/responses') || url.endsWith(':streamGenerateContent')
      if (!answers) return json(url.endsWith('count_tokens') ? { input_tokens: 10 } : { object: 'list', data: [], models: [] })
      let answer
      if (mode === '--session-history') {
        appendFileSync(log, '.')
        answer = { text: 'The timer stops after one tick.' }
      } else {
        try { answer = (cli === 'claude' ? claude : codex)(body) } catch (error) { answer = { text: 'CHECK-FAILED: ' + error.stack } }
        const outputs = (body.input ?? []).filter(item => item.type === 'function_call_output').map(item => textOf(item.output?.content ?? item.output).slice(0, 1500))
        // The one-time ID stays out of the log.
        appendFileSync(log, JSON.stringify({ url, answer, output: outputs.at(-1) }).replace(/accept [0-9a-f]{32}/g, 'accept <id>') + '\n')
      }
      const id = 'check' + ++calls
      if (cli === 'antigravity') {
        const candidate = { content: { role: 'model', parts: [{ text: answer.text }] }, finishReason: 'STOP', index: 0 }
        response.writeHead(200, { 'Content-Type': 'text/event-stream' })
        return response.end('data: ' + JSON.stringify({ candidates: [candidate] }) + '\n\n')
      }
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

const node = (code, ...args) => wslLaunch({ ...distro, root: '/' }, 'node', ['-e', '(' + code.toString() + ')()', ...args])
const linux = (...args) => {
  const launch = node(fixture, ...args)
  return execFileSync(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, encoding: 'utf8', timeout: 20_000, windowsHide: true })
}

if (!process.versions.electron) {
  const directory = resolve('test-results/wsl-cli-invite/' + cli + '-' + Date.now())
  await mkdir(directory, { recursive: true })
  const base = linux('create')
  let model
  try {
    const launch = node(serveModel, cli, base + '/model.log', POST, REPLY, mode)
    model = spawn(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, windowsHide: true })
    // A stand-in that exits first closes its output without data, and the timer alone does not keep Node running.
    const listening = String((await Promise.race([
      once(model.stdout, 'data', { signal: AbortSignal.timeout(15_000) }),
      once(model, 'exit').then(([code]) => { throw Error('The stand-in model exited early: ' + code) }),
    ]))[0]).trim()
    assert.match(listening, /^\d+$/)
    linux('setup', cli, base, process.env.WSL_CHECK_CLI ?? '', listening, KEY, mode, historyOnly && process.env.WSL_HISTORY_MODEL ? 'model' : '')
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const electron = (await import('electron')).default
    const child = spawn(electron, [fileURLToPath(import.meta.url), name, cli, directory, base, listening, mode], { env, stdio: 'inherit', windowsHide: true })
    const timer = setTimeout(() => { console.error('Timed out'); child.kill() }, 240_000)
    try { assert.equal((await once(child, 'exit'))[0], 0) } finally { clearTimeout(timer) }
    console.log('PASS:', historyOnly ? 'name and close preview for' : 'direct meeting invitation to', cli, 'in', name)
  } catch (error) {
    console.error('The model saw: ' + linux('log', cli, base).trim().split('\n').slice(-4).join('\n'))
    throw error
  } finally {
    // A stand-in that already exited emits no second `exit`. Waiting for one would skip the cleanup and hide the error.
    if (model && model.exitCode === null && model.signalCode === null) {
      model.stdin.end()
      const stop = setTimeout(() => model.kill(), 5_000)
      await once(model, 'exit')
      clearTimeout(stop)
    }
    linux('cleanup', cli, base)
  }
} else {
  const { app, BrowserWindow, dialog } = await import('electron')
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  // A locked or covered screen would stop the terminal from drawing.
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
  assert.match(temporary, /^\/tmp\/desktop-cli-invite-\w{6}$/)
  const root = temporary + '/project'
  const history = historyModelCheck(historyOnly, { ...distro, root })
  const variables = ['HOME=' + temporary, ...(cli === 'antigravity' ? [] : cli === 'claude'
    ? ['ANTHROPIC_BASE_URL=http://127.0.0.1:' + port, 'ANTHROPIC_API_KEY=' + KEY, 'DISABLE_AUTOUPDATER=1', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1']
    : ['OPENAI_API_KEY=' + KEY])]
  // Only the environment differs from the product's launch.
  const moduleUrl = new URL('../dist/src/main/wsl-process.js', import.meta.url).href
  const isolated = 'data:text/javascript,' + encodeURIComponent(`
    import * as real from ${JSON.stringify(moduleUrl)}
    export * from ${JSON.stringify(moduleUrl)}
    export function wslLaunch(...args) {
      const actual = real.wslLaunch(...args)
      const index = actual.args.indexOf('--exec')
      if (index < 0) throw Error('Expected a native WSL launch.')
      actual.args.splice(index + 1, 0, '/usr/bin/env', ...${JSON.stringify(variables)}, ...(args[1] === 'worker' ? ${JSON.stringify(history.worker)} : []))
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
  process.env.PATH = join(process.env.SystemRoot, 'System32')
  await mkdir(process.env.COPILOT_HOME, { recursive: true })
  const { DEFAULT_DESKTOP_CONFIG, writeDesktopConfig, createWorkspaceProfile } = await import('../dist/src/main/desktop-config.js')
  await writeDesktopConfig(join(data, 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG,
    profiles: [{ ...createWorkspaceProfile({ ...distro, root }), ...history.profile, manualSessionStart: true }],
    closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false })
  dialog.showErrorBox = (title, content) => { console.error(title, content); app.exit(1) }
  // Every question Desktop puts to the person, and the answer this check gives.
  const questions = []
  let answer = null
  dialog.showMessageBox = async (owner, options) => {
    const asked = options ?? owner
    questions.push(asked.message)
    assert.equal(asked.message, 'Send a meeting invitation to this WSL session?', 'Unexpected question: ' + asked.message + '\n' + asked.detail)
    assert.deepEqual(asked.buttons, ['Decline', 'Send invitation'])
    assert.ok(answer, 'Unexpected invitation question')
    const reply = answer
    answer = null
    return { response: reply(asked.detail), checkboxChecked: false }
  }

  let win, tabId, state = () => ''
  const ui = code => win.webContents.executeJavaScript(code)
  const ipc = (method, ...args) => ui('window.copilotDesktop.' + method + '(...' + JSON.stringify(args) + ')')
  const tab = async () => (await ipc('getState')).tabs.find(entry => entry.id === tabId)
  const backlog = async () => tabId ? await ipc('getTabBacklog', tabId) : ''
  const screen = async () => (await backlog()).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\s+/g, ' ').slice(-1500)
  const until = async (check, label, timeout = 60_000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await delay(200)) {
      const value = await check()
      if (value) return value
    }
    const strip = await ui('document.querySelector(".meeting-strip")?.innerText.slice(0, 1200) ?? ""')
    throw Error(`Timed out waiting for ${label}\nStrip: ${strip}\nSession: ${state()}\nTab: ${JSON.stringify(await tab())}\nTerminal: ${await screen()}`)
  }
  const select = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const element = selector => until(() => ui('Boolean(' + select(selector) + ')'), selector)
  const click = async selector => { await element(selector); await ui(select(selector) + '.click()') }
  const set = (selector, value) => ui(`(() => {
    const e = ${select(selector)}
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, ${JSON.stringify(value)})
    e.dispatchEvent(new Event(e.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })()`)
  const capture = async file => writeFile(join(workdir, file + '.png'), (await win.webContents.capturePage()).toPNG())

  const run = async () => {
    await import('../dist/src/main/main.js')
    await app.whenReady()
    win = await until(() => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('index.html')), 'main window')
    win.webContents.setBackgroundThrottling(false)
    win.setContentSize(1360, 900)
    await until(() => ui('!!document.querySelector(".workspace-new-session:enabled")'), 'the workspace')
    const profile = (await ipc('getState')).profiles.find(entry => entry.wsl?.root === root)
    await ipc('createTab', null, profile.id, historyOnly ? 'Original label' : null, { cli, worktree: false })
    tabId = (await until(async () => (await ipc('getState')).tabs.find(entry => entry.workspaceProfileId === profile.id && entry.status === 'running'), cli + ' tab', 90_000)).id
    const { managedTabs } = await import('../dist/src/main/main-state.js')
    const { sessionLastOutputAt } = await import('../dist/src/main/main-meeting-delivery.js')
    const { wslMeetings } = await import('../dist/src/main/main-wsl-meetings.js')
    const session = managedTabs.get(tabId).session
    state = () => JSON.stringify({ activity: session.screenActivity, composer: session.composer?.state ?? null, quietMs: Date.now() - (sessionLastOutputAt.get(tabId) ?? 0) })
    if (cli === 'antigravity') {
      await until(async () => (await tab())?.lastSessionId, 'the Antigravity conversation ID')
      await ipc('writeTab', tabId, JSON.stringify({ event: 'user', message: { content: historyPrompt } }) + '\r')
      await until(async () => (await backlog()).replace(/\s/g, '').includes('Thetimerstopsafteronetick.'), 'loopback reply')
      await until(() => linux('indexed', cli, temporary, session.lastSessionId) === 'ready', 'Antigravity history flush')
      const calls = () => linux('log', cli, temporary).length
      return checkSessionHistory({ ipc, ui, until, click, id: profile.id, cli, live: tab, calls, capture })
    }
    const idle = label => until(() => session.screenActivity !== 'working' && session.composer?.state === 'empty'
      && Date.now() - sessionLastOutputAt.get(tabId) > 2000, 'an idle, empty prompt box ' + label, 40_000)
    // Claude Code can first ask whether auto mode should be the default, also after it showed its prompt box. Escape declines.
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

    if (historyOnly) {
      await ipc('writeTab', tabId, taskPasteSequence(historyPrompt))
      await until(() => session.composer?.state === 'text', 'the prompt in the composer')
      await ipc('writeTab', tabId, '\r')
      // Claude can draw spaces by moving the cursor.
      await until(async () => (await screen()).replace(/\s/g, '').includes('Thetimerstopsafteronetick.'), 'loopback reply')
      await idle('after the reply')
      await until(async () => (await tab())?.lastSessionId, 'the Linux conversation ID')
      const calls = () => linux('log', cli, temporary).length
      return checkSessionHistory({ ipc, ui, until, click, id: profile.id, cli, live: tab, calls, capture })
    }

    // An outside agent hosts, through the meeting tools. Its meeting is shown above any tab of the main window.
    const url = await until(async () => (await ipc('getState')).meetingToolsUrl, 'the meeting tools')
    let mcp, seq = 0
    const rpc = async (method, params) => {
      const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(mcp ? { 'mcp-session-id': mcp } : {}) },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) })
      mcp = response.headers.get('mcp-session-id') ?? mcp
      return (await response.json()).result
    }
    await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'Invitation check host', version: '1' } })
    const call = async (tool, args = {}) => (await rpc('tools/call', { name: tool, arguments: args })).content[0].text
    const meetingId = /^Meeting ([0-9A-Z]{4}) is open/.exec(await call('meeting_start', { topic: 'WSL invitation check', post: POST, folder: workdir }))?.[1]
    assert.ok(meetingId, 'The disposable host could not start a meeting.')
    const view = async () => (await ipc('getState')).meetings?.find(m => m.id === meetingId)
    const invitation = async () => (await view())?.wslInvitations?.find(entry => entry.tabId === tabId)
    const typed = async () => /Copilot CLI Desktop meeting invitation/.test(await backlog())

    const candidate = await until(async () => (await tab()).wslInvite, 'the launch in Add session')
    const label = { claude: 'Claude Code', codex: 'Codex CLI' }[cli]
    assert.ok(candidate.label.startsWith([label, name, root].join(' · ') + ' · '), candidate.label)
    assert.match(candidate.label, / · (?:new conversation|started as [0-9a-f-]{36})$/)
    console.log('Offered as:', candidate.label.replace(temporary, '<private folder>'))
    await click('.meeting-strip-chips button:has(.meeting-strip-chip-name):not(.meeting-strip-history)')
    const section = '.meeting-strip-section[aria-label="Meeting ' + meetingId + '"]'
    const menu = section + ' .meeting-bar-add'
    const option = menu + ' option[value="' + candidate.target + '"]'
    await element(option)
    assert.equal(await ui(select(option) + '.textContent'), candidate.label)
    await capture('add-session')

    // 1. A prompt that holds the person's text is refused before anything is asked or typed.
    await ipc('writeTab', tabId, 'my own draft')
    await until(() => session.composer?.state === 'text', 'the draft in the prompt box')
    await delay(2200)
    await assert.rejects(ipc('meetingAction', meetingId, 'invite-wsl', tabId, 'tester', candidate.target), /prompt already contains text/)
    assert.equal(await invitation(), undefined)
    for (let at = 0; at < 'my own draft'.length; at++) await ipc('writeTab', tabId, '\x7f')
    await idle('after the draft')
    await delay(2200)

    // 2. Decline leaves the terminal untouched.
    await set(section + ' .meeting-bar-role', 'tester')
    let detail = ''
    answer = shown => { detail = shown; return 0 }
    await set(menu, candidate.target)
    await until(async () => (await invitation())?.state === 'declined', 'the declined invitation')
    assert.ok(detail.includes('Session: ' + candidate.label) && /Role: tester/.test(detail) && /conversation now on screen/.test(detail), detail)
    await element(section + ' .meeting-bar-note button')
    await capture('declined')
    assert.equal(await typed(), false, 'Decline types nothing')

    // 3. Send. Desktop types the prompt and presses Enter, the CLI runs the helper, and the launch joins.
    let approvals = 0, answeredAt = 0
    const watch = setInterval(() => {
      // Codex asks before each helper call leaves its sandbox. The person allows that one command.
      // Read the question itself: Desktop does not classify every such screen as an approval.
      const rows = session.currentScreenRows?.join('\n') ?? ''
      if (!/Would you like to run the following command\?[^]*Yes, proceed \(y\)/.test(rows) || Date.now() - answeredAt < 2500) return
      assert.match(rows, /COPILOT_DESKTOP_MEETING_HELPER/)
      answeredAt = Date.now()
      approvals++
      void ipc('writeTab', tabId, 'y')
    }, 300)
    answer = () => 1
    await click(section + ' .meeting-bar-note button')
    await until(typed, 'the invitation in the terminal')
    const joined = await until(async () => {
      const failure = (await screen()).match(/CHECK-FAILED[^]{0,500}/)?.[0]
      if (failure) throw Error(failure)
      const current = await invitation()
      if (current && !['sending', 'waiting', 'joined'].includes(current.state)) throw Error('The invitation ended as ' + current.state)
      return current?.state === 'joined' && (await view()).participants[0]
    }, 'the invited session to join', 90_000)
    assert.equal(joined.desktopTabId, tabId)
    assert.equal(joined.role, 'tester')
    await capture('joined')
    await until(async () => (await call('meeting_next', { wait_seconds: 1 })).includes(REPLY), 'the reply of the invited session on the host', 90_000)
    await until(async () => /CHECK-DONE invitation/.test(await screen()), 'the end of the invited turn')
    clearInterval(watch)
    assert.deepEqual(questions, ['Send a meeting invitation to this WSL session?', 'Send a meeting invitation to this WSL session?'],
      'the host is asked once per invitation, and the join asks nothing')
    console.log('Joined, received the post and replied. Approvals in the CLI:', approvals)
    // Claude Code was allowed its shell. Codex asks before each helper call leaves the sandbox.
    if (cli === 'claude') assert.equal(approvals, 0)
    else assert.ok(approvals >= 3, 'Codex asked before the helper left its sandbox: ' + approvals)

    // 4. The ID was used. The same launch cannot take a second place with it.
    const used = /accept ([0-9a-f]{32}) now/.exec((await backlog()).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\s+/g, ' '))?.[1]
    assert.ok(used, 'The typed invitation shows in the terminal')
    const again = await wslMeetings.get(session).request({ command: 'accept', invitation: used, offset: 0 }, new AbortController().signal)
    assert.equal(again.ok, false)
    assert.match(again.message, /No live invitation/)
    assert.equal((await view()).participants.length, 1)
    await call('meeting_end')
  }
  run().then(() => app.quit(), async error => {
    console.error(error)
    try { await writeFile(join(workdir, 'failed.png'), (await win.webContents.capturePage()).toPNG()) } catch { /* The window can be gone. */ }
    app.exit(1)
  })
}
