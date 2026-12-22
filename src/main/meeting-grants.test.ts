import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { GRANT_DENIAL_MS, MeetingGrants, type GrantAnswer, type GrantQuestion } from './meeting-grants.js'

async function setup(t: test.TestContext, onAsk?: () => void) {
  const directory = await mkdtemp(join(tmpdir(), 'meeting-grants-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const file = join(directory, 'grants.json')
  const asked: GrantQuestion[] = []
  const answers: Array<GrantAnswer | Error | Promise<GrantAnswer>> = []
  let now = 1_000_000
  const make = (): MeetingGrants => new MeetingGrants({
    file, now: () => now,
    // Two spellings of one folder are one folder.
    canonical: async (folder) => { if (folder.includes('missing')) throw new Error('ENOENT'); return resolve(folder.replace(/[\\/]+$/, '')) },
    ask: async (question) => {
      asked.push(question)
      onAsk?.()
      const answer = answers.shift() ?? 'deny'
      if (answer instanceof Error) throw answer
      return answer
    },
  })
  return { file, asked, answers, make, grants: make(), advance: (ms: number) => { now += ms } }
}

const PROJECT = resolve('/work/project')
const linux = { name: 'Rocky10', guid: '11111111-2222-3333-4444-555555555555', root: '/work/Project' }
const repository = 'https://bitbucket.org/org/repo'
const choice = { id: 'windows', fingerprint: 'a'.repeat(64) }
const live = () => true

test('WSL permissions survive restart, preserve Windows v1 grants and distinguish distro and root case', async t => {
  const h = await setup(t)
  await writeFile(h.file, JSON.stringify({ version: 1, folders: ['existing'] }))
  const otherDistro = { ...linux, guid: '22222222-2222-3333-4444-555555555555' }
  const otherRoot = { ...linux, root: '/work/project' }
  assert.equal(await h.grants.attachWslChanges(linux, async () => 'once', live), 'allowed')
  let count = 0
  assert.equal(await h.grants.attachWslChanges(linux, async () => { count++; return 'always' }, live), 'allowed')
  assert.equal(count, 1)
  await h.grants.rememberCheckout(linux, repository, choice, live)
  const reopened = h.make()
  assert.deepEqual(await reopened.rememberedFolders(), ['existing'])
  assert.equal(await reopened.attachWslChanges(linux, async () => assert.fail(), live), 'allowed')
  assert.equal(await reopened.attachWslChanges(linux, async () => assert.fail(), () => false), 'denied')
  assert.equal((await reopened.savedCheckout(linux, repository))?.fingerprint, choice.fingerprint)
  assert.equal(await reopened.savedCheckout(linux, repository + 'B'), undefined)
  for (const target of [otherDistro, otherRoot]) {
    assert.equal(await reopened.attachWslChanges(target, async () => 'deny', live), 'denied')
    assert.equal(await reopened.savedCheckout(target, repository), undefined)
  }
  await reopened.clear()
  const cleared = h.make()
  assert.deepEqual(await cleared.rememberedFolders(), [])
  assert.equal(await cleared.savedCheckout(linux, repository), undefined)
  assert.equal(await cleared.attachWslChanges(linux, async () => 'deny', live), 'denied')
})

test('WSL grants honor denial cooldown, busy retries, cancellation and clearing during a question', async t => {
  const h = await setup(t)
  const request = (ask: () => Promise<GrantAnswer>, current = live) => h.grants.attachWslChanges(linux, ask, current)
  assert.equal(await request(async () => 'deny'), 'denied')
  assert.equal(await request(async () => assert.fail()), 'denied')
  h.advance(GRANT_DENIAL_MS)
  let current = true
  assert.equal(await request(async () => {
    assert.equal(await h.grants.attachChanges('Other', PROJECT), 'busy')
    current = false
    return 'always'
  }, () => current), 'denied')
  assert.equal(await request(async () => {
    await h.grants.clear()
    return 'always'
  }), 'denied')
  assert.equal(await request(async () => 'once'), 'allowed')
  assert.equal(await h.make().attachWslChanges(linux, async () => 'deny', live), 'denied')
  await h.grants.rememberCheckout(linux, repository, choice, () => false)
  assert.equal(await h.grants.savedCheckout(linux, repository), undefined)
})

test('only a waiting WSL helper opens the question, and a visible Always choice survives a helper timeout', async t => {
  const h = await setup(t)
  let waiting = false
  assert.equal(await h.grants.attachWslChanges(linux, async () => assert.fail(), live, () => waiting), 'busy')
  waiting = true
  assert.equal(await h.grants.attachWslChanges(linux, async () => {
    waiting = false
    return 'always'
  }, live, () => waiting), 'allowed')
  assert.equal(await h.make().attachWslChanges(linux, async () => assert.fail(), live), 'allowed')
})

test('unattended review grants require explicit scope, persist independently and revoke only affected guards', async t => {
  const h = await setup(t)
  const entry = { ...choice, workspace: 'wsl:' + linux.guid + ':' + linux.root, profileId: 'linux',
    repository, settings: 'c'.repeat(64), scope: 'root' as const }
  await writeFile(h.file, JSON.stringify({ version: 2, folders: [], wslFolders: [], checkouts: [], unattended: [entry] }))
  assert.deepEqual(await h.grants.unattendedReviews(), [])
  await h.grants.setUnattended('linux', entry)
  const reopened = h.make()
  assert.deepEqual(await reopened.unattendedReviews(), [entry])
  assert.equal(await reopened.savedCheckout(linux, repository), undefined)
  const current = reopened.reviewGuard('linux', choice.id, live)
  const other = reopened.reviewGuard('other', 'elsewhere', live)
  await reopened.forgetWorkspace(choice.id)
  assert.equal(current(), false)
  assert.equal(other(), true)
  assert.deepEqual(await h.make().unattendedReviews(), [])
  await reopened.setUnattended('linux', entry)
  const pending = reopened.reviewGuard('linux', choice.id, live)
  await reopened.clear()
  assert.equal(pending(), false)
  assert.equal(other(), false)
  await assert.rejects(reopened.setUnattended('linux', entry, pending))
  assert.deepEqual(await h.make().unattendedReviews(), [])
  await writeFile(h.file, JSON.stringify({ version: 3, unattended: [
    { ...entry, scope: 'all' }, { ...entry, settings: 'bad' }, { ...entry, repository: 'https://user@bitbucket.org/org/repo' },
  ] }))
  assert.deepEqual(await h.make().unattendedReviews(), [])
})

test('a failed preference save keeps the current approval without granting a future checkout or patch', async t => {
  const h = await setup(t)
  // A regular file cannot be the parent directory of the grants file.
  await writeFile(h.file, 'occupied')
  let failures = 0
  const grants = new MeetingGrants({ file: join(h.file, 'permissions.json'), canonical: async folder => folder,
    ask: async () => assert.fail(), saveFailed: () => { failures++ } })
  await grants.rememberCheckout(linux, repository, choice, live)
  assert.equal(await grants.savedCheckout(linux, repository), undefined)
  assert.equal(await grants.attachWslChanges(linux, async () => 'always', live), 'allowed')
  assert.equal(failures, 2)
  assert.equal(await grants.attachWslChanges(linux, async () => 'deny', live), 'denied')
  await assert.rejects(grants.clear(), 'Settings must still report a failed revocation')
})

test('forgetting either workspace removes only the affected WSL grants, including after concurrent writes', async t => {
  const h = await setup(t)
  await Promise.all([
    h.grants.rememberCheckout(linux, repository, choice, live),
    h.grants.rememberCheckout(linux, repository + 'B', { ...choice, id: 'other' }, live),
    h.grants.attachWslChanges(linux, async () => 'always', live),
  ])
  await h.grants.forgetWorkspace(choice.id)
  const removed = h.make()
  assert.equal(await removed.savedCheckout(linux, repository), undefined)
  assert.equal((await removed.savedCheckout(linux, repository + 'B'))?.id, 'other')
  assert.equal(await removed.attachWslChanges(linux, async () => assert.fail(), live), 'allowed')
  await removed.forgetWorkspace('linux', linux)
  assert.equal(await h.make().savedCheckout(linux, repository + 'B'), undefined)
  assert.equal(await h.make().attachWslChanges(linux, async () => 'deny', live), 'denied')
})

test('malformed or legacy data cannot authorize WSL permissions', async t => {
  const h = await setup(t)
  const workspace = 'wsl:' + linux.guid + ':' + linux.root
  for (const version of [1, 2, 4]) {
    await writeFile(h.file, JSON.stringify({ version, folders: [workspace], wslFolders: version === 2 ? [true] : [workspace],
      checkouts: [{ workspace, repository, ...choice, fingerprint: version === 2 ? 'bad' : choice.fingerprint }] }))
    const reopened = h.make()
    assert.equal(await reopened.savedCheckout(linux, repository), undefined)
    assert.equal(await reopened.attachWslChanges(linux, async () => 'deny', live), 'denied')
  }
})

test('attaching a folder\'s changes is asked of the person, and "always" is remembered for that folder only', async (t) => {
  const h = await setup(t)
  h.answers.push('once')
  assert.equal(await h.grants.attachChanges('Claude Code', PROJECT), 'allowed')
  assert.deepEqual(h.asked, [{ kind: 'attach-changes', agent: 'Claude Code', folder: PROJECT, meetingId: null }])
  // "For this meeting" is not remembered: the next meeting asks again.
  h.answers.push('always')
  assert.equal(await h.grants.attachChanges('Claude Code', PROJECT), 'allowed')
  assert.equal(h.asked.length, 2)
  // Remembered: not asked again, whatever the agent calls itself or however the folder is spelled, also after a restart.
  assert.equal(await h.grants.attachChanges('Someone else', `${PROJECT}/`), 'allowed')
  assert.equal(await h.make().attachChanges('Codex', PROJECT), 'allowed')
  assert.equal(h.asked.length, 2)
  assert.deepEqual(JSON.parse(await readFile(h.file, 'utf8')).folders.length, 1)
  // Another folder is another question.
  assert.equal(await h.grants.attachChanges('Claude Code', resolve('/work/other')), 'denied')
  assert.equal(h.asked.length, 3)
  assert.equal(h.asked[2]?.folder, resolve('/work/other'))
})

test('a native seat keeps its grant when the helper times out after asking', async t => {
  let waiting = true
  const h = await setup(t, () => { waiting = false })
  h.answers.push('always')
  assert.equal(await h.grants.attachChanges('Agent', PROJECT, () => waiting), 'allowed')
  assert.equal(await h.make().attachChanges('Agent', PROJECT), 'allowed')
  assert.equal(h.asked.length, 1)
})

test('a "no" stands for a while without asking again, then the person can be asked again', async (t) => {
  const h = await setup(t)
  h.answers.push('deny', 'once')
  assert.equal(await h.grants.attachChanges('Agent', PROJECT), 'denied')
  // The same request repeated at once, as a program would: the person is not asked.
  for (let attempt = 0; attempt < 5; attempt++) assert.equal(await h.grants.attachChanges('Agent', PROJECT), 'denied')
  assert.equal(h.asked.length, 1)
  h.advance(GRANT_DENIAL_MS)
  assert.equal(await h.grants.attachChanges('Agent', PROJECT), 'allowed')
  assert.equal(h.asked.length, 2)
})

test('only one question is on screen at a time; a second request is told the person is busy, neither refused nor queued', { timeout: 10_000 }, async (t) => {
  let show!: () => void
  const shown = new Promise<void>(resolveShown => { show = resolveShown })
  const h = await setup(t, show)
  let answer!: (value: GrantAnswer) => void
  h.answers.push(new Promise<GrantAnswer>((resolveAnswer) => { answer = resolveAnswer }))
  const first = h.grants.attachChanges('Agent', PROJECT)
  await shown
  assert.equal(await h.grants.attachChanges('Other agent', resolve('/work/other')), 'busy')
  assert.equal(await h.grants.readChanges('Reviewer', 'K7QF'), 'busy')
  assert.equal(h.asked.length, 1)
  answer('once')
  assert.equal(await first, 'allowed')
  // The one that was turned away while the dialog was open was not answered "no" by the person, so it can ask now.
  h.answers.push('once')
  assert.equal(await h.grants.readChanges('Reviewer', 'K7QF'), 'allowed')
})

test('simultaneous first folder requests preserve the remembered choice in memory and on the next save', { timeout: 10_000 }, async (t) => {
  const h = await setup(t)
  let answer!: (value: GrantAnswer) => void
  h.answers.push(new Promise<GrantAnswer>(resolveAnswer => { answer = resolveAnswer }))
  const requests = [
    h.grants.attachChanges('One', PROJECT),
    h.grants.attachChanges('Two', resolve('/work/other')),
  ]
  assert.equal(await Promise.race(requests), 'busy')
  assert.equal(h.asked.length, 1)
  const alias = h.asked[0]!.folder! + '/'
  assert.equal(await h.grants.attachChanges('Same folder', alias), 'busy')
  answer('always')
  assert.deepEqual((await Promise.all(requests)).sort(), ['allowed', 'busy'])
  const saved = await h.make().rememberedFolders()
  assert.equal(saved.length, 1)
  assert.deepEqual(await h.grants.rememberedFolders(), saved)
  assert.equal(await h.grants.attachChanges('Same folder', alias), 'allowed')
  assert.equal(await h.make().attachChanges('Reopened', alias), 'allowed')
  assert.equal(h.asked.length, 1)
  h.answers.push('always')
  assert.equal(await h.grants.attachChanges('Three', resolve('/work/later')), 'allowed')
  const reopened = await h.make().rememberedFolders()
  assert.equal(reopened.length, 2)
  assert.ok(reopened.includes(saved[0]!))
})

test('nobody to ask, a dialog that fails, a folder that is gone and a damaged file are all "no"', async (t) => {
  const h = await setup(t)
  h.answers.push(new Error('no window'))
  assert.equal(await h.grants.attachChanges('Agent', PROJECT), 'denied')
  assert.equal(await h.grants.attachChanges('Agent', resolve('/work/missing')), 'denied')
  assert.equal(h.asked.length, 1, 'a folder that cannot be resolved is not asked about')
  await writeFile(h.file, '{ not json')
  const reopened = h.make()
  assert.deepEqual(await reopened.rememberedFolders(), [])
  await writeFile(h.file, JSON.stringify({ folders: 'everything' }))
  assert.deepEqual(await h.make().rememberedFolders(), [])
})

test('reading a meeting\'s changes is asked for each request and never remembered; a "no" stands for the meeting', async (t) => {
  const h = await setup(t)
  h.answers.push('once', 'deny', 'once')
  assert.equal(await h.grants.readChanges('Codex', 'K7QF'), 'allowed')
  assert.deepEqual(h.asked[0], { kind: 'read-changes', agent: 'Codex', folder: null, meetingId: 'K7QF' })
  // A yes is for the seat that asked (the caller records it there): the next request is asked again.
  assert.equal(await h.grants.readChanges('Gemini', 'K7QF'), 'denied')
  assert.equal(h.asked.length, 2)
  // After that "no", nobody is asked about this meeting for a while, whatever seat or name the request comes under:
  // taking a new seat costs a caller nothing.
  for (const name of ['Gemini', 'Gemini 2', 'Someone new']) assert.equal(await h.grants.readChanges(name, 'K7QF'), 'denied')
  assert.equal(h.asked.length, 2)
  // Another meeting is another question.
  assert.equal(await h.grants.readChanges('Gemini', 'M2NB'), 'allowed')
  assert.equal(h.asked.length, 3)
  assert.deepEqual(await h.grants.rememberedFolders(), [])
})

test('a request nobody waits for any more by the time its window would open is not put, and no "no" is recorded (#355)', async (t) => {
  const h = await setup(t)
  assert.equal(await h.grants.attachChanges('Agent', PROJECT, () => false), 'busy')
  assert.equal(await h.grants.readChanges('Reviewer', 'K7QF', () => false), 'busy')
  assert.equal(h.asked.length, 0, 'no window')
  h.answers.push('once')
  assert.equal(await h.grants.attachChanges('Agent', PROJECT, () => true), 'allowed', 'not blocked by a denial')
})
