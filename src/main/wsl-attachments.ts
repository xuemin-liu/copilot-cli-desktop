import { randomBytes, randomUUID } from 'node:crypto'
import { posix, win32 } from 'node:path'
import { WslClient } from './wsl-client.js'
import { attachmentDirectory, attachmentLimit, attachmentName, fileIdentity, maxFiles, readAttachment,
  tooLarge, windowsAttachmentPath, type AttachmentSource } from './wsl-attachment-file.js'
import type { WslLocation } from './wsl-location.js'
import type { NewSessionOptions } from './session-name.js'
import type { PtySession } from './pty-session.js'
import { taskPasteSequence } from './session-task.js'
import type { PromptDraft } from './session-name-sync.js'
import type { SessionCli } from './session-cli.js'
import type { ScreenActivity } from './types.js'

/** Linux sessions have no host event log. Use the working frame to settle the last submission
 * on the tracker that received the keystrokes. Never infer a conversation ID from screen activity. */
export function wslPromptActivity(cli: SessionCli, activity: ScreenActivity | null, copilot: PromptDraft | undefined,
  other: PromptDraft | undefined): void {
  if (activity !== 'working') return
  const draft = cli === 'copilot' ? copilot : other
  draft?.commandOpensNoDialog()
}

/** WSL has no store monitor to disambiguate a submitted history recall. Confirm this paste only,
 * without clearing the conservative conversation guard used for automatic delivery. */
export function attachmentDraft(draft: PromptDraft, output: number | undefined) {
  if (!draft.canQuote || draft.explicitResumePending) throw new Error('Wait for an ordinary prompt in the intended conversation.')
  return { revision: draft.revision, output, empty: draft.empty, confirmRecipient: draft.awaitingConversation }
}

export type FileTarget = { tabId: string; processId: number | null; sessionId: string | null }
  | { profileId: string; title: string | null; options: NewSessionOptions }
export type FileChoice = { linux: string } | { grant: string; label: string }
export type PendingFile = { label: string; path: string }
export type FilePicker = { token: string; folder: string; pending: PendingFile[]; error?: string }
export type FileAction = { kind: 'windows' | 'cancel' | 'insert' } | { kind: 'list'; path: string }
  | { kind: 'stage'; files: FileChoice[] } | { kind: 'remove'; path: string }

export class WindowsChoices {
  private grants = new Map<string, { path: string; stat: Awaited<ReturnType<typeof fileIdentity>> }>()

  async choose(paths: string[]): Promise<FileChoice[]> {
    if (paths.length > maxFiles) throw new Error(tooLarge)
    const selected = await Promise.all(paths.map(async path => {
      if (!windowsAttachmentPath(path)) throw new Error('Choose a local Windows file. For WSL files, use the Linux folder list.')
      const stat = await fileIdentity(path).catch(() => { throw new Error('Choose an accessible Windows file without links.') })
      if (stat.size > BigInt(attachmentLimit)) throw new Error(tooLarge)
      return { path, stat }
    }))
    return selected.map(entry => {
      const grant = randomUUID()
      this.grants.set(grant, entry)
      return { grant, label: entry.path }
    })
  }

  async resolve(files: FileChoice[]) {
    if (!Array.isArray(files) || !files.length || files.length > maxFiles) throw new Error(tooLarge)
    const sources: AttachmentSource[] = []
    const labels: string[] = []
    let remaining = attachmentLimit
    for (const file of files) {
      if ('linux' in file) {
        const path = file.linux
        if (typeof path !== 'string' || !path || path.length > 4096 || /[\\\p{Cc}\p{Cf}]/u.test(path)
          || path.split('/').some(part => !part || part === '.' || part === '..')) throw new Error('Invalid Linux file selection.')
        sources.push({ linux: path })
        labels.push(path)
      } else {
        const entry = this.grants.get(file.grant)
        if (!entry || entry.path !== file.label) throw new Error('Select the Windows file again.')
        const data = await readAttachment(entry.path, remaining, entry.stat).catch(error => {
          const reason = error instanceof Error && !('code' in error) ? error.message : 'Cannot read this Windows file.'
          throw new Error(win32.basename(entry.path) + ': ' + reason)
        })
        remaining -= data.length
        sources.push({ name: win32.basename(entry.path), base64: data.toString('base64') })
        labels.push(entry.path)
      }
    }
    return { sources, labels }
  }
}

export class AttachmentBatch {
  private channel: WslClient
  private files: PendingFile[] = []
  constructor(target: WslLocation, disconnected: () => void, selection: WslClient['toolSelection'] | (() => WslClient)) {
    this.channel = typeof selection === 'function' ? selection() : new WslClient('attachments', target, { disconnected, toolSelection: selection })
  }

  get pending(): PendingFile[] { return this.files }
  get closed(): boolean { return this.channel.closed }
  close(): void { this.channel.close() }

  private check(paths: string[], expected: PendingFile[]): void {
    if (this.closed || expected !== this.files || !Array.isArray(paths) || paths.length !== expected.length
      || expected.some((item, i) => paths[i] !== item.path)) throw new Error('Linux attachments changed. Select them again.')
  }

  async stage(input: Awaited<ReturnType<WindowsChoices['resolve']>>, current: () => void): Promise<void> {
    const id = randomBytes(16).toString('hex')
    this.files = input.sources.map((source, index) => ({
      label: input.labels[index]!,
      path: attachmentDirectory(id) + '/' + attachmentName(index, 'linux' in source ? posix.basename(source.linux) : source.name),
    }))
    try {
      const paths = await this.channel.call({ op: 'attachment-stage', id, files: input.sources }, current)
      current()
      this.check(paths, this.files)
    } catch (error) { this.close(); throw error }
  }

  async remove(path: string): Promise<void> {
    if (!this.files.some(file => file.path === path)) throw new Error('Unknown attachment.')
    await this.channel.call({ op: 'attachment-remove', key: posix.basename(path) })
    this.files = this.files.filter(file => file.path !== path)
  }

  async verify(): Promise<string> {
    const files = this.files
    const paths = await this.channel.call({ op: 'attachment-check' })
    this.check(paths, files)
    return ' ' + files.map(file => file.path).join(' ') + ' '
  }
}

/** Tied to the live PTY, independent of saved tabs, window moves and session discovery. */
export class SessionAttachments {
  pending: AttachmentBatch | undefined
  private retained = new Set<AttachmentBatch>()
  error = ''

  checkCapacity(): void {
    if (this.pending) throw new Error('Insert or remove your pending attachments first.')
    if (this.retained.size >= 4) throw new Error('This session already has four batches of files. Start a new session to attach more.')
  }

  begin(batch: AttachmentBatch): void {
    this.checkCapacity()
    if (batch.closed) throw new Error('The attachment channel closed. Select the files again.')
    this.error = ''
    this.pending = batch
  }

  disconnected(batch: AttachmentBatch): boolean {
    if (this.pending === batch) this.pending = undefined
    else if (!this.retained.delete(batch)) return false
    this.error = 'The Linux copies disconnected. Select the affected files again.'
    return true
  }

  discard(): void {
    const batch = this.pending
    this.pending = undefined
    batch?.close()
  }

  insert(batch: AttachmentBatch): void {
    if (batch !== this.pending || batch.closed || !batch.pending.length) throw new Error('Select the files again.')
    this.pending = undefined
    this.retained.add(batch)
  }

  async confirmInsert(batch: AttachmentBatch, prompt: () => ReturnType<typeof attachmentDraft>,
    confirm: (files: PendingFile[], confirmRecipient: boolean) => Promise<boolean>, verifyTarget: () => Promise<unknown>, write: (paste: string) => void): Promise<boolean> {
    const before = prompt()
    const selected = batch.pending
    if (!await confirm(selected, before.confirmRecipient)) return false
    await verifyTarget()
    const text = await batch.verify()
    const after = prompt()
    if (before.revision !== after.revision || before.output !== after.output || selected !== batch.pending
      || before.confirmRecipient !== after.confirmRecipient || before.empty !== after.empty) {
      throw new Error('The prompt or selection changed. Check it and try again.')
    }
    this.insert(batch)
    // A leading absolute path alone looks like a slash command to both the CLI and the draft tracker.
    write(taskPasteSequence(after.empty ? 'Files' + text : text))
    return true
  }

  close(): void {
    this.discard()
    const retained = [...this.retained]
    this.retained.clear()
    for (const batch of retained) batch.close()
  }
}

export const sessionAttachments = new WeakMap<PtySession, SessionAttachments>()
