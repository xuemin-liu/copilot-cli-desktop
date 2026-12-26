import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { windowsSystemDirectory, windowsSystemExecutable } from './resolve-copilot.js'
import { withShutdownDeadline } from './shutdown-deadline.js'
import { parseShellProcesses } from './terminal-update.js'
import type { WslDistribution } from './wsl-location.js'
import { distributionRunning, wslEnvironment } from './wsl-process.js'

const enable = '\x1b[?2004h'

/**
 * ConPTY can paint a whole screen AFTER forwarding the prompt OSC. The order of
 * the painted characters cannot tell us whether the command line is empty.
 * Require a new primary prompt followed by Readline, with no intervening input.
 * The PID is a hint only. The distro must independently confirm the launch.
 */
export class WslBashPrompt {
  private readonly nonce = randomUUID()
  private readonly marker = `\x1b]697;${this.nonce};`
  private readonly events = new RegExp(`${this.marker}(\\d{1,10})(?:\\x07|\\x1b\\\\)|\\x1b\\[\\?2004([hl])`, 'g')
  private partial = ''
  private expecting = true
  private phase: 'unknown' | 'prompt' | 'readline' = 'unknown'
  private changed = performance.now()
  revision = 0
  pid?: number
  identity?: string

  constructor(readonly distro: WslDistribution) {}

  // The original Bash retains this in /proc/PID/environ, but commands run
  // after the prompt (including another interactive Bash) won't inherit it.
  get command(): string {
    return `builtin export -n PROMPT_COMMAND; builtin printf '\\033]697;${this.nonce};%s\\007' "$$"`
  }

  get idle(): boolean {
    return this.phase === 'readline' && !!this.pid && !this.partial && performance.now() - this.changed >= 500
  }

  input(text: string): void {
    this.revision++
    this.phase = 'unknown'
    this.expecting = /[\r\n\x03]$/.test(text)
  }

  resize(): void {
    this.revision++
    this.changed = performance.now()
  }

  output(data: string): string {
    this.revision++
    this.changed = performance.now()
    let raw = this.partial + data
    this.partial = ''
    // Keep at most one incomplete event, including a split ST terminator.
    const escape = raw.lastIndexOf('\x1b', raw.endsWith('\x1b') && raw.length > 1 ? raw.length - 2 : raw.length)
    if (escape >= 0) {
      const tail = raw.slice(escape)
      if (this.marker.startsWith(tail) || (tail !== enable && enable.startsWith(tail))
        || (tail.startsWith(this.marker) && /^\d{0,10}\x1b?$/.test(tail.slice(this.marker.length)))) {
        this.partial = tail
      }
    }
    if (!this.partial && raw.endsWith('\x1b')) this.partial = '\x1b'
    if (this.partial) raw = raw.slice(0, -this.partial.length)
    return raw.replace(this.events, (event, pid: string | undefined, mode: string | undefined) => {
      if (pid) {
        this.pid ??= Number(pid)
        this.phase = this.expecting && this.pid === Number(pid) && this.pid > 1 ? 'prompt' : 'unknown'
        this.expecting = false
        return ''
      }
      this.phase = mode === 'h' && this.phase === 'prompt' ? 'readline' : 'unknown'
      return event
    })
  }
}

/** Preserve the login shell and interop of a standalone tab. A workspace
 * launch still uses its private PATH and unsets WSLENV before exec. */
export function wslPromptEnvironment(env: NodeJS.ProcessEnv, prompt: WslBashPrompt): NodeJS.ProcessEnv | undefined {
  const key = Object.keys(env).find(key => key.toUpperCase() === 'WSLENV') ?? 'WSLENV'
  if (Object.keys(env).some(key => key.toUpperCase() === 'PROMPT_COMMAND')
    || env[key]?.split(':').some(key => /^PROMPT_COMMAND(?:\/|$)/i.test(key))) return
  return { ...env, PROMPT_COMMAND: prompt.command, [key]: [env[key], 'PROMPT_COMMAND/u'].filter(Boolean).join(':') }
}

// Positional arguments are pairs of numeric PID and the expected original hook.
// Never run the hook here, or return process arguments or environment contents.
// Bind the sleeping session leader to its WSL relay and check the executable
// even across exec, which preserves both the PID and the kernel start time.
const inspect = `
set -eu
export LC_ALL=C PATH=/usr/bin:/bin
bash=$(readlink -f /bin/bash)
ps -e -o pid=,ppid=,pgid=,sid=,tpgid=,tty=,state=
printf '%s\\n' --
while [ "$#" -gt 0 ]; do
  p=/proc/$1
  if [ "$(readlink "$p/exe")" = "$bash" ] &&
     grep -Fzxq "PROMPT_COMMAND=$2" "$p/environ" &&
     fields=$(awk '$2 == "(bash)" { print $4, $22 }' "$p/stat") &&
     [ -n "$fields" ] &&
     [ "$(cat "/proc/\${fields% *}/comm")" = "Relay($1)" ] &&
     children=$(cat "$p/task/$1/children") && [ -z "$children" ]; then
    printf '%s %s\\n' "$1" "$fields"
  fi
  shift 2
done
`

export function checkWslProcesses(output: string, prompts: WslBashPrompt[]): WslBashPrompt[] {
  const [table, evidence, ...extra] = output.replaceAll('\r\n', '\n').split('\n--\n')
  if (!table || evidence === undefined || extra.length) throw new Error('Invalid WSL process listing')
  const idle = parseShellProcesses(table)
  // A single matching environment must never stand in for two different panes.
  const expected = new Set(prompts.map(prompt => prompt.pid))
  if (expected.has(undefined) || expected.size !== prompts.length) throw new Error('Ambiguous WSL shell identity')
  const identities = new Map<number, { parent: number; start: string }>()
  for (const line of evidence.trimEnd().split('\n').filter(Boolean)) {
    const match = /^(\d+) (\d+) (\d+)$/.exec(line)
    if (!match || !expected.has(Number(match[1])) || identities.has(Number(match[1]))) throw new Error('Invalid WSL shell identity')
    identities.set(Number(match[1]), { parent: Number(match[2]), start: match[3]! })
  }
  return prompts.filter(prompt => {
    const pid = prompt.pid!
    const identity = identities.get(pid)
    if (!identity || identity.parent <= 1 || !idle?.(pid, identity.parent)) return true
    const key = `${pid}:${identity.parent}:${identity.start}`
    prompt.identity ??= key
    return prompt.identity !== key
  })
}

export async function verifyWslShells(prompts: WslBashPrompt[]): Promise<Map<WslBashPrompt, string>> {
  const blocked = new Map<WslBashPrompt, string>()
  const groups = new Map<string, WslBashPrompt[]>()
  for (const prompt of prompts) {
    const key = prompt.distro.guid
    const group = groups.get(key) ?? []
    group.push(prompt)
    groups.set(key, group)
  }
  await Promise.all([...groups.values()].map(async group => {
    const distro = group[0]!.distro
    const probe = new AbortController()
    try {
      await withShutdownDeadline((async () => {
        if (group.some(prompt => prompt.distro.name !== distro.name) || !await distributionRunning(distro)) throw new Error('WSL is offline or changed')
        probe.signal.throwIfAborted()
        const { stdout, stderr } = await promisify(execFile)(windowsSystemExecutable('wsl.exe'),
          ['--distribution', distro.name, '--cd', '/', '--exec', '/bin/sh', '-c', inspect, 'desktop',
            ...group.flatMap(prompt => [String(prompt.pid), prompt.command])],
          { cwd: windowsSystemDirectory(), env: wslEnvironment(), windowsHide: true, signal: probe.signal, timeout: 8000, maxBuffer: 4 * 1024 * 1024 })
        if (stderr) throw new Error('Incomplete process listing')
        for (const prompt of checkWslProcesses(stdout, group)) blocked.set(prompt, 'WSL shell has jobs or its identity could not be verified')
      })(), 15_000)
    } catch {
      for (const prompt of group) blocked.set(prompt, 'Could not check the running WSL distribution and its jobs')
    } finally { probe.abort() }
  }))
  return blocked
}
