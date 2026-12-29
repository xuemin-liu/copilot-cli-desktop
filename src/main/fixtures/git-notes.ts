import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { diffFingerprintText } from '../git-diff-lines.js'
import { GitCommitNotes, type GitCommitNotesDeps } from '../git-commit-notes.js'
import { GitDiffNotesService, type GitDiffNotesDeps } from '../git-diff-notes.js'

/** Identical staged edits in a small file and beyond the panel's whole-file preview in a large one. */
export function stageNotesFixture(root: string, git: (cwd: string, ...args: string[]) => string): void {
  const write = (revision: string) => {
    for (const [name, count] of [['small.cc', 20], ['large.cc', 12_000]] as const) {
      const rows = Array.from({ length: count }, (_, i) => `// Row ${i} of the source file, unchanged between revisions`)
      rows.push('-----BEGIN PRIVATE KEY-----', ...rows.slice(0, 8), revision + '_PAYLOAD', ...rows.slice(8, 16),
        '-----END PRIVATE KEY-----', ...rows.slice(0, 10), `int ${revision}Value = 7;`)
      writeFileSync(join(root, name), rows.join('\n'))
    }
  }
  write('before')
  git(root, 'add', 'small.cc', 'large.cc')
  git(root, 'commit', '-qm', 'initial files')
  write('staged')
  git(root, 'add', 'small.cc', 'large.cc')
  write('unstaged')
}

/** Every kind of new and changed file, written the same way in each project. */
export function writeStagingFiles(root: string): void {
  const files: Record<string, string | Buffer> = {
    'changed.txt': 'one\nTWO\n', 'empty.py': '', 'one-line.txt': 'hello\n', 'no-newline.txt': 'one\ntwo', 'crlf.txt': 'one\r\ntwo\r\n', 'headers.txt': '--- a\n+++ b\n@@ -1 +1 @@\n',
    'many-lines.txt': 'short line\n'.repeat(5000), 'at-the-line-limit.txt': 'short line\n'.repeat(3996),
    'cut-long-lines.txt': ('x'.repeat(5000) + '\n').repeat(120), 'cut-short-lines.txt': 'short line\n'.repeat(60_000), 'too-large.txt': 'short line\n'.repeat(400_000),
    'image.bin': Buffer.from([0, 1, 2, 3]),
  }
  for (const [name, content] of Object.entries(files)) writeFileSync(join(root, name), content)
}

/** Whether the summary of all changes counts as outdated, read as the panel does. */
export async function summaryAfter(
  userData: string, profileId: string, repo: { id: string; folder: string },
  reads: Pick<GitDiffNotesDeps, 'readRepoStatus' | 'readRepoDiff' | 'openReads' | 'closeReads'>,
): Promise<{ outdated(): Promise<boolean | null | undefined>; end(): void }> {
  const service = new GitDiffNotesService({
    userData, ...reads,
    resolveTab: () => null, tabOwner: () => null, canAccessSharedTab: () => true, sessionExists: () => true, sessionFolder: () => null,
    resolveRepoFolder: async () => ({ folder: repo.folder, name: 'project' }),
  })
  const request = (value: unknown) => service.handleCliRequest('session', profileId, 'owner', value)
  const { targets } = await request({ action: 'targets' }) as { targets: { targetId: string }[] }
  const { reviewId } = await request({ action: 'open', targetId: targets[0]!.targetId }) as { reviewId: string }
  await request({ action: 'summary', contextId: reviewId, text: 'What changed' })
  return { outdated: async () => (await service.overview(profileId, 7, repo.id)).summary?.outdated, end: () => service.endSession('session') }
}

/** Notes on uncommitted changes and on commits, over a real Git service. A session adds them as it does from the chat. */
export function commitNotes(userData: string, profileId: string, repo: { id: string; folder: string }, reads: Omit<GitCommitNotesDeps,
  'userData' | 'resolveTab' | 'tabOwner' | 'canAccessSharedTab' | 'sessionExists' | 'sessionFolder' | 'resolveRepoFolder'>) {
  const deps: GitCommitNotesDeps = {
    userData, ...reads,
    resolveTab: () => null, tabOwner: () => null, canAccessSharedTab: () => true, sessionExists: () => true, sessionFolder: () => null,
    resolveRepoFolder: async () => ({ folder: repo.folder, name: 'project' }),
  }
  const working = new GitDiffNotesService(deps)
  const commits = new GitCommitNotes(deps, working)
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const request = (value: unknown): Promise<any> => commits.handleCliRequest('session', profileId, 'owner', value)
  const titles = async (notes: GitDiffNotesService, path: string, staged = false) =>
    (await notes.getFileNotes(profileId, 7, repo.id, path, staged)).notes.map(note => `${note.title} ${note.startLine}-${note.endLine}`)
  return {
    async add(path: string, startLine: number, endLine: number, title: string): Promise<void> {
      const { targets } = await request({ action: 'targets' })
      const { files } = await request({ action: 'open', targetId: targets.find((target: { kind: string }) => target.kind === 'uncommitted').targetId })
      const { contextId } = files.find((file: { path: string }) => file.path === path)
      await request({ action: 'list', contextId })
      const { added } = await request({ action: 'add', contextId, notes: [{ side: 'new', startLine, endLine, title, body: 'Why' }] })
      assert.equal(added.length, 1, title)
    },
    uncommitted: (path: string, staged = false) => titles(working, path, staged),
    committed: async (oid: string, path: string) => titles(await commits.prepare(profileId, 7, repo.id, oid, path), path),
    end: () => commits.endSession('session'),
  }
}

export async function checkStagedNotes(
  userData: string, profileId: string, repoId: string, folder: string,
  reads: Pick<GitDiffNotesDeps, 'readRepoStatus' | 'readRepoDiff' | 'openReads' | 'closeReads'>,
): Promise<void> {
  const service = new GitDiffNotesService({
    userData, ...reads,
    resolveTab: () => ({ ownerId: 'owner', detached: false }),
    tabOwner: () => ({ ownerId: 'owner' }),
    canAccessSharedTab: () => false,
    sessionExists: () => true,
    sessionFolder: () => null,
    resolveRepoFolder: async () => ({ folder, name: 'project' }),
  })
  const request = (value: unknown) => service.handleCliRequest('session', profileId, 'owner', value)
  for (const [path, line] of [['small.cc', 50], ['large.cc', 12_030]] as const) {
    const report = { profileId, toolTabId: 'notes', repoId, path, staged: true, wholeFile: false }
    service.reportDiffContext(7, report)
    const current = await request({ action: 'current' }) as {
      contextId: string; sensitive: boolean; truncated: boolean; diff: string
    }
    assert.equal(current.sensitive, false, path)
    assert.equal(current.truncated, false)
    assert.ok(current.diff.includes(`new:${line} +int stagedValue = 7;`))
    assert.ok(current.diff.includes(`old:${line} -int beforeValue = 7;`))
    assert.match(current.diff, /\[REDACTED PRIVATE KEY\]/)
    assert.doesNotMatch(current.diff, /PAYLOAD|unstaged/)
    const { added } = await request({ action: 'add', contextId: current.contextId, notes: [
      { side: 'new', startLine: line, endLine: line, body: 'The staged edit' },
      { side: 'old', startLine: line - 20, endLine: line - 20, body: 'The replaced value' },
    ] }) as { added: { id: string; quote: string; redacted: boolean }[] }
    assert.equal(added.length, 2)
    assert.equal(added[0]!.quote, '+int stagedValue = 7;')
    assert.equal(added[1]!.redacted, true)
    assert.equal(added[1]!.quote, '')
    const status = await reads.readRepoStatus(profileId, 7, repoId)
    const entry = status.staged.find(item => item.path === path)!
    const diff = await reads.readRepoDiff(profileId, 7, repoId, entry.id, true, false)
    const diffHash = createHash('sha256').update(diffFingerprintText(diff)).digest('hex')
    const ask = async (noteId: string) => {
      const prepared = await service.createQuestionFromUi({
        ...report, senderId: 7, target: { kind: 'note', noteId }, question: 'Explain this change',
        tabId: 'session', recipientId: 'owner', diffHash,
      })
      prepared.release()
      return prepared.excerpt
    }
    assert.equal(await ask(added[0]!.id), added[0]!.quote)
    assert.equal(await ask(added[1]!.id), null)
  }
}
