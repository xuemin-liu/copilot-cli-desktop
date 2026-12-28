import test from 'node:test'
import assert from 'node:assert/strict'
import { AutomationSessionCloses } from './automation-session-close.js'
import type { LiveDelivery } from './issue-delivery-workers.js'
import { createTab, EMPTY_TABS_STATE } from './session-tab-machine.js'

function fixture(bound = true) {
  let now = 100_000, reads = 0, closed = 0
  const closes = new AutomationSessionCloses(() => now)
  const rule = { id: 'rule', projectId: 'project' }
  const tab = createTab(EMPTY_TABS_STATE, {
    id:'tab', title:'Rule', workspaceProfileId:'project', remote:false, issueDelivery:true, cliVersion:null,
    sessionPermissionPreset:null, permissionWarning:null, lastSessionId:'conversation',
  }).tabs[0]!
  tab.status = 'running'
  const session: LiveDelivery['session'] = { status:'running', activity:null, screenActivity:'idle', lastSessionId:tab.lastSessionId }
  const live = { tab, session }
  const group = { hostTabId:tab.id, hostSessionId:tab.lastSessionId, profileId:rule.projectId, prNumber:42 }
  const bind = (changes: Partial<typeof group> = {}, repository: string | null = 'owner/repo', process = session) =>
    closes.bindDeliveryPull(process, { ...group, ...changes }, repository)
  const activity = (screenActivity: typeof session.screenActivity) => {
    Object.assign(session, { screenActivity })
    closes.note(tab.id, session, 'activity')
  }
  const work = () => { activity('working'); now += 5000; activity('idle') }
  const deliver = (sawOpen = false, closedAt = now - 4000, verify = () => true) => closes.delivered(live, {
    sawOpen, closedAt, verify: async (_, pull) => {
      reads++
      return pull.repository === 'owner/repo' && pull.number === 42 && verify()
    },
  })
  const poll = async (ms = 11_000, ready = true, beforeStop?: () => void) => {
    now += ms
    await closes.poll(() => true, () => ready, async (id, valid) => {
      assert.equal(id, tab.id)
      beforeStop?.()
      if (valid()) closed++
    })
    return { closed, reads }
  }
  closes.started(tab.id, session, rule, { kind:'delivery' })
  if (bound) bind()
  return { closes, rule, tab, session, activity, work, deliver, poll, bind }
}

test('unbound deliveries spend no attempts and can bind after issue completion', async () => {
  const h = fixture(false)
  h.work()
  h.deliver()
  h.bind({hostTabId:'other'})
  for (let i=0; i<4; i++) assert.deepEqual(await h.poll(121000), {closed:0, reads:0})
  h.bind()
  h.bind() // a retry on the same PR
  assert.deepEqual(await h.poll(), {closed:1, reads:1})
})

test('an unbound delivery still expires and a later review cannot revive it', async () => {
  const h = fixture(false)
  h.work()
  h.deliver()
  assert.deepEqual(await h.poll(601000), {closed:0, reads:0})
  h.bind()
  assert.deepEqual(await h.poll(), {closed:0, reads:0})
})

for (const change of ['PR', 'repository', 'non-GitHub', 'project', 'conversation', 'late id', 'process', 'live id']) {
  test('a conflicting review cancels automatic closure permanently: ' + change, async () => {
    const h = fixture()
    h.work()
    h.deliver()
    switch (change) {
      case 'PR': h.bind({prNumber:43}); break
      case 'repository': h.bind({}, 'other/repo'); break
      case 'non-GitHub': h.bind({}, null); break
      case 'project': h.bind({profileId:'other'}); break
      case 'conversation': h.bind({hostSessionId:'other'}); break
      case 'late id': h.bind({hostSessionId:null}); break
      case 'process': h.bind({}, 'owner/repo', {...h.session}); break
      case 'live id':
        Object.assign(h.session, {lastSessionId:'other'})
        h.bind()
        Object.assign(h.session, {lastSessionId:h.tab.lastSessionId})
        break
    }
    h.bind()
    assert.deepEqual(await h.poll(), {closed:0, reads:0})
  })
}

test('a stale check cannot close after a different PR binds during verification', async () => {
  const h = fixture()
  h.work()
  h.deliver(false, 100000, () => { h.bind({prNumber:43}); return true })
  assert.deepEqual(await h.poll(), {closed:0, reads:1})
})

test('retrying the same PR during verification requires a fresh check', async () => {
  const h = fixture()
  h.work()
  let retry = true
  h.deliver(false, 100000, () => {
    if (retry) h.bind()
    return true
  })
  assert.deepEqual(await h.poll(), {closed:0, reads:1})
  retry = false
  assert.deepEqual(await h.poll(121000), {closed:1, reads:2})
})

test('a PR still open on the third check needs a manual close even if it merges later', async () => {
  const h = fixture()
  let merged = false
  h.work()
  h.deliver(false, 100000, () => merged)
  for (let reads=1; reads<=3; reads++) assert.deepEqual(await h.poll(121000), {closed:0, reads})
  merged = true
  assert.deepEqual(await h.poll(121000), {closed:0, reads:3})
})

test('a working turn spanning closure qualifies after settling, including a recognized prompt answer', async () => {
  const h = fixture()
  h.work()
  h.closes.input(h.tab.id, () => true)
  h.work()
  h.deliver()
  assert.deepEqual(await h.poll(1000), { closed:0, reads:0 })
  assert.deepEqual(await h.poll(10000, false), { closed:0, reads:0 })
  assert.deepEqual(await h.poll(), { closed:1, reads:1 })
  assert.deepEqual(await h.poll(130000), { closed:1, reads:1 })
})

test('a new message at the idle prompt takes over the delivery before the issue closes', async () => {
  const h = fixture()
  h.work()
  assert.equal(h.closes.ownsDelivery(h.tab.id), true)
  h.closes.input(h.tab.id)
  assert.equal(h.closes.ownsDelivery(h.tab.id), false)
  h.work()
  h.deliver()
  assert.deepEqual(await h.poll(), { closed:0, reads:0 })
})

for (const kind of ['review', 'delivery']) {
  test('a message queued during work takes over the session for ' + kind, async () => {
    const h = fixture()
    h.closes.started(h.tab.id, h.session, h.rule, kind === 'review'
      ? { kind:'review', verify:async () => true }
      : { kind:'delivery' })
    if (kind === 'delivery') h.bind()
    h.activity('working')
    h.closes.input(h.tab.id)
    h.activity('idle')
    if (kind !== 'review') h.deliver()
    assert.deepEqual(await h.poll(), { closed:0, reads:0 })
    assert.equal((await h.poll(120000)).closed, 0)
  })
}

for (const reason of ['open in this idle interval','closed after idle','ambiguous timing']) {
  test('wait for post-merge work when ' + reason, async () => {
    const h = fixture()
    h.work()
    if (reason === 'open in this idle interval') h.deliver(true)
    else h.deliver(false, reason === 'closed after idle' ? 108000 : 104999)
    assert.equal((await h.poll()).reads, 0)
    h.activity('idle')
    assert.equal((await h.poll()).reads, 0)
    h.work()
    assert.equal((await h.poll()).closed, 1)
  })
}

for (const change of ['input', 'work', 'approval', 'switch', 'new process', 'pause', 'unknown', 'reset']) {
  test('revalidate in the close queue and abandon on ' + change, async () => {
    const h = fixture()
    h.work()
    h.deliver()
    const mutate = () => {
      switch (change) {
        case 'input': h.closes.input(h.tab.id); break
        case 'work': h.work(); break
        case 'approval': h.activity('approval-needed'); h.activity('idle'); break
        case 'switch':
          for (const lastSessionId of ['other', h.tab.lastSessionId]) {
            Object.assign(h.session, {lastSessionId})
            h.closes.note(h.tab.id, h.session, 'binding')
          }
          break
        case 'new process': h.closes.note(h.tab.id, {...h.session}, 'activity'); break
        case 'pause': h.closes.interrupt(h.rule.projectId); break
        case 'unknown': h.activity(null); break
        case 'reset': h.closes.note(h.tab.id, h.session, 'reset'); break
      }
    }
    assert.deepEqual(await h.poll(11000, true, mutate), { closed:0, reads:1 })
    assert.deepEqual(await h.poll(130000), { closed:0, reads:1 })
  })
}

test('stale deliveries, expired candidates and unmatched investigation tasks cannot close tabs', async () => {
  const h = fixture()
  h.work()
  h.deliver()
  assert.equal((await h.poll(601000)).reads, 0)
  h.deliver()
  h.work()
  assert.equal((await h.poll()).closed, 0)
  h.closes.started(h.tab.id, h.session, h.rule, { kind:'investigation', taskId:'one' })
  h.closes.completed('two')
  assert.equal((await h.poll()).closed, 0)
  h.closes.input(h.tab.id)
  h.closes.completed('one')
  assert.equal((await h.poll()).closed, 0)
})

test('a failed review check has bounded retries and never closes on idle alone', async () => {
  const h = fixture()
  let attempts = 0
  h.closes.started(h.tab.id, h.session, h.rule, { kind:'review', verify:async () => {
    if (++attempts === 1) throw new Error('offline')
    return false
  } })
  assert.equal((await h.poll()).closed, 0)
  assert.equal(attempts, 0)
  h.work()
  for (let i = 0; i < 4; i++) assert.equal((await h.poll(121000)).closed, 0)
  assert.equal(attempts, 3)
})
