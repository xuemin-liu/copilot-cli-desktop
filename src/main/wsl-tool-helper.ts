// Bundled and run by Linux Node in the calling Copilot shell. Only structured commands
// and PNG bytes cross to Desktop. All user-selected files stay on this side of the socket.
import { constants } from 'node:fs'
import { open, readFile, realpath, statfs, writeFile } from 'node:fs/promises'
import { connect } from 'node:net'
import { dirname, resolve } from 'node:path'
import { BrowserTestRejectedError, executeBrowserTest, parseBrowserTest, testBaselinePaths, validateTestPath } from '../cli/browser-test-client.js'
import { MAX_BASELINE_BYTES, MAX_TEST_BYTES } from './browser-test-plan.js'
import { MAX_TOOL_REPLY } from './wsl-protocol.js'
import { terminalLineRequest } from './wsl-terminal-line.js'

async function linuxPath(path: string, extension: string): Promise<string> {
  if (!path.startsWith('/') || path !== resolve(path) || /[\\\x00-\x1f]/.test(path) || /^\/mnt\/[a-z]\//i.test(path)
    || !path.toLowerCase().endsWith(extension) || await realpath(dirname(path)) !== dirname(path)
    || (await statfs(dirname(path))).type === 0x01021997) {
    throw new Error('Use an absolute ' + extension + ' file path on Linux storage without symlinks.')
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

async function send(tool: unknown) {
  let secret: string
  try { secret = JSON.parse(await readFile(import.meta.dirname + '/state.json', 'utf8')).secret }
  catch { throw new BrowserTestRejectedError('Missing WSL helper state. Restart the session to reconnect.') }
  const line = JSON.stringify({ secret, pid: process.pid, sessionId: process.env.COPILOT_AGENT_SESSION_ID, args: [], tool }) + '\n'
  if (Buffer.byteLength(line) > 15 * 1024 * 1024) throw new BrowserTestRejectedError('Session request too large.')
  const socket = connect(import.meta.dirname + '/socket')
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
  } catch {
    throw new Error('WSL helper disconnected. Check the outcome before repeating any input. Restart the session to reconnect.')
  } finally { socket.destroy() }
  if (!result.ok && result.rejected === true) throw new BrowserTestRejectedError(result.message)
  if (!result.ok) throw new Error(result.message)
  return JSON.parse(result.message)
}

async function run(kind: string, command: string, args: string[]) {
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
try { console.log(JSON.stringify(await run(kind!, command, args))) }
catch (error) { console.error(error instanceof Error ? error.message : 'Session tool failed.'); process.exitCode = 1 }
