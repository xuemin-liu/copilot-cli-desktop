import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, realpath, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { resolveAgentCli, type AgentCliResolution } from './agent-cli.js'
import { compareCopilotVersions } from './copilot-version.js'
import { isSameOrInside, samePath } from './host-path.js'
import { absolutePathEntries, findPosixExecutable } from './posix-executables.js'
import { detachedGroup, killProcessTree, startProcessWatchdog } from './process-tree.js'
import { defaultExecFile, resolveWindowsCommand, unwrapNpmShim } from './resolve-copilot.js'
import { withoutSensitiveEnvironment } from './secure-credentials.js'

export interface CodexUpdateState {
  status: 'idle' | 'checking' | 'updating' | 'skipped' | 'current' | 'updated' | 'failed'
  message: string
}

const PACKAGE = '@openai/codex'
const STABLE_VERSION = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/
const NPM_QUERY_MS = 15_000
const NPM_INSTALL_MS = 180_000
const NPM_OUTPUT_BYTES = 256 * 1024
const SKIPPED_INSTALL: CodexUpdateState = {
  status: 'skipped', message: 'Automatic Codex updates require the global npm installation that Desktop uses.',
}

interface NpmCommand { command: string; prefixArgs: string[] }

async function outsideWorkspaces(path: string, roots: readonly string[]): Promise<boolean> {
  if (!isAbsolute(path)) return false
  const canonical = await realpath(path).catch(() => null)
  return !!canonical && !roots.some((root) => isSameOrInside(path, root) || isSameOrInside(canonical, root))
}

export async function codexUpdateEnvironment(env: NodeJS.ProcessEnv, workspaceFolders: readonly string[]): Promise<{
  env: NodeJS.ProcessEnv; roots: string[]; workspaceOnPath: boolean
}> {
  const canonical = await Promise.all(workspaceFolders.map((folder) => realpath(folder).catch(() => folder)))
  const roots = [...workspaceFolders, ...canonical]
  const result = withoutSensitiveEnvironment(env)
  const pathKey = Object.keys(result).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH'
  const paths = absolutePathEntries(result[pathKey])
  const canonicalPaths = await Promise.all(paths.map((path) => realpath(path).catch(() => null)))
  const workspacePaths = paths.map((path, index) => roots.some((root) => (
    isSameOrInside(path, root) || (canonicalPaths[index] != null && isSameOrInside(canonicalPaths[index], root))
  )))
  // Retain npm's configured prefix, registry and network settings, and exclude options that can inject code into Node.
  for (const key of Object.keys(result)) {
    if (/^(?:COPILOT_DESKTOP_|NODE_OPTIONS$|NODE_PATH$|ELECTRON_RUN_AS_NODE$)/i.test(key) ||
      (key !== pathKey && key.toUpperCase() === 'PATH')) delete result[key]
  }
  result[pathKey] = paths.filter((_path, index) => canonicalPaths[index] && !workspacePaths[index]).join(delimiter)
  return { env: result, roots, workspaceOnPath: workspacePaths.some(Boolean) }
}

async function resolveNpm(env: NodeJS.ProcessEnv, roots: readonly string[]): Promise<NpmCommand | null> {
  if (process.platform !== 'win32') {
    const command = await findPosixExecutable('npm', env)
    return command && await outsideWorkspaces(command, roots) ? { command, prefixArgs: [] } : null
  }
  const { paths } = await resolveWindowsCommand('npm', env, defaultExecFile)
  for (const path of paths) {
    if (!await outsideWorkspaces(path, roots)) continue
    const npm = await unwrapNpmShim(path, { name: 'npm', bin: 'npm' }, env, defaultExecFile, existsSync, (file) => readFile(file, 'utf8'))
    if (npm && await outsideWorkspaces(npm.command, roots) && await outsideWorkspaces(npm.prefixArgs[0] ?? '', roots)) return npm
  }
  return null
}

/** Use a fixed command with no input or shell. Keep the gate closed until the owned child and its streams have closed. */
export function runCodexNpmCommand(npm: NpmCommand, args: string[], options: {
  cwd: string; env: NodeJS.ProcessEnv; timeout: number; signal: AbortSignal
}): Promise<string> {
  options.signal.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(npm.command, [...npm.prefixArgs, ...args], {
      cwd: options.cwd, env: options.env, windowsHide: true, detached: detachedGroup(), stdio: ['ignore', 'pipe', 'pipe'],
    })
    const watchdog = child.pid ? startProcessWatchdog(child.pid) : null
    const output: Buffer[] = []
    let bytes = 0
    let failure: Error | undefined
    let stopping: Promise<void> | undefined
    const stop = (message: string): void => {
      if (failure) return
      failure = new Error(message)
      if (child.pid && !watchdog?.terminate?.()) stopping = killProcessTree(child.pid)
    }
    const cancel = (): void => stop('Codex update was cancelled.')
    const timer = setTimeout(() => stop('The npm command timed out.'), options.timeout)
    options.signal.addEventListener('abort', cancel, { once: true })
    const capture = (chunk: Buffer): void => {
      bytes += chunk.length
      if (bytes > NPM_OUTPUT_BYTES) stop('The npm command exceeded its output limit.')
    }
    child.stdout.on('data', (chunk: Buffer) => {
      capture(chunk)
      if (!failure) output.push(chunk)
    })
    child.stderr.on('data', capture)
    child.once('error', () => { failure ??= new Error('Could not start npm.') })
    child.once('close', (code) => {
      clearTimeout(timer)
      options.signal.removeEventListener('abort', cancel)
      void Promise.resolve(stopping).then(() => {
        watchdog?.release()
        if (failure) reject(failure)
        else if (code !== 0) reject(new Error(`npm exited with code ${String(code)}.`))
        else resolve(Buffer.concat(output).toString('utf8').trim())
      }, reject)
    })
  })
}

export async function matchesNpmPrefix(codex: AgentCliResolution, prefix: string, roots: readonly string[]): Promise<boolean> {
  if (!codex.resolvedPath || !await outsideWorkspaces(prefix, roots) || !await outsideWorkspaces(codex.resolvedPath, roots)) return false
  const onWindows = process.platform === 'win32'
  const launcher = onWindows ? join(prefix, 'codex.cmd') : join(prefix, 'bin', 'codex')
  if (!samePath(codex.resolvedPath, launcher)) return false
  // Reject npm links and other package managers' shims. npm must replace the exact package this launcher uses.
  const packageFolder = join(await realpath(prefix), ...(onWindows ? [] : ['lib']), 'node_modules', '@openai', 'codex')
  const expectedEntry = join(packageFolder, 'bin', 'codex.js')
  const entry = onWindows ? codex.prefixArgs[0] : codex.command
  if (!entry || !samePath(await realpath(entry), expectedEntry)) return false
  const manifest = JSON.parse(await readFile(join(packageFolder, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown }
  return manifest.name === PACKAGE && manifest.version === codex.version
}

/** Run before Desktop releases any of its Codex consumers, with an uncached resolver independent of the startup gate. */
export async function checkCodexNpmUpdate(options: {
  env: NodeJS.ProcessEnv; workspaceFolders: readonly string[]; signal: AbortSignal
  status(state: CodexUpdateState): void
}): Promise<CodexUpdateState> {
  if (!['win32', 'darwin', 'linux'].includes(process.platform) || !['x64', 'arm64'].includes(process.arch)) return SKIPPED_INSTALL
  const cwd = await mkdtemp(join(tmpdir(), 'desktop-codex-update-'))
  let installing = false
  try {
    const { env, roots, workspaceOnPath } = await codexUpdateEnvironment(options.env, options.workspaceFolders)
    // Filtering PATH could select another installation. Defer when a workspace can affect executable discovery.
    if (workspaceOnPath) return { status: 'skipped', message: 'Codex automatic updates are paused while a workspace folder is on PATH.' }
    const resolve = (fresh = false) => resolveAgentCli('codex', { env, fresh, execFile: (file, args, opts) => defaultExecFile(file, args, { ...opts, cwd: opts.cwd ?? cwd }) })
    const installed = await resolve()
    if (!installed.version || !STABLE_VERSION.test(installed.version)) return SKIPPED_INSTALL
    const npm = await resolveNpm(env, roots)
    if (!npm) return SKIPPED_INSTALL
    const run = (args: string[], timeout = NPM_QUERY_MS) => runCodexNpmCommand(npm, args, { cwd, env, signal: options.signal, timeout })
    const prefix = await run(['prefix', '--global'])
    if (!await matchesNpmPrefix(installed, prefix, roots)) return SKIPPED_INSTALL
    const npmOptions = ['--global', '--prefix', prefix, '--fetch-retries=0', '--fetch-timeout=10000']
    const metadata = JSON.parse(await run(['view', `${PACKAGE}@latest`, 'version', 'optionalDependencies', '--json', ...npmOptions])) as {
      version?: unknown; optionalDependencies?: Record<string, unknown>
    }
    const version = metadata.version
    if (typeof version !== 'string' || !STABLE_VERSION.test(version)) throw new Error('npm did not return a stable Codex version.')
    const comparison = compareCopilotVersions(version, installed.version)
    if (comparison === null) return SKIPPED_INSTALL
    if (comparison <= 0) return { status: 'current', message: `Codex CLI ${installed.version} is current for this npm registry.` }
    const platform = `${process.platform}-${process.arch}`
    if (typeof metadata.optionalDependencies?.[`${PACKAGE}-${platform}`] !== 'string') {
      return { status: 'skipped', message: 'The available Codex npm update does not list an executable for this platform.' }
    }
    options.status({ status: 'updating', message: `Updating Codex CLI to ${version} through npm…` })
    installing = true
    await run(['install', `${PACKAGE}@${version}`, ...npmOptions, '--ignore-scripts', '--include=optional',
      `--os=${process.platform}`, `--cpu=${process.arch}`, '--no-audit', '--no-fund'], NPM_INSTALL_MS)
    const updated = await resolve(true)
    if (updated.version === version && await matchesNpmPrefix(updated, prefix, roots)) {
      return { status: 'updated', message: `Updated Codex CLI to ${version} through npm.` }
    }
    return { status: 'failed', message: 'npm finished, but Desktop could not verify the updated Codex installation.' }
  } catch (error) {
    if (options.signal.aborted) return { status: 'skipped', message: 'Codex update was cancelled.' }
    // Do not surface raw npm output, registry details, or inherited environment values.
    return {
      status: 'failed',
      message: installing ? 'Could not update Codex through npm. Close any external Codex sessions and try again after restarting Desktop.'
        : error instanceof Error && error.message === 'The npm command timed out.' ? 'The Codex update check timed out.'
          : 'Could not check for a Codex update through npm.',
    }
  } finally {
    await rmdir(cwd).catch(() => {})
  }
}
