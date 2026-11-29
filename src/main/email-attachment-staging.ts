import { execFile } from 'node:child_process'
import { chmod, lstat, mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import type { OpenableEmailAttachment } from './file-email.js'
import { windowsSystemExecutable } from './resolve-copilot.js'

const exec = promisify(execFile)
const STAGE_NAME = /^attachment-[a-zA-Z0-9]{6}$/
const RETENTION_MS = 24 * 60 * 60 * 1_000
const MIN_OPEN_TIME_MS = 10 * 60 * 1_000
const MAX_STAGES = 24

async function privateDirectory(path: string) {
  const info = await lstat(path)
  if (!info.isDirectory() || info.isSymbolicLink() ||
      (process.getuid && (info.uid !== process.getuid() || (info.mode & 0o077) !== 0))) {
    throw new Error('The email attachment folder is not private')
  }
  return info
}

/** Windows ignores mkdir modes. Give the per-attachment directory an explicit current-user ACL before writing any bytes. */
async function protectWindowsDirectory(path: string): Promise<void> {
  if (process.platform !== 'win32') return
  const options = { timeout: 5_000, windowsHide: true }
  const { stdout } = await exec(windowsSystemExecutable('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], options)
  const sid = stdout.match(/\bS-1-(?:\d+-)+\d+\b/)?.[0]
  if (!sid) throw new Error('Could not identify the Windows user for attachment staging')
  await exec(windowsSystemExecutable('icacls.exe'), [path, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`], options)
}

async function markUntrusted(path: string): Promise<void> {
  if (process.platform === 'win32') await writeFile(`${path}:Zone.Identifier`, '[ZoneTransfer]\r\nZoneId=3\r\n', { flag: 'wx' })
  else if (process.platform === 'darwin') {
    const timestamp = Math.floor(Date.now() / 1_000).toString(16)
    await exec('/usr/bin/xattr', ['-w', 'com.apple.quarantine', `0081;${timestamp};Copilot CLI Desktop;`, path], { timeout: 5_000 })
  }
}

const removeStage = (path: string): Promise<void> => rm(path, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
const stagingRoot = (userData: string): string => join(userData, 'email-attachments')

/** Reap expired stages and make space for a new open by evicting older copies first. */
export async function pruneEmailAttachments(userData: string, now = Date.now(), maxRetained = MAX_STAGES): Promise<number> {
  const root = stagingRoot(userData)
  try { await privateDirectory(root) } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0
    throw error
  }
  const stages: { path: string; mtimeMs: number }[] = []
  for (const entry of await readdir(root, { withFileTypes: true })) {
    if (!STAGE_NAME.test(entry.name) || !entry.isDirectory() || entry.isSymbolicLink()) continue
    const path = join(root, entry.name)
    const mtimeMs = await privateDirectory(path).then(info => info.mtimeMs, () => Infinity)
    stages.push({ path, mtimeMs })
  }
  let retained = stages.length
  for (const stage of stages.sort((left, right) => left.mtimeMs - right.mtimeMs)) {
    const age = now - stage.mtimeMs
    if (age < MIN_OPEN_TIME_MS || (age < RETENTION_MS && retained <= maxRetained)) break
    // Locked files remain eligible for a later cleanup.
    try { await privateDirectory(stage.path); await removeStage(stage.path); retained-- } catch { /* Keep looking. */ }
  }
  return retained
}

/** shell.openPath reports launch, so keep the read-only copy available for the external app's asynchronous read. */
export async function openStagedEmailAttachment(userData: string, attachment: OpenableEmailAttachment,
  open: (path: string) => Promise<string>): Promise<void> {
  const root = stagingRoot(userData)
  await mkdir(root, { recursive: true, mode: 0o700 })
  if (await pruneEmailAttachments(userData, Date.now(), MAX_STAGES - 1) >= MAX_STAGES) {
    throw new Error('Too many email attachments were opened recently. Try again in a few minutes.')
  }
  const stage = await mkdtemp(join(root, 'attachment-'))
  try {
    await privateDirectory(stage)
    await protectWindowsDirectory(stage)
    const path = join(stage, `attachment.${attachment.extension}`)
    await writeFile(path, attachment.bytes, { flag: 'wx', mode: 0o600 })
    await markUntrusted(path)
    await chmod(path, 0o400)
    const failure = await open(path)
    if (failure) throw new Error(failure)
  } catch (error) {
    await removeStage(stage).catch(() => undefined)
    throw error
  }
}
