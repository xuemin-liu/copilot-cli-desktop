import { lstat, readFile, readlink, realpath, stat } from 'node:fs/promises'
import { dirname, join, parse } from 'node:path'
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

function endsWithPathSeparator(value: string): boolean {
  return value.endsWith('/') || (IS_WINDOWS && value.endsWith('\\'))
}

function splitPathSegments(value: string): string[] {
  return (IS_WINDOWS ? value.split(/[\\/]+/) : value.split(/\/+/)).filter(Boolean)
}

function parseLinkTarget(
  rawTarget: string,
  parentDir: string,
): { baseDir: string; segments: string[]; absolute: boolean } {
  if (IS_WINDOWS && /^[a-zA-Z]:(?![\\/])/.test(rawTarget)) {
    throw fsError('EINVAL', `Unsupported drive-relative symlink target: ${rawTarget}`, rawTarget)
  }
  if (IS_WINDOWS) {
    const extendedUnc = /^\\\\\?\\UNC\\[^\\/]+\\[^\\/]+(?:[\\/]|$)/i.exec(rawTarget)
    if (extendedUnc) {
      const matched = extendedUnc[0]
      const root = matched.endsWith('\\') || matched.endsWith('/') ? matched : `${matched}\\`
      return { baseDir: root, segments: splitPathSegments(rawTarget.slice(matched.length)), absolute: true }
    }
  }
  const parsed = parse(rawTarget)
  if (!parsed.root) {
    return { baseDir: parentDir, segments: splitPathSegments(rawTarget), absolute: false }
  }
  const root = IS_WINDOWS && (parsed.root === '\\' || parsed.root === '/')
    ? parse(parentDir).root
    : parsed.root
  return { baseDir: root, segments: splitPathSegments(rawTarget.slice(parsed.root.length)), absolute: true }
}

/** Resolve symbolic links so atomic rewrites update the link target rather than replacing the link. */
async function resolveSettingsWritePath(path: string): Promise<string> {
  let current = path
  let hops = 0

  while (true) {
    try {
      return await realpath(current)
    } catch (error) {
      if (!isEnoent(error)) throw error
    }

    let info
    try {
      info = await lstat(current)
    } catch (error) {
      if (isEnoent(error)) return current
      throw error
    }
    if (!info.isSymbolicLink()) return current

    if (hops >= MAX_SYMLINK_DEPTH) {
      throw fsError('ELOOP', `Too many levels of symbolic links while resolving ${path}`, current)
    }
    hops += 1

    const rawTarget = await readlink(current)
    if (!rawTarget || endsWithPathSeparator(rawTarget)) {
      throw fsError('EISDIR', `Copilot settings link points to a directory: ${current}`, current)
    }

    const parentDir = await realpath(dirname(current))
    const { baseDir, segments } = parseLinkTarget(rawTarget, parentDir)
    const finalLeaf = segments.pop()
    if (!finalLeaf || finalLeaf === '.' || finalLeaf === '..') {
      throw fsError('EISDIR', `Copilot settings link points to a directory: ${current}`, current)
    }

    let dir = baseDir
    let missingTail = false
    const queue = [...segments]
    while (queue.length > 0) {
      const segment = queue.shift()!
      if (segment === '.') continue
      if (segment === '..') {
        if (missingTail) {
          throw fsError('ENOENT', `Cannot traverse parent directory through missing path: ${dir}`, dir)
        }
        dir = dirname(dir)
        continue
      }
      const next = join(dir, segment)
      if (missingTail) {
        dir = next
        continue
      }
      try {
        const resolved = await realpath(next)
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
        if (hops >= MAX_SYMLINK_DEPTH) {
          throw fsError('ELOOP', `Too many levels of symbolic links while resolving ${path}`, next)
        }
        hops += 1
        const subTarget = await readlink(next)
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
