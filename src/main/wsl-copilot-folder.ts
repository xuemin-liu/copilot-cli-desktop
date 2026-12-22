// Linux only. Copilot's /cwd moves a stored conversation: `workspace.yaml` names the folder it works in now, and the first
// record of its log the folder it began in.
import { constants } from 'node:fs'
import { lstat, open, readFile, realpath, stat } from 'node:fs/promises'
import { posix } from 'node:path'
import { storedSessionCwd } from './session-catalog.js'
import { workspaceField } from './session-name-sync.js'
import { nestedCopilotRecord } from './session-transfer.js'

const WORKSPACE_BYTES = 64 * 1024
const MAX_FOLDER_CHARS = 1_024
const FIRST_RECORD_BYTES = 4_096

/**
 * The folder the conversation works in now, or null when that is not known. Unlike `storedSessionCwd`, a record that is
 * there but cannot be used never reads as the folder the conversation began in: it may have moved since.
 */
export async function copilotFolder(store: string, id: string): Promise<string | null> {
  const path = posix.join(store, id, 'workspace.yaml')
  let text = ''
  try {
    const info = await stat(path)
    if (!info.isFile() || info.size > WORKSPACE_BYTES) return null
    text = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null
  }
  if (!/^cwd:/m.test(text)) return storedSessionCwd(store, id)
  const folder = workspaceField(text, 'cwd')
  return folder && folder.length <= MAX_FOLDER_CHARS ? folder : null
}

/** Whether this conversation itself, not a sub-agent or another one's log, began in exactly `folder`. */
export async function copilotStartedIn(store: string, id: string, folder: string): Promise<boolean> {
  try {
    const file = await open(posix.join(store, id, 'events.jsonl'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!(await file.stat()).isFile()) return false
      const buffer = Buffer.alloc(FIRST_RECORD_BYTES)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, 0)
      const text = buffer.subarray(0, bytesRead).toString('utf8')
      const end = text.indexOf('\n')
      if (end < 0) return false
      const record = JSON.parse(text.slice(0, end))
      return record?.type === 'session.start' && record.data?.sessionId === id && !nestedCopilotRecord(record)
        && record.data.context?.cwd === folder
    } finally { await file.close() }
  } catch { return false }
}

/** Any kind of entry counts, a broken link too. An error other than absence is the caller's to refuse on. */
async function present(path: string): Promise<boolean> {
  try { await lstat(path); return true } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw error
  }
}

/** A checkout or worktree has a `.git` entry. A bare repository, or a Git directory kept elsewhere, is told as Git does it. */
async function holdsRepository(folder: string): Promise<boolean> {
  const has = (name: string) => present(posix.join(folder, name))
  return await has('.git') || (await has('HEAD') && (await has('commondir') || (await has('objects') && await has('refs'))))
}

/**
 * Whether `folder` is `root` or a real folder inside it that belongs to the same checkout. Reviews and patches read `root`,
 * so a nested repository or worktree, or Git's own files, count as somewhere else. Anything that cannot be checked does too.
 */
export async function worksInFolder(root: string, folder: string): Promise<boolean> {
  if (folder === root) return true
  try {
    const inside = posix.relative(root, await realpath(folder))
    if (!inside) return true
    const parts = inside.split('/')
    if (parts[0] === '..' || parts.some(part => part.toLowerCase() === '.git')) return false
    let path = root
    for (const part of parts) {
      path = posix.join(path, part)
      if (await holdsRepository(path)) return false
    }
    return true
  } catch { return false }
}
