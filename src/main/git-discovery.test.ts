import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import test from 'node:test'
import { createGitFixture } from './fixtures/git-fixture.js'
import { decodeGitQuoted, discoverRepos, inspectGitEntry, inspectSessionWorktree, listLinkedWorktrees, readMergeHead, readWorktreeBranch, resolveLinkedWorktree, resolveProjectWorktree, sameFolderOnDisk, sameOnDisk } from './git-discovery.js'
import { realPathNative } from './real-path.js'
import { caseInsensitivePaths, samePath } from './host-path.js'

test('merge parents belong to this worktree and every parent is checked', async t => {
  const fixture = await createGitFixture()
  if (!fixture) return t.skip('Git unavailable')
  t.after(() => fixture.cleanup())
  const repo = fixture.repo('project')
  const linked = join(fixture.root, 'linked')
  fixture.plain(repo, 'worktree', 'add', '-q', '--detach', linked)
  fixture.plain(repo, 'branch', 'MERGE_HEAD')
  assert.equal(await readMergeHead(repo), null)
  const mainMarker = join(repo, '.git', 'MERGE_HEAD')
  writeFileSync(mainMarker, 'a'.repeat(40) + '\n')
  assert.equal(await readMergeHead(repo), 'a'.repeat(40))
  assert.equal(await readMergeHead(linked), null)
  const marker = join(fixture.plain(linked, 'rev-parse', '--absolute-git-dir').trim(), 'MERGE_HEAD')
  const parents = ['b'.repeat(64), 'c'.repeat(64)]
  writeFileSync(marker, parents.join('\r\n') + '\r\n')
  assert.equal(await readMergeHead(linked), parents.join('\n'))
  for (const invalid of ['', 'bad', 'a'.repeat(40) + '\ninvalid', 'a'.repeat(65537)]) {
    writeFileSync(marker, invalid)
    await assert.rejects(readMergeHead(linked), /merge parents/)
  }
  rmSync(marker)
  mkdirSync(marker)
  await assert.rejects(readMergeHead(linked), /merge parents/)
  rmSync(marker, { recursive: true })
  try { symlinkSync(mainMarker, marker) } catch { t.diagnostic('file symlink creation unavailable'); return }
  await assert.rejects(readMergeHead(linked), /merge parents/)
})

function workspace(t: test.TestContext): string {
  const root = mkdtempSync(join(tmpdir(), 'git-discovery-'))
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))
  return root
}

const makeRepo = (folder: string): void => { mkdirSync(join(folder, '.git'), { recursive: true }) }
const sameFolderText = samePath
/** A junction on Windows; a symbolic link to the folder elsewhere, which discovery treats the same way. */
const junction = (link: string, target: string): void => {
  if (process.platform === 'win32') execFileSync('cmd.exe', ['/c', 'mklink', '/J', link, target], { stdio: 'ignore' })
  else symlinkSync(target, link, 'dir')
}
/** Network shares and 8.3 short names exist only on Windows, so do these refusals. */
const windowsOnly = { skip: process.platform === 'win32' ? false : 'Windows shares and short names' }
/** A path spelled differently by case: the same folder where the platform ignores case. */
const otherCase = (path: string): string => caseInsensitivePaths ? path.toUpperCase() : path

test('a project that is itself a repository is returned alone and its children are not scanned', async (t) => {
  const root = workspace(t)
  makeRepo(root)
  makeRepo(join(root, 'vendor', 'lib'))
  const result = await discoverRepos(root)
  assert.deepEqual(result.repos.map(repo => [repo.kind, repo.relativePath, repo.issue]), [['project', '.', null]])
})

test('nested repositories are found to depth three, skipping build folders, and are not entered', async (t) => {
  const root = workspace(t)
  makeRepo(join(root, 'a'))
  makeRepo(join(root, 'group', 'b'))
  makeRepo(join(root, 'group', 'deep', 'c'))
  makeRepo(join(root, 'one', 'two', 'three', 'too-deep'))
  makeRepo(join(root, 'node_modules', 'pkg'))
  makeRepo(join(root, 'Desktop cache recovery-374348a3-c2e0-48dd-8671-ccb9bec0aaed', 'cache'))
  makeRepo(join(root, 'a', 'inner'))
  const result = await discoverRepos(root)
  assert.deepEqual(result.repos.map(repo => repo.relativePath), ['a', join('group', 'b'), join('group', 'deep', 'c')])
  assert.ok(result.repos.every(repo => repo.kind === 'nested'))
})

test('the repository cap truncates and says so', async (t) => {
  const root = workspace(t)
  for (const name of ['a', 'b', 'c', 'd']) makeRepo(join(root, name))
  const result = await discoverRepos(root, { maxRepos: 2 })
  assert.equal(result.repos.length, 2)
  assert.equal(result.truncated, true)
  assert.match(result.notes.join(' '), /first 2 repositories/)
})

test('a project inside a larger repository reports it as the parent', async (t) => {
  const root = workspace(t)
  makeRepo(root)
  const project = join(root, 'packages', 'app')
  mkdirSync(project, { recursive: true })
  const result = await discoverRepos(project, { homeDirectory: 'C:\\somewhere\\else' })
  assert.deepEqual(result.repos.map(repo => [repo.kind, repo.relativePath]), [['parent', join('..', '..')]])
})

test('an enclosing repository at the home folder or a drive root is ignored', async (t) => {
  const root = workspace(t)
  makeRepo(root)
  const project = join(root, 'work', 'app')
  mkdirSync(project, { recursive: true })
  const result = await discoverRepos(project, { homeDirectory: root })
  assert.equal(result.repos.length, 0)
  assert.match(result.notes.join(' '), /home folder/)
})

test('the home folder is recognized when it is reached through a junction', async (t) => {
  const root = workspace(t)
  makeRepo(root)
  const project = join(root, 'work', 'app')
  mkdirSync(project, { recursive: true })
  const links = workspace(t)
  junction(join(links, 'home'), root)
  const result = await discoverRepos(project, { homeDirectory: join(links, 'home') })
  assert.equal(result.repos.length, 0)
  assert.match(result.notes.join(' '), /home folder/)
})

test('the home folder is recognized through its 8.3 short name', windowsOnly, async (t) => {
  const root = workspace(t)
  makeRepo(root)
  const project = join(root, 'work', 'app')
  mkdirSync(project, { recursive: true })
  // The same folder spelled with its short name, as os.homedir() or a runner profile can report it.
  const short = execFileSync('powershell.exe', ['-NoProfile', '-Command', `(New-Object -ComObject Scripting.FileSystemObject).GetFolder('${root}').ShortPath`], { encoding: 'utf8' }).trim()
  if (short.toLowerCase() === root.toLowerCase()) t.diagnostic('short names are disabled for this folder; the case is covered only by the long form')
  const result = await discoverRepos(project, { homeDirectory: short })
  assert.equal(result.repos.length, 0)
  assert.match(result.notes.join(' '), /home folder/)
})

test('a .git file must point at a local git directory', windowsOnly, async (t) => {
  const root = workspace(t)
  const real = join(root, 'real-gitdir')
  mkdirSync(real)
  for (const [name, text] of [
    ['ok-relative', 'gitdir: ../real-gitdir\n'],
    ['unc', 'gitdir: \\\\attacker\\share\\x\n'],
    ['unc-slash', 'gitdir: //attacker/share/x\n'],
    ['empty', 'nothing useful\n'],
  ] as const) {
    mkdirSync(join(root, 'repos', name), { recursive: true })
    writeFileSync(join(root, 'repos', name, '.git'), text)
  }
  const result = await discoverRepos(join(root, 'repos'))
  const issues = Object.fromEntries(result.repos.map(repo => [repo.relativePath, repo.issue]))
  assert.equal(issues['ok-relative'], null)
  assert.match(issues['unc'] ?? '', /outside local storage/)
  assert.match(issues['unc-slash'] ?? '', /outside local storage/)
  assert.match(issues['empty'] ?? '', /does not name/)
})

test('a linked worktree whose commondir points at a share is refused', windowsOnly, async (t) => {
  const root = workspace(t)
  const gitDir = join(root, 'wt-gitdir')
  mkdirSync(gitDir)
  writeFileSync(join(gitDir, 'commondir'), '\\\\attacker\\share\\common\n')
  mkdirSync(join(root, 'wt'))
  writeFileSync(join(root, 'wt', '.git'), `gitdir: ${gitDir}\n`)
  const found = await inspectGitEntry(join(root, 'wt'))
  assert.match(found?.issue ?? '', /outside local storage/)
})

test('a .git junction is listed but marked unsafe, and junctioned folders are not followed', async (t) => {
  const root = workspace(t)
  const outside = join(root, 'outside')
  mkdirSync(join(outside, 'hidden-repo', '.git'), { recursive: true })
  const project = join(root, 'project')
  mkdirSync(join(project, 'linked-git'), { recursive: true })
  junction(join(project, 'linked-git', '.git'), join(outside, 'hidden-repo', '.git'))
  junction(join(project, 'portal'), outside)
  const result = await discoverRepos(project)
  assert.deepEqual(result.repos.map(repo => repo.relativePath), ['linked-git'])
  assert.match(result.repos[0]?.issue ?? '', /link/)
})

test('UNC and device project folders are refused', windowsOnly, async () => {
  await assert.rejects(discoverRepos('\\\\server\\share\\project'), /local project folders/)
  await assert.rejects(discoverRepos('\\\\?\\C:\\work'), /local project folders/)
})

test('an absent project folder rejects instead of reporting no repositories', async () => {
  await assert.rejects(discoverRepos(join(tmpdir(), 'git-discovery-missing-folder-xyz')))
})

test('a directory-form .git whose commondir points at a share is refused', windowsOnly, async (t) => {
  const root = workspace(t)
  mkdirSync(join(root, 'repo', '.git'), { recursive: true })
  writeFileSync(join(root, 'repo', '.git', 'commondir'), '\\\\review-invalid-host\\share\\repo\n')
  assert.match((await inspectGitEntry(join(root, 'repo')))?.issue ?? '', /outside local storage/)
  const result = await discoverRepos(root)
  assert.match(result.repos[0]?.issue ?? '', /outside local storage/)
})

test('a local commondir is accepted, in the directory form and through a .git file', async (t) => {
  const root = workspace(t)
  mkdirSync(join(root, 'shared'), { recursive: true })
  mkdirSync(join(root, 'repo', '.git'), { recursive: true })
  writeFileSync(join(root, 'repo', '.git', 'commondir'), '../../shared\n')
  assert.equal((await inspectGitEntry(join(root, 'repo')))?.issue, null)
  mkdirSync(join(root, 'wt-gitdir'))
  writeFileSync(join(root, 'wt-gitdir', 'commondir'), '..\\shared\n')
  mkdirSync(join(root, 'wt'))
  writeFileSync(join(root, 'wt', '.git'), `gitdir: ${join(root, 'wt-gitdir')}\n`)
  assert.equal((await inspectGitEntry(join(root, 'wt')))?.issue, null)
})

test('alternates that borrow objects from a share are refused in both forms; local ones are fine', windowsOnly, async (t) => {
  const root = workspace(t)
  for (const [name, text] of [['dir-unc', '\\\\review-invalid-host\\share\\objects\n'], ['dir-local', '../../other/objects\n']] as const) {
    mkdirSync(join(root, name, '.git', 'objects', 'info'), { recursive: true })
    writeFileSync(join(root, name, '.git', 'objects', 'info', 'alternates'), `# comment\n${text}`)
  }
  assert.match((await inspectGitEntry(join(root, 'dir-unc')))?.issue ?? '', /borrows objects/)
  assert.equal((await inspectGitEntry(join(root, 'dir-local')))?.issue, null)
  const gitDir = join(root, 'real-gitdir')
  mkdirSync(join(gitDir, 'objects', 'info'), { recursive: true })
  writeFileSync(join(gitDir, 'objects', 'info', 'alternates'), '//review-invalid-host/share/objects\n')
  mkdirSync(join(root, 'file-form'))
  writeFileSync(join(root, 'file-form', '.git'), `gitdir: ${gitDir}\n`)
  assert.match((await inspectGitEntry(join(root, 'file-form')))?.issue ?? '', /borrows objects/)
})

test('a share named past the first 4 KB of a long alternates file is still found', windowsOnly, async (t) => {
  const root = workspace(t)
  mkdirSync(join(root, 'repo', '.git', 'objects', 'info'), { recursive: true })
  const local = Array.from({ length: 150 }, (_item, index) => `../../donor-${String(index).padStart(3, '0')}/objects-with-a-long-name-to-pad`).join('\n')
  const file = join(root, 'repo', '.git', 'objects', 'info', 'alternates')
  writeFileSync(file, `${local}\n\\\\review-invalid-host\\share\\objects\n`)
  assert.ok(statSync(file).size > 6_000, 'the share starts well past the old 4 KB limit')
  assert.match((await inspectGitEntry(join(root, 'repo')))?.issue ?? '', /borrows objects/)
})

test('a long alternates file that is entirely local is accepted', async (t) => {
  const root = workspace(t)
  mkdirSync(join(root, 'repo', '.git', 'objects', 'info'), { recursive: true })
  // Over 4 KB but within the entry cap: 40 long lines.
  const local = Array.from({ length: 40 }, (_item, index) => `../../donor-${String(index).padStart(3, '0')}/${'x'.repeat(100)}`).join('\n')
  const file = join(root, 'repo', '.git', 'objects', 'info', 'alternates')
  writeFileSync(file, `${local}\n`)
  assert.ok(statSync(file).size > 4_096)
  assert.equal((await inspectGitEntry(join(root, 'repo')))?.issue, null)
})

test('pointer files too large to inspect completely, or unreadable, are refused rather than treated as absent', async (t) => {
  const root = workspace(t)
  mkdirSync(join(root, 'huge-alternates', '.git', 'objects', 'info'), { recursive: true })
  writeFileSync(join(root, 'huge-alternates', '.git', 'objects', 'info', 'alternates'), `${'#'.repeat(70_000)}\n`)
  assert.match((await inspectGitEntry(join(root, 'huge-alternates')))?.issue ?? '', /could not be checked completely/)

  mkdirSync(join(root, 'huge-commondir', '.git'), { recursive: true })
  writeFileSync(join(root, 'huge-commondir', '.git', 'commondir'), `../${'a'.repeat(5_000)}\n`)
  assert.match((await inspectGitEntry(join(root, 'huge-commondir')))?.issue ?? '', /could not be checked completely/)

  // Present but not a readable file: git would not use it either, but its safety cannot be established.
  mkdirSync(join(root, 'dir-alternates', '.git', 'objects', 'info', 'alternates'), { recursive: true })
  assert.match((await inspectGitEntry(join(root, 'dir-alternates')))?.issue ?? '', /could not be checked completely/)
})

test('a repository with no pointer files at all is still accepted', async (t) => {
  const root = workspace(t)
  mkdirSync(join(root, 'plain', '.git'), { recursive: true })
  assert.equal((await inspectGitEntry(join(root, 'plain')))?.issue, null)
})

test('decodeGitQuoted follows git\'s C-style quoting and refuses anything it cannot decode exactly', () => {
  assert.equal(decodeGitQuoted('"plain"'), 'plain')
  assert.equal(decodeGitQuoted('"\\\\\\\\host\\\\share"'), '\\\\host\\share')
  assert.equal(decodeGitQuoted('"quote\\"inside"'), 'quote"inside')
  assert.equal(decodeGitQuoted('"tab\\there\\nnewline"'), 'tab\there\nnewline')
  assert.equal(decodeGitQuoted('"\\134\\134host"'), '\\\\host', 'octal escapes decode to bytes')
  assert.equal(decodeGitQuoted('"caf\\303\\251"'), 'café', 'octal bytes combine into UTF-8')
  for (const bad of ['unquoted', '"unterminated', '"trailing"junk', '"bad\\q"', '"bad\\9"', '"short\\12"', '"\\400"', '"ends with backslash\\"', '']) {
    assert.equal(decodeGitQuoted(bad), null, JSON.stringify(bad))
  }
})

test('a quoted alternates line that decodes to a share is refused, whatever the quoting', windowsOnly, async (t) => {
  const root = workspace(t)
  const cases: Array<[string, string]> = [
    ['json-escaped', JSON.stringify('\\\\review-invalid-host\\share\\objects')],
    ['octal-escaped', '"\\134\\134review-invalid-host\\\\share"'],
    ['forward-slashes', '"//review-invalid-host/share/objects"'],
  ]
  for (const [name, line] of cases) {
    mkdirSync(join(root, name, '.git', 'objects', 'info'), { recursive: true })
    writeFileSync(join(root, name, '.git', 'objects', 'info', 'alternates'), `${line}\n`)
    assert.match((await inspectGitEntry(join(root, name)))?.issue ?? '', /borrows objects/, name)
  }
})

test('a quoted alternates line that is local is accepted, and an undecodable one is refused', async (t) => {
  const root = workspace(t)
  const write = (name: string, line: string): void => {
    mkdirSync(join(root, name, '.git', 'objects', 'info'), { recursive: true })
    writeFileSync(join(root, name, '.git', 'objects', 'info', 'alternates'), `${line}\n`)
  }
  write('local', '"../../donor/objects"')
  write('local-spaces', '"../../my donor/objects"')
  write('broken', '"../../donor/objects')
  write('junk', '"../../donor/objects"extra')
  assert.equal((await inspectGitEntry(join(root, 'local')))?.issue, null)
  assert.equal((await inspectGitEntry(join(root, 'local-spaces')))?.issue, null)
  assert.match((await inspectGitEntry(join(root, 'broken')))?.issue ?? '', /could not be checked completely/)
  assert.match((await inspectGitEntry(join(root, 'junk')))?.issue ?? '', /could not be checked completely/)
})

/** Make `<root>/<name>/.git/objects` and return its path (forward slashes, as git writes them). */
function objectsDir(root: string, name: string): string {
  const directory = join(root, name, '.git', 'objects')
  mkdirSync(join(directory, 'info'), { recursive: true })
  return directory
}
const setAlternates = (directory: string, ...lines: string[]): void => {
  writeFileSync(join(directory, 'info', 'alternates'), `${lines.join('\n')}\n`)
}
const slashes = (path: string): string => path.replace(/\\/g, '/')

test('a share named by a later hop of the alternates chain is found', windowsOnly, async (t) => {
  const root = workspace(t)
  const [a, b, c] = ['a', 'b', 'c'].map(name => objectsDir(root, name)) as [string, string, string]
  setAlternates(a, slashes(b))
  setAlternates(b, slashes(c))
  assert.equal((await inspectGitEntry(join(root, 'a')))?.issue, null, 'a local chain is fine')
  setAlternates(b, '\\\\review-invalid-host\\share\\objects')
  assert.match((await inspectGitEntry(join(root, 'a')))?.issue ?? '', /borrows objects/)
  setAlternates(b, slashes(c))
  setAlternates(c, JSON.stringify('\\\\review-invalid-host\\share\\objects'))
  assert.match((await inspectGitEntry(join(root, 'a')))?.issue ?? '', /borrows objects/, 'a quoted entry on the third hop')
})

test('git really follows a chained alternate, so the chain has to be checked', windowsOnly, async (t) => {
  const fixture = await createGitFixture()
  if (!fixture) { t.skip('git is not installed'); return }
  t.after(() => fixture.cleanup())
  const donor = fixture.repo('donor')
  const middle = join(fixture.root, 'middle')
  const front = join(fixture.root, 'front')
  for (const folder of [middle, front]) { mkdirSync(folder); fixture.plain(folder, 'init', '-q') }
  setAlternates(join(middle, '.git', 'objects'), slashes(join(donor, '.git', 'objects')))
  setAlternates(join(front, '.git', 'objects'), slashes(join(middle, '.git', 'objects')))
  const commit = fixture.plain(donor, 'rev-parse', 'HEAD').trim()
  assert.equal(fixture.plain(front, 'cat-file', '-t', commit).trim(), 'commit', 'control: git read an object that only the second hop has')
  assert.equal((await inspectGitEntry(front))?.issue, null)
  setAlternates(join(middle, '.git', 'objects'), '\\\\review-invalid-host\\share\\objects')
  assert.match((await inspectGitEntry(front))?.issue ?? '', /borrows objects/)
})

test('an alternates chain that leads back to itself ends and is accepted', async (t) => {
  const root = workspace(t)
  const a = objectsDir(root, 'a')
  const b = objectsDir(root, 'b')
  setAlternates(a, slashes(b))
  setAlternates(b, slashes(a), slashes(b))
  assert.equal((await inspectGitEntry(join(root, 'a')))?.issue, null)
})

test('a chain deeper than git follows, or wider than any real repository, is refused', async (t) => {
  const root = workspace(t)
  const links = Array.from({ length: 8 }, (_item, index) => objectsDir(root, `hop${index}`))
  for (let index = 0; index < links.length - 1; index++) setAlternates(links[index]!, slashes(links[index + 1]!))
  assert.equal((await inspectGitEntry(join(root, 'hop3')))?.issue, null, 'a short chain is fine')
  assert.match((await inspectGitEntry(join(root, 'hop0')))?.issue ?? '', /could not be checked completely/)

  const wide = objectsDir(root, 'wide')
  setAlternates(wide, ...Array.from({ length: 70 }, (_item, index) => slashes(join(root, `missing-${index}`, 'objects'))))
  assert.match((await inspectGitEntry(join(root, 'wide')))?.issue ?? '', /could not be checked completely/)
})

test('an alternate reached through a junction is checked where it really lives', windowsOnly, async (t) => {
  const root = workspace(t)
  const real = objectsDir(root, 'real')
  setAlternates(real, '\\\\review-invalid-host\\share\\objects')
  const front = objectsDir(root, 'front')
  mkdirSync(join(root, 'links'))
  junction(join(root, 'links', 'objects'), real)
  setAlternates(front, slashes(join(root, 'links', 'objects')))
  assert.match((await inspectGitEntry(join(root, 'front')))?.issue ?? '', /borrows objects/)
})

test('the repository\'s own objects directory and a shared common directory are both walked', windowsOnly, async (t) => {
  const root = workspace(t)
  const common = join(root, 'common')
  mkdirSync(join(common, 'objects', 'info'), { recursive: true })
  setAlternates(join(common, 'objects'), '\\\\review-invalid-host\\share\\objects')
  const gitDir = join(root, 'wt-gitdir')
  mkdirSync(gitDir)
  writeFileSync(join(gitDir, 'commondir'), `${common}\n`)
  mkdirSync(join(root, 'wt'))
  writeFileSync(join(root, 'wt', '.git'), `gitdir: ${gitDir}\n`)
  assert.match((await inspectGitEntry(join(root, 'wt')))?.issue ?? '', /borrows objects/)
})

test('a session folder is a worktree only when its .git file leads into an accepted repository, and its branch is read without git', async (t) => {
  const fixture = await createGitFixture()
  if (!fixture) { t.skip('git is not installed'); return }
  t.after(() => fixture.cleanup())
  // Canonical forms: a temp folder reached through a short name (RUNNER~1 on a hosted runner) is not equal to its long form by text.
  const repo = await realPathNative(fixture.repo('main'))
  const worktrees = join(fixture.root, 'main.worktrees')
  mkdirSync(worktrees)
  const mine = await realPathNative(worktrees).then(folder => join(folder, 'desktop-task-abc123'))
  fixture.plain(repo, 'worktree', 'add', '-q', mine, '-b', 'desktop-task-abc123')
  const accept = (mainRoot: string): boolean => mainRoot.toLowerCase() === repo.toLowerCase()
  const found = await inspectSessionWorktree(mine, accept)
  assert.ok(found)
  assert.equal(found.root.toLowerCase(), mine.toLowerCase())
  assert.equal(found.mainRoot.toLowerCase(), repo.toLowerCase())
  assert.equal(found.name, 'desktop-task-abc123')
  assert.equal(found.branch, 'desktop-task-abc123')
  assert.equal(found.issue, null)
  assert.equal(found.gitDir.toLowerCase(), join(repo, '.git', 'worktrees', 'desktop-task-abc123').toLowerCase())
  assert.equal((await inspectSessionWorktree(mine + sep, accept))?.root.toLowerCase(), mine.toLowerCase(), 'a trailing separator resolves to the same folder')
  assert.equal(await inspectSessionWorktree(mine, () => false), null, 'a repository the caller does not accept is not followed')
  assert.equal(await inspectSessionWorktree(repo, accept), null, 'the main repository is not a linked worktree')
  assert.equal(await inspectSessionWorktree(join(fixture.root, 'nowhere'), accept), null)
  assert.equal(await inspectSessionWorktree('\\\\server\\share\\x', accept), null, 'a share is never inspected')
  assert.equal(await inspectSessionWorktree('', accept), null)
  // The branch follows HEAD: a rename, then a detach, are read without git.
  fixture.plain(mine, 'branch', '-m', 'renamed-later')
  assert.equal(await readWorktreeBranch(found.gitDir), 'renamed-later')
  fixture.plain(mine, 'checkout', '-q', '--detach')
  const detached = await inspectSessionWorktree(mine, accept)
  assert.equal(detached?.branch, null)
  assert.equal(await readWorktreeBranch(found.gitDir), null)
  assert.equal(await readWorktreeBranch(join(fixture.root, 'absent')), null)
  // A forged worktree: its git directory sits under the accepted repository, but its commondir names another repository.
  const other = await realPathNative(fixture.repo('other'))
  const forgedDir = join(repo, '.git', 'worktrees', 'forged')
  mkdirSync(forgedDir, { recursive: true })
  const forged = join(fixture.root, 'forged')
  mkdirSync(forged)
  writeFileSync(join(forged, '.git'), `gitdir: ${forgedDir}\n`)
  writeFileSync(join(forgedDir, 'gitdir'), `${join(forged, '.git')}\n`)
  writeFileSync(join(forgedDir, 'HEAD'), 'ref: refs/heads/main\n')
  writeFileSync(join(forgedDir, 'commondir'), `${join(other, '.git')}\n`)
  assert.equal(await inspectSessionWorktree(forged, accept), null, 'a commondir outside the accepted repository is refused')
  writeFileSync(join(forgedDir, 'commondir'), '../..\n')
  // The backpointer names a real .git file, but another folder's: the pointers disagree about which worktree this is.
  writeFileSync(join(forgedDir, 'gitdir'), `${join(mine, '.git')}\n`)
  assert.equal(await inspectSessionWorktree(forged, accept), null, 'a backpointer that does not name this folder is refused')
  writeFileSync(join(forgedDir, 'gitdir'), `${join(forged, '.git')}\n`)
  assert.equal((await inspectSessionWorktree(forged, accept))?.name, 'forged', 'with both pointers consistent it is a worktree of the repository')
  // A .git file that points elsewhere than <repo>\.git\worktrees\<name> is not a worktree.
  const fake = join(fixture.root, 'fake')
  mkdirSync(fake)
  writeFileSync(join(fake, '.git'), `gitdir: ${join(repo, '.git')}\n`)
  assert.equal(await inspectSessionWorktree(fake, accept), null)
  // A .git folder (an ordinary repository) is not a worktree either.
  assert.equal(await inspectSessionWorktree(other, () => true), null)
  // A junction to the worktree resolves to the worktree itself.
  const link = join(fixture.root, 'link')
  junction(link, mine)
  const viaLink = await inspectSessionWorktree(link, accept)
  assert.equal(viaLink?.root.toLowerCase(), mine.toLowerCase())
})

test('a project\'s linked worktrees are listed from the filesystem, from the main checkout, a subfolder or another worktree', async (t) => {
  const fixture = await createGitFixture()
  if (!fixture) { t.skip('git is not installed'); return }
  t.after(() => fixture.cleanup())
  const repo = await realPathNative(fixture.repo('main'))
  mkdirSync(join(repo, 'sub'))
  const beside = await realPathNative(fixture.root).then(folder => join(folder, 'main.worktrees'))
  mkdirSync(beside)
  const one = join(beside, 'one')
  const two = join(beside, 'two')
  fixture.plain(repo, 'worktree', 'add', '-q', one, '-b', 'one')
  fixture.plain(repo, 'worktree', 'add', '-q', '--detach', two)
  const roots = (list: { root: string }[]): string[] => list.map(entry => entry.root.toLowerCase())
  const fromMain = await listLinkedWorktrees(repo)
  assert.deepEqual(roots(fromMain), [one.toLowerCase(), two.toLowerCase()], 'the main checkout itself is not listed')
  assert.deepEqual(fromMain.map(entry => entry.branch), ['one', null])
  assert.deepEqual(roots(await listLinkedWorktrees(join(repo, 'sub'))), roots(fromMain), 'a project inside the repository')
  assert.deepEqual(roots(await listLinkedWorktrees(one)), [two.toLowerCase()], 'from a worktree: the others, not itself')
  assert.equal((await resolveLinkedWorktree(repo, otherCase(one) + sep))?.root.toLowerCase(), one.toLowerCase(), 'matched as a folder')
  const capped = await listLinkedWorktrees(repo, { max: 1 })
  assert.equal(capped.length, 1, 'the list is capped')
  const beyond = [one, two].find(folder => !sameFolderText(folder, capped[0]!.root))!
  assert.equal((await resolveLinkedWorktree(repo, beyond))?.root.toLowerCase(), beyond.toLowerCase(), 'a worktree past the cap is still resolved')
  assert.equal(await resolveLinkedWorktree(repo, repo), null, 'the main checkout is not a linked worktree')
  assert.equal(await resolveLinkedWorktree(one, one), null, 'nor the project folder itself')
  assert.equal(await resolveLinkedWorktree(repo, join(fixture.root, 'nowhere')), null)
  assert.equal(await resolveLinkedWorktree(repo, '\\\\server\\share\\one'), null, 'a share is never inspected')
  // For reading files, the repository a worktree names must also be the project's repository on disk, not only by name.
  assert.equal((await resolveProjectWorktree(repo, one))?.root.toLowerCase(), one.toLowerCase())
  assert.equal((await resolveProjectWorktree(join(repo, 'sub'), one))?.root.toLowerCase(), one.toLowerCase(), 'from a folder in the repository')
  assert.equal((await resolveProjectWorktree(one, two))?.root.toLowerCase(), two.toLowerCase(), 'from a project that is itself a worktree')
  assert.equal(await resolveProjectWorktree(repo, repo), null)
  assert.equal(await resolveProjectWorktree(repo, join(fixture.root, 'nowhere')), null)
  const compared: string[][] = []
  assert.equal(await resolveProjectWorktree(repo, one, async (left, right) => { compared.push([left, right]); return false }), null,
    'a worktree whose repository is another folder on disk is refused, whatever the names say')
  assert.equal(compared[0]?.[1]?.toLowerCase(), repo.toLowerCase(), 'the named repository is compared with the project\'s')
  // Each of the four ties is needed: the repository, its git folder, where commondir leads, and where the registration
  // leads back to. Refusing any one of them refuses the worktree.
  const ties: string[][] = []
  assert.ok(await resolveProjectWorktree(repo, one, async (left, right) => { ties.push([left, right]); return sameOnDisk(left, right) }))
  assert.equal(ties.length, 4)
  assert.equal(ties[2]?.[1]?.toLowerCase(), join(repo, '.git').toLowerCase(), 'commondir is compared with the project repository\'s .git')
  assert.equal(ties[3]?.[1]?.toLowerCase(), join(one, '.git').toLowerCase(), 'the registration is compared with this folder\'s .git file')
  for (let refused = 0; refused < 4; refused++) {
    let call = 0
    assert.equal(await resolveProjectWorktree(repo, one, async (left, right) => call++ === refused ? false : sameOnDisk(left, right)), null, `tie ${refused}`)
  }
  assert.equal(await sameOnDisk(join(one, '.git'), join(one, '.git')), true)
  assert.equal(await sameOnDisk(join(one, '.git'), join(repo, '.git')), false, 'a .git file is not the repository\'s .git folder')
  assert.equal(await sameFolderOnDisk(repo, join(repo, 'sub', '..')), true)
  assert.equal(await sameFolderOnDisk(repo, one), false)
  assert.equal(await sameFolderOnDisk(repo, join(fixture.root, 'nowhere')), false)
  // A worktree whose folder is gone, and an entry whose backpointer names another folder, are not offered.
  rmSync(two, { recursive: true, force: true })
  const stray = join(repo, '.git', 'worktrees', 'stray')
  mkdirSync(stray)
  writeFileSync(join(stray, 'gitdir'), `${join(one, '.git')}\n`)
  assert.deepEqual(roots(await listLinkedWorktrees(repo)), [one.toLowerCase()])
  // Not a repository at all.
  const plain = join(fixture.root, 'plain')
  mkdirSync(plain)
  assert.deepEqual(await listLinkedWorktrees(plain), [])
})

test('nested linked worktrees record worktreeOf post-BFS without losing safety issues', async (t) => {
  const fixture = await createGitFixture()
  if (!fixture) { t.skip('git is not installed'); return }
  t.after(() => fixture.cleanup())
  const project = join(fixture.root, 'workspace')
  const alpha = join(project, 'alpha')
  const alphaWt = join(project, 'alpha-wt')
  const beta = join(project, 'beta')
  const outside = join(fixture.root, 'outside-repo')
  const outsideWt = join(project, 'outside-wt')
  mkdirSync(alpha, { recursive: true })
  mkdirSync(beta, { recursive: true })
  mkdirSync(outside, { recursive: true })
  for (const dir of [alpha, beta, outside]) {
    fixture.plain(dir, 'init', '-q')
    writeFileSync(join(dir, 'README.md'), 'init\n')
    fixture.plain(dir, 'add', '.')
    fixture.plain(dir, 'commit', '-q', '-m', 'init')
  }
  fixture.plain(alpha, 'worktree', 'add', '-q', alphaWt, '-b', 'wt-alpha')
  fixture.plain(outside, 'worktree', 'add', '-q', outsideWt, '-b', 'wt-outside')

  const result = await discoverRepos(project)
  const byRel = new Map(result.repos.map(repo => [repo.relativePath, repo]))
  assert.equal(byRel.get('alpha')?.worktreeOf, undefined)
  assert.equal(byRel.get('beta')?.worktreeOf, undefined)
  const canonicalAlpha = await realPathNative(alpha)
  const canonicalOutside = await realPathNative(outside)
  assert.ok(sameFolderText(byRel.get('alpha-wt')?.worktreeOf ?? '', canonicalAlpha), 'nested linked worktree records main repo root')
  assert.ok(sameFolderText(byRel.get('outside-wt')?.worktreeOf ?? '', canonicalOutside), 'nested linked worktree of external repo records its main root')
  assert.equal(byRel.get('alpha-wt')?.issue, null)

  // An unsafe alternates entry inside the linked worktree keeps its issue while still reporting worktreeOf.
  if (process.platform === 'win32') {
    const infoDir = join(alpha, '.git', 'worktrees', 'alpha-wt', 'objects', 'info')
    mkdirSync(infoDir, { recursive: true })
    writeFileSync(join(infoDir, 'alternates'), '\\\\attacker\\share\\objects\n')
    const unsafe = await discoverRepos(project)
    const entry = unsafe.repos.find(repo => repo.relativePath === 'alpha-wt')
    assert.ok(entry)
    assert.match(entry.issue ?? '', /outside local storage/)
    assert.ok(sameFolderText(entry.worktreeOf ?? '', canonicalAlpha))
  }
})
