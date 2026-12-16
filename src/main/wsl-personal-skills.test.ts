import assert from 'node:assert/strict'
import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { snapshotSkills, validateSkills, type PersonalSkill } from './wsl-personal-skills.js'
import { importPersonalSkills } from './wsl-skills.js'
import { encodeFrame } from './wsl-protocol.js'

const linux = { skip: process.platform !== 'linux' }
const guide = (name: string) => `---\r\nname: "${name}"\r\ndescription: Test\r\n---\r\nVerify settings.\r\n`
const skill = (name: string): PersonalSkill => ({ name, entries: [{ path: 'SKILL.md', data: Buffer.from(guide(name)).toString('base64') }] })

async function fixture(t: TestContext) {
  const home = await realpath(await mkdtemp(join(tmpdir(), 'desktop-personal-')))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
  const source = join(home, 'windows', 'skills')
  const selected = join(source, 'my-skill')
  await mkdir(join(selected, 'assets'), { recursive: true })
  await writeFile(join(selected, 'SKILL.md'), guide('my-skill'))
  await writeFile(join(selected, 'assets', 'data.bin'), Buffer.from([13, 10, 0, 255]))
  return { home, source, selected, dest: join(home, '.copilot', 'skills') }
}

test('personal copies include exact approved bytes only and fit the worker frame', async t => {
  const { source, selected } = await fixture(t)
  const { skills } = await snapshotSkills(source, [selected])
  await writeFile(join(selected, 'SKILL.md'), 'changed')
  assert.equal(skills[0]?.entries.find(e => e.path === 'SKILL.md')?.data, skill('my-skill').entries[0]?.data)
  const summary = validateSkills(skills)
  assert.equal(summary.files, 2)
  assert.equal(summary.bytes, guide('my-skill').length + 4)
  assert.match(summary.listing, /my-skill\/assets\/data.bin/)
  assert.ok(encodeFrame({ id: 1, request: { op: 'import-skills', skills, explicitOnly: true } }))
})

test('Windows picker accepts the same directory with different environment and dialog casing', { skip: process.platform !== 'win32' }, async t => {
  const { source, selected } = await fixture(t)
  const configured = source[0]!.toLowerCase() + source.slice(1).toUpperCase()
  assert.equal((await snapshotSkills(configured, [selected])).skills[0]?.name, 'my-skill')
  assert.equal((await snapshotSkills(source, [selected.toUpperCase()])).skills[0]?.name, 'my-skill')
})

test('picker rejects outside and nested selections, links, oversized files and managed folders', async t => {
  const { source, selected, home } = await fixture(t)
  await assert.rejects(snapshotSkills(source, [join(selected, 'assets')]), /directly/)
  await assert.rejects(snapshotSkills(source, [home]), /directly/)
  const alias = join(source, 'alias')
  await symlink(selected, alias, 'junction')
  await assert.rejects(snapshotSkills(source, [alias]), /links/)
  for (const marker of ['.copilot-desktop-managed.json', '.desktop-skill-pack', '.git', '.env']) {
    const path = join(selected, 'assets', marker)
    await writeFile(path, 'private')
    await assert.rejects(snapshotSkills(source, [selected]), /hidden/)
    await rm(path)
  }
  const extra = join(selected, 'assets', 'extra')
  await link(join(selected, 'SKILL.md'), extra)
  await assert.rejects(snapshotSkills(source, [selected]), /Linked/)
  await rm(extra)
  await writeFile(extra, Buffer.alloc(1024 * 1024 + 1))
  await assert.rejects(snapshotSkills(source, [selected]), /1 MiB/)
})

test('worker rejects spoofed names, untrusted paths, repeated skills and malformed guides', () => {
  const candidate = skill('my-skill')
  for (const name of ['crew', 'deliver-pr', 'Deliver-PR', 'con', '../outside', 'test\nname']) {
    assert.throws(() => validateSkills([skill(name)]))
  }
  assert.throws(() => validateSkills([candidate, candidate]), /duplicate/)
  for (const source of [guide('deliver-pr'), guide('My-skill'), 'missing header', guide('my-skill').replace('description:', 'name:')]) {
    assert.throws(() => validateSkills([{ name: candidate.name, entries: [{ path: 'SKILL.md', data: Buffer.from(source).toString('base64') }] }]), /declare/)
  }
  for (const path of ['skill.md', 'SKILL.md', 'sub/SKILL.md', '.git', '.desktop-skill-pack', '../escape', 'a\\b', '/file', 'CON.txt', 'a:b', 'b\u202eexe']) {
    assert.throws(() => validateSkills([{ ...candidate, entries: [...candidate.entries, { path, data: '' }] }]))
  }
})

test('WSL publishes a personal skill once and preserves all contents, private modes and local edits', linux, async t => {
  const { source, selected, home, dest } = await fixture(t)
  const { skills } = await snapshotSkills(source, [selected])
  await assert.rejects(importPersonalSkills(skills, true, {}, home), /test Copilot home/)
  const run = () => importPersonalSkills(skills, false, {}, home)
  assert.deepEqual((await Promise.all([run(), run()])).flat().sort(), ['copied', 'exists'])
  const dir = join(dest, 'my-skill')
  const file = join(dir, 'SKILL.md')
  assert.equal(await readFile(file, 'utf8'), guide('my-skill'))
  assert.deepEqual(await readFile(join(dir, 'assets', 'data.bin')), Buffer.from([13, 10, 0, 255]))
  assert.equal((await lstat(dir)).mode & 0o777, 0o700)
  assert.equal((await lstat(file)).mode & 0o777, 0o600)
  await writeFile(file, 'manual')
  assert.deepEqual(await run(), ['exists'])
  assert.equal(await readFile(file, 'utf8'), 'manual')
})

test('Linux collisions include case aliases, empty folders and declared names across both personal roots', linux, async t => {
  const { home, dest } = await fixture(t)
  await mkdir(join(dest, 'Other'), { recursive: true })
  const existing = join(home, '.agents', 'skills', 'alias')
  await mkdir(existing, { recursive: true })
  await writeFile(join(existing, 'SKILL.md'), guide('My-Skill'))
  assert.deepEqual(await importPersonalSkills(['other', 'my-skill', 'good'].map(skill), false, {}, home), ['exists', 'exists', 'copied'])
  assert.deepEqual((await readdir(dest)).sort(), ['Other', 'good'])
})

test('WSL refuses redirected Copilot skill storage', linux, async t => {
  const { home, source, dest } = await fixture(t)
  await mkdir(join(home, '.copilot'))
  await symlink(source, dest)
  await assert.rejects(importPersonalSkills([skill('other')], false, {}, home), /without links/)
  assert.deepEqual(await readdir(source), ['my-skill'])
})
