/** Loaded only on supported Windows hosts. Never fall back to a path-based rename or delete. */
import { createRequire } from 'node:module'
import { parse, toNamespacedPath } from 'node:path'
import { plainFs } from './plain-fs.js'

const koffi = createRequire(import.meta.url)('koffi') as typeof import('koffi').default
const kernel = koffi.load('kernel32.dll')
const security = koffi.load('advapi32.dll')
const open = kernel.func('intptr __stdcall CreateFileW(str16 path, uint32 access, uint32 share, void *security, uint32 creation, uint32 flags, void *templateFile)')
const close = kernel.func('int __stdcall CloseHandle(intptr handle)')
const info = kernel.func('int __stdcall GetFileInformationByHandle(intptr handle, void *buffer)')
const streams = kernel.func('int __stdcall GetFileInformationByHandleEx(intptr handle, int kind, void *buffer, uint32 size)')
const driveType = kernel.func('uint32 __stdcall GetDriveTypeW(str16 drive)')
const volume = kernel.func('int __stdcall GetVolumeInformationByHandleW(intptr handle, void *label, uint32 size, void *serial, void *length, void *flags, void *type, uint32 count)')
const watch = kernel.func('intptr __stdcall FindFirstChangeNotificationW(str16 path, int subtree, uint32 filter)')
const stop = kernel.func('int __stdcall FindCloseChangeNotification(intptr handle)')
const wait = kernel.func('uint32 __stdcall WaitForSingleObject(intptr handle, uint32 timeout)')
const move = koffi.load('ntdll.dll').func('int32 __stdcall NtSetInformationFile(intptr handle, void *status, void *info, uint32 length, uint32 kind)')
const mkdir = kernel.func('int __stdcall CreateDirectoryW(str16 path, void *attributes)')
const free = kernel.func('void * __stdcall LocalFree(void *ptr)')
const token = security.func('int __stdcall OpenProcessToken(intptr process, uint32 access, void *result)')
const tokenInfo = security.func('int __stdcall GetTokenInformation(intptr token, int kind, void *buffer, uint32 length, void *written)')
const sidString = security.func('int __stdcall ConvertSidToStringSidW(void *sid, _Out_ void **text)')
const descriptor = security.func('int __stdcall ConvertStringSecurityDescriptorToSecurityDescriptorW(str16 text, uint32 revision, _Out_ void **sd, void *size)')
const securityInfo = security.func('uint32 __stdcall GetSecurityInfo(intptr handle, int type, uint32 fields, _Out_ void **owner, void *group, _Out_ void **acl, void *audit, _Out_ void **sd)')
const control = security.func('int __stdcall GetSecurityDescriptorControl(void *sd, void *control, void *revision)')
const getAce = security.func('int __stdcall GetAce(void *acl, uint32 index, _Out_ void **result)')
const equalSid = security.func('int __stdcall EqualSid(void *left, void *right)')

const DELETE = 0x10000
const READ_CONTROL = 0x20000
const OPEN_REPARSE = 0x02200000 // BACKUP_SEMANTICS | OPEN_REPARSE_POINT
const unavailable = () => new Error('The folder is busy, has a link or its identity or owner cannot be verified.')
const unsupported = () => new Error('Moving caches requires a local fixed NTFS drive and a verified Windows account.')
const valid = (handle: bigint) => handle !== -1n && handle !== 0n

function sid(pointer: unknown): string {
  const text = [null]
  if (!pointer || !sidString(pointer, text)) throw unsupported()
  try { return koffi.decode.string16(text[0]) } finally { free(text[0]) }
}

function user(): string {
  if (koffi.sizeof('intptr') !== 8) throw unsupported()
  const result = Buffer.alloc(8)
  if (!token(-1, 8 /* TOKEN_QUERY */, result)) throw unsupported()
  const handle = result.readBigInt64LE()
  try {
    const data = Buffer.alloc(512)
    if (!tokenInfo(handle, 1 /* TokenUser */, data, data.length, Buffer.alloc(4))) throw unsupported()
    return sid(koffi.decode(data, 'void *'))
  } finally { close(handle) }
}
const account = user()

/** SDDL can abbreviate an account SID or add auto-inheritance flags. Check the protection
 * and the actual trustee, inheritance and rights of the single allowed entry instead. */
function privateAcl(sd: unknown, owner: unknown, acl: unknown): boolean {
  const flags = Buffer.alloc(2), ace = [null]
  const required = 0x1004 // SE_DACL_PROTECTED | SE_DACL_PRESENT
  if (!control(sd, flags, Buffer.alloc(4)) || (flags.readUInt16LE() & required) !== required
    || !acl || koffi.decode(acl, 4, 'uint16_t') !== 1 /* ACL.AceCount */ || !getAce(acl, 0, ace) || !ace[0]) return false
  // ACCESS_ALLOWED_ACE has a four-byte ACE_HEADER, ACCESS_MASK and the trustee SID.
  const header = Buffer.from(koffi.decode(ace[0], 'uint8_t', 8))
  return header[0] === 0 && header[1] === 3 /* OBJECT_INHERIT | CONTAINER_INHERIT */
    && header.readUInt16LE(2) >= 16 && header.readUInt32LE(4) === 0x1f01ff /* FILE_ALL_ACCESS */
    && !!equalSid(owner, koffi.address(ace[0]) + 8n)
}

function verifyOwner(handle: bigint, privateFolder: boolean): void {
  const owner = [null], acl = [null], sd = [null]
  // SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION and optionally DACL_SECURITY_INFORMATION.
  if (securityInfo(handle, 1, privateFolder ? 5 : 1, owner, null, acl, null, sd) !== 0) throw unavailable()
  try {
    if (sid(owner[0]) !== account) throw new Error('The current Windows account must own the checkout and selected cache contents.')
    if (privateFolder && !privateAcl(sd[0], owner[0], acl[0])) throw new Error('Could not verify owner-only recovery permissions.')
  } finally { free(sd[0]) }
}

/** Set the owner and protected DACL at creation, even if the process defaults to a group owner. */
function withPrivateAttributes<T>(folder: boolean, create: (attributes: Buffer) => T): T {
  const sd = [null]
  const dacl = 'D:P(A;' + (folder ? 'OICI' : '') + ';FA;;;' + account + ')'
  if (!descriptor('O:' + account + dacl, 1, sd, null)) throw unsupported()
  try {
    const attributes = Buffer.alloc(24) // SECURITY_ATTRIBUTES, x64
    attributes.writeUInt32LE(attributes.length)
    attributes.writeBigUInt64LE(koffi.address(sd[0]), 8)
    return create(attributes)
  } finally { free(sd[0]) }
}

export function createPrivateFolder(path: string): void {
  if (!withPrivateAttributes(true, attributes => mkdir(toNamespacedPath(path), attributes))) {
    throw new Error('Could not create a new private recovery folder beside the checkout.')
  }
}

/** CREATE_NEW, held without delete sharing for the lifetime of the journal writer. */
export function createPrivateJournal(path: string) {
  const handle = withPrivateAttributes(false, attributes =>
    BigInt(open(toNamespacedPath(path), 0x40000000 /* GENERIC_WRITE */, 3, attributes, 1, 0x80, null)))
  if (!valid(handle)) throw new Error('Could not create a new private recovery journal.')
  return { close() { close(handle) } }
}

export interface PinnedFolder {
  handle: bigint
  device: bigint
  inode: bigint
  close(): void
}

/** A source is also a cwd probe. Holding DELETE and withholding delete sharing pins that exact name. */
export function pinFolder(path: string, kind: 'ancestor' | 'owned' | 'source' | 'destination' | 'probe'): PinnedFolder {
  const access = 0x81 /* LIST_DIRECTORY | READ_ATTRIBUTES */ | (kind === 'ancestor' || kind === 'probe' ? 0 : READ_CONTROL)
    | (kind === 'source' || kind === 'probe' ? DELETE : 0) | (kind === 'destination' ? 0x24 /* ADD_SUBDIRECTORY | TRAVERSE */ : 0)
  const handle = BigInt(open(toNamespacedPath(path), access, 3 /* share read and write */, null, 3, OPEN_REPARSE, null))
  if (!valid(handle)) throw unavailable()
  try {
    const data = Buffer.alloc(52) // BY_HANDLE_FILE_INFORMATION
    if (!info(handle, data) || (data.readUInt32LE() & 0x410) !== 0x10) throw unavailable()
    const device = BigInt(data.readUInt32LE(28))
    const inode = (BigInt(data.readUInt32LE(44)) << 32n) | BigInt(data.readUInt32LE(48))
    if (!inode) throw unavailable()
    if (kind !== 'probe' && kind !== 'ancestor') {
      verifyOwner(handle, kind === 'destination')
      const stat = plainFs.lstatSync(path, { bigint: true })
      if (!stat.isDirectory() || stat.ino !== inode || stat.dev !== device) throw unavailable()
    }
    let closed = false
    return { handle, device, inode, close: () => { if (!closed) close(handle); closed = true } }
  } catch (error) {
    close(handle)
    throw error
  }
}

export function verifyVolume(path: string, folder: PinnedFolder): void {
  const fs = Buffer.alloc(64), serial = Buffer.alloc(4)
  if (!/^[a-z]:\\/i.test(path) || driveType(parse(path).root) !== 3 /* DRIVE_FIXED */
    || !volume(folder.handle, null, 0, serial, null, null, fs, fs.length / 2)
    || fs.toString('utf16le').split('\0')[0] !== 'NTFS' || BigInt(serial.readUInt32LE()) !== folder.device) throw unsupported()
}

/** A mapped image can outlive its loading handle. Request write access on images as a sharing
 * check, without writing. OPEN_EXISTING never creates or truncates, and no reparse point is followed. */
export function checkCacheFile(path: string, inode: bigint): void {
  const image = /\.(?:dll|node|exe|pyd|ocx|sys)$/i.test(path)
  const handle = BigInt(open(toNamespacedPath(path), READ_CONTROL | 0x81 | (image ? 2 : 0), 0, null, 3, OPEN_REPARSE, null))
  if (!valid(handle)) throw unavailable()
  try {
    const data = Buffer.alloc(52)
    if (!info(handle, data) || (data.readUInt32LE() & 0x410)
      || ((BigInt(data.readUInt32LE(44)) << 32n) | BigInt(data.readUInt32LE(48))) !== inode) throw unavailable()
    verifyOwner(handle, false)
    // Only the unnamed data stream was measured. Refuse any additional streams.
    const stream = Buffer.alloc(128)
    if (!streams(handle, 7 /* FileStreamInfo */, stream, stream.length) || stream.readUInt32LE() !== 0
      || stream.readUInt32LE(4) !== 14 || stream.toString('utf16le', 24, 38) !== '::$DATA') throw unavailable()
  } finally { close(handle) }
}

/** Only a clean timeout means no change. An overflow also signals the notification. No last-access events. */
export function monitor(path: string, scope: 'checkout' | 'Git metadata' | 'selected cache') {
  const recursive = scope !== 'checkout'
  const handle = BigInt(watch(toNamespacedPath(path), Number(recursive), 0x11f /* names, attributes, size, write, security */))
  if (!valid(handle)) throw unavailable()
  return {
    check() {
      if (wait(handle, 0) !== 258) throw new Error('The ' + scope + ' changed. Inspect storage again.')
    },
    close() { stop(handle) },
  }
}

/** No source or destination path lookup. FileRenameInformation is relative to the pinned folder.
 * ReplaceIfExists is zero. FILE_RENAME_INFORMATION has a byte count, not a character count. */
export function moveFolder(source: PinnedFolder, destination: PinnedFolder, name: string): void {
  if (!name || /[\\/:\x00]/.test(name) || name === '.' || name === '..' || name.length > 255
    || source.device !== destination.device) throw unavailable()
  verifyOwner(destination.handle, true)
  const length = name.length * 2
  const rename = Buffer.alloc(20 + length)
  rename.writeBigInt64LE(destination.handle, 8)
  rename.writeUInt32LE(length, 16)
  rename.write(name, 20, 'utf16le')
  if (move(source.handle, Buffer.alloc(16), rename, rename.length, 10) !== 0) {
    throw new Error('Windows could not move the folder. It may be in use or the recovery name may already exist.')
  }
}
