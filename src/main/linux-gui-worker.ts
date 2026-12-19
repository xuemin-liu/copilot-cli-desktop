import { spawn } from 'node:child_process'
import { lstat, readFile, mkdtemp, rm } from 'node:fs/promises'
import { createInterface } from 'node:readline'
import { DesktopControlError } from './desktop-endpoint.js'

export interface VirtualDisplay {
  request(command: string, body: Record<string, unknown>): Promise<Record<string, unknown>>
  interrupt(): void
  stop(): Promise<void>
}

/** One dedicated X connection. Only bundled code runs here, never a CLI-supplied command.
 * Python reads from a pipe so loss of the Electron process stops the display too. */
export async function startVirtualDisplay(onExit: () => void): Promise<VirtualDisplay> {
  const source = await readFile(new URL('./linux-gui/display.py', import.meta.url), 'utf8')
  // Keep the D-Bus socket well below Linux's UNIX socket pathname limit, even with long project paths.
  const directory = await mkdtemp('/tmp/copilot-gui-')
  const owned = await lstat(directory, { bigint: true })
  const child = spawn('/usr/bin/python3', ['-I', '-u', '-c', source, directory, process.execPath], {
    cwd: directory, env: { PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' }, stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
  })
  const interrupts = child.stdio[3] as import('node:stream').Writable
  let epoch = 0
  const lines = createInterface({ input: child.stdout })
  let pending: { resolve: (value: Record<string, unknown>) => void; reject: (error: Error) => void } | null = null
  let stopped = false
  let reason = 'The virtual display stopped. Start it again in the session panel.'
  const fail = (): void => {
    pending?.reject(new DesktopControlError(reason, 409))
    pending = null
  }
  child.once('error', () => { reason = 'Could not run /usr/bin/python3. Install Python 3 and the Linux GUI dependencies.' })
  child.stdin.on('error', fail)
  interrupts.on('error', () => child.kill())
  // Never forward the daemon's stderr to the renderer or the session transcript.
  child.stderr.resume()
  const closed = new Promise<void>(resolve => {
    child.once('close', () => {
      fail()
      if (!stopped) onExit()
      stopped = true
      // Normally the supervisor removes its own runtime. Recover from a hard crash
      // only if the directory is still the one we allocated.
      void lstat(directory, { bigint: true }).then(current => {
        if (current.ino === owned.ino && current.dev === owned.dev) return rm(directory, { recursive: true, force: true })
      }).catch(() => {}).finally(resolve)
    })
  })
  lines.on('line', line => {
    const reply = pending
    if (!reply) return
    pending = null
    try {
      const result = JSON.parse(line) as Record<string, unknown>
      if (typeof result.error === 'string') reply.reject(new DesktopControlError(result.error, 409))
      else reply.resolve(result)
    } catch {
      reply.reject(new DesktopControlError('Invalid response from the virtual display.', 500))
      child.kill()
    }
  })
  const display: VirtualDisplay = {
    async request(command, body) {
      if (stopped) throw new DesktopControlError(reason, 409)
      if (pending) throw new DesktopControlError('A display action is still running.', 409)
      const timer = setTimeout(() => {
        reason = 'The virtual display did not respond. Start it again in the session panel.'
        fail()
        void display.stop().then(onExit)
      }, 15_000)
      try {
        return await new Promise((resolve, reject) => {
          pending = { resolve, reject }
          child.stdin.write(JSON.stringify({ command, body, epoch }) + '\n')
        })
      } finally { clearTimeout(timer) }
    },
    // A separate pipe makes cancellation observable both during execution and
    // before a queued request starts. Unlike signals, writes cannot coalesce.
    interrupt() {
      if (stopped || !pending) return
      epoch++
      interrupts.write('!')
    },
    async stop() {
      if (stopped) return closed
      stopped = true
      fail()
      child.stdin.end()
      child.kill('SIGTERM')
      const timer = setTimeout(() => child.kill('SIGKILL'), 2_500)
      try { await closed } finally { clearTimeout(timer) }
    },
  }
  try {
    await display.request('start', {})
    return display
  } catch (error) {
    await display.stop()
    throw error
  }
}
