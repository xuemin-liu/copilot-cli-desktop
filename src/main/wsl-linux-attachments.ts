import { constants } from 'node:fs'
import { lstat, mkdir, open, realpath, rmdir, unlink, type FileHandle } from 'node:fs/promises'
import { basename } from 'node:path'
import { attachmentDirectory, attachmentLimit, attachmentName, attachmentType, fileIdentity, maxFiles,
  readAttachment, tooLarge, unchangedFile, type AttachmentSource } from './wsl-attachment-file.js'
import { workspaceFolderEntry } from './workspace-folder.js'

/** One connection owns exactly one batch. All file operations stay relative to the pinned directory. */
export class LinuxAttachments {
  private directory?: FileHandle
  private path = ''
  private files = new Map<string, Awaited<ReturnType<typeof fileIdentity>>>()

  private entry(name: string): string { return '/proc/self/fd/' + this.directory!.fd + '/' + name }

  private async owned(): Promise<boolean> {
    if (!this.directory) return false
    const dir = await this.directory.stat({ bigint: true })
    const info = await lstat(this.path, { bigint: true })
    return info.dev === dir.dev && info.ino === dir.ino && info.isDirectory() && (info.mode & 0o777n) === 0o700n
  }

  async stage(root: string, id: string, files: AttachmentSource[]): Promise<string[]> {
    if (this.path || !Array.isArray(files) || !files.length || files.length > maxFiles) throw new Error(tooLarge)
    if (await realpath('/tmp') !== '/tmp') throw new Error('Linux temporary storage is unavailable.')
    const path = attachmentDirectory(id)
    await mkdir(path, { mode: 0o700 })
    this.path = path
    this.directory = await open(path, constants.O_DIRECTORY | constants.O_NOFOLLOW)
    if (!await this.owned()) throw new Error('Private Linux storage is unavailable.')
    let remaining = attachmentLimit
    for (const [i, source] of files.entries()) {
      try {
        let data: Buffer
        let name: string
        if ('linux' in source) {
          const entry = await workspaceFolderEntry(root, source.linux, 'file')
          if (!entry.ok || entry.realRoot !== root || entry.canonical !== source.linux) throw new Error('Choose a file inside the selected Linux folder without links.')
          name = basename(source.linux)
          data = await readAttachment(entry.absolute, remaining)
        } else {
          name = source.name
          data = Buffer.from(source.base64, 'base64')
          if (data.length > remaining) throw new Error(tooLarge)
          if (data.toString('base64') !== source.base64) throw new Error('Incomplete Windows file transfer.')
          attachmentType(name, data)
        }
        remaining -= data.length
        const key = attachmentName(i, name)
        const file = await open(this.entry(key), 'wx', 0o600)
        try {
          this.files.set(key, await file.stat({ bigint: true }))
          await file.writeFile(data)
          this.files.set(key, await file.stat({ bigint: true }))
        } finally { await file.close() }
      } catch (error) {
        throw new Error('File ' + (i + 1) + ': ' + (error instanceof Error && !('code' in error)
          ? error.message : 'Cannot read the file or write its Linux copy. Check access and free space.'))
      }
    }
    return this.verify()
  }

  async verify(): Promise<string[]> {
    if (!await this.owned()) throw new Error('The Linux attachment folder changed.')
    const paths: string[] = []
    for (const [key, identity] of this.files) {
      const file = await lstat(this.entry(key), { bigint: true })
      if (!file.isFile() || file.nlink !== 1n || (file.mode & 0o777n) !== 0o600n || !unchangedFile(identity, file)) {
        throw new Error('A Linux attachment changed. Select the files again.')
      }
      paths.push(this.path + '/' + key)
    }
    return paths
  }

  async remove(key: string): Promise<void> {
    const identity = this.files.get(key)
    if (!identity) throw new Error('Unknown attachment.')
    try {
      const file = await lstat(this.entry(key), { bigint: true })
      if (file.isFile() && identity.dev === file.dev && identity.ino === file.ino) await unlink(this.entry(key))
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
    this.files.delete(key)
  }

  async close(): Promise<void> {
    if (!this.directory) return
    try {
      for (const key of this.files.keys()) await this.remove(key).catch(() => {})
      if (await this.owned()) await rmdir(this.path)
    } finally { await this.directory.close() }
  }
}
