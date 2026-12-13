import { randomUUID } from 'node:crypto'
import { constants as fsConstants, renameSync } from 'node:fs'
import { copyFile, mkdir, open, rename, rm } from 'node:fs/promises'
import { dirname } from 'node:path'

const RETRYABLE_RENAME_CODES = new Set(['EACCES', 'EBUSY', 'EPERM'])
const UNSUPPORTED_SYNC_CODES = new Set(['EINVAL', 'ENOTSUP', 'EPERM'])

/** Worker-only synchronous equivalent for SQLite backup publication/recovery. */
export function retryFileOperationSync<T>(operation: () => T): T {
  for (let attempt = 0; ; attempt++) {
    try { return operation() } catch (error) {
      if (!RETRYABLE_RENAME_CODES.has((error as NodeJS.ErrnoException).code ?? '') || attempt >= 4) throw error
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 * (attempt + 1))
    }
  }
}

export function renameWithRetry(from: string, to: string): void {
  retryFileOperationSync(() => renameSync(from, to))
}

export async function renameFileWithRetry(from: string, to: string, beforePublish?: () => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    // A restore may have replaced the destination while a transient lock delayed the rename.
    if (beforePublish) await beforePublish()
    try { await rename(from, to); return }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code ?? ''
      if (!RETRYABLE_RENAME_CODES.has(code) || attempt >= 4) throw error
      await new Promise(resolve => setTimeout(resolve, 25 * (attempt + 1)))
    }
  }
}

/** Atomically replace a UTF-8 file, retrying transient Windows rename locks. */
export async function writeFileAtomic(filename: string, contents: string | Buffer, mode = 0o600, beforePublish?: () => Promise<void>): Promise<void> {
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 })
  const temporary = `${filename}.${process.pid}.${randomUUID()}.tmp`
  try {
    // Flush to disk before the rename so a crash or power loss cannot publish an empty or truncated file.
    const handle = await open(temporary, 'w', mode)
    try {
      await handle.writeFile(contents, { encoding: 'utf8' })
      // Some network/FUSE filesystems reject fsync; a write that used to succeed must not start failing.
      await handle.sync().catch((error: NodeJS.ErrnoException) => {
        if (!UNSUPPORTED_SYNC_CODES.has(error.code ?? '')) throw error
      })
    } finally {
      await handle.close()
    }
    await renameFileWithRetry(temporary, filename, beforePublish)
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

/**
 * Flush `contents` to a temporary sibling file and publish it only if `filename` does not yet exist
 * (`COPYFILE_EXCL`). Throws `EEXIST` without modifying `filename` if another writer created it first.
 */
export async function writeFileExclusive(filename: string, contents: string | Buffer, mode = 0o600): Promise<void> {
  await mkdir(dirname(filename), { recursive: true, mode: 0o700 })
  const temporary = `${filename}.${process.pid}.${randomUUID()}.tmp`
  try {
    const handle = await open(temporary, 'w', mode)
    try {
      await handle.writeFile(contents, typeof contents === 'string' ? { encoding: 'utf8' } : undefined)
      await handle.sync().catch((error: NodeJS.ErrnoException) => {
        if (!UNSUPPORTED_SYNC_CODES.has(error.code ?? '')) throw error
      })
    } finally {
      await handle.close()
    }
    await copyFile(temporary, filename, fsConstants.COPYFILE_EXCL)
  } finally {
    await rm(temporary, { force: true }).catch(() => undefined)
  }
}

/** Move a corrupt file aside without allowing quarantine failure to mask recovery. */
export async function quarantineCorruptFile(filename: string): Promise<string | null> {
  const quarantined = `${filename}.corrupt-${Date.now()}`
  try {
    await rename(filename, quarantined)
    return quarantined
  } catch {
    // Best effort: callers can still recover with a clean in-memory document.
    return null
  }
}
