import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { lstat, mkdtemp, readdir, readFile, realpath, rename, rm, rmdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path'
import { resolveAgentCli, type AgentCliResolution } from './agent-cli.js'
import { compareCopilotVersions } from './copilot-version.js'
import { isSameOrInside, samePath } from './host-path.js'
import { absolutePathEntries, findPosixExecutable } from './posix-executables.js'
import { detachedGroup, killProcessTree, startProcessWatchdog } from './process-tree.js'
import { defaultExecFile, locateNodeExecutable, resolveWindowsCommand, unwrapNpmShim } from './resolve-copilot.js'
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
const STAGE_PREFIX = '.desktop-codex-update-'
const STAGE_DIRECTORY = /^\.desktop-codex-update-[0-9A-Za-z]{6}$/
const PREVIOUS_PACKAGE = 'previous-package'
const SKIPPED_INSTALL: CodexUpdateState = {
  status: 'skipped', message: 'Automatic Codex updates require the global npm installation that Desktop uses.',
}

interface NpmCommand { command: string; prefixArgs: string[] }

class CodexRollbackError extends Error {
  constructor(backup: string) { super(`Could not restore the previous Codex package. Its files are retained at ${backup}.`) }
}

function codexNpmPackage(prefix: string): string {
  return join(prefix, ...(process.platform === 'win32' ? [] : ['lib']), 'node_modules', '@openai', 'codex')
}

function codexNpmLauncher(prefix: string): string {
  return process.platform === 'win32' ? join(prefix, 'codex.cmd') : join(prefix, 'bin', 'codex')
}

async function packageVersion(folder: string): Promise<string | null> {
  const manifest = JSON.parse(await readFile(join(folder, 'package.json'), 'utf8')) as { name?: unknown; version?: unknown }
  return manifest.name === PACKAGE && typeof manifest.version === 'string' && STABLE_VERSION.test(manifest.version) ? manifest.version : null
}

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
  if (!samePath(codex.resolvedPath, codexNpmLauncher(prefix))) return false
  // Reject npm links and other package managers' shims. npm must replace the exact package this launcher uses.
  const packageFolder = codexNpmPackage(await realpath(prefix))
  const expectedEntry = join(packageFolder, 'bin', 'codex.js')
  const entry = onWindows ? codex.prefixArgs[0] : codex.command
  if (!entry || !samePath(await realpath(entry), expectedEntry)) return false
  return await packageVersion(packageFolder) === codex.version
}

function reportsVersion(output: string, version: string): boolean {
  return output.split(/\r?\n/, 1)[0] === `codex-cli ${version}`
}

async function pathIsMissing(path: string): Promise<boolean> {
  try { await lstat(path); return false }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return true; throw error }
}

async function removeStage(stage: string, parent: string): Promise<void> {
  if (!STAGE_DIRECTORY.test(basename(stage)) || !samePath(dirname(stage), parent)) return
  const canonical = await realpath(stage).catch(() => null)
  if (canonical !== null && samePath(canonical, stage)) await rm(stage, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }).catch(() => {})
}

async function previousCodexPackages(parent: string): Promise<{ stage: string; backup: string }[]> {
  const entries = await readdir(parent, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return []
    throw error
  })
  const backups = []
  for (const entry of entries) {
    if (!entry.isDirectory() || !STAGE_DIRECTORY.test(entry.name)) continue
    const stage = join(parent, entry.name)
    const backup = join(stage, PREVIOUS_PACKAGE)
    const canonical = await realpath(backup).catch(() => null)
    if (canonical && samePath(canonical, backup)) backups.push({ stage, backup })
  }
  return backups
}

/** A stage's previous package exists only after promotion has started. Recover it before probing the live launcher. */
export async function recoverInterruptedCodexSwap(current: string, runVersion: (folder: string) => Promise<string>): Promise<void> {
  if (!await pathIsMissing(current)) return
  const parent = dirname(current)
  const backups = await previousCodexPackages(parent)
  if (backups.length === 0) return
  if (backups.length > 1) throw new Error('Multiple interrupted Codex updates need recovery.')
  const { stage, backup } = backups[0]!
  const version = await packageVersion(backup).catch(() => null)
  if (version === null || !reportsVersion(await runVersion(backup).catch(() => ''), version)) throw new CodexRollbackError(backup)
  if (!await pathIsMissing(current)) return
  try { await rename(backup, current) }
  catch { throw new CodexRollbackError(backup) }
  await removeStage(stage, parent)
}

/** Call only with a verified live installation. A later swap needs exactly one possible recovery backup. */
export async function retirePreviousCodexPackages(current: string): Promise<boolean> {
  const parent = dirname(current)
  for (const { stage, backup } of await previousCodexPackages(parent)) {
    await removeStage(stage, parent)
    if (!await pathIsMissing(backup)) return false
  }
  return true
}

/** The live installation is untouched until the staged package, including its nested platform executable, has run. */
export async function verifyStagedCodex(packageFolder: string, platformPackage: string, version: string, runVersion: () => Promise<string>): Promise<void> {
  const dependency = join(packageFolder, 'node_modules', '@openai', platformPackage, 'package.json')
  if (!existsSync(dependency) || !reportsVersion(await runVersion(), version)) {
    throw new Error('The staged Codex CLI could not be verified.')
  }
}

/** Publish by moving the verified package on the same volume. Keep the old package until post-swap verification succeeds. */
export async function replaceCodexPackage(current: string, staged: string, stage: string, checks: {
  staged(): Promise<void>; installed(): Promise<void>
}): Promise<void> {
  await checks.staged()
  const backup = join(stage, PREVIOUS_PACKAGE)
  await rename(current, backup)
  let replaced = false
  try {
    await rename(staged, current)
    replaced = true
    await checks.installed()
  } catch (error) {
    try {
      if (replaced) await rename(current, staged)
      await rename(backup, current)
    } catch {
      throw new CodexRollbackError(backup)
    }
    throw error
  }
}

/** Run before Desktop releases any of its Codex consumers, with an uncached resolver independent of the startup gate. */
export async function checkCodexNpmUpdate(options: {
  env: NodeJS.ProcessEnv; workspaceFolders: readonly string[]; signal: AbortSignal
  status(state: CodexUpdateState): void
}): Promise<CodexUpdateState> {
  if (!['win32', 'darwin', 'linux'].includes(process.platform)) return SKIPPED_INSTALL
  const cwd = await mkdtemp(join(tmpdir(), 'desktop-codex-update-'))
  let installing = false
  let stage: string | undefined
  let stageParent: string | undefined
  let keepStage = false
  try {
    const { env, roots, workspaceOnPath } = await codexUpdateEnvironment(options.env, options.workspaceFolders)
    // Filtering PATH could select another installation. Defer when a workspace can affect executable discovery.
    if (workspaceOnPath) return { status: 'skipped', message: 'Codex automatic updates are paused while a workspace folder is on PATH.' }
    const resolve = (fresh = false) => resolveAgentCli('codex', { env, fresh, execFile: (file, args, opts) => defaultExecFile(file, args, { ...opts, cwd: opts.cwd ?? cwd }) })
    const npm = await resolveNpm(env, roots)
    if (!npm) return SKIPPED_INSTALL
    const run = (args: string[], timeout = NPM_QUERY_MS) => runCodexNpmCommand(npm, args, { cwd, env, signal: options.signal, timeout })
    const prefix = await run(['prefix', '--global'])
    if (!await outsideWorkspaces(prefix, roots)) return SKIPPED_INSTALL
    const livePackage = codexNpmPackage(await realpath(prefix))
    const node = process.platform === 'win32'
      ? await locateNodeExecutable(prefix, env, defaultExecFile, existsSync)
      : await findPosixExecutable('node', env)
    if (!node || !await outsideWorkspaces(node, roots)) return SKIPPED_INSTALL
    const runNode = (args: string[]) => runCodexNpmCommand({ command: node, prefixArgs: [] }, args, { cwd, env, signal: options.signal, timeout: NPM_QUERY_MS })
    const runVersion = (folder: string) => runNode([join(folder, 'bin', 'codex.js'), '--version'])
    // The original npm launcher and the previous package must still be present to recover an interrupted move.
    if (!await pathIsMissing(codexNpmLauncher(prefix))) await recoverInterruptedCodexSwap(livePackage, runVersion)
    const installed = await resolve()
    if (!installed.version || !STABLE_VERSION.test(installed.version)) return SKIPPED_INSTALL
    if (!await matchesNpmPrefix(installed, prefix, roots)) return SKIPPED_INSTALL
    if (!await retirePreviousCodexPackages(livePackage)) {
      return { status: 'skipped', message: 'Desktop could not clear a previous Codex update. The installed CLI is still available.' }
    }
    const npmOptions = ['--global', '--prefix', prefix, '--fetch-retries=0', '--fetch-timeout=10000']
    const metadata = JSON.parse(await run(['view', `${PACKAGE}@latest`, 'version', 'optionalDependencies', '--json', ...npmOptions])) as string | {
      version?: unknown; optionalDependencies?: Record<string, unknown>
    }
    const version = typeof metadata === 'string' ? metadata : metadata.version
    if (typeof version !== 'string' || !STABLE_VERSION.test(version)) throw new Error('npm did not return a stable Codex version.')
    const comparison = compareCopilotVersions(version, installed.version)
    if (comparison === null) return SKIPPED_INSTALL
    if (comparison <= 0) return { status: 'current', message: `Codex CLI ${installed.version} is current for this npm registry.` }
    // The npm launcher selects its binary using Node's architecture, which can differ from Electron's.
    const arch = await runNode(['-p', 'process.arch'])
    if (arch !== 'x64' && arch !== 'arm64') return SKIPPED_INSTALL
    const platformPackage = `codex-${process.platform}-${arch}`
    if (typeof metadata === 'string' || typeof metadata.optionalDependencies?.[`@openai/${platformPackage}`] !== 'string') {
      return { status: 'skipped', message: 'The available Codex npm update does not list an executable for this platform.' }
    }
    const globalConfig = await run(['config', 'get', 'globalconfig', ...npmOptions])
    if (!isAbsolute(globalConfig)) return SKIPPED_INSTALL
    stageParent = dirname(livePackage)
    stage = await mkdtemp(join(stageParent, STAGE_PREFIX))
    const stagedPackage = codexNpmPackage(stage)
    options.signal.throwIfAborted()
    options.status({ status: 'updating', message: `Updating Codex CLI to ${version} through npm…` })
    installing = true
    await run(['install', `${PACKAGE}@${version}`, '--global', '--prefix', stage, '--globalconfig', globalConfig,
      '--fetch-retries=0', '--fetch-timeout=10000', '--install-strategy=nested', '--ignore-scripts', '--include=optional',
      `--os=${process.platform}`, `--cpu=${arch}`, '--no-audit', '--no-fund'], NPM_INSTALL_MS)
    await replaceCodexPackage(livePackage, stagedPackage, stage, {
      async staged() {
        await verifyStagedCodex(stagedPackage, platformPackage, version, () => runVersion(stagedPackage))
        if (!samePath(codexNpmPackage(await realpath(prefix)), livePackage) || !await matchesNpmPrefix(installed, prefix, roots)) {
          throw new Error('The Codex installation changed while the update was being prepared.')
        }
      },
      async installed() {
        const updated = await resolve(true)
        if (updated.version !== version || !await matchesNpmPrefix(updated, prefix, roots)) throw new Error('The installed Codex update could not be verified.')
      },
    })
    return { status: 'updated', message: `Updated Codex CLI to ${version} through npm.` }
  } catch (error) {
    if (error instanceof CodexRollbackError) {
      keepStage = true
      return { status: 'failed', message: error.message }
    }
    if (options.signal.aborted) return { status: 'skipped', message: 'Codex update was cancelled.' }
    // Do not surface raw npm output, registry details, or inherited environment values.
    return {
      status: 'failed',
      message: installing ? 'Could not apply the Codex npm update. Desktop kept the previous package.'
        : error instanceof Error && error.message === 'The npm command timed out.' ? 'The Codex update check timed out.'
          : 'Could not check for a Codex update through npm.',
    }
  } finally {
    if (stage && !keepStage && stageParent) await removeStage(stage, stageParent)
    await rmdir(cwd).catch(() => {})
  }
}
