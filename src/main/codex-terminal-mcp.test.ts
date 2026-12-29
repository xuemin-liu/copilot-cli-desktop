import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { prepareCodexTerminalMcp, terminalMcpResponse, TERMINAL_MCP_PS } from './codex-terminal-mcp.js'
import { windowsSystemDirectory, windowsSystemExecutable } from './resolve-copilot.js'
import { TERMINAL_HELPER_PS } from './terminal-helper.js'

const rpc = (method: string, params = {}, id = 1) => ({ jsonrpc: '2.0', id, method, params })
const call = (args: object) => rpc('tools/call', { name: 'session_terminal', arguments: args })

test('Windows Codex overrides use fresh server names, absolute paths and literal argv, or fall back to the shell', async () => {
  const directory = await mkdtemp(join(tmpdir(), "O'Brien’s 测试 "))
  try {
    const names = new Set<string>()
    for (const enabled of [true, false]) {
      const result = await prepareCodexTerminalMcp(directory, async (args, name) => {
        names.add(name)
        assert.match(name, /^desktop-terminal-[a-f0-9]+$/)
        const config = Object.fromEntries(args.filter(arg => arg !== '-c').map(arg => {
          const prefix = 'mcp_servers.' + name + '.'
          assert.ok(arg.startsWith(prefix))
          const index = arg.indexOf('=')
          return [arg.slice(prefix.length, index), JSON.parse(arg.slice(index + 1))]
        }))
        assert.deepEqual(config, {
          command: windowsSystemExecutable('WindowsPowerShell\\v1.0\\powershell.exe'),
          cwd: windowsSystemDirectory(),
          args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', join(directory, 'terminal-mcp.ps1')],
        })
        assert.equal(await readFile(config.args.at(-1)!, 'utf8'), TERMINAL_MCP_PS)
        return enabled
      })
      assert.equal(result.length, enabled ? 6 : 0)
    }
    assert.equal(names.size, 2)
  } finally { await rm(directory, { recursive: true, force: true }) }
})

test('terminal MCP discovers without a grant and never dispatches notifications or unsupported requests', async () => {
  const calls: object[] = []
  const noted: unknown[] = []
  const respond = (input: unknown) => terminalMcpResponse(input, async args => { calls.push(args); return [] }, async request => { noted.push(request); return { saved: true } })
  assert.match(JSON.stringify(await respond(rpc('initialize', { protocolVersion: '2025-06-18' }))), /2025-06-18/)
  assert.match(JSON.stringify(await respond(rpc('tools/list'))), /session_terminal/)
  const { method, params } = call({ action: 'write', id: 'own', text: 'oops' })
  assert.equal(await respond({ jsonrpc: '2.0', method, params }), undefined)
  for (const bad of [
    { action: 'request', file: 'control.json' }, { action: 'close', id: 'own' }, { action: 'create' },
    { action: 'write', id: 'own' }, { action: 'write', text: 'oops' }, { action: 'interrupt', id: 'own', text: 'oops' },
    { action: 'read', id: 'own', cursor: -1 }, { action: 'list', id: 'own' }, { action: ['list'] },
  ]) assert.match(JSON.stringify(await respond(call(bad))), /-32602/)
  assert.deepEqual(calls, [])
  assert.match(JSON.stringify(await respond(call({ action: 'list' }))), /excludes WSL/)
  const read = { action: 'read', id: 'pane', cursor: 8, generation: 'abc' }
  await respond(call(read))
  await respond(call({ action: 'interrupt', id: 'pane' }))
  assert.deepEqual(calls, [{ action: 'list' }, read, { action: 'interrupt', id: 'pane' }])

  // The notes tools of WSL, so that Codex needs no shell command that its policy refuses.
  const notes = (name: string, args: object) => respond(rpc('tools/call', { name: 'session_git_notes_' + name, arguments: args }))
  assert.match(JSON.stringify(await respond(rpc('tools/list'))), /session_git_notes_read.*session_git_notes_write.*session_git_notes_delete/)
  assert.match(JSON.stringify(await notes('read', { action: 'guide' })), /Do not run them here.*COPILOT_DESKTOP_GIT_NOTES_HELPER/)
  for (const [name, args] of [['read', { action: 'add' }], ['write', { action: 'delete', noteId: 'n' }], ['read', { action: 'current', file: 'x' }]] as const) {
    assert.match(JSON.stringify(await notes(name, args)), /-32602/)
  }
  assert.deepEqual(noted, [])
  const reply = { action: 'reply', noteId: 'n', questionId: 'q', text: 'Done' }
  assert.match(JSON.stringify(await notes('write', reply)), /saved/)
  assert.deepEqual(noted, [reply])
  assert.equal(calls.length, 3)
})

const powershell = process.platform === 'win32' ? windowsSystemExecutable('WindowsPowerShell\\v1.0\\powershell.exe') : process.env.TEST_PWSH
test('PowerShell relays UTF-8 lines through the adjacent endpoint only, without redirects, retries or implicit Enter', { skip: !powershell }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "O'Brien’s 测试 "))
  const token = 'a'.repeat(64)
  const received: string[] = []
  let redirect = false
  let count = 0
  const server = createServer(async (request, response) => {
    count++
    assert.equal(request.headers.authorization, 'Bearer ' + token)
    if (redirect) {
      response.writeHead(307, { location: '/leak' })
      response.end(token)
      return
    }
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    response.setHeader('content-type', 'application/json')
    if (request.url === '/terminal') { response.end('[]'); return }
    assert.equal(request.url, '/terminal/mcp')
    const result = await terminalMcpResponse(body, async args => {
      if (args.action === 'write') received.push(String(args.text))
      return [{ id: 'pane', title: '测试' }]
    }, async () => assert.fail('no notes request'))
    if (!result) response.writeHead(204)
    response.end(JSON.stringify(result))
  })
  try {
    await new Promise<void>(ready => server.listen(0, '127.0.0.1', ready))
    const address = server.address()
    assert.ok(address && typeof address === 'object')
    const endpoint = join(directory, 'control.json')
    await writeFile(endpoint, JSON.stringify({ port: address.port, pid: process.pid, token }))
    await writeFile(join(directory, 'terminal-mcp.ps1'), TERMINAL_MCP_PS)
    await writeFile(join(directory, 'terminal.ps1'), TERMINAL_HELPER_PS)
    const run = (messages: object[], shell = false) => new Promise<{ stdout: string; stderr: string; failed: boolean }>(resolve => {
      const child = execFile(powershell!, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
        join(directory, shell ? 'terminal.ps1' : 'terminal-mcp.ps1')], {
        timeout: 30000, windowsHide: true,
        env: { ...process.env, COPILOT_DESKTOP_TERMINAL_STATE: shell ? endpoint : 'wrong-file' },
      }, (error, stdout, stderr) => resolve({ stdout, stderr, failed: !!error }))
      child.stdin!.end(messages.map(message => JSON.stringify(message) + '\n').join(''))
    })
    const text = 'echo "测试 $HOME"'
    const result = await run([rpc('initialize'), { jsonrpc: '2.0', method: 'notifications/initialized' },
      call({ action: 'list' }), ...[text, text + '\r'].map(value => call({ action: 'write', id: 'pane', text: value }))])
    assert.equal(result.stderr, '')
    assert.equal(result.failed, false)
    const lines = result.stdout.trimEnd().split(/\r?\n/).map(line => JSON.parse(line))
    assert.equal(lines.length, 4)
    assert.deepEqual(JSON.parse(lines[1].result.content[0].text), [{ id: 'pane', title: '测试' }])
    assert.deepEqual(received, [text, text + '\r'])
    const shell = await run([], true)
    assert.equal(shell.stderr, '')
    assert.equal(shell.stdout.trim(), '[]')
    redirect = true
    const before = count
    const failed = await run([call({ action: 'write', id: 'pane', text })])
    assert.equal(failed.failed, true)
    assert.equal(count, before + 1)
    assert.equal(failed.stdout, '')
    assert.match(failed.stderr, /disconnected/)
    assert.ok(!failed.stderr.includes(token))
  } finally {
    server.closeAllConnections()
    server.close()
    await rm(directory, { recursive: true, force: true })
  }
})
