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

// A truncated and regrown file can keep its inode. Compare the header and
// bytes just before the complete-record cursor before resuming an append.
async function anchor(path: string, offset: number): Promise<string> {
  return readRegularFile(path, async file => {
    const bytes = Math.min(offset, 4096)
    return createHash('sha256').update(await readSlice(file, 0, bytes))
      .update(await readSlice(file, offset - bytes, bytes)).digest('hex')
  })
}

/** One reader per live launch and native ID. The caller serializes reads and
 * drops the reader on a session change. Never publish a half-updated cursor. */
export class ConversationReader {
  private log: Log | undefined
  private saved: { stamp: string; view: ConversationView; checked: number } | undefined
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
    const proof = await this.binding.read(id)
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
        if (after.stamp === before.stamp) return true
        // A long tool call may continually append to the log. Keep a complete
        // prefix when the file and workspace still match, then catch up on the
        // next poll. Never stamp the new bytes as already read.
        return !!this.log && after.file === before.file && after.workspace === before.workspace
          && after.size > before.size && after.size >= this.log.size
          && await anchor(path, this.log.offset) === this.log.anchor
      })
    } catch (error) {
      this.log = this.saved = undefined
      if (error instanceof RangeError || error instanceof SessionHistoryValidationError) return { kind: 'limit' }
      if ((error as NodeJS.ErrnoException).code === 'ENOENT' && cli !== 'antigravity') return { kind: 'waiting' }
      return { kind: 'unsupported' }
    }
  }

  private async snapshot(stamp: string, project: () => Promise<ConversationView>, stable: () => Promise<boolean>): Promise<ConversationView> {
    // Handle probes can launch a utility process on Windows. Never poll them
    // on each frame or repeatedly read an unchanged rollout.
    const handleProbe = this.source.cli === 'codex' || this.source.cli === 'antigravity'
    if (handleProbe && this.saved?.stamp === stamp && Date.now() - this.saved.checked < 15_000) return this.saved.view
    try { await this.owner() } catch {
      this.log = this.saved = undefined
      return { kind: 'unverified' }
    }
    const view = this.saved?.stamp === stamp ? this.saved.view : await project()
    if (this.saved?.stamp !== stamp) await this.owner()
    if (!await stable()) throw new Error('Conversation changed')
    if (view.kind === 'limit') this.log = undefined
    this.saved = { stamp, view, checked: Date.now() }
    return view
  }
}
