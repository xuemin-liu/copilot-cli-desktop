import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { promisify } from 'node:util'
import { codexTool, serveCodexMcp, serveSettingsMcp, wslCodexMcpArgs } from './wsl-codex-mcp.js'
import { LinuxSessionRelay } from './wsl-linux-meeting.js'

const server = 'desktop-session-' + 'ab'.repeat(10)
const hash = (text: string) => createHash('sha256').update(text).digest('hex')
const rpc = (id: number, method: string, params: object = {}) => ({ jsonrpc: '2.0', id, method, params })
const call = (id: number, name: string, args: object) => rpc(id, 'tools/call', { name, arguments: args })

test('Codex overrides are literal TOML for one launch and refuse anything but this launch’s folder', () => {
  const args = wslCodexMcpArgs('/tmp/copilot-tools-aB3xYz', "/home/o'brien/node", server, hash('x'))
  assert.deepEqual(args.filter((_, index) => index % 2 === 0), ['-c', '-c', '-c'])
  const config = Object.fromEntries(args.filter(arg => arg !== '-c').map(arg => {
    const [key, value] = [arg.slice(0, arg.indexOf('=')), arg.slice(arg.indexOf('=') + 1)]
    return [key.replace(`mcp_servers.${server}.`, ''), JSON.parse(value)]
  }))
  assert.equal(config.command, "/home/o'brien/node")
  assert.deepEqual(config.args.slice(-2), ['/tmp/copilot-tools-aB3xYz', hash('x')])
  assert.doesNotMatch(config.args[2], /["\\]/)
  const invalid: [string, string, string, string][] = [['/tmp/other', '/node', server, hash('x')], ['/tmp/copilot-tools-aB3xYz/..', '/node', server, hash('x')],
    ['/tmp/copilot-tools-aB3xYz', 'node', server, hash('x')], ['/tmp/copilot-tools-aB3xYz', '/node', 'a.b', hash('x')],
    ['/tmp/copilot-tools-aB3xYz', '/node', server, 'x']]
  for (const bad of invalid) assert.throws(() => wslCodexMcpArgs(...bad), /Invalid Codex session tools/)
})

test('Codex browser tools relay fixed commands and read no file, environment variable or extra argument', async () => {
  const sent: unknown[] = []
  let answer: unknown = { tabs: [] }
  const run = (name: string, args: Record<string, unknown>) =>
    codexTool(name, args, async tool => { sent.push(tool); return answer }, async topic => `the ${topic} guide`)
  assert.deepEqual(await run('session_browser_inspect', { command: 'tabs' }), [{ type: 'text', text: '{"tabs":[]}' }])
  await run('session_browser_control', { command: 'select', args: ['3'] })
  assert.deepEqual(sent.splice(0), [{ kind: 'browser', command: 'tabs', args: [] }, { kind: 'browser', command: 'select', args: ['3'] }])
  assert.match(JSON.stringify(await run('session_browser_inspect', { command: 'guide' })), /session_browser_test.*the browser guide/)
  answer = { pageId: 1, imageBase64: 'AAAA' }
  assert.deepEqual(await run('session_browser_inspect', { command: 'screenshot' }),
    [{ type: 'text', text: '{"pageId":1}' }, { type: 'image', data: 'AAAA', mimeType: 'image/png' }])
  sent.length = 0
  for (const [name, args] of [['session_browser_inspect', { command: 'select', args: ['3'] }], ['session_browser_control', { command: 'test' }],
    ['session_browser_inspect', { command: 'screenshot', output: '/tmp/x.png' }], ['session_browser_inspect', { command: 'tabs', args: [1] }],
    ['session_browser_inspect', { command: 'tabs', args: 'x' }], ['session_browser_test', { plan: '/tmp/plan.json' }],
    ['session_browser_test', { plan: {}, path: '/tmp/x' }], ['session_terminal', { action: 'create' }]] as const) {
    assert.equal(run(name, args), undefined, name + JSON.stringify(args))
  }
  const plan = (step: object) => ({ plan: { description: 'Check', expected: 'Works', steps: [{ label: 'One', ...step }] } })
  for (const step of [{ action: 'fill', selector: '#a', valueFromEnv: 'HOME' }, { action: 'compareScreenshot', baseline: '/etc/passwd' }]) {
    await assert.rejects(run('session_browser_test', plan(step))!, /reads no files or environment variables/)
  }
  assert.deepEqual(sent, [])
  const click = { plan: { description: 'Check', expected: 'Works', steps: [{ label: 'One', action: 'click', selector: '#a' },
    { label: 'Two', action: 'assert', condition: 'visible', selector: '#b' }] } }
  answer = { status: 'passed', screenshots: [{ step: 1, imageBase64: 'BBBB' }] }
  assert.deepEqual((await run('session_browser_test', click))!.map(part => part.type), ['text', 'image'])
  answer = { testFailure: { message: 'Page moved.', executionStarted: true } }
  await assert.rejects(run('session_browser_test', click)!, /Page moved. Check the page before repeating/)
  answer = { testFailure: { message: 'No page.' } }
  await assert.rejects(run('session_browser_test', click)!, /No page. Nothing ran/)
})

test('Codex notes tools send the request of the shell helper, and only deleting needs an approval', async () => {
  const sent: unknown[] = []
  const run = (name: string, args: Record<string, unknown>) =>
    codexTool(name, args, async tool => { sent.push(tool); return { ok: true } }, async topic => `the ${topic} guide`)
  const id = 'a'.repeat(32)
  const note = { side: 'new', startLine: 3, endLine: 4, title: 'Why', body: 'Because.' }
  const requests: [string, Record<string, unknown>][] = [
    ['session_git_notes_read', { action: 'current' }], ['session_git_notes_read', { action: 'list', contextId: id, page: 2 }],
    ['session_git_notes_read', { action: 'targets' }], ['session_git_notes_write', { action: 'add', contextId: id, notes: [note] }],
    ['session_git_notes_write', { action: 'reply', noteId: 'n', questionId: 'q', text: 'Yes.', fixed: { startLine: 1 } }],
    ['session_git_notes_write', { action: 'summary', contextId: id, text: 'All.' }], ['session_git_notes_write', { action: 'open', targetId: 't' }],
  ]
  for (const [name, request] of requests) {
    assert.deepEqual(await run(name, request), [{ type: 'text', text: '{"ok":true}' }])
    assert.deepEqual(sent.pop(), { kind: 'git-notes', request })
  }
  await run('session_git_notes_delete', { noteId: 'n' })
  assert.deepEqual(sent.pop(), { kind: 'git-notes', request: { noteId: 'n', action: 'delete' } })
  const guide = JSON.stringify(await run('session_git_notes_read', { action: 'guide' }))
  assert.match(guide, /Do not run them here.*session_git_notes_write.*the git-notes guide/)
  for (const [name, args] of [['session_git_notes_read', { action: 'add', contextId: id, notes: [note] }], ['session_git_notes_read', { action: 'guide', page: 1 }],
    ['session_git_notes_write', { action: 'delete', noteId: 'n' }], ['session_git_notes_write', { action: 'add', path: '/etc/passwd' }],
    ['session_git_notes_delete', { noteId: 'n', action: 'current' }], ['session_git_notes_read', {}]] as const) {
    assert.equal(run(name, args), undefined, name + JSON.stringify(args))
  }
  await assert.rejects(run('session_git_notes_write', { action: 'reply', noteId: 'n', text: 'é'.repeat(33_000) })!, /exceeds 64 KiB. Nothing was saved/)
  await assert.rejects(run('session_git_notes_write', { action: 'add', contextId: id, notes: [{ ...note, body: 'x'.repeat(257 * 1024) }] })!, /exceeds 256 KiB/)
  assert.deepEqual(sent, [])

  const input = new PassThrough(), output = new PassThrough()
  let listed = ''
  output.on('data', data => { listed += data })
  const done = serveCodexMcp(input, output, async () => ({}), async () => '')
  input.end(JSON.stringify(rpc(1, 'tools/list')) + '\n')
  await done
  // Codex takes a missing hint for true. It then asks for each call, or refuses it when it may not ask.
  const hints = (JSON.parse(listed).result.tools as { name: string; annotations?: object }[])
    .filter(tool => tool.name.startsWith('session_git_notes')).map(tool => [tool.name, tool.annotations])
  assert.deepEqual(hints, [
    ['session_git_notes_read', { readOnlyHint: true, destructiveHint: false, openWorldHint: false }],
    ['session_git_notes_write', { readOnlyHint: false, destructiveHint: false, openWorldHint: false }],
    ['session_git_notes_delete', { readOnlyHint: false, destructiveHint: true, openWorldHint: false }],
  ])
})

test('Codex calls run one at a time, and a cancelled one is dropped or aborted without an answer', async () => {
  const input = new PassThrough(), output = new PassThrough()
  const sent: { signal: AbortSignal; settle(value: unknown): void }[] = []
  const lines: { id: number }[] = []
  output.on('data', data => { for (const line of String(data).trim().split('\n')) lines.push(JSON.parse(line)) })
  const done = serveCodexMcp(input, output, (_tool, signal) => new Promise((settle, reject) => {
    sent.push({ signal, settle })
    signal.addEventListener('abort', () => reject(new Error('aborted')))
  }), async () => '')
  const write = (...messages: object[]) => { for (const message of messages) input.write(JSON.stringify(message) + '\n') }
  const settled = async (check: () => boolean) => { for (let n = 0; n < 200 && !check(); n++) await new Promise(resolve => setTimeout(resolve, 5)); assert.ok(check()) }
  const cancel = (requestId: number) => ({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId } })
  const tabs = (id: number) => call(id, 'session_browser_inspect', { command: 'tabs' })
  write(tabs(1), tabs(2), tabs(3), rpc(4, 'tools/list'))
  await settled(() => lines.some(line => line.id === 4))
  assert.equal(sent.length, 1, 'discovery answers while a call runs, and the next call waits')
  write(cancel(2), cancel(1))
  await settled(() => sent.length === 2)
  assert.equal(sent[0]!.signal.aborted, true)
  sent[1]!.settle({ ok: 3 })
  await settled(() => lines.some(line => line.id === 3))
  assert.deepEqual(lines.map(line => line.id), [4, 3])
  write(tabs(5))
  await settled(() => sent.length === 3)
  input.end()
  await done
  assert.equal(sent[2]!.signal.aborted, true, 'the end of Codex ends its running call')
})

test('serveCodexMcp gates settings tools on includeSettings and serveSettingsMcp exposes only settings tools', async () => {
  const listTools = async (mode: 'codex-no-settings' | 'codex-with-settings' | 'settings-only') => {
    const input = new PassThrough(), output = new PassThrough()
    let raw = ''
    output.on('data', chunk => { raw += chunk })
    const sent: unknown[] = []
    const send = async (tool: unknown) => { sent.push(tool); return { ok: true } }
    const done = mode === 'settings-only'
      ? serveSettingsMcp(input, output, send)
      : serveCodexMcp(input, output, send, async () => '', mode === 'codex-with-settings')
    input.write(JSON.stringify(rpc(1, 'tools/list')) + '\n')
    input.end(JSON.stringify(call(2, 'settings_get', { scope: 'global' })) + '\n')
    await done
    const messages = raw.trim().split('\n').map(line => JSON.parse(line))
    return { tools: messages[0].result.tools as Array<{ name: string }>, callReply: messages[1], sent }
  }

  const withoutSettings = await listTools('codex-no-settings')
  assert.equal(withoutSettings.tools.some(t => t.name.startsWith('settings_')), false)
  assert.equal(withoutSettings.sent.length, 0)

  const withSettings = await listTools('codex-with-settings')
  assert.ok(withSettings.tools.some(t => t.name === 'settings_get'))
  assert.ok(withSettings.tools.some(t => t.name === 'session_browser_inspect'))
  assert.deepEqual(withSettings.sent, [{ kind: 'settings', request: { action: 'get', scope: 'global' } }])

  const settingsOnly = await listTools('settings-only')
  assert.deepEqual(settingsOnly.tools.map(t => t.name), ['settings_get', 'settings_search', 'settings_open'])
  assert.deepEqual(settingsOnly.sent, [{ kind: 'settings', request: { action: 'get', scope: 'global' } }])
})

const linux = { skip: process.platform !== 'linux', timeout: 20_000 }
async function relayFor(t: test.TestContext, cli: 'codex' | 'claude', bundle: { terminal: boolean; codex?: { program: string; server: string } }, program = '') {
  const relay = new LinuxSessionRelay('/tmp', null, () => {}, cli, { program, browserGuide: 'guide', ...bundle })
  const dir = await relay.open()
  t.after(() => relay.close())
  return { relay, dir }
}

test('each Linux launch gets only the helper files of its CLI and permissions', linux, async t => {
  const { dir: claude } = await relayFor(t, 'claude', { terminal: false })
  const { dir: codex } = await relayFor(t, 'codex', { terminal: true })
  const common = ['browser.md', 'browser.sh', 'helper.mjs', 'socket', 'state.json']
  assert.deepEqual((await readdir(claude)).sort(), [...common, 'git-notes.md', 'git-notes.sh'].sort())
  // Without the shell helper, the launch script names no notes helper that Codex's sandbox would block.
  assert.deepEqual((await readdir(codex)).sort(), [...common, 'git-notes.md', 'terminal.md', 'terminal.sh'].sort())
})

test('the Codex server is offered only when that Codex accepts it, and runs only the bytes of its launch', linux, async t => {
  const home = await mkdtemp('/tmp/desktop-codex-')
  t.after(() => rm(home, { recursive: true, force: true }))
  const cli = join(home, 'codex')
  await writeFile(cli, `#!/bin/sh\necho "$@" > ${home}/args\nexit $(cat ${home}/code)\n`, { mode: 0o700 })
  const program = 'console.log(JSON.stringify([import.meta.dirname ?? null, ...process.argv.slice(1)]))'
  await writeFile(join(home, 'code'), '1')
  assert.equal((await relayFor(t, 'codex', { terminal: true, codex: { program: cli, server } }, program)).relay.codexNode, undefined)
  await writeFile(join(home, 'code'), '0')
  const { relay, dir } = await relayFor(t, 'codex', { terminal: true, codex: { program: cli, server } }, program)
  assert.equal(relay.codexNode, process.execPath)
  assert.match(await readFile(join(home, 'args'), 'utf8'), new RegExp(`mcp get ${server}\\n$`))
  const args = JSON.parse(wslCodexMcpArgs(dir, process.execPath, server, hash(program))[3]!.replace(/^[^=]*=/, ''))
  const run = () => promisify(execFile)(process.execPath, args)
  assert.deepEqual(JSON.parse((await run()).stdout), [null, dir, hash(program)])
  await writeFile(join(dir, 'helper.mjs'), program + '\n// changed by a sandboxed command')
  await assert.rejects(run(), /session tools changed/)
  await relay.close()
  await assert.rejects(run())
})
