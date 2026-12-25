import { spawn, type IPty } from 'node-pty'
import { killWindowsProcessTree } from './process-tree.js'
import { pinWindowsProcess } from './windows-process-watchdog.js'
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

async function stop(pty: IPty, tree: boolean): Promise<void> {
  if (tree && release && await killWindowsProcessTree(pty.pid)) return
  if (!exited) pty.kill()
}

port.on('message', ({ data }: { data: PtyRequest }) => {
  if ('start' in data) {
    if (terminal) return
    const { file, args, ...options } = data.start
    try {
      const pty = terminal = spawn(file, args, { ...options, name: 'xterm-256color' })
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
      post({ pid: pty.pid })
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
