import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

export type ShellCase = 'plain' | 'lost' | 'survivor' | 'fallback' | 'crash' | 'tree' | 'console'

interface Shell {
  write(command: string): void
  output(): string
  alive(): boolean
  exited(): boolean
}

export class StartupCheckError extends Error {}

/** Only cmd removes the carets. ConPTY can echo our input before the shell starts reading. */
export async function confirmShell(mode: ShellCase, shell: Shell,
  clock = { now: () => performance.now(), poll: () => delay(25) }) {
  const token = randomUUID().slice(0, 8)
  const start = clock.now()
  let shellMs: number | undefined
  let launchMs: number | undefined

  async function wait(readyFile?: () => boolean): Promise<void> {
    // An early shell reply leaves more of the same 20 + 20 seconds for WScript.
    const limit = readyFile ? 40_000 : 20_000
    for (;;) {
      const elapsed = Math.round(clock.now() - start)
      const output = shell.output()
      const alive = shell.alive(), exited = shell.exited()
      const reply = !readyFile ? 'none' : output.includes(`pty-refused-${token}`) ? 'refused'
        : output.includes(`pty-sent-${token}`) ? 'sent' : 'none'
      const failure = !alive || exited ? 'Shell exited during startup'
        : reply === 'refused' ? 'Shell refused GUI launch'
        : elapsed < limit ? null : readyFile ? 'GUI did not start' : 'Shell did not respond'
      if (failure) {
        throw new StartupCheckError(`${failure} (mode=${mode}, phase=${readyFile ? 'gui' : 'shell'}, elapsedMs=${elapsed}, ` +
          `shellMs=${shellMs ?? 'none'}, guiWaitMs=${launchMs === undefined ? 'none' : elapsed - launchMs}, ` +
          `hasOutput=${!!output}, reply=${reply}, alive=${alive}, exited=${exited})`)
      }
      if (readyFile ? readyFile() : output.includes(`pty-ready-${token}`)) return
      await clock.poll()
    }
  }

  shell.write(`echo pty-^ready-${token}\r`)
  await wait()
  shellMs = Math.round(clock.now() - start)
  return async (command: string, readyFile: () => boolean): Promise<void> => {
    launchMs = Math.round(clock.now() - start)
    // Even a successful start command only confirms dispatch. The child creates the file.
    shell.write(`${command} && echo pty-^sent-${token} || echo pty-^refused-${token}\r`)
    await wait(readyFile)
  }
}
