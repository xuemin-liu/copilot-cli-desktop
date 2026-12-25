import { execFile, type ExecException } from 'node:child_process'
import { promisify } from 'node:util'
import { parentPort } from 'node:worker_threads'
import type { GitEvent, GitLaunch, Launch, Reply } from './background-exec.js'
import { emptyResult, runGitProcess } from './git-process.js'
import { configureWindowsProcessWatchdogReporter } from './windows-process-watchdog.js'

const execFileAsync = promisify(execFile)
const running = new Map<number, AbortController>()
const post = (message: Reply | GitEvent): void => parentPort!.postMessage(message)
configureWindowsProcessWatchdogReporter(message => post({ event: 'watchdog', message }))

function failure(id: number, cause: unknown): Reply {
  // Structured cloning an Error drops code (including where.exe's normal exit 1),
  // timeout information and the output needed to classify GitHub errors.
  const { name, message, code, killed, signal, cmd, stdout, stderr } = cause as ExecException
  return { id, error: { name, message, code, killed, signal, cmd, stdout, stderr } }
}

async function execute({ id, file, args, options, cancelled }: Launch): Promise<Reply> {
  const controller = new AbortController()
  running.set(id, controller)
  try {
    if (Atomics.load(cancelled, 0)) return { id, cancelled: true }
    const { closeStdin, ...settings } = options
    const result = execFileAsync(file, args, { ...settings, signal: controller.signal })
    // Abort can reject execFile before the child has closed. Only then release its slot.
    const closed = new Promise<void>(resolve => result.child.once('close', () => resolve()))
    if (closeStdin) result.child.stdin?.end()
    if (Atomics.load(cancelled, 0)) controller.abort()
    return { id, output: await result.finally(() => closed) }
  } catch (cause) {
    return failure(id, cause)
  } finally {
    running.delete(id)
  }
}

const launches: GitLaunch[] = []

/**
 * Start one git command per turn of the event loop. Nothing limits how many run at once, so launches started back to back
 * would hold up everything else: a command that had already finished would run into its time limit unseen, and a cancel
 * would wait for the whole backlog.
 */
function launchNext(): void {
  const launch = launches.shift()!
  if (launches.length) setImmediate(launchNext)
  const { id, git, output, cancelled } = launch
  if (Atomics.load(cancelled, 0)) return post({ id, git: emptyResult({ cancelled: true }) })
  const controller = new AbortController()
  running.set(id, controller)
  // Said before the launch, which blocks this thread until Windows has created the process.
  post({ event: 'launching', id })
  const onOutput = output ? (stream: 'stdout' | 'stderr', text: string): void => post({ event: 'output', id, stream, text }) : undefined
  void runGitProcess(git, { signal: controller.signal, onOutput })
    .then(result => post({ id, git: result }), (cause: unknown) => post(failure(id, cause)))
    .finally(() => running.delete(id))
}

parentPort!.on('message', (message: Launch | GitLaunch | { cancel: number } | { close: true }) => {
  if ('close' in message) parentPort!.close()
  else if ('cancel' in message) running.get(message.cancel)?.abort()
  else if ('git' in message) { if (launches.push(message) === 1) setImmediate(launchNext) }
  else void execute(message).then(reply => post(reply))
})
