import assert from 'node:assert/strict'
import test from 'node:test'
import type { AgentCliResolution } from './agent-cli.js'
import { codexSideChatRootArgs, forkCodexThread, type ReadJsonLines } from './codex-side-chat.js'
import type { ExecFileFn } from './resolve-copilot.js'

const SOURCE = '01a22c87-c725-7182-8a90-146dfb82d343'
const CHILD = '01a22c95-1b62-7a03-bd22-2c3b0aa1bc67'
const resolution: AgentCliResolution = { cli: 'codex', command: 'codex.exe', prefixArgs: ['--x'], resolvedPath: 'codex.exe', version: '0.172.0', error: null }
const RESTRICTIONS = ['--no-daemon', '--sandbox', 'read-only', '--ask-for-approval', 'never', '--disable', 'plugins', '--disable', 'apps', '--disable', 'hooks',
  '-c', 'mcp_servers.codex_tui.command=copilot-desktop-disabled', '-c', 'mcp_servers.codex_tui.enabled=false']

/**
 * A Codex `mcp list --json` of `servers` plus any entry a `command=` override defines, applying each
 * `-c mcp_servers.<name>.enabled=false` it is given, except for `stuck`.
 */
function codexLister(servers: string[], stuck: string[] = []) {
  const calls: { args: string[]; cwd: string | undefined; env: NodeJS.ProcessEnv }[] = []
  const execFile: ExecFileFn = async (file, args, options) => {
    assert.equal(file, 'codex.exe')
    calls.push({ args, cwd: options.cwd, env: options.env })
    const defined = args.flatMap((arg) => /^mcp_servers\.(.+)\.command=/.exec(arg)?.[1] ?? [])
    const off = new Set(args.flatMap((arg) => /^mcp_servers\.(.+)\.enabled=false$/.exec(arg)?.[1] ?? []))
    const listed = [...new Set([...defined, ...servers])]
    return { stdout: JSON.stringify(listed.map((name) => ({ name, enabled: stuck.includes(name) || !off.has(name), transport: {} }))), stderr: '' }
  }
  return { calls, execFile }
}

test('a Codex side chat turns off every MCP server it would load, and checks with the very flags it launches with', async () => {
  const { calls, execFile } = codexLister(['copilot-meeting', 'node_repl'])
  const env = { CODEX_HOME: 'C:\\codex' }
  const root = await codexSideChatRootArgs(resolution, ['--model', 'gpt-x'], 'D:\\project', env, execFile)
  assert.deepEqual(root, [
    '--model', 'gpt-x', ...RESTRICTIONS,
    '-c', 'mcp_servers.copilot-meeting.enabled=false', '-c', 'mcp_servers.node_repl.enabled=false',
  ])
  assert.deepEqual(calls.map((call) => call.args), [
    ['--x', '--model', 'gpt-x', ...RESTRICTIONS, 'mcp', 'list', '--json'],
    ['--x', ...root, 'mcp', 'list', '--json'],
  ])
  for (const call of calls) {
    assert.equal(call.cwd, 'D:\\project')
    assert.equal(call.env, env)
  }
})

test('a Codex side chat is refused when a server stays on or Codex cannot list them', async () => {
  await assert.rejects(codexSideChatRootArgs(resolution, [], 'D:\\project', {}, codexLister(['a', 'copilot-meeting'], ['copilot-meeting']).execFile),
    /copilot-meeting stayed on, so the side chat was not opened/)
  // A Codex whose terminal server is not replaced by the entry the desktop defines is refused too.
  await assert.rejects(codexSideChatRootArgs(resolution, [], 'D:\\project', {}, async () => ({ stdout: '[{"name":"a","enabled":false}]', stderr: '' })),
    /codex_tui stayed on/)
  await assert.rejects(codexSideChatRootArgs(resolution, [], 'D:\\project', {}, codexLister(['bad.name']).execFile), /cannot be turned off/)
  await assert.rejects(codexSideChatRootArgs(resolution, [], 'D:\\project', {}, async () => { throw new Error('invalid transport\nmore') }),
    /Codex could not list its MCP servers for a side chat: invalid transport$/)
  await assert.rejects(codexSideChatRootArgs(resolution, [], 'D:\\project', {}, async () => ({ stdout: 'Name Url', stderr: '' })),
    /Codex could not list its MCP servers/)
})

/** A stand-in for `codex app-server` that answers each request with `answer(method, params)`. */
function appServer(answer: (method: string, params: Record<string, unknown>) => { result?: unknown; error?: unknown }) {
  const seen: { args: string[]; cwd: string; env: NodeJS.ProcessEnv; sent: Record<string, unknown>[] } = { args: [], cwd: '', env: {}, sent: [] }
  const exchange: ReadJsonLines = async (_resolution, args, cwd, env, talk) => {
    seen.args = args
    seen.cwd = cwd
    seen.env = env
    const replies: Record<string, unknown>[] = []
    return talk(
      (message) => {
        const request = message as Record<string, unknown>
        seen.sent.push(request)
        if (request.id !== undefined) replies.push({ id: request.id, ...answer(String(request.method), request.params as Record<string, unknown>) })
      },
      async () => {
        const next = replies.shift()
        if (!next) throw new Error('Model catalog response ended')
        return next
      },
    )
  }
  return { seen, exchange }
}

test('a Codex side chat is forked by its app server, which answers the new session id', async () => {
  const { seen, exchange } = appServer((method) => method === 'initialize' ? { result: {} } : { result: { thread: { id: CHILD } } })
  const root = ['--model', 'gpt-x', ...RESTRICTIONS]
  assert.equal(await forkCodexThread(resolution, root, 'D:\\project', { A: '1' }, SOURCE, 'gpt-x', exchange), CHILD)
  assert.deepEqual(seen.args, [...root, 'app-server'])
  assert.equal(seen.cwd, 'D:\\project')
  assert.deepEqual(seen.sent.map((message) => message.method), ['initialize', 'initialized', 'thread/fork'])
  const params = { threadId: SOURCE, cwd: 'D:\\project', sandbox: 'read-only', approvalPolicy: 'never', excludeTurns: true }
  assert.deepEqual(seen.sent[2]!.params, { ...params, model: 'gpt-x' }, 'the app-server ignores a root --model')
  seen.sent.length = 0
  await forkCodexThread(resolution, RESTRICTIONS, 'D:\\project', {}, SOURCE, undefined, exchange)
  assert.deepEqual(seen.sent[2]!.params, params, 'no model is sent when none is saved')
})

test('a Codex that cannot fork for a side chat is named, and nothing is answered', async () => {
  for (const code of [-32601, -32602]) {
    const { exchange } = appServer((method) => method === 'initialize' ? { result: {} } : { error: { code, message: 'unknown variant' } })
    await assert.rejects(forkCodexThread(resolution, [], 'D:\\p', {}, SOURCE, undefined, exchange), /^Error: Update Codex CLI to use side chats: it cannot fork/)
  }
  const failed = appServer((method) => method === 'initialize' ? { result: {} } : { error: { code: -32000, message: 'thread not found' } })
  await assert.rejects(forkCodexThread(resolution, [], 'D:\\p', {}, SOURCE, undefined, failed.exchange), /^Error: Codex could not fork the session: thread not found$/)
  const ended = appServer(() => ({}))
  await assert.rejects(forkCodexThread(resolution, [], 'D:\\p', {}, SOURCE, undefined, async (...args) => {
    await ended.exchange(...args)
    throw new Error('Model catalog response ended')
  }), /Codex could not fork the session/)
  const noId = appServer((method) => method === 'initialize' ? { result: {} } : { result: { thread: { id: '--resume' } } })
  await assert.rejects(forkCodexThread(resolution, [], 'D:\\p', {}, SOURCE, undefined, noId.exchange), /did not say which session the fork is/)
  await assert.rejects(forkCodexThread(resolution, [], 'D:\\p', {}, '--last', undefined, noId.exchange), /full source session UUID/)
})
