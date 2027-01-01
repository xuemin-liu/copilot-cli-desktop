import { spawn, type IPty } from 'node-pty'
import { bundledConsoleAvailable } from './bundled-console.js'
import { killWindowsProcessTree } from './process-tree.js'
import { pinWindowsProcess, windowsProcessInventory } from './windows-process-watchdog.js'
import type { PtyEvent, PtyRequest } from './windows-pty.js'

// One console per process. The browser owns the job before we can create ConPTY.
const port = process.parentPort
const post = (message: PtyEvent): void => port.postMessage(message)
let terminal: IPty | undefined
let release: (() => void) | undefined
let ending: Promise<void> | undefined
let exited = false
let outstanding = 0
let paused = false

/** A launch that throws has started no program, so a second attempt cannot start it twice. */
function open({ file, args, passQueries, ...options }: Extract<PtyRequest, { start: unknown }>['start']): { pty: IPty; passesQueries: boolean } {
  const launch = (useConptyDll: boolean) => spawn(file, args, { ...options, name: 'xterm-256color', ...(useConptyDll ? { useConptyDll } : {}) })
  if (passQueries && bundledConsoleAvailable()) {
    try { return { pty: launch(true), passesQueries: true } } catch { /* The program's own failure is reported below. */ }
  }
  return { pty: launch(false), passesQueries: false }
}

async function stop(pty: IPty, tree: boolean): Promise<void> {
  if (tree && release && await killWindowsProcessTree(pty.pid)) return
  if (!exited) pty.kill()
}

port.on('message', ({ data }: { data: PtyRequest }) => {
  if ('start' in data) {
    if (terminal) return
    try {
      const { pty, passesQueries } = open(data.start)
      terminal = pty
      release = pinWindowsProcess(pty.pid)
      pty.onData(text => {
        outstanding += text.length
        if (!paused && outstanding >= 256 * 1024) { paused = true; pty.pause() }
        post({ output: text })
      })
      pty.onExit(event => {
        exited = true
        // The root can exit while we are still walking its descendants.
        void Promise.resolve(ending).then(() => {
          release?.()
          post({ exit: event })
        })
      })
      // This dedicated owner creates exactly two processes: the pseudoconsole
      // host and the shell. The shell can start independent consoles of its
      // own. Its console association can also still be changing during startup.
      const inventory = windowsProcessInventory()
      const owner = inventory.get(process.ppid)?.find(child => child.pid === process.pid)
      const hosts = inventory.get(process.pid)?.filter(child => child.pid !== pty.pid && (!owner || child.created >= owner.created))
      const consoleHost = hosts?.length === 1 ? hosts[0]!.pid : undefined
      // Keep the host's PID reserved until this helper exits.
      const unpin = consoleHost && pinWindowsProcess(consoleHost)
      if (unpin) process.once('exit', unpin)
      post({ pid: pty.pid, consoleHost: unpin ? consoleHost : undefined, ...(passesQueries ? { passesQueries } : {}) })
    } catch (error) {
      post({ failed: error instanceof Error ? error.message : String(error) })
    }
    return
  }
  if (!terminal || exited) return
  if ('read' in data) {
    outstanding -= data.read
    if (paused && outstanding < 128 * 1024) { paused = false; terminal.resume() }
  } else if ('stop' in data) {
    ending ??= stop(terminal, data.stop === 'tree').catch(() => process.exit(1))
  } else if (!ending) {
    if ('input' in data) terminal.write(data.input)
    else {
      try { terminal.resize(data.cols, data.rows) } catch { /* already exiting */ }
    }
  }
})
post({ ready: true })
