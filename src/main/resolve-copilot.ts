import { execFile, type ExecException } from 'node:child_process'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { delimiter, win32 } from 'node:path'
import { promisify } from 'node:util'
import { findPosixExecutable } from './posix-executables.js'
import type { CopilotResolution } from './types.js'

const execFileAsync = promisify(execFile)
const COMMAND_LOOKUP_TIMEOUT_MS = 8_000
// Loading the npm CLI can take longer on a cold Windows start.
const COPILOT_PROBE_TIMEOUT_MS = 30_000
/** An npm package that installs a CLI, and the name of its command. */
export interface NpmCliPackage { name: string; bin: string }
const COPILOT_PACKAGE: NpmCliPackage = { name: '@github/copilot', bin: 'copilot' }

function packageMarker(packageName: string): string {
  return `\\node_modules\\${packageName.replaceAll('/', '\\')}\\`
}

export type ExecFileFn = (
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv; timeout: number; windowsHide: boolean; cwd?: string | undefined },
) => Promise<{ stdout: string; stderr: string }>

export type ReadTextFileFn = (path: string) => Promise<string>

export const defaultExecFile: ExecFileFn = (file, args, options) => execFileAsync(file, args, options)
const defaultReadTextFile: ReadTextFileFn = (path) => readFile(path, 'utf8')

export function windowsSystemDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return win32.join(env.SystemRoot ?? env.windir ?? 'C:\\Windows', 'System32')
}

/** Resolve a Windows system utility without searching the workspace CWD. */
export function windowsSystemExecutable(name: string, env: NodeJS.ProcessEnv = process.env): string {
  return win32.join(windowsSystemDirectory(env), name)
}

function parseVersion(output: string): string | null {
  const firstLine = output.trim().split(/\r?\n/, 1)[0]?.trim() ?? ''
  const semverMatch = /\b(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/.exec(firstLine)
  return semverMatch?.[1] ?? (firstLine.length > 0 ? firstLine : null)
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function tryVersion(
  command: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  execFileFn: ExecFileFn,
): Promise<{ ok: true; version: string | null } | { ok: false; error: unknown }> {
  try {
    const { stdout, stderr } = await execFileFn(command, args, {
      env,
      timeout: COPILOT_PROBE_TIMEOUT_MS,
      windowsHide: true,
    })
    return { ok: true, version: parseVersion(stdout || stderr) }
  } catch (error) {
    if (error instanceof Error && 'killed' in error && error.killed === true) {
      return { ok: false, error: new Error(`Version check timed out after ${COPILOT_PROBE_TIMEOUT_MS / 1000} seconds: ${error.message}`) }
    }
    return { ok: false, error }
  }
}

export async function resolveWindowsCommand(
  command: string,
  env: NodeJS.ProcessEnv,
  execFileFn: ExecFileFn,
): Promise<{ paths: string[]; error: unknown | null; lookupFailed: boolean }> {
  const systemDirectory = windowsSystemDirectory(env)
  try {
    const { stdout } = await execFileFn(
      windowsSystemExecutable('where.exe', env),
      [command],
      { env, cwd: systemDirectory, timeout: COMMAND_LOOKUP_TIMEOUT_MS, windowsHide: true },
    )
    const paths = stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => win32.isAbsolute(line) && /\.(exe|cmd|bat)$/i.test(line))
    return {
      paths,
      error: paths.length > 0 ? null : new Error('no absolute executable or command shim was returned'),
      lookupFailed: false,
    }
  } catch (error) {
    // On a normal no-match result, where.exe exits with code 1.
    const failure: Partial<ExecException> | null = error instanceof Error ? error : null
    const noMatch = failure?.code === 1 && !failure.killed && !failure.signal
    return { paths: [], error, lookupFailed: !noMatch }
  }
}

/** Find an absolute `.exe` through System32 where.exe from a trusted CWD. */
export async function findWindowsExecutable(
  command: string,
  env: NodeJS.ProcessEnv = process.env,
  execFileFn: ExecFileFn = defaultExecFile,
): Promise<string | null> {
  const located = await resolveWindowsCommand(command, env, execFileFn)
  return located.paths.find((candidate) => candidate.toLowerCase().endsWith('.exe')) ?? null
}

function packageBinEntry(manifest: unknown, binName: string): string | null {
  if (!manifest || typeof manifest !== 'object') return null
  const bin = (manifest as { bin?: unknown }).bin
  if (typeof bin === 'string') return bin
  if (!bin || typeof bin !== 'object' || Array.isArray(bin)) return null
  const entries = Object.entries(bin as Record<string, unknown>)
  const value = entries.find(([name]) => name === binName)?.[1] ?? (entries.length === 1 ? entries[0]?.[1] : undefined)
  return typeof value === 'string' && value.length > 0 ? value : null
}

function isContainedPath(parent: string, candidate: string): boolean {
  const relative = win32.relative(parent, candidate)
  return relative.length > 0 && !relative.startsWith(`..${win32.sep}`) && relative !== '..' && !win32.isAbsolute(relative)
}

function shimPackageEntries(shimText: string, shimDirectory: string): string[] {
  if (shimText.length > 64 * 1024) return []
  const entries: string[] = []
  const pattern = /(?:%~dp0|%dp0%)[\\/]([^"%\r\n]+?\.(?:c?js|mjs|exe))(?=["\s]|$)/gi
  for (const match of shimText.matchAll(pattern)) {
    const relative = match[1]?.trim()
    if (!relative) continue
    entries.push(win32.resolve(shimDirectory, relative))
  }
  return [...new Set(entries)]
}

function packageDirectoryForEntry(entry: string, packageName: string): string | null {
  const marker = packageMarker(packageName)
  const normalized = entry.replaceAll('/', '\\')
  const markerIndex = normalized.toLowerCase().lastIndexOf(marker.toLowerCase())
  if (markerIndex < 0) return null
  return normalized.slice(0, markerIndex + marker.length - 1)
}

export async function locateNodeExecutable(
  shimDirectory: string,
  env: NodeJS.ProcessEnv,
  execFileFn: ExecFileFn,
  pathExists: (path: string) => boolean,
): Promise<string | null> {
  const candidates = [
    win32.join(shimDirectory, 'node.exe'),
    env.ProgramFiles && win32.join(env.ProgramFiles, 'nodejs', 'node.exe'),
    env.ProgramW6432 && win32.join(env.ProgramW6432, 'nodejs', 'node.exe'),
  ].filter((candidate): candidate is string => Boolean(candidate))
  for (const candidate of [...new Set(candidates)]) {
    if (pathExists(candidate)) return candidate
  }
  const located = await resolveWindowsCommand('node', env, execFileFn)
  return located.paths.find((candidate) => candidate.toLowerCase().endsWith('.exe')) ?? null
}

/**
 * Windows package-manager shims ultimately invoke an installed package entry
 * with Node. Resolve the target declared by the shim, then verify it against
 * the package's manifest and execute it directly. This supports npm,
 * pnpm, and Yarn layouts without crossing a cmd.exe parser.
 */
export async function unwrapNpmShim(
  shimPath: string,
  cliPackage: NpmCliPackage,
  env: NodeJS.ProcessEnv,
  execFileFn: ExecFileFn,
  pathExists: (path: string) => boolean,
  readTextFile: ReadTextFileFn,
): Promise<Pick<CopilotResolution, 'command' | 'prefixArgs' | 'resolvedPath' | 'pathAdditions'> | null> {
  if (win32.basename(shimPath).toLowerCase() !== `${cliPackage.bin}.cmd`) return null
  const shimDirectory = win32.dirname(shimPath)
  let shimText: string
  try {
    shimText = await readTextFile(shimPath)
  } catch {
    return null
  }

  for (const declaredEntry of shimPackageEntries(shimText, shimDirectory)) {
    const packageDirectory = packageDirectoryForEntry(declaredEntry, cliPackage.name)
    if (!packageDirectory) continue
    let manifest: unknown
    try {
      manifest = JSON.parse(await readTextFile(win32.join(packageDirectory, 'package.json')))
    } catch {
      continue
    }
    if ((manifest as { name?: unknown }).name !== cliPackage.name) continue
    const relativeEntry = packageBinEntry(manifest, cliPackage.bin)
    if (!relativeEntry) continue
    const entry = win32.resolve(packageDirectory, relativeEntry)
    if (
      !isContainedPath(packageDirectory, entry)
      || entry.toLowerCase() !== declaredEntry.toLowerCase()
      || !pathExists(entry)
    ) continue
    if (entry.toLowerCase().endsWith('.exe')) {
      return { command: entry, prefixArgs: [], resolvedPath: shimPath, pathAdditions: [] }
    }
    const node = await locateNodeExecutable(shimDirectory, env, execFileFn, pathExists)
    if (!node) return null
    return {
      command: node,
      prefixArgs: [entry],
      resolvedPath: shimPath,
      pathAdditions: [win32.dirname(node)],
    }
  }
  return null
}

export function withCopilotPathAdditions(
  env: NodeJS.ProcessEnv,
  additions: readonly string[] | undefined = [],
): NodeJS.ProcessEnv {
  if (!additions || additions.length === 0) return env
  const pathKey = Object.keys(env).find((key) => key.toLowerCase() === 'path')
  if (!pathKey) return env
  const currentPath = env[pathKey] ?? ''
  return { ...env, [pathKey]: [...additions, currentPath].filter(Boolean).join(delimiter) }
}

async function probeWindowsCopilotPath(
  path: string,
  env: NodeJS.ProcessEnv,
  execFileFn: ExecFileFn,
  pathExists: (path: string) => boolean,
  readTextFile: ReadTextFileFn,
): Promise<{ launch: Omit<CopilotResolution, 'kind' | 'error'>; error: null } | { launch: null; error: string }> {
  const launch = path.toLowerCase().endsWith('.exe')
    ? { command: path, prefixArgs: [], resolvedPath: path, pathAdditions: [] }
    : await unwrapNpmShim(path, COPILOT_PACKAGE, env, execFileFn, pathExists, readTextFile)
  if (!launch) return { launch: null, error: 'package-manager shim target could not be verified' }
  const launchEnv = withCopilotPathAdditions(env, launch.pathAdditions)
  const result = await tryVersion(launch.command, [...launch.prefixArgs, '--version'], launchEnv, execFileFn)
  if (!result.ok) return { launch: null, error: describeError(result.error) }
  return { launch: { ...launch, version: result.version }, error: null }
}

/** Resolve Copilot without ever invoking a command shell. */
export async function resolveCopilotBinary(
  env: NodeJS.ProcessEnv = process.env,
  execFileFn: ExecFileFn = defaultExecFile,
  platform: NodeJS.Platform = process.platform,
  pathExists: (path: string) => boolean = existsSync,
  readTextFile: ReadTextFileFn = defaultReadTextFile,
  findExecutable: (name: string, env: NodeJS.ProcessEnv) => Promise<string | null> = findPosixExecutable,
): Promise<CopilotResolution> {
  const attempts: string[] = []

  if (platform === 'win32') {
    const located = await resolveWindowsCommand('copilot', env, execFileFn)
    for (const path of located.paths) {
      const { launch, error } = await probeWindowsCopilotPath(path, env, execFileFn, pathExists, readTextFile)
      if (launch) return { kind: 'direct', ...launch, error: null }
      attempts.push(`${path}: ${error}`)
    }
    if (located.error) attempts.push(`where.exe copilot: ${describeError(located.error)}`)

    const shimCandidates = [
      env.ProgramFiles && win32.join(env.ProgramFiles, 'nodejs', 'copilot.cmd'),
      env.ProgramW6432 && win32.join(env.ProgramW6432, 'nodejs', 'copilot.cmd'),
      env.APPDATA && win32.join(env.APPDATA, 'npm', 'copilot.cmd'),
    ].filter((candidate): candidate is string => Boolean(candidate))
    for (const candidate of [...new Set(shimCandidates)]) {
      if (!pathExists(candidate) || located.paths.includes(candidate)) continue
      const { launch, error } = await probeWindowsCopilotPath(candidate, env, execFileFn, pathExists, readTextFile)
      if (launch) return { kind: 'direct', ...launch, error: null }
      attempts.push(`${candidate}: ${error}`)
    }
  } else {
    const located = await findExecutable('copilot', env)
    if (located) {
      const direct = await tryVersion(located, ['--version'], env, execFileFn)
      if (direct.ok) {
        return { kind: 'direct', command: located, prefixArgs: [], resolvedPath: located, version: direct.version, error: null }
      }
      attempts.push(`${located} --version: ${describeError(direct.error)}`)
    } else attempts.push('copilot: not found on PATH')
  }

  const localAppData = env.LOCALAPPDATA
  if (localAppData) {
    const candidate = win32.join(localAppData, 'GitHub CLI', 'copilot', 'copilot.exe')
    if (pathExists(candidate)) {
      const result = await tryVersion(candidate, ['--version'], env, execFileFn)
      if (result.ok) {
        return { kind: 'direct', command: candidate, prefixArgs: [], resolvedPath: candidate, version: result.version, error: null }
      }
      attempts.push(`${candidate} --version: ${describeError(result.error)}`)
    }
  }

  if (platform === 'win32') {
    const located = await resolveWindowsCommand('gh', env, execFileFn)
    const ghExe = located.paths.find((candidate) => candidate.toLowerCase().endsWith('.exe'))
    if (ghExe) {
      const wrapped = await tryVersion(ghExe, ['copilot', '--', '--version'], env, execFileFn)
      if (wrapped.ok) {
        return {
          kind: 'gh-wrapped',
          command: ghExe,
          prefixArgs: ['copilot', '--'],
          resolvedPath: ghExe,
          version: wrapped.version,
          error: null,
        }
      }
      attempts.push(`${ghExe} copilot -- --version: ${describeError(wrapped.error)}`)
    } else if (located.error) attempts.push(`where.exe gh: ${describeError(located.error)}`)
  } else {
    const gh = await findExecutable('gh', env)
    if (gh) {
      const wrapped = await tryVersion(gh, ['copilot', '--', '--version'], env, execFileFn)
      if (wrapped.ok) {
        return { kind: 'gh-wrapped', command: gh, prefixArgs: ['copilot', '--'], resolvedPath: gh, version: wrapped.version, error: null }
      }
      attempts.push(`${gh} copilot -- --version: ${describeError(wrapped.error)}`)
    }
  }

  return {
    kind: 'direct',
    command: 'copilot',
    prefixArgs: [],
    resolvedPath: null,
    version: null,
    error: [
      'The Copilot CLI was not found as a directly executable binary or a verifiable npm installation.',
      platform === 'win32'
        ? 'Install it with `winget install GitHub.Copilot`, repair the npm installation, or use the Install action in this app.'
        : 'Install it with `npm install -g @github/copilot` (or your package manager), make sure your shell finds it, then retry.',
      ...attempts,
    ].join('\n'),
  }
}
