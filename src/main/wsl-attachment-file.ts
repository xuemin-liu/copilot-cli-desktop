import { constants } from 'node:fs'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import { basename, extname, win32 } from 'node:path'
import { isUtf8 } from 'node:buffer'

export const attachmentLimit = 8 * 1024 * 1024
export const maxFiles = 10
export const tooLarge = 'Choose at most 10 files totalling up to 8 MiB.'
export type AttachmentSource = { linux: string } | { name: string; base64: string }

export function attachmentName(index: number, name: string): string {
  const safe = name.replace(/[^a-zA-Z0-9_.-]+/g, '_')
  return String(index + 1) + '-' + safe.slice(-80)
}

export function attachmentDirectory(id: string): string {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error('Invalid attachment ID.')
  return '/tmp/copilot-files-' + id
}

export function attachmentType(name: string, bytes: Buffer): void {
  const header = bytes.subarray(0, 12).toString('hex')
  const extension = extname(name).toLowerCase()
  const supported = extension === '.png' ? header.startsWith('89504e470d0a1a0a')
    : extension === '.jpg' || extension === '.jpeg' ? header.startsWith('ffd8ff')
    : extension === '.gif' ? /^47494638(37|39)61/.test(header)
    : extension === '.webp' ? /^52494646.{8}57454250/.test(header)
    : !bytes.includes(0) && isUtf8(bytes)
  if (!supported) throw new Error('Choose UTF-8 text or source, PNG, JPEG, GIF or WebP with a matching extension.')
}

export function windowsAttachmentPath(path: string): boolean {
  return /^[a-z]:\\/i.test(path) && win32.normalize(path) === path && !/[:/\p{Cc}\p{Cf}]/u.test(path.slice(2))
    && !path.slice(3).split('\\').some(part => /[. ]$|^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/i.test(part))
}

type Identity = { dev: bigint; ino: bigint; size: bigint; mtimeNs: bigint; ctimeNs: bigint }

export async function fileIdentity(path: string): Promise<Identity> {
  const info = await lstat(path, { bigint: true })
  if (!info.isFile() || info.nlink !== 1n || await realpath(path) !== path) {
    throw new Error('Choose a regular file without links.')
  }
  return info
}

export function unchangedFile(a: Identity, b: Identity): boolean {
  return a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs
}

export async function readAttachment(path: string, remaining: number, original?: Identity): Promise<Buffer> {
  const changed = new Error('The selected file changed. Select it again.')
  const before = await fileIdentity(path)
  if (original && !unchangedFile(original, before)) throw changed
  if (before.size > BigInt(remaining)) throw new Error(tooLarge)
  const handle = await open(path, process.platform === 'win32' ? 'r' : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const check = async (file: FileHandle) => {
      const stat = await file.stat({ bigint: true })
      if (!stat.isFile() || stat.nlink !== 1n || !unchangedFile(before, stat)
        || !unchangedFile(before, await fileIdentity(path))) throw changed
    }
    await check(handle)
    const data = Buffer.alloc(Number(before.size))
    for (let position = 0; position < data.length;) {
      const { bytesRead } = await handle.read(data, position, data.length - position, position)
      if (!bytesRead) throw changed
      position += bytesRead
    }
    await check(handle)
    attachmentType(basename(path), data)
    return data
  } finally { await handle.close() }
}
