import { createHash } from 'node:crypto'
import { constants, createReadStream } from 'node:fs'
import { copyFile, lstat, mkdir, mkdtemp, rmdir, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'

export type UpdateFormat = 'exe' | 'AppImage' | 'deb'

export function updateFormat(packaged: boolean, platform: NodeJS.Platform, arch: string,
  resources: string, env: NodeJS.ProcessEnv, packageType: string): UpdateFormat | null {
  if (!packaged) return null
  if (platform === 'win32') return 'exe'
  if (platform !== 'linux' || arch !== 'x64') return null
  // AppImage and deb share a build directory. Only trust APPIMAGE inside its own
  // mount, never when inherited by a deb launched from another AppImage.
  if (env.APPIMAGE && isAbsolute(env.APPIMAGE) && env.APPDIR && isAbsolute(env.APPDIR)
    && resolve(env.APPDIR) === dirname(resources)) return 'AppImage'
  return packageType === 'deb' ? 'deb' : null
}

export interface ReleaseInfo {
  version: string
  files: { url: string; sha512: string }[]
}

interface Artifact {
  version: string
  name: string
  sha512: string
}

export function releaseArtifact(info: ReleaseInfo, format: UpdateFormat): Artifact {
  const { version, files } = info
  const name = format === 'exe' ? `Copilot-CLI-Desktop-Setup-${version}.exe`
    : `Copilot-CLI-Desktop-${version}-${format === 'deb' ? 'amd64.deb' : 'x86_64.AppImage'}`
  // The updater chooses the first matching extension when it can't map CPU
  // names. Reject ambiguous lists rather than verifying a different entry.
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version) || !Array.isArray(files)
    || files.some(file => typeof file?.url !== 'string' || !/^[\w.-]+$/.test(file.url))) {
    throw new Error('Invalid release metadata.')
  }
  const matches = files.filter(file => file.url.toLowerCase().endsWith('.' + format.toLowerCase()))
  const file = matches[0]
  if (matches.length !== 1 || file?.url !== name || typeof file.sha512 !== 'string'
    || file.sha512.length !== 88 || Buffer.from(file.sha512, 'base64').length !== 64
    || Buffer.from(file.sha512, 'base64').toString('base64') !== file.sha512) {
    throw new Error(`Expected a single ${name} with a valid SHA-512 checksum.`)
  }
  return { version, name, sha512: file.sha512 }
}

export async function verifyArtifact(path: string, expected: Artifact): Promise<void> {
  if (!isAbsolute(path) || basename(path) !== expected.name) throw new Error('Unexpected update file.')
  try {
    if (!(await lstat(path)).isFile()) throw new Error('Unexpected update file.')
    const hash = createHash('sha512')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    if (hash.digest('base64') !== expected.sha512) throw new Error('Update SHA-512 checksum mismatch.')
  } catch (error) {
    // electron-updater reuses this session's file based on existence alone.
    // Invalidate only the expected installer, never a symlink's target.
    await unlink(path).catch(() => {})
    throw error
  }
}

export async function discardUnopenedDeb(copy: string): Promise<void> {
  await unlink(copy).catch(() => {})
  // Leave any files the user placed alongside the package alone.
  await rmdir(dirname(copy)).catch(() => {})
}

/** Give graphical package handlers a visible file outside the hidden updater cache. */
export async function stageDeb(path: string, expected: Artifact, downloads: string): Promise<string> {
  await mkdir(downloads, { recursive: true })
  const dir = await mkdtemp(join(downloads, 'Copilot-CLI-Desktop-'))
  const copy = join(dir, expected.name)
  try {
    await copyFile(path, copy, constants.COPYFILE_EXCL)
    await verifyArtifact(copy, expected)
    return copy
  } catch (error) {
    await rmdir(dir).catch(() => {})
    throw error
  }
}
