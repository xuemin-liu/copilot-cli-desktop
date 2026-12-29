// Optional: node scripts/wsl-cli-tools-check.mjs <distribution> [check...], after a build. Checks the way from Codex, Claude Code and
// Antigravity in a real distribution to Desktop: the launch script, the private relay, the shell helpers and, with the
// installed Codex, its MCP server. No CLI gets a prompt and no model is called. Desktop's own checks are answered by a stub.
// Set WSL_CHECK_TOOLS to the absolute path of a Linux bin folder whose codex should be used.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { WslClient } from '../dist/src/main/wsl-client.js'
import { wslCodexMcpArgs } from '../dist/src/main/wsl-codex-mcp.js'
import { listWslDistributions, wslLaunch } from '../dist/src/main/wsl-process.js'

const name = process.argv[2] ?? 'Ubuntu'
const distro = (await listWslDistributions()).find(d => d.name === name)
assert.ok(distro, 'Install the WSL distribution ' + name)
const helper = await readFile(new URL('../dist/src/main/wsl-tool-helper.bundle.mjs', import.meta.url), 'utf8')
const PNG = Buffer.from('89504e470d0a1a0a', 'hex').toString('base64')

const launch = (root, command, args, dir) => {
  const { file, args: argv, cwd, env } = wslLaunch({ ...distro, root }, command, args, { sessionDir: dir, directories: process.env.WSL_CHECK_TOOLS ? [process.env.WSL_CHECK_TOOLS] : [] })
  return spawn(file, argv, { cwd, env, windowsHide: true, timeout: 60_000 })
}
const output = async child => {
  let stdout = '', stderr = ''
  child.stdout.on('data', data => { stdout += data })
  child.stderr.on('data', data => { stderr += data })
  child.stdin.end()
  const code = await new Promise(resolve => child.once('close', resolve))
  return { code, stdout: stdout.trim(), stderr: stderr.trim() }
}
const linux = async (code, ...args) => {
  const { code: exit, stdout, stderr } = await output(launch('/', 'node', ['-e', code, ...args]))
  assert.equal(exit, 0, stderr)
  return stdout
}

/** Stands in for Desktop. `hold` leaves a request unanswered, so its cancellation can be seen. */
function desktop() {
  const requests = []
  let cancelled
  return {
    requests, hold: false,
    cancelled: new Promise(resolve => { cancelled = resolve }),
    async request({ tool }, signal) {
      requests.push(tool)
      if (this.hold) { await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true })); cancelled(); return { ok: false, message: '' } }
      if (tool.command === 'screenshot') return { ok: true, message: JSON.stringify({ pageId: 1, imageBase64: PNG }) }
      if (tool.kind === 'terminal' && tool.request.action === 'write') return { ok: false, message: 'Ask the user to click Allow terminal', rejected: true }
      if (tool.kind === 'git-notes') return { ok: true, message: JSON.stringify({ open: false, notes: [] }) }
      return { ok: true, message: JSON.stringify(tool.kind === 'terminal' ? [{ id: 'pane' }] : { tabs: [{ id: 1 }] }) }
    },
    close() {},
  }
}

async function tools(root, cli, terminal, codex) {
  const host = desktop()
  const client = new WslClient('tools', { ...distro, root }, { relay: host })
  const folder = await client.call({ op: 'tools', cli, sessionId: null, bundle: { program: helper, browserGuide: 'the guide', gitNotesGuide: 'the notes guide', terminal, ...(codex ? { codex } : {}) } })
  return { host, client, folder }
}

// Runs as the launched CLI process: its children are the CLI's shell commands.
const shell = `
const { spawnSync } = require('node:child_process')
const run = (kind, ...args) => { const r = spawnSync('sh', [process.env['COPILOT_DESKTOP_' + kind + '_HELPER'] ?? '/missing', ...args], { encoding: 'utf8' }); return { code: r.status, text: (r.stdout + r.stderr).trim() } }
const own = Object.keys(process.env).filter(key => /^COPILOT_(DESKTOP_|CUSTOM_)/.test(key)).sort()
console.log(JSON.stringify({ own, tabs: run('BROWSER', 'tabs'), list: run('TERMINAL', 'list'), notes: run('GIT_NOTES', 'current') }))`

async function checkShell(root, cli, terminal) {
  const { host, client, folder } = await tools(root, cli, terminal)
  try {
    const { code, stdout, stderr } = await output(launch(root, 'node', ['-e', shell], folder.dir))
    assert.equal(code, 0, stderr)
    const { own, tabs, list, notes } = JSON.parse(stdout)
    const variables = kind => ['GUIDE', 'HELPER', 'STATE'].map(suffix => `COPILOT_DESKTOP_${kind}_${suffix}`)
    // Codex runs its shell commands in a sandbox, so it gets tools for the notes instead.
    const shellNotes = cli !== 'codex'
    assert.deepEqual(own, [...variables('BROWSER'), ...(shellNotes ? variables('GIT_NOTES') : []), ...(terminal ? variables('TERMINAL') : [])])
    assert.equal(notes.code === 0, shellNotes)
    if (shellNotes) assert.deepEqual(JSON.parse(notes.text), { open: false, notes: [] })
    assert.deepEqual([tabs.code, JSON.parse(tabs.text)], [0, { tabs: [{ id: 1 }] }])
    assert.equal(list.code === 0, terminal)
    assert.deepEqual(host.requests.map(tool => tool.kind), ['browser', ...(terminal ? ['terminal'] : []), ...(shellNotes ? ['git-notes'] : [])])
    // Another process of the same Linux user knows the folder, but does not descend from this launch.
    const before = host.requests.length
    for (const command of [['/browser.sh', 'tabs'], ...(shellNotes ? [['/git-notes.sh', 'current']] : [])]) {
      const foreign = await output(launch(root, 'sh', [folder.dir + command[0], command[1]]))
      assert.notEqual(foreign.code, 0)
      assert.match(foreign.stderr, /original live WSL session/)
    }
    assert.equal(host.requests.length, before)
  } finally { client.close() }
  console.log(`${cli}: shell helpers reach Desktop${terminal ? ', with terminals' : ', without terminals'}; a foreign process is refused`)
}

async function checkCodex(root) {
  const program = await linux(`const { execFileSync } = require('node:child_process')
    try { console.log(execFileSync('sh', ['-c', 'command -v codex'], { encoding: 'utf8' }).trim()) } catch { console.log('') }`)
  if (!program) { console.log('codex: SKIPPED, not installed in ' + name); return }
  const server = 'desktop-session-' + randomBytes(10).toString('hex')
  const { host, client, folder } = await tools(root, 'codex', true, { program, server })
  try {
    assert.ok(folder.node, 'This Codex does not accept the MCP server')
    const overrides = wslCodexMcpArgs(folder.dir, folder.node, server, createHash('sha256').update(helper).digest('hex'))
    const child = launch(root, 'codex', [...overrides, 'app-server'], folder.dir)
    let stderr = ''
    child.stderr.on('data', data => { stderr += data })
    const waiting = new Map()
    createInterface({ input: child.stdout }).on('line', line => {
      const message = JSON.parse(line)
      if (message.id !== undefined && !message.method) { waiting.get(message.id)?.(message); waiting.delete(message.id) }
    })
    child.once('close', () => { for (const settle of waiting.values()) settle({ error: { message: 'Codex exited. ' + stderr.slice(-600) } }) })
    let id = 0
    const ask = async (method, params) => {
      const { result, error } = await new Promise(resolve => {
        waiting.set(++id, resolve)
        child.stdin.write(JSON.stringify({ id, method, params }) + '\n')
      })
      if (error) throw new Error(method + ': ' + error.message)
      return result
    }
    try {
      await ask('initialize', { clientInfo: { name: 'desktop-check', title: null, version: '1' }, capabilities: { experimentalApi: true } })
      child.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n')
      const { data } = await ask('mcpServerStatus/list', {})
      assert.deepEqual(Object.keys(data.find(entry => entry.name === server)?.tools ?? {}).sort(),
        ['session_browser_control', 'session_browser_inspect', 'session_browser_test', 'session_git_notes_delete', 'session_git_notes_read',
          'session_git_notes_write', 'session_terminal'])
      const { thread } = await ask('thread/start', { cwd: root, ephemeral: true })
      const call = async (tool, args) => {
        const { content, isError } = await ask('mcpServer/tool/call', { threadId: thread.id, server, tool, arguments: args })
        return { content, isError: isError === true }
      }
      const text = value => value.content[0].text
      assert.deepEqual(JSON.parse(text(await call('session_browser_inspect', { command: 'tabs' }))), { tabs: [{ id: 1 }] })
      assert.match(text(await call('session_browser_inspect', { command: 'guide' })), /session_browser_test[^]*the guide$/)
      const shot = await call('session_browser_inspect', { command: 'screenshot' })
      assert.deepEqual([shot.content[1].type, shot.content[1].data], ['image', PNG])
      assert.deepEqual(JSON.parse(text(await call('session_terminal', { action: 'list' }))), [{ id: 'pane' }])
      const refused = await call('session_terminal', { action: 'write', id: 'pane', text: 'pwd\r' })
      assert.deepEqual([refused.isError, text(refused)], [true, 'Ask the user to click Allow terminal'])
      assert.deepEqual(JSON.parse(text(await call('session_git_notes_read', { action: 'current' }))), { open: false, notes: [] })
      assert.match(text(await call('session_git_notes_read', { action: 'guide' })), /the notes guide$/)
      assert.deepEqual(host.requests.map(tool => tool.command ?? tool.request.action), ['tabs', 'screenshot', 'list', 'write', 'current'])
      console.log('codex: its own MCP client lists and calls the session tools')
      host.hold = true
      void call('session_browser_inspect', { command: 'tabs' }).catch(() => {})
      while (host.requests.length < 6) await new Promise(resolve => setTimeout(resolve, 50))
      child.kill()
      await linux(`for (const pid of require('node:fs').readdirSync('/proc').filter(name => /^\\d+$/.test(name))) {
        try { if (require('node:fs').readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\\0').includes('app-server')
          && require('node:fs').readFileSync('/proc/' + pid + '/cmdline', 'utf8').includes(process.argv[1])) process.kill(Number(pid)) } catch {}
      }`, server)
      await host.cancelled
      console.log('codex: ending the CLI cancels its running call')
    } finally { child.kill() }
  } finally { client.close() }
}
/** Codex's shell sandbox cannot reach the helper. The error has to say so, or the agent restarts a working session. */
async function checkSandbox(root) {
  const { client, folder, host } = await tools(root, 'codex', true)
  try {
    const { code, stderr, stdout } = await output(launch(root, 'codex', ['sandbox', '--', 'sh', folder.dir + '/browser.sh', 'tabs'], folder.dir))
    if (code === 0) { console.log('codex: this sandbox lets the shell helper through'); return }
    assert.match(stderr + stdout, /shell sandbox of this CLI blocks the Desktop helper/)
    assert.equal(host.requests.length, 0)
    console.log('codex: a blocked shell helper names the session tools')
  } finally { client.close() }
}

const root = await linux(`console.log(require('node:fs').mkdtempSync('/tmp/desktop-cli-tools-'))`)
try {
  // One at a time: wsl.exe refuses or times out when many start together.
  const checks = { claude: () => checkShell(root, 'claude', false), 'claude-allow-all': () => checkShell(root, 'claude', true),
    antigravity: () => checkShell(root, 'antigravity', false), 'codex-shell': () => checkShell(root, 'codex', true),
    'codex-mcp': () => checkCodex(root), 'codex-sandbox': () => checkSandbox(root) }
  const chosen = process.argv.slice(3)
  assert.ok(chosen.every(key => Object.hasOwn(checks, key)), 'Choose from ' + Object.keys(checks).join(', '))
  for (const [key, check] of Object.entries(checks)) {
    if (chosen.length && !chosen.includes(key)) continue
    try { await check() } catch (error) { console.error(key, error); process.exitCode = 1 }
  }
} finally {
  await linux(`require('node:fs').rmSync(process.argv[1], { recursive: true, force: true })`, root)
}
console.log(process.exitCode ? 'FAILED' : 'Verified Codex, Claude Code and Antigravity session tools in ' + name)
process.exit()
