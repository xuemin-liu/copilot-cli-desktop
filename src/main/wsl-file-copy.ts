import { createHash } from 'node:crypto'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fileRevision, openInRoot } from './file-view.js'
import { workspaceFolderEntry } from './workspace-folder.js'
import { readWslLocation, validLinuxRoot, type WslLocation } from './wsl-location.js'

export const WSL_COPY_LIMIT = 50 * 1024 * 1024
export interface WslFileProof { size: number; sha256: string }
const changed = 'The WSL file changed or is unavailable. Reload it and try again.'
const incompatible = 'Windows cannot read this WSL file as shown. Check the distribution and reload the file.'
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[0-9¹²³]) *(\.|$)/i

/** The only network location allowed for this command. Never accept a share or an absolute path from the worker. */
export function wslCopyPath(target: WslLocation, relative: string): string | null {
  if (!readWslLocation(target) || !relative || !validLinuxRoot('/' + relative)) return null
  const parts = [target.name, ...(target.root === '/' ? [] : target.root.slice(1).split('/')), ...relative.split('/')]
  if (parts.some(part => /[<>:"|?*\uF000-\uF0FF]|[. ]$/.test(part) || device.test(part))) return null
  const path = '\\\\wsl.localhost\\' + parts.join('\\')
  if (path.length > 259 || fileURLToPath(pathToFileURL(path, { windows: true }), { windows: true }) !== path) return null
  return path
}

export function validCopySize(size: number): boolean {
  return Number.isSafeInteger(size) && size >= 0 && size <= WSL_COPY_LIMIT
}

/** Never read more than the advertised size plus one byte, even if a writer appends during a read. */
async function digest(handle: FileHandle, size: number, signal?: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  const buffer = Buffer.allocUnsafe(Math.min(size + 1, 256 * 1024))
  let offset = 0
  while (offset <= size) {
    signal?.throwIfAborted()
    const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, size + 1 - offset), offset)
    if (!bytesRead) {
      if (offset !== size) break
      return hash.digest('hex')
    }
    hash.update(buffer.subarray(0, bytesRead))
    offset += bytesRead
  }
  throw new Error(changed)
}

/** Linux worker only. Neither the path nor file contents cross the worker channel. */
export async function proveWslFile(root: string, path: string, revision: string): Promise<WslFileProof> {
  const entry = await workspaceFolderEntry(root, path, 'file')
  if (!entry.ok || entry.realRoot !== root || entry.canonical !== path) throw new Error(changed)
  const opened = await openInRoot(root, path)
  if (!opened.ok) throw new Error(changed)
  const { handle, size } = opened.file
  try {
    if (!validCopySize(size)) throw new Error('Copy file supports WSL files up to 50 MiB.')
    const verify = async () => {
      const real = await realpath('/proc/self/fd/' + handle.fd)
      const info = await handle.stat({ bigint: true })
      if (!info.isFile() || real !== entry.absolute || entry.dev !== info.dev || entry.ino !== info.ino
        || fileRevision(real, info) !== revision) throw new Error(changed)
    }
    if (opened.file.revision !== revision) throw new Error(changed)
    await verify()
    const sha256 = await digest(handle, size)
    const current = await workspaceFolderEntry(root, path, 'file')
    if (!current.ok || current.realRoot !== root || current.absolute !== entry.absolute
      || current.dev !== entry.dev || current.ino !== entry.ino) throw new Error(changed)
    await verify()
    return { size, sha256 }
  } finally { await handle.close() }
}

async function checkShare(path: string, proof: WslFileProof, signal: AbortSignal): Promise<void> {
  const entry = await lstat(path)
  if (!entry.isFile() || entry.size !== proof.size) throw new Error(incompatible)
  signal.throwIfAborted()
  const handle = await open(path, 'r')
  try {
    const info = await handle.stat()
    if (!info.isFile() || info.size !== proof.size || await digest(handle, info.size, signal) !== proof.sha256) {
      throw new Error(incompatible)
    }
  } finally { await handle.close() }
}

/** Deadline covers only the Windows read. A late open still closes its handle and cannot publish. */
export async function verifyWslShare(target: WslLocation, relative: string, proof: WslFileProof): Promise<string> {
  const path = wslCopyPath(target, relative)
  if (!path || !proof || !validCopySize(proof.size) || typeof proof.sha256 !== 'string'
    || !/^[0-9a-f]{64}$/.test(proof.sha256)) throw new Error(incompatible)
  const controller = new AbortController()
  const deadline = setTimeout(() => controller.abort(), 30_000)
  try {
    await Promise.race([
      checkShare(path, proof, controller.signal),
      new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error(incompatible)), { once: true })),
    ])
    return path
  } catch { throw new Error(incompatible) }
  finally { clearTimeout(deadline) }
}
