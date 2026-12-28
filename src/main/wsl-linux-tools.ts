import { constants } from 'node:fs'
import { access, realpath, stat, statfs } from 'node:fs/promises'
import { agentCliHelp } from './agent-cli.js'
import { helpListsFlag } from './agent-cli-settings.js'
import { discoverCopilotCapabilities, runCopilotCommand } from './copilot-command.js'
import { resolveCheckoutGit, type CheckoutContext } from './checkout-git.js'
import { resolveGitExecutable } from './git-runner.js'
import { findPosixExecutable } from './posix-executables.js'
import { defaultExecFile, type ExecFileFn } from './resolve-copilot.js'
import { SESSION_CLIS, type OtherCli, type SessionCli } from './session-cli.js'
import { nativeProgram, resolveCli } from './wsl-linux-session.js'
import { WslToolDirectoryError, wslToolVersion, type WslToolInfo } from './wsl-tools.js'

/** An nvm directory may disappear after a worker connects. Do not silently switch installations. */
export async function verifyLinuxToolDirectories(directories: readonly string[]): Promise<void> {
  for (const directory of directories) {
    try {
      const path = await realpath(directory)
      if (path === '/' || /^\/mnt\/[a-z](?:\/|$)/i.test(path) || !(await stat(path)).isDirectory()
        || (await statfs(path)).type === 0x01021997) throw new Error()
      await access(path, constants.X_OK)
    } catch { throw new WslToolDirectoryError(directory) }
  }
}

// Version checks run outside the project. Even a failed Copilot check followed by a gh probe fits the live read budget.
const probe: ExecFileFn = (file, args, options) =>
  defaultExecFile(file, args, { ...options, cwd: '/', timeout: Math.min(options.timeout, 9_000) })

export async function linuxCliVersion(cli: SessionCli): Promise<string | null> {
  if (!SESSION_CLIS.includes(cli)) return null
  const resolved = await resolveCli(cli, process.env, probe).catch(() => null)
  return wslToolVersion(resolved?.version)
}

/** Keep the Git panel's legacy fallback for default workspaces. A configured first match must not be bypassed. */
export async function resolveLinuxGit(configured: boolean, checkout?: CheckoutContext) {
  const fallback = configured ? [] : await Promise.all(['/usr/local/bin', '/usr/bin'].map(
    PATH => nativeProgram('git', { PATH }).catch(() => null)))
  const options = { findExecutable: nativeProgram, posixFallbacks: fallback.filter(path => path !== null) }
  return checkout ? resolveCheckoutGit(options, checkout.signal) : resolveGitExecutable(options)
}

async function failedProbe(name: string, path: string | null): Promise<string> {
  if (!path) return 'Not found on the Linux search path.'
  const native = await nativeProgram(name, process.env).catch(() => null)
  return native ? 'Could not verify the version. Check that this program runs in Linux.'
    : 'Not a usable native executable on Linux storage.'
}

async function inspectGit(configured: boolean): Promise<WslToolInfo> {
  const first = await findPosixExecutable('git')
  const git = await resolveLinuxGit(configured)
  if (!git) return { tool: 'git', path: first, version: null, notes: [await failedProbe('git', first)] }
  const { major, minor, patch } = git.version
  const notes: string[] = []
  if (first && first !== git.path) notes.push('The Git panel skipped an unusable first match at ' + first)
  if (!git.supported) notes.push('The Git panel needs Git 2.30 or later.')
  return { tool: 'git', path: git.path, version: wslToolVersion(`${major}.${minor}.${patch}`), notes }
}

const flags: Record<OtherCli, string[]> = {
  claude: ['--session-id', '--resume', '--model', '--effort'],
  codex: ['--config', '--no-alt-screen', '--no-daemon'],
  antigravity: ['--conversation', '--prompt-interactive', '--no-server'],
}

async function inspectCli(cli: SessionCli): Promise<WslToolInfo> {
  const name = cli === 'antigravity' ? 'agy' : cli
  const first = await findPosixExecutable(name)
  const resolved = await resolveCli(cli, process.env, probe)
  const version = wslToolVersion(resolved.version)
  const path = resolved.resolvedPath ?? first
  const notes: string[] = []
  const wrapped = !('cli' in resolved) && resolved.kind === 'gh-wrapped'
  if (wrapped) {
    notes.push('Uses gh copilot --' + (first ? '. Skipped ' + first : ''))
  }
  if (!version) {
    notes.push(await failedProbe(wrapped ? 'gh' : name, path))
  } else if ('cli' in resolved) {
    const help = await agentCliHelp(resolved, { execFile: probe })
    if (!help) notes.push('Could not verify CLI options.')
    else {
      const missing = flags[resolved.cli].filter(flag => !helpListsFlag(help, flag))
      if (missing.length) notes.push('Options not listed in help: ' + missing.join(', '))
    }
  } else {
    const caps = await discoverCopilotCapabilities(resolved, (program, args, options) =>
      runCopilotCommand(program, args, { ...options, cwd: '/', timeout: 9_000 }))
    if (caps.probeFailed) notes.push('Could not verify CLI options.')
    else {
      const missing = ['--session-id', '--name'].filter(flag => !caps.supportedOptions.includes(flag))
      if (missing.length) notes.push('Missing required session options: ' + missing.join(', '))
      if (!caps.changeDirectory) notes.push('Cannot return a moved conversation to its folder (-C).')
      if (!caps.toolAllowlist) notes.push('Tool allowlists are unavailable (--available-tools).')
      if (!caps.supportedOptions.includes('--interactive')) notes.push('Interactive starting prompts are unavailable (--interactive).')
    }
  }
  return { tool: cli, path, version, notes }
}

export async function inspectLinuxTools(configured: boolean): Promise<WslToolInfo[]> {
  const unavailable = (tool: WslToolInfo['tool']): WslToolInfo =>
    ({ tool, path: null, version: null, notes: ['Could not check this tool. Try again.'] })
  return Promise.all([
    { tool: 'node' as const, path: process.execPath, version: process.versions.node, notes: [] },
    inspectGit(configured).catch(() => unavailable('git')),
    ...SESSION_CLIS.map(cli => inspectCli(cli).catch(() => unavailable(cli))),
  ])
}
