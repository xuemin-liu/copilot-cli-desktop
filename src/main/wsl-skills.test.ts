import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test, { type TestContext } from 'node:test'
import { promisify } from 'node:util'
import { PR_WORKFLOW_SKILL_NAMES, bundledSkillProblem } from './bundled-skills.js'
import { SESSION_CLIS } from './session-cli.js'
import { cliSkillsLocations } from './pr-workflow-skills.js'
import { bundledGuideHash, installedGuideHash, installWslSkills, readWslSkillBundle } from './wsl-skills.js'
import { encodeFrame } from './wsl-protocol.js'

const bundle = () => readWslSkillBundle(resolve('resources', 'pr-workflows'), false)
const linux = { skip: process.platform !== 'linux' }
async function fixture(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), 'wsl-skills-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return home
}

test('WSL transfers only the bundled guides and their PR programs, controls insertion per launch', async () => {
  const skills = await bundle()
  assert.deepEqual(Object.keys(skills.files).filter(name => !name.startsWith('skills/')).sort(), [
    'delivery-timing.mjs', 'local-check-queue.mjs', 'local-check.mjs', 'local-review-snapshot.mjs', 'local-review.mjs',
    'pr-approve.mjs', 'pr-forge.mjs', 'pr-poll.mjs', 'pr-revision.mjs', 'pr-seat-receipt.mjs', 'pr-verify.mjs',
  ])
  assert.ok(encodeFrame({ skills }).length < 2 ** 20)
  for (const name of PR_WORKFLOW_SKILL_NAMES) {
    const source = skills.files['skills/' + name + '/SKILL.md']!
    assert.ok(source.includes('name: ' + name))
    assert.ok(!source.includes('\r'))
    assert.equal(bundledSkillProblem({ wslDistro: 'Rocky10', wslSkills: [name] }, name, true), null)
    assert.ok(bundledSkillProblem({ wslDistro: 'Rocky10', wslSkills: [] }, name, true))
    assert.ok(bundledSkillProblem({ wslDistro: 'Rocky10' }, name, true))
    assert.equal(bundledSkillProblem({ cli: 'codex' }, name, true), null)
  }
})

test('each Linux CLI gets its own native tools, state and discoverable guides', linux, async t => {
  const home = await fixture(t)
  const skills = await bundle()
  assert.equal(await installWslSkills('copilot', { ...skills, explicitOnly: true }, {}, home), undefined)
  assert.deepEqual(await readdir(home), [])
  for (const cli of SESSION_CLIS) {
    const { baseDir, skillsDir } = cliSkillsLocations(cli, {}, home)
    const result = await installWslSkills(cli, skills, {}, home)
    assert.deepEqual(result?.installed, PR_WORKFLOW_SKILL_NAMES)
    assert.ok(result?.tools.startsWith(baseDir + '/.copilot-desktop-workflows/'))
    assert.equal((await lstat(join(baseDir, '.copilot-desktop-workflows', 'state'))).mode & 0o777, 0o700)
    for (const name of result.installed) {
      assert.equal(await readFile(join(skillsDir, name, 'SKILL.md'), 'utf8'), skills.files['skills/' + name + '/SKILL.md'])
    }
    const { stdout } = await promisify(execFile)(process.execPath, [join(result.tools, 'pr-poll.mjs'), '--guide', 'deliver-pr'], {
      cwd: home, env: { HOME: home, PATH: '/usr/bin:/bin' },
    })
    assert.match(stdout, /name: deliver-pr/)
  }
})

test('the installed review guide is compared by content, and a missing, edited or linked one never matches', linux, async t => {
  const home = await fixture(t)
  const skills = await bundle(), expected = bundledGuideHash(skills, 'review-pr')
  for (const cli of SESSION_CLIS) {
    assert.equal(await installedGuideHash(cli, 'review-pr', {}, home), null)
    await installWslSkills(cli, skills, {}, home)
    assert.equal(await installedGuideHash(cli, 'review-pr', {}, home), expected)
    const file = join(cliSkillsLocations(cli, {}, home).skillsDir, 'review-pr', 'SKILL.md')
    const text = await readFile(file, 'utf8')
    await writeFile(file, text + 'mine')
    assert.notEqual(await installedGuideHash(cli, 'review-pr', {}, home), expected)
    await rm(file)
    await writeFile(join(home, 'copy.md'), text)
    await symlink(join(home, 'copy.md'), file)
    assert.equal(await installedGuideHash(cli, 'review-pr', {}, home), null)
  }
})

test('Linux provisioning refuses links at each boundary and leaves edits or unmanaged guides alone', linux, async t => {
  const home = await fixture(t)
  const skills = await bundle()
  const target = join(home, 'untouched')
  await mkdir(target)
  const env = { COPILOT_HOME: join(home, 'configured') }
  await symlink(target, env.COPILOT_HOME)
  await assert.rejects(installWslSkills('copilot', skills, env, home))
  await assert.rejects(installWslSkills('copilot', skills, { COPILOT_HOME: '/mnt/c/users' }, home))
  await rm(env.COPILOT_HOME)
  const dir = join(env.COPILOT_HOME, 'skills')
  await mkdir(dir, { recursive: true })
  await symlink(target, join(dir, 'review-pr'))
  const user = join(dir, 'fix-pr')
  await mkdir(user)
  await writeFile(join(user, 'SKILL.md'), 'personal')
  await mkdir(join(dir, 'deliver-pr'))
  await symlink(join(target, 'new'), join(dir, 'deliver-pr', 'SKILL.md'))
  const first = await installWslSkills('copilot', skills, env, home)
  assert.deepEqual(first?.installed, PR_WORKFLOW_SKILL_NAMES.filter(name => !['review-pr', 'fix-pr', 'deliver-pr'].includes(name)))
  assert.equal(await readFile(join(user, 'SKILL.md'), 'utf8'), 'personal')
  assert.ok((await lstat(join(dir, 'review-pr'))).isSymbolicLink())
  assert.deepEqual(await readdir(target), [])
  const edit = join(dir, 'host-meeting', 'SKILL.md')
  await writeFile(edit, 'edited')
  skills.files['skills/co-work/SKILL.md'] += '\nNew revision\n'
  const again = await installWslSkills('copilot', skills, env, home)
  assert.deepEqual(again?.installed, first?.installed.filter(name => name !== 'host-meeting'))
  assert.notEqual(again?.tools, first?.tools)
  assert.equal(await readFile(edit, 'utf8'), 'edited')
  assert.match(await readFile(join(dir, 'co-work', 'SKILL.md'), 'utf8'), /New revision/)
  await writeFile(join(again!.tools, 'pr-poll.mjs'), 'tampered')
  await assert.rejects(installWslSkills('copilot', skills, env, home), /modified/)
})

test('independent Linux workspace workers serialize publication to one CLI home', linux, async t => {
  const home = await fixture(t)
  const script = [
    "import { installWslSkills, readWslSkillBundle } from " + JSON.stringify(new URL('./wsl-skills.js', import.meta.url).href),
    "const skills = await readWslSkillBundle('resources/pr-workflows', false)",
    "console.log((await installWslSkills('copilot', skills, {}, process.argv[1])).installed.length)",
  ].join('\n')
  await Promise.all(Array.from({ length: 3 }, async () => {
    const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script, home])
    assert.equal(Number(stdout), PR_WORKFLOW_SKILL_NAMES.length)
  }))
})
