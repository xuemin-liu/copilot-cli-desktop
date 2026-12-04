import test from 'node:test'
import assert from 'node:assert/strict'
import {WorkflowNotifications,type WorkflowNotice} from './workflow-notifications.js'
import type {AttentionItem} from './workflow-attention.js'
import {workflowAttention} from './workflow-attention.js'
import type {WorkflowTask} from './workflow-types.js'
import type {DesktopSessionTab} from './types.js'
const item=(id:string,key=id):AttentionItem=>({tabId:id,key,title:'token=fixture-secret',reasons:['Ready for review']})

test('restored evidence is silent, new background outcomes coalesce and cleared episodes can notify again',()=>{
  const notices:WorkflowNotice[]=[],observer=new WorkflowNotifications(()=>true,notice=>notices.push(notice))
  observer.prime([item('old')]);observer.update([item('old')],true);observer.flush();assert.equal(notices.length,0)
  observer.update([item('old'),item('a')],true);observer.update([item('old'),item('a'),item('b')],true)
  observer.flush();assert.equal(notices.length,1);assert.equal(notices[0]?.body,'2 sessions or tasks need attention.')
  observer.update([],true);observer.update([item('a')],true);observer.flush()
  assert.equal(notices.length,2);assert.match(notices[1]!.body,/token=\[REDACTED\].*Ready for review/);assert.doesNotMatch(notices[1]!.body,/fixture-secret/)
  observer.close()
})

test('foreground, disabled and resolved evidence does not notify and source text cannot become a reason',()=>{
  let background=false;const notices:WorkflowNotice[]=[],observer=new WorkflowNotifications(()=>background,notice=>notices.push(notice))
  observer.prime([]);observer.update([item('a')],true);background=true;observer.update([item('a')],true);observer.flush();assert.equal(notices.length,0)
  observer.update([item('b')],false);observer.update([item('b')],true);observer.flush();assert.equal(notices.length,0)
  observer.update([item('c')],true);observer.update([],true);observer.flush();assert.equal(notices.length,0)
  observer.update([{...item('d'),reasons:['question secret text' as 'Ready for review']}],true);observer.flush();assert.equal(notices.length,0)
  observer.close()
})

test('closing a task tab and clearing an approval do not notify an already known outcome again',()=>{
  const task:WorkflowTask={id:'task',sessionId:'session',projectId:'project',title:'Review result',request:'',assignmentId:'assignment',scopeRevision:1,outcome:'ready',summary:'',validation:[],createdAt:1,updatedAt:1}
  const tab={id:'tab',lastSessionId:'session',title:'Session',status:'running'} as DesktopSessionTab
  const notices:WorkflowNotice[]=[],observer=new WorkflowNotifications(()=>true,notice=>notices.push(notice))
  observer.prime(workflowAttention([tab],[],[task]))
  observer.update(workflowAttention([{...tab,status:'approval-needed'}],[],[task]),true)
  observer.update(workflowAttention([tab],[],[task]),true);observer.flush()
  assert.equal(notices.length,0,'approval resolved before a coalesced notice is shown')
  observer.update(workflowAttention([],[],[task]),true);observer.flush()
  assert.equal(notices.length,0,'the task evidence is stable across a presentation change')
  observer.close()
})

test('every attention reason may be named in a notification',async()=>{
  const {ATTENTION_REASONS}=await import('./workflow-attention.js'),{NOTIFICATION_REASONS}=await import('./workflow-notifications.js')
  assert.deepEqual([...NOTIFICATION_REASONS].sort(),[...ATTENTION_REASONS].sort())
})

test('a stopped keep-going loop and held scheduled prompts need the person; a stop they caused does not',async()=>{
  const {keepGoingView,KeepGoingLoop}=await import('./keep-going.js')
  const tab={id:'tab',lastSessionId:'11111111-1111-4111-8111-111111111111',title:'Session',status:'running'} as DesktopSessionTab
  const loop=new KeepGoingLoop({tabId:'tab',sessionId:tab.lastSessionId!,snapshot:'s',delaySeconds:60,budget:10,message:'',assignment:null,now:0})
  loop.stop('no-progress')
  let items=workflowAttention([tab],[],[],[],[],[],0,{keepGoing:[keepGoingView(loop)]})
  assert.deepEqual(items[0]?.reasons,['Keep going stopped'])
  const person=new KeepGoingLoop({tabId:'tab',sessionId:tab.lastSessionId!,snapshot:'s',delaySeconds:60,budget:10,message:'',assignment:null,now:0})
  person.stop('person-typed')
  assert.equal(workflowAttention([tab],[],[],[],[],[],0,{keepGoing:[keepGoingView(person)]}).length,0)
  const held=(id:string,sessionId:string,hold:'missed'|'target')=>({id,sessionId,title:'Nightly',preview:'Nightly',kind:'once',everyMinutes:null,end:{kind:'none'},state:'active',endReason:null,nextAt:null,sent:0,
    pending:{id:`occ-${id}`,dueAt:0,state:'minted',hold}}) as unknown as import('./workflow-schedules.js').ScheduleView
  items=workflowAttention([tab],[],[],[],[],[],0,{schedules:[held('a',tab.lastSessionId!,'missed'),held('b','22222222-2222-4222-8222-222222222222','target')]})
  assert.deepEqual(items.map(item=>item.reasons),[['Scheduled prompt missed'],['Scheduled prompt not sent']])
  assert.deepEqual(items[0]!.actions,[{label:'Send now',kind:'schedule-send-now',id:'occ-a'},{label:'Discard',kind:'schedule-discard',id:'occ-a'}])
  assert.equal(items[1]!.tabId,'schedule:22222222-2222-4222-8222-222222222222','a held prompt of a closed session is still listed')
  const uncertain={id:'d',sessionId:'22222222-2222-4222-8222-222222222222',state:'uncertain',scope:'schedule:x:y'} as unknown as import('./workflow-deliveries.js').WorkflowDelivery
  items=workflowAttention([tab],[],[],[],[uncertain],[],0,{schedules:[held('b','22222222-2222-4222-8222-222222222222','target')]})
  const merged=items.find(item=>item.sessionId==='22222222-2222-4222-8222-222222222222')!
  assert.deepEqual(merged.reasons,['Handoff needs reconciliation','Scheduled prompt not sent'],'an uncertain handoff and a held prompt share one item')
  assert.equal(merged.actions?.length,2,'the held prompt keeps its controls')
})
