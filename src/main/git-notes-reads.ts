import { GIT_SUBSCRIPTION_MISSING, type GitProjectView, type GitRepoSummary } from './git-types.js'

export interface GitNotesReadsDeps {
  /** Opens (or refreshes) Git reads for a subscriber that is not a window. */
  openReads(profileId: string, subscriberId: number): Promise<GitProjectView>
  closeReads(profileId: string, subscriberId: number): void
}

export interface GitNotesReader {
  /** Runs `work` for the repository in `folder`. Its ID can change after a reconnect, so it is looked up each time. */
  read<T>(folder: string, work: (subscriberId: number, repoId: string) => Promise<T>): Promise<T>
  /** The repositories of the workspace, with the subscriber that can read them. */
  repos(): Promise<{ subscriberId: number; repos: GitRepoSummary[] }>
  release(): void
}

interface SharedReads {
  subscriberId: number
  holders: number
  view: Promise<GitProjectView> | undefined
}

export const REPOSITORY_GONE = 'The Git repository is no longer available.'

/** Whether opening the reads again can help: the connection was lost, or the repository has another ID now. */
function lostRepository(error: unknown): boolean {
  const message = error instanceof Error ? error.message : ''
  return message.includes(GIT_SUBSCRIPTION_MISSING) || message === REPOSITORY_GONE
    || /repository is no longer in this project|selected repository changed|disconnected/i.test(message)
}

/**
 * Git reads that main holds for requested notes. A panel stops reading when it is hidden in WSL or its window reloads,
 * while the session that it asked is still working. One subscriber per workspace serves every request there.
 */
export class GitNotesReads {
  private readonly shared = new Map<string, SharedReads>()
  // Window IDs are positive, so these never match one and their change events reach nobody.
  private nextSubscriber = -1

  constructor(private readonly deps: GitNotesReadsDeps) {}

  hold(profileId: string): GitNotesReader {
    let entry = this.shared.get(profileId)
    if (!entry) this.shared.set(profileId, entry = { subscriberId: this.nextSubscriber--, holders: 0, view: undefined })
    const held = entry
    held.holders++
    let fresh = !held.view
    // Start before the panel can let go. A failure is reported by the first read, which opens again.
    this.open(profileId, held).catch(() => undefined)
    let released = false
    const check = (): void => { if (released) throw new Error('This notes request has ended.') }
    return {
      repos: async () => {
        check()
        // Repositories come and go while a request is open, so look again, unless this request only just opened them.
        if (!fresh) held.view = undefined
        fresh = false
        const view = await this.open(profileId, held)
        check()
        return { subscriberId: held.subscriberId, repos: view.repos }
      },
      read: async (folder, work) => {
        for (let retried = false; ; retried = true) {
          check()
          fresh = false
          const opening = this.open(profileId, held)
          try {
            const view = await opening
            check()
            const repo = view.repos.find(candidate => candidate.folder === folder)
            if (!repo) throw new Error(REPOSITORY_GONE)
            return await work(held.subscriberId, repo.id)
          } catch (error) {
            if (retried || released || !lostRepository(error)) throw error
            if (held.view === opening) held.view = undefined
          }
        }
      },
      release: () => {
        if (released) return
        released = true
        if (--held.holders > 0) return
        if (this.shared.get(profileId) === held) this.shared.delete(profileId)
        this.deps.closeReads(profileId, held.subscriberId)
      },
    }
  }

  private open(profileId: string, entry: SharedReads): Promise<GitProjectView> {
    if (entry.view) return entry.view
    const opening = (async () => this.deps.openReads(profileId, entry.subscriberId))()
    entry.view = opening
    opening.catch(() => { if (entry.view === opening) entry.view = undefined }).finally(() => {
      // Released while a slow connection was starting: that open could not be closed yet.
      if (entry.holders === 0) this.deps.closeReads(profileId, entry.subscriberId)
    })
    return opening
  }
}
