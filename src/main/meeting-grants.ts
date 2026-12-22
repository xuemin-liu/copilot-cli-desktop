import { readFile } from 'node:fs/promises'
import { writeFileAtomic } from './atomic-file.js'
import { pathKey } from './host-path.js'
import { wslKey, type WslLocation } from './wsl-location.js'
import { reviewRepository } from './wsl-review-repo.js'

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
type Ask = () => Promise<GrantAnswer | 'busy'>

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
  /** Persistence is optional for an allowed meeting. A failed save has no effect on future meetings. */
  saveFailed?(): void
  now?: () => number
}

/** After a "no", the same question is not put again for this long: a program must not be able to wear a person down. */
export const GRANT_DENIAL_MS = 5 * 60_000
const MAX_REMEMBERED = 200

export interface SavedCheckout {
  workspace: string
  repository: string
  id: string
  fingerprint: string
}

export interface UnattendedReview extends SavedCheckout {
  profileId: string
  settings: string
  scope: 'root' | 'worktrees'
}

interface Saved {
  folders: string[]
  wslFolders: string[]
  checkouts: SavedCheckout[]
  unattended: UnattendedReview[]
}

function empty(): Saved { return { folders: [], wslFolders: [], checkouts: [], unattended: [] } }
function name(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 8192
}
function checkout(value: unknown): value is SavedCheckout {
  const c = value as Partial<SavedCheckout> | null
  return !!c && name(c.workspace) && name(c.repository) && name(c.id) && name(c.fingerprint) && /^[0-9a-f]{64}$/.test(c.fingerprint)
}

function unattended(value: unknown): value is UnattendedReview {
  const entry = value as UnattendedReview
  return checkout(entry) && name(entry.profileId) && reviewRepository(entry.repository, true) === entry.repository
    && name(entry.settings) && /^[0-9a-f]{64}$/.test(entry.settings)
    && (entry.scope === 'root' || entry.scope === 'worktrees')
}

export class MeetingGrants {
  private remembered: Promise<Saved> | null = null
  private generation = 0
  private readonly revisions = new Map<string, number>()
  private asking = false
  private readonly denied = new Map<string, number>()
  private writes: Promise<void> = Promise.resolve()

  constructor(private readonly options: MeetingGrantOptions) {}

  private now(): number { return this.options.now?.() ?? Date.now() }

  private load(): Promise<Saved> {
    return this.remembered ??= this.read()
  }

  private async read(): Promise<Saved> {
    const saved = await readFile(this.options.file, 'utf8').then(text => JSON.parse(text)).catch(() => null)
    if (![1, 2, 3].includes(saved?.version)) return empty()
    return {
      folders: Array.isArray(saved.folders) ? saved.folders.filter(name).slice(-MAX_REMEMBERED) : [],
      wslFolders: saved.version >= 2 && Array.isArray(saved.wslFolders) ? saved.wslFolders.filter(name).slice(-MAX_REMEMBERED) : [],
      checkouts: saved.version >= 2 && Array.isArray(saved.checkouts) ? saved.checkouts.filter(checkout).slice(-MAX_REMEMBERED) : [],
      unattended: saved.version === 3 && Array.isArray(saved.unattended) ? saved.unattended.filter(unattended).slice(-MAX_REMEMBERED) : [],
    }
  }

  /** Serialize changes across all lists. Check again immediately before each atomic rename. */
  private update(change: (old: Saved) => Saved, wanted = () => true): Promise<void> {
    const save = this.writes.then(async () => {
      const old = await this.load()
      if (!wanted()) return
      const next = change(old)
      if (next === old) return
      await writeFileAtomic(this.options.file, JSON.stringify({ version: 3, ...next }, null, 2), 0o600, async () => {
        if (!wanted()) throw new Error('Meeting request ended.')
      })
      this.remembered = Promise.resolve(next)
    })
    this.writes = save.catch(() => {})
    return save
  }

  /** Forgetting permissions also cancels pending requests that could restore an old choice. */
  guard(wanted: () => boolean): () => boolean {
    const generation = this.generation
    return () => generation === this.generation && wanted()
  }

  clear(): Promise<void> {
    this.generation++
    return this.update(empty)
  }

  /** A live approval is still good for this meeting if saving its optional preference fails. */
  private async remember(change: (old: Saved) => Saved, current: () => boolean): Promise<void> {
    try { await this.update(change, current) }
    catch { if (current()) this.options.saveFailed?.() }
  }

  forgetWorkspace(id: string, target?: WslLocation): Promise<void> {
    this.invalidate(id)
    const workspace = target && wslKey(target)
    return this.update(old => {
      const checkouts = old.checkouts.filter(c => c.id !== id && c.workspace !== workspace)
      const wslFolders = old.wslFolders.filter(path => path !== workspace)
      const unattended = old.unattended.filter(c => c.id !== id && c.profileId !== id && c.workspace !== workspace)
      return checkouts.length === old.checkouts.length && wslFolders.length === old.wslFolders.length && unattended.length === old.unattended.length
        ? old : { ...old, checkouts, wslFolders, unattended }
    })
  }

  private invalidate(id: string): void {
    this.revisions.set(id, (this.revisions.get(id) ?? 0) + 1)
  }

  reviewGuard(profileId: string, windowsId: string, current: () => boolean): () => boolean {
    const profile = this.revisions.get(profileId), windows = this.revisions.get(windowsId)
    return this.guard(() => profile === this.revisions.get(profileId) && windows === this.revisions.get(windowsId) && current())
  }

  async unattendedReviews(): Promise<readonly UnattendedReview[]> {
    await this.writes
    return (await this.load()).unattended
  }

  async setUnattended(profileId: string, grant?: UnattendedReview, current = () => true): Promise<void> {
    if (grant && (!unattended(grant) || grant.profileId !== profileId)) throw new Error('Invalid review permission.')
    if (!grant) this.invalidate(profileId)
    await this.update(old => {
      const entries = old.unattended.filter(c => c.profileId !== profileId)
      if (grant) {
        if (entries.length >= MAX_REMEMBERED) throw new Error('Remove an unused review permission first.')
        entries.push(grant)
      }
      return { ...old, unattended: entries }
    }, current)
    if (grant) {
      if (!current()) throw new Error('The review settings changed. Try again.')
      this.invalidate(profileId)
    }
  }

  async savedCheckout(target: WslLocation, repository: string): Promise<SavedCheckout | undefined> {
    await this.writes
    return (await this.load()).checkouts.find(c => c.workspace === wslKey(target) && c.repository === repository)
  }

  rememberCheckout(target: WslLocation, repository: string, choice: Pick<SavedCheckout, 'id' | 'fingerprint'>, wanted: () => boolean): Promise<void> {
    const entry = { workspace: wslKey(target), repository, id: choice.id, fingerprint: choice.fingerprint }
    return this.remember(old => {
      const others = old.checkouts.filter(c => c.workspace !== entry.workspace || c.repository !== repository)
      return { ...old, checkouts: [...others, entry].slice(-MAX_REMEMBERED) }
    }, this.guard(wanted))
  }

  /**
   * One question at a time, and none again soon after a "no". Anything that goes wrong is a "no". `wanted` is asked right
   * before the window opens: a request nobody waits for any more is not put, and nothing is recorded for it.
   */
  private async put(key: string, ask: Ask, wanted = () => true, valid = () => true): Promise<GrantAnswer | 'busy'> {
    const refusedAt = this.denied.get(key)
    if (refusedAt !== undefined && this.now() - refusedAt < GRANT_DENIAL_MS) return 'deny'
    // Another question is on screen: this one is not put and nothing is recorded, so it can be put once that one is answered.
    if (this.asking || !wanted() || !valid()) return 'busy'
    this.asking = true
    try {
      const answer = await ask().catch(() => 'deny' as const)
      if (!valid()) return 'deny'
      if (answer === 'busy') return 'busy'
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
    return this.attach('folders', pathKey(canonical), () => this.options.ask({ kind: 'attach-changes', agent, folder: canonical, meetingId: null }), wanted)
  }

  /** Only the owning Desktop profile supplies this identity. Linux roots are case-sensitive even on Windows. */
  attachWslChanges(target: WslLocation, ask: Ask, valid: () => boolean, wanted = valid): Promise<GrantOutcome> {
    return this.attach('wslFolders', wslKey(target), ask, wanted, valid)
  }

  private async attach(list: 'folders' | 'wslFolders', key: string, ask: Ask, wanted = () => true, valid = () => true): Promise<GrantOutcome> {
    const current = this.guard(valid)
    await this.writes
    const remembered = await this.load()
    if (remembered[list].includes(key)) return current() ? 'allowed' : 'denied'
    const answer = await this.put(list + '\0' + key, ask, wanted, current)
    if (answer === 'always') {
      await this.remember(old => ({ ...old, [list]: [...new Set([...old[list], key])].slice(-MAX_REMEMBERED) }), current)
      if (!current()) return 'denied'
    }
    return grantOutcome(answer)
  }

  /** May this agent, which joined with only the meeting's id, read the changes the meeting shares? */
  async readChanges(agent: string, meetingId: string, wanted?: () => boolean): Promise<GrantOutcome> {
    // A "no" is remembered for the meeting, not the seat: a seat costs a caller nothing to take again, and a new one
    // must not bring the question back.
    return grantOutcome(await this.put(`read\0${meetingId}`, () => this.options.ask({ kind: 'read-changes', agent, folder: null, meetingId }), wanted))
  }

  /** Folders whose changes may always be attached, for a settings view or a test. */
  async rememberedFolders(): Promise<string[]> { return [...(await this.load()).folders] }
}

function grantOutcome(answer: GrantAnswer | 'busy'): GrantOutcome {
  return answer === 'busy' ? 'busy' : answer === 'deny' ? 'denied' : 'allowed'
}
