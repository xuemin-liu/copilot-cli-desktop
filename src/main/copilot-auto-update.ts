import { isUtf8 } from 'node:buffer'
import { createRequire } from 'node:module'
import { lstat, readFile, readlink, realpath, stat } from 'node:fs/promises'
import { dirname, join, parse, resolve } from 'node:path'
import { writeFileAtomic } from './atomic-file.js'

export const COPILOT_UPDATE_CHANNELS = ['stable', 'prerelease'] as const
export type CopilotUpdateChannel = (typeof COPILOT_UPDATE_CHANNELS)[number]

export interface CopilotAutoUpdateState {
  enabled: boolean
  channel: CopilotUpdateChannel
  error: string | null
}

const MAX_SETTINGS_BYTES = 1024 * 1024
const MAX_SYMLINK_DEPTH = 40
const IS_WINDOWS = process.platform === 'win32'
const WIN_FILE_ATTRIBUTE_DIRECTORY = 0x10
const WIN_FILE_ATTRIBUTE_REPARSE_POINT = 0x400
const WIN_IO_REPARSE_TAG_MOUNT_POINT = 0xa0000003
const WIN_IO_REPARSE_TAG_SYMLINK = 0xa000000c
const WIN_FIND_DATA_SIZE = 592
const WIN_FIND_DATA_RESERVED0_OFFSET = 36

interface WindowsFindApi {
  findFirst: (path: string, data: Buffer) => number | bigint
  findClose: (handle: number | bigint) => boolean
}

let windowsFindApi: WindowsFindApi | null | undefined

function loadWindowsFindApi(): WindowsFindApi | null {
  if (!IS_WINDOWS) return null
  if (windowsFindApi !== undefined) return windowsFindApi
  try {
    const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi').default
    const kernel32 = koffi.load('kernel32.dll')
    windowsFindApi = {
      findFirst: kernel32.func('intptr __stdcall FindFirstFileW(str16 path, _Out_ uint8_t *data)'),
      findClose: kernel32.func('bool __stdcall FindClose(intptr handle)'),
    }
  } catch {
    windowsFindApi = null
  }
  return windowsFindApi
}

function toWin32QueryPath(value: string): string {
  const trimmed = value.replace(/[\\/]+$/, '')
  if (!trimmed || trimmed.startsWith('\\\\?\\')) return trimmed
  if (trimmed.startsWith('\\\\')) return `\\\\?\\UNC\\${trimmed.slice(2)}`
  return `\\\\?\\${trimmed}`
}

interface WindowsReparseInfo {
  isDirectory: boolean
  isReparsePoint: boolean
  reparseTag: number | null
}

function inspectWindowsPath(path: string): WindowsReparseInfo | null {
  const api = loadWindowsFindApi()
  if (!api) return null
  const queryPath = toWin32QueryPath(resolve(path))
  const data = Buffer.alloc(WIN_FIND_DATA_SIZE)
  const handle = api.findFirst(queryPath, data)
  if (handle === -1 || handle === -1n) return null
  try {
    const attributes = data.readUInt32LE(0)
    const isReparsePoint = (attributes & WIN_FILE_ATTRIBUTE_REPARSE_POINT) !== 0
    return {
      isDirectory: (attributes & WIN_FILE_ATTRIBUTE_DIRECTORY) !== 0,
      isReparsePoint,
      reparseTag: isReparsePoint ? data.readUInt32LE(WIN_FIND_DATA_RESERVED0_OFFSET) : null,
    }
  } finally {
    api.findClose(handle)
  }
}

export function isCopilotUpdateChannel(value: unknown): value is CopilotUpdateChannel {
  return COPILOT_UPDATE_CHANNELS.includes(value as CopilotUpdateChannel)
}

function isMissingPath(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ENOTDIR'
}

function isEnoent(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === 'ENOENT'
}

function fsError(code: string, message: string, path: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException
  error.code = code
  error.path = path
  return error
}

function endsWithPathSeparator(value: string, windows = IS_WINDOWS): boolean {
  return value.endsWith('/') || (windows && value.endsWith('\\'))
}

function splitPathSegments(value: string, windows = IS_WINDOWS): string[] {
  return (windows ? value.split(/[\\/]+/) : value.split(/\/+/)).filter(Boolean)
}

/** Match the root prefix of a path, preserving Windows extended-length UNC roots (`\\?\UNC\server\share\`). */
export function matchPathRoot(value: string, windows = IS_WINDOWS): { root: string; prefixLength: number } {
  if (windows) {
    const extendedUnc = /^\\\\\?\\UNC\\[^\\/]+\\[^\\/]+(?:[\\/]|$)/i.exec(value)
    if (extendedUnc) {
      const matched = extendedUnc[0]
      const root = matched.endsWith('\\') || matched.endsWith('/') ? matched : `${matched}\\`
      return { root, prefixLength: matched.length }
    }
    const extendedDrive = /^\\\\\?\\[a-zA-Z]:[\\/]/i.exec(value)
    if (extendedDrive) {
      return { root: extendedDrive[0], prefixLength: extendedDrive[0].length }
    }
    const unc = /^\\\\[^\\/]+\\[^\\/]+(?:[\\/]|$)/.exec(value)
    if (unc) {
      const matched = unc[0]
      const root = matched.endsWith('\\') || matched.endsWith('/') ? matched : `${matched}\\`
      return { root, prefixLength: matched.length }
    }
    const drive = /^[a-zA-Z]:[\\/]/.exec(value)
    if (drive) {
      return { root: drive[0], prefixLength: drive[0].length }
    }
    if (value.startsWith('\\') || value.startsWith('/')) {
      return { root: value.slice(0, 1), prefixLength: 1 }
    }
    return { root: '', prefixLength: 0 }
  }
  const parsedRoot = parse(value).root
  return { root: parsedRoot, prefixLength: parsedRoot.length }
}

/** Step to the parent directory without ascending above the path root (including `\\?\UNC\server\share\`). */
export function parentDirectoryClamped(dir: string, windows = IS_WINDOWS): string {
  const { root } = matchPathRoot(dir, windows)
  if (!root) return dirname(dir)
  const normalizedDir = dir.replace(windows ? /[\\/]+$/ : /\/+$/, '')
  const normalizedRoot = root.replace(windows ? /[\\/]+$/ : /\/+$/, '')
  if (windows ? normalizedDir.toLowerCase() === normalizedRoot.toLowerCase() : normalizedDir === normalizedRoot) {
    return root
  }
  const lastSep = windows ? Math.max(normalizedDir.lastIndexOf('\\'), normalizedDir.lastIndexOf('/')) : normalizedDir.lastIndexOf('/')
  if (lastSep < root.length) return root
  return normalizedDir.slice(0, lastSep)
}

function collapseWindowsDotDot(segments: string[], absolute: boolean): string[] {
  const out: string[] = []
  for (const segment of segments) {
    if (segment === '.') continue
    if (segment === '..') {
      if (out.length > 0 && out[out.length - 1] !== '..') out.pop()
      else if (!absolute) out.push('..')
    } else {
      out.push(segment)
    }
  }
  return out
}

export function parseLinkTarget(
  rawTarget: string,
  parentDir: string,
  windows = IS_WINDOWS,
): { baseDir: string; segments: string[]; absolute: boolean } {
  if (windows && /^[a-zA-Z]:(?![\\/])/.test(rawTarget)) {
    throw fsError('EINVAL', `Unsupported drive-relative symlink target: ${rawTarget}`, rawTarget)
  }
  const matched = matchPathRoot(rawTarget, windows)
  if (!matched.root) {
    return { baseDir: parentDir, segments: splitPathSegments(rawTarget, windows), absolute: false }
  }
  const root = windows && (matched.root === '\\' || matched.root === '/')
    ? matchPathRoot(parentDir, true).root
    : matched.root
  return { baseDir: root, segments: splitPathSegments(rawTarget.slice(matched.prefixLength), windows), absolute: true }
}

/**
 * Resolve the parent directory of a Windows symbolic link while matching Win32 traversal:
 * expand directory symlinks (`IO_REPARSE_TAG_SYMLINK`), but keep directory junctions
 * (`IO_REPARSE_TAG_MOUNT_POINT`) logical because Win32 resolves relative `..` lexically
 * across junctions.
 */
async function resolveWindowsParentDir(
  parentPath: string,
  rootPath: string,
  hopsState: { count: number },
): Promise<string> {
  const absoluteParent = resolve(parentPath)
  const matched = matchPathRoot(absoluteParent, true)
  let dir = matched.root
  const queue = splitPathSegments(absoluteParent.slice(matched.prefixLength), true)

  while (queue.length > 0) {
    const segment = queue.shift()!
    if (segment === '.') continue
    if (segment === '..') {
      dir = parentDirectoryClamped(dir, true)
      continue
    }
    const next = join(dir, segment)
    const segLstat = await lstat(next)
    if (!segLstat.isSymbolicLink()) {
      if (!segLstat.isDirectory()) {
        throw fsError('ENOTDIR', `Not a directory: ${next}`, next)
      }
      dir = next
      continue
    }
    const info = inspectWindowsPath(next)
    if (!info) {
      throw fsError('EPERM', `Unable to inspect Windows directory component: ${next}`, next)
    }
    if (!info.isReparsePoint || info.reparseTag === WIN_IO_REPARSE_TAG_MOUNT_POINT) {
      dir = next
      continue
    }
    if (info.reparseTag !== WIN_IO_REPARSE_TAG_SYMLINK) {
      throw fsError('EPERM', `Unsupported Windows reparse point in settings path: ${next}`, next)
    }
    if (hopsState.count >= MAX_SYMLINK_DEPTH) {
      throw fsError('ELOOP', `Too many levels of symbolic links while resolving ${rootPath}`, next)
    }
    hopsState.count += 1
    const subTarget = await readlink(next)
    if (!subTarget) {
      throw fsError('ENOENT', `Empty symbolic link target: ${next}`, next)
    }
    const parsedSub = parseLinkTarget(subTarget, dir, true)
    const normalizedSub = subTarget.startsWith('\\\\?\\')
      ? parsedSub.segments
      : collapseWindowsDotDot(parsedSub.segments, parsedSub.absolute)
    if (parsedSub.absolute) {
      dir = parsedSub.baseDir
    }
    queue.unshift(...normalizedSub)
  }

  return dir
}

function decodePosixPathBuffer(bytes: Buffer, path: string): string {
  if (!isUtf8(bytes)) {
    throw fsError('EINVAL', `Copilot settings link resolves to a non-UTF-8 path: ${path}`, path)
  }
  return bytes.toString('utf8')
}

async function realpathUtf8(path: string): Promise<string> {
  if (IS_WINDOWS) return realpath(path)
  return decodePosixPathBuffer(await realpath(path, { encoding: 'buffer' }), path)
}

async function readlinkUtf8(path: string): Promise<string> {
  if (IS_WINDOWS) return readlink(path)
  return decodePosixPathBuffer(await readlink(path, { encoding: 'buffer' }), path)
}

/** Resolve symbolic links so atomic rewrites update the link target rather than replacing the link. */
async function resolveSettingsWritePath(path: string): Promise<string> {
  let current = path
  const hopsState = { count: 0 }

  while (true) {
    let info
    try {
      info = await lstat(current)
    } catch (error) {
      if (isEnoent(error)) return current
      throw error
    }
    if (!info.isSymbolicLink()) return current

    try {
      return await realpathUtf8(current)
    } catch (error) {
      if (!isEnoent(error)) throw error
    }

    if (IS_WINDOWS) {
      const winInfo = inspectWindowsPath(current)
      if (!winInfo) {
        throw fsError('EPERM', `Unable to inspect Windows symbolic link: ${current}`, current)
      }
      if (winInfo.isDirectory) {
        throw fsError('EISDIR', `Copilot settings link points to a directory: ${current}`, current)
      }
    }

    if (hopsState.count >= MAX_SYMLINK_DEPTH) {
      throw fsError('ELOOP', `Too many levels of symbolic links while resolving ${path}`, current)
    }
    hopsState.count += 1

    const rawTarget = await readlinkUtf8(current)
    if (!rawTarget || endsWithPathSeparator(rawTarget)) {
      throw fsError('EISDIR', `Copilot settings link points to a directory: ${current}`, current)
    }

    const parentDir = IS_WINDOWS
      ? await resolveWindowsParentDir(dirname(current), path, hopsState)
      : await realpathUtf8(dirname(current))
    const parsedTarget = parseLinkTarget(rawTarget, parentDir)
    const rawSegments = [...parsedTarget.segments]
    const finalLeaf = rawSegments.pop()
    if (!finalLeaf || finalLeaf === '.' || finalLeaf === '..') {
      throw fsError('EISDIR', `Copilot settings link points to a directory: ${current}`, current)
    }

    const dirSegments = IS_WINDOWS && !rawTarget.startsWith('\\\\?\\')
      ? collapseWindowsDotDot(rawSegments, parsedTarget.absolute)
      : rawSegments

    let dir = parsedTarget.baseDir
    let missingTail = false
    const queue = [...dirSegments]
    while (queue.length > 0) {
      const segment = queue.shift()!
      if (segment === '.') continue
      if (segment === '..') {
        if (missingTail) {
          throw fsError('ENOENT', `Cannot traverse parent directory through missing path: ${dir}`, dir)
        }
        dir = parentDirectoryClamped(dir)
        continue
      }
      const next = join(dir, segment)
      if (missingTail) {
        dir = next
        continue
      }
      if (IS_WINDOWS) {
        let segLstat
        try {
          segLstat = await lstat(next)
        } catch (lstatError) {
          if (isEnoent(lstatError)) {
            missingTail = true
            dir = next
            continue
          }
          throw lstatError
        }
        if (!segLstat.isSymbolicLink()) {
          if (!segLstat.isDirectory()) {
            throw fsError('ENOTDIR', `Not a directory: ${next}`, next)
          }
          dir = next
          continue
        }
        const winSeg = inspectWindowsPath(next)
        if (!winSeg) {
          throw fsError('EPERM', `Unable to inspect Windows directory link: ${next}`, next)
        }
        if (!winSeg.isDirectory) {
          throw fsError('ENOTDIR', `Not a directory: ${next}`, next)
        }
        if (winSeg.reparseTag === WIN_IO_REPARSE_TAG_MOUNT_POINT) {
          dir = next
          continue
        }
        if (winSeg.reparseTag !== WIN_IO_REPARSE_TAG_SYMLINK) {
          throw fsError('EPERM', `Unsupported Windows reparse point in settings path: ${next}`, next)
        }
        if (hopsState.count >= MAX_SYMLINK_DEPTH) {
          throw fsError('ELOOP', `Too many levels of symbolic links while resolving ${path}`, next)
        }
        hopsState.count += 1
        const subTarget = await readlink(next)
        if (!subTarget) {
          throw fsError('ENOENT', `Empty symbolic link target: ${next}`, next)
        }
        const parsedSub = parseLinkTarget(subTarget, dir, true)
        const normalizedSub = subTarget.startsWith('\\\\?\\')
          ? parsedSub.segments
          : collapseWindowsDotDot(parsedSub.segments, parsedSub.absolute)
        if (parsedSub.absolute) {
          dir = parsedSub.baseDir
        }
        queue.unshift(...normalizedSub)
        continue
      }
      try {
        const resolved = await realpathUtf8(next)
        if (!(await stat(resolved)).isDirectory()) {
          throw fsError('ENOTDIR', `Not a directory: ${resolved}`, resolved)
        }
        dir = resolved
      } catch (error) {
        if (!isEnoent(error)) throw error
        let segInfo
        try {
          segInfo = await lstat(next)
        } catch (lstatError) {
          if (isEnoent(lstatError)) {
            missingTail = true
            dir = next
            continue
          }
          throw lstatError
        }
        if (!segInfo.isSymbolicLink()) {
          if (!segInfo.isDirectory()) {
            throw fsError('ENOTDIR', `Not a directory: ${next}`, next)
          }
          dir = next
          continue
        }
        if (hopsState.count >= MAX_SYMLINK_DEPTH) {
          throw fsError('ELOOP', `Too many levels of symbolic links while resolving ${path}`, next)
        }
        hopsState.count += 1
        const subTarget = await readlinkUtf8(next)
        if (!subTarget) {
          throw fsError('ENOENT', `Empty symbolic link target: ${next}`, next)
        }
        const parsedSub = parseLinkTarget(subTarget, dir)
        if (parsedSub.absolute) {
          dir = parsedSub.baseDir
        }
        queue.unshift(...parsedSub.segments)
      }
    }

    current = join(dir, finalLeaf)
  }
}

function parseSettings(content: string): Record<string, unknown> {
  if (Buffer.byteLength(content, 'utf8') > MAX_SETTINGS_BYTES) {
    throw new Error('Copilot settings exceed the 1 MiB safety limit')
  }
  const parsed = JSON.parse(content) as unknown
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Copilot settings must be a JSON object')
  }
  return parsed as Record<string, unknown>
}

async function readSettingsDocument(path: string): Promise<Record<string, unknown>> {
  try {
    return parseSettings(await readFile(path, 'utf8'))
  } catch (error) {
    if (isMissingPath(error)) return {}
    throw error
  }
}

export function effectiveCopilotAutoUpdate(values: Readonly<Record<string, unknown>>): CopilotAutoUpdateState {
  return {
    enabled: values.autoUpdate !== false,
    channel: values.autoUpdatesChannel === 'prerelease' ? 'prerelease' : 'stable',
    error: null,
  }
}

export async function readCopilotAutoUpdate(path: string): Promise<CopilotAutoUpdateState> {
  try {
    return effectiveCopilotAutoUpdate(await readSettingsDocument(path))
  } catch (error) {
    return {
      enabled: true,
      channel: 'stable',
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/** Patch only the update preferences into the latest on-disk document so
 * nested, unknown, and newly introduced Copilot settings are preserved. */
export async function writeCopilotAutoUpdate(
  path: string,
  enabled: boolean,
  channel: CopilotUpdateChannel,
): Promise<void> {
  const targetPath = await resolveSettingsWritePath(path)
  const values = await readSettingsDocument(targetPath)
  await writeFileAtomic(targetPath, `${JSON.stringify({
    ...values,
    autoUpdate: enabled,
    autoUpdatesChannel: channel,
  }, null, 2)}\n`)
}
