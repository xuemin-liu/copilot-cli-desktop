import assert from 'node:assert/strict'
import {
  appendFile,
  mkdir,
  writeFile,
} from 'node:fs/promises'
import {
  dirname,
  join,
} from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  DEFAULT_DESKTOP_CONFIG,
  type DesktopConfig,
  readDesktopConfig,
} from './desktop-config.js'
import {
  fixture,
  type Harness,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  passTime,
  pause,
  SOURCE,
  waitFor,
} from './main-lifecycle.helpers.suite.js'

// Keep going and scheduled prompts (docs/keep-going.md, docs/scheduled-prompts.md).
async function desktopSendSession(h:Harness,directory:string){
  const {profile}=configure(h,directory);profile.tabs=[{title:'Worker',lastSessionId:SOURCE}]
  const line=(type:string,data:object)=>JSON.stringify({type,data})+'\n'
  const log=join(directory,'session-state',SOURCE,'events.jsonl');await mkdir(dirname(log),{recursive:true})
  await writeFile(log,line('session.start',{sessionId:SOURCE,startTime:new Date().toISOString(),context:{cwd:directory}}))
  await h.restoreSaved();const tab=(await h.request('desktop:get-state')).activeTabId!,spawn=h.spawns[0]!
  h.configureBinding(tab,7700,[7700]);await writeFile(join(dirname(log),'inuse.7700.lock'),'');await h.refreshRecords(tab)
  h.enableTasks(tab)
  /** One recorded turn: the prompt as the CLI saw it, an optional tool, and the final answer. */
  const turn=async(id:string,prompt:string,answer:string,tool=false)=>{
    await appendFile(log,line('user.message',{content:prompt,interactionId:id})+line('assistant.turn_start',{turnId:id})
      +(tool?line('tool.execution_start',{toolCallId:`${id}-tool`,toolName:'bash'}):'')
      +line('assistant.message',{interactionId:id,phase:'final_answer',content:answer,toolRequests:[]})+line('assistant.turn_end',{turnId:id}))
    await h.refreshRecords(tab)
  }
  const ready=async()=>{spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n');await passTime(1600)}
  /** The pasted desktop text whose first line names `kind`, as it went to the terminal. */
  const typed=(kind:string):string[]=>spawn.written.filter(chunk=>chunk.startsWith(`\x1b[200~[Copilot CLI Desktop · ${kind} · `)).map(chunk=>chunk.slice(6,-6))
  return {tab,spawn,turn,ready,typed,log,line}
}
const promptLine=(text:string)=>text.split('\n')[0]

test('keep-going controls and handlers use the same session eligibility while scheduling remains available during a pause', async () => fixture(async (h, directory) => {
  const { tab } = await desktopSendSession(h, directory)
  const availability = async () => (await h.request('desktop:get-state')).desktopSendAvailability![tab]!
  const schedule = { text: 'Check the build', kind: 'once', at: Date.now() + 60_000 }
  assert.deepEqual(await availability(), { start: null, allowMore: null, schedule: null })

  h.enableTasks(tab, false)
  const blocked = await availability()
  assert.match(blocked.start!, /CLI version is unknown.*1\.0\.105/)
  assert.equal(blocked.schedule, blocked.start)
  await assert.rejects(async () => h.request('desktop:keep-going-set', tab, true), { message: blocked.start! })
  await assert.rejects(async () => h.request('desktop:schedule-create', tab, schedule), { message: blocked.schedule! })

  h.enableTasks(tab)
  await h.request('desktop:automation-pause', true)
  assert.deepEqual(await availability(), { start: 'Automatic work is paused.', allowMore: null, schedule: null })
  await assert.rejects(async () => h.request('desktop:keep-going-set', tab, true), { message: 'Automatic work is paused.' })
  await h.request('desktop:schedule-create', tab, schedule)
  assert.equal((await h.request('desktop:get-state')).schedules?.length, 1)
}))

test('keep going nudges a bound idle session with a nonce, continues after tool work, and stops on the done marker',async()=>fixture(async(h,directory)=>{
  const {tab,spawn,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Work through the list','Item one is done.');await ready()
  await h.request('desktop:keep-going-set',tab,true,{delaySeconds:20,budget:10})
  let loop=(await h.request('desktop:get-state')).keepGoing![0]!
  assert.equal(loop.state,'waiting');assert.ok(loop.dueAt!>Date.now()+15_000,'the first nudge waits its delay')
  h.desktopSendTick();assert.equal(typed('keep going').length,0,'nothing is typed before the delay')
  h.keepGoingDue(tab);h.desktopSendTick()
  await waitFor(()=>typed('keep going'),texts=>texts.length===1,'the first nudge is pasted')
  await waitFor(()=>spawn.written,written=>written.at(-1)==='\r','and submitted')
  const first=typed('keep going')[0]!
  assert.match(first,/^\[Copilot CLI Desktop · keep going · [0-9a-f]{12}\]\n/);assert.match(first,/KEEP-GOING: DONE/)
  let rows=(await h.request('desktop:get-state')).workflowDeliveries!.filter(d=>d.scope.startsWith('keep-going:'))
  assert.deepEqual(rows.map(d=>d.state),['submitted'])
  await turn('n1',first,'Item two is done.',true);await ready()
  loop=(await h.request('desktop:get-state')).keepGoing![0]!
  assert.equal(loop.state,'waiting');assert.equal(loop.used,1)
  rows=(await h.request('desktop:get-state')).workflowDeliveries!.filter(d=>d.scope.startsWith('keep-going:'))
  assert.deepEqual(rows.map(d=>d.state),['answered'])
  // The app ticks every second; a nudge that finds the prompt still settling backs off and is tried again.
  await waitFor(()=>{h.keepGoingDue(tab);h.desktopSendTick();return typed('keep going')},texts=>texts.length===2,'the second nudge is pasted')
  await pause(400)
  const second=typed('keep going')[1]!
  assert.notEqual(promptLine(second),promptLine(first),'each nudge has its own nonce')
  await turn('n2',second,'Everything on the list is finished.\nKEEP-GOING: DONE',true);await ready()
  loop=(await h.request('desktop:get-state')).keepGoing![0]!
  assert.equal(loop.state,'stopped');assert.equal(loop.stopReason,'marker');assert.equal(loop.needsAttention,true,'the person learns the list is finished')
  h.keepGoingDue(tab);h.desktopSendTick();await pause(400)
  assert.equal(typed('keep going').length,2,'a stopped loop never nudges again')
  assert.equal((await h.request('desktop:get-state')).workflowDeliveries!.filter(d=>d.scope.startsWith('keep-going:')).length,0,'its answered scope is retired')
}))

test('keep going stops for the person: typing turns it off, and a person prompt during a nudge takes it over',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Work through the list','Item one is done.');await ready()
  await h.request('desktop:keep-going-set',tab,true,{delaySeconds:20})
  await h.request('desktop:write-tab',tab,'x')
  let loop=(await h.request('desktop:get-state')).keepGoing![0]!
  assert.equal(loop.stopReason,'person-typed');assert.equal(loop.needsAttention,false)
  h.keepGoingDue(tab);h.desktopSendTick();await pause(400);assert.equal(typed('keep going').length,0)
  await h.request('desktop:write-tab',tab,'\x03');await passTime(2100)
  await h.request('desktop:keep-going-set',tab,true,{delaySeconds:20})
  h.keepGoingDue(tab);h.desktopSendTick()
  await waitFor(()=>typed('keep going'),texts=>texts.length===1,'the nudge is pasted')
  await pause(400)
  // The person's own prompt is what the session records and answers: the nudge is theirs to have replaced.
  await turn('p1','Actually, stop and summarise','Summary.')
  loop=(await h.request('desktop:get-state')).keepGoing![0]!
  assert.equal(loop.stopReason,'person-typed')
  const rows=(await h.request('desktop:get-state')).workflowDeliveries!.filter(d=>d.scope.startsWith('keep-going:'))
  assert.equal(rows.length,0,'the replaced nudge is discarded and its scope retired, not left uncertain')
}))

test('a keep-going nudge the session never records becomes uncertain and stops the loop for the person',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Work through the list','Item one is done.');await ready()
  await h.request('desktop:keep-going-set',tab,true,{delaySeconds:20})
  h.keepGoingDue(tab);h.desktopSendTick()
  await waitFor(()=>typed('keep going'),texts=>texts.length===1,'the nudge is pasted');await pause(400)
  h.expireDesktopSend(tab)
  const state=await h.request('desktop:get-state')
  const loop=state.keepGoing![0]!
  assert.equal(loop.stopReason,'lost');assert.equal(loop.needsAttention,true)
  assert.deepEqual(state.workflowDeliveries!.filter(d=>d.scope.startsWith('keep-going:')).map(d=>d.state),['uncertain'])
  await assert.rejects(async()=>h.request('desktop:delivery-action',state.workflowDeliveries!.find(d=>d.scope.startsWith('keep-going:'))!.id,'retry'),/Discard/)
}))

test('schedule limits save as a group and a failed write cannot affect a new prompt', async () => fixture(async (h, directory) => {
  const { tab } = await desktopSendSession(h, directory)
  const save = (scheduleLimits: unknown) => h.requestSettings('desktop-settings:update-preferences', { trayEnabled: false, scheduleLimits }) as Promise<DesktopConfig>
  const limits = { ...DEFAULT_DESKTOP_CONFIG.scheduleLimits, maxActive: 5, maxPerSession: 3, lateGraceMinutes: 4 }
  await assert.rejects(save({ maxActive: 5 }), /six schedule limits/)
  await assert.rejects(save({ ...limits, lateGraceMinutes: 5 }), /shorter/)
  await h.requestSettings('desktop-settings:update-preferences', { trayEnabled: false })
  await h.flushConfig()
  const state = () => h.request('desktop:get-state')
  let fail!: () => void
  const held = new Promise<void>(resolve => { fail = resolve })
  const writing = new Promise<void>(started => h.holdDesktopConfigWrite(config => config.scheduleLimits.maxActive === 50,
    async () => { await held; throw new Error('disk full') }, started))
  // Saving a reviewer list adds an async catalog step after the config write. The next
  // write can start before this first request returns to its caller.
  const first = h.requestSettings('desktop-settings:update-preferences', {
    scheduleLimits: limits, reviewerEntries: [{ id: 'reviewer', cli: 'claude' }],
  }) as Promise<DesktopConfig>
  const failed = assert.rejects(save(DEFAULT_DESKTOP_CONFIG.scheduleLimits), /disk full/)
  try {
    const [saved] = await Promise.all([first, writing])
    assert.deepEqual(saved.scheduleLimits, limits)
    assert.deepEqual((await readDesktopConfig(join(directory, 'desktop.json'))).scheduleLimits, limits)
    assert.deepEqual((await state()).scheduleLimits, limits)
    assert.deepEqual((await h.requestSettings('desktop-settings:get') as DesktopConfig).scheduleLimits, limits)
    await h.request('desktop:schedule-create', tab, { text: 'Later', kind: 'once', at: Date.now() + 60_000 })
  } finally { fail(); await failed }
  assert.deepEqual((await state()).scheduleLimits, limits)
  const id = (await state()).schedules![0]!.id
  const edit = await h.request('desktop:schedule-edit', tab, id) as import('./workflow-schedules.js').ScheduleEdit
  assert.equal(edit.lateGraceMinutes, 4)
  await h.requestSettings('desktop-settings:update-preferences', { notifications: false })
  assert.deepEqual((await readDesktopConfig(join(directory, 'desktop.json'))).scheduleLimits, limits)
}))

test('schedule limits preserve paused prompts through restart, edits and Send now over quota', async () => fixture(async (h, directory) => {
  const { tab, turn, ready, typed } = await desktopSendSession(h, directory)
  await turn('w1', 'Start', 'Started.')
  await ready()
  const create = (input: object) => h.request('desktop:schedule-create', tab, input)
  const state = () => h.request('desktop:get-state')
  await h.request('desktop:automation-pause', true)
  await h.requestSettings('desktop-settings:update-preferences', { trayEnabled: false, scheduleLimits: { ...DEFAULT_DESKTOP_CONFIG.scheduleLimits, lateGraceMinutes: 1 } })
  await create({ text: 'While paused', kind: 'once', at: Date.now() })
  const future = { text: 'Recurring', kind: 'every', at: Date.now() + 600_000, everyMinutes: 5 }
  await assert.rejects(async () => create({ ...future, everyMinutes: '5' }), /repeat interval/)
  await create(future)
  h.desktopSendTick()
  const [once, repeat] = (await state()).schedules!
  assert.equal(once!.pending?.hold, null)
  assert.deepEqual(typed('scheduled'), [])
  const limits = { ...DEFAULT_DESKTOP_CONFIG.scheduleLimits, maxActive: 1, maxPerSession: 1, minEveryMinutes: 10, lateGraceMinutes: 8 }
  await h.requestSettings('desktop-settings:update-preferences', { scheduleLimits: limits })
  await assert.rejects(async () => create({ ...future, everyMinutes: 10 }), /across Desktop/)
  const edit = await h.request('desktop:schedule-edit', tab, repeat!.id) as import('./workflow-schedules.js').ScheduleEdit
  await create({ ...future, editId: edit.id, revision: edit.revision, text: 'Updated' })
  const { DatabaseSync } = await import('node:sqlite')
  const db = new DatabaseSync(join(directory, 'workflow-schedules.sqlite'))
  try {
    db.prepare('UPDATE occurrences SET due_at=? WHERE id=?').run(Date.now() - 90_000, once!.pending!.id)
  } finally { db.close() }
  h.reopenSchedules()
  assert.equal((await state()).schedules![0]!.pending?.hold, 'missed', 'restart uses the original one-minute grace')
  await h.request('desktop:automation-pause', false)
  h.desktopSendTick()
  assert.deepEqual(typed('scheduled'), [])
  await h.request('desktop:schedule-occurrence', once!.pending!.id, 'send-now')
  h.desktopSendTick()
  h.desktopSendTick()
  await waitFor(() => typed('scheduled'), texts => texts.length === 1, 'one manual send over quota')
  await pause(400)
  h.desktopSendTick()
  assert.equal(typed('scheduled').length, 1)
  assert.equal((await state()).schedules![1]!.nextAt, future.at)
}))

test('a scheduled prompt is sent once at its time into the idle session and ends as sent',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Check the build token=fixture-secret',kind:'once',at:Date.now()})
  let schedule=(await h.request('desktop:get-state')).schedules![0]!
  assert.equal(schedule.state,'active');assert.doesNotMatch(JSON.stringify(schedule),/fixture-secret/)
  h.desktopSendTick();h.desktopSendTick()
  await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the scheduled prompt is pasted');await pause(400)
  const sent=typed('scheduled')[0]!
  assert.match(sent,/^\[Copilot CLI Desktop · scheduled · [0-9a-f]{12}\]\n/);assert.match(sent,/Check the build/)
  await turn('s1',sent,'The build is green.',true);await ready()
  schedule=(await h.request('desktop:get-state')).schedules![0]!
  assert.equal(schedule.state,'ended');assert.equal(schedule.endReason,'sent');assert.equal(schedule.sent,1)
  h.desktopSendTick();await pause(400);assert.equal(typed('scheduled').length,1,'a one-shot is sent once')
}))

test('a scheduled prompt for a closed session waits for the person in Needs you, who can discard it',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Nightly check',kind:'once',at:Date.now()})
  await h.request('desktop:close-tab',tab)
  h.desktopSendTick();h.desktopSendTick();await pause(200)
  const state=await h.request('desktop:get-state')
  assert.equal(state.schedules![0]!.pending?.hold,'target')
  const {workflowAttention}=await import('./workflow-attention.js')
  const items=workflowAttention(state.tabs,state.meetings??[],state.workflowTasks??[],[],state.workflowDeliveries??[],[],Date.now(),{keepGoing:state.keepGoing??[],schedules:state.schedules??[]})
  const item=items.find(candidate=>candidate.reasons.includes('Scheduled prompt not sent'))
  assert.ok(item,'the held prompt is listed');assert.deepEqual(item.held!.map(held=>held.preview),['Nightly check'])
  await h.request('desktop:schedule-occurrence',state.schedules![0]!.pending!.id,'discard')
  const after=(await h.request('desktop:get-state')).schedules![0]!
  assert.equal(after.pending,null);assert.equal(after.state,'ended');assert.equal(typed('scheduled').length,0)
}))

test('a repeating prompt ends on the done marker, saved before the journal acknowledges the answer',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Pull and rerun the failing tests',kind:'every',at:Date.now(),everyMinutes:30,end:{kind:'marker'}})
  const answers=h.watchJournalAnswers()
  h.desktopSendTick();h.desktopSendTick()
  await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the scheduled prompt is pasted');await pause(400)
  const sent=typed('scheduled')[0]!
  assert.match(sent,/KEEP-GOING: DONE/,'a marker-ended schedule asks for the marker')
  await turn('s1',sent,'All tests pass.\nKEEP-GOING: DONE',true);await ready()
  const schedule=(await h.request('desktop:get-state')).schedules![0]!
  assert.equal(schedule.state,'ended');assert.equal(schedule.endReason,'done')
  assert.deepEqual(answers,[['done']],'a crash after the journal write could not lose the marker')
}))

test('restarting the session ends keep going, and an unanswered nudge of the old process becomes uncertain',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Work through the list','Item one is done.');await ready()
  await h.request('desktop:keep-going-set',tab,true,{delaySeconds:20})
  h.keepGoingDue(tab);h.desktopSendTick()
  await waitFor(()=>typed('keep going'),texts=>texts.length===1,'the nudge is pasted');await pause(400)
  await h.request('desktop:restart-tab',tab)
  const state=await h.request('desktop:get-state')
  assert.equal(state.keepGoing![0]!.stopReason,'closed')
  assert.deepEqual(state.workflowDeliveries!.filter(d=>d.scope.startsWith('keep-going:')).map(d=>d.state),['uncertain'])
  h.keepGoingDue(tab);h.desktopSendTick();await pause(400)
  assert.equal(typed('keep going').length,1,'nothing is sent to the new process')
}))

test('a scheduled prompt the person typed over before Enter is discarded when the process restarts before its paste settles',async()=>fixture(async(h,directory)=>{
  const {tab,spawn,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Nightly check',kind:'once',at:Date.now()})
  h.deferTaskEnter()
  h.desktopSendTick();h.desktopSendTick()
  await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the scheduled prompt is pasted')
  await h.request('desktop:write-tab',tab,'x')
  await h.request('desktop:restart-tab',tab)
  h.flushTaskEnter();await pause(200)
  assert.ok(!spawn.written.includes('\r'),'Enter never went out')
  const state=await h.request('desktop:get-state')
  assert.deepEqual(state.workflowDeliveries!.filter(d=>d.scope.startsWith('schedule:')).map(d=>d.state),[],'no submitted row is left to block the conversation')
  assert.equal(state.schedules![0]!.state,'ended');assert.equal(state.schedules![0]!.endReason,'skipped')
}))

test('a scheduled prompt the session recorded counts even when its process ends before the answer',async()=>fixture(async(h,directory)=>{
  const {tab,ready,typed}=await desktopSendSession(h,directory)
  await appendFile(join(directory,'session-state',SOURCE,'events.jsonl'),JSON.stringify({type:'user.message',data:{content:'Start',interactionId:'w1'}})+'\n'+JSON.stringify({type:'assistant.turn_start',data:{turnId:'w1'}})+'\n'+JSON.stringify({type:'assistant.message',data:{interactionId:'w1',phase:'final_answer',content:'Started.',toolRequests:[]}})+'\n'+JSON.stringify({type:'assistant.turn_end',data:{turnId:'w1'}})+'\n')
  await h.refreshRecords(tab);await ready()
  await h.request('desktop:schedule-create',tab,{text:'Rerun the tests',kind:'every',at:Date.now(),everyMinutes:5,end:{kind:'count',count:1}})
  h.desktopSendTick();h.desktopSendTick()
  await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the scheduled prompt is pasted');await pause(400)
  // The CLI records the prompt, then the process restarts before any answer.
  await appendFile(join(directory,'session-state',SOURCE,'events.jsonl'),JSON.stringify({type:'user.message',data:{content:typed('scheduled')[0]!,interactionId:'s1'}})+'\n'+JSON.stringify({type:'assistant.turn_start',data:{turnId:'s1'}})+'\n')
  await h.refreshRecords(tab)
  assert.equal((await h.request('desktop:get-state')).schedules![0]!.sent,1,'counted when the session recorded it')
  await h.request('desktop:restart-tab',tab)
  const row=(await h.request('desktop:get-state')).workflowDeliveries!.find(d=>d.scope.startsWith('schedule:'))!
  assert.equal(row.state,'uncertain')
  await h.request('desktop:delivery-action',row.id,'discard')
  const schedule=(await h.request('desktop:get-state')).schedules![0]!
  assert.equal(schedule.state,'ended');assert.equal(schedule.endReason,'count')
}))

test('discarding a scheduled handoff counts a prompt the CLI recorded while Desktop was not reading its log',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Rerun the tests',kind:'every',at:Date.now(),everyMinutes:5,end:{kind:'count',count:1}})
  h.desktopSendTick();h.desktopSendTick()
  await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the scheduled prompt is pasted');await pause(400)
  // The CLI records the prompt, but the tab restarts before Desktop reads that record.
  await h.request('desktop:restart-tab',tab)
  await appendFile(join(directory,'session-state',SOURCE,'events.jsonl'),JSON.stringify({type:'user.message',data:{content:typed('scheduled')[0]!,interactionId:'s1'}})+'\n')
  assert.equal((await h.request('desktop:get-state')).schedules![0]!.sent,0,'Desktop missed the live record')
  const row=(await h.request('desktop:get-state')).workflowDeliveries!.find(d=>d.scope.startsWith('schedule:'))!
  assert.equal(row.state,'uncertain')
  await h.request('desktop:delivery-action',row.id,'discard')
  const schedule=(await h.request('desktop:get-state')).schedules![0]!
  assert.equal(schedule.sent,1);assert.equal(schedule.state,'ended');assert.equal(schedule.endReason,'count')
}))

test('Send now refuses a confirmation for a session other than the one it would send to, even the scheduled one',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Nightly check',kind:'once',at:Date.now()})
  const {DatabaseSync}=await import('node:sqlite')
  const db=new DatabaseSync(join(directory,'workflow-schedules.sqlite'))
  try{
    const original=(db.prepare('SELECT snapshot FROM schedules').get() as {snapshot:string}).snapshot
    // The session no longer matches the schedule: the prompt is held for the person.
    db.prepare('UPDATE schedules SET snapshot=?').run('0'.repeat(64))
    h.desktopSendTick();h.desktopSendTick();await pause(200)
    const pending=(await h.request('desktop:get-state')).schedules![0]!.pending!
    assert.equal(pending.hold,'target')
    const shown=await h.request('desktop:schedule-recipient',pending.id) as {change:string;token:string}
    assert.equal(shown.token,original,'the token names the session as it is now')
    // The schedule's recipient returns to the scheduled session; a confirmation for another one is still refused.
    db.prepare('UPDATE schedules SET snapshot=?').run(original)
    await assert.rejects(async()=>h.request('desktop:schedule-occurrence',pending.id,'send-now-here','f'.repeat(64)),/changed again/)
    assert.equal((await h.request('desktop:get-state')).schedules![0]!.pending?.hold,'target','the prompt stays held')
    await h.request('desktop:schedule-occurrence',pending.id,'send-now-here',original)
    h.desktopSendTick();h.desktopSendTick()
    await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the confirmed prompt is pasted')
  }finally{db.close()}
}))

test('a scheduled handoff whose schedule cannot be saved stays to be discarded again, and its recorded prompt still counts',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Rerun the tests',kind:'every',at:Date.now(),everyMinutes:5,end:{kind:'count',count:1}})
  h.desktopSendTick();h.desktopSendTick()
  await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the scheduled prompt is pasted');await pause(400)
  await h.request('desktop:restart-tab',tab)
  await appendFile(join(directory,'session-state',SOURCE,'events.jsonl'),JSON.stringify({type:'user.message',data:{content:typed('scheduled')[0]!,interactionId:'s1'}})+'\n')
  const row=(await h.request('desktop:get-state')).workflowDeliveries!.find(d=>d.scope.startsWith('schedule:'))!
  const {DatabaseSync}=await import('node:sqlite')
  const lock=new DatabaseSync(join(directory,'workflow-schedules.sqlite'))
  try{
    lock.exec('BEGIN IMMEDIATE')
    await assert.rejects(async()=>h.request('desktop:delivery-action',row.id,'discard'),/could not be updated/)
    lock.exec('ROLLBACK')
  }finally{lock.close()}
  const kept=(await h.request('desktop:get-state')).workflowDeliveries!.find(d=>d.id===row.id)!
  assert.equal(kept.state,'uncertain','the handoff is still there to discard')
  await h.request('desktop:delivery-action',row.id,'discard')
  const schedule=(await h.request('desktop:get-state')).schedules![0]!
  assert.equal(schedule.sent,1);assert.equal(schedule.state,'ended');assert.equal(schedule.endReason,'count')
}))

test('a temporary schedule edit lock leaves the editor retryable and unrelated prompts active', async () => fixture(async (h, directory) => {
  const { tab, turn, ready, typed } = await desktopSendSession(h, directory)
  await turn('w1', 'Start', 'Started.')
  await ready()
  const future = { text: 'Later', kind: 'once', at: Date.now() + 60_000 }
  await h.request('desktop:schedule-create', tab, future)
  const id = (await h.request('desktop:get-state')).schedules![0]!.id
  const edit = await h.request('desktop:schedule-edit', tab, id) as import('./workflow-schedules.js').ScheduleEdit
  const save = () => h.request('desktop:schedule-create', tab, { ...future, text: 'Updated', editId: id, revision: edit.revision })
  await h.request('desktop:schedule-create', tab, { text: 'Run now', kind: 'once', at: Date.now() })
  const { DatabaseSync } = await import('node:sqlite')
  const lock = new DatabaseSync(join(directory, 'workflow-schedules.sqlite'))
  try {
    lock.exec('BEGIN IMMEDIATE')
    await assert.rejects(async () => save(), /Try saving again/)
    lock.exec('ROLLBACK')
  } finally { lock.close() }
  assert.equal((await h.request('desktop:get-state')).schedules!.length, 2)
  await save()
  await passTime(2150)
  await waitFor(() => { h.desktopSendTick(); return typed('scheduled') }, texts => texts.length === 1, 'unrelated prompt retries after unlock')
  assert.match(typed('scheduled')[0]!, /Run now/)
}))

test('a failed schedule begin under a persistent write lock leaves no queued rows and retries without a duplicate paste',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:automation-pause',true)
  await h.request('desktop:schedule-create',tab,{text:'Nightly check',kind:'once',at:Date.now()})
  h.desktopSendTick()
  assert.equal((await h.request('desktop:get-state')).schedules![0]!.pending?.state,'minted')
  const {DatabaseSync}=await import('node:sqlite')
  const lock=new DatabaseSync(join(directory,'workflow-schedules.sqlite'))
  const journal=new DatabaseSync(join(directory,'workflow-deliveries.sqlite'))
  try{
    lock.exec('BEGIN IMMEDIATE')
    await h.request('desktop:automation-pause',false)
    h.desktopSendTick();await passTime(2_150)
    h.desktopSendTick();await pause(280)
    assert.deepEqual(journal.prepare('SELECT state FROM deliveries').all(),[],'repeated attempts do not accumulate cancelled rows')
    assert.deepEqual(typed('scheduled'),[])
    assert.equal((await h.request('desktop:get-state')).schedules![0]!.pending?.state,'minted')
    lock.exec('ROLLBACK')
    await waitFor(()=>{h.desktopSendTick();return typed('scheduled')},texts=>texts.length===1,'the unlocked schedule retries its single occurrence')
    await pause(400);h.desktopSendTick()
    assert.equal(typed('scheduled').length,1)
  }finally{journal.close();lock.close()}
}))

test('a refused journal begin with a locked schedule rollback stays visible and unblocks automatically',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Nightly check',kind:'once',at:Date.now()})
  const {DatabaseSync}=await import('node:sqlite')
  const lock=new DatabaseSync(join(directory,'workflow-schedules.sqlite'))
  try{
    h.refuseNextDesktopJournalBegin(()=>lock.exec('BEGIN IMMEDIATE'))
    h.desktopSendTick()
    const state=await waitFor(()=>h.request('desktop:get-state'),value=>value.workflowDeliveries!.some(d=>d.state==='queued'),'the recoverable queued handoff')
    assert.equal(state.schedules![0]!.pending?.state,'begun')
    assert.deepEqual(typed('scheduled'),[])
    lock.exec('ROLLBACK')
    await waitFor(()=>{h.desktopSendTick();return typed('scheduled')},texts=>texts.length===1,'unbegin and journal cleanup allow a fresh attempt')
    const recovered=await h.request('desktop:get-state')
    assert.deepEqual(recovered.workflowDeliveries!.filter(d=>d.scope.startsWith('schedule:')).map(d=>d.state),['submitted'])
  }finally{lock.close()}
}))

test('a locked target hold is retried without disabling scheduled prompts',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:automation-pause',true)
  await h.request('desktop:schedule-create',tab,{text:'Nightly check',kind:'once',at:Date.now()})
  h.desktopSendTick()
  const {DatabaseSync}=await import('node:sqlite')
  const lock=new DatabaseSync(join(directory,'workflow-schedules.sqlite'))
  try{
    lock.prepare('UPDATE schedules SET snapshot=?').run('0'.repeat(64))
    lock.exec('BEGIN IMMEDIATE')
    await h.request('desktop:automation-pause',false)
    h.desktopSendTick()
    assert.equal((await h.request('desktop:get-state')).schedules![0]!.pending?.hold,null)
    lock.exec('ROLLBACK')
    await waitFor(()=>{h.desktopSendTick();return h.request('desktop:get-state')},state=>state.schedules![0]!.pending?.hold==='target','the target hold retries after unlocking')
    assert.deepEqual(typed('scheduled'),[])
  }finally{lock.close()}
}))

for (const lockTakeover of [false,true]) test(`a recorded prompt survives a locked early count write${lockTakeover?' and takeover settlement':''}`,async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed,log,line}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Rerun the tests',kind:'every',at:Date.now(),everyMinutes:5,end:lockTakeover?{kind:'marker'}:{kind:'count',count:1}})
  h.desktopSendTick()
  await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the scheduled prompt is pasted');await pause(400)
  const {DatabaseSync}=await import('node:sqlite')
  const lock=new DatabaseSync(join(directory,'workflow-schedules.sqlite'))
  try{
    lock.exec('BEGIN IMMEDIATE')
    await appendFile(log,line('user.message',{content:typed('scheduled')[0]!,interactionId:'s1'})+line('assistant.turn_start',{turnId:'s1'}))
    await h.refreshRecords(tab)
    assert.equal((await h.request('desktop:get-state')).schedules![0]!.sent,0)
    if (!lockTakeover) lock.exec('ROLLBACK')
    await turn('person','My own request','My answer.\nKEEP-GOING: DONE')
    if (lockTakeover) {
      const state=await h.request('desktop:get-state')
      const row=state.workflowDeliveries!.find(d=>d.scope.startsWith('schedule:'))!
      assert.equal(row.state,'uncertain');assert.equal(state.schedules![0]!.sent,0)
      lock.exec('ROLLBACK')
      await h.request('desktop:delivery-action',row.id,'discard')
    }
    const state=await h.request('desktop:get-state')
    const schedule=state.schedules![0]!
    assert.equal(schedule.sent,1)
    assert.equal(schedule.state,lockTakeover?'active':'ended')
    assert.equal(schedule.endReason,lockTakeover?null:'count')
    assert.equal(state.workflowDeliveries!.some(d=>d.scope.startsWith('schedule:')),false)
  }finally{lock.close()}
}))

for (const outcome of ['legacy','subagent','abort','error'] as const) test(`a locked scheduled answer recovers the correct marker (${outcome})`,async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed,log,line}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Pull and rerun the failing tests',kind:'every',at:Date.now(),everyMinutes:30,end:{kind:'marker'}})
  h.desktopSendTick();h.desktopSendTick()
  await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the scheduled prompt is pasted');await pause(400)
  const {DatabaseSync}=await import('node:sqlite')
  const lock=new DatabaseSync(join(directory,'workflow-schedules.sqlite'))
  try{
    lock.exec('BEGIN IMMEDIATE')
    const answer={interactionId:'s1',content:'All tests pass.\nKEEP-GOING: DONE',toolRequests:[]}
    const rootMessage=line('assistant.message',outcome==='subagent'?{...answer,content:'More work remains.'}:answer)
    const subagent=JSON.stringify({type:'assistant.message',agentId:'child',data:{...answer,phase:'final_answer'}})+'\n'
    const end=outcome==='abort'?line('abort',{}):line('assistant.turn_end',{turnId:'s1'})
    const response=outcome==='error'
      ? line('assistant.message',{...answer,phase:'final_answer'})+line('tool.execution_start',{toolCallId:'tool'})+end+line('session.error',{message:'Model failed'})
      : rootMessage+(outcome==='subagent'?subagent:'')+end
    await appendFile(log,line('user.message',{content:typed('scheduled')[0]!,interactionId:'s1'})+line('assistant.turn_start',{turnId:'s1'})+response)
    await h.refreshRecords(tab)
    lock.exec('ROLLBACK')
  }finally{lock.close()}
  let state=await h.request('desktop:get-state')
  const row=state.workflowDeliveries!.find(d=>d.scope.startsWith('schedule:'))!
  assert.equal(row.state,'uncertain','the answer is not acknowledged before the schedule saved it')
  assert.equal(state.schedules![0]!.state,'active')
  await h.request('desktop:delivery-action',row.id,'discard')
  state=await h.request('desktop:get-state')
  assert.equal(state.schedules![0]!.sent,1)
  assert.equal(state.schedules![0]!.state,outcome==='legacy'?'ended':'active')
  assert.equal(state.schedules![0]!.endReason,outcome==='legacy'?'done':null)
}))

test('discarding a scheduled handoff that is still being answered is refused and leaves its schedule alone',async()=>fixture(async(h,directory)=>{
  const {tab,turn,ready,typed}=await desktopSendSession(h,directory)
  await turn('w1','Start','Started.');await ready()
  await h.request('desktop:schedule-create',tab,{text:'Nightly check',kind:'once',at:Date.now()})
  h.desktopSendTick();h.desktopSendTick()
  await waitFor(()=>typed('scheduled'),texts=>texts.length===1,'the scheduled prompt is pasted');await pause(400)
  const row=(await h.request('desktop:get-state')).workflowDeliveries!.find(d=>d.scope.startsWith('schedule:'))!
  assert.equal(row.state,'submitted')
  await assert.rejects(async()=>h.request('desktop:delivery-action',row.id,'discard'),/not waiting for a decision/)
  const schedule=(await h.request('desktop:get-state')).schedules![0]!
  assert.equal(schedule.state,'active');assert.equal(schedule.pending?.state,'begun')
}))
