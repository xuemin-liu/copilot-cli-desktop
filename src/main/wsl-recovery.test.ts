import assert from 'node:assert/strict'
import { chmod, lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { checkTrashable, saveSnapshot } from './git-discard.js'
import { WslRecovery } from './wsl-recovery.js'

const linux = { skip: process.platform !== 'linux' }
async function fixture(t: test.TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'wsl-recovery-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const repo = join(home, 'project')
  await mkdir(repo)
  const storage = new WslRecovery(repo, home)
  return { home, repo, storage }
}

test('WSL keeps same-name moves and simultaneous tracked snapshots separate', linux, async t => {
  const { repo, storage } = await fixture(t)
  const now = new Date()
  for (const folder of ['first', 'second']) {
    await mkdir(join(repo, folder))
    const file = join(repo, folder, 'notes')
    await writeFile(file, folder)
    await storage.move(repo, file, new AbortController().signal)
    await writeFile(join(repo, 'tracked'), folder)
    await saveSnapshot(storage.directory, repo, ['tracked'], now, { verifyStorage: path => storage.verifyStorage(path) })
  }
  const restored = []
  for (const name of await readdir(storage.directory)) {
    const path = join(storage.directory, name)
    assert.equal((await lstat(path)).mode & 0o777, 0o700)
    const manifest = JSON.parse(await readFile(join(path, 'manifest.json'), 'utf8'))
    assert.equal(manifest.repository, repo)
    const moved = name.startsWith('untracked-')
    const content = await readFile(join(path, 'files', moved ? 'notes' : 'tracked'), 'utf8')
    if (moved) assert.equal(manifest.path, content + '/notes')
    restored.push(content)
  }
  assert.deepEqual(restored.sort(), ['first', 'first', 'second', 'second'])
})

test('WSL rejects overlap, aliases, public recovery folders and cancelled moves', linux, async t => {
  const { repo, home, storage } = await fixture(t)
  await assert.rejects(new WslRecovery(home, home).prepare(repo, []), /outside the workspace/)
  await symlink(repo, storage.directory)
  await assert.rejects(storage.prepare(repo, []), /private Linux/)
  await rm(storage.directory)
  await mkdir(storage.directory)
  await chmod(storage.directory, 0o755)
  await assert.rejects(storage.prepare(repo, []), /private Linux/)
  await chmod(storage.directory, 0o700)
  const file = join(repo, 'keep')
  await writeFile(file, 'mine')
  await assert.rejects(storage.move(repo, file, AbortSignal.abort()), /abort/i)
  assert.equal(await readFile(file, 'utf8'), 'mine')
  if (process.getuid?.() !== 0) {
    await mkdir(join(repo, 'blocked'), { mode: 0 })
    t.after(() => chmod(join(repo, 'blocked'), 0o700).catch(() => {}))
    assert.equal((await checkTrashable(repo, 'blocked')).ok, false)
    await chmod(join(repo, 'blocked'), 0o700)
  }
})

test('an untracked item that cannot be moved stays, says why, and leaves no recovery folder behind', linux, async t => {
  if (process.getuid?.() === 0) return t.skip('root may move anything')
  const { repo, storage } = await fixture(t)
  const locked = join(repo, 'locked')
  await mkdir(locked)
  await writeFile(join(locked, 'mine'), 'kept')
  await chmod(locked, 0o555)
  // Made removable again before any assertion can end the test: the fixture is deleted first.
  const failure = await storage.move(repo, locked, new AbortController().signal).then(() => null, (error: Error) => error)
  await chmod(locked, 0o755)
  assert.match(failure?.message ?? '', /owner and permissions/)
  assert.ok(!failure!.message.includes('EACCES') && failure!.message.length < 200)
  assert.deepEqual(await readdir(storage.directory), [])
  assert.equal(await readFile(join(locked, 'mine'), 'utf8'), 'kept')
  // A tab that closes at the last moment, and a cancelled discard, leave nothing either.
  const file = join(repo, 'file')
  await writeFile(file, 'mine')
  await assert.rejects(storage.move(repo, file, new AbortController().signal, async () => { throw new Error('closed') }), /closed/)
  assert.deepEqual(await readdir(storage.directory), [])
  assert.equal(await readFile(file, 'utf8'), 'mine')
})

test('taking back a recovery folder never deletes what arrived in it, nor the note of where it came from', linux, async t => {
  const { repo, storage } = await fixture(t)
  const file = join(repo, 'file')
  await writeFile(file, 'mine')
  await assert.rejects(storage.move(repo, file, new AbortController().signal, async () => {
    const [name] = await readdir(storage.directory)
    await writeFile(join(storage.directory, name!, 'files', 'arrived'), 'precious')
    throw new Error('stop')
  }), /stop/)
  const [name] = await readdir(storage.directory)
  assert.equal(await readFile(join(storage.directory, name!, 'files', 'arrived'), 'utf8'), 'precious')
  assert.equal(JSON.parse(await readFile(join(storage.directory, name!, 'manifest.json'), 'utf8')).path, 'file')
})

test('WSL preflights cross-device moves without removing anything', linux, async t => {
  const { home, storage } = await fixture(t)
  const other = await lstat('/dev/shm').catch(() => null)
  if (!other || other.dev === (await lstat(home)).dev) return t.skip('No separate tmpfs')
  const repo = await mkdtemp('/dev/shm/wsl-recovery-')
  t.after(() => rm(repo, { recursive: true, force: true }))
  const path = join(repo, 'keep')
  await writeFile(path, 'mine')
  const recovery = new WslRecovery(repo, home)
  assert.equal(recovery.directory, storage.directory)
  await assert.rejects(recovery.prepare(repo, [path]), /same filesystem/)
  assert.equal(await readFile(path, 'utf8'), 'mine')
})

test('WSL discards in a session worktree beside the workspace only while it is listed, and keeps the recovery folder apart from it', linux, async t => {
  const { home, repo } = await fixture(t)
  const worktree = join(home, 'project.worktrees', 'feature')
  const other = join(home, 'project.worktrees', 'other')
  await mkdir(join(worktree, 'nested'), { recursive: true })
  await mkdir(other)
  let listed = [worktree]
  const storage = new WslRecovery(repo, home, folder => listed.includes(folder))
  // Listed: prepared and moved from like a repository in the workspace.
  await storage.prepare(worktree, [])
  const file = join(worktree, 'notes')
  await writeFile(file, 'mine')
  await storage.move(worktree, file, new AbortController().signal)
  await assert.rejects(lstat(file), /ENOENT/)
  const moved = (await readdir(storage.directory)).filter(name => name.startsWith('untracked-'))
  assert.equal(moved.length, 1)
  assert.equal(JSON.parse(await readFile(join(storage.directory, moved[0]!, 'manifest.json'), 'utf8')).repository, worktree)
  // The workspace's own repositories are unaffected.
  await storage.prepare(repo, [])

  // The last session can close while the recovery folder for an item is made. The item then stays where it is, and
  // the folder made for it is removed. `stillOwned` runs after that work, so closing the tab in it is closing it then.
  listed = [worktree]
  const late = join(worktree, 'late')
  await writeFile(late, 'kept')
  const items = async () => (await readdir(storage.directory)).filter(name => name.startsWith('untracked-')).length
  const before = await items()
  let asked = 0
  await assert.rejects(storage.move(worktree, late, new AbortController().signal, async () => { asked++; listed = [] }), /No session runs in this worktree any more/)
  assert.equal(asked, 1)
  assert.equal(await readFile(late, 'utf8'), 'kept')
  assert.equal(await items(), before)
  // The caller's own answer stops it the same way.
  listed = [worktree]
  await assert.rejects(storage.move(worktree, late, new AbortController().signal, async () => { throw new Error('no longer owned') }), /no longer owned/)
  assert.equal(await readFile(late, 'utf8'), 'kept')
  assert.equal(await items(), before)
  // Cancelled while that last question was being answered: left in place as well.
  const cancelled = new AbortController()
  await assert.rejects(storage.move(worktree, late, cancelled.signal, async () => { cancelled.abort() }), /abort/i)
  assert.equal(await readFile(late, 'utf8'), 'kept')
  assert.equal(await items(), before)
  // And with the session still open it is moved.
  await storage.move(worktree, late, new AbortController().signal, async () => {})
  await assert.rejects(lstat(late), /ENOENT/)
  assert.equal(await items(), before + 1)

  // Another worktree, a folder below the listed one, and the listed one once its last session is gone.
  await assert.rejects(storage.prepare(other, []), /outside the workspace/)
  await assert.rejects(storage.prepare(join(worktree, 'nested'), []), /outside the workspace/)
  listed = []
  await assert.rejects(storage.prepare(worktree, []), /outside the workspace/)
  // Without a list, as before: nothing outside the workspace.
  await assert.rejects(new WslRecovery(repo, home).prepare(worktree, []), /outside the workspace/)

  // A listed folder that holds the recovery folder, or lies in it, is refused whatever the host listed.
  listed = [home]
  await assert.rejects(storage.prepare(home, []), /outside the workspace/)
  const inside = join(storage.directory, 'worktree')
  await mkdir(inside)
  listed = [inside]
  await assert.rejects(storage.prepare(inside, []), /outside the workspace/)
  // A listed path that reaches the worktree through a link is not the folder Git named.
  const alias = join(home, 'alias')
  await symlink(worktree, alias)
  listed = [alias, worktree]
  await assert.rejects(storage.prepare(alias, []), /outside the workspace/)
})
