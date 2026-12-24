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

test('legacy WSL choices are ignored and only manual folder grants survive', async t => {
  const { file, grants } = await setup(t)
  await writeFile(file, JSON.stringify({ version: 3, folders: [PROJECT], wslFolders: ['linux'], unattended: [{}], checkouts: [{}] }))
  assert.deepEqual(await grants.rememberedFolders(), [PROJECT])
  await grants.clear()
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { version: 3, folders: [] })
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
