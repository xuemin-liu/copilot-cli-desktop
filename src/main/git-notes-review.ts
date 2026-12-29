import { MAX_RENDERED_LINES, type NumberedDiffLine } from './git-diff-lines.js'
import type { DiffNoteSide, GitDiffNote } from './git-diff-notes.js'
import type { GitDiffKind, GitEntryView, GitNotesWithheldReason, GitRepoStatusView, GitRepoSummary } from './git-types.js'

/** One request covers at most this many files. The rest are counted and reported, never left out silently. */
export const MAX_REVIEW_FILES = 300
export const MAX_SUMMARY_CHARS = 8_000

/** What a session can be asked to explain. */
export type GitNotesTarget = { repoFolder: string; repoName: string } & (
  | { kind: 'uncommitted' }
  | { kind: 'commit'; oid: string; subject: string })

/** Why no note can explain (a part of) a file. */
export type GitNotesFileReason = GitNotesWithheldReason | Exclude<GitDiffKind, 'text'> | 'too-many-lines' | 'not-checked'

export interface GitNotesRange { side: DiffNoteSide; startLine: number; endLine: number }

export interface GitNotesFileCoverage {
  path: string
  staged: boolean
  /** One change is one contiguous run of added and deleted lines. */
  changes: number
  explained: number
  /** Where the unexplained changes are. */
  missing: GitNotesRange[]
  reason?: GitNotesFileReason
}

export interface GitNotesSummary {
  text: string
  savedAt: string
  /** The changes are not the ones that it was written about. Null when something differs but not every file could be read, so nobody can tell. */
  outdated: boolean | null
}

export interface GitNotesOverview {
  repoFolder: string
  files: GitNotesFileCoverage[]
  /** Changed files that were not looked at. */
  moreFiles: number
  summary: GitNotesSummary | null
}

interface ChangeRun { new?: { from: number; to: number }; old?: { from: number; to: number } }

export function changeRuns(lines: readonly NumberedDiffLine[]): ChangeRun[] {
  const runs: ChangeRun[] = []
  let run: ChangeRun | undefined
  for (const { kind, oldLine, newLine, text } of lines.slice(0, MAX_RENDERED_LINES)) {
    // "\ No newline at end of file" sits between the two halves of one change.
    if (text.startsWith('\\')) continue
    const side = kind === 'add' && newLine !== null ? 'new' : kind === 'del' && oldLine !== null ? 'old' : null
    if (!side) { run = undefined; continue }
    const line = (side === 'new' ? newLine : oldLine)!
    if (!run) runs.push(run = {})
    const range = run[side]
    if (range) range.to = line
    else run[side] = { from: line, to: line }
  }
  return runs
}

/** `current` are the AI explanations that still sit on the code they were written for. */
export function coverChanges(lines: readonly NumberedDiffLine[], current: readonly Pick<GitDiffNote, 'side' | 'startLine' | 'endLine'>[]):
  Pick<GitNotesFileCoverage, 'changes' | 'explained' | 'missing'> {
  const runs = changeRuns(lines)
  const missing = runs.filter(run => !current.some(note => {
    const range = run[note.side]
    return !!range && note.startLine <= range.to && range.from <= note.endLine
  })).map(run => run.new ? { side: 'new' as const, startLine: run.new.from, endLine: run.new.to }
    : { side: 'old' as const, startLine: run.old!.from, endLine: run.old!.to })
  return { changes: runs.length, explained: runs.length - missing.length, missing }
}

/**
 * The changed code of one file, to tell later whether it is still the same. Git writes another header for a new file once it is
 * staged, and can change its line ends, so neither counts.
 */
export function changedCode(lines: readonly NumberedDiffLine[]): string {
  return lines.filter(line => line.kind !== 'meta').map(line => line.text.replace(/\r$/, '')).join('\n')
}

/** Every changed file, once for each side that it has changes on. */
export function reviewEntries(status: GitRepoStatusView): { entry: GitEntryView; staged: boolean }[] {
  const seen = new Set<string>()
  return [status.staged.map(entry => ({ entry, staged: true })),
    [...status.conflicted, ...status.unstaged, ...status.untracked].map(entry => ({ entry, staged: false }))].flat()
    .filter(({ entry, staged }) => {
      const key = (staged ? 's' : 'w') + entry.path
      return !seen.has(key) && !!seen.add(key)
    })
}

/** The repository that a request without a choice means: the one the session works in, else the project's own. */
export function defaultRepo(repos: readonly GitRepoSummary[], sessionFolder: string | null): GitRepoSummary | undefined {
  // Windows spells one folder in several ways. The deepest match wins, so a nested repository beats the one around it.
  const plain = (folder: string): string => {
    const path = folder.replaceAll('\\', '/').replace(/\/+$/, '')
    return /^[a-z]:/i.test(path) ? path.toLowerCase() : path
  }
  const at = sessionFolder === null ? null : plain(sessionFolder)
  const inside = at === null ? [] : repos.filter(repo => at === plain(repo.folder) || at.startsWith(plain(repo.folder) + '/'))
  return inside.sort((a, b) => b.folder.length - a.folder.length)[0] ?? repos.find(repo => repo.kind === 'project') ?? repos[0]
}
