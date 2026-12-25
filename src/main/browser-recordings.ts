// Finished workflow recordings, kept per project and owner in memory until they are discarded, evicted, or the owner's
// session is released. Only recordings the user added to a session's prompt are served to that session's CLI.
import type { RecordingExport, RecordingLog, RecordingSummary } from './browser-recording.js'

export const MAX_RECORDINGS_PER_OWNER = 10
/** The owner of a recording made on a workspace tab while no CLI session was in front: it can be saved, not shared. */
export const WORKSPACE_RECORDING_OWNER = '\u0000workspace'

interface Entry {
  log: RecordingLog
  /** Stopped and not yet reviewed: the panel shows it for review. */
  pending: boolean
  /** Whether element labels stay in what the CLI reads (the review panel's choice when it was shared). */
  sharedLabels: boolean
  used: number
}

export class RecordingRegistry {
  private readonly entries = new Map<string, Entry[]>()
  private clock = 0

  private key(profileId: string, owner: string): string { return `${profileId}\u0000${owner}` }

  /** Keeps a stopped recording for review; the least recently used beyond the limit is dropped. */
  add(profileId: string, owner: string, log: RecordingLog): void {
    const key = this.key(profileId, owner)
    const list = (this.entries.get(key) ?? []).filter(entry => entry.log.id !== log.id)
    list.push({ log, pending: true, sharedLabels: log.options.labels, used: ++this.clock })
    while (list.length > MAX_RECORDINGS_PER_OWNER) {
      const oldest = list.reduce((least, entry) => entry.used < least.used ? entry : least)
      list.splice(list.indexOf(oldest), 1)
    }
    this.entries.set(key, list)
  }

  get(profileId: string, owner: string, id: string): RecordingLog {
    const entry = this.entries.get(this.key(profileId, owner))?.find(item => item.log.id === id)
    if (!entry) throw new Error('This recording is no longer available.')
    entry.used = ++this.clock
    return entry.log
  }

  /** The newest recording of the owner still waiting for review, if any. */
  pending(profileId: string, owner: string): RecordingLog | null {
    const list = this.entries.get(this.key(profileId, owner)) ?? []
    return [...list].reverse().find(entry => entry.pending)?.log ?? null
  }

  /** That recording when it still waits for review, without counting this as a use: page windows look it up on every
   * browser change, which must not decide what is evicted. */
  pendingById(profileId: string, owner: string, id: string): RecordingLog | null {
    const entry = this.entries.get(this.key(profileId, owner))?.find(item => item.log.id === id)
    return entry?.pending ? entry.log : null
  }

  /** The review is over (added to the prompt, saved and closed): the recording stays available to its session. */
  reviewed(profileId: string, owner: string, id: string): void {
    const entry = this.entries.get(this.key(profileId, owner))?.find(item => item.log.id === id)
    if (entry) entry.pending = false
  }

  share(profileId: string, owner: string, id: string, labels: boolean): void {
    const entry = this.entries.get(this.key(profileId, owner))?.find(item => item.log.id === id)
    if (!entry) throw new Error('This recording is no longer available.')
    // Only from its review: a review closed or shared meanwhile is not opened to the CLI again, nor its label choice changed.
    if (!entry.pending) throw new Error('This recording review was closed, so it was not shared.')
    entry.log.shared = true
    entry.sharedLabels = labels
    entry.pending = false
    entry.used = ++this.clock
  }

  remove(profileId: string, owner: string, id: string): void {
    const key = this.key(profileId, owner)
    const list = (this.entries.get(key) ?? []).filter(entry => entry.log.id !== id)
    if (list.length) this.entries.set(key, list); else this.entries.delete(key)
  }

  /** The owner's session was released: its recordings go with it. */
  dropOwner(profileId: string, owner: string): void { this.entries.delete(this.key(profileId, owner)) }

  dropProject(profileId: string): void {
    for (const key of [...this.entries.keys()]) if (key.startsWith(`${profileId}\u0000`)) this.entries.delete(key)
  }

  /** What the owner's CLI may list: only recordings the user added to the prompt. `readable` narrows them to one process. */
  shared(profileId: string, owner: string, now: number, readable: (log: RecordingLog) => boolean = () => true): (Pick<RecordingSummary, 'id' | 'name' | 'actionCount' | 'pageCount' | 'gapCount'> & { durationMs: number; startedAt: string })[] {
    return (this.entries.get(this.key(profileId, owner)) ?? []).filter(entry => entry.log.shared && readable(entry.log)).map(entry => {
      const summary = entry.log.summary(now)
      return { id: summary.id, name: summary.name, actionCount: summary.actionCount, pageCount: summary.pageCount, gapCount: summary.gapCount,
        durationMs: summary.elapsedMs, startedAt: new Date(entry.log.startedAt).toISOString() }
    })
  }

  /** One shared recording as the CLI reads it, with the label choice made when it was shared. */
  sharedExport(profileId: string, owner: string, id: string, now: number, readable: (log: RecordingLog) => boolean = () => true): RecordingExport {
    const entry = (this.entries.get(this.key(profileId, owner)) ?? []).find(item => item.log.id === id && item.log.shared && readable(item.log))
    if (!entry) throw new Error('Recording not found. Only recordings the user added to this session\'s prompt can be read; run recordings to list them.')
    return entry.log.export(now, { labels: entry.sharedLabels })
  }
}
