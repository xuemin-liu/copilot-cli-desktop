import { execFile, type ExecException } from 'node:child_process'
import { promisify } from 'node:util'
import { parentPort } from 'node:worker_threads'
import type { Launch, Reply } from './background-exec.js'

const execFileAsync = promisify(execFile)
const running = new Map<number, AbortController>()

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
    // Structured cloning an Error drops code (including where.exe's normal exit 1),
    // timeout information and the output needed to classify GitHub errors.
    const { name, message, code, killed, signal, cmd, stdout, stderr } = cause as ExecException
    return { id, error: { name, message, code, killed, signal, cmd, stdout, stderr } }
  } finally {
    running.delete(id)
  }
}

parentPort!.on('message', (message: Launch | { cancel: number } | { close: true }) => {
  if ('close' in message) parentPort!.close()
  else if ('cancel' in message) running.get(message.cancel)?.abort()
  else void execute(message).then(reply => parentPort!.postMessage(reply))
})
