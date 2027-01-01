import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmod, link, mkdir, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { samePackScope, type PackScope } from './pack-scope.js'
import { linuxPacks, linuxPlugins } from './wsl-extensions.js'
import type { PackChange, PluginChange } from './wsl-protocol.js'

const linux = { skip: process.platform !== 'linux' }
const install = { action: 'install', source: JSON.stringify({
  schemaVersion: 1, id: 'example', version: '1.0.0',
  skills: [{ name: 'read-docs', description: 'Read docs', instructions: 'Read the docs.' }],
}) } as const

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'desktop-linux-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const base = join(home, '.copilot')
  const target = join(base, 'skills')
  const binary = join(home, 'copilot')
  const env = { HOME: home, PATH: home, COPILOT_HOME: base, GH_TOKEN: 'must-not-inherit' }
  await writeFile(binary, [
    '#!/bin/sh',
    'test -z "$GH_TOKEN" || exit 90',
    'case "$1" in',
    '  --version) echo 1.2.3 ;;',
    '  --help) printf "  plugin       Manage plugins\\n  --plugin-dir <directory>\\n" ;;',
    '  plugin) test "$PWD" = "$HOME" || exit 91',
    '    if test "$2" = list; then echo "[]"; exit; fi',
    '    if test "$3" = broken; then echo "install failed" >&2; exit 1; fi',
    '    if test "$3" = unlisted; then echo "Warning: no plugin named unlisted" >&2; exit; fi',
    '    printf "%s\\n" "$*" >> "$COPILOT_HOME.log" ;;',
    '  *) exit 92 ;;',
    'esac',
  ].join('\n'), { mode: 0o700 })
  const options = { explicitOnly: true, cli: 'copilot' } as const
  const list = async () => (await linuxPacks({ op: 'packs', ...options }, env))!
  const change = (change: PackChange, expected = target) => linuxPacks({ op: 'change-pack', ...options, target: expected, change }, env)
  const plugin = (change: PluginChange, expected = base) =>
    linuxPlugins(home, { op: 'change-plugin', explicitOnly: true, target: expected, change }, env)
  const plugins = () => linuxPlugins(home, { op: 'plugins', explicitOnly: true }, env)
  return { home, base, target, env, binary, list, change, plugin, plugins,
    registry: join(base, '.copilot-desktop-skill-packs'), file: join(target, 'read-docs', 'SKILL.md') }
}

test('a list or preview expires on session replacement or distro change even with the same path and receipt', () => {
  const distro = { name: 'Ubuntu', root: '/home/user/project', guid: randomUUID() }
  const scope: PackScope = { tabId: 'one', profileId: 'one', session: {}, distro, cli: 'copilot' }
  assert.ok(samePackScope(scope, { ...scope, distro: { ...distro } }))
  for (const other of [{ session: {} }, { profileId: 'two' }, { distro: undefined }, { distro: { ...distro, guid: randomUUID() } }]) {
    assert.equal(samePackScope(scope, { ...scope, ...other }), false)
  }
})

test('Linux pack inspection creates nothing and installation protects declared personal names', linux, async t => {
  const a = await fixture(t)
  assert.deepEqual(await a.list(), { target: a.target, packs: [], unreadable: [] })
  assert.deepEqual(await readdir(a.home), ['copilot'])
  await assert.rejects(a.change(install, '/wrong'), /folder changed/)
  await assert.rejects(a.change({ action: 'install', source: '{}' }), /fields/)
  const folder = join(a.home, '.agents', 'skills', 'different')
  await mkdir(folder, { recursive: true })
  const text = '---\nname: read-docs\n---\nPersonal'
  await writeFile(join(folder, 'SKILL.md'), text)
  await assert.rejects(a.change(install), /already exists/)
  assert.equal(await readFile(join(folder, 'SKILL.md'), 'utf8'), text)
  assert.deepEqual((await a.list()).packs, [])
})

test('removal stays in one Linux installation and protects edited files in the other', linux, async t => {
  const a = await fixture(t)
  const b = await fixture(t)
  await a.change(install)
  await b.change(install)
  const first = (await a.list()).packs[0]!
  const second = (await b.list()).packs[0]!
  const remove = { action: 'remove', id: first.id, token: first.token } as const
  await assert.rejects(b.change(remove), /Pack changed/)
  await writeFile(b.file, 'Local edit')
  assert.equal((await b.list()).packs[0]?.canRemove, false)
  await assert.rejects(b.change({ ...remove, token: second.token }), /changed/)
  await a.change(remove)
  assert.deepEqual((await a.list()).packs, [])
  await assert.rejects(readFile(a.file), /ENOENT/)
  await b.change({ action: 'forget', id: second.id, token: second.token })
  assert.equal(await readFile(b.file, 'utf8'), 'Local edit')
  assert.deepEqual((await b.list()).packs, [])
})

test('unsafe registry, unexpected links and interrupted removal never confer ownership', linux, async t => {
  const a = await fixture(t)
  await mkdir(a.base)
  await symlink(a.home, a.registry)
  await assert.rejects(a.change(install), /without links/)
  await unlink(a.registry)
  await a.change(install)
  const { id, token } = (await a.list()).packs[0]!
  const other = join(a.home, 'copy')
  await link(a.file, other)
  await assert.rejects(a.change({ action: 'remove', id, token }), /changed/)
  await unlink(other)
  const stage = join(a.registry, randomUUID() + '.tmp')
  await link(a.file, stage)
  assert.equal((await a.list()).packs[0]?.canRemove, true)
  await unlink(stage)
  await unlink(a.file)
  await assert.rejects(a.change({ action: 'remove', id, token }), /changed/)
  assert.equal((await a.list()).packs[0]?.canRemove, false)
})

test('missing CLI, relative and implicit test homes fail before changing storage', linux, async t => {
  const a = await fixture(t)
  await unlink(a.binary)
  await assert.rejects(a.change(install), /Install Linux Copilot/)
  await assert.rejects(a.plugins(), /Install Linux Copilot/)
  for (const path of ['', 'relative', '/mnt/c/users']) {
    a.env.COPILOT_HOME = path
    await assert.rejects(a.list(), /home/)
    await assert.rejects(a.plugins(), /home/)
  }
  assert.deepEqual(await readdir(a.home), [])
})

test('a CLI home that others can write is refused by name', linux, async t => {
  const a = await fixture(t)
  await mkdir(a.base)
  await chmod(a.base, 0o775)
  for (const run of [a.list, a.plugins]) {
    await assert.rejects(run(), (error: Error) => error.message.endsWith('permissions of ' + a.base))
  }
})

test('Linux plugin commands use only the selected workspace, scrub credentials and report failures', linux, async t => {
  const a = await fixture(t)
  const b = await fixture(t)
  assert.deepEqual(await a.plugins(), { target: a.base, output: '[]' })
  await assert.rejects(a.plugin({ action: 'install', value: 'broken' }), /install failed/)
  await assert.rejects(a.plugin({ action: 'remove', value: '--all' }), /dash/)
  await assert.rejects(a.plugin({ action: 'install', value: 'owner/repo' }, b.base), /home changed/)
  assert.equal(await a.plugin({ action: 'disable', value: 'unlisted' }), 'Warning: no plugin named unlisted')
  assert.equal(await a.plugin({ action: 'install', value: 'owner/repo' }), '')
  for (const action of ['enable', 'disable', 'remove'] as const) await a.plugin({ action, value: 'demo' })
  assert.equal(await readFile(a.base + '.log', 'utf8'), 'plugin install owner/repo\nplugin enable demo\nplugin disable demo\nplugin uninstall demo\n')
  assert.deepEqual(await readdir(b.home), ['copilot'])
  await mkdir(a.base)
  await symlink(b.home, join(a.base, 'plugins'))
  await assert.rejects(a.plugin({ action: 'remove', value: 'demo' }), /without links/)
  await writeFile(b.binary, '#!/bin/sh\necho 1.0.0\n')
  await assert.rejects(b.plugins(), /Update Linux Copilot/)
})
