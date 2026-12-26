import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile, readlink, realpath } from 'node:fs/promises'
import { promisify } from 'node:util'
import { withShutdownDeadline } from './shutdown-deadline.js'

export const terminalUpdateBlocked = process.platform === 'win32'
  ? 'Desktop could not verify every terminal. Finish jobs, save input and close unverified terminals when safe, or wait for terminal connections to finish.'
  : 'Desktop could not verify that every terminal is idle. Finish commands and background jobs, save input and close any unverified terminals before updating.'
export const terminalCleanupPending = 'Desktop is still waiting for terminals to finish closing. If this persists, restart Desktop before trying the update again.'

/**
 * Bash runs PROMPT_COMMAND before a primary prompt, but not for PS2, read -e or a
 * readline redraw. Require that event AND readline enabling bracketed paste AND
 * the very end of PS1. Keep these private markers out of logs, replay and bells.
 */
export class BashPrompt {
  private readonly nonce = randomUUID()
  private readonly begin = `\x1b]697;${this.nonce};A\x07`
  private readonly end = `\x1b]697;${this.nonce};B\x07`
  private partial = ''
  private expecting = true
  private prompt: string | undefined
  private resized = false
  private changed = performance.now()
  revision = 0

  /** Leave existing hooks alone. Startup files that replace the hook simply opt out. */
  static forLaunch(file: string, env: NodeJS.ProcessEnv): BashPrompt | undefined {
    if (process.platform !== 'linux' || !['/bin/bash', '/usr/bin/bash'].includes(file) || env.PROMPT_COMMAND !== undefined) return
    return new BashPrompt()
  }

  get command(): string {
    return [
      'builtin export -n PROMPT_COMMAND PS1',
      String.raw`[[ "$PS1" == *${this.nonce}* ]] || PS1+='\[\e]697;${this.nonce};B\a\]'`,
      String.raw`builtin printf '\033]697;${this.nonce};A\007'`,
    ].join('; ')
  }

  get idle(): boolean {
    const readline = '\x1b[?2004h'
    if (this.partial || performance.now() - this.changed < 500 || !this.prompt?.startsWith(readline)) return false
    const frame = this.prompt.slice(readline.length).replaceAll('\r\n\r', '')
    const end = frame.indexOf(this.end)
    if (end < 0 || frame.includes('\x1b[?2004l')) return false
    const body = frame.slice(0, end + this.end.length)
    // Readline clears the remainder of a wrapped command on the new line.
    const tail = frame.slice(body.length).replace(/^(?:\x1b\[0?K)+/, '')
    // Readline repaints PS1 on SIGWINCH. Preserve an already empty line only
    // for exact repeats plus its cursor movement and line clearing sequences.
    return !tail || (this.resized && tail.includes(body) && /^(?:\r|\x08|\x1b\[[AK])+$/.test(tail.replaceAll(body, '')))
  }

  resize(): void {
    this.resized = true
  }

  input(text: string): void {
    this.revision++
    this.resized = false
    this.prompt = undefined
    // Even a terminal reply or history key can edit the line. Never try to
    // reconstruct it. Only a subsequent primary prompt can clear this veto.
    this.expecting = /[\r\n\x03]$/.test(text)
  }

  output(data: string): string {
    this.revision++
    this.changed = performance.now()
    let raw = this.partial + data
    this.partial = ''
    const escape = raw.lastIndexOf('\x1b')
    if (escape >= 0) {
      const tail = raw.slice(escape)
      if (tail.length < this.begin.length && (this.begin.startsWith(tail) || this.end.startsWith(tail))) {
        this.partial = tail
        raw = raw.slice(0, escape)
      }
    }
    if (!raw) return ''
    const start = raw.lastIndexOf(this.begin)
    if (start >= 0 && this.expecting) {
      this.prompt = raw.slice(start + this.begin.length)
      this.expecting = false
    } else if (this.prompt !== undefined) this.prompt += raw
    if (this.prompt && this.prompt.length > 16384) this.prompt = undefined
    return raw.replaceAll(this.begin, '').replaceAll(this.end, '')
  }
}

export interface ShellIdentity { pid: number; start: string }

/** Field 22 follows the parenthesized process name, which itself may contain spaces or ')'. */
export async function shellIdentity(pid: number | undefined): Promise<ShellIdentity | undefined> {
  if (!pid || !Number.isSafeInteger(pid) || pid <= 1) return
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8')
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ')
    const start = fields[19]
    if (Number(fields[1]) === process.pid && start && /^\d+$/.test(start)) return { pid, start }
  } catch { /* An unavailable identity can never authorize a close. */ }
}

/** One complete numeric process listing for the whole batch. Include stopped,
 * disowned and reparented jobs even if the shell still owns the foreground. */
export function parseShellProcesses(snapshot: string): ((pid: number, parent: number) => boolean) | undefined {
  const rows = new Map<number, { parent: number; group: number; session: number; foreground: number; tty: string; state: string }>()
  for (const line of snapshot.trimEnd().split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+([A-Zt])$/.exec(line)
    if (!match || rows.has(Number(match[1]))) return
    rows.set(Number(match[1]), { parent: Number(match[2]), group: Number(match[3]), session: Number(match[4]),
      foreground: Number(match[5]), tty: match[6]!, state: match[7]! })
  }
  return (pid, parent) => {
    const shell = rows.get(pid)
    if (!shell || shell.parent !== parent || shell.group !== pid || shell.session !== pid || shell.foreground !== pid
      || shell.state !== 'S' || !/^pts\/\d+$/.test(shell.tty)) return false
    for (const [other, row] of rows) {
      if (other !== pid && (row.parent === pid || row.session === pid || row.group === pid || row.tty === shell.tty)) return false
    }
    return true
  }
}

export function idleShells(snapshot: string, shells: ShellIdentity[]): boolean {
  const idle = parseShellProcesses(snapshot)
  return !!idle && shells.every(({ pid }) => idle(pid, process.pid))
}

export async function verifyShells(shells: ShellIdentity[]): Promise<void> {
  if (!shells.length) return
  if (process.platform !== 'linux') throw new Error(terminalUpdateBlocked)
  try {
    await withShutdownDeadline((async () => {
      const { stdout, stderr } = await promisify(execFile)('/bin/ps', ['-e', '-o', 'pid=,ppid=,pgid=,sid=,tpgid=,tty=,state='],
        { cwd: '/', env: { LC_ALL: 'C' }, timeout: 3000, maxBuffer: 4 * 1024 * 1024 })
      if (stderr || !idleShells(stdout, shells)) throw new Error()
      const bash = await realpath('/bin/bash')
      await Promise.all(shells.map(async ({ pid, start }) => {
        if ((await shellIdentity(pid))?.start !== start || await readlink(`/proc/${pid}/exe`) !== bash
          || (await readFile(`/proc/${pid}/task/${pid}/children`, 'utf8')).trim()) throw new Error()
      }))
    })(), 4000)
  } catch { throw new Error(terminalUpdateBlocked) }
}
