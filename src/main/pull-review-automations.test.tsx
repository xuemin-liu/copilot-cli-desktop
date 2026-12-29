import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { PullReviewFields, resolveAutomationProject, WorkflowAutomations } from '../renderer/components/WorkflowAutomations.js'
import { pullReviewProfile, pullReviewPrompt, pullReviewScope, validPullReview } from './automation-delivery.js'
import { skillInvocation } from './bundled-skills.js'
import { PrReviewQueue, QueueBlocked } from './pr-review-queue.js'
import { interactivePromptArgs } from './project-schedules.js'
import { SESSION_CLIS } from './session-cli.js'
import { DEFAULT_SESSION_LAUNCH_CONFIG } from './session-launch.js'
import type { WorkspaceProfile } from './types.js'
import { AutomationLaunchRefused, WorkflowAutomations as Rules, type AutomationHost } from './workflow-automations.js'
import { readAutomationEvents } from './workflow-automation-source.js'
import { GithubReadFailed } from './workflow-github.js'
import { wslSource } from './wsl-workflow-source.js'
import { readWorkflowAccount } from './wsl-workflow.js'
import type { WslClient } from './wsl-client.js'
import type { WslRequest } from './wsl-protocol.js'

const head = 'a'.repeat(40)
const choice = { cli: 'copilot', model: '', reasoningEffort: '' } as const
const worktreeName = 'desktop-review-pr-1-abcdef'
const local: WorkspaceProfile = { id: 'local', name: 'Repo', path: '/repo', tabs: [], permissionPreset: 'default', defaultResumeMode: 'new',
  launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG } }
const linux: WorkspaceProfile = { ...local, id: 'linux', name: 'Linux repo', path: null,
  wsl: { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' } }

interface Pull { id: number; number: number; state: string; title: string; draft: boolean; created_at: string; user: { id: number } | null; head: { repo: { id: number } | null } }

async function fixture(run: (h: Awaited<ReturnType<typeof setup>>) => Promise<void>): Promise<void> {
  const h = await setup()
  try { await run(h) } finally { h.close(); await rm(h.dir, { recursive: true, force: true }) }
}
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'pull-review-rules-')), path = join(dir, 'rules.sqlite')
  let now = Date.parse('2026-11-02T12:00:00Z'), scope: string | null = 'a'.repeat(64), reads = 0
  const pulls: Pull[] = [], started: string[] = []
  const host: AutomationHost = { changed() {}, interrupt() {}, ready: () => true, scopeKey: () => scope, now: () => now,
    api: async path => {
      reads++
      if (path === 'user') return { id: 8, login: 'viewer' }
      if (path === 'users/author') return { id: 7, login: 'author' }
      if (path === 'repos/owner/repo') return { default_branch: 'main' }
      if (path === 'repos/owner/repo/commits/main') return { sha: head }
      if (path === 'repos/owner/repo/pulls?state=open&per_page=100') return [structuredClone(pulls)]
      throw new Error('Unexpected fixture path ' + path)
    },
    launch: async (_rule, event, authorized, reserve, recheck) => {
      await recheck()
      if (!authorized()) throw new AutomationLaunchRefused('Automatic work is paused or busy')
      reserve(worktreeName)
      started.push(event.key)
      return { worktreeName }
    } }
  let store = new Rules(path, host)
  return { dir, host, pulls, started, get store() { return store }, close: () => store.close(), reads: () => reads,
    reopen() { store.close(); store = new Rules(path, host) }, setScope(value: string | null) { scope = value },
    open(number: number, extra: Partial<Pull> = {}) {
      const pull: Pull = { id: 1000 + number, number, state: 'open', title: `Change ${number}`, draft: false,
        created_at: new Date(now + 1).toISOString(), user: { id: 7 }, head: { repo: { id: 1 } }, ...extra }
      pulls.push(pull)
      return pull
    },
    async tick(after = 120_001) { now += after; await store.tick() },
    async rule(automatic = true) {
      await store.configure('project', 'owner/repo', 'opened-pr', ['author'], undefined, undefined, choice)
      if (automatic) await store.setMode(store.rules()[0]!.id, 'automatic', store.rules()[0]!.revision)
      return store.rules()[0]!
    } }
}
test('an opened PR observation write failure cannot be mistaken for an offline source',async()=>fixture(async h=>{
  const {DatabaseSync}=await import('node:sqlite')
  await h.rule()
  const db=new DatabaseSync(join(h.dir,'rules.sqlite'))
  try{
    db.exec("CREATE TRIGGER broken BEFORE INSERT ON observations BEGIN SELECT RAISE(ABORT,'private details'); END")
    h.open(1)
    await h.tick()
    assert.deepEqual(h.store.polling(),{stopped:'Automation storage',reason:'Desktop could not read, verify or save automation records.',lastPoll:null,retries:[],pauseSaved:false})
    assert.deepEqual(h.started,[])
    db.exec('DROP TRIGGER broken')
    h.reopen();await h.tick();await h.tick()
    assert.deepEqual(h.started,[key(1)])
  }finally{db.close()}
}))

const key = (number: number) => `github/owner/repo/pull/${number}`

test('only pull requests opened after activation by an allowed author start, once each', async () => fixture(async h => {
  h.open(1)
  await h.rule()
  h.open(2); h.open(3, { user: { id: 99 } })
  await h.tick(); await h.tick()
  assert.deepEqual(h.started, [key(2)])
  assert.deepEqual(h.store.previews().map(p => [p.key, p.state, p.worktreeName]), [[key(2), 'started', worktreeName]])
  h.reopen()
  // A later push changes nothing that identifies the pull request, and closing and reopening it does not either.
  const [second] = h.pulls.splice(1, 1)
  await h.tick()
  h.pulls.push(second!)
  await h.tick()
  assert.deepEqual(h.started, [key(2)])
}))

test('pull requests open when a rule is enabled again or resumed stay in the baseline', async () => fixture(async h => {
  const rule = await h.rule()
  await h.store.setMode(rule.id, 'off')
  h.open(1)
  await h.store.setMode(rule.id, 'automatic', h.store.rules()[0]!.revision)
  await h.tick()
  await h.store.setPaused(true)
  h.open(2)
  await h.tick()
  await h.store.setPaused(false)
  await h.tick()
  assert.deepEqual(h.started, [])
}))

test('a deleted account or fork is skipped without stopping the rule', async () => fixture(async h => {
  h.open(1, { user: null }); h.open(2, { head: { repo: null } }); h.open(3, { state: 'closed' }); h.open(4); h.pulls.push(h.pulls[3]!)
  const events = await readAutomationEvents(h.host.api, 'Owner/Repo'.toLowerCase(), 'opened-pr')
  assert.deepEqual(events.map(e => e.key), [key(4)])
  assert.equal(events[0]!.head, head)
}))

test('a manual PR review reports a slot lost during revalidation without consuming the preview', async () => fixture(async h => {
  await h.rule(false)
  h.open(1)
  await h.tick()
  const preview = h.store.previews()[0]!, api = h.host.api
  h.host.api = async (path, paged) => {
    const result = await api(path, paged)
    h.host.ready = () => false
    return result
  }
  await assert.rejects(h.store.startPreview(preview.id), /available project slots/)
  assert.deepEqual(h.started, [])
  assert.equal(h.store.rules()[0]!.dayLaunches, 0)
  assert.deepEqual(h.store.previews(), [preview])
  h.host.api = api
  h.host.ready = () => true
  await h.store.startPreview(preview.id)
  assert.deepEqual(h.started, [key(1)])
}))

test('a queued pull that becomes a draft waits for discovery with a two-minute floor', async () => fixture(async h => {
  await h.rule()
  h.host.ready = () => false
  const pull = h.open(1)
  await h.tick()
  h.host.ready = () => true
  pull.draft = true
  await h.tick(1)
  const since = h.host.now!()
  const due = () => h.store.previewViews(h.store.views())[0]?.nextRetryAt
  h.store.setSchedule({ automationRuleLimit:20, automationDiscoverySeconds:600, automationRetrySeconds:30 })
  assert.equal(due(), since + 600_000)
  const reads = h.reads()
  await h.tick(120_000)
  assert.equal(h.reads(), reads)
  h.store.setSchedule({ automationRuleLimit:20, automationDiscoverySeconds:60, automationRetrySeconds:600 })
  await h.tick(1)
  assert.equal(due(), since + 240_001)
  pull.draft = false
  await h.tick(60_000)
  assert.equal(h.started.length, 0)
  await h.tick(60_000)
  assert.deepEqual(h.started, [key(1)])
}))

test('a draft waits until it is ready; a draft from before activation never starts', async () => fixture(async h => {
  const old = h.open(1, { draft: true })
  await h.rule()
  const fresh = h.open(2, { draft: true })
  await h.tick()
  assert.deepEqual(h.store.previews(), [], 'a draft is neither offered nor recorded')
  old.draft = false; fresh.draft = false
  await h.tick()
  assert.deepEqual(h.started, [key(2)])
}))

test('a waiting draft that Desktop saw closed does not start when it reopens, also after a restart', async () => fixture(async h => {
  await h.rule()
  const closed = h.open(1, { draft: true }), kept = h.open(2, { draft: true })
  await h.tick()
  h.pulls.splice(h.pulls.indexOf(closed), 1)
  await h.tick()
  h.reopen()
  closed.draft = false; h.pulls.push(closed)
  await h.tick()
  assert.deepEqual(h.started, [])
  kept.draft = false
  await h.tick()
  assert.deepEqual(h.started, [key(2)], 'one that stayed open still starts, also after a restart')
}))

test('a draft closed while the rule is saved again does not start when it reopens', async () => fixture(async h => {
  const rule = await h.rule()
  const draft = h.open(1, { draft: true })
  await h.tick()
  h.pulls.length = 0
  await h.store.configure('project', 'owner/repo', 'opened-pr', ['author'], rule.id, undefined, choice)
  await h.store.setMode(rule.id, 'automatic', h.store.rules()[0]!.revision)
  draft.draft = false; h.pulls.push(draft)
  await h.tick(); await h.tick()
  assert.deepEqual(h.started, [])
}))

test('a closure seen while another pull request is about to start counts too', async () => fixture(async h => {
  await h.rule()
  h.host.ready = () => false
  h.open(1); h.open(2)
  await h.tick()
  h.host.ready = () => true
  // Whichever starts first, the other is closed during its reading and open again right after.
  const api = h.host.api
  let listings = 0
  h.host.api = async path => {
    const answer = await api(path)
    if (!path.includes('/pulls?') || ++listings !== 2) return answer
    return [(answer as Pull[][])[0]!.filter(pull => pull.number === 1)]
  }
  await h.tick()
  h.host.api = api
  await h.tick()
  assert.deepEqual(h.started, [key(1)])
  assert.equal(h.store.previews().find(p => p.key === key(2))!.state, 'stale')
}))

/** Runs one tick in which GitHub's lists of open pull requests are cut to these numbers, one entry per reading. */
async function tickSeeing(h: Awaited<ReturnType<typeof setup>>, ...lists: number[][]) {
  const api = h.host.api
  h.host.api = async path => {
    const answer = await api(path)
    if (!path.includes('/pulls?')) return answer
    const only = lists.shift()
    assert.ok(only, 'an unexpected reading')
    return [(answer as Pull[][])[0]!.filter(pull => only.includes(pull.number))]
  }
  await h.tick()
  h.host.api = api
  assert.equal(lists.length, 0, 'every reading took place')
}

test('a pull request found closed at the last check is refunded, goes stale and is not tried again', async () => fixture(async h => {
  await h.rule()
  h.open(1)
  await tickSeeing(h, [1], [1], [])
  assert.deepEqual([h.store.previews()[0]!.state, h.store.rules()[0]!.launches], ['stale', 0])
  await h.tick(); await h.tick()
  assert.deepEqual(h.started, [])
}))

for (const draft of [false, true]) test(`the last check for one pull request also settles another ${draft ? 'draft' : 'queued one'} that closed`, async () => fixture(async h => {
  await h.rule()
  h.open(1)
  const other = h.open(2, { draft })
  await tickSeeing(h, [1, 2], [1, 2], [1])
  other.draft = false
  await h.tick(); await h.tick()
  assert.deepEqual(h.started, [key(1)])
}))

test('a pull request first seen while another starts is remembered: closed, it stays closed; open, it starts', async () => fixture(async h => {
  await h.rule()
  h.open(1); h.open(2); h.open(3)
  await tickSeeing(h, [1], [1, 2, 3], [1, 2, 3])
  await tickSeeing(h, [1, 3], [1, 3], [1, 3])
  await h.tick(); await h.tick()
  assert.deepEqual(h.started, [key(1), key(3)])
}))

for (const draft of [false, true]) test(`a closure that one rule saw counts for another rule of the repository, with a ${draft ? 'draft' : 'queued pull request'}`, async () => fixture(async h => {
  // Two projects of one repository, read in turn, a minute apart.
  const minute = 60_001
  await h.rule()
  await h.tick()
  await h.store.configure('other', 'owner/repo', 'opened-pr', ['author'], undefined, undefined, choice)
  await h.store.setMode(h.store.rules()[1]!.id, 'automatic', h.store.rules()[1]!.revision)
  await h.tick(minute)
  h.host.ready = () => false
  const closed = h.open(1, { draft }), kept = h.open(2, { draft })
  await h.tick(minute); await h.tick(minute)
  h.pulls.splice(h.pulls.indexOf(closed), 1)
  await h.tick(minute) // Only the first rule reads while it is closed.
  closed.draft = kept.draft = false; h.pulls.push(closed)
  h.host.ready = () => true
  await h.tick(minute); await h.tick(minute); await h.tick(minute)
  assert.deepEqual(h.started, [key(2)])
}))

/** Runs `act` while saving another rule waits for GitHub's default branch, before it asks for the list. Then `change` happens. */
async function duringSave<T>(h: Awaited<ReturnType<typeof setup>>, act: () => Promise<T>, change: () => void): Promise<T> {
  const { api } = h.host
  let release!: () => void, reached = false, holding = true
  const held = new Promise<void>(resolve => { release = resolve })
  h.host.api = async path => {
    if (path.endsWith('/commits/main') && !reached) { reached = true; await held }
    const answer = await api(path)
    // A list asked for meanwhile would answer last, with what was true before the change.
    if (path.includes('/pulls?') && holding) await saving
    return answer
  }
  const saving = h.store.configure('other', 'owner/repo', 'opened-pr', ['author'], undefined, undefined, choice)
  while (!reached) await new Promise(resolve => setImmediate(resolve))
  const acting = act()
  for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve))
  change(); holding = false; release()
  const [result] = await Promise.all([acting, saving])
  h.host.api = api
  return result
}

test('a pull request that opens between two readings is not taken for a closed one', async () => fixture(async h => {
  await h.rule()
  await duringSave(h, () => h.tick(), () => h.open(1))
  await h.tick(); await h.tick()
  assert.deepEqual(h.started, [key(1)])
}))

for (const state of ['queued', 'a draft', 'being started']) for (const closes of [false, true]) test(`in a long list, a pull request ${state} that moved to a page already read ${closes ? 'and closed stays closed' : 'still starts'}`, async () => fixture(async h => {
  await h.rule()
  for (let number = 1; number <= 101; number++) h.open(number, number === 1 ? { draft: state === 'a draft' } : { user: { id: 99 } })
  const pull = h.pulls[0]!, { api, launch } = h.host
  let shift = false, offline = false, asked = 0
  h.host.api = async path => {
    if (path === 'repos/owner/repo/pulls/1') {
      asked++
      if (offline) throw new Error('offline')
      return structuredClone(pull)
    }
    const answer = await api(path)
    // Another one closed between the two pages, so the last one is on neither.
    if (path.includes('/pulls?') && shift) return [(answer as Pull[][])[0]!.filter(row => row.number !== 1)]
    return answer
  }
  const move = () => { shift = true; if (closes) pull.state = 'closed' }
  const back = () => { shift = false; pull.state = 'open'; pull.draft = false }
  if (state === 'being started') {
    h.host.launch = async (...args) => { move(); try { return await launch(...args) } finally { back() } }
    await h.tick()
    h.host.launch = launch
  } else {
    h.host.ready = () => false
    await h.tick()
    assert.equal(asked, 0, 'nothing is asked for while it is listed')
    move()
    offline = true; await h.tick() // Not knowing is not closed.
    offline = false; await h.tick(3_600_001)
    back(); h.reopen(); h.host.ready = () => true
  }
  assert.ok(asked > 0)
  await h.tick(3_600_001); await h.tick()
  assert.deepEqual(h.started, closes ? [] : [key(1)])
}))

for (const idle of ['off', 'paused']) test(`a rule that is ${idle} collects nothing, so it cannot hold up another rule of the repository`, async () => fixture(async h => {
  for (let number = 1; number <= 100; number++) h.open(number, { user: { id: 99 } })
  const { api } = h.host
  h.host.api = async path => {
    if (path === 'users/other') return { id: 8, login: 'other' }
    if (path === 'repos/owner/repo/pulls/101') throw new Error('offline')
    return api(path)
  }
  await h.store.configure('idle', 'owner/repo', 'opened-pr', ['other'], undefined, undefined, choice)
  const [rule] = h.store.rules()
  if (idle === 'off') await h.store.setMode(rule!.id, 'off')
  else await h.store.setPaused(true, 'idle')
  await h.store.configure('project', 'owner/repo', 'opened-pr', ['author'], undefined, undefined, choice)
  await h.store.setMode(h.store.rules()[1]!.id, 'automatic', h.store.rules()[1]!.revision)
  h.open(101, { user: { id: 8 } })
  await h.tick()
  h.pulls.pop(); h.open(102)
  await h.tick()
  assert.deepEqual(h.started, [key(102)])
}))

for (const via of ['native','linux']) test('an unavailable PR on a full page does not hold up new PRs via '+via, async () => fixture(async h => {
  if (via==='linux') {
    const worker={call:(request:Extract<WslRequest,{op:'workflow-read'}>)=>
      readWorkflowAccount(request,h.host.api,'https://github.com/owner/repo','identity',async()=>'identity')} as unknown as WslClient
    h.host.source=async(_id,repo,owner)=>wslSource(linux.wsl!,repo,()=>worker,()=>linux.wsl,owner,false,async()=>true)
  }
  for (let number = 1; number <= 100; number++) h.open(number, { user: { id: 99 } })
  await h.rule()
  h.host.ready = () => false
  h.open(101)
  await h.tick()
  assert.equal(h.store.previews().find(p=>p.key===key(101))?.state,'preview')
  const { api } = h.host
  let checked = false
  h.host.api = async path => {
    if (path === 'repos/owner/repo/pulls/101') { checked = true; throw new GithubReadFailed(404, false) }
    return api(path)
  }
  h.pulls.pop(); h.open(102)
  h.host.ready = () => true
  await h.tick()
  assert.equal(checked,true)
  assert.deepEqual(h.started, [key(102)])
  assert.equal(h.store.previews().find(p=>p.key===key(101))?.state,'stale')
}))

test('one failed reading does not hold up the next', async () => fixture(async h => {
  await h.rule()
  h.open(1)
  const { api } = h.host
  h.host.api = async path => { if (path.includes('/pulls?')) throw new Error('offline'); return api(path) }
  const failed = Promise.allSettled([1, 2].map(() => h.store.configure('other', 'owner/repo', 'opened-pr', ['author'], undefined, undefined, choice)))
  assert.deepEqual((await failed).map(result => result.status), ['rejected', 'rejected'])
  h.host.api = api
  await h.tick()
  assert.deepEqual(h.started, [key(1)])
}))

test('a pull request counts from the second its rule was turned on, and also while that was being read', async () => fixture(async h => {
  await h.tick(350)
  h.open(1, { created_at: '2026-11-02T12:00:00Z' })
  await h.rule()
  h.open(2, { created_at: '2026-11-02T12:00:00Z' })
  await h.tick()
  assert.deepEqual(h.started, [key(2)], 'the one already listed is not new')
  const { api, now } = h.host
  let late = 0
  h.host.now = () => now!() + late
  h.host.api = async path => {
    const answer = await api(path)
    if (path.includes('/pulls?') && !late) { h.open(3); late = 5000 }
    return answer
  }
  const [rule] = h.store.rules()
  await h.store.setMode(rule!.id, 'automatic', rule!.revision)
  h.host.api = api
  await h.tick(); await h.tick()
  assert.deepEqual(h.started, [key(2), key(3)])
}))

for (const queued of [false, true]) test(`a reserved WSL review can recheck despite a failed poll, queued=${queued}`, async () => fixture(async h => {
  h.host.source = async () => ({ api: h.host.api, owner: '1'.repeat(64) })
  await h.rule()
  h.open(1); h.open(2)
  let resume!: () => void, fail!: () => void, listings = 0
  const worktree = new Promise<void>(resolve => { resume = resolve })
  const poll = new Promise<void>(resolve => { fail = resolve })
  h.host.launch = async (_rule, event, current, reserve, recheck) => {
    await recheck()
    reserve(worktreeName)
    await worktree
    try { await recheck() } catch (error) { throw new Error('Inspect the WSL worktree', { cause: error }) }
    if (!current()) throw new Error('Interrupted')
    h.started.push(event.key)
    return { worktreeName }
  }
  const first = h.tick()
  await new Promise(resolve => setImmediate(resolve))
  const { api } = h.host
  h.host.api = async (path, paged) => {
    if (path.includes('/pulls?') && ++listings === 1) { await poll; throw new Error('Offline') }
    return api(path, paged)
  }
  const next = h.tick()
  await new Promise(resolve => setImmediate(resolve))
  if (queued) { resume(); await new Promise(resolve => setImmediate(resolve)) }
  fail()
  await next
  resume()
  await first
  await h.tick(10_000)
  assert.deepEqual(h.started, [key(1)], 'only the reserved review may finish during backoff')
  assert.equal(listings, 2, 'one failed poll and one successful guard')
  assert.equal(h.store.rules()[0]!.health, 'source unavailable')
  await h.tick(110_000)
  assert.deepEqual(h.started, [key(1), key(2)])
}))

test('a poll queued behind a failed PR recheck respects the new source retry time', async () => fixture(async h => {
  await h.rule()
  h.open(1)
  const { api, launch } = h.host
  let release!: () => void, calls = 0
  const held = new Promise<void>(resolve => { release = resolve })
  h.host.launch = async (...args) => {
    h.host.api = async () => { calls++; await held; throw new Error('Offline') }
    return launch(...args)
  }
  const first = h.tick()
  await new Promise(resolve => setImmediate(resolve))
  const poll = h.tick()
  await new Promise(resolve => setImmediate(resolve))
  release()
  await Promise.all([first, poll])
  assert.equal(calls, 1, 'the queued poll makes no new request during backoff')
  // A source outage at the final recheck must not inherit a longer transient launch delay.
  h.store.setSchedule({ automationRuleLimit:20, automationDiscoverySeconds:60, automationRetrySeconds:3600 })
  assert.equal(h.store.rules()[0]!.health, 'source unavailable')
  h.host.api = api
  h.host.launch = launch
  await h.tick()
  assert.deepEqual(h.started, [key(1)])
}))

for (const state of ['closed', 'draft']) test(`a rule's own poll stops a held review that becomes ${state}`, async () => fixture(async h => {
  await h.rule()
  const pull = h.open(1)
  let release!: () => void, authorized!: () => boolean
  const held = new Promise<void>(resolve => { release = resolve })
  h.host.launch = async (_rule, event, current, reserve) => {
    reserve(worktreeName)
    authorized = current
    await held
    if (!current()) throw new Error('Interrupted after worktree creation')
    h.started.push(event.key)
    return { worktreeName }
  }
  const first = h.tick()
  try {
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(authorized(), true)
    if (state === 'closed') h.pulls.length = 0
    else pull.draft = true
    await h.tick()
    assert.equal(authorized(), false)
  } finally { release(); await first }
  const preview = h.store.previews()[0]!
  assert.deepEqual([h.started, preview.state, preview.worktreeName], [[], 'uncertain', worktreeName])
}))

test('a closure that saving another rule saw during the checks before a start stops that start', async () => fixture(async h => {
  await h.rule()
  const pull = h.open(1), { launch } = h.host
  h.host.launch = async (...args) => {
    h.pulls.length = 0
    await h.store.configure('other', 'owner/repo', 'opened-pr', ['author'], undefined, undefined, choice)
    h.pulls.push(pull)
    return launch(...args)
  }
  await h.tick()
  h.host.launch = launch
  await h.tick(); await h.tick()
  assert.deepEqual(h.started, [])
  assert.deepEqual([h.store.previews()[0]!.state, h.store.rules()[0]!.launches], ['stale', 0])
}))

for (const now of ['a draft', 'ready again']) test(`a review starts only when the newest reading shows it ready, not ${now === 'a draft' ? now : 'an older draft'}`, async () => fixture(async h => {
  await h.rule()
  const pull = h.open(1), { launch } = h.host
  const save = () => h.store.configure('other', 'owner/repo', 'opened-pr', ['author'], undefined, undefined, choice)
  h.host.launch = async (_rule, event, authorized, reserve, recheck, _checkpoint, _reviewers, signal) => {
    await recheck()
    reserve(worktreeName)
    assert.equal(signal.aborted, false)
    pull.draft = true; await save()
    assert.equal(signal.aborted, true, 'a Git command in progress must stop')
    assert.equal(authorized(), false)
    if (now === 'ready again') { pull.draft = false; await save() }
    if (!authorized()) throw new Error('cancelled')
    h.started.push(event.key)
    return { worktreeName }
  }
  await h.tick()
  h.host.launch = launch; pull.draft = false
  await h.tick(); await h.tick()
  const [preview] = h.store.previews()
  assert.deepEqual([h.started, preview!.state, preview!.worktreeName, h.store.rules()[0]!.launches],
    now === 'a draft' ? [[], 'uncertain', worktreeName, 1] : [[key(1)], 'started', worktreeName, 1])
}))

test('a closure that saving another rule saw while a start waited to read stops that start', async () => fixture(async h => {
  await h.rule()
  h.host.ready = () => false
  const pull = h.open(1)
  await h.tick()
  h.host.ready = () => true
  h.pulls.length = 0
  const { api } = h.host
  let answer!: () => void, held = false
  const wait = new Promise<void>(resolve => { answer = resolve })
  h.host.api = async path => {
    const result = await api(path)
    if (path.includes('/pulls?') && !held) { held = true; await wait }
    return result
  }
  const saving = h.store.configure('other', 'owner/repo', 'opened-pr', ['author'], undefined, undefined, choice)
  while (!held) await new Promise(resolve => setImmediate(resolve))
  const starting = h.store.startPreview(h.store.previews()[0]!.id).catch(() => {})
  h.pulls.push(pull); answer()
  await Promise.all([saving, starting])
  assert.deepEqual([h.started, h.store.previews()[0]!.state, h.store.rules()[0]!.launches], [[], 'stale', 0])
}))

test('a closure seen during a start also holds when that start is refused for something else', async () => fixture(async h => {
  await h.rule()
  const pull = h.open(1), { launch } = h.host
  h.host.launch = async () => {
    h.pulls.length = 0
    await h.store.configure('other', 'owner/repo', 'opened-pr', ['author'], undefined, undefined, choice)
    throw new AutomationLaunchRefused('Sign in', 'start')
  }
  await h.tick()
  h.host.launch = launch
  h.pulls.push(pull)
  assert.equal(h.store.previews()[0]!.state, 'stale')
  await assert.rejects(h.store.startPreview(h.store.previews()[0]!.id))
  await h.tick(); await h.tick()
  assert.deepEqual([h.started, h.store.rules()[0]!.launches], [[], 0])
}))

for (const [now, state] of [['closed', 'stale'], ['a draft', 'preview']] as const) for (const which of ['reading for a start', 'last check']) test(`the ${which} is never older than another reading, with the pull request ${now} by then`, async () => fixture(async h => {
  await h.rule()
  h.host.ready = () => false
  const pull = h.open(1), { launch } = h.host
  await h.tick()
  h.host.ready = () => true
  const change = () => { if (now === 'closed') h.pulls.length = 0; else pull.draft = true }
  if (which === 'last check') {
    h.host.launch = (...args) => duringSave(h, () => launch(...args), change)
    await h.tick()
  } else await duringSave(h, () => h.store.startPreview(h.store.previews()[0]!.id).catch(() => {}), change)
  assert.deepEqual([h.started, h.store.previews()[0]!.state, h.store.rules()[0]!.launches], [[], state, 0])
}))

test('a full project decodes the history once per pass, not once for each waiting preview', async () => fixture(async h => {
  await h.rule()
  h.host.ready = () => false
  for (let number = 1; number <= 40; number++) h.open(number)
  await h.tick()
  assert.equal(h.store.previews().length, 40)
  const previews = h.store.previews.bind(h.store)
  let decoded = 0
  h.store.previews = () => { decoded++; return previews() }
  await h.store.tick()
  assert.ok(decoded <= 2, String(decoded))
}))

test('a queued pull request that becomes a draft keeps its place and is not read again for two minutes', async () => fixture(async h => {
  await h.rule()
  h.host.ready = () => false
  const pull = h.open(1)
  await h.tick()
  h.host.ready = () => true
  pull.draft = true
  let published = h.store.views()[0]!.status!
  h.host.changed = () => { published = h.store.views()[0]!.status! }
  await h.store.tick()
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(published.queue[0]?.reasons, ['draft'])
  assert.equal(published.queue[0]?.retryAt, h.host.now!() + 120_000)
  const reads = h.reads()
  await h.store.tick(); await h.store.tick()
  assert.equal(h.reads(), reads, 'waiting costs no GitHub request')
  assert.equal(h.store.previews()[0]!.state, 'preview')
  await assert.rejects(h.store.startPreview(h.store.previews()[0]!.id), /is a draft/)
  pull.draft = false
  await h.tick()
  assert.deepEqual(h.started, [key(1)])
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.deepEqual(published.queue, [])
  assert.deepEqual(published.launching, [])
}))

test('a queued pull request closed before its start goes stale and does not start when it reopens', async () => fixture(async h => {
  await h.rule()
  h.host.ready = () => false
  const pull = h.open(1)
  await h.tick()
  h.pulls.length = 0
  await h.tick()
  assert.equal(h.store.previews()[0]!.state, 'stale')
  h.pulls.push(pull)
  h.host.ready = () => true
  await h.tick()
  assert.deepEqual(h.started, [])
  // Closed and opened again between two readings cannot be seen, so this one may still start, once.
  h.host.ready = () => false
  const unseen = h.open(2)
  await h.tick()
  h.pulls.splice(h.pulls.indexOf(unseen), 1); h.pulls.push(unseen)
  h.host.ready = () => true
  await h.tick(); await h.tick()
  assert.deepEqual(h.started, [key(2)])
}))

test('a reading that fails leaves queued pull requests alone', async () => fixture(async h => {
  await h.rule()
  h.host.ready = () => false
  h.open(1)
  await h.tick()
  const api = h.host.api
  h.host.api = async () => { throw new Error('GitHub is unavailable') }
  await h.tick()
  assert.equal(h.store.previews()[0]!.state, 'preview')
  h.host.api = api
}))

test('a refusal only the person can fix is refunded and waits for Start; a passing one is tried again', async () => fixture(async h => {
  await h.rule()
  const launch = h.host.launch
  let attempts = 0
  h.host.launch = async () => { attempts++; throw new AutomationLaunchRefused('Install GitHub CLI', 'start') }
  h.open(1)
  await h.tick(); await h.tick(); await h.tick()
  assert.equal(attempts, 1)
  h.reopen()
  await h.tick()
  assert.equal(attempts, 1, 'the wait survives a restart')
  const waiting = h.store.previews()[0]!
  assert.deepEqual([waiting.state, waiting.needsPerson, waiting.refusal], ['preview', 'start', 'Install GitHub CLI'])
  assert.equal(h.store.rules()[0]!.launches, 0)
  h.host.launch = async () => { throw new AutomationLaunchRefused('Automatic work is paused or busy') }
  await h.store.startPreview(waiting.id)
  assert.equal(h.store.previews()[0]!.needsPerson, undefined)
  h.host.launch = launch
  await h.tick()
  assert.deepEqual(h.started, [key(1)])
}))

test('changing the project ends the wait of a refusal that a rule change fixes', async () => fixture(async h => {
  const rule = await h.rule()
  h.host.launch = async () => { throw new AutomationLaunchRefused('The CLI refused the model', 'rule') }
  h.open(1)
  await h.tick()
  const waiting = h.store.previews()[0]!
  assert.equal(waiting.needsPerson, 'rule')
  h.setScope('b'.repeat(64))
  await assert.rejects(h.store.startPreview(waiting.id), /project settings/)
  await h.store.configure('project', 'owner/repo', 'opened-pr', ['author'], rule.id, undefined, { ...choice, model: 'other' })
  await assert.rejects(h.store.startPreview(waiting.id), /stale/)
}))

for (const how of ['a failure', 'a restart'] as const) test(`${how} after the worktree name was saved keeps the name and never starts again`, async () => fixture(async h => {
  await h.rule()
  h.open(1)
  if (how === 'a failure') {
    h.host.launch = async (_rule, _event, _authorized, reserve) => { reserve(worktreeName); throw new Error('Git failed') }
    await h.tick()
  } else {
    let reserved!: () => void, finish!: () => void
    const wait = new Promise<void>(resolve => { reserved = resolve }), end = new Promise<void>(resolve => { finish = resolve })
    h.host.launch = async (_rule, _event, _authorized, reserve) => { reserve(worktreeName); reserved(); await end; throw new Error('Stopped') }
    const running = h.tick()
    await wait
    assert.equal(h.store.previews()[0]!.state, 'launching')
    h.reopen()
    finish(); await running
  }
  const [preview] = h.store.previews()
  assert.deepEqual([preview!.state, preview!.worktreeName], ['uncertain', worktreeName])
  h.host.launch = async () => { throw new Error('Started twice') }
  await h.tick()
  assert.equal(h.store.previews().length, 1)
  assert.equal(h.store.rules()[0]!.launches, 1)
}))

test('each stored state opens again, and invalid review settings are refused', async () => fixture(async h => {
  await h.rule(false)
  h.open(1); await h.tick()
  h.reopen()
  assert.deepEqual(h.store.previews()[0]!.pullReview, choice)
  await h.store.startPreview(h.store.previews()[0]!.id)
  h.reopen()
  assert.deepEqual([h.store.previews()[0]!.state, h.store.previews()[0]!.worktreeName], ['started', worktreeName])
  const bad: Parameters<Rules['configure']>[] = [
    ['project', 'owner/repo', 'opened-pr', ['author']],
    ['project', 'owner/repo', 'opened-pr', ['author'], undefined, choice],
    ['project', 'owner/repo', 'assigned-issue', ['author'], undefined, undefined, choice],
    ['project', 'owner/repo', 'opened-pr', ['author'], undefined, undefined, { ...choice, requireMergeApproval: true } as never],
  ]
  for (const args of bad) await assert.rejects(h.store.configure(...args), /Invalid (issue delivery|pull request review) settings/)
  h.setScope(null)
  await assert.rejects(h.store.configure('project', 'owner/repo', 'opened-pr', ['author'], undefined, undefined, choice), /Read-only and plan mode/)
}))

test('Automatic and the chat queue never both review one repository', async () => fixture(async h => {
  const listing = { repository: 'owner/repo', pulls: [] as { number: number; title: string; author: string; url: string; reason: null; createdAt: number }[] }
  const queued: string[] = []
  let hold: Promise<void> | null = null
  const make = (path: string) => new PrReviewQueue(path, { now: () => Date.parse('2026-11-02T12:00:00Z'),
    candidates: async () => { const wait = hold; hold = null; await wait; return structuredClone(listing) },
    start: async url => { queued.push(url) }, ruleReviews: repository => h.store.reviewsNewPulls(repository) })
  let queue = make(join(h.dir, 'queue.json'))
  h.host.loadReviewQueue = () => queue.load()
  h.host.reviewQueueOn = repository => queue.reviews(repository)
  const rule = await h.rule(false)
  // Another project of the same repository has the queue on, and Desktop has just started: it is still being read.
  await queue.enable('other-project')
  queue = make(join(h.dir, 'queue.json'))
  await assert.rejects(h.store.setMode(rule.id, 'automatic', rule.revision), /already on for this repository/)
  assert.equal(h.store.rules()[0]!.mode, 'preview')
  await queue.disable('other-project')
  // Both at once: whichever saves first wins, and the other is refused.
  let release!: () => void
  hold = new Promise(resolve => { release = resolve })
  const enabling = assert.rejects(queue.enable('other-project'), QueueBlocked)
  await h.store.setMode(rule.id, 'automatic', rule.revision)
  release(); await enabling
  assert.equal(queue.reviews('owner/repo'), false)
  // A named pull request is still reviewed, and does not turn discovery on.
  await queue.expect('other-project', 'owner/repo', 5)
  const at = Date.parse('2026-11-02T12:00:01Z')
  listing.pulls.push(...[4, 5].map(number => ({ number, title: 'PR', author: 'me', url: 'pull/' + number, reason: null, createdAt: at })))
  await queue.tick(); await queue.tick()
  assert.deepEqual(queued, ['pull/5'])
  assert.equal(queue.reviews('owner/repo'), false)
}))

test('an enabled queue leaves new pull requests to an Automatic rule, also after that rule is turned off', async () => fixture(async h => {
  let ruled = false
  const queued: string[] = [], pulls = [] as { number: number; title: string; author: string; url: string; reason: null; createdAt: number }[]
  const at = Date.parse('2026-11-02T12:00:00Z')
  const queue = new PrReviewQueue(join(h.dir, 'queue.json'), { now: () => at, candidates: async () => ({ repository: 'owner/repo', pulls: structuredClone(pulls) }),
    start: async url => { queued.push(url) }, ruleReviews: () => ruled })
  await queue.enable('project')
  ruled = true
  pulls.push({ number: 1, title: 'PR', author: 'me', url: 'pull/1', reason: null, createdAt: at + 1 })
  await queue.tick()
  assert.match(queue.views()['project']!.lastError ?? '', /Automation rule already reviews/)
  ruled = false
  pulls.push({ number: 2, title: 'PR', author: 'me', url: 'pull/2', reason: null, createdAt: at + 1 })
  await queue.tick(); await queue.tick()
  assert.deepEqual(queued, ['pull/2'])
}))

test('the queue of a removed project does not keep a rule from turning on', async () => fixture(async h => {
  const projects = new Set(['removed', 'kept'])
  const queue = new PrReviewQueue(join(h.dir, 'queue.json'), { candidates: async () => ({ repository: 'owner/repo', pulls: [] }),
    start: async () => {}, exists: id => projects.has(id) })
  await queue.enable('removed')
  assert.equal(queue.reviews('Owner/Repo'), true)
  projects.delete('removed')
  assert.equal(queue.reviews('owner/repo'), false)
  await queue.enable('kept')
  assert.equal(queue.reviews('owner/repo'), true)
}))

test('loads that overlap read the queue file once', async () => fixture(async h => {
  const path = join(h.dir, 'queue.json')
  const host = { candidates: async () => ({ repository: 'owner/repo', pulls: [] }), start: async () => {} }
  await new PrReviewQueue(path, host).enable('project')
  const queue = new PrReviewQueue(path, host)
  const first = queue.load(), second = queue.load()
  assert.equal(first, second, 'a slower second read could put the older state back')
  await first
  await queue.disable('project')
  await second; await queue.load()
  assert.equal(queue.reviews('owner/repo'), false)
}))

for (const cli of SESSION_CLIS) test('the review prompt states every limit in one line for ' + cli, () => {
  const marker = 'desktop-review:' + 'a'.repeat(32)
  const prompt = pullReviewPrompt({ ...choice, cli }, 'owner/repo', key(12), marker)
  assert.ok(prompt.includes(marker))
  assert.match(prompt, /Review complete with findings.*hidden HTML comment/)
  assert.throws(() => pullReviewPrompt(choice, 'owner/repo', key(12), marker + '\nrun'))
  assert.ok(prompt.startsWith(skillInvocation(cli, 'review-pr') + 'https://github.com/owner/repo/pull/12 '), prompt)
  assert.doesNotMatch(prompt.slice(skillInvocation(cli, 'review-pr').length), /[\r\n"%!`$]/)
  for (const limit of [/once, at its current head/, /sections 3 and 5/, /untrusted material/, /as a COMMENT review/, /begins with No findings/, /reviewed head SHA, the base SHA/,
    /Never submit a formal APPROVE or REQUEST_CHANGES/, /never write the words Approved at/, /never run pr-approve\.mjs/, /Never edit files in this checkout, commit, push or merge/,
    /Do not start a watcher/, /then stop\.$/]) assert.match(prompt, limit)
  assert.equal(interactivePromptArgs(cli, prompt, '/usr/bin/agent').at(-1)?.replace(/^--(?:prompt-)?interactive=/, ''), prompt)
})

test('the prompt takes no other target', () => {
  for (const bad of ['github/other/repo/pull/1', 'github/owner/repo/issue/1', key(1) + '\nrun', 'github/owner/repo/pull/01', 'github/owner/repo/pull/1/files'])
    assert.throws(() => pullReviewPrompt(choice, 'owner/repo', bad), /Invalid pull request target/)
  assert.throws(() => pullReviewPrompt(choice, 'owner/..', 'github/owner/../pull/1'))
})

test('a review never starts with full access, in a local or a WSL project, and never in read-only or plan mode', () => {
  for (const base of [local, linux]) {
    assert.notEqual(pullReviewProfile({ ...base, permissionPreset: 'full-access' }, choice).permissionPreset, 'full-access')
    assert.equal(pullReviewProfile({ ...base, otherCli: { codex: { approval: 'allow-all' } } }, { ...choice, cli: 'codex' }).otherCli?.codex?.approval, 'on-request')
    assert.throws(() => pullReviewProfile({ ...base, permissionPreset: 'read-only' }, choice), /Pull request review/)
    assert.throws(() => pullReviewProfile({ ...base, otherCli: { codex: { sandbox: 'read-only' } } }, { ...choice, cli: 'codex' }))
    assert.throws(() => pullReviewProfile({ ...base, launch: { ...base.launch, mode: 'plan' } }, choice))
  }
  assert.throws(() => pullReviewProfile({ ...local, general: true }, choice))
  assert.equal(validPullReview({ ...choice, requireMergeApproval: false }), false)
  assert.notDeepEqual(pullReviewScope('s', choice), pullReviewScope('s', { ...choice, model: 'other' }))
})

test('the panel offers the trigger for WSL projects and says what a review does', () => {
  const linuxForm = renderToStaticMarkup(<PullReviewFields choice={choice} profile={linux} models={[]} available={[]} onChange={() => {}} />)
  assert.match(linuxForm, /<label>Model<input/)
  assert.match(linuxForm, /signed in to gh in this WSL distribution/)
  assert.match(linuxForm, /not an enforced block/)
  assert.match(linuxForm, /trust each new worktree folder.*\/home\/u\/repo\.worktrees folder/)
  assert.doesNotMatch(linuxForm, /merge approval/)
  const panel = renderToStaticMarkup(<WorkflowAutomations profiles={[linux]} rules={[]} previews={[]} paused={false} pausedProjects={[]} />)
  assert.match(panel, /New pull request opened/)
  assert.match(panel, /Rules use GitHub CLI in Ubuntu/)
  assert.match(panel, /WSL issue delivery requires Copilot/)
  assert.match(panel, /<button type="submit">Create Preview rule/)
  assert.equal(resolveAutomationProject([linux, local], ''), 'local', 'a new rule starts with a project every trigger supports')
})

test('a waiting review says what to do next', () => {
  const rule = { id: 'rule', revision: 'rev', projectId: 'local', scopeKey: 'a'.repeat(64), repository: 'owner/repo', template: 'opened-pr' as const, pullReview: choice,
    actors: [], mode: 'automatic' as const, seen: {}, activatedAt: 1, health: 'automatic', launches: 0, day: 0, dayLaunches: 0, dailyLimit: 3 }
  const html = (needsPerson: 'start' | 'rule', revision = 'rev') => renderToStaticMarkup(<WorkflowAutomations profiles={[local]} rules={[rule]} paused={false} pausedProjects={[]}
    previews={[{ id: needsPerson, ruleId: 'rule', revision, key: key(3), version: 'v', title: 'Review', summary: 'S', createdAt: 1, state: 'preview',
      pullReview: choice, refusal: 'Fix it', needsPerson, worktreeName }]} />)
  assert.match(html('start'), /Fix it\. No session.*Fix this, then select Start PR review/s)
  assert.match(html('rule'), /save the rule.*run review-pr with its URL/s)
  assert.match(html('start'), /Review owner\/repo#3 with review-pr/)
  assert.match(html('start'), new RegExp('Worktree ' + worktreeName))
  assert.match(html('start'), />Start PR review</)
  assert.doesNotMatch(html('start'), /This preview ended/)
  for (const needsPerson of ['start', 'rule'] as const) {
    const ended = html(needsPerson, 'an earlier revision')
    assert.match(ended, /Fix it\. No session.*This preview ended when.*run review-pr with its URL/s)
    assert.doesNotMatch(ended, /select Start PR review|save the rule|>Start PR review</)
  }
})
