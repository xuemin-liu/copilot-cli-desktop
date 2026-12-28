import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { workflowAttention, attentionTitle } from './workflow-attention.js'
import type { DesktopSessionTab } from './types.js'
import type { MeetingView } from './meeting.js'
import { NeedsYou } from '../renderer/components/NeedsYou.js'
import { keepGoingAvailable, scheduleRecipient } from '../renderer/keep-going-format.js'
import { KeepGoingBar, ScheduleForm } from '../renderer/components/KeepGoingBar.js'
import { DEFAULT_SCHEDULE_LIMITS } from './schedule-limits.js'
import { actOnHandoff, DeliveryQueue } from '../renderer/components/WorkflowDeliveries.js'
import type {WorkflowTask} from './workflow-types.js'

const tab: DesktopSessionTab = { id: 'a', title: 'Task', workspaceProfileId: 'other', lastSessionId: null,
  status: 'running', processId: 1, cliVersion: '1.0.105', sessionPermissionPreset: 'default', sessionPermissionMode: null,
  permissionWarning: null, remote: false, lastActivityAt: 1 }
test('Needs you includes a live screen approval once, even without a status event', () => {
  const prompt = { ...tab, issueDelivery: true, screenActivity: 'approval-needed' as const }
  for (const status of ['running', 'approval-needed'] as const) {
    assert.deepEqual(workflowAttention([{...prompt, status}], [])[0]?.reasons, ['Needs approval'])
  }
  assert.deepEqual(workflowAttention([{...prompt, status:'dormant'}, {...prompt, screenActivity:'idle'}], []), [])
})

test('WSL toolbar and Needs you separate Linux prompts from a local conversation with the same ID', () => {
  const local = { ...tab, lastSessionId: 'same' }
  const wsl = { ...local, id: 'linux', wslDistro: 'Ubuntu', wslPromptRecipient: 'wsl:' + 'a'.repeat(64) }
  assert.ok(keepGoingAvailable(wsl))
  assert.equal(keepGoingAvailable({ ...wsl, cli: 'codex' }), false)
  assert.equal(keepGoingAvailable({ ...wsl, sessionPermissionPreset: 'read-only' }), false)
  assert.notEqual(scheduleRecipient(local), scheduleRecipient(wsl))
  const items = workflowAttention([local, wsl], [], [], [], [{
    id: 'one', sessionId: wsl.wslPromptRecipient, source: 'schedule', revision: 'one', scope: 'schedule:one', text: '', state: 'uncertain',
  }])
  assert.deepEqual(items.map(item => item.tabId), ['linux'])
  const form = renderToStaticMarkup(<ScheduleForm tabId={wsl.id} now={0} onDone={() => {}} onError={() => {}}
    edit={{ id: 's', kind: 'every', nextAt: 600000, everyMs: 600000, lateGraceMinutes: 2, sent: 2, revision: 'r', text: 'Check CI', end: { kind: 'count', count: 4 } }} />)
  assert.match(form, /Check CI/)
  assert.match(form, /2 sent/)
  assert.match(form, /Save changes/)
})

test('a held repeat can be deleted even without a verified WSL recipient', () => {
  const items = workflowAttention([{ ...tab, wslDistro: 'Ubuntu', cliVersion: '1.0.106', wslPromptRecipient: null }],
    [], [], [], [], [], 100, { schedules: [{
      id: 'repeat', sessionId: 'wsl:' + 'a'.repeat(64), title: 'Old task', preview: 'Check CI', kind: 'every',
      everyMinutes: 5, end: { kind: 'none' }, nextAt: 300000, sent: 0, state: 'active', endReason: null,
      pending: { id: 'occurrence', dueAt: 0, state: 'minted', hold: 'target', sendBlocked: 'Unsupported version' },
    }] })
  assert.equal(items[0]?.held?.[0]?.repeatId, 'repeat')
  const markup = renderToStaticMarkup(<NeedsYou items={items} compact={false} onExpand={() => {}} onActivate={() => {}} />)
  assert.match(markup, /Send now: Check CI" disabled/)
  assert.match(markup, /Delete schedule: Check CI/)
})

test('WSL schedules explain uncertain character widths before saving the prompt', () => {
  const form = (recipient: string, text: string) => renderToStaticMarkup(<ScheduleForm tabId="tab" recipient={recipient}
    now={0} onDone={() => {}} onError={() => {}}
    edit={{ id: 's', kind: 'every', everyMs: 600000, lateGraceMinutes: 2, nextAt: 600000, sent: 0, revision: 'r', text, end: { kind: 'count', count: 1 } }} />)
  const linux = 'wsl:' + 'a'.repeat(64)
  for (const text of ['परीक्षण', 'পরীক্ষার', 'ทั้งหมด', '🇺🇸', '👍🏽', '1️⃣', 'cafe\u0301',
    'ทำงานตามคำแนะนำ', 'ກຳ', 'ﾃｽﾄﾚﾎﾟｰﾄ', '한국어'.normalize('NFD')]) {
    assert.match(form(linux, text), /leaves the prompt unsent/)
    assert.doesNotMatch(form('local', text), /leaves the prompt unsent/)
  }
  assert.doesNotMatch(form(linux, 'Check CI'), /leaves the prompt unsent/)
  assert.doesNotMatch(form(linux, '한국어 🚀'), /leaves the prompt unsent/)
})

test('Discard handoff shows the safe continuation result and clears it on success', async t => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'window', original)
    else Reflect.deleteProperty(globalThis, 'window')
  })
  let calls = 0
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { copilotDesktop: {
    async deliveryAction(id: string, action: string) {
      assert.deepEqual([id, action], ['one', 'discard'])
      if (++calls === 1) return 'checking-history'
      if (calls === 3) throw new Error('private details')
    },
  } } })
  assert.match((await actOnHandoff('one', 'discard'))!, /Keep the tab open.*Discard handoff again/)
  assert.equal(await actOnHandoff('one', 'discard'), null)
  assert.equal(await actOnHandoff('one', 'discard'), 'The handoff changed or could not be updated.')
})

test('schedule quotas block creation without disabling editing or sending held prompts', () => {
  const active = { id: 'one', sessionId: 'session', title: 'Task', preview: 'Review', kind: 'once', everyMinutes: null,
    end: { kind: 'none' }, nextAt: 500000, sent: 0, state: 'active', endReason: null, pending: null } as const
  const markup = renderToStaticMarkup(<KeepGoingBar tab={{ ...tab, lastSessionId: 'session' }} loop={undefined}
    availability={{ start: null, allowMore: null, schedule: null }}
    scheduleLimits={{ ...DEFAULT_SCHEDULE_LIMITS, maxActive: 1, maxPerSession: 1 }}
    schedules={[active, { ...active, id: 'two', pending: { id: 'held', state: 'minted', dueAt: 0, hold: 'target' } }]} />)
  assert.match(markup, /<button[^>]*disabled[^>]*>Schedule a prompt/)
  assert.match(markup, /role="status">There are 2 active schedules across Desktop/)
  for (const action of ['Edit', 'Send now', 'Discard', 'Delete']) {
    assert.match(markup, new RegExp(`<button(?![^>]*disabled)[^>]*>${action}</button>`))
  }
})

test('scheduled prompt controls describe missed times and the result of discarding a handoff', () => {
  const form = renderToStaticMarkup(<ScheduleForm tabId={tab.id} now={0} onDone={() => {}} onError={() => {}} />)
  assert.match(form, /A one-time prompt more than 2 minutes late waits in Needs you\. Repeating prompts skip missed times\./)
  const handoffs = renderToStaticMarkup(<DeliveryQueue error={null} deliveries={[{
    id: 'one', sessionId: 'session', source: 'schedule', revision: 'one', scope: 'schedule:one', text: '', state: 'uncertain',
  }]} />)
  assert.match(handoffs, /Discarding resolves this occurrence and may end its schedule\./)
})
test('closed tasks remain actionable and failures and questions sort ahead of review results',()=>{
  const task=(id:string,outcome:WorkflowTask['outcome']):WorkflowTask=>({id,sessionId:id,projectId:'other',title:`Task ${id}`,request:'',assignmentId:id,scopeRevision:1,outcome,summary:'',validation:[],updatedAt:1,createdAt:1})
  const tasks=[task('ready','ready'),task('question','needs-input'),task('failure','blocked')]
  const items=workflowAttention([],[],tasks)
  assert.deepEqual(items.map(item=>item.sessionId),['failure','question','ready'])
  assert.equal(items[0]?.tabId,'task:failure')
  const pullUrl='https://github.com/owner/repo/pull/1'
  const [review]=workflowAttention([],[],[{...task('tracking-id','ready'),pullUrl,reviewOnly:true}])
  assert.equal(review?.reviewUrl,pullUrl)
  assert.equal(review?.sessionId,undefined)
  assert.deepEqual(review?.reasons,['Ready for review'])
  const linux={...task('linux-session','ready'),repositoryPath:'wsl:project'}
  const [closed]=workflowAttention([],[],[linux])
  assert.equal(closed?.sessionId,undefined)
  assert.match(closed!.recovery!,/original WSL project.*linux-session/)
  const [open]=workflowAttention([{...tab,wslDistro:'Ubuntu',lastSessionId:linux.sessionId}],[],[linux])
  assert.equal(open?.tabId,tab.id)
  assert.equal(open?.recovery,undefined)
  const same={...tab,lastSessionId:linux.sessionId}
  const mixed=workflowAttention([same,{...same,id:'wsl-task',wslDistro:'Ubuntu',wslPromptRecipient:'wsl:'+'a'.repeat(64)}],[],[linux])
  assert.deepEqual(mixed.map(item=>item.tabId),['wsl-task'])
  assert.ok(workflowAttention([same],[],[linux])[0]?.recovery)
  const changed=workflowAttention([],[],tasks.map(task=>({...task,updatedAt:99,worktreePath:'/new-observation'})))
  assert.deepEqual(changed.map(item=>item.key),items.map(item=>item.key),'a resource refresh is not new outcome evidence')
  assert.equal(workflowAttention([{...tab,lastSessionId:'failure'}],[],tasks).filter(item=>item.reasons.includes('Task blocked or failed')).length,1)
})
test('attention spans projects, prioritizes failures, and never infers success from idle or exit', () => {
  const tabs = [tab, { ...tab, id: 'approval', status: 'approval-needed' as const },
    { ...tab, id: 'crash', status: 'crashed' as const }, { ...tab, id: 'done', status: 'completed' as const },
    { ...tab, id: 'sleep', status: 'dormant' as const }, { ...tab, id: 'idle', activity: 'idle' as const }]
  assert.deepEqual(workflowAttention(tabs, []).map(item => item.tabId), ['crash', 'approval'])
  assert.equal(workflowAttention([tab], []).length, 0)
})
test('paused meetings add one reason to their host and clear on resume', () => {
  const meeting = { id: 'm', hostTabId: 'a', stage: 'paused', round: 2, pauseReason: 'round-limit' } as MeetingView
  const items = workflowAttention([{ ...tab, status: 'approval-needed' }], [meeting, meeting])
  assert.equal(items.length, 1)
  assert.deepEqual(items[0]!.reasons, ['Needs approval', 'Review meeting paused'])
  assert.equal(workflowAttention([tab], [{ ...meeting, stage: 'reviewing' }]).length, 0)
  assert.notEqual(items[0]!.key, workflowAttention([{ ...tab, status: 'approval-needed' }], [{ ...meeting, round: 3 }])[0]!.key)

  const mcpHostedPaused = { id: 'm2', hostTabId: 'guest:0123456789abcdef', hostDesktopTabId: 'a', stage: 'paused', round: 1, pauseReason: 'host-silent' } as MeetingView
  const mcpItems = workflowAttention([tab], [mcpHostedPaused])
  assert.equal(mcpItems.length, 1)
  assert.deepEqual(mcpItems[0]!.reasons, ['Review meeting paused'])
})
test('attention titles mask credentials and controls before presentation', () => {
  assert.equal(attentionTitle('to\u200bken=synthetic-private-value'), 'token=[REDACTED]')
  assert.equal(attentionTitle('token=fixture-secret\u202e\u0000'), 'token=[REDACTED]')
  assert.equal(attentionTitle(''), 'Copilot session')
  const items = workflowAttention([{ ...tab, title: 'token=fixture-secret', status: 'crashed' }], [])
  const markup = renderToStaticMarkup(<NeedsYou items={items} compact={false} onExpand={() => {}} onActivate={() => {}} />)
  assert.match(markup, /Needs you/)
  assert.match(markup, /Session stopped unexpectedly/)
  assert.doesNotMatch(markup, /fixture-secret/)
  assert.equal(renderToStaticMarkup(<NeedsYou items={[]} compact={false} onExpand={() => {}} onActivate={() => {}} />), '')
  assert.match(renderToStaticMarkup(<NeedsYou items={items} compact onExpand={() => {}} onActivate={() => {}} />), /aria-label="Needs you: 1"/)
})

test('a co-work blocker is attention for the active host, including a Desktop guest host', () => {
  const active = { id: 'm', hostTabId: 'guest:0123456789abcdef', hostDesktopTabId: tab.id, stage: 'host', round: 2, coWork: true } as MeetingView
  assert.deepEqual(workflowAttention([tab], [active]), [])
  const blocked = workflowAttention([tab], [{ ...active, hostBlock: 'unanswered' }])
  assert.deepEqual(blocked[0]?.reasons, ['Co-work waiting for the host'])
  assert.notEqual(blocked[0]?.key, workflowAttention([tab], [{ ...active, hostBlock: 'model' }])[0]?.key)
})
test('an unsettled PR-loop post needs the person; an approved loop does not', () => {
  const grant = { id: 'g1', taskId: 't', sessionId: 's1', projectId: 'p', scopeRevision: 1, permissionKey: 'a'.repeat(64), repository: 'o/r', number: 1, reviewers: [], failedChecks: false,
    enabled: true, activatedAt: 0, seen: {}, head: 'a'.repeat(40), headCounts: {}, total: 0, health: 'watching' as const, checks: 'absent' as const, role: 'author' as const }
  const session = { ...tab, lastSessionId: 's1' }
  const post = (state: 'intent' | 'uncertain', createdAt: number) => ({ id: 'p1', grantId: 'g1', state, kind: 'reply' as const, target: 1, createdAt })
  const reasons = (posts: ReturnType<typeof post>[], g = grant) => workflowAttention([session], [], [], [g], [], posts, 10 * 60_000).flatMap((item) => item.reasons)
  assert.ok(reasons([post('uncertain', 9 * 60_000)]).includes('PR post needs checking'))
  assert.ok(reasons([post('intent', 0)]).includes('PR post needs checking'), 'an intent stuck for five minutes')
  assert.ok(!reasons([post('intent', 9 * 60_000)]).includes('PR post needs checking'), 'a write still in flight')
  assert.deepEqual(reasons([], { ...grant, enabled: false, health: 'approved' as never }), [], 'a confirmed approval leaves nothing to do')
})
