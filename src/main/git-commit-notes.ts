import { readdir, readFile, rm, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { GitDiffNotesService, gitCommitNotesFolder, parseGitNotesRequest, type GitDiffContextReport, type GitDiffNotesDeps } from './git-diff-notes.js'
import type { GitCommitDetails, GitEntryView, GitNotesDiff, GitRepoStatusView, GitRepoSummary } from './git-types.js'

/** Older commits lose their explanations first. One with a conversation is never removed. */
const MAX_COMMIT_FILES = 200
/** Notes get the time of Windows and commits that of WSL. The two can differ, for example after the computer slept. */
const CLOCK_TOLERANCE_MS = 2 * 60_000
const COMMIT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/

export interface GitCommitNotesDeps extends GitDiffNotesDeps {
  readCommitDetails(profileId: string, senderId: number, repoId: string, oid: string): Promise<GitCommitDetails>
  readCommitDiff(profileId: string, senderId: number, repoId: string, oid: string, path: string, wholeFile: boolean): Promise<GitNotesDiff>
}

interface OpenedCommit {
  profileId: string
  oid: string
  notes: GitDiffNotesService
  details: Promise<GitCommitDetails> | undefined
  /** The last look for notes to take over. The next one waits for it. */
  taking: Promise<void>
}

/**
 * Notes on commits. A commit never changes, so to the notes service it looks like a repository whose only unstaged changes are
 * those of the commit. Counting, pages, questions and the summary work there as for uncommitted changes. Each commit has a file
 * of its own, so its notes neither fill up the workspace nor make room for others.
 */
export class GitCommitNotes {
  private readonly opened = new Map<string, OpenedCommit>()

  constructor(private readonly deps: GitCommitNotesDeps, private readonly working: GitDiffNotesService) {}

  private open(profileId: string, oid: string): OpenedCommit {
    if (!COMMIT_ID.test(oid)) throw new Error('Invalid commit')
    const key = profileId + ':' + oid
    const known = this.opened.get(key)
    if (known) return known
    const { deps } = this
    const read = (senderId: number, repoId: string): Promise<GitCommitDetails> => {
      const reading = commit.details ??= deps.readCommitDetails(profileId, senderId, repoId, oid)
      // A failure or a missing parent can be repaired, for example with a fetch.
      const forget = (): void => { if (commit.details === reading) commit.details = undefined }
      reading.then(details => { if (details.missingParent) forget() }, forget)
      return reading
    }
    const commit: OpenedCommit = {
      profileId, oid, details: undefined, taking: this.prune(profileId, oid),
      notes: new GitDiffNotesService({
        ...deps,
        commit: { oid, reads: this.working.reads },
        readRepoStatus: async (_profile, senderId, repoId) => {
          const repo = await deps.resolveRepoFolder(profileId, senderId, repoId)
          if (!repo) throw new Error('The Git repository is no longer available.')
          const details = await read(senderId, repoId)
          if (details.missingParent) throw new Error('Fetch the parent commit to view its changes.')
          return commitStatus(repoId, repo, oid, details)
        },
        readRepoDiff: async (_profile, senderId, repoId, entryId, _staged, wholeFile) => {
          const file = (await read(senderId, repoId)).files[Number(entryId.slice(3))]
          if (!file) throw new Error('The selected file is not part of this commit.')
          const diff = file.binary
            ? { path: file.path, kind: 'binary' as const, text: '', truncated: false, added: null, deleted: null, withheldReason: null, redactedKeys: [] }
            : await deps.readCommitDiff(profileId, senderId, repoId, oid, file.path, wholeFile)
          return { ...diff, entryId }
        },
      }),
    }
    this.opened.set(key, commit)
    return commit
  }

  /** The notes of a commit, without looking for more. */
  at(profileId: string, oid: string): GitDiffNotesService {
    return this.open(profileId, oid).notes
  }

  /** The notes of a commit that the person or a session looks at. Notes written before the commit come along first, of one file or of all. */
  async prepare(profileId: string, senderId: number, repoId: string, oid: string, file?: string): Promise<GitDiffNotesService> {
    const commit = this.open(profileId, oid)
    const taking = commit.taking.then(() => this.takeOver(commit, senderId, repoId, file))
    // The notes stay where they are and the next look tries again.
    commit.taking = taking.catch(() => undefined)
    await commit.taking
    return commit.notes
  }

  private async takeOver({ profileId, notes, details }: OpenedCommit, senderId: number, repoId: string, file?: string): Promise<void> {
    const repo = await this.deps.resolveRepoFolder(profileId, senderId, repoId)
    if (!repo) return
    const saved = (await this.working.filesWithNotes(profileId, repo.folder)).filter(({ path }) => file === undefined || path === file)
    if (!saved.length) return
    const { committedAt, files } = await (details ?? this.deps.readCommitDetails(profileId, senderId, repoId, notes.commitId!))
    const paths = new Set(files.map(file => file.path))
    for (const { path, staged } of saved) {
      if (!paths.has(path)) continue
      await this.working.handOver(profileId, senderId, repoId, repo.folder, path, staged, candidates => {
        // An older commit can hold the same line. A note cannot be about a commit that was made before the note.
        const written = candidates.filter(note => committedAt !== null && Date.parse(note.createdAt) < committedAt * 1000 + CLOCK_TOLERANCE_MS)
        return written.length ? notes.adopt(profileId, senderId, repoId, path, written) : Promise.resolve(new Set<string>())
      })
    }
  }

  /** Send a request of a session to the notes that it is about. */
  async handleCliRequest(sessionId: string, profileId: string, ownerId: string, rawRequest: unknown): Promise<unknown> {
    const request = parseGitNotesRequest(rawRequest)
    const contextId = 'contextId' in request ? request.contextId : undefined
    const issued = contextId === undefined ? undefined : [...this.opened.values()].find(commit => commit.notes.issuedHere(contextId))
    if (issued) return issued.notes.handleCliRequest(sessionId, profileId, ownerId, rawRequest)
    if (request.action === 'open') {
      const target = this.working.offered(sessionId, profileId, request.targetId)
      if (target?.kind === 'commit') {
        const reader = this.working.reads.hold(profileId)
        try {
          const notes = await reader.read(target.repoFolder, (senderId, repoId) => this.prepare(profileId, senderId, repoId, target.oid))
          return await notes.openReview({ sessionId, ownerId, profileId, target })
        } finally { reader.release() }
      }
    }
    if ('noteId' in request && contextId === undefined && !await this.working.holdsNote(profileId, request.noteId)) {
      const commit = await this.withNote(profileId, request.noteId)
      if (commit) return commit.handleCliRequest(sessionId, profileId, ownerId, rawRequest)
    }
    return this.working.handleCliRequest(sessionId, profileId, ownerId, rawRequest)
  }

  private async withNote(profileId: string, noteId: string): Promise<GitDiffNotesService | undefined> {
    for (const commit of this.opened.values()) if (commit.profileId === profileId && await commit.notes.holdsNote(profileId, noteId)) return commit.notes
    // The question can be from before a restart of the app.
    for (const { oid, path } of await this.stored(profileId)) {
      if (this.opened.has(profileId + ':' + oid) || !(await readFile(path, 'utf8').catch(() => '')).includes(`"${noteId}"`)) continue
      const notes = this.at(profileId, oid)
      if (await notes.holdsNote(profileId, noteId)) return notes
    }
    return undefined
  }

  private async stored(profileId: string): Promise<{ oid: string; path: string }[]> {
    const folder = gitCommitNotesFolder(this.deps.userData, profileId)
    const names = await readdir(folder).catch(() => [])
    return names.filter(name => name.endsWith('.json') && COMMIT_ID.test(name.slice(0, -5))).map(name => ({ oid: name.slice(0, -5), path: join(folder, name) }))
  }

  private async prune(profileId: string, opening: string): Promise<void> {
    const files = await this.stored(profileId)
    if (files.length < MAX_COMMIT_FILES) return
    const aged = await Promise.all(files.map(async file => ({ ...file, changed: await stat(file.path).then(info => info.mtimeMs, () => Infinity) })))
    let extra = files.length - MAX_COMMIT_FILES + 1
    for (const { oid, path } of aged.sort((a, b) => a.changed - b.changed)) {
      if (extra <= 0) return
      if (oid === opening || this.opened.has(profileId + ':' + oid)) continue
      // An unreadable file stays too: nobody knows what is in it.
      const text = await readFile(path, 'utf8').catch(() => '"role": "user"')
      if (/"role":\s*"user"/.test(text)) continue
      await rm(path, { force: true }).catch(() => undefined)
      extra--
    }
  }

  /** A Git tab shows one diff at a time, of a commit or of uncommitted changes. */
  reportDiffContext(senderId: number, report: GitDiffContextReport | null, target: { profileId: string; toolTabId: string }, oid: string | null): void {
    const shown = report === null ? null : oid === null ? this.working : this.at(target.profileId, oid)
    if (shown !== this.working) this.working.reportDiffContext(senderId, null, target)
    this.each(notes => { if (notes !== shown) notes.reportDiffContext(senderId, null, target) }, target.profileId)
    if (report) shown?.reportDiffContext(senderId, report)
  }

  private each(work: (notes: GitDiffNotesService) => void, profileId?: string): void {
    for (const commit of this.opened.values()) if (profileId === undefined || commit.profileId === profileId) work(commit.notes)
  }

  releaseSender(senderId: number): void {
    this.working.releaseSender(senderId)
    this.each(notes => notes.releaseSender(senderId))
  }

  endSession(sessionId: string): void {
    this.working.endSession(sessionId)
    this.each(notes => notes.endSession(sessionId))
  }

  async flushWorkspace(profileId: string): Promise<void> {
    await this.working.flushWorkspace(profileId)
    const flushing: Promise<void>[] = []
    this.each(notes => flushing.push(notes.flushWorkspace(profileId)), profileId)
    await Promise.all(flushing)
  }

  invalidateWorkspace(profileId: string): void {
    this.working.invalidateWorkspace(profileId)
    this.each(notes => notes.invalidateWorkspace(profileId), profileId)
  }

  async removeWorkspace(profileId: string): Promise<void> {
    await this.working.removeWorkspace(profileId)
    const removing: Promise<void>[] = []
    this.each(notes => removing.push(notes.removeWorkspace(profileId)), profileId)
    await Promise.all(removing)
    for (const [key, commit] of this.opened) if (commit.profileId === profileId) this.opened.delete(key)
    await rm(gitCommitNotesFolder(this.deps.userData, profileId), { recursive: true, force: true }).catch(() => undefined)
  }
}

function commitStatus(repoId: string, repo: { folder: string; name: string }, oid: string, details: GitCommitDetails): GitRepoStatusView {
  const unstaged = details.files.map((file, index): GitEntryView => ({
    id: 'c1-' + index, path: file.path, kind: 'changed', index: '.', worktree: 'M', originalPath: null, isDirectory: false, submodule: false,
  }))
  return {
    repoId, generation: 1, truncated: details.truncated, totalEntries: unstaged.length + (details.truncated ? 1 : 0),
    staged: [], unstaged, untracked: [], conflicted: [],
    // The service reads only these. The real state of the repository was checked by the read of the commit.
    summary: { id: repoId, folder: repo.folder, name: repo.name, state: 'ready', headOid: oid } as GitRepoSummary,
  }
}
