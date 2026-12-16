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
