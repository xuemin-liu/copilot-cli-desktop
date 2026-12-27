import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { WslClient } from './wsl-client.js'
import { WslToolSettings } from './wsl-tool-settings.js'
import { checkWslToolReport, WSL_TOOLS, wslToolDirectories, wslToolVersion } from './wsl-tools.js'

const ubuntu = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555' }
const reimport = { name: 'Ubuntu', guid: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee' }
const bin = '/home/u/.nvm/versions/node/v24.0.0/bin'
const ok = async () => {}

async function fixture(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), 'wsl-paths-'))
  t.after(() => rm(folder, { recursive: true, force: true }))
  const restart = () => new WslToolSettings(() => folder)
  return { restart, settings: restart(), file: join(folder, 'wsl-tools-' + ubuntu.guid + '.json') }
}

test('only bounded, absolute Linux directories enter PATH, in literal order', () => {
  const input = [bin, "/opt/Sam's tools/λ & $(date)"]
  const paths = wslToolDirectories(input)
  assert.deepEqual(paths, input)
  input.reverse()
  assert.equal(paths[0], bin)
  assert.ok(Object.isFrozen(paths))
  for (const bad of [null, {}, bin, [123], new Array(1), [''], ['/'], ['relative'], ['~/bin'], ['/bin/'],
    ['/a//bin'], ['/a/../bin'], ['/./bin'], ['/a\nbin'], ['/a\u202ebin'], ['/a\\bin'], ['/a"b'],
    ['/a:/b'], ['/mnt/c'], ['/mnt/D/bin'], [bin, bin], Array.from({ length: 9 }, (_, i) => '/' + i),
    ['/' + 'a'.repeat(4095), '/b']]) assert.throws(() => wslToolDirectories(bad), /absolute Linux/)
})

test('tool reports keep expected tools in order and reject arbitrary version output and unsafe paths', () => {
  const report = WSL_TOOLS.map(tool => ({ tool, path: '/bin/' + tool, version: '1.2.3-beta.1', notes: ['OK'] }))
  assert.deepEqual(checkWslToolReport(report), report)
  assert.equal(wslToolVersion('1.2.3\nmore'), null)
  for (const change of [{ tool: 'git' as const }, { path: 'C:\\node' }, { path: '/a\u202eb' },
    { version: 'secret text' }, { notes: ['\x1b[0m'] }]) {
    assert.throws(() => checkWslToolReport([{ ...report[0]!, ...change }, ...report.slice(1)]))
  }
  assert.throws(() => checkWslToolReport(new Array(WSL_TOOLS.length)))
})

test('settings require confirmation and publication checks, and isolate reimports and registration mismatches', async t => {
  const { settings, restart, file } = await fixture(t)
  const fail = async () => { throw new Error('cancelled') }
  await assert.rejects(settings.save(ubuntu, [bin], fail, ok), /cancelled/)
  await assert.rejects(settings.save(ubuntu, [bin], ok, fail), /cancelled/)
  assert.deepEqual(restart().read(ubuntu), { active: [], saved: [] })
  const input = [bin, '/opt/cli/bin']
  await settings.save(ubuntu, input, async paths => { assert.deepEqual(paths, input) }, ok)
  assert.deepEqual(restart().read(ubuntu), { active: input, saved: input })
  assert.deepEqual(restart().read(reimport), { active: [], saved: [] })
  for (const content of ['{', JSON.stringify({ ...reimport, directories: input }),
    JSON.stringify({ ...ubuntu, name: 'Rocky10', directories: input }), JSON.stringify({ ...ubuntu, directories: ['.'] })]) {
    await writeFile(file, content)
    const next = restart()
    assert.match(next.read(ubuntu).problem!, /reset/)
    assert.throws(() => next.selection(ubuntu), /reset/)
    assert.deepEqual(await next.save(ubuntu, [], fail, ok), { active: [], saved: [] })
    assert.deepEqual(restart().selection(ubuntu).directories, [])
  }
})

test('a PTY starting during confirmation stages a new path, including when the client later disconnects', async t => {
  const { settings, restart } = await fixture(t)
  const initial = settings.selection(ubuntu)
  const client = new WslClient('0123456789abcdef', { ...ubuntu, root: '/' }, { toolSelection: initial })
  let release!: () => void
  const result = await settings.save(ubuntu, [bin], async () => {
    await assert.rejects(settings.save(ubuntu, [], ok, ok), /Wait/)
    release = initial.hold()
    client.close()
  }, ok)
  assert.deepEqual(result, { active: [], saved: [bin] })
  assert.equal(settings.selection(ubuntu), initial)
  assert.deepEqual(restart().selection(ubuntu).directories, [bin])
  release()
  release()
  assert.deepEqual(await settings.save(ubuntu, [bin], ok, ok), { active: [bin], saved: [bin] })
  assert.throws(() => initial.hold(), /changed/)
  const active = settings.selection(ubuntu)
  const live = active.hold()
  assert.deepEqual(await settings.save(ubuntu, [], ok, ok), { active: [bin], saved: [] })
  assert.deepEqual(restart().selection(ubuntu).directories, [])
  live()
})

test('review, migration, relay and attachment clients pin the selection until closed', async t => {
  const { settings } = await fixture(t)
  const initial = settings.selection(ubuntu)
  for (const profile of ['reviewer', 'migration', 'attachments', 'tools', 'meeting']) {
    const client = new WslClient(profile, { ...ubuntu, root: '/' }, {
      toolSelection: initial, ...(['tools', 'meeting'].includes(profile) ? { relay: {
        request: async () => { throw new Error('unexpected call') }, close() {},
      } } : {}),
    })
    assert.deepEqual(await settings.save(ubuntu, [bin], ok, ok), { active: [], saved: [bin] })
    client.close()
  }
  assert.deepEqual(await settings.save(ubuntu, [bin], ok, ok), { active: [bin], saved: [bin] })
})
