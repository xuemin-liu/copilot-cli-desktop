import { constants } from 'node:fs'
import { lstat, open, type FileHandle } from 'node:fs/promises'
import { MAX_TRANSFER_BYTES, validateTransfer, type SessionTransfer } from './session-transfer-format.js'

export async function readRegularFile<T>(path: string, read: (file: FileHandle, size: number) => Promise<T>): Promise<T> {
  const before = await lstat(path)
  if (!before.isFile()) throw new Error('Choose a regular file, not a link or directory.')
  const flags = process.platform === 'win32' ? constants.O_RDONLY
    : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
  const file = await open(path, flags)
  try {
    const info = await file.stat()
    if (!info.isFile() || info.ino !== before.ino || info.dev !== before.dev) throw new Error('File changed while opening.')
    return await read(file, info.size)
  } finally {
    await file.close()
  }
}

export async function readSlice(file: FileHandle, position: number, length: number): Promise<Buffer> {
  const buffer = Buffer.alloc(length)
  let offset = 0
  while (offset < length) {
    const { bytesRead } = await file.read(buffer, offset, length - offset, position + offset)
    if (!bytesRead) throw new Error('File changed while reading.')
    offset += bytesRead
  }
  return buffer
}

export function importTransfer(path: string): Promise<SessionTransfer> {
  return readRegularFile(path, async (file, size) => {
    if (size > MAX_TRANSFER_BYTES) throw new Error('Session transfers can be at most 256 KiB.')
    const bytes = await readSlice(file, 0, size)
    let data: unknown
    try { data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) }
    catch { throw new Error('This file is not a UTF-8 JSON session transfer.') }
    return validateTransfer(data)
  })
}

export async function writeTransfer(path: string, value: unknown): Promise<void> {
  const bytes = Buffer.from(JSON.stringify(validateTransfer(value)) + '\n')
  if (bytes.length > MAX_TRANSFER_BYTES) throw new Error('Session transfers can be at most 256 KiB.')
  const file = await open(path, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') throw new Error('That file already exists. Choose a new name to save the transfer.')
    throw error
  })
  try {
    await file.writeFile(bytes)
    await file.sync()
  } finally {
    await file.close()
  }
}
