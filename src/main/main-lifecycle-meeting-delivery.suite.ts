import assert from 'node:assert/strict'
import {
  appendFile,
  mkdir,
  readFile,
  rm,
  writeFile,
} from 'node:fs/promises'
import {
  dirname,
  join,
} from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  fixture,
  FORK,
} from './main-lifecycle.harness.suite.js'
import {
  configure,
  passTime,
  pause,
  SOURCE,
  waitFor,
} from './main-lifecycle.helpers.suite.js'

test('meeting material is retried before Copilot receives the queued post after a file error', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.tabs = [{ title: 'Host', lastSessionId: SOURCE }]
  const path = join(directory, 'session-state', SOURCE, 'events.jsonl')
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, JSON.stringify({ type: 'session.start', data: { sessionId: SOURCE, startTime: new Date().toISOString() } }) + '\n')
  await h.restoreSaved()
  const tab = (await h.request('desktop:get-state')).activeTabId!
  h.configureBinding(tab, 10, [10, 11])
  await h.refreshRecords(tab)
  const spawn = h.spawns[0]!
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await passTime(1600)
  h.meetingWriteTime(0)
  const post = join(directory, 'meetings', 'TEST', 'round-1', 'post.md')
  await mkdir(post, { recursive: true })
  assert.equal(await h.meetingWrite('TEST', post, 'private material'), true)
  h.queueMeetingDelivery(tab, 'post', 'queued reviewer message')
  await h.pumpMeetingDelivery()
  assert.match(h.meetingBlockReason(tab)!, /meeting file.*retry/)
  assert.doesNotMatch(h.meetingBlockReason(tab)!, /post\.md|private material/)
  assert.equal(spawn.written.some(text => text.includes('queued reviewer message')), false)
  await rm(post, { recursive: true })
  h.meetingWriteTime(1000)
  await h.pumpMeetingDelivery()
  assert.equal(await readFile(post, 'utf8'), 'private material')
  await h.pumpMeetingDelivery()
  assert.equal(spawn.written.filter(text => text.includes('queued reviewer message')).length, 1)
}))

test('a successful write to another meeting file cannot clear a failed snapshot/material write',async()=>fixture(async(h,directory)=>{
  configure(h,directory)
  const folder=join(directory,'meetings','K7QF'),blocked=join(folder,'post.md')
  await mkdir(blocked,{recursive:true})
  assert.equal(await h.meetingWrite('K7QF',blocked,'material'),true)
  assert.equal(await h.meetingWrite('K7QF',join(folder,'meeting.json'),'{}'),true)
  await rm(blocked,{recursive:true})
  assert.equal(await h.meetingWrite('K7QF',blocked,'material'),false)
}))
test('a native conversation switch before delayed Enter sends neither Enter nor cancellation to its replacement',async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory);profile.tabs=[{title:'A',lastSessionId:SOURCE}]
  const path=(id:string)=>join(directory,'session-state',id,'events.jsonl'),line=(type:string,data:object)=>JSON.stringify({type,data})+'\n'
  for(const id of [SOURCE,FORK]){await mkdir(dirname(path(id)),{recursive:true});await writeFile(path(id),line('session.start',{sessionId:id,startTime:new Date().toISOString()}))}
  await h.restoreSaved();const tab=(await h.request('desktop:get-state')).activeTabId!,spawn=h.spawns[0]!
  h.configureBinding(tab,7700,[7700]);await writeFile(join(dirname(path(SOURCE)),'inuse.7700.lock'),'');await h.refreshRecords(tab)
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n');await passTime(1600)
  h.deferTaskEnter();h.queueMeetingDelivery(tab,'post','Automatic work intended for A');await h.pumpMeetingDelivery()
  assert.ok(spawn.written.some(text=>text.includes('Automatic work intended for A')))
  const before=spawn.written.length
  await h.request('desktop:write-tab',tab,'held draft for A')
  await writeFile(join(dirname(path(FORK)),'inuse.7700.lock'),'')
  await appendFile(path(FORK),line('session.resume',{resumeTime:new Date().toISOString()})+line('user.message',{content:'Start a review meeting in B',interactionId:'person-in-B'}))
  const started=await h.meetingCommand(tab,'start',FORK)
  assert.equal(started.ok,true,started.message)
  assert.equal((await h.request('desktop:get-state')).tabs.find(t=>t.id===tab)?.lastSessionId,FORK)
  await h.request('desktop:write-tab',tab,'new B draft')
  h.flushTaskEnter()
  assert.deepEqual(spawn.written.slice(before),['new B draft'],'neither Ctrl+C, Enter nor A’s held keys reach B; B’s own draft is untouched')
  assert.equal((await h.request('desktop:get-state')).workflowDeliveries?.find(d=>d.sessionId===SOURCE)?.state,'uncertain')
}))

for(const unverifiedBeforeEnter of [false,true])test(`long meeting code proposals ${unverifiedBeforeEnter?'wait when their recipient becomes unverifiable':'reach the verified CLI unchanged'}`,async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory);profile.tabs=[{title:'Restored',lastSessionId:SOURCE}]
  const log=join(directory,'session-state',SOURCE,'events.jsonl');await mkdir(dirname(log),{recursive:true})
  await writeFile(log,JSON.stringify({type:'session.start',data:{sessionId:SOURCE,startTime:new Date().toISOString()}})+'\n')
  await h.restoreSaved();const tab=(await h.request('desktop:get-state')).activeTabId!,spawn=h.spawns[0]!
  h.configureBinding(tab,7700,[7700]);await h.refreshRecords(tab)
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n');await passTime(1600)
  const code='interface Login { user: string; password: string }\nconst API_KEY = process.env.SERVICE_KEY\nconst url = `${base}?token=${token}`\n'+'// ordinary review material\n'.repeat(500)
  assert.ok(code.length>12000)
  if(unverifiedBeforeEnter)h.deferTaskEnter()
  h.queueMeetingDelivery(tab,'post',code);await h.pumpMeetingDelivery()
  assert.ok(spawn.written.includes('\x1b[200~'+code+'\x1b[201~'),'review material is neither redacted nor truncated')
  const state=await h.request('desktop:get-state')
  assert.equal(state.workflowDeliveryError,null)
  assert.equal(state.workflowDeliveries?.[0]?.state,'submitted')
  assert.ok(!JSON.stringify(state.workflowDeliveries).includes('interface Login'),'the journal does not duplicate executable material')
  if(unverifiedBeforeEnter){
    h.makeBindingUnreadable(tab);await h.refreshRecords(tab);h.flushTaskEnter()
    assert.ok(!spawn.written.includes('\r'),'automatic meeting Enter waits for a verified recipient')
    assert.equal((await h.request('desktop:get-state')).workflowDeliveries?.[0]?.state,'uncertain')
  }else{await pause(350);assert.equal(spawn.written.at(-1),'\r')}
}))

test('legacy handoff reconciliation reaches the renderer while the CLI stays silent',async()=>fixture(async(h,directory)=>{
  configure(h,directory);h.createTestWindow();const tab=(await h.createMain()).activeTabId!,spawn=h.spawns[0]!
  const before=h.windowFor().messages.length
  h.queueLegacyMeeting(tab);await h.pumpMeetingDelivery()
  const updates=h.windowFor().messages.slice(before).filter(m=>m.channel==='desktop:state-changed')
  assert.ok(updates.some(m=>m.payload.workflowDeliveries?.some((d:{state:string})=>d.state==='uncertain')),'recovery is visible without a PTY activity event or reload')
  assert.deepEqual(spawn.written,[],'legacy prompts wait for a person')
}))
test('a rejected meeting intake leaves other destinations and person recovery controls available',async()=>fixture(async(h,directory)=>{
  configure(h,directory);h.createTestWindow()
  const first=(await h.createMain()).activeTabId!,second=(await h.createMain()).activeTabId!,spawn=h.spawns[1]!
  h.queueRejectedMeeting(first);await h.pumpMeetingDelivery()
  assert.match((await h.request('desktop:get-state')).workflowDeliveryError!,/1 meeting handoff/)
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n');await passTime(1600)
  h.queueMeetingDelivery(second,'post','Valid other destination');await h.pumpMeetingDelivery()
  assert.ok(spawn.written.some(text=>text.includes('Valid other destination')))
  h.interruptOwnedTurn(first,true)
  const item=(await h.request('desktop:get-state')).workflowDeliveries?.find(d=>d.source==='github/interrupt')
  assert.equal(item?.state,'uncertain')
  await h.request('desktop:delivery-action',item!.id,'discard')
  assert.equal((await h.request('desktop:get-state')).workflowDeliveries?.find(d=>d.id===item!.id)?.state,'cancelled')
}))

for(const foreign of [false,true])test(`automatic interruption ${foreign?'does not type into a newly bound conversation':'stops the verified original recipient'}`,async()=>fixture(async(h,directory)=>{
  configure(h,directory);const tab=(await h.createMain()).activeTabId!,spawn=h.spawns[0]!
  h.interruptOwnedTurn(tab,foreign)
  assert.deepEqual(spawn.written,foreign?[]:['\x03'])
  assert.equal((await h.request('desktop:get-state')).workflowDeliveries?.[0]?.state,'uncertain')
}))

test('desktop input keeps delayed cancellation with its original native conversation',async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory);profile.tabs=[{title:'A',lastSessionId:SOURCE}]
  const path=(id:string)=>join(directory,'session-state',id,'events.jsonl'),line=(type:string,data:object)=>JSON.stringify({type,data})+'\n'
  for(const id of [SOURCE,FORK]){await mkdir(dirname(path(id)),{recursive:true});await writeFile(path(id),line('session.start',{sessionId:id,startTime:new Date().toISOString()}))}
  await h.restoreSaved();const tab=(await h.request('desktop:get-state')).activeTabId!,spawn=h.spawns[0]!
  h.configureBinding(tab,7700,[7700]);await writeFile(join(dirname(path(SOURCE)),'inuse.7700.lock'),'');await h.refreshRecords(tab)
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n');await passTime(1600)
  let authorized=true
  h.deferTaskEnter();assert.equal(h.automaticPaste(tab,()=>authorized).result,'sent')
  const before=spawn.written.length
  await h.request('desktop:write-tab',tab,'held draft for A')
  await writeFile(join(dirname(path(FORK)),'inuse.7700.lock'),'')
  await appendFile(path(FORK),line('session.resume',{resumeTime:new Date().toISOString()})+line('user.message',{content:'Start a review meeting in B',interactionId:'person-in-B'}))
  const started=await h.meetingCommand(tab,'start',FORK)
  assert.equal(started.ok,true,started.message)
  assert.equal((await h.request('desktop:get-state')).tabs.find(t=>t.id===tab)?.lastSessionId,FORK)
  authorized=false;await h.request('desktop:write-tab',tab,'new B draft');h.flushTaskEnter()
  assert.deepEqual(spawn.written.slice(before),['new B draft'],'old Enter, Ctrl+C and held keys never reach B')
}))

test('follow-up readiness checks actual drafts and unresolved receipts before source refresh',async()=>fixture(async(h,directory)=>{
  configure(h,directory);const tab=(await h.createMain()).activeTabId!,spawn=h.spawns[0]!
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n');await passTime(1600)
  assert.equal(h.followupReadyFor(tab),true)
  await h.request('desktop:write-tab',tab,'draft');assert.equal(h.followupReadyFor(tab),false)
  await h.request('desktop:write-tab',tab,'\x03');await passTime(2100);assert.equal(h.followupReadyFor(tab),true)
  h.corruptHandoff(tab,false);assert.equal(h.followupReadyFor(tab),false)
}))

test('unverifiable binding without an identity change preserves manual task submission and held keys',async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory);profile.tabs=[{title:'A',lastSessionId:SOURCE}]
  const log=join(directory,'session-state',SOURCE,'events.jsonl');await mkdir(dirname(log),{recursive:true});await writeFile(log,JSON.stringify({type:'session.start',data:{sessionId:SOURCE,startTime:new Date().toISOString()}})+'\n')
  await h.restoreSaved();const tab=(await h.request('desktop:get-state')).activeTabId!,spawn=h.spawns[0]!
  h.configureBinding(tab,7700,[7700]);h.makeBindingUnreadable(tab);await h.refreshRecords(tab)
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n');await passTime(1600)
  h.deferTaskEnter();assert.equal(h.composedPaste(tab).result,'sent');await h.request('desktop:write-tab',tab,'typed during the hold');h.flushTaskEnter()
  assert.deepEqual(spawn.written.slice(-2),['\r','typed during the hold'])
  assert.equal((await h.request('desktop:get-state')).workflowError,null)
}))
for(const kind of ['post','add-dir'] as const)test(`a journal decode failure blocks automatic meeting ${kind} without blocking manual input`,async()=>fixture(async(h,directory)=>{
  const {profile}=configure(h,directory);profile.tabs=[{title:'A',lastSessionId:SOURCE}]
  const log=join(directory,'session-state',SOURCE,'events.jsonl');await mkdir(dirname(log),{recursive:true});await writeFile(log,JSON.stringify({type:'session.start',data:{sessionId:SOURCE,startTime:new Date().toISOString()}})+'\n')
  await h.restoreSaved();const tab=(await h.request('desktop:get-state')).activeTabId!,spawn=h.spawns[0]!
  h.configureBinding(tab,7700,[7700]);await h.refreshRecords(tab)
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n');await passTime(1600)
  h.corruptHandoff(tab);h.queueMeetingDelivery(tab,kind);await h.pumpMeetingDelivery();await pause(350)
  assert.deepEqual(spawn.written,[],'an empty fallback is not proof of an empty journal')
  assert.match((await h.request('desktop:get-state')).workflowDeliveryError!,/unavailable/)
  await h.request('desktop:write-tab',tab,'manual input');assert.equal(spawn.written.at(-1),'manual input')
}))

test('retrying an uncertain meeting digest from Handoffs re-enqueues and delivers it after an aborted send', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  const writeSession = async (id: string, events = ''): Promise<void> => {
    await mkdir(dirname(sessionPath(id)), { recursive: true })
    await writeFile(sessionPath(id), line('session.start', { sessionId: id, startTime: new Date().toISOString() }) + events)
  }

  const host = await h.createMain()
  const hostId = host.activeTabId!
  const hostSessionId = host.tabs.find(tab => tab.id === hostId)!.lastSessionId!
  const hostSpawn = h.spawns[0]!
  await writeSession(hostSessionId, line('user.message', { content: 'Start a review meeting', interactionId: 'host-start' }))
  await writeFile(join(dirname(sessionPath(hostSessionId)), 'inuse.7700.lock'), '')
  h.configureBinding(hostId, 7700, [7700])
  await h.refreshRecords(hostId)
  assert.equal((await h.meetingCommand(hostId, 'start', hostSessionId, 'Initial plan')).ok, true)
  const meetingId = (await h.request('desktop:get-state')).meetings![0]!.id
  await appendFile(sessionPath(hostSessionId),
    line('assistant.turn_start', { turnId: 'host-1' }) +
    line('assistant.message', { interactionId: 'host-start', phase: 'final_answer', content: `Meeting ${meetingId} is open.` }) +
    line('assistant.turn_end', { turnId: 'host-1' }))
  await h.refreshRecords(hostId)
  hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await passTime(1600)
  // Let the host's /add-dir setup command settle (200 ms Enter + 2 s quiet window).
  await h.pumpMeetingDelivery()
  await passTime(2300)

  const reviewer = await h.request('desktop:create-tab', 'new', profile.id)
  const reviewerId = reviewer.activeTabId!
  const reviewerSessionId = reviewer.tabs.find(tab => tab.id === reviewerId)!.lastSessionId!
  const reviewerSpawn = h.spawns[1]!
  await writeSession(reviewerSessionId, line('user.message', { content: `join meeting ${meetingId}`, interactionId: 'rev-join' }))
  await writeFile(join(dirname(sessionPath(reviewerSessionId)), 'inuse.7701.lock'), '')
  h.configureBinding(reviewerId, 7701, [7701])
  await h.refreshRecords(reviewerId)
  assert.equal((await h.meetingCommand(reviewerId, 'join', reviewerSessionId)).ok, true)
  await appendFile(sessionPath(reviewerSessionId),
    line('assistant.turn_start', { turnId: 'rev-join-1' }) +
    line('assistant.message', { interactionId: 'rev-join', phase: 'final_answer', content: 'Joined.' }) +
    line('assistant.turn_end', { turnId: 'rev-join-1' }))
  await h.refreshRecords(reviewerId)
  reviewerSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await passTime(1600)
  await h.pumpMeetingDelivery()
  await passTime(2300)
  await h.pumpMeetingDelivery()
  await pause(350)
  assert.ok(reviewerSpawn.written.some(chunk => chunk.includes('Initial plan')), 'reviewer received round 1 post')
  // Defer Enter before the reviewer finishes so the automatic pump of the host digest pauses before Enter.
  h.deferTaskEnter()
  const beforeAttempt = hostSpawn.written.length
  await appendFile(sessionPath(reviewerSessionId),
    line('user.message', { content: `[meeting ${meetingId} · round 1 · from the desktop]\nReview`, interactionId: 'rev-r1' }) +
    line('assistant.turn_start', { turnId: 'rev-r1' }) +
    line('assistant.message', { interactionId: 'rev-r1', phase: 'final_answer', content: 'Four agreed findings.' }) +
    line('assistant.turn_end', { turnId: 'rev-r1' }))
  await h.refreshRecords(reviewerId)
  assert.equal((await h.request('desktop:get-state')).meetings![0]!.stage, 'host', 'meeting moved to host stage')

  // First attempt to deliver the round-1 digest to the host aborts before Enter, leaving it uncertain.
  await h.pumpMeetingDelivery()
  assert.ok(hostSpawn.written.slice(beforeAttempt).some(chunk => chunk.includes('Four agreed findings.')))
  h.makeBindingUnreadable(hostId)
  await h.refreshRecords(hostId)
  h.flushTaskEnter()
  const uncertain = (await h.request('desktop:get-state')).workflowDeliveries?.find(d => d.scope === `meeting/${meetingId}` && d.sessionId === hostSessionId)
  assert.equal(uncertain?.state, 'uncertain')

  // Restoring the host binding and clicking Send again in Handoffs must re-enqueue and deliver the digest.
  h.configureBinding(hostId, 7700, [7700])
  await h.refreshRecords(hostId)
  hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await passTime(2100)
  const beforeRetry = hostSpawn.written.length
  await h.request('desktop:delivery-action', uncertain!.id, 'retry')
  await h.pumpMeetingDelivery()
  assert.ok(hostSpawn.written.slice(beforeRetry).some(chunk => chunk.includes('Four agreed findings.')), 'Send again re-enqueues and pastes the digest')
  h.flushTaskEnter()
  assert.equal((await h.request('desktop:get-state')).workflowDeliveries?.find(d => d.id === uncertain!.id)?.state, 'submitted')
}))

test('host manually proposing to close after an uncertain digest clears the block so the closing vote result reaches the host', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  const writeSession = async (id: string, events = ''): Promise<void> => {
    await mkdir(dirname(sessionPath(id)), { recursive: true })
    await writeFile(sessionPath(id), line('session.start', { sessionId: id, startTime: new Date().toISOString() }) + events)
  }

  const host = await h.createMain()
  const hostId = host.activeTabId!
  const hostSessionId = host.tabs.find(tab => tab.id === hostId)!.lastSessionId!
  const hostSpawn = h.spawns[0]!
  await writeSession(hostSessionId, line('user.message', { content: 'Start a review meeting', interactionId: 'host-start' }))
  await writeFile(join(dirname(sessionPath(hostSessionId)), 'inuse.7700.lock'), '')
  h.configureBinding(hostId, 7700, [7700])
  await h.refreshRecords(hostId)
  assert.equal((await h.meetingCommand(hostId, 'start', hostSessionId, 'Initial plan')).ok, true)
  const meetingId = (await h.request('desktop:get-state')).meetings![0]!.id
  await appendFile(sessionPath(hostSessionId),
    line('assistant.turn_start', { turnId: 'host-1' }) +
    line('assistant.message', { interactionId: 'host-start', phase: 'final_answer', content: `Meeting ${meetingId} is open.` }) +
    line('assistant.turn_end', { turnId: 'host-1' }))
  await h.refreshRecords(hostId)
  hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await passTime(1600)
  await h.pumpMeetingDelivery()
  await passTime(2300)

  const reviewer = await h.request('desktop:create-tab', 'new', profile.id)
  const reviewerId = reviewer.activeTabId!
  const reviewerSessionId = reviewer.tabs.find(tab => tab.id === reviewerId)!.lastSessionId!
  const reviewerSpawn = h.spawns[1]!
  await writeSession(reviewerSessionId, line('user.message', { content: `join meeting ${meetingId}`, interactionId: 'rev-join' }))
  await writeFile(join(dirname(sessionPath(reviewerSessionId)), 'inuse.7701.lock'), '')
  h.configureBinding(reviewerId, 7701, [7701])
  await h.refreshRecords(reviewerId)
  assert.equal((await h.meetingCommand(reviewerId, 'join', reviewerSessionId)).ok, true)
  await appendFile(sessionPath(reviewerSessionId),
    line('assistant.turn_start', { turnId: 'rev-join-1' }) +
    line('assistant.message', { interactionId: 'rev-join', phase: 'final_answer', content: 'Joined.' }) +
    line('assistant.turn_end', { turnId: 'rev-join-1' }))
  await h.refreshRecords(reviewerId)
  reviewerSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await passTime(1600)
  await h.pumpMeetingDelivery()
  await passTime(2300)
  await h.pumpMeetingDelivery()
  await pause(350)
  assert.ok(reviewerSpawn.written.some(chunk => chunk.includes('Initial plan')), 'reviewer received round 1 post')
  h.deferTaskEnter()
  await appendFile(sessionPath(reviewerSessionId),
    line('user.message', { content: `[meeting ${meetingId} · round 1 · from the desktop]\nReview`, interactionId: 'rev-r1' }) +
    line('assistant.turn_start', { turnId: 'rev-r1' }) +
    line('assistant.message', { interactionId: 'rev-r1', phase: 'final_answer', content: 'Four agreed findings.' }) +
    line('assistant.turn_end', { turnId: 'rev-r1' }))
  await h.refreshRecords(reviewerId)
  assert.equal((await h.request('desktop:get-state')).meetings![0]!.stage, 'host', 'meeting moved to host stage')

  // Round-1 digest fails to reach host and becomes uncertain.
  await h.pumpMeetingDelivery()
  h.makeBindingUnreadable(hostId)
  await h.refreshRecords(hostId)
  h.flushTaskEnter()
  const stale = (await h.request('desktop:get-state')).workflowDeliveries?.find(d => d.scope === `meeting/${meetingId}` && d.sessionId === hostSessionId)
  assert.equal(stale?.state, 'uncertain')

  // Host manually retrieves the reply and sends the four agreed findings for a closing vote.
  h.configureBinding(hostId, 7700, [7700])
  await h.refreshRecords(hostId)
  assert.equal((await h.meetingCommand(hostId, 'propose-close', hostSessionId, 'Four agreed findings')).ok, true)
  assert.equal((await h.request('desktop:get-state')).workflowDeliveries?.find(d => d.id === stale!.id)?.state, 'cancelled', 'resolved round-1 digest stops blocking the host')

  // Reviewer votes AGREE on round 2; the closing agreed message must reach the host tab automatically.
  await passTime(2100)
  await h.pumpMeetingDelivery()
  h.flushTaskEnter()
  const beforeClose = hostSpawn.written.length
  await appendFile(sessionPath(reviewerSessionId),
    line('user.message', { content: `[meeting ${meetingId} · round 2 · vote · from the desktop]\nVote`, interactionId: 'rev-r2' }) +
    line('assistant.turn_start', { turnId: 'rev-r2' }) +
    line('assistant.message', { interactionId: 'rev-r2', phase: 'final_answer', content: 'AGREE' }) +
    line('assistant.turn_end', { turnId: 'rev-r2' }))
  await h.refreshRecords(reviewerId)

  hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await passTime(2100)
  await h.pumpMeetingDelivery()
  assert.ok(hostSpawn.written.slice(beforeClose).some(chunk => chunk.includes('All 1 reviewers agreed.')), 'closing vote result reaches the host automatically')
  h.flushTaskEnter()
}))

for (const [label, request, outcome] of [
  ['Desktop approval starts one follow-up from the original meeting\'s agreed close',
    'Start a hidden-reviewer meeting to review the plan. After the meeting agrees, implement and test the change, then start a separate hidden-reviewer meeting for the uncommitted patch.', 'approved'],
  ['a meeting agenda request supplies no authority to start a follow-up',
    'Start a plan review meeting. Then open a separate meeting agenda for the patch.', 'declined'],
  ['an old follow-up request cannot borrow authority from a new person turn',
    'Start a plan review meeting. I already have a design review meeting scheduled for Friday. Once that meeting agrees, start a separate review meeting for the patch.', 'superseded'],
  ['a disconnected helper cannot start a follow-up even if the dialog returns approval',
    "Start a plan review meeting. After the first meeting agrees, start a separate review meeting for the patch during tomorrow's release window.", 'disconnected'],
  ['a verified conversation switch can start a meeting after declining a follow-up',
    'Start a plan review meeting, then ask me to confirm the patch review after the plan agrees.', 'switched'],
] as const) {
  test(label, async () => fixture(async (h, directory) => {
    const checkout = join(directory, 'Workspace  for follow-up')
    await mkdir(checkout)
    const { profile } = configure(h, checkout)
    h.createTestWindow()
    profile.defaultResumeMode = 'new'
    const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
    const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
    const writeSession = async (id: string, events = ''): Promise<void> => {
      await mkdir(dirname(sessionPath(id)), { recursive: true })
      await writeFile(sessionPath(id), line('session.start', { sessionId: id, startTime: new Date().toISOString() }) + events)
    }

    const host = await h.createMain()
    const hostId = host.activeTabId!
    const hostSessionId = host.tabs.find(tab => tab.id === hostId)!.lastSessionId!
    const hostSpawn = h.spawns[0]!
    await writeSession(hostSessionId, line('user.message', { content: request, interactionId: 'host-start' }))
    await writeFile(join(dirname(sessionPath(hostSessionId)), 'inuse.7700.lock'), '')
    h.configureBinding(hostId, 7700, [7700])
    await h.refreshRecords(hostId)
    // A scheduled pump can deliver before the command returns or retry after an explicit pump.
    // Start watching before each trigger and only reply once that particular message was submitted.
    const waitForSubmission = async (
      written: string[], from: number, label: string, matches: (chunk: string) => boolean, enter: 'timer' | 'deferred',
    ): Promise<string> => {
      const { index } = await waitFor(() => ({
        index: written.findIndex((chunk, i) => i >= from && matches(chunk)),
        count: written.length,
      }), ({ index, count }) => index >= 0 && (enter === 'deferred' || count > index + 1), label)
      if (enter === 'deferred') {
        assert.equal(written.length, index + 1, `${label} waits for Enter`)
        h.flushTaskEnter()
        assert.deepEqual(written.slice(index + 1), ['\r'], `${label} gets one Enter`)
      } else {
        assert.equal(written[index + 1], '\r', `${label} gets its own Enter`)
      }
      return written[index]!
    }
    const addDir = (chunk: string) => chunk.startsWith('/add-dir ')

    const beforeStart = hostSpawn.written.length
    assert.equal((await h.meetingCommand(hostId, 'start', hostSessionId, 'Initial plan')).ok, true)
    const meetingId = (await h.request('desktop:get-state')).meetings![0]!.id
    const paste = (phase: string, body: string) => (chunk: string) =>
      chunk.startsWith(`\x1b[200~[meeting ${meetingId} · ${phase} · from the desktop]\n`) &&
      chunk.includes(body) && chunk.endsWith('\x1b[201~')
    await appendFile(sessionPath(hostSessionId),
      line('assistant.turn_start', { turnId: 'host-1' }) +
      line('assistant.message', { interactionId: 'host-start', phase: 'final_answer', content: `Meeting ${meetingId} is open.` }) +
      line('assistant.turn_end', { turnId: 'host-1' }))
    await h.refreshRecords(hostId)
    hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
    await passTime(1600)
    await h.pumpMeetingDelivery()
    // Quiet time starts at the command's Enter, even when its timer ran late.
    await waitForSubmission(hostSpawn.written, beforeStart, 'host /add-dir', addDir, 'timer')
    await passTime(2300)

    const reviewer = await h.request('desktop:create-tab', 'new', profile.id)
    const reviewerId = reviewer.activeTabId!
    const reviewerSessionId = reviewer.tabs.find(tab => tab.id === reviewerId)!.lastSessionId!
    const reviewerSpawn = h.spawns[1]!
    await writeSession(reviewerSessionId, line('user.message', { content: `join meeting ${meetingId}`, interactionId: 'rev-join' }))
    await writeFile(join(dirname(sessionPath(reviewerSessionId)), 'inuse.7701.lock'), '')
    h.configureBinding(reviewerId, 7701, [7701])
    await h.refreshRecords(reviewerId)
    const beforeJoin = reviewerSpawn.written.length
    assert.equal((await h.meetingCommand(reviewerId, 'join', reviewerSessionId)).ok, true)
    await appendFile(sessionPath(reviewerSessionId),
      line('assistant.turn_start', { turnId: 'rev-join-1' }) +
      line('assistant.message', { interactionId: 'rev-join', phase: 'final_answer', content: 'Joined.' }) +
      line('assistant.turn_end', { turnId: 'rev-join-1' }))
    await h.refreshRecords(reviewerId)
    reviewerSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
    await passTime(1600)
    await h.pumpMeetingDelivery()
    await waitForSubmission(reviewerSpawn.written, beforeJoin, 'reviewer /add-dir', addDir, 'timer')
    await passTime(2300)
    await h.pumpMeetingDelivery()
    await waitForSubmission(reviewerSpawn.written, beforeJoin, 'reviewer receives the post',
      paste('round 1', 'Initial plan'), 'timer')
    h.deferTaskEnter()

    const beforeDigest = hostSpawn.written.length
    await appendFile(sessionPath(reviewerSessionId),
      line('user.message', { content: `[meeting ${meetingId} · round 1 · from the desktop]\nReview`, interactionId: 'rev-r1' }) +
      line('assistant.turn_start', { turnId: 'rev-r1' }) +
      line('assistant.message', { interactionId: 'rev-r1', phase: 'final_answer', content: 'Looks right.' }) +
      line('assistant.turn_end', { turnId: 'rev-r1' }))
    await h.refreshRecords(reviewerId)

    // The round-1 digest reaches the host, which answers it by proposing to close. (A monitor reset on the way, as in the
    // closing-vote test above, would rightly clear the grant.)
    hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
    await passTime(2100)
    await h.pumpMeetingDelivery()
    await waitForSubmission(hostSpawn.written, beforeDigest, 'the digest reaches the host',
      paste('round 1 · replies', 'Looks right.'), 'deferred')
    await appendFile(sessionPath(hostSessionId),
      line('user.message', { content: `[meeting ${meetingId} · round 1 · replies · from the desktop]\nLooks right.`, interactionId: 'host-digest' }) +
      line('assistant.turn_start', { turnId: 'host-digest' }))
    await h.refreshRecords(hostId)
    const beforeVote = reviewerSpawn.written.length
    assert.equal((await h.meetingCommand(hostId, 'propose-close', hostSessionId, 'Agreed plan')).ok, true)
    await appendFile(sessionPath(hostSessionId),
      line('assistant.message', { interactionId: 'host-digest', phase: 'final_answer', content: 'Proposed to close.' }) +
      line('assistant.turn_end', { turnId: 'host-digest' }))
    await h.refreshRecords(hostId)

    await passTime(2100)
    await h.pumpMeetingDelivery()
    await waitForSubmission(reviewerSpawn.written, beforeVote, 'reviewer receives the vote',
      paste('round 2 · vote', 'Agreed plan'), 'deferred')

    const beforeClose = hostSpawn.written.length
    await appendFile(sessionPath(reviewerSessionId),
      line('user.message', { content: `[meeting ${meetingId} · round 2 · vote · from the desktop]\nVote`, interactionId: 'rev-r2' }) +
      line('assistant.turn_start', { turnId: 'rev-r2' }) +
      line('assistant.message', { interactionId: 'rev-r2', phase: 'final_answer', content: 'AGREE' }) +
      line('assistant.turn_end', { turnId: 'rev-r2' }))
    await h.refreshRecords(reviewerId)
    hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
    await passTime(2100)
    await h.pumpMeetingDelivery()
    const deliveredCloseChunk = await waitForSubmission(hostSpawn.written, beforeClose, 'the agreed close reaches the host',
      paste('closed', 'All 1 reviewers agreed.'), 'deferred')
    const deliveredCloseText = deliveredCloseChunk.replace(/^\x1b\[200~/, '').replace(/\x1b\[201~$/, '')
    // The host's CLI records the exact agreed close text it was given, and is answering it.
    await appendFile(sessionPath(hostSessionId),
      line('user.message', { content: deliveredCloseText, interactionId: 'host-agreed' }) +
      line('assistant.turn_start', { turnId: 'host-agreed' }))
    await h.refreshRecords(hostId)

    let dialogShown!: () => void
    let answerDialog!: () => void
    const shown = new Promise<void>(resolve => { dialogShown = resolve })
    const answer = new Promise<void>(resolve => { answerDialog = resolve })
    const declined = outcome === 'declined' || outcome === 'switched'
    const boxes = h.answerMessageBoxes(declined ? 0 : 1, () => { dialogShown(); return answer })
    const invalid = await h.meetingCommand(hostId, 'start', hostSessionId, ' ')
    assert.match(invalid.message, /A meeting needs something to discuss/)
    assert.equal(boxes.length, 0, 'an invalid request never opens the dialog or spends the attempt')

    if (outcome === 'approved') {
      hostSpawn.emitData('The previous pull request is waiting for approval.')
      assert.equal((await h.request('desktop:get-state')).tabs.find(tab => tab.id === hostId)?.status, 'running')
    }
    const connection = new AbortController()
    const start = h.meetingCommand(hostId, 'start', hostSessionId, 'Review the tested patch', {
      topic: 'Patch review\nfor the agreed plan', changes: 'Test patch', signal: connection.signal,
      reviewers: outcome === 'disconnected',
    })
    await Promise.race([shown, start.then(result => assert.fail(result.message))])
    assert.equal(boxes.length, 1)
    assert.equal(boxes[0]!.defaultId, 0)
    assert.equal(boxes[0]!.cancelId, 0)
    assert.match(boxes[0]!.message, new RegExp(meetingId))
    assert.ok(boxes[0]!.detail.split('\n\n').includes(`Workspace: ${checkout}`))
    assert.match(boxes[0]!.detail, /Patch review for the agreed plan/)
    assert.match(boxes[0]!.detail, /patch will be shared with meeting reviewers/)
    assert.match(boxes[0]!.detail, outcome === 'disconnected' ? /configured hidden reviewers/ : /No hidden reviewers requested/)
    assert.equal((await h.request('desktop:get-state')).meetings!.length, 1, 'the proposed meeting does not exist before approval')
    const duplicate = await h.meetingCommand(hostId, 'start', hostSessionId, 'Concurrent request')
    assert.match(duplicate.message, /already asking about a follow-up/)
    assert.equal((await h.meetingCommand(hostId, 'status', hostSessionId)).ok, true, 'status can run while the dialog is open')

    if (outcome === 'superseded') {
      // Leave the new prompt on disk. The approval path must read it before deciding whether to start.
      await appendFile(sessionPath(hostSessionId),
        line('user.message', { content: 'Start a fresh meeting.', interactionId: 'host-fresh' }) +
        line('assistant.turn_start', { turnId: 'host-fresh' }))
    }
    if (outcome === 'disconnected') {
      connection.abort()
      assert.equal(boxes[0]!.signal?.aborted, true, 'the dialog closes with the transport')
      const disconnected = await start
      assert.equal(disconnected.ok, false)
      assert.match(disconnected.message, /no longer current/)
    }
    answerDialog()
    const result = await start
    assert.equal(result.ok, outcome === 'approved', result.message)
    const meetings = (await h.request('desktop:get-state')).meetings!
    const started = meetings.find(meeting => meeting.id !== meetingId)
    if (outcome === 'approved') {
      assert.equal(started?.hostTabId, hostId, 'the approved follow-up is open')
      assert.match(result.message, /Meeting [A-Z0-9]+ is open/)
    } else {
      assert.equal(started, undefined, 'without current approval there is no follow-up or patch publication')
      assert.match(result.message, declined ? /did not approve/ : /no longer current/)
    }
    assert.equal(boxes.length, 1)

    const next = await h.meetingCommand(hostId, 'start', hostSessionId, 'Another review')
    if (outcome === 'superseded') {
      assert.equal(next.ok, true, 'a fresh request from the new person turn can still start')
    } else {
      assert.equal(next.ok, false, 'a spent attempt cannot start a meeting or prompt again')
      assert.match(next.message, outcome === 'approved' ? /already in meeting/ : /Desktop-generated turn/)
    }
    if (outcome === 'declined') {
      let statusReading!: () => void, finishReading!: () => void
      const statusStarted = new Promise<void>(resolve => { statusReading = resolve })
      const resumeStatus = new Promise<void>(resolve => { finishReading = resolve })
      const binding = h.bindingReader(hostId)
      const read = binding.read.bind(binding)
      binding.read = async (...args) => {
        if (args[1] === hostSessionId) {
          statusReading()
          await resumeStatus
        }
        return read(...args)
      }
      try {
        const status = h.meetingCommand(hostId, 'status', hostSessionId)
        await statusStarted
        const stale = h.meetingCommand(hostId, 'start', hostSessionId, 'Old request before the user prompt')
        const earlyReceipt = h.captureMeetingStart(hostId)
        assert.equal(earlyReceipt.agreed?.wake.meetingId, meetingId)
        await appendFile(sessionPath(hostSessionId),
          line('user.message', { content: 'Start a new meeting after all.', interactionId: 'host-recovery' }) +
          line('assistant.turn_start', { turnId: 'host-recovery' }))
        const delayed = h.meetingCommand(hostId, 'start', hostSessionId, 'Earlier request with delayed body', { startReceipt: earlyReceipt })
        const fresh = h.meetingCommand(hostId, 'start', hostSessionId, 'New request after decline')
        finishReading()
        assert.equal((await status).ok, true)
        assert.match((await stale).message, /no longer current/, 'the earlier command cannot use the later prompt')
        assert.match((await delayed).message, /no longer current/, 'a delayed body cannot use a prompt recorded after its headers')
        const recovered = await fresh
        assert.equal(recovered.ok, true, recovered.message)
      } finally {
        finishReading()
        binding.read = read
      }
    }
    if (outcome === 'switched') {
      await mkdir(dirname(sessionPath(FORK)), { recursive: true })
      await writeFile(sessionPath(FORK),
        line('session.start', { sessionId: FORK, startTime: '2026-10-29T00:00:00Z' }) +
        line('user.message', { content: 'Start an old meeting.', interactionId: 'resumed-history' }))
      await writeFile(join(dirname(sessionPath(FORK)), 'inuse.7700.lock'), '')
      const earlyReceipt = h.captureMeetingStart(hostId, FORK)
      assert.equal(earlyReceipt.agreed?.sessionId, hostSessionId)
      assert.equal(earlyReceipt.agreed?.wake.meetingId, meetingId)
      assert.equal(earlyReceipt.agreed?.destinationSessionId, FORK)
      await appendFile(sessionPath(FORK),
        line('session.resume', { resumeTime: new Date().toISOString() }) +
        line('user.message', { content: 'Start a meeting for this conversation.', interactionId: 'resumed-live' }))
      // Both receipts were taken while the tab still monitored the original conversation.
      const freshReceipt = h.captureMeetingStart(hostId, FORK)
      const delayed = await h.meetingCommand(hostId, 'start', FORK, 'Earlier request in resumed conversation', { startReceipt: earlyReceipt })
      assert.equal(delayed.ok, false)
      assert.match(delayed.message, /no longer current/, 'the destination prompt arrived after the earlier request')
      const resumed = await h.meetingCommand(hostId, 'start', FORK, 'New meeting in resumed conversation', { startReceipt: freshReceipt })
      assert.equal(resumed.ok, true, resumed.message)
      const state = await h.request('desktop:get-state')
      assert.equal(state.tabs.find(tab => tab.id === hostId)?.lastSessionId, FORK)
      assert.equal(state.meetings!.filter(meeting => meeting.stage !== 'closed').length, 1)
    }
    assert.equal(boxes.length, 1)
  }))
}

test('a live conversation turn clears uncertain command state so dialog-like assistant text does not block meeting delivery', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.tabs = [{ title: 'Host', lastSessionId: SOURCE }]
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const log = join(directory, 'session-state', SOURCE, 'events.jsonl')
  await mkdir(dirname(log), { recursive: true })
  await writeFile(log, line('session.start', { sessionId: SOURCE, startTime: new Date().toISOString() }))
  await h.restoreSaved()
  const tab = (await h.request('desktop:get-state')).activeTabId!
  const spawn = h.spawns[0]!
  await writeFile(join(dirname(log), 'inuse.7700.lock'), '')
  h.configureBinding(tab, 7700, [7700])
  await h.refreshRecords(tab)

  // User edits a normal prompt with Left Arrow before pressing Enter, then Copilot replies with text containing dialog hints.
  await h.request('desktop:write-tab', tab, 'start a meeting')
  await h.request('desktop:write-tab', tab, '\x1b[D')
  await h.request('desktop:write-tab', tab, '\r')
  spawn.emitData('\x1b[?2004hPress Esc to cancel if needed.\r\n')
  await appendFile(log,
    line('user.message', { content: 'start a meeting', interactionId: 'u1' }) +
    line('assistant.turn_start', { turnId: 't1' }) +
    line('assistant.message', { interactionId: 'u1', phase: 'final_answer', content: 'Press Esc to cancel if needed.' }) +
    line('assistant.turn_end', { turnId: 't1' }))
  await h.refreshRecords(tab)
  await passTime(2100)

  h.queueMeetingDelivery(tab, 'post', 'Reviewer reply digest')
  await h.pumpMeetingDelivery()
  assert.ok(spawn.written.some(chunk => chunk.includes('Reviewer reply digest')), 'meeting delivery is not blocked by a false-positive dialog check')
}))

for (const repair of [false, true]) test('manual host post waits for durable snapshot before cancelling prior digest and preserves recovery ' +
  (repair ? 'after a successful retry' : 'across restart if snapshot write fails'), async () => fixture(async (h, directory) => {
  h.meetingWriteTime(0)
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  const writeSession = async (id: string, events = ''): Promise<void> => {
    await mkdir(dirname(sessionPath(id)), { recursive: true })
    await writeFile(sessionPath(id), line('session.start', { sessionId: id, startTime: new Date().toISOString() }) + events)
  }

  const host = await h.createMain()
  const hostId = host.activeTabId!
  const hostSessionId = host.tabs.find(tab => tab.id === hostId)!.lastSessionId!
  const hostSpawn = h.spawns[0]!
  await writeSession(hostSessionId, line('user.message', { content: 'Start a review meeting', interactionId: 'host-start' }))
  await writeFile(join(dirname(sessionPath(hostSessionId)), 'inuse.7700.lock'), '')
  h.configureBinding(hostId, 7700, [7700])
  await h.refreshRecords(hostId)
  assert.equal((await h.meetingCommand(hostId, 'start', hostSessionId, 'Initial plan')).ok, true)
  const meetingId = (await h.request('desktop:get-state')).meetings![0]!.id
  await appendFile(sessionPath(hostSessionId),
    line('assistant.turn_start', { turnId: 'host-1' }) +
    line('assistant.message', { interactionId: 'host-start', phase: 'final_answer', content: `Meeting ${meetingId} is open.` }) +
    line('assistant.turn_end', { turnId: 'host-1' }))
  await h.refreshRecords(hostId)
  hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await passTime(1600)
  await h.pumpMeetingDelivery()
  await passTime(2300)

  const reviewer = await h.request('desktop:create-tab', 'new', profile.id)
  const reviewerId = reviewer.activeTabId!
  const reviewerSessionId = reviewer.tabs.find(tab => tab.id === reviewerId)!.lastSessionId!
  const reviewerSpawn = h.spawns[1]!
  await writeSession(reviewerSessionId, line('user.message', { content: `join meeting ${meetingId}`, interactionId: 'rev-join' }))
  await writeFile(join(dirname(sessionPath(reviewerSessionId)), 'inuse.7701.lock'), '')
  h.configureBinding(reviewerId, 7701, [7701])
  await h.refreshRecords(reviewerId)
  assert.equal((await h.meetingCommand(reviewerId, 'join', reviewerSessionId)).ok, true)
  await appendFile(sessionPath(reviewerSessionId),
    line('assistant.turn_start', { turnId: 'rev-join-1' }) +
    line('assistant.message', { interactionId: 'rev-join', phase: 'final_answer', content: 'Joined.' }) +
    line('assistant.turn_end', { turnId: 'rev-join-1' }))
  await h.refreshRecords(reviewerId)
  reviewerSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await passTime(1600)
  await h.pumpMeetingDelivery()
  await passTime(2300)
  await h.pumpMeetingDelivery()
  await pause(350)
  assert.ok(reviewerSpawn.written.some(chunk => chunk.includes('Initial plan')), 'reviewer received round 1 post')

  // Round-1 digest fails to reach host and becomes uncertain; ensure the round-1 snapshot is on disk.
  h.deferTaskEnter()
  await appendFile(sessionPath(reviewerSessionId),
    line('user.message', { content: `[meeting ${meetingId} · round 1 · from the desktop]\nReview`, interactionId: 'rev-r1' }) +
    line('assistant.turn_start', { turnId: 'rev-r1' }) +
    line('assistant.message', { interactionId: 'rev-r1', phase: 'final_answer', content: 'Four agreed findings.' }) +
    line('assistant.turn_end', { turnId: 'rev-r1' }))
  await h.refreshRecords(reviewerId)
  await h.pumpMeetingDelivery()
  h.makeBindingUnreadable(hostId)
  await h.refreshRecords(hostId)
  h.flushTaskEnter()
  await h.flushMeetingWrites(meetingId)
  const stale = (await h.request('desktop:get-state')).workflowDeliveries?.find(d => d.scope === `meeting/${meetingId}` && d.sessionId === hostSessionId)
  assert.equal(stale?.state, 'uncertain')

  // Defer the round-2 meeting.json write, verify the prior digest is not cancelled while the write is pending,
  // then fail the snapshot write and verify the prior digest stays uncertain for restart recovery.
  h.configureBinding(hostId, 7700, [7700])
  await h.refreshRecords(hostId)
  let snapshotStarted!: () => void
  const started = new Promise<void>(resolve => { snapshotStarted = resolve })
  let rejectSnapshot!: (error: Error) => void
  const deferredSnapshot = new Promise<void>((_resolve, reject) => { rejectSnapshot = reject })
  h.holdMeetingWrite(path => path.endsWith('meeting.json'), () => deferredSnapshot, snapshotStarted)

  const post = h.meetingCommand(hostId, 'propose-close', hostSessionId, 'Four agreed findings')
  await started
  assert.equal(
    (await h.request('desktop:get-state')).workflowDeliveries?.find(d => d.id === stale!.id)?.state,
    'uncertain',
    'prior host digest stays uncancelled until the new round snapshot lands on disk',
  )
  rejectSnapshot(new Error('ENOSPC: snapshot write failed'))
  assert.equal((await post).ok, true)
  assert.equal(
    (await h.request('desktop:get-state')).workflowDeliveries?.find(d => d.id === stale!.id)?.state,
    'uncertain',
    'failed snapshot write preserves uncertain host handoff for restart recovery',
  )

  if (repair) {
    h.meetingWriteTime(1000)
    await h.pumpMeetingDelivery()
    const snapshot = JSON.parse(await readFile(join(directory, 'meetings', meetingId, 'meeting.json'), 'utf8'))
    assert.equal(snapshot.round, 2)
    assert.equal((await h.request('desktop:get-state')).workflowDeliveries?.find(d => d.id === stale!.id)?.state, 'cancelled')
    return
  }
  // Verify the restart boundary: shut down the first instance and restore from the on-disk snapshot + SQLite journal.
  const meetingFolder = join(directory, 'meetings', meetingId)
  const saved = JSON.parse(await readFile(join(meetingFolder, 'meeting.json'), 'utf8'))
  assert.equal(saved.stage, 'host', 'on-disk snapshot remains on the old host round')
  assert.equal(saved.round, 1)
  const transcript = await readFile(join(meetingFolder, 'transcript.md'), 'utf8')
  await h.cleanup()

  const { WorkflowDeliveries } = await import('./workflow-deliveries.js')
  const { journalMeetingDelivery } = await import('./workflow-meeting-journal.js')
  const { MeetingHub } = await import('./meeting.js')
  const { MeetingOutbox } = await import('./meeting-delivery.js')
  const restoredJournal = new WorkflowDeliveries(join(directory, 'workflow-deliveries.sqlite'))
  try {
    let clock = 0
    const typed: Array<{ tabId: string; text: string }> = []
    const sessionsByTab: Record<string, string> = { host: hostSessionId, reviewer: reviewerSessionId }
    const outbox = new MeetingOutbox({
      settled: (tabId, delivery) => {
        if (hub.superseded(tabId, delivery)) return true
        if (delivery.kind === 'add-dir') return false
        const item = journalMeetingDelivery(restoredJournal, sessionsByTab[tabId]!, delivery)
        return item !== null && ['answered', 'cancelled'].includes(item.state)
      },
      sendTask: (tabId, text, delivery) => {
        const item = journalMeetingDelivery(restoredJournal, sessionsByTab[tabId]!, delivery)
        if (!item || item.state !== 'queued') return { result: 'busy', message: 'waiting for reconciliation' }
        restoredJournal.begin(item.id, () => true)
        typed.push({ tabId, text })
        return { result: 'sent' }
      },
      sendCommand: () => true,
      sent: () => {},
      refused: () => {},
      now: () => clock,
    })
    const hub = new MeetingHub(() => join(directory, 'meetings'), {
      deliver: (tabId, delivery) => outbox.enqueue(tabId, delivery),
      cancel: (id, tabId) => outbox.cancel(id, tabId),
      write: () => {},
      changed: () => {},
      notify: () => {},
      sessionIdOf: tabId => sessionsByTab[tabId] ?? null,
    }, () => ({ maxRounds: 6, roundTimeoutMinutes: 10 }))

    hub.restore(saved, transcript, sessionId => sessionId === hostSessionId
      ? { tabId: 'host', title: 'Host', folder: directory }
      : sessionId === reviewerSessionId ? { tabId: 'reviewer', title: 'Reviewer', folder: directory } : null)
    assert.equal(hub.views()[0]?.stage, 'host')
    assert.equal(hub.views()[0]?.round, 1)

    // Let /add-dir settle, then pump the restored digest: it must stay queued for recovery, not be dropped as cancelled.
    outbox.pump()
    clock += 2_000
    outbox.pump()
    assert.equal(restoredJournal.get(stale!.id)?.state, 'uncertain')
    assert.equal(typed.length, 0)
    assert.equal(outbox.next('host')?.kind, 'digest', 'restored digest stays available in the outbox instead of being dropped')

    // Retrying from Handoffs after restart delivers the round-1 digest cleanly.
    restoredJournal.retry(stale!.id)
    outbox.pump()
    assert.equal(typed.length, 1)
    assert.ok(typed[0]!.text.includes('Four agreed findings.'), 'retried host digest is delivered after restart')
  } finally {
    restoredJournal.close()
  }
}))

test('discarding a restored co-work host handoff makes manual recovery available', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.tabs = [{ title: 'Host', lastSessionId: SOURCE, active: true }]
  const sessionFolder = join(directory, 'session-state', SOURCE)
  await mkdir(sessionFolder, { recursive: true })
  await writeFile(join(sessionFolder, 'events.jsonl'), JSON.stringify({ type: 'session.start', data: { sessionId: SOURCE } }) + '\n')
  const meetingId = 'RZFW'
  const meetingFolder = join(directory, 'meetings', meetingId)
  await mkdir(meetingFolder, { recursive: true })
  const digest = {
    meetingId, round: 1, kind: 'digest' as const, text: 'Round replies',
    id: '44444444-4444-4444-8444-444444444444',
  }
  const usage = { nanoAiu: 0, premiumRequests: 0 }
  await writeFile(join(meetingFolder, 'meeting.json'), JSON.stringify({
    version: 1, id: meetingId, coWork: true, topic: 'Fixture work',
    host: { sessionId: SOURCE, title: 'Host', folder: directory, role: null, counted: usage },
    participants: [], stage: 'host', round: 1, maxRounds: 6, post: 'Prepare the fixture.',
    cost: usage, hostBlock: 'delivery', outstanding: [{ sessionId: SOURCE, delivery: digest }],
  }))
  const { WorkflowDeliveries } = await import('./workflow-deliveries.js')
  const { journalMeetingDelivery } = await import('./workflow-meeting-journal.js')
  const journal = new WorkflowDeliveries(join(directory, 'workflow-deliveries.sqlite'))
  const handoff = journalMeetingDelivery(journal, SOURCE, digest)!
  try {
    journal.begin(handoff.id, () => true)
    journal.uncertain(handoff.id)
  } finally { journal.close() }

  await h.restoreSaved()
  assert.equal((await h.request('desktop:get-state')).meetings?.[0]?.hostBlock, 'delivery')
  await h.request('desktop:delivery-action', handoff.id, 'discard')
  const state = await h.request('desktop:get-state')
  assert.equal(state.workflowDeliveries?.find(item => item.id === handoff.id)?.state, 'cancelled')
  assert.equal(state.meetings?.[0]?.stage, 'host')
  assert.equal(state.meetings?.[0]?.hostBlock, 'discarded')
}))

test('restoring a meeting whose new-round snapshot landed before journal settlement retires only the superseded host digest', async () => fixture(async (h, directory) => {
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  for (const [id, pid] of [[SOURCE, 7700], [FORK, 7701]] as const) {
    await mkdir(dirname(sessionPath(id)), { recursive: true })
    await writeFile(sessionPath(id), line('session.start', { sessionId: id, startTime: new Date().toISOString() }))
    await writeFile(join(dirname(sessionPath(id)), `inuse.${pid}.lock`), '')
  }

  // Simulate process exit right after the round-2 propose-close snapshot landed on disk, before settleHostDelivery ran.
  const meetingId = 'RZFW'
  const meetingFolder = join(directory, 'meetings', meetingId)
  await mkdir(join(meetingFolder, 'round-2'), { recursive: true })
  await writeFile(join(meetingFolder, 'transcript.md'), `# Meeting ${meetingId}\n`)
  await writeFile(join(meetingFolder, 'round-2', 'post.md'), 'Four agreed findings\n')
  const voteDeliveryId = '33333333-3333-4333-8333-333333333333'
  const staleDigestId = '44444444-4444-4444-8444-444444444444'
  await writeFile(join(meetingFolder, 'meeting.json'), JSON.stringify({
    version: 1,
    id: meetingId,
    topic: 'Test proposal',
    host: { sessionId: SOURCE, title: 'Host', folder: directory, role: null, counted: { nanoAiu: 0, premiumRequests: 0 } },
    participants: [{
      sessionId: FORK, title: 'Reviewer', folder: directory, role: null, counted: { nanoAiu: 0, premiumRequests: 0 },
      joinedRound: 1, reply: null, awaited: true, missed: 0,
    }],
    stage: 'reviewing',
    round: 2,
    maxRounds: 6,
    vote: true,
    post: 'Four agreed findings',
    hasChanges: false,
    late: [],
    discussing: false,
    reviewed: null,
    held: null,
    pauseReason: null,
    remindedHost: false,
    outcome: null,
    cost: { nanoAiu: 0, premiumRequests: 0 },
    outstanding: [{
      sessionId: FORK,
      delivery: {
        meetingId,
        round: 2,
        kind: 'vote',
        text: `[meeting ${meetingId} · round 2 · vote · from the desktop]\nFour agreed findings`,
        id: voteDeliveryId,
      },
    }],
  }))

  const { WorkflowDeliveries } = await import('./workflow-deliveries.js')
  const { journalMeetingDelivery } = await import('./workflow-meeting-journal.js')
  const preCrashJournal = new WorkflowDeliveries(join(directory, 'workflow-deliveries.sqlite'))
  let staleRowId: string
  let otherMeetingRowId: string
  try {
    const staleRow = journalMeetingDelivery(preCrashJournal, SOURCE, { meetingId, round: 1, kind: 'digest', text: 'R1 replies', id: staleDigestId })!
    preCrashJournal.begin(staleRow.id, () => true)
    preCrashJournal.submitted(staleRow.id)
    preCrashJournal.uncertain(staleRow.id)
    staleRowId = staleRow.id

    // An unrelated non-meeting uncertain handoff for the reviewer session must not be touched by RZFW's restore.
    const otherRow = preCrashJournal.enqueue({ sessionId: FORK, source: 'github/1', revision: 'v1', scope: 'grant-1', text: 'Unrelated handoff' })
    preCrashJournal.begin(otherRow.id, () => true)
    preCrashJournal.uncertain(otherRow.id)
    otherMeetingRowId = otherRow.id
  } finally {
    preCrashJournal.close()
  }

  // Configure and restore the new app instance over the pre-crash SQLite journal and round-2 snapshot.
  const { profile } = configure(h, directory)
  profile.tabs = [
    { title: 'Host', lastSessionId: SOURCE, active: true },
    { title: 'Reviewer', lastSessionId: FORK },
  ]
  await h.restoreSaved()
  const state = await h.request('desktop:get-state')
  assert.equal(state.workflowDeliveries?.find(d => d.id === staleRowId)?.state, 'cancelled', 'superseded round-1 host digest is retired on restore')
  assert.equal(state.workflowDeliveries?.find(d => d.id === otherMeetingRowId)?.state, 'uncertain', 'unrelated uncertain handoff stays untouched')

  const hostTab = state.tabs.find(tab => tab.lastSessionId === SOURCE)!
  const reviewerTab = state.tabs.find(tab => tab.lastSessionId === FORK)!
  // Wait for both restored tabs' PTY spawns to start.
  await waitFor(async () => h.spawns.length, n => n === 2, 'both restored tabs started')
  const hostSpawn = h.spawns[0]!
  const reviewerSpawn = h.spawns[1]!
  h.configureBinding(hostTab.id, 7700, [7700])
  h.configureBinding(reviewerTab.id, 7701, [7701])
  await h.refreshRecords(hostTab.id)
  await h.refreshRecords(reviewerTab.id)
  hostSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  reviewerSpawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await passTime(1600)
  // Pump /add-dir for the unblocked host tab, then unblock FORK's unrelated handoff so FORK receives /add-dir and its round-2 vote.
  await h.pumpMeetingDelivery()
  await passTime(2300)
  await h.request('desktop:delivery-action', otherMeetingRowId, 'discard')
  await h.pumpMeetingDelivery()
  await passTime(2300)
  await h.pumpMeetingDelivery()
  await pause(350)
  assert.ok(reviewerSpawn.written.some(chunk => chunk.includes('Four agreed findings')), 'reviewer received restored round-2 vote')

  const beforeClose = hostSpawn.written.length
  await appendFile(sessionPath(FORK),
    line('user.message', { content: `[meeting ${meetingId} · round 2 · vote · from the desktop]\nFour agreed findings`, interactionId: 'rev-r2' }) +
    line('assistant.turn_start', { turnId: 'rev-r2' }) +
    line('assistant.message', { interactionId: 'rev-r2', phase: 'final_answer', content: 'AGREE' }) +
    line('assistant.turn_end', { turnId: 'rev-r2' }))
  await h.refreshRecords(reviewerTab.id)
  await h.pumpMeetingDelivery()
  assert.ok(hostSpawn.written.slice(beforeClose).some(chunk => chunk.includes('All 1 reviewers agreed.')), 'closing agreed message reaches host automatically without being blocked by superseded round-1 digest')
}))

test('an overlapping pumpMeetingOutbox call coalesces and delivers work queued while the first pass is awaiting prepareMeetingDelivery', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  profile.defaultResumeMode = 'new'
  const line = (type: string, data: object) => JSON.stringify({ type, data }) + '\n'
  const sessionPath = (id: string) => join(directory, 'session-state', id, 'events.jsonl')
  const firstState = await h.createMain()
  const first = firstState.activeTabId!
  const firstSessionId = firstState.tabs.find(tab => tab.id === first)!.lastSessionId!
  const secondState = await h.request('desktop:create-tab', 'new', profile.id)
  const second = secondState.activeTabId!
  const secondSessionId = secondState.tabs.find(tab => tab.id === second)!.lastSessionId!
  const firstSpawn = h.spawns[0]!
  const secondSpawn = h.spawns[1]!

  for (const [tabId, sessionId, pid, spawn] of [
    [first, firstSessionId, 7710, firstSpawn],
    [second, secondSessionId, 7711, secondSpawn],
  ] as const) {
    await mkdir(dirname(sessionPath(sessionId)), { recursive: true })
    await writeFile(sessionPath(sessionId), line('session.start', { sessionId, startTime: new Date().toISOString() }))
    await writeFile(join(dirname(sessionPath(sessionId)), `inuse.${pid}.lock`), '')
    h.configureBinding(tabId, pid, [pid])
    await h.refreshRecords(tabId)
    spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  }
  await passTime(1600)

  // Hold the first pump inside first's prepareMeetingDelivery() after pass 1 has already captured readyTabs().
  const reader = h.bindingReader(first)
  const originalRead = reader.read.bind(reader)
  let readStarted!: () => void
  const started = new Promise<void>(resolve => { readStarted = resolve })
  let releaseRead!: () => void
  const gate = new Promise<void>(resolve => { releaseRead = resolve })
  reader.read = async (...args) => {
    readStarted()
    await gate
    reader.read = originalRead
    return originalRead(...args)
  }

  h.queueMeetingDelivery(first, 'post', 'First tab delivery')
  const firstPump = h.pumpMeetingDelivery()
  await started

  // Queue work for the second tab and start an overlapping pump while pass 1 is still suspended.
  h.queueMeetingDelivery(second, 'post', 'Second tab delivery queued mid-pump')
  const secondPump = h.pumpMeetingDelivery()
  releaseRead()
  await Promise.all([firstPump, secondPump])

  assert.ok(firstSpawn.written.some(chunk => chunk.includes('First tab delivery')), 'first pass delivered to the first tab')
  assert.ok(secondSpawn.written.some(chunk => chunk.includes('Second tab delivery queued mid-pump')), 'overlapping pump coalesced and delivered mid-pump work without a third pump')
}))
