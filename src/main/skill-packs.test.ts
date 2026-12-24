import assert from 'node:assert/strict'
import { mkdirSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { SESSION_CLIS } from './session-cli.js'
import { cliSkillsLocations, provisionPrWorkflowSkillsForCli } from './pr-workflow-skills.js'
import { parseSkillPack } from './skill-pack-format.js'
import { readSkillPack, skillPacks } from './skill-packs.js'

const first = { name: 'exa-search', description: 'Search: "Exa"', instructions: 'Search the checkout.' }
const second = { ...first, name: 'exa-review' }
const data = { schemaVersion: 1, id: 'exa', version: '1.0.0', skills: [first, second] }
const pack = parseSkillPack(data)

async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'skill-packs-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

test('only structured standalone skills can generate frontmatter', () => {
  assert.match(pack.skills[0]!.markdown, /description: "Search: \\"Exa\\""/)
  for (const name of ['../x', 'X', 'x.y', 'x--y', 'CON', 'aux', 'com3', 'lpt8', 'x-', '-x', 'x'.repeat(65), 'x\n']) {
    assert.throws(() => parseSkillPack({ ...data, id: name }))
    assert.throws(() => parseSkillPack({ ...data, skills: [{ ...first, name }] }))
  }
  for (const invalid of [
    { ...data, schemaVersion: 2 }, { ...data, version: 'next' }, { ...data, extra: 1 },
    ...[[], [first, first], Array(21).fill(first), [{ ...first, hooks: {} }], [{ ...first, 'allowed-tools': 'shell' }],
      [{ ...first, name: 'crew' }], [{ ...first, name: 'deliver-pr' }], [{ ...first, name: 'work-issue' }], [{ ...first, description: 'x\nhooks: x' }],
      [{ ...first, description: 'x'.repeat(1025) }], [{ ...first, instructions: 'é'.repeat(32769) }],
    ].map(skills => ({ ...data, skills })),
  ]) assert.throws(() => parseSkillPack(invalid))
  for (const text of ['', '   ', '!\x60cmd\x60', '\x60\x60\x60 !sh', '\u202eabc', 'a\0b', '\ud800']) {
    for (const key of ['description', 'instructions']) assert.throws(() => parseSkillPack({ ...data, skills: [{ ...first, [key]: text }] }))
  }
})

test('README and bundled generator examples import as written, bounded by UTF-8 file size', async t => {
  const file = join(await fixture(t), 'pack.json')
  for (const path of ['README.md', 'resources/pr-workflows/skills/create-desktop-skill-pack/SKILL.md']) {
    const example = (await readFile(path, 'utf8')).match(/\x60{3}json\r?\n(\{\s*"schemaVersion": 1,\s*"id": "exa",[\s\S]*?)\r?\n\x60{3}/)
    assert.ok(example)
    await writeFile(file, example[1]!)
    const parsed = await readSkillPack(file)
    assert.equal(parsed.skills.length, path === 'README.md' ? 2 : 1)
    assert.equal(parsed.skills.at(-1)!.name, 'exa-review')
  }
  await writeFile(file, Buffer.alloc(256 * 1024 + 1))
  await assert.rejects(readSkillPack(file), /exceeds/)
  await writeFile(file, Buffer.from([255]))
  await assert.rejects(readSkillPack(file), /encoded data/)
})

test('multi-skill install, persistence, concurrent provisioning, removal and stale requests across CLI homes', async t => {
  const home = await fixture(t)
  const env = { CODEX_HOME: join(home, 'custom') }
  for (const cli of SESSION_CLIS) {
    const store = skillPacks(cli, env, home)
    assert.deepEqual((await store.list()).packs, [])
    await Promise.all([store.install(pack), provisionPrWorkflowSkillsForCli(cli, resolve('resources/pr-workflows'), env, home)])
    const [item] = (await skillPacks(cli, env, home).list()).packs
    assert.ok(item?.canRemove)
    assert.deepEqual(item.names, [first.name, second.name])
    for (const skill of pack.skills) {
      assert.equal(await readFile(join(store.target, skill.name, 'SKILL.md'), 'utf8'), skill.markdown)
    }
    await assert.rejects(store.install(pack), /already installed/)
    await assert.rejects(store.remove(pack.id, 'old', false), /changed/)
    await rm(join(store.target, first.name), { recursive: true })
    assert.match((await store.list()).packs[0]!.problems[0]!, /missing/)
    await store.remove(pack.id, item.token, false)
    assert.deepEqual((await store.list()).packs, [])
    assert.ok(!(await readdir(store.target)).includes(second.name))
    assert.ok((await readdir(store.target)).includes('create-desktop-skill-pack'))
  }
})

test('case-insensitive collisions and shared personal skills are preserved', async t => {
  const home = await fixture(t)
  const store = skillPacks('codex', {}, home)
  for (const parent of [store.target, join(home, '.agents', 'skills')]) {
    const path = join(parent, 'Exa-Review')
    await mkdir(path, { recursive: true })
    await assert.rejects(store.install(pack), /already exists/)
    assert.deepEqual(await readdir(path), [])
    assert.ok(!(await readdir(store.target)).includes(first.name))
    await rm(path, { recursive: true })
  }
})

test('exclusive folder claim rolls back earlier skills if another writer races the second', async t => {
  const store = skillPacks('claude', {}, await fixture(t))
  let checks = 0
  await assert.rejects(store.install(pack, () => {
    if (++checks === 2) mkdirSync(join(store.target, second.name))
  }), { code: 'EEXIST' })
  assert.deepEqual(await readdir(store.target), [second.name])
  assert.deepEqual((await store.list()).packs, [])
})

test('edits, extra files and lost ownership block the entire removal. Forget preserves files', async t => {
  const store = skillPacks('claude', {}, await fixture(t))
  await store.install(pack)
  const item = (await store.list()).packs[0]!
  const dir = join(store.target, second.name)
  for (const file of ['notes', 'SKILL.md', '.desktop-skill-pack']) {
    const path = join(dir, file)
    const previous = file === 'notes' ? null : await readFile(path)
    await writeFile(path, 'personal')
    await assert.rejects(store.remove(pack.id, item.token, false), /exa-review/)
    assert.equal(await readFile(path, 'utf8'), 'personal')
    assert.equal(await readFile(join(store.target, first.name, 'SKILL.md'), 'utf8'), pack.skills[0]!.markdown)
    if (previous) await writeFile(path, previous)
    else await rm(path)
  }
  await store.remove(pack.id, item.token, true)
  assert.deepEqual((await store.list()).packs, [])
  assert.equal(await readFile(join(dir, 'SKILL.md'), 'utf8'), pack.skills[1]!.markdown)
})

test('a newly bundled name can be reported and forgotten but never removed', async t => {
  const home = await fixture(t)
  const store = skillPacks('copilot', {}, home)
  await store.install(pack)
  const path = join(cliSkillsLocations('copilot', {}, home).baseDir, '.copilot-desktop-skill-packs', 'exa.json')
  await writeFile(path, (await readFile(path, 'utf8')).replace('exa-review', 'co-work'))
  const item = (await store.list()).packs[0]!
  assert.equal(item.canRemove, false)
  await assert.rejects(store.remove(pack.id, item.token, false), /reserved/)
  await store.remove(pack.id, item.token, true)
})

test('links at input, intermediate directory and installed skill boundaries are refused', { skip: process.platform === 'win32' }, async t => {
  const home = await fixture(t)
  const store = skillPacks('antigravity', {}, home)
  const linked = join(home, 'input')
  await symlink(join(home, 'external'), linked)
  await assert.rejects(readSkillPack(linked), /regular file/)
  const config = join(home, '.gemini', 'config')
  await mkdir(join(home, '.gemini'))
  await symlink(home, config)
  await assert.rejects(store.install(pack), /without links/)
  await rm(config)
  await store.install(pack)
  const item = (await store.list()).packs[0]!
  const dir = join(store.target, second.name)
  for (const path of [join(dir, 'SKILL.md'), dir]) {
    await rm(path, { recursive: true })
    await symlink(home, path)
    await assert.rejects(store.remove(pack.id, item.token, false), /changed/)
    assert.ok((await readdir(store.target)).includes(first.name))
  }
})

test('damaged receipts are named without hiding healthy packs or blocking removal', async t => {
  const home = await fixture(t)
  const store = skillPacks('claude', {}, home)
  await store.install(pack)
  const registry = join(home, '.claude', '.copilot-desktop-skill-packs')
  for (const file of ['empty.json', 'exa (1).json']) await writeFile(join(registry, file), '')
  const { packs, unreadable } = await store.list()
  assert.deepEqual(unreadable, ['empty.json', 'exa (1).json'])
  assert.equal(packs[0]?.id, pack.id)
  await store.remove(pack.id, packs[0]!.token, false)
  assert.deepEqual((await readdir(registry)).sort(), unreadable)
  await store.install(pack)
  assert.equal((await store.list()).packs.length, 1)
})
