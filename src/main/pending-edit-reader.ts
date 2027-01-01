import { createHash } from 'node:crypto'
import type { BigIntStats } from 'node:fs'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { isForkSessionId } from './copilot-rpc.js'
import { isLocalFilesystemPath } from './external-targets.js'
import { resolveProjectWorktree } from './git-discovery.js'
import { editText, safeEditPath, type PendingEdit } from './pending-edit.js'
import { workspaceField } from './session-name-sync.js'
import { readRegularFile, readSlice } from './session-transfer-file.js'

interface Source {
  store: string
  id: string
  project: string
  root: string
  /** Launch or last input that could have answered a prompt, whichever is later. */
  since: number
  owns: (pid: number) => Promise<boolean>
}

const MAX_LOG = 8 * 1024 * 1024
const utf8 = new TextDecoder('utf-8', { fatal: true })

function original(event: Record<string, unknown>, allowAgent = false) {
  return (allowAgent || !('agentId' in event)) && !('occurredAt' in event)
    && (event.checkpoint === undefined || event.checkpoint === false)
    && (event.ephemeral === undefined || event.ephemeral === false)
}

function timeOf(value: unknown): number {
  return typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ? Date.parse(value) : NaN
}

const writeFields = new Set(['kind', 'toolCallId', 'intention', 'fileName', 'resolvedPath', 'diff',
  'newFileContents', 'canOfferSessionApproval', 'fileEdits'])
const requestFields = new Set(['requestId', 'permissionRequest', 'promptRequest', 'assistedApprovalAssessment',
  'approvalPolicy', 'agentMode', 'permissionMode', 'ownerSessionId'])

function namesFile(path: unknown, root: string, file: string): boolean {
  if (!safeEditPath(path) || !isLocalFilesystemPath(path)) return false
  if (path === file) return true
  // The tool can use the project-relative name while Copilot's approval has
  // the full path. Do not normalize a traversal, drive-relative path or alias.
  if (isAbsolute(path) || path.includes(':') || path.split(/[\\/]/).includes('..')) return false
  return resolve(root, path) === file
}

/** A terminal hint, an unmatched tool start, or a permission elsewhere in the
 * transcript can never select an edit. Only accept the live end of the journal.
 * Any later record (including an answer or cancellation) retires the preview. */
function proposal(log: string, { id, root, since }: Source, now: number) {
  if (!log.endsWith('\n')) return null
  const lines = log.slice(0, -1).split('\n', 20001)
  if (lines.length < 3 || lines.length > 20000) return null
  const requests = new Set<string>()
  const open = new Map<string, string | undefined>()
  const records = new Set<string>()
  let epoch = 0
  let turn: string | null = null
  let tool
  for (const [index, line] of lines.entries()) {
    const event = JSON.parse(line)
    const { type, data } = event
    if (!isForkSessionId(event.id) || records.has(event.id) || !type || typeof type !== 'string'
      || !data || typeof data !== 'object' || Array.isArray(data)) return null
    records.add(event.id)
    if (index === 0 && type !== 'session.start') return null
    if (type === 'session.start' || type === 'session.resume') {
      if (!original(event) || data.context?.cwd !== root || data.parentToolCallId || data.detachedFromSpawningParentSessionId
        || (data.sessionId !== undefined && data.sessionId !== id)
        || (type === 'session.start' && (index !== 0 || data.sessionId !== id || data.producer !== 'copilot-agent'))) return null
      epoch = timeOf(type === 'session.start' ? data.startTime : data.resumeTime)
      if (!(epoch > 0 && epoch <= now)) return null
      if (type === 'session.resume') {
        // A stopped process can leave its last prompt unanswered. Only a
        // continuing resume carries it forward. Keep all IDs for replay checks.
        if (data.continuePendingWork !== undefined && typeof data.continuePendingWork !== 'boolean') return null
        if (!data.continuePendingWork) open.clear()
      }
      turn = null
    }
    if (type === 'assistant.turn_start' && original(event)) {
      turn = typeof data.turnId === 'string' && !data.parentToolCallId && timeOf(event.timestamp) >= epoch ? data.turnId : null
    }
    if (type === 'session.shutdown') epoch = NaN
    if (['abort', 'session.error', 'assistant.turn_end', 'session.shutdown', 'user.message'].includes(type)) turn = null
    if (type === 'program.permission_requested') return null
    if (type === 'permission.completed') {
      // A child can retire only its own request, never the root's or a sibling's.
      if (!original(event, true) || open.get(data.requestId) !== event.agentId || !open.delete(data.requestId)) return null
    }
    if (type === 'permission.requested') {
      if (!isForkSessionId(data.requestId) || requests.has(data.requestId)
        || (event.agentId !== undefined && (typeof event.agentId !== 'string' || !event.agentId))) return null
      requests.add(data.requestId)
      open.set(data.requestId, event.agentId)
      if (index !== lines.length - 1) continue
      const time = timeOf(event.timestamp)
      if (open.size !== 1 || !original(event) || !(time > since && time <= now && time >= epoch)
        || data.ownerSessionId !== id || data.permissionMode !== 'manual' || data.agentMode !== 'interactive'
        || data.approvalPolicy?.canAcceptAssistedApproval !== false || data.assistedApprovalAssessment?.status !== 'not-run'
        || data.assistedApprovalAssessment.reason !== 'inactive' || Object.keys(data).some(key => !requestFields.has(key))) return null
      const write = data.permissionRequest
      if (write?.kind !== 'write' || !isDeepStrictEqual(write, data.promptRequest) || Object.keys(write).some(key => !writeFields.has(key))
        || !Array.isArray(write.fileEdits) || write.fileEdits.length !== 1) return null
      if (!turn || !tool || tool.id !== event.parentId || !original(tool) || !(epoch <= timeOf(tool.timestamp) && timeOf(tool.timestamp) <= time)
        || tool.data.parentToolCallId || tool.data.toolName !== 'edit' || tool.data.turnId !== turn
        || !safeEditPath(write.toolCallId) || tool.data.toolCallId !== write.toolCallId) return null
      const change = write.fileEdits[0]
      const { before, after } = change
      const file = write.fileName
      const args = tool.data.arguments
      if (!safeEditPath(file) || before?.path !== file || after?.path !== file || !namesFile(args?.path, root, file)
        || (write.resolvedPath !== undefined && write.resolvedPath !== file) || write.newFileContents !== after.content
        || Object.keys(change).length !== 2 || Object.keys(before).length !== 2 || Object.keys(after).length !== 2
        || !editText(before.content) || !editText(after.content) || before.content === after.content) return null
      // Only recognize the single literal replacement form we can corroborate.
      // The displayed text still comes exclusively from the native snapshots.
      if (Object.keys(args).length !== 3 || !editText(args.old_str) || !args.old_str || !editText(args.new_str)
        || before.content.replace(args.old_str, () => args.new_str) !== after.content) return null
      return { sessionId: id, requestId: data.requestId, file, root, before: before.content, after: after.content }
    }
    tool = type === 'tool.execution_start' ? event : undefined
  }
  return null
}

function identity(info: BigIntStats) {
  if (!info.isFile() || info.nlink !== 1n) throw new Error('Expected a regular file with one link')
  return [info.dev, info.ino, info.size, info.mtimeNs, info.ctimeNs].join('/')
}

async function stamp(path: string) {
  return identity(await lstat(path, { bigint: true }))
}

/** The binding checks one process against all its sessions. Also check the
 * reverse direction so another terminal cannot write this same journal. */
async function uniqueLock(directory: string) {
  const locks = (await readdir(directory)).filter(name => /^inuse\..*\.lock$/i.test(name))
  if (locks.length !== 1) return null
  const name = locks[0]!
  const pid = Number(/^inuse\.(\d+)\.lock$/.exec(name)?.[1])
  if (!Number.isSafeInteger(pid) || pid <= 1) return null
  const info = await lstat(join(directory, name), { bigint: true })
  if (!info.isFile() || info.nlink !== 1n) return null
  return { pid, key: [pid, info.dev, info.ino, info.birthtimeNs].join('/') }
}

async function textFile(path: string, limit: number) {
  return readRegularFile(path, async (handle, size) => {
    if (size > limit) throw new Error('File too large')
    return utf8.decode(await readSlice(handle, 0, size))
  })
}

/** Reject noncanonical paths, devices and every link in the proposed path
 * before opening it. Check the actual file handle again before reading bytes. */
async function preimage(root: string, file: string, before: string) {
  if (!isLocalFilesystemPath(file) || !isAbsolute(file) || resolve(file) !== file) return null
  const parts = relative(root, file).split(sep)
  if (parts.length > 64 || join(root, ...parts) !== file || parts.some(part => !part || part === '..' || /^\.git$/i.test(part)
    || (process.platform === 'win32' && (/:|[. ]$/.test(part) || /^(con|conin\$|conout\$|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]) *(\.|$)/i.test(part))))) return null
  let directory = root
  for (const part of parts.slice(0, -1)) {
    directory = join(directory, part)
    if (!(await lstat(directory)).isDirectory()) return null
  }
  const initial = await stamp(file)
  if (await realpath(file) !== file) return null
  const expected = Buffer.from(before)
  return readRegularFile(file, async (handle, size) => {
    if (size !== expected.length || initial !== identity(await handle.stat({ bigint: true }))
      || await stamp(file) !== initial || await realpath(file) !== file) return null
    return (await readSlice(handle, 0, size)).equals(expected) ? initial : null
  })
}

/** Read only on request. Never retain raw events or report native parse errors. */
export async function readPendingEdit(source: Source): Promise<PendingEdit | null> {
  const { store, id, root, project, since, owns } = source
  const now = Date.now()
  try {
    if (!isForkSessionId(id) || !Number.isSafeInteger(since) || since <= 0 || !safeEditPath(root)
      || !isLocalFilesystemPath(root) || !isAbsolute(root) || await realpath(root) !== root) return null
    const linked = async () => project === root || (await resolveProjectWorktree(project, root))?.root === root
    if (!await linked()) return null
    const directory = join(store, id)
    if (!(await lstat(directory)).isDirectory()) return null
    const lock = await uniqueLock(directory)
    if (!lock || !await owns(lock.pid)) return null
    const log = join(directory, 'events.jsonl')
    const workspace = join(directory, 'workspace.yaml')
    const logStamp = await stamp(log)
    const location = await stamp(workspace)
    if (workspaceField(await textFile(workspace, 64 * 1024), 'cwd') !== root) return null
    const edit = proposal(await textFile(log, MAX_LOG), source, now)
    if (!edit) return null
    const fileStamp = await preimage(root, edit.file, edit.before)
    if (!fileStamp || !await linked() || !await owns(lock.pid) || (await uniqueLock(directory))?.key !== lock.key
      || await stamp(edit.file) !== fileStamp
      || await realpath(edit.file) !== edit.file || await stamp(workspace) !== location || await stamp(log) !== logStamp) return null
    const revision = createHash('sha256').update([lock.key, logStamp, location, fileStamp].join('/')).digest('hex')
    return { ...edit, revision }
  } catch { return null }
}
