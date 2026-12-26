import { createHash } from 'node:crypto'
import { lstat, open, realpath, type FileHandle } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canOpenWithDefaultApp, classifyFile, fileRevision, matchesRasterHeader, openInRoot, readOpened, type FileViewKind, type OpenedFile } from './file-view.js'
import { workspaceFolderEntry } from './workspace-folder.js'
import { readWslLocation, validLinuxRoot, type WslLocation } from './wsl-location.js'

export const WSL_COPY_LIMIT = 50 * 1024 * 1024
export interface WslFileProof { size: number; sha256: string; kind?: FileViewKind }
const changed = 'The WSL file changed or is unavailable. Reload it and try again.'
const incompatible = 'Windows cannot verify this file on the WSL share. Check the distribution and reload, or use Copy path in Linux.'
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

/** Only offer known document associations on Windows. Linux can classify an arbitrary extension as text. */
const viewers: Record<Exclude<FileViewKind, 'other'>, RegExp> = {
  text: /\.(?:txt|log|json|jsonc|yaml|yml|toml|ini|ts|tsx|css|java|go|rs|c|h|cpp|hpp|cs|sql|diff|patch)$/i,
  markdown: /\.(?:md|markdown|mdx|mdown|mkd)$/i,
  csv: /\.(?:csv|tsv|tab)$/i,
  notebook: /\.ipynb$/i,
  image: /\.(?:png|jpe?g|gif|webp|bmp|ico|avif)$/i,
  pdf: /\.pdf$/i,
  docx: /\.docx$/i,
  xlsx: /\.xlsx$/i,
  eml: /\.eml$/i,
}

export function wslOpenable(target: WslLocation, relative: string, size: number, kind: FileViewKind | undefined): boolean {
  const name = relative.split('/').at(-1)!
  if (!wslCopyPath(target, relative) || !validCopySize(size) || !canOpenWithDefaultApp(name)) return false
  return !!kind && kind !== 'other' && Object.hasOwn(viewers, kind) && viewers[kind].test(name)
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
async function withWslFile<T>(root: string, path: string, revision: string, bounded: boolean, check: (file: OpenedFile) => Promise<T>): Promise<T> {
  const entry = await workspaceFolderEntry(root, path, 'file')
  if (!entry.ok || entry.realRoot !== root || entry.canonical !== path) throw new Error(changed)
  const opened = await openInRoot(root, path)
  if (!opened.ok) throw new Error(changed)
  const { handle } = opened.file
  try {
    if (bounded && !validCopySize(opened.file.size)) throw new Error('Copy file and Open with default app support WSL files up to 50 MiB. Use Reveal in Explorer.')
    const verify = async () => {
      const real = await realpath('/proc/self/fd/' + handle.fd)
      const info = await handle.stat({ bigint: true })
      if (!info.isFile() || real !== entry.absolute || entry.dev !== info.dev || entry.ino !== info.ino
        || fileRevision(real, info) !== revision) throw new Error(changed)
    }
    if (opened.file.revision !== revision) throw new Error(changed)
    await verify()
    const result = await check(opened.file)
    const current = await workspaceFolderEntry(root, path, 'file')
    if (!current.ok || current.realRoot !== root || current.absolute !== entry.absolute
      || current.dev !== entry.dev || current.ino !== entry.ino) throw new Error(changed)
    await verify()
    return result
  } finally { await handle.close() }
}

export function proveWslFile(root: string, path: string, revision: string, forOpen = false): Promise<WslFileProof> {
  return withWslFile(root, path, revision, true, async file => {
    let kind: FileViewKind | undefined
    if (forOpen) {
      const head = await readOpened(file, 8191)
      kind = classifyFile(file.resolvedName, head).kind
      if (kind === 'image' && !matchesRasterHeader(file.resolvedName, head)) kind = 'other'
    }
    return { size: file.size, sha256: await digest(file.handle, file.size), ...(kind ? { kind } : {}) }
  })
}

/** Explorer selects the entry, without opening the document or reading its contents. */
export function wslRevealSize(root: string, path: string, revision: string): Promise<number> {
  return withWslFile(root, path, revision, false, async file => file.size)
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

export function verifyWslShare(target: WslLocation, relative: string, proof: WslFileProof): Promise<string> {
  return verifyWindowsFile(target, relative, proof, false)
}

/** Deadline covers only the Windows read. A late open still closes its handle and cannot publish. */
async function verifyWindowsFile(target: WslLocation, relative: string, proof: WslFileProof | number, reveal: boolean): Promise<string> {
  const path = wslCopyPath(target, relative)
  if (!path || (typeof proof === 'number'
    ? !reveal || !Number.isSafeInteger(proof) || proof < 0
    : reveal || !proof || !validCopySize(proof.size) || typeof proof.sha256 !== 'string'
      || !/^[0-9a-f]{64}$/.test(proof.sha256))) throw new Error(incompatible)
  const controller = new AbortController()
  const deadline = setTimeout(() => controller.abort(), 30_000)
  try {
    await Promise.race([
      typeof proof === 'number' ? lstat(path).then(entry => {
        if (!entry.isFile() || entry.size !== proof) throw new Error(incompatible)
      }) : checkShare(path, proof, controller.signal),
      new Promise<never>((_, reject) => controller.signal.addEventListener('abort', () => reject(new Error(incompatible)), { once: true })),
    ])
    return path
  } catch { throw new Error(incompatible) }
  finally { clearTimeout(deadline) }
}

/** UNC names do not include the distribution GUID. Verify the registration as well as the
 * selected Linux revision on both sides of the independent Windows check. */
export async function verifiedWslPath(target: WslLocation, relative: string, action: 'copy-file' | 'open' | 'reveal',
  prove: () => Promise<WslFileProof | number>, checkDistribution: (target: WslLocation) => Promise<void>,
  assertCurrent: () => void): Promise<string> {
  const checked = async () => {
    assertCurrent()
    const proof = await prove()
    assertCurrent()
    if (action === 'open' && (typeof proof === 'number' || !proof || !wslOpenable(target, relative, proof.size, proof.kind))) {
      throw new Error('This file cannot be opened here. Use Reveal in Explorer.')
    }
    return proof
  }
  const before = await checked()
  await checkDistribution(target)
  assertCurrent()
  const path = await verifyWindowsFile(target, relative, before, action === 'reveal')
  assertCurrent()
  await checkDistribution(target)
  const after = await checked()
  if (typeof before === 'number' ? before !== after
    : !after || typeof after === 'number' || after.size !== before.size || after.sha256 !== before.sha256 || after.kind !== before.kind) throw new Error(changed)
  return path
}
