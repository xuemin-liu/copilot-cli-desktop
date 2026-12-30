import type { BigIntStats } from 'node:fs'
import { lstat, mkdir, rmdir } from 'node:fs/promises'
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path'
import { profilePathKey } from './desktop-config.js'
import { isLocalFilesystemPath } from './external-targets.js'
import type { GitRunner } from './git-runner.js'
import { samePath } from './host-path.js'
import { realPathNative } from './real-path.js'
import { cloneRepository, HOST_CLONE_WORDING, type CloneWording } from './workspace-clone-git.js'
import { CloneProblem, parseCloneSource, type ClonePhase } from './workspace-clone-source.js'

export type CloneResult =
  | { status: 'added'; notice: string | null }
  | { status: 'cancelled' }
  | { status: 'failed'; message: string }

export interface CloneHost {
  pickParent(): Promise<string | null>
  confirm(address: string, target: string): Promise<boolean>
  git(): Promise<Pick<GitRunner, 'run'> | null>
  progress(phase: ClonePhase, percent?: number): void
  /** Recheck the caller, shutdown and workspace capacity using live state, not a snapshot from the picker. */
  check(target?: string): void
  projectPaths(): string[]
  register(target: string): Promise<void>
  /** Only a clone that runs somewhere else, such as in a WSL distribution, names other places to look. */
  wording?: CloneWording
}

const DUPLICATE = 'That folder is already a workspace. Choose another name or remove the old workspace first.'

function checkPath(path: string, problem: string): void {
  if (!isAbsolute(path) || !isLocalFilesystemPath(path) || path.includes(delimiter)
    || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(path)) throw new CloneProblem(problem)
}

async function directory(changed: string, path: string, expected?: BigIntStats): Promise<BigIntStats> {
  const stats = await lstat(path, { bigint: true })
  if (!stats.isDirectory() || !samePath(await realPathNative(path), path)
    || (expected && (stats.dev !== expected.dev || stats.ino !== expected.ino))) throw new CloneProblem(changed)
  return stats
}

async function ensureMissing(path: string, exists: string): Promise<void> {
  try { await lstat(path) }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return
    throw new CloneProblem('Could not check the destination. Choose a different parent folder.')
  }
  throw new CloneProblem(exists)
}

/** A profile can refer to a missing folder through an alias of the parent. Do not restore its saved tabs. */
async function checkAliases(paths: string[], target: string): Promise<void> {
  const key = profilePathKey(target)
  await Promise.all(paths.filter(path => isLocalFilesystemPath(path)).map(async path => {
    const actual = await realPathNative(path).catch(() => null)
    const parent = actual ? null : await realPathNative(dirname(path)).catch(() => null)
    const canonical = actual ?? (parent ? join(parent, basename(path)) : path)
    if (profilePathKey(canonical) === key) throw new CloneProblem(DUPLICATE)
  }))
}

/** The native folder picker has no signal. On teardown drop its result without holding up quit. */
export async function dialogResult<T>(choice: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort!: () => void
  const cancelled = new Promise<never>((_, reject) => { abort = () => reject(signal.reason) })
  signal.addEventListener('abort', abort, { once: true })
  if (signal.aborted) abort()
  try { return await Promise.race([choice, cancelled]) }
  finally { signal.removeEventListener('abort', abort) }
}

export async function cloneWorkspace(input: unknown, folder: unknown, host: CloneHost, signal: AbortSignal): Promise<CloneResult> {
  let created: string | undefined
  let identity: BigIntStats | undefined
  let verified = false
  let registering = false
  const wording = host.wording ?? HOST_CLONE_WORDING
  try {
    const source = parseCloneSource(input, folder)
    signal.throwIfAborted()
    host.check()
    const selected = await dialogResult(host.pickParent(), signal)
    if (!selected) return { status: 'cancelled' }
    checkPath(selected, wording.local)
    const parent = await realPathNative(selected)
    checkPath(parent, wording.local)
    const parentId = await directory(wording.changed, parent)
    const target = join(parent, source.folder)
    const check = () => {
      signal.throwIfAborted()
      host.check(target)
      if (host.projectPaths().some(path => profilePathKey(path) === profilePathKey(target))) throw new CloneProblem(DUPLICATE)
    }
    const ready = async () => {
      check()
      await checkAliases(host.projectPaths(), target)
      await ensureMissing(target, wording.exists)
      await directory(wording.changed, parent, parentId)
      check()
    }
    await ready()
    if (!await dialogResult(host.confirm(source.address, target), signal)) return { status: 'cancelled' }
    check()
    host.progress('checking')
    const runner = await host.git()
    if (!runner) throw new CloneProblem(wording.noGit)
    await ready()
    try { await mkdir(target, { mode: 0o700 }) }
    catch (error) {
      throw new CloneProblem((error as NodeJS.ErrnoException).code === 'EEXIST' ? wording.exists : 'Could not create the folder. Check the parent folder and permissions.')
    }
    created = target
    identity = await directory(wording.changed, target)
    const checkTarget = async () => {
      await directory(wording.changed, parent, parentId)
      await directory(wording.changed, target, identity)
      check()
    }
    const { lfs } = await cloneRepository({ runner, source, target, signal, progress: host.progress, checkTarget, wording })
    signal.throwIfAborted()
    verified = true
    await checkAliases(host.projectPaths(), target)
    await checkTarget()
    // No await between the final live checks and adding this new profile.
    check()
    host.progress('adding')
    registering = true
    await host.register(target)
    return {
      status: 'added',
      notice: lfs === false ? null : (lfs ? source.folder + ' uses Git LFS.' : 'Desktop could not check all Git LFS attributes in ' + source.folder + '.')
        + ' LFS files are left as pointers. After reviewing the repository, use git lfs pull if you need their contents.',
    }
  } catch (error) {
    if (verified) {
      const detail = registering ? 'Desktop could not finish saving the workspace. Check the workspace list.' : 'No workspace was added.'
      return { status: 'failed', message: 'Clone completed at ' + created + '. ' + detail + ' ' + wording.open }
    }
    let location = ''
    if (created) {
      // Only the empty directory that we exclusively created is eligible. Git and the user own any contents.
      if (identity?.ino) {
        try { await directory(wording.changed, created, identity); await rmdir(created) } catch { /* A partial clone must stay on disk. */ }
      }
      const remains = await lstat(created).then(() => true, e => (e as NodeJS.ErrnoException).code !== 'ENOENT')
      if (remains) location = ' Check for partial files at ' + created + '. No workspace was added.'
    }
    if (signal.aborted && !location) return { status: 'cancelled' }
    const message = signal.aborted ? 'Clone cancelled.' : error instanceof CloneProblem ? error.message : 'Could not complete the clone. Check the destination and Git installation.'
    return { status: 'failed', message: message + location }
  }
}
