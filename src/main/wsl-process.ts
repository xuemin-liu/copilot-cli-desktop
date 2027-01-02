import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { windowsSystemDirectory, windowsSystemExecutable } from './resolve-copilot.js'
import { validDistribution, validDistroName, validLinuxRoot, type WslDistribution, type WslLocation } from './wsl-location.js'
import { encodeFrame } from './wsl-protocol.js'
import { MAX_WSL_TOOL_DIRS, wslToolDirectories, WslToolDirectoryError } from './wsl-tools.js'

const run = promisify(execFile)
const registrations = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Lxss'

/** In particular, never inherit WSLENV, a Windows PATH, provider credentials or Desktop's own session helpers. */
export function wslEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { PATH: windowsSystemDirectory(source) }
  for (const key of ['SystemRoot', 'windir', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'ProgramData', 'LOCALAPPDATA', 'TEMP', 'TMP']) {
    if (source[key]) env[key] = source[key]
  }
  return env
}

function distributionNames(list: Buffer): string[] {
  return list.toString(list.includes(0) ? 'utf16le' : 'utf8').replace(/^\uFEFF/, '').replaceAll('\0', '').split(/\r?\n/)
}

export function registeredDistributions(list: Buffer, registry: string): WslDistribution[] {
  const names = distributionNames(list)
  const ids = new Map<string, string>()
  for (const match of registry.matchAll(/\\Lxss\\\{([a-f0-9-]+)\}\r?\n[ \t]+DistributionName[ \t]+REG_SZ[ \t]+([^\r\n]+)/gi)) {
    const guid = match[1]!.toLowerCase(), name = match[2]!
    if (validDistribution({ name, guid })) ids.set(name, ids.has(name) ? '' : guid)
  }
  return [...new Set(names)].flatMap(name => {
    const guid = ids.get(name)
    return guid && validDistroName(name) ? [{ name, guid }] : []
  })
}

export async function listWslDistributions(signal?: AbortSignal): Promise<WslDistribution[]> {
  if (process.platform !== 'win32') throw new Error('WSL workspaces require Windows.')
  const options = { cwd: windowsSystemDirectory(), env: wslEnvironment(), timeout: 10_000, windowsHide: true, ...(signal ? { signal } : {}) }
  const [list, registry] = await Promise.all([
    run(windowsSystemExecutable('wsl.exe'), ['--list', '--quiet'], { ...options, encoding: 'buffer' }),
    run(windowsSystemExecutable('reg.exe'), ['query', registrations, '/s', '/v', 'DistributionName'], options),
  ]).catch(() => { signal?.throwIfAborted(); throw new Error('Could not list WSL distributions. Check that WSL and a Linux distribution are installed for your account.') })
  return registeredDistributions(list.stdout, registry.stdout)
}

/** Resolve Default for this process only. A saved standalone tab follows the next default on reconnect. */
export async function terminalDistribution(name?: string): Promise<WslDistribution | undefined> {
  if (name) {
    const matches = (await listWslDistributions()).filter(d => d.name.toLowerCase() === name.toLowerCase())
    return matches.length === 1 ? matches[0] : undefined
  }
  const [installed, { stdout }] = await Promise.all([
    listWslDistributions(),
    run(windowsSystemExecutable('reg.exe'), ['query', registrations, '/v', 'DefaultDistribution'],
      { cwd: windowsSystemDirectory(), env: wslEnvironment(), timeout: 10_000, windowsHide: true }),
  ])
  const guid = /^\s*DefaultDistribution\s+REG_SZ\s+\{([a-f0-9-]+)\}\s*$/im.exec(stdout)?.[1]?.toLowerCase()
  const matches = installed.filter(d => d.guid === guid)
  return matches.length === 1 ? matches[0] : undefined
}

export async function checkDistribution(target: WslDistribution, signal?: AbortSignal): Promise<void> {
  if (!validDistribution(target)) throw new Error('Invalid WSL distribution.')
  const installed = await listWslDistributions(signal)
  if (!installed.some(d => d.name === target.name && d.guid === target.guid)) {
    throw new Error('The saved WSL distribution is missing or was replaced. Use Settings → Migration → Repair WSL workspace to choose its new location.')
  }
}

async function runningDistributions(): Promise<Buffer> {
  const { stdout } = await run(windowsSystemExecutable('wsl.exe'), ['--list', '--running', '--quiet'], {
    cwd: windowsSystemDirectory(), env: wslEnvironment(), timeout: 10_000, windowsHide: true, encoding: 'buffer',
  })
  return stdout
}

/** A background poll should never deliberately boot an offline distribution. */
export async function distributionRunning(target: WslDistribution): Promise<boolean> {
  await checkDistribution(target)
  return distributionNames(await runningDistributions()).includes(target.name)
}

/** Diagnostics only. Even a positive listing cannot authorize a launch: the distro may stop immediately afterwards. */
export async function disconnectedWorkspace(target: WslDistribution, check = checkDistribution, running = runningDistributions): Promise<never> {
  await check(target)
  const list = await running().catch(() => null)
  const names = list && distributionNames(list).filter(Boolean)
  if (names && names.every(validDistroName) && !names.includes(target.name)) {
    throw new Error(target.name + ' is asleep. Open the WSL workspace or refresh to reconnect. Cached data may be stale.')
  }
  throw new Error('WSL disconnected. Open the workspace or refresh to reconnect. Cached data may be stale.')
}

// The shell needs to report lookup failures even if Node cannot run. POSIX printf can emit the
// same binary frames as the worker, including the zero bytes in the length prefix.
function shellSignal(event: 'node-missing' | 'node-found' | 'invalid-directory', index?: number): string {
  const bytes = Array.from(encodeFrame({ event, index }), byte => '\\' + byte.toString(8).padStart(3, '0'))
  return "printf '" + bytes.join('') + "'"
}

// Runs before Node and never looks up a utility in a directory being checked. Keep symlinks to Linux bins working.
const directoryCheck = `
linux_bin() {
  [ -d "$1" ] && [ -x "$1" ] || return 1
  physical=$(PATH=/usr/bin:/bin readlink -f -- "$1") || return 1
  case "$physical" in /mnt/[a-zA-Z]|/mnt/[a-zA-Z]/*|/) return 1 ;; /*) ;; *) return 1 ;; esac
  filesystem=$(PATH=/usr/bin:/bin stat -f -c %T -- "$physical") || return 1
  case "$filesystem" in v9fs|9p|drvfs) return 1 ;; esac
}
`

/** An explicit save can start the distribution. Headers, stderr and other untrusted output are never displayed. */
export async function checkWslToolDirectories(target: WslDistribution, input: readonly string[]): Promise<void> {
  const directories = wslToolDirectories(input)
  if (!directories.length) return
  await checkDistribution(target)
  const script = `set -eu
${directoryCheck}
i=0
for directory do
  linux_bin "$directory" || { printf '%s' "$i"; exit 0; }
  i=$((i+1))
done
printf ok`
  const checked = await run(windowsSystemExecutable('wsl.exe'),
    ['--distribution', target.name, '--cd', '/', '--exec', '/bin/sh', '-c', script, 'desktop', ...directories],
    { cwd: windowsSystemDirectory(), env: wslEnvironment(), timeout: 15_000, maxBuffer: 4096, windowsHide: true })
    .catch(() => null)
  if (checked?.stdout === 'ok') return
  const failed = checked && /^\d$/.test(checked.stdout) && directories[Number(checked.stdout)]
  if (failed) throw new WslToolDirectoryError(failed)
  throw new Error('Could not check Linux tool directories in ' + target.name + '. Check the distribution and try again.')
}

// A fixed script, never a command line assembled from a folder, CLI setting or IPC argument. Use the
// physical directory so a replaced symlink or a failed --cd cannot silently start a session elsewhere.
const launch = `
set -eu
export PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
unset WSLENV NODE_OPTIONS NODE_PATH
unset COPILOT_DESKTOP_CONTROL_HELPER COPILOT_DESKTOP_CONTROL_GUIDE COPILOT_DESKTOP_CONTROL_STATE
unset COPILOT_DESKTOP_SETTINGS_HELPER COPILOT_DESKTOP_SETTINGS_GUIDE COPILOT_DESKTOP_SETTINGS_STATE COPILOT_DESKTOP_SETTINGS_TOKEN
cd -P "$1" && [ "$PWD" = "$1" ] || { echo 'WSL workspace folder is missing or changed. Restore it or use Settings > Migration > Repair WSL workspace.' >&2; exit 1; }
shift
${directoryCheck}
bins=''
i=0
while [ "$1" = tool-dir ] || [ "$1" = worker-dir ]; do
  if ! linux_bin "$2"; then
    if [ "$1" = worker-dir ]; then
      case "$i" in
        ${Array.from({ length: MAX_WSL_TOOL_DIRS }, (_, i) => `${i}) ${shellSignal('invalid-directory', i)} ;;`).join('\n        ')}
      esac
    else
      printf 'Check Linux tool directory %s in Add workspace > WSL > Linux tools.\\n' "$2" >&2
    fi
    exit 1
  fi
  bins="$bins$2:"
  i=$((i+1))
  shift 2
done
export PATH="$bins$PATH"
if [ "$1" = launch-id ]; then
  export COPILOT_DESKTOP_LAUNCH="$2:$$"
  shift 2
fi
if [ "$1" = workflows ]; then
  export COPILOT_DESKTOP_PR_TOOLS="$2"
  export COPILOT_DESKTOP_PR_STATE="\${2%/*}/state"
  shift 2
fi
if [ "$1" = meeting ]; then
  # exec below preserves this Linux PID. The relay checks the CLI's in-use lock against its process tree.
  if (umask 077 && set -C && printf '%s\\n' "$$" > "$2/pid"); then
    export COPILOT_DESKTOP_MEETING_HELPER="$2/meeting.sh"
    export COPILOT_CUSTOM_INSTRUCTIONS_DIRS="\${COPILOT_CUSTOM_INSTRUCTIONS_DIRS:+$COPILOT_CUSTOM_INSTRUCTIONS_DIRS,}$2"
  fi
  shift 2
fi
if [ "$1" = session-tools ]; then
  if (umask 077 && set -C && printf '%s\\n' "$$" > "$2/pid"); then
    # The relay writes only the helpers that this CLI and launch may use.
    export COPILOT_DESKTOP_BROWSER_HELPER="$2/browser.sh" COPILOT_DESKTOP_BROWSER_GUIDE="$2/browser.md" COPILOT_DESKTOP_BROWSER_STATE="$2/state.json"
    if [ -f "$2/terminal.sh" ]; then
      export COPILOT_DESKTOP_TERMINAL_HELPER="$2/terminal.sh" COPILOT_DESKTOP_TERMINAL_GUIDE="$2/terminal.md" COPILOT_DESKTOP_TERMINAL_STATE="$2/state.json"
    fi
    if [ -f "$2/git-notes.sh" ]; then
      export COPILOT_DESKTOP_GIT_NOTES_HELPER="$2/git-notes.sh" COPILOT_DESKTOP_GIT_NOTES_GUIDE="$2/git-notes.md" COPILOT_DESKTOP_GIT_NOTES_STATE="$2/state.json"
    fi
    if [ -f "$2/desktop.sh" ]; then
      export COPILOT_DESKTOP_CONTROL_HELPER="$2/desktop.sh" COPILOT_DESKTOP_CONTROL_GUIDE="$2/desktop.md"
    fi
    if [ -f "$2/settings.sh" ]; then
      export COPILOT_DESKTOP_SETTINGS_HELPER="$2/settings.sh" COPILOT_DESKTOP_SETTINGS_GUIDE="$2/settings.md" COPILOT_DESKTOP_SETTINGS_STATE="$2/state.json"
    fi
    if [ -d "$2/.github" ]; then
      export COPILOT_CUSTOM_INSTRUCTIONS_DIRS="\${COPILOT_CUSTOM_INSTRUCTIONS_DIRS:+$COPILOT_CUSTOM_INSTRUCTIONS_DIRS,}$2"
    fi
  else
    echo 'WSL session tools unavailable. Restart this session.' >&2
  fi
  shift 2
fi
if [ "$1" = antigravity-osc ]; then
  export AGY_CLI_OSC7501="\${AGY_CLI_OSC7501-on}"
  export AGY_CLI_OSC7501_MESSAGES="\${AGY_CLI_OSC7501_MESSAGES-brief}"
  shift
fi
if [ "$1" = worker ]; then
  program=$(command -v node) || { ${shellSignal('node-missing')}; exit 1; }
  ${shellSignal('node-found')}
else
  if [ "$1" = shell ]; then
    set -- "\${SHELL:-/bin/sh}" -i
  fi
  program=$(command -v "$1") || { echo "Check Linux $1 in Add workspace > WSL > Linux tools." >&2; exit 1; }
fi
physical=$(PATH=/usr/bin:/bin readlink -f -- "$program")
case "$physical" in /*) ;; *) exit 1 ;; esac
windows=''
case "$physical" in
  /mnt/[a-zA-Z]/*|*.cmd|*.bat) windows=1 ;;
  # The npm package of Claude Code calls its Linux program claude.exe too. An ELF file is no Windows program.
  *.exe) case "$(PATH=/usr/bin:/bin od -An -N4 -tx1 -- "$physical")" in *7f*45*4c*46*) ;; *) windows=1 ;; esac ;;
esac
[ -z "$windows" ] || { echo 'A native Linux executable is required.' >&2; exit 1; }
filesystem=$(PATH=/usr/bin:/bin stat -f -c %T -- "$physical")
case "$filesystem" in v9fs|9p|drvfs) echo 'Install the program in Linux storage.' >&2; exit 1 ;; esac
shift
exec "$program" "$@"
`

interface WslLaunchOptions {
  antigravityOsc?: boolean
  meetingDir?: string | undefined
  tools?: string | undefined
  sessionDir?: string | undefined
  launchId?: string
  directories?: readonly string[] | undefined
}

export function wslLaunch(target: WslLocation, program: string, args: readonly string[] = [], options: WslLaunchOptions = {}) {
  const { meetingDir, tools, sessionDir, launchId, directories = [] } = options
  if (!validDistribution(target) || !validLinuxRoot(target.root)) throw new Error('Invalid WSL workspace.')
  if (tools !== undefined && (!validLinuxRoot(tools) || !/\/\.copilot-desktop-workflows\/[a-f0-9]{64}$/.test(tools) || /^\/mnt\/[a-z]\//i.test(tools))) {
    throw new Error('Invalid Linux workflow directory.')
  }
  if (sessionDir !== undefined && (typeof sessionDir !== 'string' || !/^\/tmp\/copilot-tools-[a-zA-Z0-9]{6}$/.test(sessionDir))) {
    throw new Error('Invalid Linux session tools directory.')
  }
  if (meetingDir !== undefined && (typeof meetingDir !== 'string' || !/^\/tmp\/copilot-meeting-[a-zA-Z0-9]{6}$/.test(meetingDir))) {
    throw new Error('Invalid Linux meeting directory.')
  }
  return {
    file: windowsSystemExecutable('wsl.exe'), cwd: windowsSystemDirectory(), env: wslEnvironment(),
    args: ['--distribution', target.name, '--cd', '/', '--exec', '/bin/sh', '-c', launch, 'desktop', target.root,
      ...wslToolDirectories(directories).flatMap(directory => [program === 'worker' ? 'worker-dir' : 'tool-dir', directory]),
      ...(launchId ? ['launch-id', launchId] : []),
      ...(tools ? ['workflows', tools] : []), ...(meetingDir ? ['meeting', meetingDir] : []),
      ...(sessionDir ? ['session-tools', sessionDir] : []), ...(options.antigravityOsc ? ['antigravity-osc'] : []), program, ...args],
  }
}
