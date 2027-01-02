import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { antigravityConversation, antigravityFiles } from './conversation-antigravity.js'
import type { ConversationProjection } from './conversation-records.js'
import { projectConversation } from './conversation-turns.js'
import type { ConversationView } from './conversation-view.js'
import { isForkSessionId } from './copilot-rpc.js'
import { SessionBindingReader } from './session-binding.js'
import { storedSessionCwd } from './session-catalog.js'
import type { SessionCli } from './session-cli.js'
import { copilotSessionRoot } from './session-fork.js'
import { SessionHistoryValidationError, visitSessionHistoryLines } from './session-history.js'
import { matchesWorkspace, transferLog } from './session-transfer.js'
import { readRegularFile, readSlice } from './session-transfer-file.js'
import { checkSourceOwner, nativeRecord } from './switch-history.js'

interface Source {
  cli: SessionCli
  id: string
  cwd: string
  env: NodeJS.ProcessEnv
  pid: number
  /** External clients need fresh ownership checks even for an unchanged, previously verified answer. */
  verifyEveryRead?: boolean
}

interface Log {
  path: string
  file: string
  size: number
  offset: number
  records: number
  anchor: string
  projection: ConversationProjection
}

async function fileStamp(path: string, optional = false) {
  const info = await lstat(path).catch(error => {
    if (optional && error.code === 'ENOENT') return null
    throw error
  })
  if (!info) return null
  if (!info.isFile()) throw new Error('Invalid conversation file')
  return { file: [info.dev, info.ino, info.birthtimeMs].join('/'), size: info.size, mtime: info.mtimeMs, ctime: info.ctimeMs }
}

async function logStamp(path: string, copilot: boolean) {
  const info = await fileStamp(path)
  if (!info) throw new Error('Missing conversation file')
  const workspace = copilot ? await fileStamp(join(dirname(path), 'workspace.yaml'), true) : null
  if (workspace && workspace.size > 64 * 1024) throw new Error('Invalid workspace')
  return { ...info, workspace: JSON.stringify(workspace), stamp: JSON.stringify([path, info, workspace]) }
}

// A truncated and regrown log can keep both its identity and timestamps.
// Sample the complete prefix for appends and the observed size (including
// any partial record) for cached views. Large logs can change between samples.
async function anchor(path: string, end: number, windowSize = 4096): Promise<string> {
  return readRegularFile(path, async file => {
    const hash = createHash('sha256')
    if (end <= 2 * windowSize) {
      hash.update(await readSlice(file, 0, end))
    } else {
      hash.update(await readSlice(file, 0, windowSize))
      hash.update(await readSlice(file, end - windowSize, windowSize))
    }
    return hash.digest('hex')
  })
}

/** One reader per live launch and native ID. The caller serializes reads and
 * drops the reader on a session change. Never publish a half-updated cursor. */
export class ConversationReader {
  private log: Log | undefined
  private saved: { stamp: string; digest: string | undefined; view: ConversationView; checked: number } | undefined
  private binding: SessionBindingReader | undefined
  private pending: Promise<ConversationView> | undefined
  private resolved = 0

  constructor(readonly source: Source) {}

  private async owner(): Promise<void> {
    const { cli, id, pid, env } = this.source
    if (cli !== 'copilot') return checkSourceOwner(this.source, this.source)
    this.binding ??= new SessionBindingReader(copilotSessionRoot(env), pid)
    // Revalidate the pinned process and locks on every read. As in the
    // activity monitor, let the reader reuse its bounded directory inventory.
    const proof = await this.binding.read(id, undefined, this.source.verifyEveryRead)
    if (proof.kind !== 'bound' || proof.sessionId !== id || proof.retained || !proof.deliveryReady) {
      throw new Error('Unverified session')
    }
  }

  read(): Promise<ConversationView> {
    // A WSL caller can time out while the worker is still reading.
    return this.pending ??= this.readSnapshot().finally(() => { this.pending = undefined })
  }

  private async readSnapshot(): Promise<ConversationView> {
    const { cli, id, pid, cwd, env } = this.source
    if (!isForkSessionId(id) || !Number.isSafeInteger(pid) || pid <= 1) return { kind: 'unverified' }
    try {
      if (cli === 'antigravity') {
        const files = await antigravityFiles(id, env)
        return await this.snapshot(files.stamp, () => antigravityConversation(id, cwd, files),
          async () => (await antigravityFiles(id, env)).stamp === files.stamp)
      }
      const path = this.log && Date.now() - this.resolved < 30_000 ? this.log.path : await transferLog(cli, id, env)
      if (!path) return { kind: 'waiting' }
      if (path !== this.log?.path || Date.now() - this.resolved >= 30_000) this.resolved = Date.now()
      const before = await logStamp(path, cli === 'copilot')
      if (before.size > 128 * 1024 * 1024) throw new RangeError()
      return await this.snapshot(before.stamp, async () => {
        let log = this.log
        if (!log || path !== log.path || log.file !== before.file || before.size <= log.size || await anchor(path, log.offset) !== log.anchor) {
          log = { path, file: before.file, offset: 0, size: 0, anchor: '', records: 0, projection: projectConversation(cli, id) }
        }
        const next = log
        const { completeBytes, size } = await visitSessionHistoryLines(path, line => {
          if (++next.records > 100_000) throw new RangeError()
          next.projection.append(nativeRecord(line))
        }, { allowEmpty: true, allowPartial: true, offset: log.offset })
        if (size < before.size) throw new Error('Conversation changed')
        const folder = cli === 'copilot' ? await storedSessionCwd(copilotSessionRoot(env), id) : log.projection.cwd
        if (completeBytes && !await matchesWorkspace(folder, cwd)) throw new Error('Workspace changed')
        this.log = { ...log, offset: completeBytes, size, anchor: await anchor(path, completeBytes) }
        return completeBytes ? log.projection.snapshot() : { kind: 'waiting' }
      }, async () => {
        const after = await logStamp(path, cli === 'copilot')
        if (after.stamp === before.stamp) return !this.log || this.log.size === after.size
        // Keep the complete prefix for a concurrent append. The projection
        // may include more than before.size, so never cache it under that stamp.
        const growing = this.log && after.file === before.file && after.workspace === before.workspace
          && after.size > before.size && after.size >= this.log.size
          && await anchor(path, this.log.offset) === this.log.anchor
        return growing ? 'growing' : false
      }, () => anchor(path, before.size, 32 * 1024))
    } catch (error) {
      this.log = this.saved = undefined
      if (error instanceof RangeError || error instanceof SessionHistoryValidationError) return { kind: 'limit' }
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && cli !== 'antigravity') return { kind: 'waiting' }
      return { kind: 'unsupported' }
    }
  }

  private async snapshot(
    stamp: string,
    project: () => Promise<ConversationView>,
    stable: () => Promise<boolean | 'growing'>,
    sample?: () => Promise<string>,
  ): Promise<ConversationView> {
    // Handle probes can launch a utility process on Windows. Only a previously
    // verified, unchanged view may bypass the probe during this interval.
    const handleProbe = this.source.cli === 'codex' || this.source.cli === 'antigravity'
    const previous = this.saved?.stamp === stamp ? this.saved : undefined
    if (!this.source.verifyEveryRead && handleProbe && previous && Date.now() - previous.checked < 15_000 && previous.digest === await sample?.()) {
      return previous.view
    }
    try { await this.owner() } catch {
      this.log = this.saved = undefined
      return { kind: 'unverified' }
    }
    // Bracket projection so a rewrite during the read cannot pair the old
    // view with the new content's digest. Limit views have no append cursor.
    const digest = await sample?.()
    const cached = previous?.digest === digest ? previous : undefined
    const view = cached?.view ?? await project()
    if (!cached || this.source.verifyEveryRead) await this.owner()
    const state = await stable()
    if (!state || (!cached && digest !== await sample?.())) throw new Error('Conversation changed')
    if (view.kind === 'limit') this.log = undefined
    this.saved = state === 'growing' ? undefined : { stamp, digest, view, checked: Date.now() }
    return view
  }
}
