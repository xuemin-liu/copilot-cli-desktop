import { createRequire } from 'node:module'
import { resolve } from 'node:path'

const IS_WINDOWS = process.platform === 'win32'
const WIN_FILE_ATTRIBUTE_DIRECTORY = 0x10
const WIN_FILE_ATTRIBUTE_REPARSE_POINT = 0x400
export const WIN_IO_REPARSE_TAG_MOUNT_POINT = 0xa0000003
export const WIN_IO_REPARSE_TAG_SYMLINK = 0xa000000c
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
  shortName: string
}

export function inspectWindowsPath(path: string): WindowsReparseInfo | null {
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
      shortName: data.toString('utf16le', 564, 592).split('\0', 1)[0]!,
    }
  } finally {
    api.findClose(handle)
  }
}
