import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { copilotFolder, copilotStartedIn, worksInFolder } from './wsl-copilot-folder.js'

const linux = { skip: process.platform !== 'linux' }

async function fixture(t: test.TestContext) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'wsl-folder-')))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = join(home, 'project'), store = join(home, 'store'), id = randomUUID()
  await mkdir(join(root, 'src', 'deep'), { recursive: true })
  await mkdir(join(store, id), { recursive: true })
  const start = (data: object = {}, extra: object = {}) => writeFile(join(store, id, 'events.jsonl'), JSON.stringify({
    type: 'session.start', data: { startTime: '2026-01-01T00:00:00Z', sessionId: id, context: { cwd: root }, ...data }, ...extra }) + '\n')
  await start()
  return { home, root, store, id, start, yaml: join(store, id, 'workspace.yaml') }
}

test('a moved Copilot conversation is never read as still being where it began', linux, async t => {
  const { root, store, id, yaml } = await fixture(t)
  assert.equal(await copilotFolder(store, id), root, 'nothing recorded since the start')
  await writeFile(yaml, 'name: no folder here\n')
  assert.equal(await copilotFolder(store, id), root)
  await writeFile(yaml, 'cwd: ' + root + '/src\n')
  assert.equal(await copilotFolder(store, id), root + '/src')
  for (const unusable of ['cwd: /' + 'x'.repeat(1024) + '\n', 'cwd:\n', 'cwd: /other\n' + '#'.repeat(64 * 1024)]) {
    await writeFile(yaml, unusable)
    assert.equal(await copilotFolder(store, id), null, unusable.slice(0, 20))
  }
  await rm(yaml)
  await mkdir(yaml)
  assert.equal(await copilotFolder(store, id), null, 'not a file')
})

test('only the first record of the conversation itself says where it began', linux, async t => {
  const { home, root, store, id, start } = await fixture(t)
  assert.equal(await copilotStartedIn(store, id, root), true)
  assert.equal(await copilotStartedIn(store, id, root + '/src'), false)
  for (const [data, extra] of [[{ sessionId: randomUUID() }, {}], [{ sessionId: undefined }, {}], [{ parentToolCallId: 'x' }, {}],
    [{ detachedFromSpawningParentSessionId: 'x' }, {}], [{}, { agentId: 'x' }], [{}, { type: 'session.resume' }]] as const) {
    await start(data, extra)
    assert.equal(await copilotStartedIn(store, id, root), false, JSON.stringify([data, extra]))
  }
  await start()
  const log = join(store, id, 'events.jsonl')
  await rename(log, join(home, 'elsewhere'))
  await symlink(join(home, 'elsewhere'), log)
  assert.equal(await copilotStartedIn(store, id, root), false, 'a linked log')
})

test('a session may work in its folder or below it, in the same checkout only', linux, async t => {
  const { home, root } = await fixture(t)
  await mkdir(join(root, '.git', 'objects'), { recursive: true })
  await mkdir(join(root, 'vendor', 'lib', 'src'), { recursive: true })
  await mkdir(join(home, 'other'))
  await mkdir(join(home, 'project-two'))
  await symlink(join(home, 'other'), join(root, 'out'))
  await symlink(join(root, 'src'), join(root, 'in'))
  for (const inside of ['', '/src', '/src/deep', '/in', '/vendor/lib/src']) assert.equal(await worksInFolder(root, root + inside), true, inside)
  assert.equal(await worksInFolder('/', home), true, 'the root folder holds everything')
  await writeFile(join(root, 'vendor', 'lib', '.git'), 'gitdir: elsewhere\n')
  for (const outside of [home, join(home, 'other'), join(home, 'project-two'), root + '/out', root + '/.git', root + '/.git/objects',
    root + '/vendor/lib', root + '/vendor/lib/src', root + '/missing']) assert.equal(await worksInFolder(root, outside), false, outside)
  // A bare repository has no .git entry. A folder that only shares some of its names is an ordinary one.
  execFileSync('git', ['init', '--quiet', '--bare', join(root, 'cache.git')], { env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: '1' } })
  await mkdir(join(root, 'model', 'objects'), { recursive: true })
  await mkdir(join(root, 'model', 'refs'))
  await mkdir(join(root, 'admin'))
  for (const name of ['HEAD', 'commondir']) await writeFile(join(root, 'admin', name), 'x\n')
  for (const bare of ['/cache.git', '/cache.git/refs/heads', '/admin']) assert.equal(await worksInFolder(root, root + bare), false, bare)
  assert.equal(await worksInFolder(root, root + '/model/objects'), true)
  await symlink('/nowhere', join(root, 'src', '.git'))
  assert.equal(await worksInFolder(root, root + '/src/deep'), false, 'a broken link named .git still marks another checkout')
})
