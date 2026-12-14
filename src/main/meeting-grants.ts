import { readFile } from 'node:fs/promises'
import { writeFileAtomic } from './atomic-file.js'
import { pathKey } from './host-path.js'

/**
 * What a person is asked when an outside agent wants something it could take on its own word otherwise: to attach the
 * uncommitted changes of a folder it named, or to read the changes a meeting shares after joining with only the
 * meeting's id. The meeting tools need no invitation and no sign-in, so any program on this computer can call them;
 * these two are the places where that reaches a person's work.
 */
export interface GrantQuestion {
  kind: 'attach-changes' | 'read-changes'
  /** The agent, by the name it gave. A name is not proof of who is asking, and the question says so. */
  agent: string
  /** For `attach-changes`: the folder, as the system names it. */
  folder: string | null
  /** For `read-changes`: the meeting. */
  meetingId: string | null
}

export type GrantAnswer = 'deny' | 'once' | 'always'

/**
 * What a request gets: the person allowed it, refused it (or could not be asked), or another question of the meeting tools
 * is on the person's screen, so this one was not put. Busy is not a no: asked again later, the person may say yes.
 */
export type GrantOutcome = 'allowed' | 'denied' | 'busy'

export interface MeetingGrantOptions {
  /** Where "always for this folder" is kept. */
  file: string
  /** Shows the question and waits for the person. `always` is offered only for a folder. Throws or denies when nobody can be asked. */
  ask(question: GrantQuestion): Promise<GrantAnswer>
  /** The folder as the system names it, so two spellings of one folder are one answer. */
  canonical(folder: string): Promise<string>
  now?: () => number
}

/** After a "no", the same question is not put again for this long: a program must not be able to wear a person down. */
export const GRANT_DENIAL_MS = 5 * 60_000
const MAX_REMEMBERED = 200

export class MeetingGrants {
  private remembered: Promise<Set<string>> | null = null
  private asking = false
  private readonly denied = new Map<string, number>()
  private writes: Promise<void> = Promise.resolve()

  constructor(private readonly options: MeetingGrantOptions) {}

  private now(): number { return this.options.now?.() ?? Date.now() }

  private load(): Promise<Set<string>> {
    // Concurrent first requests must share the same mutable set. Otherwise a second
    // read can replace the set that receives the person's answer to the first dialog.
    return this.remembered ??= this.readFolders()
  }

  private async readFolders(): Promise<Set<string>> {
    // A file that is missing or damaged remembers nothing; it never counts as a yes.
    const saved = await readFile(this.options.file, 'utf8').then(text => JSON.parse(text) as unknown).catch(() => null)
    const folders = saved && typeof saved === 'object' && !Array.isArray(saved) && Array.isArray((saved as { folders?: unknown }).folders) ? (saved as { folders: unknown[] }).folders : []
    return new Set(folders.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0 && entry.length <= 4096).slice(0, MAX_REMEMBERED))
  }

  /**
   * One question at a time, and none again soon after a "no". Anything that goes wrong is a "no". `wanted` is asked right
   * before the window opens: a request nobody waits for any more is not put, and nothing is recorded for it.
   */
  private async put(key: string, question: GrantQuestion, wanted: () => boolean = () => true): Promise<GrantAnswer | 'busy'> {
    const refusedAt = this.denied.get(key)
    if (refusedAt !== undefined && this.now() - refusedAt < GRANT_DENIAL_MS) return 'deny'
    // Another question is on screen: this one is not put and nothing is recorded, so it can be put once that one is answered.
    if (this.asking || !wanted()) return 'busy'
    this.asking = true
    try {
      const answer = await this.options.ask(question).catch(() => 'deny' as const)
      if (answer === 'deny') {
        this.denied.set(key, this.now())
        if (this.denied.size > 500) this.denied.delete(this.denied.keys().next().value as string)
      } else this.denied.delete(key)
      return answer
    } finally { this.asking = false }
  }

  /** May this agent attach the uncommitted changes of the folder it named? */
  async attachChanges(agent: string, folder: string, wanted?: () => boolean): Promise<GrantOutcome> {
    let canonical: string
    try { canonical = await this.options.canonical(folder) } catch { return 'denied' }
    const key = pathKey(canonical)
    const remembered = await this.load()
    if (remembered.has(key)) return 'allowed'
    const answer = await this.put(`attach\0${key}`, { kind: 'attach-changes', agent, folder: canonical, meetingId: null }, wanted)
    if (answer === 'always') {
      remembered.add(key)
      while (remembered.size > MAX_REMEMBERED) remembered.delete(remembered.values().next().value as string)
      const body = JSON.stringify({ version: 1, folders: [...remembered] }, null, 2)
      this.writes = this.writes.then(() => writeFileAtomic(this.options.file, body)).catch(() => undefined)
      await this.writes
    }
    return grantOutcome(answer)
  }

  /** May this agent, which joined with only the meeting's id, read the changes the meeting shares? */
  async readChanges(agent: string, meetingId: string, wanted?: () => boolean): Promise<GrantOutcome> {
    // A "no" is remembered for the meeting, not the seat: a seat costs a caller nothing to take again, and a new one
    // must not bring the question back.
    return grantOutcome(await this.put(`read\0${meetingId}`, { kind: 'read-changes', agent, folder: null, meetingId }, wanted))
  }

  /** Folders whose changes may always be attached, for a settings view or a test. */
  async rememberedFolders(): Promise<string[]> { return [...await this.load()] }
}

function grantOutcome(answer: GrantAnswer | 'busy'): GrantOutcome {
  return answer === 'busy' ? 'busy' : answer === 'deny' ? 'denied' : 'allowed'
}
