import type { PtyLike } from './pty-backend.js'

export const PTY_READY = '[package-smoke] pty-ready'
export const smokeStages = ['usage', 'quota', 'pty-spawn', 'pty-output', 'pty-exit', 'windows-workers', 'renderer'] as const
export type SmokeStage = (typeof smokeStages)[number]

/** /usr/bin/tty can exit before the master socket has delivered the last bytes. */
export async function checkPackagedTty(terminal: PtyLike, stage: (name: SmokeStage) => void, timeout = 5_000): Promise<void> {
  let exited = false
  let prefix = ''
  let timer: NodeJS.Timeout | undefined
  try {
    stage('pty-output')
    await new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Timed out checking packaged tty')), timeout)
      terminal.onData(data => {
        prefix = (prefix + data).slice(0, 5)
        if (prefix !== '/dev/') return
        if (exited) resolve()
        else stage('pty-exit')
      })
      terminal.onExit(({ exitCode, signal }) => {
        exited = true
        if (exitCode !== 0 || signal) {
          stage('pty-exit')
          reject(new Error('Packaged tty exited unsuccessfully'))
        } else if (prefix === '/dev/') resolve()
      })
    })
  } finally {
    clearTimeout(timer)
    try {
      if (!exited) terminal.kill()
    } finally { terminal.dispose?.() }
  }
}
