import { randomUUID } from 'node:crypto'
import { basename, dirname, join, parse, relative } from 'node:path'
import { CACHE_RECOVERY_NAME } from './git-discovery.js'
import type { GitOperationResult, WorktreeStorageReport } from './git-types.js'
import { plainFs } from './plain-fs.js'
import { inspectWindowsPath } from './windows-reparse.js'
import type { PinnedFolder } from './windows-cache-recovery.js'
import { safeStorageName, type CacheProof } from './worktree-storage.js'

type Windows = typeof import('./windows-cache-recovery.js')
const { lstat, open, opendir, readdir, unlink } = plainFs.promises
const manifest = 'restore.jsonl'
const placement = 'Recovery needs a sibling folder outside any enclosing repository and away from the drive root.'
const unsupported = 'Moving caches requires a verified local Windows x64 NTFS worktree. This report is read-only.'
const changed = () => new Error('The checkout changed or could not be verified. Inspect storage again.')
const limit = 250_000

export interface CacheSite {
  root: string
  gitDir: string
  checkout: string
  branch: string | null
}

export interface CacheBatch {
  site: CacheSite
  items: CacheProof[]
  folder: string
}

export function recoveryFolder(root: string): string {
  return join(dirname(root), 'Desktop cache recovery-' + randomUUID())
}

async function windows(): Promise<Windows> {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new Error(unsupported)
  return import('./windows-cache-recovery.js').catch(() => { throw new Error(unsupported) })
}

/** Also refuse a linked checkout nested inside another checkout. A sibling there could be staged
 * or removed along with the enclosing repository. A plain multi-repository workspace is fine. */
function checkPlacement(root: string): void {
  const drive = parse(root).root
  if (!/^[a-z]:\\$/i.test(drive) || dirname(root) === drive || !relative(drive, root).split('\\').every(safeStorageName)) {
    throw new Error(placement)
  }
  for (let path = dirname(root); ; path = dirname(path)) {
    const has = (name: string) => !!plainFs.lstatSync(join(path, name), { throwIfNoEntry: false })
    if (has('.git') || (has('HEAD') && has('objects')) || CACHE_RECOVERY_NAME.test(basename(path))) throw new Error(placement)
    if (path === drive) break
  }
}

function pinParents(win: Windows, root: string, pins: Array<{ close(): void }>): void {
  const parents: string[] = []
  for (let path = dirname(root); dirname(path) !== path; path = dirname(path)) parents.unshift(path)
  for (const path of parents) pins.push(win.pinFolder(path, 'ancestor'))
  checkPlacement(root)
}

/** Only the header is needed. Never trust sibling names, follow links or expose paths from a manifest. */
async function previousFolders(win: Windows, site: CacheSite, signal: AbortSignal): Promise<string[]> {
  const found: string[] = []
  let remaining = 1_024
  for await (const entry of await opendir(dirname(site.root))) {
    signal.throwIfAborted()
    if (--remaining < 0 || found.length >= 10) break
    if (!entry.isDirectory() || !CACHE_RECOVERY_NAME.test(entry.name)) continue
    const folder = join(dirname(site.root), entry.name)
    let pin: PinnedFolder | undefined
    try {
      pin = win.pinFolder(folder, 'destination')
      const path = join(folder, manifest)
      const info = inspectWindowsPath(path)
      if (!info || info.isReparsePoint || info.isDirectory) continue
      const before = await lstat(path, { bigint: true })
      if (!before.isFile() || before.nlink !== 1n || before.size > 64 * 1024) continue
      win.checkCacheFile(path, before.ino)
      const file = await open(path, 'r')
      try {
        const stat = await file.stat({ bigint: true })
        if (stat.dev !== before.dev || stat.ino !== before.ino) continue
        const buffer = Buffer.alloc(32 * 1024)
        const { bytesRead } = await file.read(buffer)
        const header = JSON.parse(buffer.toString('utf8', 0, bytesRead).split('\n', 1)[0]!)
        if (header?.version === 1 && header.checkout === site.checkout && header.root === site.root) found.push(folder)
      } finally { await file.close() }
    } catch { /* An unreadable, unrelated or malformed sibling is never a recovery hint. */ }
    finally { pin?.close() }
  }
  return found
}

export async function describeRecovery(site: CacheSite, report: WorktreeStorageReport, signal: AbortSignal): Promise<void> {
  const pins: PinnedFolder[] = []
  try {
    const win = await windows()
    pinParents(win, site.root, pins)
    const root = win.pinFolder(site.root, 'owned')
    pins.push(root)
    win.verifyVolume(site.root, root)
    report.recoveryFolders = await previousFolders(win, site, signal)
    if (report.incomplete) report.readOnlyReason = 'Inspect again after resolving the incomplete scan.'
    for (const item of report.candidates) {
      if (item.readOnlyReason) continue
      try { win.pinFolder(join(site.root, item.path), 'owned').close() }
      catch { item.readOnlyReason = 'This folder’s identity and owner could not be verified.' }
    }
  } catch (error) {
    signal.throwIfAborted()
    report.readOnlyReason = error instanceof Error && (error.message === placement || error.message === unsupported)
      ? error.message : 'Cannot verify the owner, volume or recovery location. This report is read-only.'
  } finally { for (const pin of pins.reverse()) pin.close() }
}

/** Check other directories too. A shell sitting in src does not itself block renaming a sibling.
 * Never follow an unselected link, and never leave handles on children when moving their parent. */
async function checkActivity(win: Windows, batch: CacheBatch, signal: AbortSignal): Promise<void> {
  const selected = new Set(batch.items.map(item => item.path))
  let budget = limit
  async function walk(path: string, depth: number, inside: boolean): Promise<void> {
    if (depth > 64) throw changed()
    for await (const entry of await opendir(path)) {
      signal.throwIfAborted()
      if (--budget < 0) throw new Error('The worktree is too large to check for active processes.')
      const child = join(path, entry.name)
      const candidate = !depth && selected.has(entry.name)
      if (!candidate && !inside && (entry.isFile() || entry.name.toLowerCase() === '.git')) continue
      if (!safeStorageName(entry.name)) throw changed()
      const info = inspectWindowsPath(child)
      if (!info || (info.isReparsePoint && (inside || candidate))) throw changed()
      if (info.isReparsePoint) continue
      if (!info.isDirectory) {
        if (candidate) throw changed()
        if (inside) win.checkCacheFile(child, (await lstat(child, { bigint: true })).ino)
        continue
      }
      // The root and each selected folder already have their own pins.
      const pin = candidate ? null : win.pinFolder(child, inside ? 'source' : 'probe')
      try { await walk(child, depth + 1, candidate || inside) } finally { pin?.close() }
    }
  }
  await walk(batch.site.root, 0, false)
}

function sharedState({ branch, gitDir }: CacheSite): string {
  const common = dirname(dirname(gitDir))
  const names = ['config', 'packed-refs', 'info/exclude']
  if (branch) names.push('refs/heads/' + branch)
  return names.map(name => {
    if (plainFs.lstatSync(join(common, name + '.lock'), { throwIfNoEntry: false })) throw changed()
    const stat = plainFs.lstatSync(join(common, name), { bigint: true, throwIfNoEntry: false })
    if (!stat) return '-'
    if (!stat.isFile()) throw changed()
    return [stat.dev, stat.ino, stat.ctimeNs, stat.mtimeNs, stat.size].join(':')
  }).join('/')
}

function validateBatch({ site, items, folder }: CacheBatch): void {
  if (dirname(folder) !== dirname(site.root) || !CACHE_RECOVERY_NAME.test(basename(folder))
    || items.length < 1 || items.length > 8 || new Set(items.map(item => item.path.toUpperCase())).size !== items.length) throw changed()
  let bytes = 0
  for (const item of items) {
    bytes += item.bytes
    if (!safeStorageName(item.path) || item.path.toLowerCase() === manifest || item.path.toLowerCase() === '.git'
      || item.bytes < 0 || !Number.isSafeInteger(bytes)) throw changed()
  }
}

export async function checkRecoverySite(batch: CacheBatch): Promise<void> {
  validateBatch(batch)
  const win = await windows()
  const { root } = batch.site
  const pins: PinnedFolder[] = []
  try {
    pinParents(win, root, pins)
    const source = win.pinFolder(root, 'source')
    pins.push(source)
    win.verifyVolume(root, source)
    for (const item of batch.items) win.pinFolder(join(root, item.path), 'source').close()
  } finally { for (const pin of pins.reverse()) pin.close() }
}

type Recovery = NonNullable<GitOperationResult['cacheRecovery']>
export type RecoveryOutcome = { recovery: Recovery; failure?: string }

/** All selected folders must pass together before the first move. No rollback, overwrite, delete or
 * wider retry. Each successful move stays recoverable even if a later move or journal write fails. */
export async function recoverCaches(batch: CacheBatch, signal: AbortSignal,
  revalidate: () => Promise<() => void>): Promise<RecoveryOutcome> {
  validateBatch(batch)
  const win = await windows()
  const { folder, site, items } = batch
  const recovery: Recovery = { folder, moved: [], remaining: items.map(item => item.path), bytes: 0 }
  const held: Array<{ close(): void }> = []
  const hold = <T extends { close(): void }>(resource: T): T => { held.push(resource); return resource }
  const journal = join(folder, manifest)
  let destination: PinnedFolder | undefined, journalId: bigint | undefined
  let journalPin: ReturnType<Windows['createPrivateJournal']> | undefined
  try {
    signal.throwIfAborted()
    pinParents(win, site.root, held)
    // Git for Windows needs to set its cwd here. A DELETE-access pin during that step can
    // silently redirect its cwd. Withhold delete sharing first, then upgrade after Git exits.
    const original = hold(win.pinFolder(site.root, 'owned'))
    win.verifyVolume(site.root, original)
    const metadata = hold(win.monitor(site.gitDir, 'Git metadata'))
    const shared = sharedState(site)
    const sources = items.map(item => ({
      item, pin: hold(win.pinFolder(join(site.root, item.path), 'source')),
      watch: hold(win.monitor(join(site.root, item.path), 'selected cache')),
    }))
    // Opening a newly populated folder can signal its parent on NTFS. Arm the parent watch
    // after pinning, before revalidation. Each selected subtree is also watched recursively.
    let checkout = hold(win.monitor(site.root, 'checkout'))
    const stillIdle = await revalidate()
    await checkActivity(win, batch, signal)
    original.close()
    const tree = hold(win.pinFolder(site.root, 'source'))
    if (tree.device !== original.device || tree.inode !== original.inode) throw changed()
    const check = (): void => {
      signal.throwIfAborted()
      stillIdle()
      checkPlacement(site.root)
      if (sharedState(site) !== shared) throw changed()
      metadata.check()
      checkout.check()
      // A change to a later selection must stop the entire batch before the first move.
      for (let i = recovery.moved.length; i < sources.length; i++) sources[i]!.watch.check()
    }
    check()
    win.createPrivateFolder(folder)
    // Keep a verified identity for withdrawing our empty folder if the DACL check fails.
    destination = hold(win.pinFolder(folder, 'owned'))
    const created = destination
    destination = hold(win.pinFolder(folder, 'destination'))
    created.close()
    win.verifyVolume(folder, destination)
    if (destination.device !== tree.device) throw changed()
    journalPin = win.createPrivateJournal(journal)
    const log = await open(journal, 'r+')
    const record = async (entry: unknown) => { await log.writeFile(JSON.stringify(entry) + '\n'); await log.sync() }
    try {
      journalId = (await log.stat({ bigint: true })).ino
      await record({ version: 1, root: site.root, checkout: site.checkout, planned: items.map(({ path, bytes }) => ({ path, bytes })) })
      for (const { item, pin } of sources) {
        check()
        try { win.moveFolder(pin, destination, item.path) }
        catch (error) { recovery.failed = item.path; throw error }
        recovery.moved.push(item.path)
        recovery.remaining.shift()
        recovery.bytes += item.bytes
        // Our own move signals the root. The other candidate and Git watches stay armed continuously.
        if (recovery.remaining.length) checkout = hold(win.monitor(site.root, 'checkout'))
        await record({ moved: item.path })
      }
    } catch (error) {
      if (recovery.moved.length) await record({ failed: recovery.failed, stopped: recovery.remaining }).catch(() => {})
      throw error
    } finally { await log.close() }
    return { recovery }
  } catch (error) {
    const failure = signal.aborted ? 'Recovery stopped.' : error instanceof Error ? error.message : 'Recovery failed.'
    return { recovery, failure }
  } finally {
    journalPin?.close()
    if (destination && !recovery.moved.length) {
      // Never clean up a folder with unexpected contents, including a move with an uncertain result.
      const names = await readdir(folder).catch(() => [])
      if (journalId && names.length === 1 && names[0] === manifest && (await lstat(journal, { bigint: true }).catch(() => null))?.ino === journalId) {
        await unlink(journal).catch(() => {})
      }
      destination.close()
      try {
        const stat = plainFs.lstatSync(folder, { bigint: true })
        if (stat.isDirectory() && stat.dev === destination.device && stat.ino === destination.inode) plainFs.rmdirSync(folder)
      } catch { /* Leave an uncertain, nonempty or busy recovery folder alone. */ }
    }
    for (const resource of held.reverse()) resource.close()
  }
}
