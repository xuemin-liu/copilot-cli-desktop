import { isUtf8 } from 'node:buffer'
import { createHash } from 'node:crypto'
import { constants, type BigIntStats } from 'node:fs'
import { plainFs } from './plain-fs.js'
import { dirname, isAbsolute, join, normalize } from 'node:path'
import { isLocalFilesystemPath } from './external-targets.js'
import { parseWorktrees } from './git-parse.js'
import { gitSucceeded, type GitRunner } from './git-runner.js'
import type { GitWorktreeView, WorktreeStorageReport } from './git-types.js'
import { isSameOrInside, samePath } from './host-path.js'
import { safeRepoSegments } from './git-untracked.js'
import { formatReviewText } from './git-review-format.js'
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
  return [stat.dev, stat.ino, stat.birthtimeNs, stat.ctimeNs, stat.mtimeNs, stat.size, stat.mode, stat.nlink].join(':')
}

async function directory(path: string): Promise<BigIntStats> {
  const stat = await lstat(path, { bigint: true })
  if (isLink(path, stat) || !stat.isDirectory() || !stat.ino) throw changed()
  return stat
}

/** Read all registrations, including prunable entries beyond the panel's display limit. Storage
 * eligibility does not depend on merge status. A missing .git pointer can hide a nested checkout. */
export async function storageCheckout(runner: Pick<GitRunner, 'run'>, cwd: string, path: string, signal: AbortSignal) {
  const list = (args: string[]) => runner.run({ cwd, args: ['worktree', 'list', '--porcelain', ...args], signal, timeoutMs: 15_000 })
  let result = await list(['-z'])
  // Git 2.30–2.35 supports the panel's line-based listing. Keep that preview available,
  // but never authorize moves from records whose path boundaries may be ambiguous.
  const legacy = result.exitCode === 129 && !result.cancelled && !result.timedOut && !result.stdoutTruncated
  if (legacy) {
    signal.throwIfAborted()
    result = await list([])
  }
  const output = result.stdout.toString('utf8')
  if (!gitSucceeded(result) || result.stderr || !isUtf8(result.stdout) || (!legacy && !output.endsWith('\0\0'))) throw changed()
  const records = legacy
    ? output.trimEnd().split(/\r?\n\r?\n/).map(block => block.replace(/\r?\n/g, '\0'))
    : output.slice(0, -2).split('\0\0')
  let view: GitWorktreeView | undefined, overlap = false
  for (const [index, record] of records.entries()) {
    const root = record.slice(9).split('\0', 1)[0]!
    if (!record.startsWith('worktree ') || !isAbsolute(root)) throw changed()
    if (!samePath(root, path)) {
      if (isSameOrInside(path, root) || isSameOrInside(root, path)) overlap = true
      continue
    }
    if (view || /[\r\n]/.test(record)) throw changed()
    const entries = parseWorktrees(record.replaceAll('\0', '\n'))
    if (entries.length !== 1) throw changed()
    view = { ...entries[0]!, main: index === 0, current: samePath(root, cwd), merged: null }
  }
  return { view, overlap, legacy }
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
  const head = await file(join(gitDir, 'HEAD'))
  const pointer = await file(join(gitDir, 'gitdir'))
  const common = await file(join(gitDir, 'commondir'))
  if (!index || !head || !pointer || !common || await file(join(gitDir, 'index.lock'))
    || await file(join(gitDir, 'HEAD.lock')) || await file(join(gitDir, 'locked'))) throw changed()
  return [index, head, pointer, common].map(stamp).join('/')
}

async function evidence(root: string, name: string): Promise<{ kind: 'dependencies' | 'tagged'; identity: string } | null> {
  const folder = join(root, name)
  if (fold(name) === 'NODE_MODULES') {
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
  // These three read-only queries are independent. Drain all three, including on cancellation,
  // before allowing checkout removal. Literal path filters can miss case and short-name aliases.
  const [head, index, matches] = await Promise.allSettled([
    read(['ls-tree', '--name-only', '-z', 'HEAD']),
    read(['ls-files', '--cached', '-z']),
    // A trailing slash can match a child's own .gitignore ("*") even though its parent is not ignored.
    read(['--no-literal-pathspecs', 'check-ignore', '--no-index', '--stdin', '-z'], names.map(name => './' + name + '\0').join('')),
  ])
  signal.throwIfAborted()
  if (head.status === 'rejected' || index.status === 'rejected' || matches.status === 'rejected') throw changed()
  const tracked = new Set(head.value.map(fold))
  for (const path of index.value) tracked.add(fold(path.split('/', 1)[0]!))
  const ignored = new Set(matches.value)
  return (name: string): string | null => {
    // Git can index an 8.3 path even when readdir returns only the long name.
    if (process.platform === 'win32') {
      const info = inspectWindowsPath(join(cwd, name))
      if (!info || info.isReparsePoint) throw changed()
      if (info.shortName && tracked.has(fold(info.shortName))) return 'Short name tracked in HEAD or the index.'
    }
    return tracked.has(fold(name)) ? 'Tracked in HEAD or the index.'
      : !ignored.has('./' + name) ? 'The directory itself is not Git-ignored.' : null
  }
}

class NestedRepository extends Error {}

/** Main-process only. Never accept a path, fingerprint or file ID from a cleanup request. */
export interface CacheProof {
  path: string
  bytes: number
  root: string
  evidence: string
  tree: string
}

export async function checkCacheRoots(runner: GitRunner, root: string, items: CacheProof[], signal: AbortSignal): Promise<void> {
  const scope = await gitScope(runner, root, items.map(item => item.path), signal)
  for (const item of items) {
    signal.throwIfAborted()
    if (scope(item.path) || stamp(await directory(join(root, item.path))) !== item.root
      || (await evidence(root, item.path))?.identity !== item.evidence) throw changed()
  }
}

export function safeStorageName(name: string): boolean {
  return name.length <= 255 && !/[/*?|"<>]/.test(name) && !!safeRepoSegments(name) && formatReviewText(name) === name
    && !/[\uFFFD\ud800-\udfff]/u.test(name) && !/^(?:conin\$|conout\$|(?:com|lpt)[0¹²³])(?:\.|$)/i.test(name)
}

/** Estimate logical file sizes only. No aggregate: even distinct candidates can share file data. */
export async function inspectStorage(runner: GitRunner, root: string, signal: AbortSignal, limit = MAX_ENTRIES,
  proofs?: Map<string, CacheProof>): Promise<WorktreeStorageReport> {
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
  const verified: CacheProof[] = []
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
        exclude(name, fold(name) === 'NODE_MODULES' ? 'Missing package.json or local install marker.' : 'No valid CACHEDIR.TAG.')
        continue
      }
      const candidate: WorktreeStorageReport['candidates'][number] = { path: name, kind: proof.kind, bytes: 0, hardLinkedBytes: 0, skippedLinks: 0 }
      const seen = new Set<bigint>()
      const links = new Map<bigint, bigint>()
      const hash = createHash('sha256')
      let unsafe = !safeStorageName(name) || /^\.env(?:\.|$)/i.test(name) || fold(name) === 'RESTORE.JSONL'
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
          // A changed name, type, inode, link count or timestamp invalidates the entire selection.
          // Walk order changes also invalidate a snapshot. Only the final digest is retained.
          if (proofs) {
            if (!safeStorageName(entry.name) || /^\.env(?:\.|$)/i.test(entry.name)) unsafe = true
            hash.update(JSON.stringify([child.slice(folder.length), stamp(stat)]))
            if (stat.isFile() && stat.nlink !== 1n) links.set(stat.ino, (links.get(stat.ino) ?? stat.nlink) - 1n)
          }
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
      const item = { path: name, bytes: candidate.bytes, root: identity, evidence: proof.identity, tree: hash.digest('hex') }
      verified.push(item)
      if (proofs) {
        if (candidate.skippedLinks) candidate.readOnlyReason = 'Contains links or junctions. Linked installs such as pnpm stay read-only.'
        else if (unsafe) candidate.readOnlyReason = 'Contains a private environment file or an ambiguous name.'
        else if ([...links.values()].some(count => count !== 0n)) candidate.readOnlyReason = 'A hard link may share data outside this folder.'
        else proofs.set(name, item)
      }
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
  if (verified.length) await checkCacheRoots(runner, root, verified, signal)
  if (stamp(await directory(root)) !== stamp(rootStat)) throw changed()
  return report
}
