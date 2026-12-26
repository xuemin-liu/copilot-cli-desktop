import test from 'node:test'
import assert from 'node:assert/strict'
import { AutomationSessionCloses } from './automation-session-close.js'
import type { LiveDelivery } from './issue-delivery-workers.js'
import { createTab, EMPTY_TABS_STATE } from './session-tab-machine.js'

function fixture() {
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
  const activity = (screenActivity: typeof session.screenActivity) => {
    Object.assign(session, { screenActivity })
    closes.note(tab.id, session, 'activity')
  }
  const work = () => { activity('working'); now += 5000; activity('idle') }
  const deliver = (sawOpen = false, closedAt = now - 4000) => closes.delivered(live, {
    sawOpen, closedAt, verify: async () => { reads++; return true },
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
  closes.started(tab.id, session, rule, { kind:'delivery', separateApproval:true })
  return { closes, rule, tab, session, activity, work, deliver, poll }
}

test('a working turn spanning closure qualifies after settling, including a separate merge request', async () => {
  const h = fixture()
  h.work()
  h.closes.input(h.tab.id)
  h.work()
  h.deliver()
  assert.deepEqual(await h.poll(1000), { closed:0, reads:0 })
  assert.deepEqual(await h.poll(10000, false), { closed:0, reads:0 })
  assert.deepEqual(await h.poll(), { closed:1, reads:1 })
  assert.deepEqual(await h.poll(130000), { closed:1, reads:1 })
})

test('taking over a delivery before the closure poll is not separate merge approval', async () => {
  const h = fixture()
  h.work()
  h.closes.input(h.tab.id)
  h.work()
  h.deliver(false, 104000)
  assert.deepEqual(await h.poll(), { closed:0, reads:0 })
})

for (const kind of ['review', 'automatic merge', 'separate approval']) {
  test('a message queued during work takes over the session for ' + kind, async () => {
    const h = fixture()
    h.closes.started(h.tab.id, h.session, h.rule, kind === 'review'
      ? { kind:'review', verify:async () => true }
      : { kind:'delivery', separateApproval:kind === 'separate approval' })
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
