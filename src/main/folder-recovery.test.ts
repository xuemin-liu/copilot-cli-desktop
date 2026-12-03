import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { nearestExistingParent, repairedWorkspaceName, sessionFolderProblem, validateReplacement, type ReplacementChecks } from './folder-recovery.js'

const root = resolve('/fixture')
const project = join(root, 'project')
const worktree = join(root, 'project.worktrees', 'feature')
const sibling = join(root, 'project.worktrees', 'other')

/** A disk of `folders`, of which `worktrees` are linked worktrees of `project`; `aliases` name the same folder twice. */
function disk(folders: string[], options: { worktrees?: string[]; issues?: Record<string, string>; aliases?: [string, string][] } = {}): ReplacementChecks {
  const exists = new Set(folders)
  return {
    isDirectory: async (path) => exists.has(path),
    linkedWorktree: async (projectPath, path) => projectPath === project && exists.has(path) && (options.worktrees ?? []).includes(path) ? { root: path } : null,
    worktreeIssue: async (path) => options.issues?.[path] ?? null,
    sameFolder: async (left, right) => left === right || (options.aliases ?? []).some(([a, b]) => (a === left && b === right) || (a === right && b === left)),
  }
}

test('a missing workspace folder is found first and counts every saved session of the workspace', async () => {
  const problem = await sessionFolderProblem({ profilePath: project, launchWorktreePath: worktree, sessions: 3 }, disk([]))
  assert.deepEqual(problem, { kind: 'workspace', path: project, reason: 'missing', sessions: 3 })
})

test('a session that can start where it would start has no problem', async () => {
  assert.equal(await sessionFolderProblem({ profilePath: project, sessions: 1 }, disk([project])), null)
  assert.equal(await sessionFolderProblem({ profilePath: project, launchWorktreePath: worktree, sessions: 1 }, disk([project, worktree], { worktrees: [worktree] })), null)
})

test('a worktree that is gone, or exists but is not a usable worktree, is a problem of this session only', async () => {
  assert.deepEqual(await sessionFolderProblem({ profilePath: project, launchWorktreePath: worktree, sessions: 4 }, disk([project])),
    { kind: 'worktree', path: worktree, reason: 'missing', sessions: 1 })
  assert.deepEqual(await sessionFolderProblem({ profilePath: project, launchWorktreePath: worktree, sessions: 4 }, disk([project, worktree], { issues: { [worktree]: 'The .git file points outside local storage, so it is not opened' } })),
    { kind: 'worktree', path: worktree, reason: 'unusable', issue: 'The .git file points outside local storage, so it is not opened', sessions: 1 })
})

test('a side chat keeps its own worktree check: only its workspace folder is checked here', async () => {
  assert.equal(await sessionFolderProblem({ profilePath: project, launchWorktreePath: worktree, sideChat: true, sessions: 1 }, disk([project])), null)
  assert.equal((await sessionFolderProblem({ profilePath: project, sideChat: true, sessions: 1 }, disk([])))?.kind, 'workspace')
})

test('the folder Copilot last ran a desktop-made worktree session in is a problem only when it is gone', async () => {
  assert.deepEqual(await sessionFolderProblem({ profilePath: project, recordedCwd: worktree, sessions: 2 }, disk([project])),
    { kind: 'folder', path: worktree, reason: 'missing', sessions: 1 })
  assert.equal(await sessionFolderProblem({ profilePath: project, recordedCwd: worktree, sessions: 2 }, disk([project, worktree])), null)
  // The project folder itself is the workspace check's business.
  assert.equal(await sessionFolderProblem({ profilePath: project, recordedCwd: project, sessions: 2 }, disk([project])), null)
  assert.equal(await sessionFolderProblem({ profilePath: project, recordedCwd: null, sessions: 2 }, disk([project])), null)
})

test('a workspace replacement must be an existing folder that is not another workspace, however it is spelled', async () => {
  const renamed = join(root, 'renamed')
  const other = join(root, 'other-workspace')
  const link = join(root, 'link-to-other')
  const checks = disk([renamed, other, link], { aliases: [[other, link]] })
  const context = { profilePath: project, otherWorkspacePaths: [other] }
  assert.deepEqual(await validateReplacement({ kind: 'workspace' }, renamed, context, checks), { ok: true, kind: 'workspace', path: renamed })
  assert.equal((await validateReplacement({ kind: 'workspace' }, other, context, checks)).ok, false)
  assert.match(JSON.stringify(await validateReplacement({ kind: 'workspace' }, link, context, checks)), /another workspace/)
  assert.match(JSON.stringify(await validateReplacement({ kind: 'workspace' }, join(root, 'nowhere'), context, checks)), /not a folder that exists/)
})

test('a worktree replacement is the project folder or one of its linked worktrees, never any other folder', async () => {
  const stray = join(root, 'stray')
  const checks = disk([project, sibling, stray], { worktrees: [sibling] })
  const context = { profilePath: project, otherWorkspacePaths: [] }
  for (const kind of ['worktree', 'folder'] as const) {
    assert.deepEqual(await validateReplacement({ kind }, project, context, checks), { ok: true, kind: 'worktree', worktree: null })
    assert.deepEqual(await validateReplacement({ kind }, sibling, context, checks), { ok: true, kind: 'worktree', worktree: sibling })
    const refused = await validateReplacement({ kind }, stray, context, checks)
    assert.equal(refused.ok, false)
    assert.match(JSON.stringify(refused), /cannot be used as a worktree of this project/)
    assert.match(JSON.stringify(refused), /git worktree repair/)
  }
})

test('a workspace name that was only its folder name follows the folder; a chosen name stays', () => {
  assert.equal(repairedWorkspaceName('project', project, join(root, 'renamed')), 'renamed')
  assert.equal(repairedWorkspaceName('My project', project, join(root, 'renamed')), 'My project')
})

test('the picker opens at the nearest folder above the missing one that still exists', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'folder-recovery-'))
  try {
    await mkdir(join(directory, 'kept'))
    const isDirectory = async (path: string): Promise<boolean> => (await import('node:fs/promises')).stat(path).then((info) => info.isDirectory(), () => false)
    assert.equal(await nearestExistingParent(join(directory, 'kept', 'gone', 'deeper'), isDirectory), join(directory, 'kept'))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test('a workspace folder that differs from another workspace only in case is refused, as saved settings cannot tell them apart', async () => {
  const other = join(root, 'Repo')
  const chosen = join(root, 'repo')
  const checks = disk([other, chosen])
  const refused = await validateReplacement({ kind: 'workspace' }, chosen, { profilePath: project, otherWorkspacePaths: [other] }, checks)
  assert.equal(refused.ok, false)
  assert.match(JSON.stringify(refused), /another workspace/)
})
