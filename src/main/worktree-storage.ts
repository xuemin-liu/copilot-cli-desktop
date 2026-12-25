import { isUtf8 } from 'node:buffer'
import { constants, type BigIntStats } from 'node:fs'
import { plainFs } from './plain-fs.js'
import { dirname, isAbsolute, join, normalize } from 'node:path'
import { isLocalFilesystemPath } from './external-targets.js'
import { gitSucceeded, type GitRunner } from './git-runner.js'
import type { WorktreeStorageReport } from './git-types.js'
import { inspectWindowsPath, WIN_IO_REPARSE_TAG_MOUNT_POINT, WIN_IO_REPARSE_TAG_SYMLINK } from './windows-reparse.js'

// Electron's patched fs opens .asar files as directories and can hold them locked after the scan.
const { lstat, open, opendir } = plainFs.promises
const TAG = Buffer.from('Signature: 8a477f597d28d172789f06886806bc55')
const INSTALL_MARKERS = ['.package-lock.json', '.modules.yaml', '.yarn-integrity', '.yarn-state.yml']
const MAX_FOLDERS = 256
const MAX_DEPTH = 64
const MAX_ENTRIES = 250_000
const fold = (name: string): string => name.normalize('NFC').toUpperCase()
const changed = (): Error => new Error('Storage inspection incomplete. The checkout changed or could not be verified.')

function isLink(path: string, stat: BigIntStats): boolean {
  if (process.platform !== 'win32') return stat.isSymbolicLink()
  const info = inspectWindowsPath(path)
  if (!info) throw changed()
  if (!info.isReparsePoint) return stat.isSymbolicLink()
  if (info.reparseTag !== WIN_IO_REPARSE_TAG_MOUNT_POINT && info.reparseTag !== WIN_IO_REPARSE_TAG_SYMLINK) throw changed()
  return true
}

function stamp(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size].join(':')
}

async function directory(path: string): Promise<BigIntStats> {
  const stat = await lstat(path, { bigint: true })
  if (isLink(path, stat) || !stat.isDirectory() || !stat.ino) throw changed()
  return stat
}

/** Check the spelling Git listed, before registration checks resolve it through realpath. */
export async function storageRoot(path: string): Promise<string> {
  if (!isAbsolute(path) || !isLocalFilesystemPath(path) || normalize(path) !== path || path.includes('\uFFFD')) throw changed()
  const parts = []
  for (let folder = path; dirname(folder) !== folder; folder = dirname(folder)) parts.unshift(folder)
  for (const folder of parts) await directory(folder)
  const pointer = join(path, '.git')
  const stat = await lstat(pointer, { bigint: true })
  if (!stat.isFile() || isLink(pointer, stat)) throw changed()
  return stamp(await directory(path)) + '/' + stamp(stat)
}

async function file(path: string): Promise<BigIntStats | null> {
  const stat = await lstat(path, { bigint: true }).catch(error => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (stat && (!stat.isFile() || !stat.ino || isLink(path, stat))) throw changed()
  return stat
}

export async function storageIndex(gitDir: string): Promise<string> {
  const index = await file(join(gitDir, 'index'))
  if (!index || await file(join(gitDir, 'index.lock'))) throw changed()
  return stamp(index)
}

async function evidence(root: string, name: string): Promise<{ kind: 'dependencies' | 'tagged'; identity: string } | null> {
  const folder = join(root, name)
  if (name === 'node_modules') {
    const manifest = await file(join(root, 'package.json'))
    if (manifest?.size) {
      for (const marker of INSTALL_MARKERS) {
        const install = await file(join(folder, marker))
        if (install?.size) return { kind: 'dependencies', identity: stamp(manifest) + marker + stamp(install) }
      }
    }
    return null
  }
  const path = join(folder, 'CACHEDIR.TAG')
  const tag = await file(path)
  if (!tag || tag.size < TAG.length) return null
  const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (stamp(await handle.stat({ bigint: true })) !== stamp(tag)) throw changed()
    const buffer = Buffer.alloc(TAG.length)
    const { bytesRead } = await handle.read(buffer, 0, TAG.length, 0)
    return bytesRead === TAG.length && buffer.equals(TAG) ? { kind: 'tagged', identity: stamp(tag) } : null
  } finally {
    await handle.close()
  }
}

/** Literal pathspecs are unsupported by check-ignore. Send only ./-prefixed direct children, NUL-delimited. */
async function gitScope(runner: GitRunner, cwd: string, names: string[], signal: AbortSignal) {
  const read = async (args: string[], stdin?: string): Promise<string[]> => {
    const result = await runner.run({ args, cwd, stdin, signal, maxStdoutBytes: 8 * 1024 * 1024 })
    const noMatches = stdin !== undefined && result.exitCode === 1 && !result.stdout.length
      && !result.cancelled && !result.timedOut && !result.stdoutTruncated
    if ((!gitSucceeded(result) && !noMatches) || result.stderr || !isUtf8(result.stdout)) throw changed()
    if (!result.stdout.length) return []
    if (result.stdout.at(-1) !== 0) throw changed()
    return result.stdout.toString('utf8', 0, result.stdout.length - 1).split('\0')
  }
  // No path filter: literal, case-sensitive lookups can miss aliases even on case-insensitive filesystems.
  const tracked = new Set((await read(['ls-tree', '--name-only', '-z', 'HEAD'])).map(fold))
  for (const path of await read(['ls-files', '--cached', '-z'])) tracked.add(fold(path.split('/', 1)[0]!))
  const ignored = new Set(await read(['--no-literal-pathspecs', 'check-ignore', '--no-index', '--stdin', '-z'],
    // A trailing slash can match a child's own .gitignore ("*") even though its parent is not ignored.
    names.map(name => './' + name + '\0').join('')))
  return (name: string): string | null => tracked.has(fold(name)) ? 'Tracked in HEAD or the index.'
    : !ignored.has('./' + name) ? 'The directory itself is not Git-ignored.' : null
}

class NestedRepository extends Error {}

/** Estimate logical file sizes only. No aggregate: even distinct candidates can share file data. */
export async function inspectStorage(runner: GitRunner, root: string, signal: AbortSignal, limit = MAX_ENTRIES): Promise<WorktreeStorageReport> {
  const report: WorktreeStorageReport = { candidates: [], excluded: [], incomplete: false }
  const exclude = (path: string, reason: string): void => { report.excluded.push({ path, reason }) }
  const rootStat = await directory(root)
  let remaining = limit
  const consume = (name: string): void => {
    signal.throwIfAborted()
    if (--remaining < 0 || /[\\\u0000-\u001f\u007f\uFFFD]/.test(name)) throw changed()
  }
  const folders = new Map<string, string>()
  for await (const entry of await opendir(root)) {
    consume(entry.name)
    if (fold(entry.name) === '.GIT' || entry.isFile()) continue
    if (folders.size + report.excluded.length >= MAX_FOLDERS) { report.incomplete = true; break }
    const path = join(root, entry.name)
    try {
      const stat = await lstat(path, { bigint: true })
      if (isLink(path, stat) || !stat.isDirectory() || stat.dev !== rootStat.dev || !stat.ino) {
        exclude(entry.name, 'Link, mount or special entry.')
      } else folders.set(entry.name, stamp(stat))
    } catch {
      report.incomplete = true
      exclude(entry.name, 'Could not verify this folder.')
    }
  }
  if (!folders.size) return report
  const scope = await gitScope(runner, root, [...folders.keys()], signal)
  const verified = new Map<string, string>()
  for (const [name, identity] of folders) {
    signal.throwIfAborted()
    if (remaining <= 0) { report.incomplete = true; break }
    const reason = scope(name)
    if (reason) { exclude(name, reason); continue }
    const folder = join(root, name)
    try {
      if (identity !== stamp(await directory(folder))) throw changed()
      const proof = await evidence(root, name)
      if (!proof) {
        exclude(name, name === 'node_modules' ? 'Missing package.json or local install marker.' : 'No valid CACHEDIR.TAG.')
        continue
      }
      const candidate = { path: name, kind: proof.kind, bytes: 0, hardLinkedBytes: 0, skippedLinks: 0 }
      const seen = new Set<bigint>()
      const walk = async (path: string, expected: string, depth: number): Promise<void> => {
        signal.throwIfAborted()
        if (depth > MAX_DEPTH || stamp(await directory(path)) !== expected) throw changed()
        let head = false, objects = false
        for await (const entry of await opendir(path)) {
          consume(entry.name)
          const key = fold(entry.name)
          if (key === 'HEAD') head = true
          if (key === 'OBJECTS') objects = true
          if (key === '.GIT' || (head && objects)) throw new NestedRepository()
          const child = join(path, entry.name)
          const stat = await lstat(child, { bigint: true })
          if (isLink(child, stat)) { candidate.skippedLinks++; continue }
          if (stat.dev !== rootStat.dev || !stat.ino) throw changed()
          if (stat.isDirectory()) await walk(child, stamp(stat), depth + 1)
          else if (!stat.isFile()) throw changed()
          else if (!seen.has(stat.ino)) {
            seen.add(stat.ino)
            candidate.bytes += Number(stat.size)
            if (!Number.isSafeInteger(candidate.bytes)) throw changed()
            if (stat.nlink > 1n) candidate.hardLinkedBytes += Number(stat.size)
          }
        }
        if (stamp(await directory(path)) !== expected) throw changed()
      }
      await walk(folder, identity, 0)
      verified.set(name, proof.identity)
      report.candidates.push(candidate)
    } catch (error) {
      signal.throwIfAborted()
      if (error instanceof NestedRepository) exclude(name, 'Contains a nested repository.')
      else {
        report.incomplete = true
        exclude(name, 'Changed, unreadable, unsupported or over the scan limit.')
      }
    }
  }
  if (verified.size) {
    const finalScope = await gitScope(runner, root, [...verified.keys()], signal)
    for (const [name, proof] of verified) {
      signal.throwIfAborted()
      if (finalScope(name) || stamp(await directory(join(root, name))) !== folders.get(name)
        || (await evidence(root, name))?.identity !== proof) throw changed()
    }
  }
  if (stamp(await directory(root)) !== stamp(rootStat)) throw changed()
  return report
}
