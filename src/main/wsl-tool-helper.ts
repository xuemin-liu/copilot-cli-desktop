// Bundled and run by Linux Node in the calling CLI's shell, or as the MCP server that Codex starts. Only structured commands
// and PNG bytes cross to Desktop. All user-selected files stay on this side of the socket.
import { constants } from 'node:fs'
import { open, readFile, realpath, readdir, statfs, unlink, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { dirname, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { BrowserTestRejectedError, executeBrowserTest, parseBrowserTest, testBaselinePaths, validateTestPath } from '../cli/browser-test-client.js'
import { MAX_BASELINE_BYTES, MAX_TEST_BYTES } from './browser-test-plan.js'
import { MAX_TOOL_REPLY, WSL_RELAY_BUSY } from './wsl-protocol.js'
import { terminalLineRequest } from './wsl-terminal-line.js'
import { gitNotesReplyRequest, MAX_GIT_NOTES_STDIN, readBoundedStdin } from './git-notes-helper.js'
import { serveCodexMcp, serveSettingsMcp } from './wsl-codex-mcp.js'

// Codex's loader runs the bytes it has checked. Those have no file of their own, so it names the folder.
const mcp = import.meta.dirname === undefined
const directory = import.meta.dirname ?? process.argv[1]!

async function linuxPath(path: string, extension: string): Promise<string> {
  if (!path.startsWith('/') || path !== resolve(path) || /[\\\x00-\x1f]/.test(path) || /^\/mnt\/[a-z]\//i.test(path)
    || !path.toLowerCase().endsWith(extension) || await realpath(dirname(path)) !== dirname(path)
    || (await statfs(dirname(path))).type === 0x01021997) {
    throw new Error('Use an absolute ' + (extension ? extension + ' ' : '') + 'file path on Linux storage without symlinks.')
  }
  return path
}

async function input(path: string, extension: string, limit: number): Promise<Buffer> {
  await linuxPath(path, extension)
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.size > limit || (await statfs(path)).type === 0x01021997) throw new Error('Invalid or oversized Linux input file.')
    const data = Buffer.alloc(info.size + 1)
    let n = 0
    while (n < data.length) {
      const { bytesRead } = await file.read(data, n, data.length - n)
      if (!bytesRead) break
      n += bytesRead
    }
    if (n !== info.size) throw new Error('Input file changed. Check it before continuing.')
    return data.subarray(0, n)
  } finally { await file.close() }
}

async function send(tool: unknown, signal?: AbortSignal) {
  let secret: string
  try { secret = JSON.parse(await readFile(directory + '/state.json', 'utf8')).secret }
  catch { throw new BrowserTestRejectedError('Missing WSL helper state. Restart the session to reconnect.') }
  const line = JSON.stringify({ secret, pid: process.pid, sessionId: process.env.COPILOT_AGENT_SESSION_ID, args: [], tool }) + '\n'
  if (Buffer.byteLength(line) > 15 * 1024 * 1024) throw new BrowserTestRejectedError('Session request too large.')
  signal?.throwIfAborted()
  const socket = connect(directory + '/socket')
  const abort = () => { socket.destroy() }
  signal?.addEventListener('abort', abort, { once: true })
  const chunks: Buffer[] = []
  let bytes = 0
  let result
  try {
    socket.setTimeout(350_000, () => socket.destroy())
    socket.write(line)
    for await (const chunk of socket) {
      bytes += chunk.length
      if (bytes > MAX_TOOL_REPLY * 2 + 1024) throw new Error()
      chunks.push(chunk)
    }
    result = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch (error) {
    // The connection itself was refused, so Desktop received nothing.
    if (['EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException | undefined)?.code ?? '')) {
      throw new BrowserTestRejectedError('The shell sandbox of this CLI blocks the Desktop helper. Nothing was sent. In Codex, use the '
        + 'session_terminal, session_browser and session_git_notes tools. In another CLI, ask the user to run this session without its shell sandbox.')
    }
    throw new Error('WSL helper disconnected. Check the outcome before repeating any input. Restart the session to reconnect.')
  } finally {
    signal?.removeEventListener('abort', abort)
    socket.destroy()
  }
  if (!result.ok && result.rejected === true) throw new BrowserTestRejectedError(result.message)
  if (!result.ok) throw new Error(result.message)
  return JSON.parse(result.message)
}

/** Sleep outside the single-request connection so another call can cancel the wait. Only a
 * confirmed busy refusal of an acquire is retryable. A lost reply might already own the turn. */
async function acquire(args: string[]) {
  const controller = new AbortController()
  const stop = () => controller.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  let ticket: string | undefined
  const deadline = Date.now() + 60 * 60_000
  try {
    while (Date.now() < deadline) {
      try {
        const turn = await send({ kind: 'desktop', command: 'acquire', args: ticket ? [ticket] : args }, controller.signal)
        if (typeof turn.ticket !== 'string' || !/^[a-f0-9]{24}$/.test(turn.ticket)) throw new Error('Missing GUI ticket.')
        ticket = turn.ticket
        if (turn.state === 'active' && !turn.confirm) return turn
        if (turn.state === 'active') continue
        if (turn.state !== 'waiting') throw new Error('Unexpected GUI queue response.')
      } catch (error) {
        if (!(error instanceof BrowserTestRejectedError && error.message === WSL_RELAY_BUSY)) throw error
      }
      await delay(750, undefined, { signal: controller.signal })
    }
    throw new Error('GUI queue wait timed out.')
  } catch (error) {
    if (ticket && !args.length) {
      await send({ kind: 'desktop', command: 'release', args: [ticket] }, AbortSignal.timeout(3000)).catch(() => {})
    }
    if (controller.signal.aborted) throw new Error('GUI wait interrupted. Check status and release any unused turn.')
    throw error
  } finally {
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}

async function desktop(command: string, args: string[]) {
  if (command === 'acquire') return acquire(args)
  if (command === 'type') {
    if (args.length !== 3 || args[1] !== '-File') throw new Error('Use type FRAME -File /absolute/linux/path.')
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await input(args[2]!, '', 4096))
    return send({ kind: 'desktop', command, args: [args[0]], text })
  }
  let output: string | undefined
  if (command === 'screenshot' && args.includes('-OutputPath')) {
    if (args.indexOf('-OutputPath') !== args.length - 2) throw new Error('Use screenshot [WINDOW] [-OutputPath /tmp/new.png].')
    output = await linuxPath(args.splice(-2)[1]!, '.png')
  }
  const result = await send({ kind: 'desktop', command, args })
  if (command !== 'screenshot') return result
  const { imageBase64, ...metadata } = result
  if (typeof imageBase64 !== 'string' || !/^f[a-f0-9]{12}$/.test(metadata.frameId)) throw new Error('Invalid Windows capture.')
  const path = output ?? await linuxPath(directory + '/desktop-' + Date.now() + '-' + metadata.frameId + '.png', '.png')
  await writeFile(path, Buffer.from(imageBase64, 'base64'), { flag: 'wx', mode: 0o600 })
  if (!output) {
    const frames = (await readdir(directory)).filter(name => /^desktop-\d+-f[a-f0-9]{12}\.png$/.test(name)).sort()
    for (const old of frames.slice(0, -4)) await unlink(directory + '/' + old).catch(() => {})
  }
  return { ...metadata, path }
}

async function stateAllowsSettings(): Promise<boolean> {
  try { return JSON.parse(await readFile(directory + '/state.json', 'utf8')).settings === true } catch { return false }
}

async function run(kind: string, command: string, args: string[]) {
  if (kind === 'desktop') return desktop(command, args)
  if (kind === 'settings') {
    if (!await stateAllowsSettings()) {
      throw new Error('Desktop settings access is only available in user-initiated interactive sessions.')
    }
    let request: Record<string, unknown>
    if (command === 'get' && args.length <= 1) {
      request = { action: 'get', ...(args.length ? { scope: args[0] } : {}) }
    } else if (command === 'search' && (args.length === 1 || args.length === 2)) {
      request = { action: 'search', query: args[0], ...(args.length === 2 ? { scope: args[1] } : {}) }
    } else if (command === 'open' && args.length <= 1) {
      request = { action: 'open', ...(args.length ? { query: args[0] } : {}) }
    } else if (command === 'json' && args.length === 0) {
      const parsed = JSON.parse((await readBoundedStdin(process.stdin, 64 * 1024)).replace(/^\uFEFF/, '')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('json requires a JSON settings request object on stdin.')
      }
      request = parsed as Record<string, unknown>
    } else {
      throw new Error('Use get [scope], search "<query>" [scope], open [key-or-query], or json (stdin).')
    }
    return send({ kind: 'settings', request })
  }
  if (kind === 'terminal') {
    let request
    if (command === 'request' && args.length === 1) {
      request = JSON.parse((await input(args[0]!, '.json', 512 * 1024)).toString('utf8').replace(/^\uFEFF/, ''))
    } else if (command === 'send-line') request = await terminalLineRequest(args, process.stdin)
    else if (command === 'list' && !args.length) request = { action: command }
    else if (command === 'interrupt' && args.length === 1) request = { action: command, id: args[0] }
    else if (command === 'read' && (args.length === 1 || args.length === 2 && /^\d+$/.test(args[1]!))) {
      request = { action: command, id: args[0], cursor: args.length === 2 ? Number(args[1]) : undefined }
    } else throw new Error('Use list, read ID [cursor], send-line ID (one line on stdin), request /tmp/input.json or interrupt ID.')
    return send({ kind, request })
  }
  if (kind === 'git-notes') {
    let request: Record<string, unknown>
    if (command === 'current' && args.length === 0) {
      request = { action: 'current' }
    } else if (command === 'list' && (args.length <= 1 || args.length === 2 && /^\d{1,4}$/.test(args[1]!))) {
      request = { action: 'list', ...(args.length ? { contextId: args[0] } : {}), ...(args.length === 2 ? { page: Number(args[1]) } : {}) }
    } else if (command === 'add' && args.length <= 1) {
      const raw = args.length === 1
        ? (await input(args[0]!, '.json', MAX_GIT_NOTES_STDIN)).toString('utf8')
        : await readBoundedStdin(process.stdin, MAX_GIT_NOTES_STDIN)
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, '')) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('add requires a JSON object with contextId and notes.')
      }
      request = { ...(parsed as Record<string, unknown>), action: 'add' }
    } else if (command === 'reply' && args.length <= 2) {
      request = await gitNotesReplyRequest(args, async path => (await input(path, '.json', 64 * 1024)).toString('utf8'), () => readBoundedStdin(process.stdin, 64 * 1024))
    } else if (command === 'delete' && (args.length === 1 || args.length === 2)) {
      request = { action: 'delete', noteId: args[0], ...(args.length === 2 ? { contextId: args[1] } : {}) }
    } else if (command === 'targets' && args.length === 0) {
      request = { action: 'targets' }
    } else if (command === 'open' && args.length === 1) {
      request = { action: 'open', targetId: args[0] }
    } else if (command === 'summary' && (args.length === 1 || args.length === 2)) {
      const text = args.length === 2 ? (await input(args[1]!, '', 64 * 1024)).toString('utf8') : await readBoundedStdin(process.stdin, 64 * 1024)
      request = { action: 'summary', contextId: args[0], text: text.replace(/^\uFEFF/, '') }
    } else {
      throw new Error('Use current, list [CONTEXT_ID [PAGE]], add [/tmp/notes.json], reply NOTE_ID [QUESTION_ID] (text on stdin), reply [/tmp/reply.json], delete NOTE_ID [CONTEXT_ID], targets, open TARGET_ID or summary REVIEW_ID [/tmp/summary.txt].')
    }
    return send({ kind, request })
  }
  if (kind !== 'browser') throw new Error('Unknown session helper.')
  let output: string | undefined
  if (args.includes('-OutputPath')) {
    if (!['test', 'screenshot'].includes(command) || args.indexOf('-OutputPath') !== args.length - 2) throw new Error('Use -OutputPath with a new report or screenshot path.')
    output = await linuxPath(args.splice(-2)[1]!, command === 'test' ? '.json' : '.png')
  }
  if (command === 'test') {
    if (args.length !== 1) throw new Error('Use test /tmp/plan.json [-OutputPath /tmp/new.json]')
    const path = args[0]!
    validateTestPath(path)
    const text = (await input(path, '.json', MAX_TEST_BYTES)).toString('utf8')
    const images = new Map<string, string>()
    for (const file of testBaselinePaths(text)) images.set(file, (await input(file, '.png', MAX_BASELINE_BYTES)).toString('base64'))
    return executeBrowserTest(parseBrowserTest(text, process.env, images), path, output, async plan => {
      const report = await send({ kind, command, args: [], plan })
      const failure = report.testFailure
      if (failure?.executionStarted) throw new Error(failure.message + ' Check the page before repeating any actions.')
      if (failure) throw new BrowserTestRejectedError(failure.message)
      return report
    })
  }
  const value = await send({ kind, command, args })
  if (!output || typeof value?.imageBase64 !== 'string') return value
  const { imageBase64, ...metadata } = value
  await writeFile(output, Buffer.from(imageBase64, 'base64'), { flag: 'wx', mode: 0o600 })
  return { ...metadata, path: output }
}

process.umask(0o077)
const [kind, command = 'status', ...args] = process.argv.slice(2)
try {
  if (mcp) {
    const includeSettings = await stateAllowsSettings()
    await serveCodexMcp(process.stdin, process.stdout, send, topic => readFile(`${directory}/${topic}.md`, 'utf8'), includeSettings)
  } else if (kind === 'settings-mcp') {
    if (!await stateAllowsSettings()) {
      throw new Error('Desktop settings access is only available in user-initiated interactive sessions.')
    }
    await serveSettingsMcp(process.stdin, process.stdout, send)
  } else console.log(JSON.stringify(await run(kind!, command, args)))
} catch (error) { console.error(error instanceof Error ? error.message : 'Session tool failed.'); process.exitCode = 1 }
