import assert from 'node:assert/strict'
import {
  appendFile,
  mkdir,
  readFile,
  writeFile,
} from 'node:fs/promises'
import {
  dirname,
  join,
} from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import { DEFAULT_DESKTOP_CONFIG } from './desktop-config.js'
import {
  fixture,
  FORK,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  passTime,
  SOURCE,
} from './main-lifecycle.helpers.suite.js'

test('task reports require the owned current assignment and cannot complete tasks', async () => fixture(async (harness, directory) => {
  const { profile, capabilities } = configure(harness, directory)
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const path = join(directory, 'session-state', SOURCE, 'events.jsonl')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, line('session.start', { sessionId: SOURCE, startTime: new Date().toISOString(), context: { cwd: directory } }))
  profile.tabs = [{ title: 'Resumed', lastSessionId: SOURCE }]
  harness.configure({ ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id }, capabilities)
  await harness.restoreSaved()
  const tabId = (await harness.request('desktop:get-state')).activeTabId!
  harness.enableTasks(tabId, '2.0.0-beta.3')
  harness.configureBinding(tabId, 7700, [7700])
  await writeFile(join(dirname(path), 'inuse.7700.lock'), '')
  await harness.meetingCommand(tabId, 'task-status', SOURCE)
  const warnings = async () => (await harness.request('desktop:get-state')).taskWarnings!
  assert.deepEqual(await warnings(), [], 'no active task is a normal status result')
  assert.equal((await harness.request('desktop:get-state')).workflowTasks?.length, 0, 'history is not a new task')
  assert.equal((await harness.meetingCommand(tabId, 'task-status', FORK)).ok, false)
  assert.deepEqual(await warnings(), [], 'a stale hint never warns the current session')
  assert.equal((await harness.meetingCommand(tabId, 'task-status')).ok, false)
  assert.match((await warnings())[0]!.message, /verify/)
  await appendFile(path, line('user.message', { content: ['private-malformed'] }))
  await harness.refreshRecords(tabId)
  assert.match((await warnings())[0]!.message, /read a submitted prompt/)
  await appendFile(path, line('user.message', { content: 'Fix token=fixture-secret', interactionId: 'work' }) + line('assistant.turn_start', { turnId: 'work' }))
  const status = await harness.meetingCommand(tabId, 'task-status', SOURCE)
  assert.equal(status.ok, true, status.message)
  const binding = JSON.parse(status.message)
  const report = { ...binding, outcome: 'ready', summary: 'Ready', question:'Review the rounding policy',artifacts:[{kind:'url',label:'PR',value:'https://github.com/owner/repo/pull/1'}],validation: [{name:'unit checks',status:'passed',revision:'abc123'}] }
  assert.deepEqual(await warnings(), [])
  assert.equal(harness.canFollowUp(SOURCE), false, 'reporting does not authorize automatic follow-ups')
  harness.enableTasks(tabId, '1.0.129')
  assert.equal(harness.canFollowUp(SOURCE), true)
  harness.enableTasks(tabId, '2.0.0-beta.3')
  for (let n = 0; n < 2; n++) {
    const rejected = JSON.stringify({...report, assignmentId:'foreign', summary:'private-rejected'})
    assert.equal((await harness.meetingCommand(tabId, 'task-report', SOURCE, rejected)).ok, false)
    assert.equal((await harness.meetingCommand(tabId, 'task-status', SOURCE)).ok, true)
    assert.match((await warnings())[0]!.message, /accept the task report/)
  }
  await harness.flushAppLog()
  const log = await readFile(join(directory, 'logs', 'app.log'), 'utf8')
  assert.equal(log.split('Task tracking: report (Copilot CLI 2.0.0)').length - 1, 1)
  assert.doesNotMatch(log, /private-rejected|fixture-secret|private-malformed/)
  assert.equal((await harness.meetingCommand(tabId, 'task-report', SOURCE, '\uFEFF' + JSON.stringify(report))).ok, true)
  assert.deepEqual(await warnings(), [])
  const tasks = (await harness.request('desktop:get-state')).workflowTasks!
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0]!.outcome, 'ready')
  assert.equal(tasks[0]!.request, 'Fix token=[REDACTED]')
  assert.equal(tasks[0]!.repositoryPath,profile.path)
  assert.equal(tasks[0]!.question,'Review the rounding policy')
  assert.equal(tasks[0]!.artifacts?.[0]?.value,'https://github.com/owner/repo/pull/1')
  assert.equal(tasks[0]!.reports?.[0]?.validation[0]?.revision,'abc123')
  assert.equal((await harness.meetingCommand(tabId, 'task-report', SOURCE, JSON.stringify({...report,outcome:'completed'}))).ok, false)
  await harness.request('desktop:task-action', tasks[0]!.id, 'completed')
  assert.equal((await harness.request('desktop:get-state')).workflowTasks?.[0]?.outcome, 'completed')
}))

test('task tracking isolates failures by conversation and recovers on a new submission', async () => fixture(async (h, directory) => {
  const {profile} = configure(h, directory)
  const path = (id:string) => join(directory, 'session-state', id, 'events.jsonl')
  const line = (type:string, data:object) => JSON.stringify({type, data}) + '\n'
  profile.tabs = [{ title: 'First', lastSessionId: SOURCE }, { title: 'Second', lastSessionId: FORK }]
  for (const sessionId of [SOURCE, FORK]) {
    await mkdir(dirname(path(sessionId)), {recursive:true})
    await writeFile(path(sessionId), line('session.start', {sessionId, startTime:new Date().toISOString()}) + line('user.message', {}))
  }
  await h.restoreSaved()
  const state = () => h.request('desktop:get-state')
  const tabs = (await state()).tabs
  const a = tabs.find(t => t.lastSessionId === SOURCE)!.id, b = tabs.find(t => t.lastSessionId === FORK)!.id
  const dormant = tabs.find(t => t.status === 'dormant')
  assert.ok(dormant)
  await h.request('desktop:activate-tab', dormant.id)
  await h.request('desktop:restart-tab', dormant.id)
  for (const [tab, id, pid] of [[a, SOURCE, 7700], [b, FORK, 7800]] as const) {
    h.enableTasks(tab, 'private-banner/secret')
    h.configureBinding(tab, pid, [pid])
    await writeFile(join(dirname(path(id)), 'inuse.' + pid + '.lock'), '')
    await h.refreshRecords(tab)
  }
  assert.deepEqual((await state()).taskWarnings, [], 'malformed history is ignored')
  await appendFile(path(SOURCE), line('user.message', {parentToolCallId:'child'}) + line('future.event', {}))
  await h.refreshRecords(a)
  assert.deepEqual((await state()).taskWarnings, [])
  const submit = async (tab:string, id:string, content:string) => {
    await appendFile(path(id), line('user.message', {content, interactionId:content}))
    await h.refreshRecords(tab)
  }
  h.failNextTaskSave()
  await submit(a, SOURCE, 'private-request')
  assert.match((await state()).taskWarnings![0]!.message, /save/)
  await submit(b, FORK, 'second')
  assert.equal((await state()).workflowTasks![0]!.title, 'second')
  assert.equal((await state()).taskWarnings![0]!.tabId, a)
  await submit(a, SOURCE, 'retry')
  assert.equal((await state()).workflowTasks!.length, 2)
  assert.deepEqual((await state()).taskWarnings, [])
  await h.flushAppLog()
  const log = await readFile(join(directory, 'logs', 'app.log'), 'utf8')
  assert.match(log, /Task tracking: save \(Copilot CLI unknown\)/)
  assert.doesNotMatch(log, /private-request|private-banner|private-write-error/)
  h.setTemporaryReviewer(a)
  await assert.rejects(async () => h.request('desktop:task-create', a, 'hidden', false), /local Copilot/)
  assert.equal((await h.meetingCommand(a, 'task-status', SOURCE)).ok, false)
  assert.deepEqual((await state()).taskWarnings, [])
}))

test('task binding failures warn without disclosing diagnostics or surviving a session switch', async () => fixture(async (h,directory) => {
  const {profile} = configure(h,directory)
  profile.tabs = [{title:'Restored',lastSessionId:SOURCE}]
  const log = join(directory,'session-state',SOURCE,'events.jsonl')
  await mkdir(dirname(log),{recursive:true})
  await writeFile(log,JSON.stringify({type:'session.start',data:{sessionId:SOURCE,startTime:new Date().toISOString()}})+'\n')
  await h.restoreSaved()
  const tab = (await h.request('desktop:get-state')).activeTabId!
  h.enableTasks(tab,'1.0.128')
  h.configureBinding(tab, 7700, [])
  const result = await h.meetingCommand(tab,'task-status',SOURCE)
  assert.equal(result.ok,false)
  assert.doesNotMatch(result.message, /Diagnostics|ownership/)
  assert.match((await h.request('desktop:get-state')).taskWarnings![0]!.message, /verify/)
  await h.flushAppLog()
  const entries = await readFile(join(directory,'logs','app.log'),'utf8')
  assert.match(entries, /Task tracking: binding/)
  assert.doesNotMatch(entries, /Meeting request binding rejected|ownership/)
  h.updateSessionId(tab,FORK)
  assert.deepEqual((await h.request('desktop:get-state')).taskWarnings, [])
}))

test('manual task controls adopt without input and replace only at an idle empty prompt',async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory);profile.tabs=[{title:'Existing',lastSessionId:SOURCE}]
  const log=join(directory,'session-state',SOURCE,'events.jsonl');await mkdir(dirname(log),{recursive:true});await writeFile(log,JSON.stringify({type:'session.start',data:{sessionId:SOURCE,startTime:new Date().toISOString()}})+'\n')
  await h.restoreSaved();const tab=(await h.request('desktop:get-state')).activeTabId!,spawn=h.spawns[0]!
  h.configureBinding(tab,7700,[7700]);await h.refreshRecords(tab)
  await writeFile(join(dirname(log),'inuse.7700.lock'),'');await h.refreshRecords(tab)
  h.enableTasks(tab,false)
  h.workflowNotice('Review loop started for PR #42.')
  await h.request('desktop:task-create',tab,'Existing work',false)
  const created = await h.request('desktop:get-state')
  assert.equal(created.workflowError, null)
  assert.equal(created.workflowNotice, 'Review loop started for PR #42.')
  let tasks=(await h.request('desktop:get-state')).workflowTasks!;const old=tasks[0]!
  assert.equal(old.outcome,'unknown');assert.equal(spawn.written.length,0)
  await assert.rejects(async()=>h.request('desktop:task-create',tab,'Duplicate',false),/state changed/)
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n');await passTime(1600)
  await h.request('desktop:write-tab',tab,'unsubmitted draft')
  await assert.rejects(async()=>h.request('desktop:task-create',tab,'Another',true),/idle/)
  assert.equal((await h.request('desktop:get-state')).workflowTasks![0]!.id,old.id)
  await h.request('desktop:write-tab',tab,'\x03');await passTime(2100)
  await appendFile(log,JSON.stringify({type:'user.message',data:{content:'Old work',interactionId:'old'}})+'\n'+JSON.stringify({type:'assistant.turn_start',data:{turnId:'old'}})+'\n'+JSON.stringify({type:'assistant.message',data:{content:'Old work finished',toolRequests:[]}})+'\n'+JSON.stringify({type:'assistant.turn_end',data:{turnId:'old'}})+'\n');await h.refreshRecords(tab)
  const before=spawn.written.length
  await h.request('desktop:task-create',tab,'Another',true)
  tasks=(await h.request('desktop:get-state')).workflowTasks!;const next=tasks.find(task=>task.id!==old.id)!
  assert.equal(next.outcome,'unknown');assert.equal(tasks.find(task=>task.id===old.id)?.outcome,'cancelled')
  assert.equal(spawn.written.length,before,'task bookkeeping sends no input')
  await h.request('desktop:task-action',next.id,'blocked')
  assert.equal((await h.request('desktop:get-state')).workflowTasks!.find(task=>task.id===next.id)?.outcome,'blocked')
  await h.request('desktop:task-action',old.id,'delete')
  assert.equal((await h.request('desktop:get-state')).workflowTasks!.length,1)
  await assert.rejects(async()=>h.request('desktop:task-action',next.id,'delete'),/Only/)
}))

test('production task report notifications contain only a redacted title and app reason and baseline restored evidence',async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory);profile.tabs=[{title:'token=fixture-tab',lastSessionId:SOURCE}]
  const log=join(directory,'session-state',SOURCE,'events.jsonl');await mkdir(dirname(log),{recursive:true});await writeFile(log,JSON.stringify({type:'session.start',data:{sessionId:SOURCE,startTime:new Date().toISOString(),context:{cwd:directory}}})+'\n')
  await h.restoreSaved();const tab=(await h.request('desktop:get-state')).activeTabId!
  h.configureBinding(tab,7700,[7700]);await writeFile(join(dirname(log),'inuse.7700.lock'),'');await h.refreshRecords(tab);h.enableTasks(tab)
  const notices=h.captureWorkflowNotifications()
  await h.request('desktop:task-create',tab,'Tracked work',false)
  await appendFile(log,JSON.stringify({type:'user.message',data:{content:'New verified work',interactionId:'new-work'}})+'\n'+JSON.stringify({type:'assistant.turn_start',data:{turnId:'new-work'}})+'\n');await h.refreshRecords(tab)
  const binding=JSON.parse((await h.meetingCommand(tab,'task-status',SOURCE)).message)
  const report=await h.meetingCommand(tab,'task-report',SOURCE,JSON.stringify({...binding,outcome:'needs-input',summary:'Private summary',question:'Private question token=fixture-question',artifacts:[{kind:'url',label:'Private artifact',value:'https://example.com/?token=fixture-url'}]}))
  assert.equal(report.ok,true,report.message);h.flushWorkflowNotifications()
  assert.equal(notices.length,1)
  assert.match(notices[0]!.body,/token=\[REDACTED\].*Task needs input/)
  assert.doesNotMatch(JSON.stringify(notices),/fixture-(tab|question|url)|Private|example.com/)
  h.captureWorkflowNotifications()
  const task=(await h.request('desktop:get-state')).workflowTasks![0]!
  await h.request('desktop:task-action',task.id,'needs-input');h.flushWorkflowNotifications()
  assert.equal(notices.length,1,'a restored outcome and an unchanged manual outcome do not replay notices')
  await h.request('desktop:close-tab',tab)
  assert.equal((await h.request('desktop:get-state')).workflowTasks![0]!.resources?.session,'closed')
}))

test('assignment replacement refuses an unverifiable old worker while normal manual input remains available',async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory);profile.tabs=[{title:'Existing',lastSessionId:SOURCE}]
  const line=(type:string,data:object)=>JSON.stringify({type,data})+'\n',log=join(directory,'session-state',SOURCE,'events.jsonl')
  await mkdir(dirname(log),{recursive:true});await writeFile(log,line('session.start',{sessionId:SOURCE,startTime:new Date().toISOString(),context:{cwd:directory}}))
  await h.restoreSaved();const tab=(await h.request('desktop:get-state')).activeTabId!,spawn=h.spawns[0]!
  h.configureBinding(tab,7700,[7700]);await writeFile(join(dirname(log),'inuse.7700.lock'),'');await h.refreshRecords(tab);h.enableTasks(tab)
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await appendFile(log,line('user.message',{content:'Old work',interactionId:'old'})+line('assistant.turn_start',{turnId:'old'}));await h.refreshRecords(tab);await passTime(1600)
  const old=(await h.request('desktop:get-state')).workflowTasks![0]!
  h.makeBindingUnreadable(tab);await h.refreshRecords(tab)
  await assert.rejects(async()=>h.request('desktop:task-create',tab,'New task',true),/verified|idle/)
  assert.equal((await h.request('desktop:get-state')).workflowTasks![0]!.id,old.id)
  await h.request('desktop:write-tab',tab,'person draft');assert.equal(spawn.written.at(-1),'person draft')
}))

test('a production attention broadcast reads task history once even with notifications disabled',async()=>fixture(async(h,directory)=>{
  const {profile,capabilities}=configure(h,directory);h.createTestWindow()
  const tab=(await h.createMain()).activeTabId!;h.enableTasks(tab);h.seedWorkflowHistory(30)
  h.captureWorkflowNotifications()
  h.configure({...DEFAULT_DESKTOP_CONFIG,notifications:false,profiles:[profile],activeProfileId:profile.id},capabilities)
  assert.equal(h.workflowBroadcastReads(false),1,'the ordinary snapshot is the baseline read')
  assert.equal(h.workflowBroadcastReads(true),1,'attention shares that snapshot instead of decoding it again')
}))
