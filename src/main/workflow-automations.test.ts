import test from 'node:test'
import { checkoutFailure } from './checkout-failure.js'
import { checkoutRunner } from './checkout-git.js'
import { emptyResult } from './git-process.js'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {mkdtemp,rm,readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {GithubPollBudget} from './workflow-followups.js'
import {WorkflowAutomations,AutomationLaunchRefused,ProjectCapacityRefused,deliveryScopeKey,type AutomationHost} from './workflow-automations.js'
import {AssignmentMemory,assignmentStillCurrent,readAutomationEvents} from './workflow-automation-source.js'
import {GithubReadFailed} from './workflow-github.js'
import {WorkflowSourceError} from './wsl-workflow-source.js'
import {AutomationSessionCloses} from './automation-session-close.js'
import {WorkflowDeliveries} from './workflow-deliveries.js'
import {createTab, EMPTY_TABS_STATE} from './session-tab-machine.js'
import type {CompletedDelivery,LiveDelivery} from './issue-delivery-workers.js'
const head='a'.repeat(40)
async function fixture(action:(h:Awaited<ReturnType<typeof setup>>)=>Promise<void>):Promise<void>{const h=await setup();try{await action(h)}finally{h.close();await rm(h.dir,{recursive:true,force:true})}}
async function setup(){
  const dir=await mkdtemp(join(tmpdir(),'workflow-rules-')),path=join(dir,'rules.sqlite')
  let now=Date.parse('2026-11-02T12:00:00Z'),elapsed=0,launches=0,interrupts=0,scope='a'.repeat(64),reads=0
  const checks:object[]=[],assignments:object[]=[]
  const issue={number:1,repository_url:'https://api.github.com/repos/owner/repo',updated_at:'2026-11-02T11:00:00Z',state:'open',title:'Bug token=fixture-secret',body:'Please investigate',assignees:[{id:8}]}
  let wait:(()=>Promise<void>)|null=null
  const host:AutomationHost={changed:()=>{},interrupt:()=>{interrupts++},ready:()=>true,scopeKey:()=>scope,now:()=>now,elapsed:()=>elapsed,
    api:async(path)=>{
      reads++
      if(wait){const w=wait;wait=null;await w()}
      if(path==='user')return {id:8,login:'viewer'}
      if(path==='users/assigner')return {id:7,login:'assigner'}
      if(path==='apps/actions')return {id:9,slug:'actions'}
      if(path==='repos/owner/repo')return {default_branch:'main'}
      if(path==='repos/owner/repo/commits/main')return {sha:head}
      if(path.endsWith('/check-runs?per_page=100'))return [{check_runs:checks}]
      if(path.endsWith('/issues/events?per_page=100'))return [assignments]
      if(path==='repos/owner/repo/issues?assignee=viewer&state=open&per_page=100')return [issue.state==='open'&&issue.assignees.some(a=>a.id===8)?[{...issue}]:[]]
      if(path==='repos/owner/repo/issues/1/events?per_page=100')return [assignments]
      if(path==='repos/owner/repo/issues/1')return issue
      throw new Error('Unexpected fixture path')
    },launch:async(_rule,_event,authorized)=>{assert.equal(authorized(),true);launches++;return {sessionId:'session',taskId:'task'}},
  }
  let store=new WorkflowAutomations(path,host)
  return {dir,path,host,issue,get store(){return store},close:()=>store.close(),reopen:()=>{store.close();store=new WorkflowAutomations(path,host)},
    advance:(milliseconds=120001)=>{now+=milliseconds;elapsed+=milliseconds},setClock:(milliseconds:number)=>{now+=milliseconds},launches:()=>launches,interrupts:()=>interrupts,reads:()=>reads,revoke:()=>{scope='b'.repeat(64)},
    block:(fn:()=>Promise<void>)=>{wait=fn},
    clearChecks:()=>{checks.length=0},
    fail:(id:number,{actor=9,completedAt=now+1,runId=id}={})=>{checks.push({id:runId,name:`unit-${id} token=fixture-secret`,app:{id:actor},status:'completed',conclusion:'failure',completed_at:new Date(completedAt).toISOString()})},
    pass:(id:number)=>{const index=checks.findIndex(check=>(check as {id:number}).id===id);if(index>=0)checks.splice(index,1)},
    assign:(id=assignments.length+1)=>{issue.updated_at=new Date(now+1).toISOString();assignments.push({id,event:'assigned',actor:{id:7},assignee:{id:8},issue:{number:1},created_at:new Date(now+1).toISOString()})},
  }
}
test('pause aborts the checkout before creation, refunds once and allows an assignment to resume',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  h.assign()
  await h.store.tick()
  const id=h.store.previews()[0]!.id
  const launch=h.host.launch
  let entered!:()=>void
  const checking=new Promise<void>(resolve=>{entered=resolve})
  h.host.launch=async(_rule,_event,authorized,_reserve,_recheck,_checkpoint,_reviewers,signal)=>{
    entered()
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
    assert.equal(authorized(),false)
    throw new AutomationLaunchRefused(checkoutFailure('list','cancelled',30000,71).message)
  }
  const running=h.store.startPreview(id)
  await checking
  await h.store.setPaused(true,'project')
  await running
  const [preview]=h.store.previews()
  assert.equal(preview!.state,'preview')
  assert.match(preview!.refusal!,/worktree list was cancelled/)
  assert.equal(preview!.needsPerson,undefined)
  assert.equal(h.store.rules()[0]!.dayLaunches,0)
  await h.store.setPaused(false,'project')
  h.host.launch=launch
  await h.store.startPreview(id)
  assert.equal(h.launches(),1)
  assert.equal(h.store.rules()[0]!.dayLaunches,1)
}))

test('shutdown aborts an in-flight checkout and leaves ownership intact on restart',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  h.assign()
  await h.store.tick()
  const id=h.store.previews()[0]!.id
  let entered!:(signal:AbortSignal)=>void
  const checking=new Promise<AbortSignal>(resolve=>{entered=resolve})
  h.host.launch=async(_rule,_event,_authorized,_reserve,_recheck,_checkpoint,_reviewers,signal)=>{
    entered(signal)
    await new Promise(resolve=>signal.addEventListener('abort',resolve,{once:true}))
    throw new AutomationLaunchRefused('Cancelled')
  }
  const running=h.store.startPreview(id)
  const signal=await checking
  h.store.stop()
  assert.ok(signal.aborted)
  await running
  h.reopen()
  assert.equal(h.store.previews()[0]!.state,'uncertain')
  assert.equal(h.store.rules()[0]!.dayLaunches,1)
  await assert.rejects(h.store.startPreview(id),/stale/)
}))

test('after a possible checkout a Git timeout survives restart without refund or duplicate launch',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  const failure=checkoutFailure('revision','timeout',42000,42002)
  h.host.launch=async()=>{throw failure}
  h.assign()
  await h.store.tick()
  const id=h.store.previews()[0]!.id
  await h.store.startPreview(id)
  h.reopen()
  h.advance()
  await h.store.tick()
  const [preview]=h.store.previews()
  assert.equal(preview!.state,'uncertain')
  assert.deepEqual(preview!.checkoutFailure,failure.diagnostic)
  assert.equal(h.store.rules()[0]!.dayLaunches,1)
  await assert.rejects(h.store.startPreview(id),/stale/)
}))

test('Linux CI baseline failure holds only its rule and does not replay paused checks after restart',async()=>fixture(async h=>{
  const owner='1'.repeat(64)
  let available=true
  h.host.source=async project=>{
    if (project==='linux'&&!available) throw new Error('Distribution not running')
    return project==='linux'?{api:h.host.api,owner}:{api:h.host.api}
  }
  await h.store.configure('linux','owner/repo','default-ci',['actions'])
  await h.store.configure('native','owner/repo','assigned-issue',['assigner'])
  for(const rule of h.store.rules()) await h.store.setMode(rule.id,'automatic')
  await h.store.setPaused(true)
  available=false
  h.reopen()
  h.fail(1)
  await h.store.setPaused(false)
  assert.equal(h.store.rules().find(r=>r.owner)?.held,true)
  h.assign()
  h.advance()
  await h.store.tick()
  assert.equal(h.launches(),1)
  available=true
  h.advance(3600000)
  await h.store.tick()
  assert.equal(h.store.rules().find(r=>r.owner)?.held,false)
  assert.equal(h.launches(),1)
  h.host.source=async project=>project==='linux'?{api:h.host.api,owner:'2'.repeat(64)}:{api:h.host.api}
  h.fail(2)
  h.advance()
  await h.store.tick()
  assert.equal(h.launches(),1)
}))

test('a sleeping Linux source retries missed assignments after Resume without switching accounts',async()=>fixture(async h=>{
  let owner='1'.repeat(64),available=true
  h.host.source=async()=>{
    if(!available)throw new Error('Distribution not running')
    return {api:h.host.api,owner}
  }
  await assignedRule(h)
  const rule=h.store.rules()[0]!
  await h.store.setPaused(true,'project')
  h.assign()
  available=false
  await h.store.setPaused(false,'project')
  await h.store.tick()
  assert.equal(h.store.rules()[0]!.revision,rule.revision)
  assert.equal(h.store.rules()[0]!.health,'source unavailable')
  assert.equal(h.store.previews().length,0)
  h.reopen()
  available=true
  owner='2'.repeat(64)
  await h.store.tick()
  assert.equal(h.launches(),0)
  assert.match(h.store.rules()[0]!.health,/GitHub polling changed/)
  owner=rule.owner!
  h.advance();await h.store.tick()
  assert.equal(h.launches(),1)
  assert.equal(h.store.previews()[0]!.revision,rule.revision)
}))

test('a new default branch commit during issue preflight retries the assignment at its new head',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  h.assign();await h.store.tick()
  const id=h.store.previews()[0]!.id
  const launch=h.host.launch,api=h.host.api
  let moved=false
  h.host.api=async(path,paged)=>moved&&path.endsWith('/commits/main')?{sha:'b'.repeat(40)}:api(path,paged)
  h.host.launch=async(...args)=>{
    moved=true
    await args[4]()
    assert.equal(args[1].head,'b'.repeat(40))
    return launch(...args)
  }
  await h.store.startPreview(id)
  h.reopen();h.advance()
  assert.equal(h.store.previews()[0]!.state,'preview')
  await h.store.startPreview(id)
  assert.equal(h.launches(),1)
}))

test('an edit during Linux preflight refunds the claim and leaves a manual replacement across restart',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  h.assign();await h.store.tick()
  const original=h.store.previews()[0]!
  const launch=h.host.launch
  h.host.launch=async(...args)=>{
    h.issue.body='New text during preflight'
    await args[4]()
    return launch(...args)
  }
  await h.store.startPreview(original.id)
  h.reopen();await h.store.tick()
  assert.equal(h.launches(),0)
  assert.equal(h.store.rules()[0]!.launches,0)
  const edited=h.store.previews().find(p=>p.state==='preview')!
  assert.equal(edited.reviewRequired,'changed')
  assert.match(edited.summary,/New text during preflight/)
  await h.store.startPreview(edited.id)
  assert.equal(h.launches(),1)
}))

test('edited issue text replaces the selected preview atomically and only the latest ID can start',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  h.assign();await h.store.tick()
  const original=h.store.previews()[0]!
  const changes:string[][]=[]
  h.host.changed=()=>changes.push(h.store.previews().map(p=>p.state))
  h.issue.body='Inspect the entire project'
  await h.store.startPreview(original.id)
  assert.deepEqual(changes,[['preview','stale']])
  const edited=h.store.previews()[0]!
  assert.equal(edited.reviewRequired,'changed')
  assert.match(edited.summary,/Inspect the entire project/)
  assert.notEqual(edited.version,original.version,'older clients must not match this replacement')
  const observations=new DatabaseSync(h.path,{readOnly:true})
  try {
    assert.equal(observations.prepare('SELECT version FROM observations WHERE rule=? AND source=?').get(original.ruleId,original.key)?.version,original.version)
  } finally {observations.close()}
  await assert.rejects(h.store.startPreview(original.id),/stale/)
  h.issue.body='Please investigate'
  await h.store.startPreview(edited.id)
  const reverted=h.store.previews()[0]!
  assert.equal(reverted.summary,original.summary)
  assert.notEqual(reverted.id,original.id)
  h.issue.title='Different title'
  await h.store.startPreview(reverted.id)
  const latest=h.store.previews()[0]!
  assert.match(latest.summary,/Different title/)
  assert.deepEqual(h.store.previews().map(p=>p.state),['preview','stale','stale','stale'])
  assert.equal(h.store.rules()[0]!.launches,0)
  assert.equal(h.launches(),0)
  h.reopen()
  await h.store.startPreview(latest.id)
  assert.equal(h.launches(),1)
  assert.equal(h.store.previews()[0]!.state,'started')
}))
test('text checks cover redacted and truncated changes but ignore text outside the prompt',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  h.issue.body='x'.repeat(5000)
  h.assign();await h.store.tick()
  const original=h.store.previews()[0]!
  h.issue.title='Bug token=other-secret'
  await h.store.startPreview(original.id)
  const redacted=h.store.previews()[0]!
  assert.equal(redacted.reviewRequired,'changed')
  assert.equal(redacted.summary,original.summary)
  h.issue.body='x'.repeat(4999)+'y'
  await h.store.startPreview(redacted.id)
  const tail=h.store.previews()[0]!
  assert.notEqual(tail.id,redacted.id)
  assert.equal(tail.summary,original.summary)
  assert.doesNotMatch(JSON.stringify(h.store.previews()),/fixture-secret|other-secret/)
  assert.equal(h.launches(),0)
  h.issue.body+='outside the prompt'
  await h.store.startPreview(tail.id)
  assert.equal(h.launches(),1)
}))
test('Automatic never starts a replacement, even after a refused manual start and restart',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  await h.store.setMode(h.store.rules()[0]!.id,'automatic')
  h.host.ready=()=>false
  h.assign();await h.store.tick()
  h.issue.body='Revised'
  h.host.ready=()=>true
  await h.store.tick()
  const next=h.store.previews()[0]!
  assert.equal(next.reviewRequired,'changed')
  const launch=h.host.launch
  h.host.launch=async()=>{throw new AutomationLaunchRefused('Not ready')}
  await h.store.startPreview(next.id)
  assert.equal(h.store.previews()[0]!.refusal,'Not ready')
  h.host.launch=launch
  await h.store.setPaused(true)
  h.reopen();h.advance();await h.store.setPaused(false);await h.store.tick()
  assert.equal(h.launches(),0)
  assert.equal(h.store.rules()[0]!.launches,0)
  assert.equal(h.store.previews().length,2)
  await h.store.startPreview(next.id)
  assert.equal(h.launches(),1)
  h.issue.body='Edited after launch'
  h.advance();await h.store.tick()
  assert.equal(h.store.previews().length,2)
}))
test('a daily wait never turns an explicit review into an automatic start',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  await h.store.setMode(h.store.rules()[0]!.id,'automatic')
  h.host.ready=()=>false
  h.assign();await h.store.tick()
  h.issue.body='Revised'
  h.host.ready=()=>true
  await h.store.tick()
  const next=h.store.previews()[0]!
  const db=new DatabaseSync(h.path)
  try{db.exec("UPDATE rules SET value=json_set(value,'$.dayLaunches',3,'$.launches',3)")}finally{db.close()}
  await assert.rejects(h.store.startPreview(next.id),/tomorrow/)
  h.reopen();h.advance(86400000);await h.store.tick()
  assert.equal(h.launches(),0)
  await h.store.startPreview(next.id)
  assert.equal(h.launches(),1)
}))
test('an edit to a baseline assignment is ignored and a later assignment is a new event',async()=>fixture(async h=>{
  h.assign()
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  await h.store.setMode(h.store.rules()[0]!.id,'automatic')
  h.issue.title='New title'
  h.advance();await h.store.tick()
  assert.equal(h.store.previews().length,0)
  h.assign();h.advance();await h.store.tick()
  assert.equal(h.launches(),1)
}))
test('already owned issues do not offer a replacement after an edit',async()=>fixture(async h=>{
  for(let i=0;i<2;i++)await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  h.assign();await h.store.tick()
  const previews=h.store.previews()
  await h.store.startPreview(previews[0]!.id)
  h.issue.body='Changed after launch'
  await h.store.startPreview(previews[1]!.id)
  assert.deepEqual(h.store.previews().map(p=>p.state),['started','overlap'])
  assert.equal(h.launches(),1)
}))
test('legacy investigation previews require review even when the summary matches',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  h.assign();await h.store.tick()
  const {issueDigest,...legacy}=h.store.previews()[0]!
  assert.ok(issueDigest)
  const db=new DatabaseSync(h.path)
  try{db.prepare('UPDATE previews SET value=? WHERE id=?').run(JSON.stringify(legacy),legacy.id)}finally{db.close()}
  h.reopen()
  await h.store.startPreview(legacy.id)
  assert.equal(h.launches(),0)
  assert.equal(h.store.previews()[0]!.reviewRequired,'legacy')
  assert.equal(h.store.previews()[1]!.state,'stale')
}))
function fillHistory(h:Awaited<ReturnType<typeof setup>>,state:'uncertain'|'stale',capacity=1000){
  const previews=h.store.previews()
  const preview=previews[0]!
  const db=new DatabaseSync(h.path)
  try{
    db.exec('BEGIN')
    const insert=db.prepare('INSERT INTO previews VALUES(?,?,?,?,?,?)')
    for(let i=previews.length;i<capacity;i++){
      const row={...preview,key:'github/owner/repo/issue/'+(i+100),id:randomUUID(),state}
      insert.run(row.id,row.ruleId,row.revision,row.key,row.version,JSON.stringify(row))
      if(state==='uncertain')db.prepare('INSERT INTO owners VALUES(?,?)').run(row.key,row.id)
    }
    db.exec('COMMIT')
  }finally{db.close()}
}
for(const nextIntake of [false,true])test(nextIntake
  ?'new intake after a replacement preserves queued assignments at capacity'
  :'replacing a preview at capacity preserves the other queued assignment',async()=>fixture(async h=>{
  const api=h.host.api
  const second={...h.issue,number:2,body:'Unchanged'},third={...second,number:3,body:'New issue'}
  const issues=[h.issue,second]
  h.host.api=async(path,paged)=>{
    if(path.includes('/issues?assignee='))return [issues]
    if(path.endsWith('/issues/2'))return second
    if(path.endsWith('/issues/3'))return third
    return api(path.replace(/\/issues\/[23]\/events/,'/issues/1/events'),paged)
  }
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  await h.store.setMode(h.store.rules()[0]!.id,'automatic')
  h.host.ready=()=>false
  h.assign();await h.store.tick()
  fillHistory(h,'stale',nextIntake?999:1000)
  h.host.ready=()=>true
  if(nextIntake){
    second.body='Edited'
    const queued=h.store.previews().find(p=>p.key.endsWith('/issue/2'))!
    await h.store.startPreview(queued.id)
    issues.push(third)
    h.advance()
  }else h.issue.body='Edited'
  await h.store.tick()
  h.reopen();h.advance();await h.store.tick()
  const rows=h.store.previews()
  assert.equal(rows.length,1000)
  assert.equal(rows.find(p=>p.key.endsWith(nextIntake?'/issue/1':'/issue/2'))?.state,'started')
  assert.equal(rows.filter(p=>p.state==='preview'&&p.reviewRequired==='changed').length,1)
  if(nextIntake)assert.equal(rows.find(p=>p.key.endsWith('/issue/3'))?.state,'started')
  assert.equal(h.launches(),nextIntake?2:1)
}))
test('replacing a preview respects the history cap and never evicts uncertain evidence',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  h.assign();await h.store.tick()
  const preview=h.store.previews()[0]!
  fillHistory(h,'uncertain')
  h.issue.body='Edited'
  await h.store.startPreview(preview.id)
  const rows=h.store.previews()
  assert.equal(rows.length,1000)
  assert.equal(rows.filter(p=>p.state==='uncertain').length,999)
  assert.equal(rows.find(p=>p.id===preview.id)?.state,'stale')
  assert.equal(h.store.rules()[0]!.health,'history limit')
  assert.equal(h.launches(),0)
}))
const deliveryChoice={cli:'codex',model:'example',reasoningEffort:'high'} as const
for(const approval of [undefined,true,false])for(const automatic of [false,true]){
  test(`existing delivery survives rewrites and settings checks (approval=${approval}, automatic=${automatic})`,async()=>fixture(async h=>{
    let snapshot='snapshot'
    h.host.scopeKey=(_,choice,_review,saved)=>choice?deliveryScopeKey(snapshot,choice,saved):null
    h.host.ready=()=>false
    await h.store.configure('project','owner/repo','assigned-issue',['assigner'],undefined,deliveryChoice)
    const initial=h.store.rules()[0]!
    const scope=['deliver-pr','snapshot','codex','example','high']
    const hash=(parts:unknown[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex')
    assert.equal(initial.scopeKey,hash(scope))
    if(automatic)await h.store.setMode(initial.id,'automatic',initial.revision)
    h.assign();await h.store.tick()
    const rule=h.store.rules()[0]!, preview=h.store.previews()[0]!
    const scopeKey=hash(approval===false?[...scope,false]:scope)
    const delivery=approval===undefined?deliveryChoice:{...deliveryChoice,requireMergeApproval:approval}
    const db=new DatabaseSync(h.path)
    try{
      db.prepare('UPDATE rules SET value=? WHERE id=?').run(JSON.stringify({...rule,delivery,scopeKey}),rule.id)
      db.prepare('UPDATE previews SET value=? WHERE id=?').run(JSON.stringify({...preview,delivery}),preview.id)
      const other={...preview,id:randomUUID(),key:'github/owner/repo/issue/2',state:'stale'}
      db.prepare('INSERT INTO previews VALUES(?,?,?,?,?,?)').run(other.id,rule.id,rule.revision,other.key,other.version,JSON.stringify(other))
      h.reopen()
      for(let i=0;i<2;i++){h.advance();await h.store.tick()}
      h.reopen()
      assert.deepEqual(h.store.rules()[0],{...rule,scopeKey,lastPollAt:h.host.now!()})
      assert.deepEqual(h.store.previews(),[other,preview])
      assert.equal(db.prepare("SELECT json_type(value,'$.delivery.requireMergeApproval') AS flag FROM rules").get()?.flag,null)
    }finally{db.close()}

    // Neither stored fingerprint can authorize different live settings.
    for(const change of [{model:'other'},{reasoningEffort:'low'},{cli:'copilot' as const}])
      assert.notEqual(deliveryScopeKey(snapshot,{...deliveryChoice,...change},scopeKey),scopeKey)
    snapshot='changed'
    h.host.ready=()=>true
    h.advance();await h.store.tick()
    assert.match(h.store.rules()[0]!.health,/settings changed/)
    await assert.rejects(h.store.setMode(rule.id,'automatic',rule.revision),/settings changed/)
    await assert.rejects(h.store.startPreview(preview.id),/project settings/)
    assert.equal(h.launches(),0)

    snapshot='snapshot'
    h.host.launch=async(current,_event,authorized)=>{
      assert.deepEqual(current.delivery,deliveryChoice)
      assert.equal(authorized(),true)
      return {deliveryBranch:'desktop-legacy'}
    }
    if(automatic){h.advance();await h.store.tick()}
    else{
      await h.store.startPreview(preview.id)
      await h.store.setMode(rule.id,'automatic',rule.revision)
    }
    h.reopen()
    assert.equal(h.store.rules()[0]!.mode,'automatic')
    assert.equal(h.store.previews().find(p=>p.id===preview.id)?.deliveryBranch,'desktop-legacy')
  }))
}

test('only stored deliveries accept the legacy boolean and reject malformed records',async()=>fixture(async h=>{
  for(const requireMergeApproval of [true,false]){
    const legacy={...deliveryChoice,requireMergeApproval}
    await assert.rejects(h.store.configure('project','owner/repo','assigned-issue',['assigner'],undefined,legacy),/Invalid issue delivery/)
  }
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'],undefined,deliveryChoice)
  h.assign();await h.store.tick()
  const rule=h.store.rules()[0]!, preview=h.store.previews()[0]!
  const db=new DatabaseSync(h.path)
  try{
    for(const extra of [{requireMergeApproval:false,other:true},{requireMergeApproval:true,model:42},
      ...[null,'false',0,{},[]].map(requireMergeApproval=>({requireMergeApproval}))]){
      const delivery={...deliveryChoice,...extra}
      db.prepare('UPDATE rules SET value=? WHERE id=?').run(JSON.stringify({...rule,delivery}),rule.id)
      db.prepare('UPDATE previews SET value=? WHERE id=?').run(JSON.stringify({...preview,delivery}),preview.id)
      assert.throws(()=>h.store.rules(),/Invalid stored issue delivery/)
      assert.throws(()=>h.store.previews(),/Invalid stored issue delivery/)
    }
  }finally{db.close()}
}))

/** Real reservation, dispatch, clock and SQLite store. Only the interactive process and GitHub are simulated. */
async function startedDelivery(h: Awaited<ReturnType<typeof setup>>, linux=false) {
  const owner='f'.repeat(64), name='desktop-fix-issue-1-abcdef', path='/repo.worktrees/'+name
  const tab=createTab(EMPTY_TABS_STATE,{
    id:'tab',title:'Renamed',workspaceProfileId:'project',remote:false,issueDelivery:true,cliVersion:null,
    sessionPermissionPreset:null,permissionWarning:null,lastSessionId:'conversation',
    ...(linux ? {wslDistro:'Ubuntu',wslWorktree:{path,name,branch:name}}
      : {launchWorktreePath:path,ownsLaunchWorktree:true as const,cli:'codex' as const}),
  }).tabs[0]!
  tab.status='running'
  const live:LiveDelivery={tab,session:{status:'running',activity:null,screenActivity:'idle',lastSessionId:tab.lastSessionId}}
  const api=h.host.api
  if(linux){
    h.host.source=async()=>({api,owner})
    h.host.api=async()=>{throw new Error('unexpected host API')}
  }
  h.host.launch=async(_rule,_event,_current,reserve)=>{
    reserve(name,path)
    h.host.deliveries=()=>[live]
    return {deliveryBranch:name}
  }
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'],undefined,{cli:linux?'copilot':'codex',model:'model',reasoningEffort:'high'})
  const rule=h.store.rules()[0]!
  await h.store.setMode(rule.id,'automatic',rule.revision)
  h.assign()
  await h.store.tick()
  assert.equal(h.store.previews()[0]?.state,'started')
  const screen=(screenActivity:LiveDelivery['session']['screenActivity'])=>{
    Object.assign(live.session,{screenActivity})
    h.store.workers.note(tab,live.session,'activity')
  }
  const closed={...h.issue,state:'closed',closed_at:'2026-11-02T12:01:00Z',state_reason:'completed'}
  const released=()=>h.store.workers.released(tab)
  const poll=async()=>{h.advance();await h.store.tick()}
  return {closed,live,tab,screen,released,poll,rule,api,owner}
}

for (const linux of [false, true]) {
  test(`delivery timing starts at dispatch and cannot change the launch result (Linux=${linux})`, async () => fixture(async h => {
    const calls: unknown[][] = []
    h.host.deliveryStarted = (...args) => {
      calls.push(args)
      throw new Error('Observer unavailable')
    }
    await startedDelivery(h, linux)
    const preview = h.store.previews()[0]!
    assert.deepEqual(calls, [[preview.deliveryBranch, preview.createdAt, h.host.now!()]])
    assert.equal(preview.state, 'started')
    h.reopen()
    h.advance()
    await h.store.tick()
    assert.equal(calls.length, 1)
  }))
}

for (const linux of [false,true]) {
  test(`issue release survives restart and needs fresh closure after idle (Linux=${linux})`,async()=>fixture(async h=>{
    const {screen,live,closed,released,poll,rule,tab}=await startedDelivery(h,linux)
    Object.assign(h.issue,closed)
    await h.store.tick()
    assert.equal(released(),false,'startup idle')
    screen('working')
    await poll()
    screen('approval-needed')
    await poll()
    screen(null)
    await poll()
    assert.equal(released(),false,'neither a prompt nor unknown activity is idle')
    h.issue.state='open'
    screen('idle')
    await h.store.tick()
    assert.equal(released(),false,'reopened while waiting')
    h.issue.assignees=[]
    await poll()
    assert.equal(released(),false,'unassignment does not count')
    h.reopen()
    live.session={...live.session}
    Object.assign(h.issue,closed,{state_reason:'not_planned'})
    await h.store.tick()
    assert.equal(released(),true,'same resumed conversation was seen working')
    assert.equal(h.store.previews()[0]?.deliveryOutcome,'not_planned')
    await h.store.remove(rule.id)
    h.reopen()
    assert.equal(released(),true,'independent of rules and history')
    assert.equal(h.store.workers.released({...tab,sideChat:true}),false)
    assert.equal(h.store.workers.released({...tab,workspaceProfileId:'other'}),false)
    assert.equal(h.store.workers.released({...tab,issueDelivery:false}),false)
  }))
}

for (const change of ['pause another', 'resume another', 'pause own']) {
  test('close tracking during an issue check when asked to ' + change + ' project', async () => fixture(async h => {
    const {screen, live, rule, poll} = await startedDelivery(h)
    const closes = new AutomationSessionCloses(h.host.now)
    const closed: string[] = []
    h.host.interrupt = (project, id) => closes.interrupt(project, id)
    h.host.closeCompleted = allowed => closes.poll(allowed, () => true, async (id, valid) => {
      if (valid()) closed.push(id)
    })
    const own = change === 'pause own', pause = change !== 'resume another'
    if (!pause) await h.store.setPaused(true, 'other')
    const session: LiveDelivery['session'] = {...live.session, screenActivity:'working'}
    closes.started('review', session, {id:'review-rule', projectId:rule.projectId}, {kind:'review', verify:async () => true})
    Object.assign(session, {screenActivity:'idle'})
    closes.note('review', session, 'activity')
    screen('working'); screen('idle')
    h.block(() => h.store.setPaused(pause, own ? rule.projectId : 'other'))
    await poll()
    assert.equal(h.store.paused(own ? rule.projectId : 'other'), pause)
    assert.deepEqual(closed, [], 'the interrupted tick cannot close a tab')
    if (own) await h.store.setPaused(false, rule.projectId)
    await poll()
    assert.deepEqual(closed, own ? [] : ['review'])
  }))
}

const deliveryPull = {repository:'owner/repo', number:42}
const pullPath = 'repos/owner/repo/pulls/42'
const closedPull = {
  number:42, url:'https://api.github.com/repos/Owner/Repo/pulls/42', user:{id:8},
  base:{repo:{full_name:'Owner/Repo'}}, head:{repo:{full_name:'owner/repo'}},
  state:'closed', closed_at:'2026-11-02T12:02:00Z', merged:false,
}

test('only a newly saved completed closure arms a fresh check for the same closure',async()=>fixture(async h=>{
  const {screen,closed,poll,live,api}=await startedDelivery(h)
  const events:CompletedDelivery[]=[]
  h.host.deliveryCompleted=(item,event)=>{assert.equal(item.session,live.session);events.push(event)}
  screen('working');screen('idle')
  await poll()
  Object.assign(h.issue,closed)
  await poll()
  assert.equal(events.length,1)
  const event=events[0]!
  assert.equal(event.sawOpen,true)
  const reads:string[]=[]
  h.host.api=async path=>{
    reads.push(path)
    return path===pullPath ? closedPull : api(path)
  }
  assert.equal(await event.verify(()=>true,deliveryPull),true)
  assert.deepEqual(reads,['user','repos/owner/repo/issues/1',pullPath,'user'])
  h.issue.state='open'
  assert.equal(await event.verify(()=>true,deliveryPull),false)
  Object.assign(h.issue,closed,{closed_at:'2026-11-03T12:01:00Z'})
  assert.equal(await event.verify(()=>true,deliveryPull),false)
  h.host.api=api
  h.reopen()
  await poll()
  assert.equal(events.length,1,'no replay of released rows')
}))

for (const linux of [false,true]) {
  test(`delivery close verifies the exact PR independently of worker release (Linux=${linux})`,async()=>fixture(async h=>{
    const {screen,closed,poll,released,api,owner}=await startedDelivery(h,linux)
    const events:CompletedDelivery[]=[]
    h.host.deliveryCompleted=(_,event)=>events.push(event)
    Object.assign(h.issue,closed)
    screen('working');screen('idle')
    await poll()
    assert.equal(released(),true)
    assert.equal(events.length,1)
    const verify=()=>events[0]!.verify(()=>true,deliveryPull)
    let response:unknown=closedPull, viewer=8, pullReads=0
    const read=async(path:string)=>{
      if(path==='user')return {id:viewer}
      if(path!==pullPath)return api(path)
      pullReads++
      if(response instanceof Error)throw response
      return response
    }
    if(linux) h.host.source=async(project,repository,pin,explicit)=>{
      assert.deepEqual([project,repository,pin,explicit],['project','owner/repo',owner,false])
      return {api:read,owner}
    }
    else h.host.api=read
    assert.equal(await events[0]!.verify(()=>true,{...deliveryPull,repository:'other/repo'}),false)
    assert.equal(await events[0]!.verify(()=>true,{...deliveryPull,number:0}),false)
    assert.equal(pullReads,0)
    for (const invalid of [
      {state:'open'}, {state:undefined}, {number:41}, {url:'https://api.github.com/repos/other/repo/pulls/42'},
      {user:{id:9}}, {base:{repo:{full_name:'other/repo'}}}, {head:{repo:{full_name:'fork/repo'}}},
      {head:{repo:null}}, {closed_at:null}, {closed_at:'invalid'},
    ]) {
      response={...closedPull,...invalid}
      assert.equal(await verify(),false,JSON.stringify(invalid))
    }
    for (const status of [404,410]) {
      response=new GithubReadFailed(status,false)
      await assert.rejects(verify,GithubReadFailed)
    }
    response=closedPull
    assert.equal(await verify(),true,'closed unmerged')
    response={...closedPull,merged:true,merged_at:closedPull.closed_at}
    assert.equal(await verify(),true,'merged')
    if(linux) h.host.source=async()=>({api:read,owner:'e'.repeat(64)})
    else h.host.api=async path=>{
      const result=await read(path)
      if(path===pullPath)viewer=9
      return result
    }
    assert.equal(await verify(),false,'different account')
    assert.equal(released(),true)
  }))
}

test('a resumed process can bind to the original conversation after its first idle frame',async()=>fixture(async h=>{
  const {screen,live,tab,closed,released,rule}=await startedDelivery(h)
  await h.store.remove(rule.id)
  screen('working')
  screen('idle')
  h.reopen()
  live.session={...live.session,lastSessionId:null}
  Object.assign(h.issue,closed)
  await h.store.tick()
  assert.equal(released(),false)
  Object.assign(live.session,{lastSessionId:tab.lastSessionId})
  h.store.workers.note(tab,live.session,'binding')
  await h.store.tick()
  assert.equal(released(),true)
}))

test('direct checks retry on errors, account changes and malformed or redirected issue responses',async()=>fixture(async h=>{
  const {screen,closed,released,poll,api,rule}=await startedDelivery(h)
  await h.store.remove(rule.id)
  screen('working');screen('idle')
  let viewer=9, response:unknown=closed
  h.host.api=async path=>{
    if(path==='user')return {id:viewer}
    if(path!=='repos/owner/repo/issues/1')return api(path)
    if(response instanceof Error)throw response
    return response
  }
  await poll()
  assert.equal(released(),false)
  viewer=8
  for(response of [new GithubReadFailed(404,false),new Error('offline'),null,{...closed,number:2},
    {...closed,repository_url:'https://api.github.com/repos/other/repo'},{...closed,pull_request:{}},
    {...closed,closed_at:null},{...closed,state_reason:'reopened'}]){
    await poll()
    assert.equal(released(),false)
  }
  response=closed
  await poll()
  assert.equal(released(),true)
}))

test('four busy deliveries leave the poll budget for an idle delivery due for recheck',async()=>fixture(async h=>{
  const {live,screen,closed,released,poll,api,rule}=await startedDelivery(h)
  await h.store.remove(rule.id)
  const [event]=await readAutomationEvents(api,rule.repository,rule.template)
  const busy=[2,3,4,5].map(number=>{
    const path=live.tab.launchWorktreePath+'-'+number
    const tab={...live.tab,id:'tab'+number,launchWorktreePath:path}
    const session={...live.session,screenActivity:'working' as const}
    h.store.workers.register(randomUUID(),rule,{...event!,key:'github/owner/repo/issue/'+number},path)
    h.store.workers.note(tab,session,'activity')
    return {tab,session}
  })
  h.host.deliveries=()=>[...busy,live]
  screen('working')
  const before=h.reads()
  await h.store.tick()
  assert.equal(h.reads(),before,'no reads while all five deliveries are working')
  h.advance(5000)
  screen('idle')
  await h.store.tick()
  assert.equal(released(),false,'still open on first idle')
  Object.assign(h.issue,closed)
  await poll()
  assert.equal(released(),true,'the other four workers cannot delay the due check')
  assert.ok(busy.every(({tab})=>!h.store.workers.released(tab)))
}))

test('a sleeping distribution or mismatched Linux account cannot release a delivery',async()=>fixture(async h=>{
  const {owner,screen,closed,released,poll,rule,api}=await startedDelivery(h,true)
  await h.store.remove(rule.id)
  Object.assign(h.issue,closed)
  let mode='asleep'
  const pins:unknown[]=[]
  h.host.source=async(project,repository,pin,explicit)=>{
    pins.push([project,repository,pin,explicit])
    if(mode==='asleep')throw new Error('distribution not running')
    return {api,owner:mode==='other'?'e'.repeat(64):owner}
  }
  await poll() // startup idle
  screen('working');await poll()
  screen('approval-needed');await poll()
  screen(null);await poll()
  assert.deepEqual(pins,[],'do not contact Linux until eligible for release')
  screen('idle');await h.store.tick()
  mode='other';await poll()
  assert.equal(released(),false)
  mode='available';await poll()
  assert.equal(released(),true)
  assert.deepEqual(pins,Array(3).fill(['project','owner/repo',owner,false]))
}))

test('a missing Linux owner never enrolls another account or falls back to the local reader',async()=>fixture(async h=>{
  const {screen,rule,released}=await startedDelivery(h,true)
  await h.store.remove(rule.id)
  screen('working')
  const db=new DatabaseSync(h.path)
  try {db.exec('UPDATE issue_workers SET owner=NULL')} finally {db.close()}
  h.reopen()
  let reads=0
  h.host.source=async()=>{reads++;throw new Error('unexpected sign-in')}
  screen('idle')
  await h.store.tick()
  assert.equal(reads,0)
  assert.equal(released(),false)
}))

test('a late closed response cannot cross an approval, work interval, process or account change, or pause',async()=>fixture(async h=>{
  const {live,screen,closed,released,poll,rule,api}=await startedDelivery(h)
  await h.store.remove(rule.id)
  screen('working');screen('idle')
  Object.assign(h.issue,closed)
  for(const change of ['approval-needed','working','status','process','account','pause'] as const){
    let switched=false
    let enter!:()=>void,finish!:()=>void
    const entered=new Promise<void>(resolve=>{enter=resolve})
    const held=new Promise<void>(resolve=>{finish=resolve})
    h.host.api=async(path,paged)=>{
      if(switched && path==='user')return {id:9}
      const result=await api(path,paged)
      if(path!=='repos/owner/repo/issues/1')return result
      const reply=structuredClone(result)
      enter()
      await held
      return reply
    }
    const checking=poll()
    await entered
    assert.equal(released(),false)
    if(change==='process')live.session={...live.session}
    else if(change==='account')switched=true
    else if(change==='pause')await h.store.setPaused(true,'project')
    else if(change==='status'){
      for(const status of ['approval-needed','running'] as const){
        Object.assign(live.session,{status})
        h.store.workers.note(live.tab,live.session,'status')
      }
    }
    else {screen(change);screen('idle')}
    finish()
    await checking
    h.host.api=api
    assert.equal(released(),false,change)
    if(change==='pause')await h.store.setPaused(false,'project')
    h.issue.state='open';await h.store.tick()
    assert.equal(released(),false)
    h.issue.state='closed'
  }
  await poll()
  assert.equal(released(),true)
}))

test('reset or a different conversation must work again, and a failed release write keeps the slot',async()=>fixture(async h=>{
  const {tab,live,screen,closed,released,poll,rule}=await startedDelivery(h)
  await h.store.remove(rule.id)
  Object.assign(h.issue,closed)
  screen('working');screen('idle')
  h.store.workers.note(tab,live.session,'reset')
  await poll()
  assert.equal(released(),false)
  screen('working');screen('idle')
  h.reopen()
  live.session={...live.session,lastSessionId:'other'}
  tab.lastSessionId='other'
  await poll()
  assert.equal(released(),false)
  screen('working');screen('idle')
  const db=new DatabaseSync(h.path)
  try {
    db.exec("CREATE TRIGGER block_release BEFORE UPDATE OF outcome ON issue_workers BEGIN SELECT RAISE(ABORT,'write failed'); END")
    await poll()
    assert.equal(released(),false)
    assert.equal(h.store.failed,false)
    assert.equal(h.store.polling().retries[0]?.scope,'Worker release')
    db.exec('DROP TRIGGER block_release')
  } finally {db.close()}
  h.reopen()
  h.issue.state='open';await poll()
  assert.equal(released(),false)
  h.issue.state='closed';await poll()
  assert.equal(released(),true)
}))

test('issue delivery is opt-in, revision-bound and survives restart without double launching',async()=>fixture(async h=>{
  const delivery=deliveryChoice
  await assert.rejects(h.store.configure('project','owner/repo','default-ci',['actions'],undefined,delivery))
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  const old=h.store.rules()[0]!
  assert.equal(old.delivery,undefined)
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'],old.id,delivery)
  await assert.rejects(h.store.setMode(old.id,'automatic',old.revision),/changed/)
  await assert.rejects(h.store.setMode(old.id,'automatic'),/changed/)
  h.reopen()
  const rule=h.store.rules()[0]!
  assert.deepEqual(rule.delivery,delivery)
  assert.equal(rule.mode,'preview')
  await h.store.setMode(rule.id,'automatic',rule.revision)
  let runs=0
  h.host.launch=async (r,e,authorized)=>{
    assert.deepEqual(r.delivery,delivery)
    assert.equal(authorized(),true)
    runs++
    return {deliveryBranch:'desktop-fix-issue-1-abcdef'}
  }
  h.advance();h.assign();await h.store.tick()
  h.reopen();await h.store.tick()
  assert.equal(runs,1)
  assert.equal(h.store.previews()[0]?.deliveryBranch,'desktop-fix-issue-1-abcdef')
  assert.equal(h.store.previews()[0]?.sessionId,undefined)
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'],old.id)
  assert.equal(h.store.rules()[0]?.mode,'preview')
  assert.equal(h.store.rules()[0]?.delivery,undefined)
}))

test('Preview has no launch effects, redacts persistence, and activation never executes its backlog',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','default-ci',['actions'])
  const id=h.store.rules()[0]!.id
  h.advance();h.fail(1);await h.store.tick()
  assert.equal(h.launches(),0);assert.equal(h.store.previews().length,1)
  assert.ok(!JSON.stringify(h.store.previews()).includes('fixture-secret'))
  await h.store.setMode(id,'automatic');await h.store.tick()
  assert.equal(h.launches(),0)
  h.advance();h.fail(2);await h.store.tick();await h.store.tick()
  assert.equal(h.launches(),1)
  assert.equal(h.store.previews().filter(p=>p.state==='started').length,1)
  assert.equal((await readFile(h.path)).includes(Buffer.from('fixture-secret')),false)
}))
function observedVersions(path:string,ruleId:string){
  const db=new DatabaseSync(path,{readOnly:true})
  try{
    const rows=db.prepare('SELECT source,version FROM observations WHERE rule=?').all(ruleId)
    return new Map(rows.map(row=>[row.source,row.version]))
  }finally{db.close()}
}
test('an older check after 1,000 sources leaves the rule readable and other rules polling',async()=>fixture(async h=>{
  for(let id=1;id<=1000;id++)h.fail(id)
  await h.store.configure('project','owner/repo','default-ci',['actions'])
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  const [ci,assignment]=h.store.rules()
  assert.ok(ci&&assignment)
  assert.equal(observedVersions(h.path,ci.id).size,1000)

  h.clearChecks()
  h.fail(1001,{completedAt:ci.activatedAt-1})
  h.advance();h.assign();await h.store.tick()
  h.reopen()
  const saved=h.store.rules().find(rule=>rule.id===ci.id)!
  assert.equal(saved.health,'preview')
  assert.equal(observedVersions(h.path,ci.id).size,1001)
  assert.deepEqual(h.store.previews().map(p=>p.ruleId),[assignment.id])
  assert.equal(h.launches(),0)
}))
test('older checks spanning the former 1,000-source limit persist and a new run updates just its source',async()=>fixture(async h=>{
  for(let id=1;id<=999;id++)h.fail(id)
  await h.store.configure('project','owner/repo','default-ci',['actions'])
  const ci=h.store.rules()[0]!
  h.clearChecks()
  h.fail(1000,{completedAt:ci.activatedAt-2})
  h.fail(1001,{completedAt:ci.activatedAt-1})
  const older=await readAutomationEvents(h.host.api,'owner/repo','default-ci')
  h.advance();await h.store.tick()
  const observed=observedVersions(h.path,ci.id)
  assert.equal(observed.size,1001)
  for(const event of older)assert.equal(observed.get(event.key),event.version)
  assert.equal(h.store.previews().length,0)

  h.reopen()
  h.clearChecks()
  h.fail(1000,{runId:1002})
  const [rerun]=await readAutomationEvents(h.host.api,'owner/repo','default-ci')
  assert.ok(rerun&&observed.has(rerun.key))
  assert.notEqual(observed.get(rerun.key),rerun.version)
  h.advance();await h.store.tick()
  observed.set(rerun.key,rerun.version)
  assert.deepEqual(observedVersions(h.path,ci.id),observed)
  assert.deepEqual(h.store.previews().map(p=>[p.key,p.version]),[[rerun.key,rerun.version]])
}))
test('Off collects nothing, assignment actors are allowlisted, and explicit preview start revalidates',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  const id=h.store.rules()[0]!.id
  h.advance();h.assign();await h.store.tick()
  assert.equal(h.store.previews().length,1);assert.equal(h.launches(),0)
  await h.store.startPreview(h.store.previews()[0]!.id);assert.equal(h.launches(),1)
  await h.store.setMode(id,'off');const reads=h.reads();h.advance();await h.store.tick();assert.equal(h.reads(),reads)
}))
test('two matching automatic rules reserve only one owner across restart',async()=>fixture(async h=>{
  for(let i=0;i<2;i++){await h.store.configure('project','owner/repo','default-ci',['actions']);await h.store.setMode(h.store.rules().at(-1)!.id,'automatic')}
  h.advance();h.fail(1);await h.store.tick()
  assert.equal(h.launches(),1);assert.equal(h.store.previews().filter(p=>p.state==='overlap').length,1)
  h.reopen();h.advance();await h.store.tick();assert.equal(h.launches(),1)
}))
for(const outcome of ['refused','started','uncertain'] as const)
  test(`parallel Linux rules preserve a competing preview across restart when the first launch is ${outcome}`,async()=>fixture(async h=>{
    h.host.source=async project=>({api:h.host.api,owner:project==='one'?'1'.repeat(64):'2'.repeat(64)})
    for(const project of ['one','two']){
      await h.store.configure(project,'owner/repo','default-ci',['actions'])
      await h.store.setMode(h.store.rules().find(r=>r.projectId===project)!.id,'automatic')
    }
    const launch=h.host.launch
    const attempts:string[]=[]
    h.host.launch=async (...args)=>{
      attempts.push(args[0].id)
      if(attempts.length===1){
        await new Promise<void>(resolve=>setImmediate(resolve))
        if(outcome==='refused')throw new AutomationLaunchRefused('Dirty checkout')
        if(outcome==='uncertain')throw new Error('Lost receipt')
      }
      return launch(...args)
    }
    h.advance();h.fail(1);await h.store.tick()
    assert.equal(attempts.length,1)
    h.reopen()
    const competitor=()=>h.store.previews().find(p=>p.ruleId!==attempts[0])!
    assert.equal(competitor().state,'preview')
    await h.store.setMode(attempts[0]!,'off')
    h.advance();await h.store.tick()
    assert.equal(competitor().state,outcome==='refused'?'started':'overlap')
    assert.equal(attempts.length,outcome==='refused'?2:1)
    assert.equal(h.launches(),outcome==='uncertain'?0:1)
  }))
/** A repository with several assigned issues, including direct reads to revalidate a queued start. */
function issueQueue(h:Awaited<ReturnType<typeof setup>>){
  const api=h.host.api
  const issues=new Map<number,typeof h.issue & {actor:number}>()
  h.host.api=async(path,paged)=>{
    if(path===issueList)return [[...issues.values()].filter(i=>i.state==='open'&&i.assignees.some(a=>a.id===8))]
    const number=Number(/\/issues\/(\d+)/.exec(path)?.[1])
    const issue=issues.get(number)
    if(!issue)return api(path,paged)
    if(path===issueEvents(number))return [[{id:number,event:'assigned',actor:{id:issue.actor},assignee:{id:8},created_at:issue.updated_at}]]
    if(path==='repos/owner/repo/issues/'+number)return issue
    return api(path,paged)
  }
  return (number:number,actor=7)=>{
    const issue={...h.issue,number,actor,updated_at:new Date(h.host.now!()).toISOString()}
    issues.set(number,issue)
    return issue
  }
}

const fastSchedule={automationRuleLimit:20,automationDiscoverySeconds:60,automationRetrySeconds:30}

test('the global rule limit applies only to new rules, including racing saves and restart',async()=>fixture(async h=>{
  const add=(project='project',id?:string)=>h.store.configure(project,'owner/repo','default-ci',['actions'],id)
  for(let i=0;i<19;i++)await add()
  const held=barrier()
  h.block(()=>held.wait)
  const pending=add('other')
  await flush()
  await add()
  held.release()
  await assert.rejects(pending,/limit reached \(20\)/)
  const reads=h.reads()
  await assert.rejects(add('other'),/limit reached \(20\)/)
  assert.equal(h.reads(),reads)
  const first=h.store.rules()[0]!
  await h.store.setMode(first.id,'automatic')
  h.host.schedule={...fastSchedule,automationRuleLimit:1}
  h.store.setSchedule(h.host.schedule)
  h.reopen()
  assert.equal(h.store.rules().length,20)
  assert.equal(h.store.rules().find(r=>r.id===first.id)?.mode,'automatic')
  h.fail(1)
  await h.store.tick()
  assert.equal(h.launches(),1)
  await add('project',h.store.rules()[0]!.id)
  await assert.rejects(add(),/limit reached \(1\)/)
  h.store.setSchedule({...fastSchedule,automationRuleLimit:21})
  await add()
  assert.equal(h.store.rules().length,21)
}))

test('a lower rule limit is checked again after setup and an unrelated rule can be removed during discovery',async()=>fixture(async h=>{
  const add=()=>h.store.configure('project','owner/repo','default-ci',['actions'])
  await add()
  h.block(async()=>h.store.setSchedule({...fastSchedule,automationRuleLimit:1}))
  await assert.rejects(add(),/limit reached/)
  h.store.setSchedule(fastSchedule)
  await add()
  const [first,second]=h.store.rules()
  const held=barrier()
  h.block(()=>held.wait)
  const poll=h.store.tick()
  try{
    await flush()
    await assert.rejects(h.store.remove(first!.id),/checking/)
    h.store.setLimits(second!.id,second!.revision,'',1,1,true)
    await h.store.remove(second!.id)
  }finally{held.release();await poll}
  assert.deepEqual(h.store.rules().map(r=>r.id),[first!.id])
}))

test('live settings during discovery coalesce into one wake and retain the poll origin',async t=>fixture(async h=>{
  await assignedRule(h)
  const held=barrier()
  const start=h.host.now!()
  h.block(()=>held.wait)
  t.mock.timers.enable({apis:['setTimeout']})
  const passes=t.mock.method(h.store,'tick')
  h.store.start()
  try{
    await flush()
    h.advance(65_000)
    h.store.setSchedule({...fastSchedule,automationDiscoverySeconds:90})
    h.store.setSchedule(fastSchedule)
    assert.equal(h.store.views()[0]?.nextCheckAt,start+60_000)
    assert.equal(passes.mock.callCount(),1)
  }finally{held.release();await flush()}
  t.mock.timers.tick(1);await flush()
  assert.equal(passes.mock.callCount(),2)
  assert.equal(h.store.views()[0]?.nextCheckAt,start+125_000)
  assert.equal(h.store.rules()[0]?.nextCheckAt,undefined)
  h.store.setSchedule({...fastSchedule,automationDiscoverySeconds:600})
  const reads=h.reads()
  t.mock.timers.tick(1);await flush()
  h.advance(60_000);t.mock.timers.tick(10_000);await flush()
  assert.equal(passes.mock.callCount(),4)
  assert.equal(h.reads(),reads)
  assert.equal(h.store.views()[0]?.nextCheckAt,start+665_000)
  h.store.stop()
  h.store.setSchedule(fastSchedule)
  t.mock.timers.tick(60_000);await flush()
  assert.equal(passes.mock.callCount(),4)
  assert.equal(h.store.views()[0]?.nextCheckAt,undefined)
}))

test('live retry delay follows the refusal time through pause and resume without replaying an uncertain launch',async()=>fixture(async h=>{
  await assignedRule(h)
  h.assign()
  let attempts=0
  h.host.launch=async()=>{
    if(++attempts===1)throw new AutomationLaunchRefused('Temporary refusal')
    throw new Error('No receipt')
  }
  const retry=()=>h.store.previewViews(h.store.views())[0]?.nextRetryAt
  const at=h.host.now!()
  await h.store.tick()
  assert.equal(retry(),at+120_000)
  assert.equal(h.store.previews()[0]?.nextRetryAt,undefined)
  h.advance(30_000)
  h.store.setSchedule({...fastSchedule,automationRetrySeconds:600})
  assert.equal(retry(),at+600_000)
  assert.equal(h.store.snapshot().rules[0]?.status?.queue[0]?.retryAt,at+600_000)
  h.host.capacity=()=>({active:2,tabLimit:10})
  const blocked=h.store.snapshot()
  assert.deepEqual(blocked.rules[0]?.status?.queue[0]?.reasons,['workers','refused'])
  assert.equal(blocked.previews[0]?.nextRetryAt,undefined,'no time alone can release a project slot')
  delete h.host.capacity
  await h.store.setPaused(true)
  h.store.setSchedule(fastSchedule)
  assert.equal(retry(),undefined)
  assert.equal(h.store.views()[0]?.nextCheckAt,undefined)
  await h.store.tick()
  assert.equal(attempts,1)
  await h.store.setPaused(false)
  await h.store.tick()
  assert.equal(attempts,2)
  assert.equal(h.store.previews()[0]?.state,'uncertain')
  h.reopen()
  h.store.setSchedule(fastSchedule)
  h.advance()
  await h.store.tick()
  assert.equal(retry(),undefined)
  assert.equal(attempts,2)
}))

for(const block of ['project','tab','race'])test('capacity wakes only on release, without the transient delay: '+block,async t=>fixture(async h=>{
  await assignedRule(h)
  h.assign()
  let full=block!=='race'
  h.host.ready=()=>block!=='project'||!full
  h.host.tabRefusal=()=>block!=='project'&&full?'No more tabs':undefined
  const launch=h.host.launch
  let raced=false
  h.host.launch=async(...args)=>{
    if(block==='race'&&!raced){
      full=raced=true
      throw new ProjectCapacityRefused('Last tab taken')
    }
    return launch(...args)
  }
  t.mock.timers.enable({apis:['setTimeout']})
  const passes=t.mock.method(h.store,'tick')
  h.store.start();await flush()
  assert.equal(h.launches(),0)
  assert.equal(h.store.rules()[0]?.dayLaunches,0)
  assert.equal(h.store.previewViews(h.store.views())[0]?.nextRetryAt,undefined)
  h.store.reviewerCapacityChanged()
  t.mock.timers.tick(1);await flush()
  assert.equal(passes.mock.callCount(),1)
  full=false
  h.store.reviewerCapacityChanged()
  h.store.reviewerCapacityChanged()
  t.mock.timers.tick(1);await flush()
  assert.equal(passes.mock.callCount(),2)
  assert.equal(h.launches(),1)
  assert.equal(h.store.rules()[0]?.dayLaunches,1)
}))

test('a failed capacity wake stops polling and schedule changes cannot restart it',async t=>fixture(async h=>{
  await assignedRule(h)
  h.assign()
  h.host.tabRefusal=()=>'No more tabs'
  t.mock.timers.enable({apis:['setTimeout']})
  const passes=t.mock.method(h.store,'tick')
  h.store.start();await flush()
  assert.equal(h.store.previews()[0]?.refusal,'No more tabs')
  h.host.tabRefusal=()=>{throw new Error('private capacity details')}
  assert.doesNotThrow(()=>h.store.reviewerCapacityChanged())
  assert.equal(h.store.polling().stopped,'Session launch')
  assert.doesNotMatch(JSON.stringify(h.store.polling()),/private capacity details/)
  h.store.setSchedule(fastSchedule)
  h.store.start();t.mock.timers.tick(120000);await flush()
  assert.equal(passes.mock.callCount(),1)
  assert.equal(h.launches(),0)
}))

test('a cached snapshot rechecks launch ownership even when the preview JSON is unchanged',async()=>fixture(async h=>{
  await assignedRule(h)
  h.assign();await h.store.tick()
  const views=()=>h.store.previewViews(h.store.views())
  assert.equal(views()[0]?.state,'started')
  editRecovery(h,'DELETE FROM owners')
  assert.throws(views,/ownership/)
  assert.equal(h.store.polling().stopped,'Launch ownership')
  assert.equal(h.launches(),1)
}))

test('preview snapshots reflect current updates and removals even with the history cache warm',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  h.assign()
  await h.store.tick()
  const views=()=>h.store.previewViews(h.store.views())
  const preview=views()[0]!
  assert.equal(views()[0]?.state,'preview')
  await h.store.startPreview(preview.id)
  assert.equal(views()[0]?.state,'started')
  assert.equal(preview.state,'preview')
  await h.store.remove(preview.ruleId)
  assert.deepEqual(views(),[])
}))

test('more Linux rules share five discovery slots and a removed queued rule never polls',async()=>fixture(async h=>{
  const held=barrier()
  const checked:string[]=[]
  let started=false
  h.host.source=async project=>{
    if(started){checked.push(project);await held.wait}
    return {owner:'1'.repeat(64),api:h.host.api}
  }
  for(let i=0;i<7;i++)await h.store.configure(String(i),'owner/repo','default-ci',['actions'])
  started=true
  const first=h.store.tick()
  try{
    await flush()
    assert.deepEqual(checked,['0','1','2','3','4'])
    await h.store.remove(h.store.rules().at(-1)!.id)
  }finally{held.release();await first}
  assert.deepEqual(checked,['0','1','2','3','4','5'])
}))

test('a shared GitHub rate limit blocks competing rules independently of live schedule changes and source failures',async()=>fixture(async h=>{
  const budget=h.host.budget=new GithubPollBudget(h.host.now)
  h.reopen()
  for(const project of ['one','two'])await h.store.configure(project,'owner/repo','default-ci',['actions'])
  const firstRule=h.store.rules()[0]!.id
  const at=h.host.now!(),api=h.host.api,before=budget.lastHour()
  let calls=0
  h.host.api=async(...args)=>{
    if(++calls===1)throw new GithubReadFailed(429,true)
    return api(...args)
  }
  await h.store.tick()
  assert.equal(calls,1)
  assert.equal(budget.lastHour(),before+1)
  h.store.setSchedule(fastSchedule)
  assert.deepEqual(h.store.views().map(r=>r.nextCheckAt),[at+300_000,at+300_000])
  const conditions=new Map(h.store.views().map(r=>[r.projectId,r.status?.conditions]))
  assert.deepEqual(conditions.get('one'),['cooldown','source'])
  assert.deepEqual(conditions.get('two'),['cooldown'])
  assert.deepEqual(h.store.polling().retries,[{
    scope:'GitHub source',ruleId:firstRule,lastPoll:null,retryAt:at+300_000,
  }])
  h.advance(299_999);await h.store.tick()
  assert.equal(calls,1)
  h.advance(1);await h.store.tick()
  assert.equal(calls,9)
  assert.equal(budget.lastHour(),before+9)
  assert.deepEqual(h.store.polling().retries,[])
  assert.ok(h.store.views().every(r=>r.nextCheckAt===at+360_000))
}))

for(const action of ['mode','resume'])test('a shared cooldown permits a user baseline without starting WSL: '+action,async()=>fixture(async h=>{
  const budget=h.host.budget=new GithubPollBudget(h.host.now)
  h.reopen()
  const flags:boolean[]=[]
  h.host.source=async(project,_repo,_owner,explicit)=>{
    if(project==='linux')flags.push(!!explicit)
    return {api:h.host.api,...(project==='linux'?{owner:'1'.repeat(64)}:{})}
  }
  for(const project of ['native','linux'])await h.store.configure(project,'owner/repo','default-ci',['actions'])
  const linux=h.store.rules()[1]!
  const api=h.host.api
  h.host.api=async()=>{throw new GithubReadFailed(429,true)}
  await h.store.setPaused(true,'linux')
  await h.store.tick()
  assert.equal(budget.limited(),true)
  h.host.api=api
  flags.length=0
  if(action==='mode')await h.store.setMode(linux.id,'automatic')
  else await h.store.setPaused(false,'linux')
  assert.deepEqual(flags,[false])
  assert.ok(budget.limited())
  const reads=h.reads()
  await h.store.tick()
  assert.equal(h.reads(),reads)
}))

test('an expired cooldown supplies no deadline to an unpolled rule',async()=>fixture(async h=>{
  const budget=h.host.budget=new GithubPollBudget(h.host.now)
  h.reopen()
  budget.backoff(new GithubReadFailed(429,true))
  h.advance(3_600_000)
  await h.store.configure('project','owner/repo','default-ci',['actions'])
  assert.equal(h.store.views()[0]?.nextCheckAt,undefined)
}))

for(const damage of ['DROP TABLE rules', "UPDATE rules SET value='not-json'"])
test('a queued rule revision read reports storage failure during cooldown: '+damage,async()=>fixture(async h=>{
  const budget=h.host.budget=new GithubPollBudget(h.host.now)
  h.reopen()
  for(const project of ['one','two'])await h.store.configure(project,'owner/repo','default-ci',['actions'])
  const opened:string[]=[]
  h.host.source=async project=>{
    opened.push(project)
    editRecovery(h,damage)
    // The first read yields to the cooldown. The queued rule must still check its revision.
    budget.backoff(new GithubReadFailed(429,true))
    return {api:h.host.api}
  }
  await h.store.tick()
  assert.deepEqual(opened,['one'])
  assert.equal(h.store.polling().stopped,'Automation storage')
  assert.equal(h.store.polling().reason,'Desktop could not read, verify or save automation records.')
  assert.equal(h.store.polling().lastPoll,null)
  assert.deepEqual(h.store.polling().retries,[])
  assert.equal(h.launches(),0)
}))

test('a shared cooldown while a second Linux source opens does not mark it unavailable',async()=>fixture(async h=>{
  const budget=h.host.budget=new GithubPollBudget(h.host.now)
  h.reopen()
  const held=barrier()
  let polling=false
  h.host.source=async project=>{
    if(polling&&project==='two')await held.wait
    return {owner:'1'.repeat(64),api:h.host.api}
  }
  for(const project of ['one','two'])await h.store.configure(project,'owner/repo','default-ci',['actions'])
  let calls=0
  h.host.api=async()=>{calls++;throw new GithubReadFailed(429,true)}
  polling=true
  const first=h.store.tick()
  try{
    await flush()
    assert.ok(budget.limited())
  }finally{held.release();await first}
  assert.equal(calls,1)
  const second=h.store.views().find(r=>r.projectId==='two')!
  assert.equal(second.health,'preview')
  assert.equal(second.nextCheckAt,budget.limitedUntil)
}))

test('metered Linux reads retain their worker counts and source errors delay only the failed rule',async()=>fixture(async h=>{
  const budget=h.host.budget=new GithubPollBudget(h.host.now)
  h.reopen()
  let broken=false
  h.host.source=async(project,_repo,_owner,_explicit,record)=>({
    owner:'1'.repeat(64),metered:true,api:async(...args)=>{
      record!(3)
      if(broken&&project==='one')throw new Error('Offline')
      return h.host.api(...args)
    },
  })
  for(const project of ['one','two'])await h.store.configure(project,'owner/repo','default-ci',['actions'])
  broken=true
  const before=budget.lastHour(),at=h.host.now!()
  await h.store.tick()
  h.store.setSchedule(fastSchedule)
  assert.equal(budget.lastHour(),before+15)
  const due=(project:string)=>h.store.views().find(r=>r.projectId===project)?.nextCheckAt
  assert.equal(due('one'),at+120_000)
  assert.equal(due('two'),at+60_000)
  h.advance(60_000);await h.store.tick()
  assert.equal(budget.lastHour(),before+27)
  assert.equal(due('one'),at+120_000)
}))

function barrier(){
  let release!:()=>void
  const wait=new Promise<void>(resolve=>{release=resolve})
  return {wait,release}
}
const flush=()=>new Promise<void>(resolve=>setImmediate(resolve))

for(const source of ['native','WSL'])test(`scheduled ${source} discovery continues across a slow launch without duplicating starts`,async t=>fixture(async h=>{
  const assign=issueQueue(h)
  if(source==='WSL')h.host.source=async project=>({api:h.host.api,...(project==='project'?{owner:'1'.repeat(64)}:{})})
  const {take}=await assignedRule(h)
  await h.store.configure('other','owner/repo','default-ci',['actions'])
  await h.store.setMode(h.store.rules().find(r=>r.projectId==='other')!.id,'automatic')
  const held=barrier(),launch=h.host.launch,attempts:string[]=[]
  let readLimit:number|undefined
  h.host.launch=async(...args)=>{
    const event=args[1]
    attempts.push(event.key)
    if(event.key.endsWith('/issue/1')){
      const git=checkoutRunner({run:async request=>{
        readLimit=request.timeoutMs
        await held.wait
        return emptyResult({exitCode:0,stdout:Buffer.from('worktree /project\0')})
      }},{gitReadTimeoutSeconds:300,signal:args[7]})
      await git.run({cwd:'/project',args:['worktree','list','--porcelain','-z']})
    }
    return launch(...args)
  }
  let passes=0
  h.host.closeCompleted=async()=>{passes++}
  t.mock.timers.enable({apis:['setInterval','setTimeout']})
  const advance=async(steps:number)=>{
    for(let i=0;i<steps;i++){h.advance(10_000);t.mock.timers.tick(10_000);await flush()}
  }
  const history=()=>h.store.previews().filter(p=>p.key.includes('/issue/')).reverse().map(p=>[p.key.split('/').at(-1),p.state])
  assign(1)
  h.store.start()
  h.store.start()
  try{
    await flush()
    assert.deepEqual(history(),[['1','launching']])
    assert.equal(readLimit,300_000,'a checkout is still waiting for its worktree list')
    take()
    assign(2);const stale=assign(3);assign(4);h.fail(1)
    await advance(11)
    assert.deepEqual(take(),[],'waiting for the next due poll costs no source reads')
    await advance(1)
    assert.deepEqual(history(),[['1','launching'],['2','preview'],['3','preview'],['4','preview']])
    assert.equal(attempts.filter(key=>key.includes('/ci/')).length,1,'another rule starts before release')
    assert.equal(passes,13,'only one timer runs, even when start is repeated during the first pass')
    const second=h.store.previews().find(p=>p.key.endsWith('/issue/2'))!
    await assert.rejects(h.store.startPreview(second.id),/checking|starting/)
    await advance(12)
    assert.equal(take().filter(path=>path===issueList).length,4,'one two-list poll per interval')
    assert.equal(attempts.length,2)
    stale.state='closed'
  }finally{held.release();await flush()}
  assert.equal(attempts.length,2,'the original pass has a finite snapshot')
  await advance(1)
  await advance(12)
  assert.deepEqual(history(),[['1','started'],['2','started'],['3','stale'],['4','started']])
  assert.deepEqual(attempts.filter(key=>key.includes('/issue/')).map(key=>key.split('/').at(-1)),['1','2','4'])
  assert.equal(h.launches(),4)
}))

test('a manual preflight occupies the last project slot without blocking discovery on either rule',async()=>fixture(async h=>{
  const assign=issueQueue(h)
  await assignedRule(h)
  const rule=h.store.rules()[0]!
  await h.store.configure('project','owner/repo','default-ci',['actions'])
  await h.store.setMode(h.store.rules().find(r=>r.template==='default-ci')!.id,'automatic')
  h.store.setLimits(rule.id,rule.revision,'',3,1,true)
  h.host.ready=()=>false
  assign(1);await h.store.tick()
  // The host does not count this worker until the end of preflight.
  h.host.ready=()=>true
  const held=barrier(),launch=h.host.launch
  let attempts=0
  h.host.launch=async(...args)=>{attempts++;await held.wait;return launch(...args)}
  const manual=h.store.startPreview(h.store.previews()[0]!.id)
  try{
    await flush()
    h.advance();assign(2);h.fail(1)
    await h.store.tick()
    assert.equal(attempts,1)
    assert.deepEqual(h.store.previews().map(p=>p.state),['preview','preview','launching'])
  }finally{held.release();await manual}
  await h.store.tick()
  await h.store.tick()
  assert.equal(h.launches(),3,'both queued items remain eligible without a refusal delay')
}))

test('a second native rule cannot take the last slot while the first revalidates',async()=>fixture(async h=>{
  await assignedRule(h)
  const rule=h.store.rules()[0]!
  h.store.setLimits(rule.id,rule.revision,'',3,1,true)
  await h.store.configure('project','owner/repo','default-ci',['actions'])
  const ci=h.store.rules().find(r=>r.template==='default-ci')!
  await h.store.setMode(ci.id,'automatic',ci.revision,h.store.projectLimits('project').version)
  h.host.ready=()=>false
  h.assign();h.fail(1);await h.store.tick()
  const held=barrier(),order:string[]=[],launch=h.host.launch
  h.host.ready=()=>true
  h.host.launch=async(...args)=>{order.push(args[0].template);return launch(...args)}
  h.block(()=>held.wait)
  const first=h.store.tick()
  try{
    await flush()
    assert.deepEqual(order,[],'the slower check keeps its place')
  }finally{held.release();await first}
  await h.store.tick()
  assert.deepEqual(order,['assigned-issue','default-ci'])
}))

test('a manual investigation reports a slot lost during revalidation and can start when it returns',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  h.assign();await h.store.tick()
  const preview=h.store.previews()[0]!
  h.block(async()=>{h.host.ready=()=>false})
  await assert.rejects(h.store.startPreview(preview.id),/available project slots/)
  assert.equal(h.launches(),0)
  assert.equal(h.store.rules()[0]!.dayLaunches,0)
  assert.deepEqual(h.store.previews(),[preview])
  h.host.ready=()=>true
  await h.store.startPreview(preview.id)
  assert.equal(h.launches(),1)
}))

test('a dispatch guards rule edits and rechecks capacity after awaiting fresh evidence',async()=>fixture(async h=>{
  await assignedRule(h)
  const rule=h.store.rules()[0]!
  h.host.ready=()=>false
  h.assign();await h.store.tick()
  h.host.ready=()=>true
  const held=barrier()
  h.block(()=>held.wait)
  const first=h.store.tick()
  try{
    await flush()
    assert.throws(()=>h.store.setLimits(rule.id,rule.revision,'',1,1,true),/busy/)
    await assert.rejects(h.store.remove(rule.id),/checking/)
    h.host.ready=()=>false
  }finally{held.release();await first}
  assert.equal(h.store.previews()[0]!.state,'preview')
  assert.equal(h.store.rules()[0]!.launches,0)
  h.host.ready=()=>true
  await h.store.tick()
  assert.equal(h.launches(),1)
}))

for(const refused of [false,true])test(`a native competitor waits for a slow claim, refused=${refused}`,async()=>fixture(async h=>{
  for(let i=0;i<2;i++){
    await h.store.configure('project','owner/repo','default-ci',['actions'])
    await h.store.setMode(h.store.rules().at(-1)!.id,'automatic')
  }
  const held=barrier(),launch=h.host.launch
  let attempts=0
  h.host.launch=async(...args)=>{
    if(++attempts===1){
      await held.wait
      if(refused)throw new AutomationLaunchRefused('No worktree created')
    }
    return launch(...args)
  }
  h.fail(1)
  const first=h.store.tick()
  try{
    await flush()
    h.advance();await h.store.tick()
    assert.equal(attempts,1)
    assert.deepEqual(h.store.previews().map(p=>p.state),['preview','launching'])
  }finally{held.release();await first}
  await h.store.tick()
  assert.deepEqual(h.store.previews().map(p=>p.state),refused?['started','preview']:['overlap','started'])
  assert.equal(h.launches(),1)
}))

test('a reassignment during a slow start is recorded once and cannot start beside the original',async()=>fixture(async h=>{
  await assignedRule(h)
  const held=barrier(),launch=h.host.launch
  h.host.launch=async(...args)=>{await held.wait;return launch(...args)}
  h.assign(1)
  const first=h.store.tick()
  try{
    await flush()
    h.advance();h.assign(2);await h.store.tick()
    h.advance();await h.store.tick()
    assert.deepEqual(h.store.previews().map(p=>p.state),['preview','launching'])
    assert.equal(new Set(h.store.previews().map(p=>p.version)).size,2)
  }finally{held.release();await first}
  await h.store.tick()
  assert.deepEqual(h.store.previews().map(p=>p.state),['overlap','started'])
  assert.equal(h.launches(),1)
}))

test('a pause during a slow launch invalidates the rest of its pass even after Resume',async()=>fixture(async h=>{
  const assign=issueQueue(h)
  await assignedRule(h)
  const held=barrier(),launch=h.host.launch
  h.host.launch=async(...args)=>{
    await held.wait
    if(!args[2]())throw new AutomationLaunchRefused('Paused')
    return launch(...args)
  }
  assign(1);assign(2)
  const first=h.store.tick()
  try{
    await flush()
    await h.store.setPaused(true)
    h.advance();assign(3);await h.store.tick()
    assert.equal(h.store.previews().length,2)
    await h.store.setPaused(false)
    await h.store.tick()
  }finally{held.release();await first}
  assert.equal(h.launches(),0)
  assert.deepEqual(h.store.previews().map(p=>p.state),['preview','preview','preview'])
  await h.store.tick()
  assert.equal(h.launches(),2,'only the cancelled start has a retry delay')
}))

function reviewerPool(h:Awaited<ReturnType<typeof setup>>,required:(project:string)=>number=()=>2){
  const pool={free:0,limit:8,available:()=>pool.free,groupLimit:()=>pool.limit,refusal:()=>null,required,
    usage:()=>({used:8-pool.free,limit:8,listLimit:pool.limit,meetingLimit:8})}
  h.host.reviewers=pool
  return pool
}

function deliveryQueue(h:Awaited<ReturnType<typeof setup>>){
  const assign=issueQueue(h)
  const seats=new Map<string,number>()
  const pool=reviewerPool(h,project=>seats.get(project)??2)
  const attempts:string[]=[]
  h.host.launch=async(rule,event,authorized,_reserve,_recheck,_checkpoint,check)=>{
    check!()
    assert.ok(authorized())
    attempts.push(rule.projectId+'/'+event.key.split('/').at(-1))
    return {deliveryBranch:'desktop-delivery'}
  }
  async function add(project='project',size=2,automatic=true){
    seats.set(project,size)
    await h.store.configure(project,'owner/repo','assigned-issue',['assigner'],undefined,deliveryChoice)
    const rule=h.store.rules().at(-1)!
    if(automatic)await h.store.setMode(rule.id,'automatic',rule.revision)
    return h.store.rules().find(r=>r.id===rule.id)!
  }
  return {pool,add,assign,attempts}
}

test('status separates mixed delivery waits, visit order, live usage and actual retry gates',async()=>fixture(async h=>{
  const {pool,add,assign}=deliveryQueue(h)
  const rule=await add()
  h.host.capacity=()=>({active:0,tabLimit:10})
  pool.free=2
  const launch=h.host.launch
  h.host.launch=async()=>{
    pool.free=1
    throw new AutomationLaunchRefused('Check Git')
  }
  assign(8);assign(3);assign(5)
  await h.store.tick()
  const history=h.store.previews()
  const status=()=>h.store.views()[0]!.status!
  const view=status()
  const byId=new Map(history.map(p=>[p.id,p.key.split('/').at(-1)]))
  assert.deepEqual(view.queue.map(p=>byId.get(p.id)),['8','3','5'],'insertion order breaks delivery time ties')
  assert.deepEqual(view.queue.map(p=>p.reasons),[['reviewers','refused'],['reviewers'],['reviewers']])
  assert.deepEqual(view.queue.map(p=>!!p.showRefusal),[true,false,false],'only the active checkout error is a current diagnostic')
  assert.ok(view.queue.every(p=>p.retryAt===undefined),'no promised time while seats are unavailable')
  assert.deepEqual(view.reviewers,{used:7,limit:8,needed:2,listLimit:8,meetingLimit:8})
  const reads=h.reads()
  pool.free=2
  const eligible=status()
  assert.deepEqual(eligible.queue.map(p=>p.reasons),[['refused'],['check'],['check']])
  assert.deepEqual(eligible.queue.map(p=>!!p.showRefusal),[true,false,false])
  assert.equal(eligible.queue[0]!.retryAt,h.host.now!()+120_000)
  assert.equal(h.reads(),reads,'opening a view never reads GitHub')
  assert.deepEqual(h.store.previews(),history,'the view leaves stored evidence untouched')
  h.host.capacity=()=>({active:2,tabLimit:10})
  assert.deepEqual(status().queue[0]?.reasons,['workers','refused'])
  h.host.capacity=()=>({active:0,tabLimit:10})
  h.host.projectBlock=()=>'storage'
  assert.deepEqual(status().queue[1]?.reasons,['storage'])
  h.host.projectBlock=()=>'saved-tabs'
  assert.deepEqual(status().queue[1]?.reasons,['saved-tabs'])
  delete h.host.projectBlock
  pool.limit=1
  assert.deepEqual(status().queue[1]?.reasons,['reviewer-limit'])
  pool.limit=8
  h.host.launch=launch
  await h.store.setPaused(true,'project')
  assert.ok(status().queue.every(p=>p.reasons.includes('project-paused')&&p.retryAt===undefined))
  await h.store.setPaused(false,'project')
  pool.free=4
  await h.store.tick()
  assert.deepEqual(status().queue.map(p=>byId.get(p.id)),['8'],'later items may go ahead')
  h.advance()
  await h.store.tick()
  assert.deepEqual(status().queue,[])
  assert.deepEqual(status().conditions,['daily'],'all three daily starts have now been used')
  h.advance(86_400_000)
  assert.deepEqual(status().conditions,[])
  await h.store.setMode(rule.id,'off',rule.revision)
  assert.deepEqual(status().conditions,['off'])
}))

test('a failed WSL poll preserves the last complete poll and overlaps a later item delay',async()=>fixture(async h=>{
  const {pool,assign,add}=deliveryQueue(h)
  let offline=false
  h.host.source=async()=>{
    if(offline)throw new WorkflowSourceError('Distribution not running. Start it in WSL to resume polling.')
    return {api:h.host.api,owner:'1'.repeat(64)}
  }
  pool.free=2
  const rule=await add()
  const view=()=>h.store.views()[0]!
  assert.equal(view().lastPollAt,undefined)
  assert.ok(view().status!.conditions.includes('startup'))
  assign(9)
  h.host.ready=()=>false
  await h.store.tick()
  const poll=h.host.now!()
  assert.equal(view().lastPollAt,poll)
  h.advance()
  offline=true
  await h.store.tick()
  const failure=view().status!.source!
  assert.match(failure.message,/Start it in WSL/)
  assert.equal(failure.retryAt,h.host.now!()+120_000)
  assert.deepEqual(h.store.polling().retries,[{scope:'GitHub source',ruleId:rule.id,lastPoll:poll,retryAt:failure.retryAt}])
  assert.equal(view().lastPollAt,poll)
  offline=false
  h.host.ready=()=>true
  h.advance(30_000)
  h.host.launch=async()=>{throw new AutomationLaunchRefused('Check Git')}
  await h.store.startPreview(h.store.previews()[0]!.id)
  const delayed=view().status!.queue[0]!
  assert.deepEqual(delayed.reasons,['source','refused'])
  assert.equal(delayed.retryAt,h.host.now!()+120_000)
  assert.equal(view().lastPollAt,poll,'explicit one-item revalidation is not a poll')
  h.advance(90_001)
  await h.store.tick()
  assert.equal(view().status!.source,undefined)
  assert.deepEqual(h.store.polling().retries,[])
  assert.deepEqual(view().status!.queue[0]?.reasons,['refused'])
  assert.equal(view().lastPollAt,h.host.now!())
  h.reopen()
  assert.equal(h.store.polling().lastPoll,null,'the transient failure panel is scoped to this session')
  assert.equal(view().lastPollAt,h.host.now!())
  assert.equal(view().status!.queue[0]?.retryAt,undefined,'memory-only delays do not survive restart')
  await h.store.setMode(rule.id,'preview',rule.revision)
  assert.equal(view().lastPollAt,undefined,'a new baseline starts a fresh revision')
  assert.deepEqual(view().status!.manual,[],'the previous revision is history')
}))

test('snapshot reuses project checks without resolving idle delivery folders on each broadcast',async()=>fixture(async h=>{
  const {add}=deliveryQueue(h)
  await add()
  await h.store.tick()
  const scope=h.host.scopeKey
  let checks=0
  h.host.scopeKey=()=>{checks++;return null}
  for(let i=0;i<10;i++)h.store.snapshot()
  assert.equal(checks,0)
  h.advance()
  await h.store.tick()
  assert.equal(checks,1)
  assert.ok(h.store.snapshot().rules[0]?.status?.conditions.includes('unavailable'))
  assert.equal(checks,1)
  h.host.scopeKey=scope
  h.advance()
  await h.store.tick()
  assert.ok(!h.store.views()[0]?.status?.conditions.includes('unavailable'))
}))

test('a manual delivery keeps its refusal through time and restart but clears a resolved capacity wait',async()=>fixture(async h=>{
  const {add,assign,pool}=deliveryQueue(h)
  await add('project',2,false)
  assign(1)
  await h.store.tick()
  pool.free=2
  const id=h.store.previews()[0]!.id
  h.host.launch=async()=>{throw new AutomationLaunchRefused('Check Git')}
  await h.store.startPreview(id)
  const manual=()=>h.store.snapshot().rules[0]!.status!.manual[0]!
  assert.equal(manual().showRefusal,true)
  h.advance()
  assert.equal(manual().showRefusal,true)
  h.reopen()
  await h.store.tick()
  assert.equal(h.store.previews()[0]?.refusal,'Check Git')
  assert.equal(manual().showRefusal,true)
  pool.free=0
  await assert.rejects(h.store.startPreview(id),/Waiting/)
  assert.ok(manual().reasons.includes('reviewers'))
  pool.free=2
  h.reopen()
  await h.store.tick()
  assert.deepEqual(manual().reasons,['start'])
  assert.equal(manual().showRefusal,undefined)
}))

test('a launch using the last reviewer seats does not wait on its own hold',async()=>fixture(async h=>{
  const {add,assign,pool}=deliveryQueue(h)
  await add()
  assign(1)
  pool.free=2
  const launch=h.host.launch
  let during:ReturnType<typeof h.store.views>[number]|undefined
  h.host.launch=async(...args)=>{
    during=h.store.snapshot().rules[0]
    return launch(...args)
  }
  await h.store.tick()
  assert.equal(during?.status?.launching.length,1)
  assert.deepEqual(during?.status?.conditions,[])
  assert.deepEqual(during?.status?.queue,[])
}))

test('a shared cooldown bounds a pending check even without a failure of its own source',async()=>fixture(async h=>{
  const budget=h.host.budget=new GithubPollBudget(h.host.now)
  h.reopen()
  const {add,assign,pool}=deliveryQueue(h)
  await add()
  assign(1)
  await h.store.tick()
  budget.backoff(new GithubReadFailed(429,true))
  const waiting=()=>h.store.snapshot().rules[0]!.status!.queue[0]!
  assert.deepEqual(waiting().reasons,['reviewers','cooldown'])
  assert.equal(waiting().retryAt,undefined)
  pool.free=2
  assert.deepEqual(waiting().reasons,['cooldown'])
  assert.equal(waiting().retryAt,budget.limitedUntil)
  assert.equal(h.store.snapshot().previews[0]?.nextRetryAt,budget.limitedUntil)
  h.advance(300_000)
  assert.deepEqual(waiting().reasons,['check'])
  assert.equal(h.store.snapshot().previews[0]?.nextRetryAt,undefined)
}))

test('actual published status follows revalidation, launch, refusal and cleanup without double counting',async()=>fixture(async h=>{
  const {pool,assign,add}=deliveryQueue(h)
  pool.free=2
  await add()
  assign(1);assign(2)
  const view=()=>h.store.views()[0]!
  let last=view(),updates=0
  h.host.changed=()=>{last=view();updates++}
  const read=barrier(),launch=barrier()
  const api=h.host.api
  h.host.api=async(path,paged)=>{
    if(path.endsWith('/issues/1'))await read.wait
    return api(path,paged)
  }
  h.host.launch=async(_rule,event,_authorized,_reserve,_recheck,_checkpoint,check)=>{
    check!()
    if(event.key.endsWith('/1')){
      h.host.capacity=()=>({active:1,tabLimit:10})
      await launch.wait
      return {deliveryBranch:'desktop-delivery'}
    }
    throw new AutomationLaunchRefused('Checkout failed')
  }
  const tick=h.store.tick()
  try{
    await flush();await flush()
    const [second,first]=h.store.previews()
    assert.deepEqual(last.status?.launching,[first!.id])
    assert.deepEqual(last.status?.queue.map(p=>p.id),[second!.id])
    assert.equal(last.capacity!.active,0)
    assert.equal(last.status!.reviewers!.used,6,'temporary holds are not real shared seats')
    read.release()
    await flush()
    assert.equal(view().capacity!.active,1)
    assert.deepEqual(view().status!.launching,[first!.id])
    assert.ok(!view().status!.conditions.includes('workers'))
    // The first group still counts against this pass after its setup finishes.
    pool.free=4
  }finally{read.release();launch.release();await tick}
  await flush()
  assert.deepEqual(last.status!.launching,[])
  assert.deepEqual(last.status!.queue[0]?.reasons,['refused'])
  assert.equal(last.status!.queue[0]?.retryAt,h.host.now!()+120_000)
  const before=updates
  await h.store.tick();await flush()
  assert.equal(updates,before,'unchanged scheduler passes are silent')
  h.host.launch=async()=>({deliveryBranch:'desktop-second'})
  h.advance()
  await h.store.tick();await flush()
  assert.deepEqual(last.status!.launching,[])
  assert.deepEqual(last.status!.queue,[])
  assert.deepEqual(last.status!.conditions,[])
}))

test('status distinguishes missing CLI, changed investigation settings, manual work and a paused clock rollover',async t=>fixture(async h=>{
  const assign=issueQueue(h)
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  const rule=h.store.rules()[0]!
  h.store.setLimits(rule.id,rule.revision,'',1,2,false)
  assign(1);assign(2)
  t.mock.timers.enable({apis:['setTimeout']})
  const view=()=>h.store.views()[0]!.status!
  let last=view()
  h.host.changed=()=>{last=view()}
  h.store.start()
  await flush()
  assert.equal(last.manual.length,2)
  assert.deepEqual(last.queue,[])
  const getScope=h.host.scopeKey
  h.host.scopeKey=()=>null
  h.advance();await h.store.tick()
  assert.deepEqual(view().manual[0]?.reasons,['unavailable','start'])
  h.host.scopeKey=()=>'b'.repeat(64)
  h.advance();await h.store.tick()
  assert.deepEqual(view().manual[0]?.reasons,['settings','start'])
  h.host.scopeKey=getScope
  await h.store.startPreview(last.manual[0]!.id)
  await h.store.setPaused(true)
  await flush()
  assert.deepEqual(last.manual[0]?.reasons,['paused','daily','start'],'even an unvisited preview waits for daily budget')
  h.advance(86_400_000)
  t.mock.timers.tick(10_000)
  await flush()
  assert.deepEqual(last.manual[0]?.reasons,['paused','start'],'reset without a poll or DB write')
}))

test('uncertain launches have their own recovery links across mode changes, cleared after retry',async()=>fixture(async h=>{
  const id=await uncertainIssue(h)
  const view=()=>h.store.views()[0]!
  assert.deepEqual(view().status!.queue,[])
  assert.deepEqual(view().status!.uncertain,[id])
  await h.store.setMode(view().id,'preview',view().revision)
  assert.deepEqual(view().status!.uncertain,[id])
  const {confirmation}=await h.store.inspectIssue(id)
  assert.ok(confirmation)
  h.host.launch=async()=>({deliveryBranch:'desktop-retry'})
  await h.store.retryIssue(id,confirmation)
  assert.deepEqual(view().status!.uncertain,[])
  assert.deepEqual(view().status!.launching,[])
}))

test('a delivery holds its reviewer seats across polls and a larger pool wakes another rule before release',async t=>fixture(async h=>{
  const {pool,add,assign,attempts}=deliveryQueue(h)
  await add('held')
  assign(1)
  const other=await add('other')
  const held=barrier(),launch=h.host.launch
  h.host.launch=async(...args)=>{
    if(args[0].projectId==='held')await held.wait
    return launch(...args)
  }
  const waiting=()=>h.store.previews().filter(p=>p.ruleId===other.id)
  pool.free=2
  t.mock.timers.enable({apis:['setTimeout']})
  h.store.start()
  try{
    await flush()
    assert.equal(h.store.previews()[0]!.state,'launching')
    h.advance();assign(2)
    t.mock.timers.tick(10000);await flush()
    assert.equal(waiting().length,1)
    assert.match(waiting()[0]!.refusal!,/Waiting for 2/)
    assert.deepEqual(attempts,[])
    pool.free=4
    h.store.reviewerCapacityChanged()
    t.mock.timers.tick(1);await flush()
    assert.deepEqual(attempts,['other/2'])
    assert.equal(waiting()[0]!.state,'started')
  }finally{held.release();await flush()}
  assert.deepEqual(attempts,['other/2','held/1'])
  await h.store.tick()
  assert.deepEqual(attempts,['other/2','held/1'])
}))

test('reviewer capacity released during a slow discovery wakes once after the poll finishes',async t=>fixture(async h=>{
  const {pool,add,assign,attempts}=deliveryQueue(h)
  await add()
  await h.store.configure('other','owner/repo','default-ci',['actions'])
  assign(1);h.advance()
  const held=barrier(),api=h.host.api
  let passes=0
  h.host.closeCompleted=async()=>{passes++}
  h.host.api=async(path,paged)=>{
    if(path.endsWith('/check-runs?per_page=100'))await held.wait
    return api(path,paged)
  }
  t.mock.timers.enable({apis:['setTimeout']})
  h.store.start()
  try{
    await flush()
    assert.match(h.store.previews()[0]!.refusal!,/Waiting for 2/)
    pool.free=2
    for(let i=0;i<4;i++)h.store.reviewerCapacityChanged()
    t.mock.timers.tick(10000);await flush()
    assert.equal(passes,1)
    assert.deepEqual(attempts,[])
  }finally{held.release();await flush()}
  t.mock.timers.tick(1);await flush()
  assert.equal(passes,2)
  assert.deepEqual(attempts,['project/1'])
}))

test('a later poll cannot reset the reviewer budget of an unfinished dispatch pass',async()=>fixture(async h=>{
  const {pool,add,assign,attempts}=deliveryQueue(h)
  await add()
  assign(1);assign(2)
  pool.free=2
  const held=barrier(),launch=h.host.launch
  h.host.launch=async(...args)=>{await held.wait;return launch(...args)}
  const first=h.store.tick()
  try{
    await flush()
    h.advance();await h.store.tick()
    assert.deepEqual(h.store.previews().map(p=>p.state),['preview','launching'])
  }finally{held.release();await first}
  assert.deepEqual(attempts,['project/1'])
  await h.store.tick()
  assert.deepEqual(attempts,['project/1','project/2'])
}))

test('a later pass can reuse completed seats without taking seats from an older setup',async()=>fixture(async h=>{
  const {pool,add,assign,attempts}=deliveryQueue(h)
  await add('first')
  assign(1);assign(2)
  await add('next')
  pool.free=4
  const older=barrier(),later=barrier(),launch=h.host.launch
  h.host.launch=async(...args)=>{
    if(args[1].key.endsWith('/2'))await older.wait
    if(args[1].key.endsWith('/3'))await later.wait
    return launch(...args)
  }
  const first=h.store.tick()
  let next:Promise<void>|undefined
  try{
    await flush()
    assert.deepEqual(attempts,['first/1'])
    h.advance();assign(3)
    next=h.store.tick();await flush()
    assert.equal(h.store.previews().filter(p=>p.state==='launching').length,2)
    older.release();await first
    assert.deepEqual(attempts,['first/1','first/2'])
  }finally{older.release();later.release();await Promise.all([first,next])}
  assert.deepEqual(attempts,['first/1','first/2','next/3'])
}))

test('a partial reviewer group waits without repeated setup, writes or budget use and unrelated work proceeds',async()=>fixture(async h=>{
  const {pool,add,assign,attempts}=deliveryQueue(h)
  const delivery=await add()
  await h.store.configure('other','owner/repo','default-ci',['actions'])
  await h.store.setMode(h.store.rules().find(r=>!r.delivery)!.id,'automatic')
  const launch=h.host.launch
  h.host.launch=async(...args)=>args[0].delivery?launch(...args):{sessionId:'ci',taskId:'ci'}
  let writes=0,reads=0
  h.host.changed=()=>{writes++}
  const api=h.host.api
  h.host.api=async(path,paged)=>{reads++;return api(path,paged)}
  pool.free=1
  const stale=assign(1)
  assign(2);assign(3);h.fail(1);h.advance()
  await h.store.tick()
  assert.equal(h.store.previews().find(p=>!p.delivery)?.state,'started')
  const waiting=()=>h.store.previews().filter(p=>p.ruleId===delivery.id).reverse()
  assert.equal(waiting().length,3)
  for(const p of waiting()){
    assert.equal(p.state,'preview')
    assert.match(p.refusal!,/Waiting for 2 hidden reviewer slots/)
  }
  const before={writes,reads}
  for(let i=0;i<4;i++){h.advance(10000);await h.store.tick()}
  assert.deepEqual({writes,reads},before)
  assert.deepEqual(attempts,[])
  const usage=()=>h.store.rules().find(r=>r.id===delivery.id)!
  assert.equal(usage().launches,0)
  assert.equal(usage().dayLaunches,0)
  stale.assignees=[]
  pool.free=2
  await h.store.tick()
  assert.deepEqual(waiting().map(p=>p.state),['stale','started','preview'])
  assert.equal(waiting()[0]!.refusal,undefined)
  assert.equal(waiting()[1]!.refusal,undefined)
  assert.deepEqual(attempts,['project/2'])
  await h.store.tick()
  assert.deepEqual(attempts,['project/2','project/3'])
  assert.equal(usage().dayLaunches,2)
}))

for(const outcome of ['fits','partial','paused','busy','delayed'] as const)
  test('reviewer seats go to the oldest eligible full group across rules: '+outcome,async()=>fixture(async h=>{
    const {pool,add,assign,attempts}=deliveryQueue(h)
    const older=await add('older',3)
    assign(1)
    await h.store.tick()
    await add('younger',2)
    h.advance()
    assign(2)
    await h.store.tick()
    if(outcome==='paused')await h.store.setPaused(true,'older')
    if(outcome==='busy')h.host.ready=project=>project!=='older'
    if(outcome==='delayed'){
      pool.free=3
      const launch=h.host.launch
      h.host.launch=async()=>{throw new AutomationLaunchRefused('Git unavailable')}
      for(const p of h.store.previews().filter(p=>p.ruleId===older.id))await h.store.startPreview(p.id)
      h.host.launch=launch
    }
    // Updating the older rule puts its row last. Within a rule ties use preview insertion order.
    h.store.setLimits(older.id,older.revision,'',1,1,true)
    assert.equal(h.store.rules()[0]!.projectId,'younger')
    pool.free=outcome==='partial'?2:3
    await h.store.tick()
    assert.deepEqual(attempts,[outcome==='fits'?'older/1':'younger/2'])
    if(outcome==='fits'){
      await h.store.tick()
      assert.deepEqual(attempts,['older/1','younger/2'],'exhausted older rule yields')
    }
  }))

for(const shared of [false,true])test('older deliveries share only the available project slots when taking priority for reviewers, two rules='+shared,async()=>fixture(async h=>{
  const {pool,add,assign,attempts}=deliveryQueue(h)
  const older=await add('older',3)
  const other=shared?await add('older',3):undefined
  assign(1);assign(2)
  await h.store.tick()
  await add('younger',3)
  h.advance(1);assign(3)
  await h.store.tick()
  h.store.setLimits(older.id,older.revision,'',shared?1:3,shared?2:1,true)
  if(other)h.store.setLimits(other.id,other.revision,h.store.projectLimits('older').version,1,2,true)
  assert.equal(h.store.rules()[0]!.projectId,'younger')
  const active=(project:string)=>(shared&&project==='older'?1:0)+attempts.filter(attempt=>attempt.startsWith(project+'/')).length
  h.host.capacity=project=>({active:active(project),tabLimit:10})
  h.host.ready=project=>active(project)<h.store.projectLimits(project).limit
  pool.free=8
  await h.store.tick()
  assert.deepEqual(attempts.sort(),['older/1','younger/3'])
  assert.equal(h.store.previews().find(p=>p.key.endsWith('/3'))!.refusal,undefined)
}))

test('reviewer availability gives the last project slot to the older rule even when both groups fit',async()=>fixture(async h=>{
  const {pool,add,assign,attempts}=deliveryQueue(h)
  const older=await add()
  assign(1)
  await h.store.tick()
  const younger=await add()
  h.advance(1);assign(2)
  await h.store.tick()
  h.store.setLimits(older.id,older.revision,'',3,1,true)
  assert.equal(h.store.rules()[0]!.id,younger.id)
  h.host.capacity=()=>({active:attempts.length,tabLimit:10})
  h.host.ready=()=>attempts.length===0
  pool.free=8
  await h.store.tick()
  assert.deepEqual(attempts,['project/1'])
}))

test('manual delivery reports a project that became busy during assignment revalidation',async()=>fixture(async h=>{
  const {pool,add,assign,attempts}=deliveryQueue(h)
  await add('manual',2,false)
  assign(1)
  await h.store.tick()
  pool.free=2
  h.block(async()=>{h.host.ready=()=>false})
  const id=h.store.previews()[0]!.id
  await assert.rejects(h.store.startPreview(id),/available project slots/)
  assert.equal(h.store.rules()[0]!.launches,0)
  h.host.ready=()=>true
  await h.store.startPreview(id)
  assert.deepEqual(attempts,['manual/1'])
}))

test('a repeated reviewer shortage clears an expired daily limit notice once',async()=>fixture(async h=>{
  const {pool,add,assign}=deliveryQueue(h)
  const rule=await add()
  h.store.setLimits(rule.id,rule.revision,'',1,2,true)
  assign(1);assign(2)
  await h.store.tick()
  const second=()=>h.store.previews().find(p=>p.key.endsWith('/2'))!
  const refusal=second().refusal
  assert.match(refusal!,/Waiting for 2/)
  pool.free=2
  await h.store.tick()
  assert.ok(second().waitUntil)
  pool.free=0
  h.advance(86400000)
  await h.store.tick()
  assert.equal(second().waitUntil,undefined)
  assert.equal(second().refusal,refusal)
  let writes=0
  h.host.changed=()=>{writes++}
  await h.store.tick()
  assert.equal(writes,0)
}))

test('reviewer availability respects each group limit and wakes a larger group on a settings change',async t=>fixture(async h=>{
  const {pool,add,assign,attempts}=deliveryQueue(h)
  const older=await add('older',3)
  assign(1)
  await h.store.tick()
  const younger=await add('younger',2)
  h.store.setLimits(younger.id,younger.revision,'',3,3,true)
  h.advance(1)
  assign(2);assign(3);assign(4)
  await h.store.tick()
  h.store.setLimits(older.id,older.revision,'',1,1,true)
  pool.free=4
  pool.limit=2
  t.mock.timers.enable({apis:['setTimeout']})
  h.store.start()
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(attempts,['younger/2','younger/3'])
  assert.equal(h.store.rules().find(r=>r.id===older.id)!.dayLaunches,0)
  // The third waiting pair still sees four shared slots. Only the group of three sees an increase.
  pool.limit=3
  h.store.reviewerCapacityChanged()
  t.mock.timers.tick(1)
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(attempts,['younger/2','younger/3','older/1'])
}))

for(const stale of [true,false])test('reviewer availability wakes an issue that yielded priority, older issue stale='+stale,async t=>fixture(async h=>{
  const {pool,add,assign,attempts}=deliveryQueue(h)
  const older=await add('older')
  const issue=assign(1)
  await h.store.tick()
  await add('younger')
  h.advance(1)
  assign(2)
  await h.store.tick()
  h.store.setLimits(older.id,older.revision,'',1,1,true)
  if(stale)issue.assignees=[]
  pool.free=2
  t.mock.timers.enable({apis:['setTimeout']})
  h.store.start()
  await new Promise(resolve=>setImmediate(resolve))
  if(!stale){
    assert.deepEqual(attempts,['older/1'])
    pool.free=4
    h.store.reviewerCapacityChanged()
  }
  t.mock.timers.tick(1)
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(attempts,stale?['younger/2']:['older/1','younger/2'])
}))

for(const limit of ['worker','daily','neither'] as const)
  test('parallel Linux reviewer priority accounts for the start in progress, limiting factor: '+limit,async()=>fixture(async h=>{
    const {pool,add,assign,attempts}=deliveryQueue(h)
    h.host.source=async project=>({api:h.host.api,owner:(project==='older'?'1':'2').repeat(64)})
    const older=await add('older',3)
    h.store.setLimits(older.id,older.revision,'',limit==='daily'?1:3,limit==='worker'?1:3,true)
    assign(1);assign(2)
    await h.store.tick()
    await add('younger',3)
    h.advance(1);assign(3)
    await h.store.tick()
    const active=(project:string)=>attempts.filter(attempt=>attempt.startsWith(project+'/')).length
    h.host.capacity=project=>({active:active(project),tabLimit:10})
    h.host.ready=project=>active(project)<h.store.projectLimits(project).limit
    assert.equal(h.store.rules()[0]!.projectId,'older')
    pool.free=8
    await h.store.tick()
    // The second older issue deserves priority only if the first leaves it a worker and a daily start.
    assert.deepEqual(attempts.sort(),['older/1',limit==='neither'?'older/2':'younger/3'])
  }))

test('parallel Linux reviewer priority does not count a reserved start or active worker twice',async()=>fixture(async h=>{
  const {pool,add,assign,attempts}=deliveryQueue(h)
  let claimed!:()=>void,delay=false
  const worker=new Promise<void>(resolve=>{claimed=resolve})
  h.host.source=async project=>{
    if(delay&&project==='younger')await worker
    return {api:h.host.api,owner:(project==='older'?'1':'2').repeat(64)}
  }
  const older=await add('older',3)
  h.store.setLimits(older.id,older.revision,'',2,2,true)
  assign(1);assign(2)
  await h.store.tick()
  await add('younger',3)
  h.advance(1);assign(3)
  const launch=h.host.launch
  h.host.capacity=project=>({active:attempts.filter(s=>s.startsWith(project+'/')).length,tabLimit:10})
  const younger=()=>h.store.views().find(r=>r.projectId==='younger')!.status!
  let yielded=false
  h.host.changed=()=>{if(younger().queue[0]?.reasons.includes('older-delivery'))yielded=true}
  h.host.launch=async(...args)=>{
    const result=await launch(...args)
    // The host now counts the first worker. Discover issue 3 while its checkout is still being made.
    claimed()
    await new Promise(resolve=>setImmediate(resolve))
    return result
  }
  delay=true
  pool.free=8
  await h.store.tick()
  assert.deepEqual(attempts,['older/1','older/2'])
  assert.match(h.store.previews().find(p=>p.key.endsWith('/3'))!.refusal!,/older issue delivery/)
  assert.ok(yielded,'the live pass reports the decision while the older delivery starts')
  assert.deepEqual(younger().queue[0]?.reasons,['check'],'priority is reconsidered on the next pass')
}))

for(const free of [3,4])test('parallel Linux delivery requests share '+free+' seats and never retry an uncertain start',async()=>fixture(async h=>{
  const {pool,add,assign,attempts}=deliveryQueue(h)
  pool.limit=2 // Per-group limits do not cap the total number of reviewers across groups.
  h.host.source=async project=>({
    owner:(project==='one'?'1':'2').repeat(64),
    api:async(path,paged)=>{
      if(path===issueList){
        const [issues]=await h.host.api(path,paged) as {number:number}[][]
        return [issues!.filter(issue=>issue.number===(project==='one'?1:2))]
      }
      return h.host.api(path,paged)
    },
  })
  await add('one')
  await add('two')
  assign(1);assign(2)
  await h.store.tick()
  const launch=h.host.launch
  let concurrent=0,peak=0
  h.host.launch=async(...args)=>{
    peak=Math.max(peak,++concurrent)
    await new Promise(resolve=>setImmediate(resolve))
    concurrent--
    const result=await launch(...args)
    if(attempts.length===1)throw new Error('Lost receipt')
    return result
  }
  pool.free=free
  await h.store.tick()
  assert.equal(peak,Math.floor(free/2))
  assert.equal(attempts.length,peak)
  await h.store.tick()
  assert.deepEqual(attempts.sort(),['one/1','two/2'])
  assert.deepEqual(h.store.previews().map(p=>p.state).sort(),['started','uncertain'])
  assert.deepEqual(h.store.rules().map(r=>r.dayLaunches),[1,1])
}))

test('concurrent manual and automatic delivery attempts share holds, released on cancellation',async()=>fixture(async h=>{
  const {pool,add,assign,attempts}=deliveryQueue(h)
  const manual=await add('manual',2,false)
  assign(1)
  await h.store.tick()
  await add('auto')
  assign(2)
  pool.free=3
  let started!:()=>void,finish!:()=>void
  const reading=new Promise<void>(resolve=>{started=resolve})
  h.block(async()=>{started();await new Promise<void>(resolve=>{finish=resolve})})
  const first=h.store.startPreview(h.store.previews()[0]!.id)
  await reading
  try{
    await h.store.tick()
    assert.deepEqual(attempts,[])
    assert.match(h.store.previews().find(p=>p.ruleId!==manual.id)!.refusal!,/Waiting/)
    await h.store.setPaused(true,'manual')
    await h.store.setPaused(false,'manual')
  }finally{finish();await first}
  await h.store.tick()
  assert.deepEqual(attempts,['auto/2'])
  assert.equal(h.store.rules().find(r=>r.id===manual.id)!.launches,0)
}))

for(const manual of [false,true])test('losing reviewer seats in preflight refunds ownership without a new launch delay, manual='+manual,async()=>fixture(async h=>{
  const {pool,add,assign,attempts}=deliveryQueue(h)
  await add('project',2,!manual)
  assign(1)
  await h.store.tick()
  const preview=()=>h.store.previews()[0]!
  if(manual)await assert.rejects(h.store.startPreview(preview().id),/Waiting for 2/)
  const launch=h.host.launch
  h.host.launch=async(...args)=>{pool.free=1;return launch(...args)}
  pool.free=2
  if(manual)await assert.rejects(h.store.startPreview(preview().id),/Waiting for 2/)
  else await h.store.tick()
  assert.equal(preview().state,'preview')
  assert.match(preview().refusal!,/Waiting for 2/)
  assert.equal(h.store.rules()[0]!.launches,0)
  assert.equal(h.store.rules()[0]!.dayLaunches,0)
  const pending=()=>h.store.views()[0]!.status![manual?'manual':'queue'][0]!
  assert.ok(pending().reasons.includes('reviewers'))
  h.host.launch=launch
  pool.free=2
  assert.deepEqual(pending().reasons,[manual?'start':'check'])
  assert.equal(pending().showRefusal,undefined,'recovered capacity clears the warning before the next launch')
  await h.store.tick()
  if(manual){
    assert.deepEqual(attempts,[])
    await h.store.startPreview(preview().id)
  }
  assert.deepEqual(attempts,['project/1'])
  assert.equal(h.store.rules()[0]!.launches,1)
  assert.equal(preview().refusal,undefined)
}))

for(const when of ['during a tick','idle','missed notification','stopped'] as const)
  test('reviewer availability coalesces through the scheduler: '+when,async t=>fixture(async h=>{
    const {pool,add,assign,attempts}=deliveryQueue(h)
    await add()
    assign(1)
    const flush=()=>new Promise<void>(resolve=>setImmediate(resolve))
    t.mock.timers.enable({apis:['setTimeout']})
    let passes=0
    h.host.closeCompleted=async()=>{passes++}
    const release=()=>{
      pool.free=2
      for(let i=0;i<4;i++)h.store.reviewerCapacityChanged()
    }
    h.host.changed=()=>{
      if(when==='during a tick'&&h.store.previews()[0]?.refusal)release()
    }
    h.store.reviewerCapacityChanged()
    t.mock.timers.tick(1)
    await flush()
    assert.equal(passes,0,'no wake before startup')
    h.store.start()
    h.store.start()
    await flush()
    assert.equal(passes,1)
    if(when==='idle'){
      pool.free=1
      h.store.reviewerCapacityChanged()
      t.mock.timers.tick(1)
      await flush()
      assert.equal(passes,1,'the group still does not fit')
    }
    if(when==='missed notification'){
      pool.free=2
      t.mock.timers.tick(9999)
      await flush()
    }else if(when!=='during a tick')release()
    assert.equal(passes,1,'no synchronous re-entry')
    if(when==='stopped'){h.store.stop();release()}
    t.mock.timers.tick(1)
    await flush()
    t.mock.timers.tick(1)
    await flush()
    assert.equal(passes,when==='stopped'?1:2)
    assert.deepEqual(attempts,when==='stopped'?[]:['project/1'])
    assert.equal(h.store.failed,false)
    h.store.stop()
    t.mock.timers.tick(20000)
    await flush()
    assert.equal(passes,when==='stopped'?1:2)
  }))

for(const refused of [false,true])test('an issue already starting cannot claim priority twice or wake the scheduler repeatedly, refused='+refused,async t=>fixture(async h=>{
  const {pool,add,assign,attempts}=deliveryQueue(h)
  const manual=await add('manual',3,false)
  const older=await add('older',3)
  assign(1)
  await h.store.tick()
  await add('younger',3)
  h.advance(1)
  assign(2)
  await h.store.tick()
  // Run younger first. The other copy of issue 1 would leave fewer than three seats for issue 2.
  h.store.setLimits(older.id,older.revision,'',1,1,true)
  pool.free=8
  let finish!:()=>void,passes=0
  const launch=h.host.launch
  h.host.launch=async(...args)=>{
    if(args[0].id===manual.id){
      await new Promise<void>(resolve=>{finish=resolve})
      if(refused)throw new AutomationLaunchRefused('Git unavailable')
    }
    return launch(...args)
  }
  h.host.closeCompleted=async()=>{passes++}
  const flush=()=>new Promise<void>(resolve=>setImmediate(resolve))
  t.mock.timers.enable({apis:['setTimeout']})
  const first=h.store.startPreview(h.store.previews().find(p=>p.ruleId===manual.id)!.id)
  await flush()
  try{
    h.store.start()
    await flush()
    const reads=h.reads()
    t.mock.timers.tick(1)
    await flush()
    assert.equal(passes,1)
    assert.equal(h.reads(),reads)
    assert.deepEqual(attempts,['younger/2'])
  }finally{finish();await first}
  // A refusal gives the claim back immediately. A successful start leaves cleanup to the normal pass.
  t.mock.timers.tick(refused?1:9999)
  await flush()
  assert.equal(passes,2)
  assert.deepEqual(attempts,['younger/2',refused?'older/1':'manual/1'])
  assert.equal(h.store.previews().find(p=>p.ruleId===older.id)!.state,refused?'started':'overlap')
  assert.equal(h.store.rules().find(r=>r.id===older.id)!.dayLaunches,refused?1:0)
}))

for(const mode of ['native','parallel','manual'] as const)
  test('a successful '+mode+' delivery does not wake another on an unrelated broadcast',async t=>fixture(async h=>{
    const {pool,add,assign,attempts}=deliveryQueue(h)
    if(mode==='parallel')h.host.source=async project=>({api:h.host.api,owner:(project==='one'?'1':'2').repeat(64)})
    const one=await add('one',2,mode!=='manual')
    assign(1)
    await h.store.tick()
    await add('two')
    h.advance(1)
    assign(2)
    await h.store.tick()
    const flush=()=>new Promise<void>(resolve=>setImmediate(resolve))
    t.mock.timers.enable({apis:['setTimeout']})
    pool.free=2
    let finish!:()=>void
    const launch=h.host.launch
    h.host.launch=async(...args)=>{
      if(args[0].id===one.id)await new Promise<void>(resolve=>{finish=resolve})
      return launch(...args)
    }
    const manual=mode==='manual'?h.store.startPreview(h.store.previews().find(p=>p.ruleId===one.id)!.id):undefined
    await flush()
    h.store.start()
    await flush()
    finish()
    await manual
    await flush()
    assert.deepEqual(attempts,['one/1'])
    h.store.reviewerCapacityChanged()
    t.mock.timers.tick(1)
    await flush()
    assert.deepEqual(attempts,['one/1'])
    // Real capacity increases can wake a waiter. A missed notification still has the normal timer.
    if(mode==='parallel'){
      pool.free=4
      h.store.reviewerCapacityChanged()
      t.mock.timers.tick(1)
    }else t.mock.timers.tick(9999)
    await flush()
    assert.deepEqual(attempts,['one/1','two/2'])
  }))

test('a manual setup that refuses wakes automatic work waiting on its reviewer hold',async t=>fixture(async h=>{
  const {pool,add,assign,attempts}=deliveryQueue(h)
  await add('manual',2,false)
  assign(1)
  await h.store.tick()
  await add('auto')
  assign(2)
  pool.free=2
  t.mock.timers.enable({apis:['setTimeout']})
  let finish!:()=>void
  const launch=h.host.launch
  h.host.launch=async(...args)=>{
    if(args[0].projectId==='manual'){
      await new Promise<void>(resolve=>{finish=resolve})
      throw new AutomationLaunchRefused('Git unavailable')
    }
    return launch(...args)
  }
  const manual=h.store.startPreview(h.store.previews()[0]!.id)
  await new Promise(resolve=>setImmediate(resolve))
  h.store.start()
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(attempts,[])
  finish()
  await manual
  t.mock.timers.tick(1)
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(attempts,['auto/2'])
  assert.equal(h.store.rules().find(r=>r.projectId==='manual')!.dayLaunches,0)
}))

test('manual capacity refusal cannot lift an automatic launch delay, and a source failure keeps its own delay',async()=>fixture(async h=>{
  const {pool,add,assign,attempts}=deliveryQueue(h)
  await add()
  assign(1)
  const launch=h.host.launch
  pool.free=2
  h.host.launch=async()=>{throw new AutomationLaunchRefused('Git unavailable')}
  await h.store.tick()
  h.host.launch=launch
  pool.free=0
  await assert.rejects(h.store.startPreview(h.store.previews()[0]!.id),/Waiting/)
  pool.free=2
  await h.store.tick()
  assert.deepEqual(attempts,[])
  h.advance()
  h.block(async()=>{throw new Error('offline')})
  await h.store.tick()
  pool.free=0
  await h.store.tick()
  pool.free=2
  await h.store.tick()
  assert.deepEqual(attempts,[])
  h.advance()
  await h.store.tick()
  assert.deepEqual(attempts,['project/1'])
}))

for(const scope of [undefined,'project'])test(`a ${scope??'global'} pause keeps pending deliveries and catches up once after restart`,async()=>fixture(async h=>{
  const assign=issueQueue(h)
  assign(1)
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'],undefined,deliveryChoice)
  const first=h.store.rules()[0]!
  await h.store.setMode(first.id,'automatic',first.revision)
  h.host.ready=()=>false
  assign(2)
  const closed=assign(3),removed=assign(4)
  await h.store.tick()
  const rule=h.store.rules()[0]!
  assert.equal(rule.lastPollAt,h.host.now!())
  const pending=h.store.previews().find(p=>p.key.endsWith('/2'))!
  const seen=observedVersions(h.path,rule.id)
  assert.equal(seen.size,4)
  await h.store.setPaused(true,scope)
  h.advance()
  closed.state='closed';removed.assignees=[]
  assign(5);assign(6,999)
  h.reopen()
  h.host.ready=()=>true
  assert.equal(h.store.paused('project'),true)
  await h.store.tick()
  await assert.rejects(h.store.startPreview(pending.id),/Check automatic work/)
  assert.equal(h.launches(),0)
  assert.equal(h.store.previews().length,3)
  await h.store.setPaused(false,scope)
  assert.deepEqual(h.store.rules()[0],rule)
  assert.deepEqual(observedVersions(h.path,rule.id),seen)
  await h.store.tick()
  assert.equal(h.launches(),2)
  h.reopen();h.advance();await h.store.tick()
  assert.equal(h.launches(),2)
  assert.equal(h.store.previews().find(p=>p.id===pending.id)?.state,'started')
  assert.deepEqual(h.store.previews().map(p=>[p.key.split('/').at(-1),p.state]),
    [['5','started'],['4','stale'],['3','stale'],['2','started']])
}))

for(const first of [undefined,'project'])test(`Preview waits for both pauses when ${first??'global'} resumes first`,async()=>fixture(async h=>{
  const assign=issueQueue(h)
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  assign(1);await h.store.tick()
  const preview=h.store.previews()[0]!
  await h.store.setPaused(true)
  await h.store.setPaused(true,'project')
  assign(2)
  await h.store.setPaused(false,first)
  await h.store.tick()
  await assert.rejects(h.store.startPreview(preview.id),/Check automatic work/)
  assert.deepEqual(h.store.previews(),[preview])
  await h.store.setPaused(false,first?undefined:'project')
  await h.store.tick()
  assert.equal(h.store.previews().length,2,'poll immediately even inside the previous poll interval')
  assert.equal(h.launches(),0)
  await h.store.startPreview(preview.id)
  h.advance();await h.store.tick()
  assert.equal(h.launches(),1)
  assert.deepEqual(h.store.previews().map(p=>p.state),['preview','started'])
}))

test('caught-up assignments share existing owners, worker slots and the daily budget',async()=>fixture(async h=>{
  const assign=issueQueue(h)
  await assignedRule(h)
  const rule=h.store.rules()[0]!
  h.store.setLimits(rule.id,rule.revision,'',1,1,true)
  await h.store.configure('other','owner/repo','assigned-issue',['assigner'])
  await h.store.setPaused(true,'project')
  assign(1);assign(2);assign(3)
  await h.store.tick()
  await h.store.startPreview(h.store.previews().find(p=>p.key.endsWith('/1'))!.id)
  h.host.ready=()=>false
  await h.store.setPaused(false,'project')
  await h.store.tick()
  const states=()=>h.store.previews().filter(p=>p.ruleId===rule.id).reverse().map(p=>p.state)
  assert.deepEqual(states(),['preview','preview','preview'])
  h.host.ready=()=>true
  await h.store.tick()
  assert.deepEqual(states(),['overlap','started','preview'])
  assert.ok(h.store.previews().find(p=>p.ruleId===rule.id&&p.state==='preview')?.waitUntil)
  await h.store.setPaused(true);h.reopen();await h.store.setPaused(false)
  await h.store.tick()
  assert.equal(h.launches(),2)
  h.advance(86400000);await h.store.tick()
  assert.deepEqual(states(),['overlap','started','started'])
  assert.equal(h.launches(),3)
}))

test('Off during a pause discards queued issue work and skips assignments received while Off',async()=>fixture(async h=>{
  const assign=issueQueue(h)
  await assignedRule(h)
  const rule=h.store.rules()[0]!
  h.host.ready=()=>false
  assign(1);await h.store.tick()
  const old=h.store.previews()[0]!
  await h.store.setPaused(true)
  await h.store.setMode(rule.id,'off')
  assign(2)
  await h.store.setMode(rule.id,'automatic')
  assign(3)
  await h.store.setPaused(false)
  h.host.ready=()=>true
  await h.store.tick()
  await assert.rejects(h.store.startPreview(old.id),/stale/)
  assert.equal(h.launches(),1)
  assert.deepEqual(h.store.previews().map(p=>p.key.split('/').at(-1)),['3','1'])
}))

test('a failed CI refresh leaves the project paused and assignment history intact for retry',async()=>fixture(async h=>{
  const assign=issueQueue(h)
  await assignedRule(h)
  await h.store.configure('project','owner/repo','default-ci',['actions'])
  h.host.ready=()=>false
  assign(1);await h.store.tick()
  const rule=h.store.rules().find(r=>r.template==='assigned-issue')!
  const before=observedVersions(h.path,rule.id),pending=h.store.previews()
  await h.store.setPaused(true,'project')
  assign(2)
  const api=h.host.api
  h.host.api=async(path,paged)=>{if(path.includes('/check-runs'))throw new Error('CI unavailable');return api(path,paged)}
  await assert.rejects(h.store.setPaused(false,'project'),/CI unavailable/)
  assert.equal(h.store.paused('project'),true)
  assert.deepEqual(h.store.rules().find(r=>r.id===rule.id),rule)
  assert.deepEqual(observedVersions(h.path,rule.id),before)
  assert.deepEqual(h.store.previews(),pending)
  h.host.api=api;h.host.ready=()=>true
  await h.store.setPaused(false,'project')
  await h.store.tick()
  assert.equal(h.launches(),2)
}))

for(const phase of ['poll','automatic','manual'])test(`a rapid pause and Resume cancels the in-flight ${phase} assignment read`,async()=>fixture(async h=>{
  await assignedRule(h)
  h.assign()
  if(phase!=='poll'){
    h.host.ready=()=>false
    await h.store.tick()
    h.host.ready=()=>true
  }
  const id=h.store.previews()[0]?.id
  h.block(async()=>{await h.store.setPaused(true,'project');await h.store.setPaused(false,'project')})
  if(phase==='manual')await h.store.startPreview(id!)
  else await h.store.tick()
  assert.equal(h.launches(),0)
  assert.deepEqual(h.store.previews().map(p=>p.id),id?[id]:[])
  await h.store.tick()
  assert.equal(h.launches(),1)
  assert.equal(h.store.previews().length,1)
}))

for(const phase of ['before creation','after creation','other project'])test(`issue launch authorization after pause and Resume: ${phase}`,async()=>fixture(async h=>{
  await assignedRule(h)
  const launch=h.host.launch,other=phase==='other project'
  let stillAuthorized:boolean|undefined
  h.host.launch=async(...args)=>{
    const scope=other?'other':undefined
    await h.store.setPaused(true,scope)
    await h.store.setPaused(false,scope)
    stillAuthorized=args[2]()
    if(phase==='before creation')throw new AutomationLaunchRefused('Cancelled')
    if(phase==='after creation')throw new Error('Lost receipt')
    return launch(...args)
  }
  h.assign();await h.store.tick()
  assert.equal(stillAuthorized,other)
  assert.equal(h.store.previews()[0]?.state,other?'started':phase==='before creation'?'preview':'uncertain')
  assert.equal(h.store.rules()[0]?.dayLaunches,phase==='before creation'?0:1)
  h.host.launch=launch
  h.reopen();h.advance();await h.store.tick()
  assert.equal(h.launches(),phase==='after creation'?0:1)
  assert.equal(h.store.previews().length,1)
}))

for(const mode of ['preview','automatic'] as const)for(const pauseAgain of [false,true])
  test(`legacy held ${mode} assignment safely takes one baseline${pauseAgain?' after another pause':''}`,async()=>fixture(async h=>{
    await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
    if(mode==='automatic')await h.store.setMode(h.store.rules()[0]!.id,mode)
    h.host.ready=()=>false
    h.assign();await h.store.tick()
    const old=h.store.previews()[0]!
    const held={...h.store.rules()[0]!,revision:randomUUID(),held:true,exhaustedOnUpgrade:mode==='preview'?true:undefined}
    const db=new DatabaseSync(h.path)
    try{
      // A failed Resume in an older build changed the revision and erased all observations.
      db.prepare('UPDATE rules SET value=? WHERE id=?').run(JSON.stringify(held),held.id)
      db.prepare('DELETE FROM observations WHERE rule=?').run(held.id)
    }finally{db.close()}
    h.reopen()
    h.host.ready=()=>true
    if(pauseAgain){await h.store.setPaused(true);await h.store.setPaused(false)}
    assert.equal(h.store.rules()[0]!.held,true)
    await h.store.tick()
    const recovered=h.store.rules()[0]!
    assert.equal(recovered.held,false)
    assert.equal(recovered.mode,mode)
    if(mode==='preview')assert.match(recovered.health,/previously exhausted/)
    assert.equal(observedVersions(h.path,held.id).size,1)
    await assert.rejects(h.store.startPreview(old.id),/stale/)
    h.advance();await h.store.tick()
    assert.equal(h.launches(),0)
    assert.deepEqual(h.store.previews(),[old])
    h.assign();h.advance();await h.store.tick()
    assert.equal(h.store.previews().length,2)
    assert.equal(h.launches(),mode==='automatic'?1:0)
  }))

test('a resumed poll reports the assigned issue limit and retries when the count drops',async()=>fixture(async h=>{
  const assign=issueQueue(h)
  await assignedRule(h)
  await h.store.setPaused(true)
  const issues=Array.from({length:31},(_,i)=>assign(i+1))
  await h.store.setPaused(false)
  await h.store.tick()
  assert.match(h.store.rules()[0]!.health,/30 open issues/)
  assert.equal(h.store.previews().length,0)
  for(const issue of issues.slice(1))issue.state='closed'
  h.advance();await h.store.tick()
  assert.equal(h.store.rules()[0]!.health,'automatic')
  assert.equal(h.launches(),1)
}))

test('global/project pause persists and resume baselines accumulated CI events',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','default-ci',['actions']);await h.store.setMode(h.store.rules()[0]!.id,'automatic')
  await h.store.setPaused(true);assert.equal(h.interrupts(),1);h.reopen();assert.equal(h.store.paused('project'),true)
  h.advance();h.fail(1);await h.store.tick();assert.equal(h.store.previews().length,0)
  await h.store.setPaused(false);await h.store.tick();assert.equal(h.launches(),0)
  await h.store.setPaused(true,'project');assert.equal(h.store.paused('project'),true);assert.equal(h.store.paused(),false)
}))
test('pause during refreshed evidence prevents a launch; scope changes and unknown actors cannot dispatch',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','default-ci',['actions']);await h.store.setMode(h.store.rules()[0]!.id,'automatic')
  h.fail(1,{actor:999});h.advance();await h.store.tick();assert.equal(h.store.previews().length,0)
  h.fail(2);h.advance()
  let entered!:()=>void,release!:()=>void
  const enter=new Promise<void>(r=>entered=r),wait=new Promise<void>(r=>release=r)
  h.block(async()=>{entered();await wait});const tick=h.store.tick();await enter;await h.store.setPaused(true);release();await tick
  assert.equal(h.launches(),0)
  await h.store.setPaused(false);h.revoke();h.advance();h.fail(3);await h.store.tick();assert.equal(h.launches(),0)
}))
test('one dispatch exhausting the daily limit stops further GitHub checks in this pass',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','default-ci',['actions'])
  const rule=h.store.rules()[0]!
  await h.store.setMode(rule.id,'automatic')
  h.store.setLimits(rule.id,h.store.rules()[0]!.revision,h.store.projectLimits('project').version,1,2,true)
  const launch=h.host.launch
  let readsAtLaunch=0
  h.host.launch=async(...args)=>{readsAtLaunch=h.reads();return launch(...args)}
  h.advance()
  for(let i=1;i<=8;i++)h.fail(i)
  await h.store.tick()
  assert.equal(h.launches(),1)
  assert.equal(h.reads(),readsAtLaunch)
  const waiting=h.store.previews().filter(p=>p.state==='preview')
  assert.equal(waiting.length,7)
  assert.ok(waiting.every(p=>p.waitUntil===Date.parse('2026-11-03T00:00:00Z')))
}))
test('three daily starts bound automatic work and an ambiguous launch never retries',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','default-ci',['actions']);await h.store.setMode(h.store.rules()[0]!.id,'automatic')
  h.host.launch=async()=>{throw new Error('crash after creating session')}
  h.advance();h.fail(1);await h.store.tick();assert.equal(h.store.previews()[0]?.state,'uncertain')
  h.reopen();h.advance();await h.store.tick();assert.equal(h.store.previews()[0]?.state,'uncertain')
  h.host.launch=async()=>({sessionId:'session',taskId:'task'})
  for(let i=2;i<=5;i++){h.advance();h.fail(i);await h.store.tick()}
  assert.equal(h.store.rules()[0]?.launches,3)
  // The fourth and fifth events of the day are not dropped: they wait for the next day.
  const waiting=h.store.previews().filter(p=>p.state==='preview')
  assert.equal(waiting.length,2)
  assert.ok(waiting.every(p=>p.waitUntil===Date.parse('2026-11-03T00:00:00Z')))
  assert.equal(h.store.previews().some(p=>p.state==='limit'),false)
}))
test('an event over the daily limit waits for the next day, is read again, and starts; pending history survives restart',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','default-ci',['actions']);const rule=h.store.rules()[0]!.id;await h.store.setMode(rule,'automatic')
  for(let i=1;i<=5;i++){h.advance();h.fail(i);await h.store.tick()}
  assert.equal(h.launches(),3)
  const held=h.store.previews().filter(p=>p.state==='preview')
  assert.equal(held.length,2)
  h.store.setSchedule(fastSchedule)
  assert.deepEqual(h.store.previewViews(h.store.views()).filter(p=>p.state==='preview').map(p=>p.nextRetryAt),
    held.map(p=>p.waitUntil))
  // Asked for by hand the same day: refused with the reason, and still waiting.
  await assert.rejects(h.store.startPreview(held[0]!.id),/started 3 sessions today.*tomorrow/)
  assert.equal(h.store.previews().find(p=>p.id===held[0]!.id)?.state,'preview')
  // More ticks the same day start nothing, also after a restart.
  h.advance();await h.store.tick();h.reopen();h.advance();await h.store.tick()
  assert.equal(h.launches(),3)
  // The next day both start, and no longer say they are waiting.
  h.advance(86400000);await h.store.tick()
  assert.equal(h.launches(),5)
  assert.deepEqual(h.store.previews().filter(p=>held.some(w=>w.id===p.id)).map(p=>[p.state,p.waitUntil]),[['started',undefined],['started',undefined]])
  assert.equal(h.store.rules()[0]?.launches,5)
}))
test('an event that waited for the next day and is gone by then goes stale instead of starting',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','default-ci',['actions']);await h.store.setMode(h.store.rules()[0]!.id,'automatic')
  for(let i=1;i<=4;i++){h.advance();h.fail(i);await h.store.tick()}
  const held=h.store.previews().find(p=>p.state==='preview')!
  assert.ok(held.waitUntil)
  // Overnight the failing check was rerun and passed.
  h.pass(4)
  h.advance(86400000);await h.store.tick()
  assert.equal(h.launches(),3)
  assert.equal(h.store.previews().find(p=>p.id===held.id)?.state,'stale')
}))
test('rule edits interrupt only their own work and project pause includes independent reviews',async()=>fixture(async h=>{
  const calls:Array<[string|undefined,string|undefined]>=[]
  h.host.interrupt=(project,rule)=>calls.push([project,rule])
  await h.store.configure('project','owner/repo','default-ci',['actions'])
  const rule=h.store.rules()[0]!
  await h.store.setMode(rule.id,'off',rule.revision)
  await h.store.remove(rule.id)
  await h.store.setPaused(true,'project')
  assert.deepEqual(calls,[['project',rule.id],['project',rule.id],['project',undefined]])
}))

test('a rule can be deleted: its previews go, the sessions it started and its handled events stay, and a slot is free',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','default-ci',['actions']);const first=h.store.rules()[0]!.id;await h.store.setMode(first,'automatic')
  h.advance();h.fail(1);await h.store.tick()
  assert.equal(h.launches(),1)
  h.store.setSchedule({...fastSchedule,automationRuleLimit:5})
  for(let i=0;i<4;i++)await h.store.configure('project','owner/repo','default-ci',['actions'])
  await assert.rejects(h.store.configure('project','owner/repo','default-ci',['actions']),/limit reached \(5\)/)
  const interrupts=h.interrupts()
  await h.store.remove(first)
  assert.equal(h.interrupts(),interrupts+1)
  assert.equal(h.store.rules().some(r=>r.id===first),false)
  assert.equal(h.store.previews().some(p=>p.ruleId===first),false)
  await assert.rejects(h.store.remove(first),/Unknown rule/)
  // The slot is free, and the new rule starts with a full budget.
  await h.store.configure('project','owner/repo','default-ci',['actions'])
  assert.equal(h.store.rules().length,5)
  assert.equal(h.store.rules().at(-1)?.launches,0)
  // The event the deleted rule handled is not started again by another rule.
  const again=h.store.rules().at(-1)!.id;await h.store.setMode(again,'automatic')
  h.reopen();h.advance();await h.store.tick()
  assert.equal(h.launches(),1)
}))
test('permanent rules count unlimited starts across restarts, including before lowering a limit',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','default-ci',['actions'])
  const rule=h.store.rules()[0]!
  const apply=(daily:number|null,slots=2)=>h.store.setLimits(rule.id,h.store.rules()[0]!.revision,h.store.projectLimits('project').version,daily,slots,true)
  assert.throws(()=>h.store.setLimits(rule.id,rule.revision,'',null,2,false),/Confirm/)
  for(const n of [0,-1,1.5,Number.MAX_SAFE_INTEGER+1,NaN])assert.throws(()=>apply(n),/Invalid/)
  for(const n of [0,21,1.5])assert.throws(()=>apply(4,n),/Invalid/)
  apply(null,4)
  const {version}=h.store.projectLimits('project')
  assert.throws(()=>h.store.setLimits(rule.id,rule.revision,'',5,2,true),/changed/)
  await assert.rejects(h.store.setMode(rule.id,'automatic',rule.revision,version),/confirm/)
  await h.store.setMode(rule.id,'automatic',rule.revision,version,true)
  for(let i=1;i<=12;i++){h.fail(i);h.advance();await h.store.tick()}
  h.reopen()
  assert.equal(h.store.rules()[0]?.dailyLimit,null)
  assert.equal(h.store.projectLimits('project').limit,4)
  assert.equal(h.store.projectLimits('another').limit,2)
  assert.equal(h.store.rules()[0]?.dayLaunches,12)
  apply(1)
  h.fail(13);h.advance();await h.store.tick()
  const queued=h.store.previews()[0]!
  assert.ok(queued.waitUntil)
  assert.equal(h.launches(),12)
  apply(14)
  assert.equal(h.store.previews()[0]?.waitUntil,undefined)
  await h.store.tick()
  assert.equal(h.store.previews()[0]?.id,queued.id)
  assert.equal(h.launches(),13)
  await h.store.configure('project','owner/repo','default-ci',['actions'],rule.id)
  assert.equal(h.store.rules()[0]?.dailyLimit,14)
  assert.equal(h.store.rules()[0]?.launches,13)
}))

test('promotion cannot race a limit increase and refusal backoff survives a daily edit',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','default-ci',['actions'])
  const r=h.store.rules()[0]!
  let resume!:()=>void
  h.block(()=>new Promise<void>(resolve=>{resume=resolve}))
  const enable=h.store.setMode(r.id,'automatic',r.revision)
  h.store.setLimits(r.id,r.revision,'',null,2,true)
  resume()
  await assert.rejects(enable,/Limits changed/)
  await h.store.setMode(r.id,'automatic',r.revision,h.store.projectLimits('project').version,true)
  let attempts=0
  h.host.launch=async()=>{attempts++;throw new AutomationLaunchRefused('busy')}
  h.fail(1);h.advance();await h.store.tick()
  const active=h.store.rules()[0]!
  h.store.setLimits(r.id,active.revision,h.store.projectLimits('project').version,5,2,true)
  await h.store.tick()
  assert.equal(attempts,1)
  h.advance();await h.store.tick()
  assert.equal(attempts,2)
}))

test('a delayed revalidation charges the day of reservation and a refusal refunds that day',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','default-ci',['actions'])
  h.fail(1);h.advance();await h.store.tick()
  const preview=h.store.previews()[0]!
  const old=h.store.rules()[0]!
  h.block(async()=>{h.advance(86400000)})
  h.host.launch=async()=>{throw new AutomationLaunchRefused('busy')}
  await h.store.startPreview(preview.id)
  assert.equal(h.store.rules()[0]?.day,old.day+1)
  assert.equal(h.store.rules()[0]?.dayLaunches,0)
  h.host.launch=async()=>({taskId:'t',sessionId:'s'})
  h.block(async()=>{h.advance(86400000)})
  await h.store.startPreview(preview.id)
  assert.equal(h.store.rules()[0]?.day,old.day+2)
  assert.equal(h.store.rules()[0]?.dayLaunches,1)
}))

test('a corrupt v2 rule fails inside the guarded automation open before startup restores tabs',async()=>fixture(async h=>{
  const db=new DatabaseSync(h.path)
  try{db.exec("INSERT INTO rules VALUES('bad','{}')")}finally{db.close()}
  assert.throws(()=>new WorkflowAutomations(h.path,h.host),/Invalid automation record/)
  assert.equal(h.launches(),0)
}))

async function upgradeSaturatedDelivery(h:Awaited<ReturnType<typeof setup>>):Promise<void>{
  h.assign(41)
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'],undefined,{cli:'codex',model:'example',reasoningEffort:'high'})
  const r=h.store.rules()[0]!
  await h.store.setMode(r.id,'automatic',r.revision)
  const db=new DatabaseSync(h.path)
  try{
    const seen=Object.fromEntries(db.prepare('SELECT source,version FROM observations').all().map(x=>[x.source,x.version]))
    assert.equal(Object.keys(seen).length,1)
    db.exec('PRAGMA user_version=1; DROP TABLE observations; DROP TABLE project_limits;BEGIN IMMEDIATE')
    db.prepare('UPDATE rules SET value=?').run(JSON.stringify({...h.store.rules()[0],dailyLimit:undefined,seen}))
    const own=db.prepare('INSERT INTO owners VALUES(?,?)')
    for(let i=2;i<=1001;i++)own.run('github/owner/repo/issue/'+i,'other')
    db.exec('COMMIT')
  }finally{db.close()}
  h.advance();h.assign(42);h.advance();h.reopen()
}

for (const project of [undefined,'project']) test(`resuming a ${project??'global'} pause keeps the v1 assignment cutoff`,async()=>fixture(async h=>{
  await upgradeSaturatedDelivery(h)
  const cutoff=h.store.rules()[0]!.upgradeCutoff
  assert.ok(cutoff)
  await h.store.setPaused(true,project)
  await h.store.setPaused(false,project)
  await h.store.tick()
  assert.equal(h.store.rules()[0]!.upgradeCutoff,cutoff)
  assert.equal(h.store.previews().length,0,'the pre-upgrade reassignment is still skipped')
  await h.store.setPaused(true,project)
  h.advance();h.assign(43);h.advance()
  await h.store.setPaused(false,project)
  h.reopen();await h.store.tick()
  assert.equal(h.launches(),1,'the post-upgrade assignment during pause is eligible')
  const rule=h.store.rules()[0]!
  await h.store.setMode(rule.id,'preview')
  assert.equal(h.store.rules()[0]!.upgradeCutoff,undefined)
}))

test('saturated v1 delivery skips an old reassignment and accepts the next new one',async()=>fixture(async h=>{
  await upgradeSaturatedDelivery(h)
  await h.store.tick()
  assert.equal(h.launches(),0)
  assert.equal(h.store.previews().length,0)
  h.reopen();h.assign(43);h.advance();await h.store.tick()
  assert.equal(h.launches(),1)
}))

test('v1 upgrade preserves evidence, blocks backlog and keeps exhausted rules in Preview',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','default-ci',['actions'])
  const r=h.store.rules()[0]!
  await h.store.setMode(r.id,'automatic')
  await h.store.configure('other','owner/repo','default-ci',['actions'])
  const db=new DatabaseSync(h.path)
  const seen=Object.fromEntries(Array.from({length:1000},(_,i)=>['github/owner/repo/issue/'+i,'a'.repeat(64)]))
  try{
    db.exec('PRAGMA user_version=1; DROP TABLE observations; DROP TABLE project_limits;BEGIN IMMEDIATE')
    for(const rule of h.store.rules()){
      db.prepare('UPDATE rules SET value=? WHERE id=?').run(JSON.stringify({...rule,mode:'automatic',
        dailyLimit:undefined,launches:rule.id===r.id?2:10,seen:rule.id===r.id?seen:{}}),rule.id)
    }
    const own=db.prepare('INSERT INTO owners VALUES(?,?)')
    for(const key of Object.keys(seen))own.run(key,'test')
    db.exec('COMMIT')
  }finally{db.close()}
  h.fail(1);h.advance();h.reopen()
  await h.store.tick()
  assert.equal(h.launches(),0)
  const exhausted=h.store.rules().find(x=>x.id!==r.id)!
  assert.equal(exhausted.mode,'preview')
  assert.match(exhausted.health,/previously exhausted/)
  await h.store.setMode(exhausted.id,'off')
  assert.equal(h.store.rules().find(x=>x.id===exhausted.id)?.health,'off')
  assert.equal(h.store.rules().find(x=>x.id===r.id)?.dailyLimit,3)
  h.fail(2);h.advance();await h.store.tick()
  assert.equal(h.launches(),1)
  h.reopen();await h.store.tick()
  assert.equal(h.launches(),1)
  const verify=new DatabaseSync(h.path,{readOnly:true})
  try{
    assert.equal(verify.prepare('PRAGMA user_version').get()?.user_version,2)
    assert.equal(verify.prepare('SELECT COUNT(*) n FROM owners').get()?.n,1001)
    assert.equal(verify.prepare('SELECT COUNT(*) n FROM observations WHERE rule=?').get(r.id)?.n,1002)
  }finally{verify.close()}
}))

test('full pending history survives age pruning, obsolete revisions no longer block intake',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','default-ci',['actions'])
  const rule=h.store.rules()[0]!
  h.fail(1);h.advance();await h.store.tick()
  const first=h.store.previews()[0]!
  const db=new DatabaseSync(h.path)
  try{
    db.exec('BEGIN IMMEDIATE')
    const add=db.prepare('INSERT INTO previews VALUES(?,?,?,?,?,?)')
    for(let i=1;i<1000;i++){
      const id=String(i).padStart(36,'0'),key='github/owner/repo/issue/'+i
      add.run(id,rule.id,rule.revision,key,first.version,JSON.stringify({...first,id,key}))
    }
    db.exec('COMMIT')
  }finally{db.close()}
  const lastPollAt=h.store.views()[0]!.lastPollAt
  h.advance(31*86400000);h.fail(2);await h.store.tick()
  assert.equal(h.store.previews().length,1000)
  assert.equal(h.store.rules()[0]?.health,'history limit')
  assert.equal(h.store.views()[0]?.lastPollAt,lastPollAt)
  assert.equal(h.store.views()[0]?.status?.manual.length,1000)
  await h.store.setMode(rule.id,'preview')
  h.fail(3);h.advance();await h.store.tick()
  assert.equal(h.store.previews().length,1)
  assert.equal(h.store.previews()[0]?.revision,h.store.rules()[0]?.revision)
}))

test('assignment source requires current open assignment and default-branch reads are consistent',async()=>fixture(async h=>{
  h.assign();assert.equal((await readAutomationEvents(h.host.api,'owner/repo','assigned-issue')).length,1)
  const api=h.host.api
  // Closed while its events are read.
  h.host.api=async(path,paged)=>{if(path.endsWith('/issues/1/events?per_page=100'))h.issue.state='closed';return api(path,paged)}
  assert.equal((await readAutomationEvents(h.host.api,'owner/repo','assigned-issue')).length,0)
  let reads=0
  await assert.rejects(readAutomationEvents(async(path,paged)=>path==='repos/owner/repo/commits/main'&&++reads===2?{sha:'b'.repeat(40)}:api(path,paged),'owner/repo','default-ci'),/changed/)
}))
test('resuming invalidates earlier queued CI previews and a newer pause supersedes an awaited resume',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','default-ci',['actions']);const id=h.store.rules()[0]!.id
  h.fail(1);h.advance();await h.store.tick();const preview=h.store.previews()[0]!
  await h.store.setPaused(true);await h.store.setPaused(false)
  await assert.rejects(h.store.startPreview(preview.id),/stale/)
  assert.equal(h.launches(),0)
  await h.store.setPaused(true)
  let entered!:()=>void,release!:()=>void
  const enter=new Promise<void>(r=>entered=r),wait=new Promise<void>(r=>release=r)
  h.block(async()=>{entered();await wait})
  const resume=h.store.setPaused(false);void resume.catch(()=>{});await enter;await h.store.setPaused(true);release()
  await assert.rejects(resume,/changed/);assert.equal(h.store.paused(),true)
  await h.store.configure('project','owner/repo','default-ci',['actions'],id)
  assert.equal(h.store.rules()[0]?.mode,'preview')
}))
test('preview reopen accepts legacy masked punctuation and retains uncertain launches', async () => fixture(async h => {
  await h.store.configure('project', 'owner/repo', 'default-ci', ['actions'])
  const api = h.host.api
  h.host.api = async (path, paged) => path.endsWith('/check-runs?per_page=100')
    ? [{ check_runs: [{ id: 99, name: 'test password="example".', app: { id: 9 }, status: 'completed', conclusion: 'failure', completed_at: '2026-11-02T12:10:00Z' }] }]
    : api(path, paged)
  h.advance()
  await h.store.tick()
  h.reopen()
  const preview = h.store.previews()[0]!
  assert.ok(preview.summary.includes('test password=[REDACTED].'))
  const legacy = { ...preview, state: 'launching', title: '(token=[REDACTED])', summary: 'password=[REDACTED].', refusal: '--token [REDACTED],' }
  const db = new DatabaseSync(h.path)
  try {
    const write = db.prepare('UPDATE previews SET value=? WHERE id=?')
    db.prepare('INSERT INTO owners VALUES(?,?)').run(preview.key,preview.id)
    write.run(JSON.stringify(legacy), preview.id)
    h.reopen()
    assert.deepEqual(h.store.previews(), [{ ...legacy, state: 'uncertain' }])
    assert.equal(h.launches(), 0)
    write.run(JSON.stringify({ ...legacy, summary: 'password=[REDACTED].raw' }), preview.id)
    assert.throws(() => h.store.previews(), /Invalid preview record/)
  } finally { db.close() }
}))

test('long redacted preview summaries remain decodable after restart',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','default-ci',['actions'])
  const api=h.host.api
  h.host.api=async(path,paged)=>path.endsWith('/check-runs?per_page=100')?[{check_runs:[{id:99,name:'x'.repeat(1900)+' token=x '.repeat(20),app:{id:9},status:'completed',conclusion:'failure',completed_at:'2026-11-02T12:10:00Z'}]}]:api(path,paged)
  h.advance();await h.store.tick();h.reopen()
  assert.equal(h.store.previews().length,1)
  assert.ok(h.store.previews()[0]!.summary.length<=2000)
}))
test('assigned-issue rules never download unrelated repository event history',async()=>fixture(async h=>{
  h.assign();const api=h.host.api
  let historyReads=0
  h.host.api=async(path,paged)=>{
    if(path==='repos/owner/repo/issues/events?per_page=100'){historyReads++;return [Array.from({length:1001},(_,id)=>({id:id+10,event:'closed'}))]}
    return api(path,paged)
  }
  const events=await readAutomationEvents(h.host.api,'owner/repo','assigned-issue')
  assert.equal(events.length,1);assert.equal(historyReads,0)
}))
test('disabled or incompatible meeting settings leave issue delivery retryable with no charged starts',async()=>fixture(async h=>{
  const delivery={cli:'codex' as const,model:'model',reasoningEffort:'high'}
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'],undefined,delivery)
  h.assign();h.advance();await h.store.tick()
  const preview=h.store.previews()[0]!
  for(const failure of ['disabled','stdio conflict']){
    h.host.launch=async()=>{throw new AutomationLaunchRefused(failure)}
    await h.store.startPreview(preview.id)
    assert.equal(h.store.previews()[0]?.state,'preview')
    assert.equal(h.store.rules()[0]?.launches,0)
    assert.equal(h.store.rules()[0]?.dayLaunches,0)
  }
  h.host.launch=async()=>({deliveryBranch:'desktop-retry'})
  await h.store.startPreview(preview.id)
  assert.equal(h.store.previews()[0]?.state,'started')
  assert.equal(h.store.rules()[0]?.launches,1)
}))

test('a proven pre-creation refusal releases source ownership and budgets for an explicit retry',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','default-ci',['actions'])
  h.fail(1);h.advance();await h.store.tick();const preview=h.store.previews()[0]!
  h.host.launch=async()=>{throw new AutomationLaunchRefused('Reconcile the default-branch checkout before retrying')}
  await h.store.startPreview(preview.id)
  assert.equal(h.store.previews()[0]?.state,'preview')
  assert.equal(h.store.rules()[0]?.launches,0);assert.equal(h.store.rules()[0]?.dayLaunches,0)
  h.host.launch=async()=>({sessionId:'session',taskId:'task'})
  await h.store.startPreview(preview.id)
  assert.equal(h.store.previews()[0]?.state,'started');assert.equal(h.store.rules()[0]?.launches,1)
}))
for(const phase of ['intake','dispatch'] as const)test(`failed ${phase} read cannot restore a rule after the person selects Off`,async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','default-ci',['actions']);const id=h.store.rules()[0]!.id;await h.store.setMode(id,'automatic')
  h.host.ready=()=>false;h.fail(1);h.advance();await h.store.tick();h.host.ready=()=>true
  if(phase==='intake')h.advance()
  let entered!:()=>void,release!:()=>void
  const enter=new Promise<void>(r=>entered=r),wait=new Promise<void>(r=>release=r)
  h.block(async()=>{entered();await wait;throw new Error('GitHub unavailable')})
  const tick=h.store.tick();await enter;await h.store.setMode(id,'off');const revision=h.store.rules()[0]!.revision;release();await tick
  assert.equal(h.store.rules()[0]!.mode,'off');assert.equal(h.store.rules()[0]!.revision,revision)
  await h.store.tick();assert.equal(h.launches(),0)
}))
for(const result of ['success','failure','limit'])test(`a late poll ${result} preserves one outage and the latest source error`,async()=>fixture(async h=>{
  const assign=issueQueue(h)
  await assignedRule(h)
  const launch=barrier(),poll=barrier()
  h.host.launch=async(_rule,_event,_allowed,_reserve,recheck)=>{
    await launch.wait
    await recheck()
    return {sessionId:'session',taskId:'task'}
  }
  assign(1)
  const first=h.store.tick()
  await flush()
  h.advance()
  if(result==='limit')for(let i=2;i<=31;i++)assign(i)
  h.block(async()=>{await poll.wait;if(result==='failure')throw new Error('Offline')})
  const pending=h.store.tick()
  try{
    await flush()
    const before=h.reads()
    await h.store.tick();await h.store.tick()
    assert.equal(h.reads(),before,'discovery is single-flight')
    h.block(async()=>{throw new Error('Recheck failed')})
    launch.release();await first
    assert.equal(h.store.rules()[0]!.health,'source unavailable')
  }finally{launch.release();poll.release();await Promise.all([first,pending])}
  assert.match(h.store.rules()[0]!.health,result==='limit'?/30 open issues/:/source unavailable/)
  let retries=0
  h.host.api=async()=>{retries++;throw new Error('Still offline')}
  await h.store.tick()
  assert.equal(retries,0)
  h.advance();await h.store.tick()
  assert.equal(retries,1,'overlapping failures count only once')
  h.advance();await h.store.tick()
  assert.equal(retries,1,'a late success did not reset exponential backoff')
  h.advance();await h.store.tick()
  assert.equal(retries,2)
}))

for(const result of ['open','closed','unreadable'])test(`a reserved WSL delivery rechecks its ${result} issue during list backoff`,async()=>fixture(async h=>{
  const assign=issueQueue(h),held=barrier(),branch='desktop-fix-issue-1-abcdef'
  const explicitReads:(boolean|undefined)[]=[]
  h.host.source=async(_project,_repository,_owner,explicit)=>{
    explicitReads.push(explicit)
    return {api:h.host.api,owner:'1'.repeat(64)}
  }
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'],undefined,{...deliveryChoice,cli:'copilot'})
  const rule=h.store.rules()[0]!
  await h.store.setMode(rule.id,'automatic',rule.revision)
  h.host.launch=async(_rule,_event,_current,reserve,recheck,record)=>{
    await recheck()
    // The Linux worktree exists by the time the CLI guard checks the assignment again.
    record!('creating',{name:branch})
    record!('checkout')
    await held.wait
    try{await recheck()}catch(error){throw new Error('Inspect the WSL worktree',{cause:error})}
    reserve(branch,'/repo.worktrees/'+branch)
    return {deliveryBranch:branch}
  }
  const issue=assign(1),first=h.store.tick()
  let checks=0
  try{
    await flush()
    assert.equal(h.store.previews()[0]!.state,'launching')
    for(let i=2;i<=31;i++)assign(i)
    h.advance();await h.store.tick()
    assert.match(h.store.rules()[0]!.health,/30 open issues/)
    explicitReads.length=0
    if(result==='closed')issue.state='closed'
    const api=h.host.api
    h.host.api=async(path,paged)=>{
      if(path===issueEvents()){
        checks++
        if(result==='unreadable')throw new Error('Offline')
      }
      return api(path,paged)
    }
  }finally{held.release();await first}
  assert.deepEqual(explicitReads,[false],'the guard never requests manual access')
  assert.equal(checks,1)
  assert.equal(h.store.previews()[0]!.state,result==='open'?'started':'uncertain')
  assert.match(h.store.rules()[0]!.health,/30 open issues/)
}))

test('a successful manual one-issue recheck cannot clear the full-list limit',async()=>fixture(async h=>{
  const assign=issueQueue(h)
  const {take}=await assignedRule(h)
  h.host.ready=()=>false
  assign(1);await h.store.tick()
  h.host.ready=()=>true
  const held=barrier(),launch=h.host.launch
  h.host.launch=async(...args)=>{await held.wait;await args[4]();return launch(...args)}
  const first=h.store.startPreview(h.store.previews()[0]!.id)
  try{
    await flush()
    for(let i=2;i<=31;i++)assign(i)
    h.advance();await h.store.tick()
    assert.match(h.store.rules()[0]!.health,/30 open issues/)
  }finally{held.release();await first}
  assert.equal(h.launches(),1)
  h.advance();await h.store.tick()
  take()
  h.advance();await h.store.tick()
  assert.deepEqual(take(),[],'the second full-list failure still backs off for four minutes')
}))

test('closing during a launch blocks late worktree recording and source checks',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'],undefined,deliveryChoice)
  const rule=h.store.rules()[0]!
  await h.store.setMode(rule.id,'automatic',rule.revision)
  const held=barrier(),branch='desktop-fix-issue-1-abcdef'
  let callbacks!:Parameters<AutomationHost['launch']>,changes=0
  h.host.changed=()=>{changes++}
  h.host.launch=async(...args)=>{callbacks=args;await held.wait;return {deliveryBranch:branch}}
  h.assign()
  const first=h.store.tick()
  await flush()
  h.reopen()
  const before=[changes,h.reads()]
  try{
    assert.equal(callbacks[2](),false)
    assert.throws(()=>callbacks[3](branch,'/repo/worktree'),/interrupted/)
    await assert.rejects(callbacks[4](),AutomationLaunchRefused)
    assert.throws(()=>callbacks[5]!('creating',{name:branch}),/Automation stopped/)
  }finally{held.release();await first}
  assert.deepEqual([changes,h.reads()],before)
  assert.equal(h.store.previews()[0]!.state,'uncertain')
}))

test('changing the discovery and launch intervals wakes discovery without bypassing maintenance backoff',async t=>fixture(async h=>{
  await assignedRule(h)
  let checks=0
  h.host.closeCompleted=async()=>{if(++checks===1)throw new Error('unavailable')}
  t.mock.timers.enable({apis:['setTimeout']})
  const passes=t.mock.method(h.store,'tick')
  h.store.start();await flush()
  const first=h.host.now!()
  h.assign()
  h.advance(60_000);h.store.setSchedule(fastSchedule)
  t.mock.timers.tick(1);await flush()
  assert.deepEqual([passes.mock.callCount(),h.launches(),checks],[2,1,1])
  assert.deepEqual(h.store.polling().retries,[{scope:'Session cleanup',lastPoll:first+60_000,retryAt:first+120_000}])
  h.advance(60_000);t.mock.timers.tick(10_000);await flush()
  assert.deepEqual([passes.mock.callCount(),h.launches(),checks],[3,1,2])
  assert.deepEqual(h.store.polling().retries,[])
}))

test('maintenance backs off independently while one scheduler keeps polling and honors pause and stop',async t=>fixture(async h=>{
  const assign=issueQueue(h)
  await assignedRule(h)
  let checks=0,closes=0,offline=true
  h.host.deliveries=()=>{checks++;if(offline)throw new Error('token=private-delivery');return []}
  h.host.closeCompleted=async()=>{closes++;if(closes===1)throw new Error('/private/path')}
  t.mock.timers.enable({apis:['setTimeout']})
  const tick=t.mock.method(h.store,'tick')
  const advance=async(ms:number)=>{h.advance(ms);t.mock.timers.tick(ms);await flush()}
  const first=h.host.now!()
  assign(1)
  h.store.start();h.store.start();await flush()
  assert.equal(h.launches(),1)
  assert.equal(h.store.failed,false)
  assert.deepEqual(h.store.polling(),{lastPoll:first,retries:[
    {scope:'Delivery checks',lastPoll:first,retryAt:first+120000},
    {scope:'Session cleanup',lastPoll:first,retryAt:first+120000},
  ]})
  for(let i=0;i<11;i++)await advance(10_000)
  assert.equal(tick.mock.callCount(),12)
  assert.deepEqual([checks,closes,h.store.polling().lastPoll],[1,1,first])
  await h.store.setPaused(true)
  assign(2)
  await advance(10_000)
  assert.deepEqual([checks,closes,h.launches()],[2,2,1])
  assert.deepEqual(h.store.polling().retries,[{scope:'Delivery checks',lastPoll:first,retryAt:first+360000}])
  await h.store.setPaused(false)
  await advance(10_000)
  assert.deepEqual([checks,closes,h.launches()],[2,3,2])
  for(const delay of [480000,960000,1800000,1800000]){
    const deadline=h.store.polling().retries[0]!.retryAt
    await advance(deadline-h.host.now!()-10000)
    assert.equal(h.store.polling().retries[0]!.retryAt,deadline)
    await advance(10000)
    assert.equal(h.store.polling().retries[0]!.retryAt,deadline+delay)
  }
  offline=false
  await advance(1800000)
  assert.deepEqual(h.store.polling().retries,[])
  offline=true
  await advance(10000)
  assert.equal(h.store.polling().retries[0]!.retryAt,h.host.now!()+120000)
  h.store.stop()
  const before=[checks,closes,tick.mock.callCount()]
  h.store.start();h.store.reviewerCapacityChanged();await advance(1800000)
  assert.deepEqual([checks,closes,tick.mock.callCount()],before)
  assert.equal(h.launches(),2)
}))

test('a failed native source leaves a sibling running and a slow WSL poll keeps discovery exclusive',async()=>fixture(async h=>{
  const blocked=barrier()
  let offline=false,reads=0
  const api=h.host.api
  h.host.source=async project=>({
    ...(project==='linux'?{owner:'1'.repeat(64)}:{}),
    api:async(path,paged)=>{
      if(offline&&project==='broken')throw new Error('token=secret')
      if(offline&&project==='linux'&&path==='user'){reads++;await blocked.wait}
      return api(path,paged)
    },
  })
  for(const project of ['broken','healthy','linux']){
    await h.store.configure(project,'owner/repo','assigned-issue',['assigner'])
    if(project==='healthy')await h.store.setMode(h.store.rules()[1]!.id,'automatic')
  }
  const before=h.host.now!()
  await h.store.tick()
  h.advance();h.assign();offline=true
  const slow=h.store.tick()
  try{
    await flush()
    assert.equal(h.launches(),1)
    assert.equal(reads,1)
    const {lastPoll,retries}=h.store.polling()
    assert.equal(lastPoll,h.host.now!())
    const broken=h.store.rules().find(rule=>rule.projectId==='broken')!
    assert.deepEqual(retries,[{scope:'GitHub source',ruleId:broken.id,lastPoll:before,retryAt:lastPoll!+120000}])
    assert.doesNotMatch(JSON.stringify([h.store.polling(),h.store.rules()]),/secret/)
    h.advance();await h.store.tick()
    assert.equal(reads,1)
  }finally{blocked.release();await slow}
  offline=false
  await h.store.tick()
  assert.deepEqual(h.store.polling().retries,[])
  assert.equal(h.launches(),1)
}))

test('source health write failure stops polling and restart preserves pending work and a protective pause',async t=>fixture(async h=>{
  const assign=issueQueue(h)
  await assignedRule(h)
  assign(1)
  h.host.ready=()=>false
  await h.store.tick()
  const pending=h.store.previews()[0]!,lastPoll=h.host.now!()
  const rule=h.store.rules()[0]!
  editRecovery(h,"CREATE TRIGGER broken BEFORE INSERT ON rules BEGIN SELECT RAISE(ABORT,'private disk path'); END")
  h.advance()
  h.block(async()=>{throw new Error('token=secret')})
  t.mock.timers.enable({apis:['setTimeout']})
  const tick=t.mock.method(h.store,'tick')
  h.store.start();await flush()
  assert.equal(h.store.failed,true)
  assert.deepEqual(h.store.polling(),{stopped:'Automation storage',reason:'Desktop could not read, verify or save automation records.',lastPoll,retries:[],pauseSaved:false})
  h.host.ready=()=>true
  await h.store.setPaused(true)
  assert.equal(h.store.polling().pauseSaved,true)
  await assert.rejects(h.store.setPaused(false),/unavailable/)
  await assert.rejects(h.store.startPreview(pending.id),/unavailable/)
  await assert.rejects(h.store.remove(rule.id),/unavailable/)
  await assert.rejects(h.store.setMode(rule.id,'automatic'),/unavailable/)
  await assert.rejects(h.store.configure('x','owner/repo','assigned-issue',['assigner']),/unavailable/)
  h.store.start();h.store.reviewerCapacityChanged();t.mock.timers.tick(300000);await flush()
  assert.equal(tick.mock.callCount(),1)
  editRecovery(h,'DROP TRIGGER broken')
  h.reopen()
  assert.equal(h.store.paused(),true)
  await h.store.tick()
  assert.equal(h.launches(),0)
  assert.equal(h.store.previews()[0]!.id,pending.id)
  await h.store.setPaused(false)
  await h.store.tick();h.advance();await h.store.tick()
  assert.equal(h.launches(),1)
  assert.equal(h.store.previews()[0]!.state,'started')
}))

test('a broken observer cannot change a successful start or prevent shutdown on ownership loss',async()=>fixture(async h=>{
  await assignedRule(h)
  h.host.changed=()=>{throw new Error('observer unavailable')}
  h.assign();await h.store.tick()
  assert.equal(h.store.previews()[0]!.state,'started')
  editRecovery(h,'DELETE FROM owners')
  h.advance();await h.store.tick();await flush()
  assert.equal(h.store.polling().stopped,'Launch ownership')
  assert.throws(()=>new WorkflowAutomations(h.path,h.host),/ownership/)
  assert.equal(h.launches(),1)
}))

for(const sql of [
  'DROP TABLE owners',
  "INSERT INTO switches VALUES('all','typo')",
  "INSERT INTO project_limits VALUES('unused',-1,'broken')",
  "UPDATE rules SET id='moved'",
  "UPDATE previews SET source='github/owner/repo/issue/99'",
  "UPDATE observations SET version='invalid'",
])test('recovery rejects damaged state before polling: '+sql,async()=>fixture(async h=>{
  await assignedRule(h)
  h.assign();h.host.ready=()=>false;await h.store.tick()
  editRecovery(h,sql)
  assert.throws(()=>new WorkflowAutomations(h.path,h.host),/Invalid/)
  assert.equal(h.launches(),0)
}))

test('losing ownership during preflight revokes launch authorization before handoff',async()=>fixture(async h=>{
  await assignedRule(h)
  let checked=false
  h.host.launch=async(_r,_e,authorized,_reserve,_recheck,record,_reviewers,signal)=>{
    assert.equal(authorized(),true)
    editRecovery(h,'DELETE FROM owners')
    assert.equal(authorized(),false)
    assert.equal(signal.aborted,true)
    assert.throws(()=>record!('creating',{name:'desktop-fix-issue-1-abcdef'}),/Automation stopped/)
    checked=true
    throw new Error('preflight stopped')
  }
  h.assign()
  await h.store.tick()
  assert.equal(checked,true)
  assert.equal(h.store.polling().stopped,'Launch ownership')
  assert.equal(h.launches(),0)
  assert.throws(()=>new WorkflowAutomations(h.path,h.host),/ownership/)
}))

test('a fatal parallel discovery aborts and refunds only a proven pre-creation refusal',async()=>fixture(async h=>{
  const held=barrier()
  const api=h.host.api
  h.host.source=async project=>({api,...(project==='linux'?{owner:'a'.repeat(64)}:{})})
  await assignedRule(h)
  await h.store.configure('linux','owner/repo','default-ci',['actions'])
  h.assign()
  let attempts=0
  const launch=h.host.launch
  h.host.launch=async(_r,_e,_canStart,_reserve,_check,_record,_reviewers,signal)=>{
    attempts++
    await held.wait
    if(!signal.aborted)throw new Error('Expected the scheduler to abort the preflight')
    throw new AutomationLaunchRefused('Stopped before checkout')
  }
  const first=h.store.tick()
  try{
    await flush()
    assert.equal(attempts,1)
    editRecovery(h,"CREATE TRIGGER broken BEFORE INSERT ON rules BEGIN SELECT RAISE(ABORT,'write failed'); END")
    h.advance()
    await h.store.tick()
    assert.equal(h.store.failed,true)
    editRecovery(h,'DROP TRIGGER broken')
  }finally{held.release();await first}
  h.host.launch=launch
  h.reopen()
  assert.equal(h.store.previews()[0]?.state,'preview')
  assert.equal(h.store.rules().find(r=>r.projectId==='project')?.launches,0)
  await h.store.tick();await h.store.tick()
  assert.equal(h.launches(),1)
}))

for(const [problem,sql] of [
  ['decode',"UPDATE previews SET value='private broken record'"],
  ['identity',"UPDATE previews SET source='github/owner/repo/issue/9'"],
  ['read','DROP TABLE previews'],
] as const)test('manual revalidation stops on a preview '+problem+' failure during the source read',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  h.assign()
  await h.store.tick()
  const id=h.store.previews()[0]!.id
  h.block(async()=>editRecovery(h,sql))
  await assert.rejects(h.store.startPreview(id),/Automation storage|Invalid preview identity/)
  assert.equal(h.store.polling().stopped,'Automation storage')
  assert.equal(h.launches(),0)
}))

test('inspection stops polling on an unreadable issue attempt table',async()=>fixture(async h=>{
  const id=await uncertainIssue(h)
  editRecovery(h,'DROP TABLE issue_attempts')
  await assert.rejects(h.store.inspectIssue(id),/Automation storage/)
  assert.equal(h.store.polling().stopped,'Automation storage')
  assert.equal(h.launches(),0)
}))

test('a failed switch from Off does not promise a retry for a disabled rule',async()=>fixture(async h=>{
  await assignedRule(h)
  const id=h.store.rules()[0]!.id
  await h.store.setMode(id,'off')
  h.block(async()=>{throw new Error('offline')})
  await assert.rejects(h.store.setMode(id,'automatic'),/offline/)
  assert.equal(h.store.rules()[0]!.mode,'off')
  const reads=h.reads()
  h.advance(1800000);await h.store.tick()
  assert.equal(h.reads(),reads)
  assert.deepEqual(h.store.polling().retries,[])
}))

test('a locked handoff journal leaves one launch uncertain without disabling other assignments',async()=>fixture(async h=>{
  const assign=issueQueue(h)
  await assignedRule(h)
  const path=join(h.dir,'handoff.sqlite'),journal=new WorkflowDeliveries(path),lock=new DatabaseSync(path)
  const launch=h.host.launch
  try{
    lock.exec('BEGIN IMMEDIATE')
    h.host.launch=async(rule,event)=>{
      journal.enqueue({sessionId:'session',source:event.key,revision:event.version,scope:rule.revision,text:'inspect'})
      return {sessionId:'session',taskId:'unexpected'}
    }
    assign(1);await h.store.tick()
    assert.equal(h.store.previews()[0]!.state,'uncertain')
    assert.equal(h.store.failed,false)
  }finally{lock.close();journal.close()}
  h.host.launch=launch
  assign(2);h.advance();await h.store.tick()
  assert.equal(h.launches(),1)
  assert.deepEqual(h.store.previews().map(p=>p.state),['started','uncertain'])
}))

test('an unexpected background dispatch error disables the scheduler and notifies once',async t=>fixture(async h=>{
  const assign=issueQueue(h)
  await assignedRule(h)
  assign(1);assign(2)
  const held=barrier(),launch=h.host.launch
  let notices=0
  h.host.changed=()=>{if(h.store.failed)notices++}
  h.host.launch=async(...args)=>{
    await held.wait
    h.host.ready=()=>{throw new Error('Capacity unavailable')}
    return launch(...args)
  }
  t.mock.timers.enable({apis:['setInterval','setTimeout']})
  const tick=t.mock.method(h.store,'tick')
  h.store.start()
  await flush()
  held.release();await flush()
  assert.equal(h.store.failed,true)
  h.store.start()
  t.mock.timers.tick(30_000)
  await flush()
  assert.equal(tick.mock.callCount(),1)
  assert.equal(notices,1)
  assert.equal(h.launches(),1)
}))

test('queued previews share source-failure backoff instead of one request per preview every tick',async()=>fixture(async h=>{
  await h.store.configure('project','owner/repo','default-ci',['actions']);await h.store.setMode(h.store.rules()[0]!.id,'automatic')
  h.host.ready=()=>false;for(let id=1;id<=3;id++)h.fail(id);h.advance();await h.store.tick();assert.equal(h.store.previews().length,3)
  h.host.ready=()=>true;let failed=0
  h.host.api=async()=>{failed++;throw new Error('Rate limited')}
  for(let i=0;i<4;i++){await h.store.tick();h.advance(10000)}
  assert.equal(failed,1);assert.equal(h.launches(),0)
  h.advance(120001);await h.store.tick();assert.equal(failed,2)
  h.advance(120001);await h.store.tick();assert.equal(failed,2,'second failure uses exponential shared backoff')
}))

test('an assignment is asked about again without reading the default branch\'s commit, which may move',async()=>{
  const reads:string[]=[]
  let assignment=1,actor=7,assignee=8,state='open',branch='main',head='a'.repeat(40)
  const issue=()=>({number:1,state,title:'Title',body:'Body',assignees:[{id:assignee}],updated_at:'2026-12-01T00:00:00Z',repository_url:'https://api.github.com/repos/owner/repo'})
  const api=async(path:string):Promise<unknown>=>{
    reads.push(path)
    if(path==='user')return {id:8,login:'viewer'}
    if(path==='repos/owner/repo')return {default_branch:branch}
    if(path==='repos/owner/repo/commits/main')return {sha:head}
    if(path.includes('issues?'))return [[issue()]]
    if(path.includes('/issues/1/events?'))return [[{id:assignment,event:'assigned',actor:{id:actor},assignee:{id:8},created_at:'2026-12-01T00:00:00Z'}]]
    if(path==='repos/owner/repo/issues/1')return issue()
    throw new Error('Unexpected GitHub read '+path)
  }
  const [event]=await readAutomationEvents(api,'owner/repo','assigned-issue')
  const current=()=>assignmentStillCurrent(api,'owner/repo',event!)
  head='b'.repeat(40);reads.length=0
  assert.equal(await current(),true)
  assert.deepEqual(reads,['repos/owner/repo','user','repos/owner/repo/issues/1/events?per_page=100','repos/owner/repo/issues/1'],'this issue alone, and no commit')
  assignment=2;assert.equal(await current(),false,'assigned again');assignment=1
  actor=9;assert.equal(await current(),false,'another actor');actor=7
  assignee=9;assert.equal(await current(),false,'no longer assigned');assignee=8
  state='closed';assert.equal(await current(),false,'closed');state='open'
  branch='next';assert.equal(await current(),false,'another default branch');branch='main'
  assert.equal(await current(),true)
  assert.equal(await assignmentStillCurrent(api,'owner/other',event!),false)
  assert.equal(await assignmentStillCurrent(api,'owner/repo',{...event!,key:'github/owner/repo/pull/1'}),false)
})

const issueList='repos/owner/repo/issues?assignee=viewer&state=open&per_page=100'
/** The fixture's rule on automatic, with the paths it reads. `intercept` can answer in place of the fixture. */
async function assignedRule(h:Awaited<ReturnType<typeof setup>>,intercept:(path:string)=>unknown=()=>undefined):Promise<{paths:string[];take:()=>string[]}>{
  const paths:string[]=[],api=h.host.api
  h.host.api=async(path,paged)=>{paths.push(path);const answer=await intercept(path);return answer===undefined?api(path,paged):answer}
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  await h.store.setMode(h.store.rules()[0]!.id,'automatic')
  return {paths,take:()=>paths.splice(0)}
}
const issueEvents=(number=1):string=>`repos/owner/repo/issues/${number}/events?per_page=100`
const frame=['repos/owner/repo','repos/owner/repo/commits/main','user']

test('a poll reads the events of an issue only until its assignment is certain, and a baseline always does',async()=>fixture(async h=>{
  h.assign(5)
  const {take}=await assignedRule(h)
  assert.deepEqual(take(),['users/assigner',...frame,issueList,issueEvents(),issueList,frame[1],...frame,issueList,issueEvents(),issueList,frame[1]])
  h.advance(119_999);await h.store.tick()
  assert.ok(take().includes(issueEvents()),'119 seconds after the first sight is too early')
  h.advance();await h.store.tick()
  assert.ok(take().includes(issueEvents()),'read once more, and now it is certain')
  h.advance();await h.store.tick()
  assert.deepEqual(take(),[...frame,issueList,frame[1]])
  // A rule made now has to see the same version that the polls see, from GitHub itself.
  await h.store.setMode(h.store.rules()[0]!.id,'automatic')
  assert.ok(take().includes(issueEvents()))
  await h.store.setPaused(true);await h.store.setPaused(false)
  assert.deepEqual(take(),[],'Resume does not establish a new assignment baseline')
  await h.store.tick()
  assert.ok(take().includes(issueEvents()),'the first resumed poll checks even a cached assignment')
  // A comment changes the issue, not its assignment.
  h.issue.updated_at='2026-11-02T13:00:00Z';h.advance();await h.store.tick()
  assert.ok(take().includes(issueEvents()))
  assert.equal(h.store.previews().length,0)
  assert.equal(h.launches(),0)
}))

test('setting the computer clock forward does not make a young assignment certain',async()=>fixture(async h=>{
  h.assign(5)
  const {take}=await assignedRule(h)
  for(let poll=0;poll<3;poll++){
    h.setClock(3_600_000);take();await h.store.tick()
    assert.ok(take().includes(issueEvents()))
  }
}))

for(const [what,hidden] of [['events',(path:string)=>path===issueEvents()],['issue',(path:string)=>path.endsWith('/issues/1')],
  ['issues',(path:string)=>path.includes('/issues')]] as const)test(`a start keeps its preview while GitHub hides the ${what} of an issue that is still assigned`,async()=>fixture(async h=>{
  let hide=false
  await assignedRule(h,path=>{if(hide&&hidden(path))throw new GithubReadFailed(404,false)})
  h.host.ready=()=>false
  h.assign(5);h.advance();await h.store.tick()
  assert.equal(h.store.previews()[0]?.state,'preview')
  h.host.ready=()=>true;hide=true
  h.advance(10_000);await h.store.tick()
  assert.equal(h.store.previews()[0]?.state,'preview')
  assert.equal(h.store.rules()[0]?.health,'source unavailable')
  hide=false
  for(let poll=0;poll<3;poll++){h.advance();await h.store.tick()}
  assert.deepEqual(h.store.previews().map(p=>p.state),['started'])
  assert.equal(h.launches(),1)
}))

test('enabling a rule fails while GitHub hides the events of an assigned issue, and starts nothing old',async()=>fixture(async h=>{
  let hide=false
  const api=h.host.api
  h.host.api=async(path,paged)=>{if(hide&&path===issueEvents())throw new GithubReadFailed(404,false);return api(path,paged)}
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'])
  const id=h.store.rules()[0]!.id
  // GitHub's clock is ahead of this computer's, so the time of the assignment does not tell that it is old.
  h.assign(5);h.setClock(-30_000)
  await h.store.tick()
  const before=h.store.rules()[0]!
  hide=true
  await assert.rejects(h.store.setMode(id,'automatic'))
  assert.deepEqual([h.store.rules()[0]!.mode,h.store.rules()[0]!.revision],[before.mode,before.revision])
  hide=false
  await h.store.setMode(id,'automatic')
  for(let poll=0;poll<3;poll++){h.advance();await h.store.tick()}
  assert.equal(h.launches(),0)
}))

test('a failed batch after Resume retries all nine assignments without another Resume',async()=>fixture(async h=>{
  const assign=issueQueue(h)
  let unavailable=true
  await assignedRule(h,path=>{if(unavailable&&path===issueEvents(5))throw new GithubReadFailed(502,false)})
  const rule=h.store.rules()[0]!
  await h.store.tick()
  await h.store.setPaused(true)
  h.advance(60_000)
  for(let n=1;n<=9;n++)assign(n)
  await h.store.setPaused(false)
  await h.store.tick()
  assert.equal(h.store.rules()[0]!.health,'source unavailable')
  assert.equal(observedVersions(h.path,rule.id).size,0,'a partial read must not consume any assignments')
  assert.equal(h.store.previews().length,0)
  assert.equal(h.launches(),0)

  unavailable=false
  const launch=h.host.launch,started:string[]=[]
  let active=0
  h.host.ready=project=>active<h.store.projectLimits(project).limit
  h.host.launch=async(...args)=>{
    const receipt=await launch(...args)
    active++
    started.push(args[1].key)
    return receipt
  }
  // Two concurrent slots and three starts per UTC day, using only ordinary polls.
  for(let day=0;day<3;day++){
    h.advance(day===0?120_001:86_400_000)
    active=0
    await h.store.tick()
    assert.equal(started.length,day*3+2)
    active=0
    await h.store.tick()
    h.advance();await h.store.tick()
    assert.equal(started.length,day*3+3)
  }
  assert.equal(new Set(started).size,9)
  assert.equal(h.store.previews().length,9)
  assert.ok(h.store.previews().every(p=>p.state==='started'))
}))

test('another pause and Resume cannot bypass backoff after a failed assignment read',async()=>fixture(async h=>{
  let hide=false
  const {take}=await assignedRule(h,path=>{if(hide&&path===issueEvents())throw new GithubReadFailed(404,false)})
  await h.store.tick()
  await h.store.setPaused(true)
  h.assign()
  hide=true
  await h.store.setPaused(false)
  await h.store.tick()
  assert.equal(h.store.rules()[0]!.health,'source unavailable')
  assert.equal(h.store.previews().length,0)
  hide=false
  take()
  await h.store.setPaused(true);await h.store.setPaused(false);await h.store.tick()
  assert.deepEqual(take(),[],'pausing again does not bypass source backoff')
  for(let i=0;i<3;i++){h.advance();await h.store.tick()}
  assert.deepEqual(h.store.previews().map(p=>p.state),['started'])
  assert.equal(h.launches(),1)
}))

test('an issue deleted while a poll reads its events is no failure',async()=>fixture(async h=>{
  h.assign(5)
  let gone=false
  const {take}=await assignedRule(h,path=>{if(path===issueEvents()&&gone){h.issue.state='closed';throw new GithubReadFailed(404,false)}})
  gone=true
  take();h.advance();await h.store.tick()
  assert.ok(take().includes(issueEvents()))
  assert.equal(h.store.rules()[0]!.health,'automatic')
}))

test('an outdated history at the poll that settles an assignment hides a newer one for a limited time',async()=>fixture(async h=>{
  h.assign(5)
  let outdated:unknown
  const {take}=await assignedRule(h,path=>path===issueEvents()?outdated:undefined)
  outdated=structuredClone(await h.host.api(issueEvents(),true))
  h.host.ready=()=>false
  // The list already shows the change, and the history does not.
  h.assign(7);h.issue.updated_at='2026-11-02T15:00:00Z'
  h.advance();await h.store.tick()
  h.advance();await h.store.tick()
  outdated=undefined;take()
  let polls=0
  for(;!h.store.previews().length&&polls<20;polls++){h.advance(60_000);await h.store.tick()}
  assert.equal(h.store.previews().length,1)
  assert.equal(polls,10)
  assert.equal(take().filter(path=>path===issueEvents()).length,1,'the polls until then read no history')
}))

test('an issue that changes between the two lists stays uncertain',async()=>fixture(async h=>{
  h.assign(5)
  let comments=0
  const {take}=await assignedRule(h,path=>{if(path===issueEvents())h.issue.updated_at=new Date(Date.parse('2026-11-02T14:00:00Z')+1000*++comments).toISOString()})
  for(let poll=0;poll<4;poll++){
    h.advance();take();await h.store.tick()
    assert.ok(take().includes(issueEvents()))
  }
}))

test('the title and text of a certain issue are still the current ones',async()=>fixture(async h=>{
  h.assign(5)
  const memory=new AssignmentMemory((()=>{let time=0;return()=>time+=200_000})())
  const read=(reuse:boolean)=>readAutomationEvents(h.host.api,'owner/repo','assigned-issue',undefined,{memory,reuse})
  const [first]=await read(true)
  await read(true)
  const reads=h.reads()
  h.issue.title='New title'
  const [later]=await read(true)
  assert.equal(h.reads()-reads,5)
  assert.match(later!.body,/^Issue #1: New title\n/)
  assert.deepEqual({...later,body:''},{...first,body:''})
}))

test('a new assignment starts once, and an outdated answer of GitHub afterwards starts nothing',async()=>fixture(async h=>{
  h.assign(5)
  let outdated:unknown
  const {take}=await assignedRule(h,path=>path===issueEvents()?outdated:undefined)
  for(let poll=0;poll<3;poll++){h.advance();await h.store.tick()}
  outdated=await h.host.api(issueEvents(),true)
  outdated=structuredClone(outdated)
  const before=outdated;outdated=undefined
  h.advance();h.assign(6);take();await h.store.tick()
  assert.equal(h.launches(),1)
  assert.deepEqual(take().slice(-6),[...frame,issueEvents(),'repos/owner/repo/issues/1',frame[1]],'a start asks for its own issue only')
  h.host.changed=()=>{}
  const versions=()=>h.store.previews().map(p=>p.version)
  const started=versions()
  // The same assignment under an older time and an older history, then under the right ones again.
  const now=h.issue.updated_at
  outdated=before;h.issue.updated_at='2026-11-02T11:00:00Z'
  for(let poll=0;poll<3;poll++){h.advance();await h.store.tick()}
  outdated=undefined;h.issue.updated_at=now
  for(let poll=0;poll<3;poll++){h.advance();await h.store.tick()}
  assert.deepEqual(versions(),started)
  assert.equal(h.launches(),1)
}))

test('a slow reading that finishes after a newer one reports the newer assignment',async()=>fixture(async h=>{
  const memory=new AssignmentMemory(),api=h.host.api
  h.assign(5)
  let release=()=>{},slow=true
  const held=new Promise<void>(resolve=>{release=resolve})
  const read=()=>readAutomationEvents(async(path,paged)=>{
    const answer=structuredClone(await api(path,paged))
    if(slow&&path===issueEvents()){slow=false;await held}
    return answer
  },'owner/repo','assigned-issue',undefined,{memory})
  const older=read()
  while(slow)await new Promise(resolve=>setImmediate(resolve))
  h.assign(6)
  const newer=await read()
  release()
  assert.equal((await older)[0]!.version,newer[0]!.version)
}))

test('a list whose pages shift hides no issue, also when the person selects Start',async()=>fixture(async h=>{
  let lists=0,hide=false
  const {take}=await assignedRule(h,path=>path===issueList&&(++lists,hide)?[[]]:undefined)
  h.host.ready=()=>false
  h.advance();h.assign(5)
  lists=0
  const api=h.host.api
  h.host.api=async(path,paged)=>{if(path===issueEvents())hide=true;return api(path,paged)}
  take();await h.store.tick()
  assert.equal(lists,2)
  assert.ok(take().includes('repos/owner/repo/issues/1'),'missing from the second list, so asked for by number')
  assert.deepEqual(h.store.previews().map(p=>p.state),['preview'])
  h.host.ready=()=>true
  await h.store.startPreview(h.store.previews()[0]!.id)
  assert.equal(lists,2)
  assert.equal(h.launches(),1)
}))

for(const [what,answer] of [
  ['answers 410',()=>{throw new GithubReadFailed(410,false)}],
  ['answers 404',()=>{throw new GithubReadFailed(404,false)}],
  ['is now in another repository',(issue:object)=>({...issue,repository_url:'https://api.github.com/repos/owner/other'})],
  ['has another number after a move',(issue:object)=>({...issue,number:40})],
] as const)test(`a waiting issue that ${what} goes stale and does not hold up the next one`,async()=>fixture(async h=>{
  let removed=false
  const second={...h.issue,number:2}
  await assignedRule(h,path=>{
    if(path===issueList)return [removed?[second]:[h.issue,second]]
    if(path===issueEvents(2))return [[{id:Date.parse(h.issue.updated_at),event:'assigned',actor:{id:7},assignee:{id:8},created_at:new Date(Date.parse(h.issue.updated_at)).toISOString()}]]
    if(path.endsWith('/issues/2'))return second
    if(removed&&path.endsWith('/issues/1'))return answer(h.issue)
    return undefined
  })
  h.host.ready=()=>false
  h.advance();h.assign(5)
  await h.store.setMode(h.store.rules()[0]!.id,'automatic')
  h.advance();h.assign(6);second.updated_at=h.issue.updated_at
  await h.store.tick()
  const waiting=()=>Object.fromEntries(h.store.previews().map(p=>[p.key.at(-1),p.state]))
  assert.deepEqual(waiting(),{1:'preview',2:'preview'})
  removed=true;h.host.ready=()=>true
  h.advance();await h.store.tick()
  assert.deepEqual(waiting(),{1:'stale',2:'started'})
}))

test('a repository GitHub does not show is a failure of the source, not of the issue, and a renamed one still works',async()=>fixture(async h=>{
  let fail=false,renamed=false
  await assignedRule(h,path=>{
    if(path!=='repos/owner/repo')return undefined
    if(fail)throw new GithubReadFailed(404,false)
    return renamed?{default_branch:'main',full_name:'Owner/New-name'}:undefined
  })
  h.host.ready=()=>false
  h.advance();h.assign(5);await h.store.tick()
  h.host.ready=()=>true
  fail=true
  await h.store.startPreview(h.store.previews()[0]!.id)
  assert.equal(h.store.previews()[0]!.state,'preview')
  assert.equal(h.store.rules()[0]!.health,'source unavailable')
  fail=false;renamed=true;h.issue.repository_url='https://api.github.com/repos/owner/new-name'
  h.advance(300_000);await h.store.startPreview(h.store.previews()[0]!.id)
  assert.equal(h.launches(),1)
}))

test('events of many issues are read four at a time, and one failure fails the reading',async()=>fixture(async h=>{
  const issues=Array.from({length:20},(_,index)=>({...h.issue,number:index+1}))
  let open=0,most=0,calls=0,broken=false
  const api:typeof h.host.api=async(path,paged)=>{
    calls++
    if(path===issueList)return [issues]
    const number=/issues\/(\d+)\/events/.exec(path)?.[1]
    if(!number)return h.host.api(path,paged)
    most=Math.max(most,++open)
    await new Promise(resolve=>setImmediate(resolve))
    open--
    if(broken&&number==='7')throw new GithubReadFailed(502,false)
    return [[{id:100+Number(number),event:'assigned',actor:{id:7},assignee:{id:8},created_at:h.issue.updated_at}]]
  }
  const events=await readAutomationEvents(api,'owner/repo','assigned-issue')
  assert.deepEqual(events.map(e=>e.key),issues.map(issue=>`github/owner/repo/issue/${issue.number}`))
  assert.deepEqual([most,calls],[4,26])
  broken=true;calls=0
  await assert.rejects(readAutomationEvents(api,'owner/repo','assigned-issue'),/unavailable/)
  for(let turn=0;turn<50;turn++)await new Promise(resolve=>setImmediate(resolve))
  assert.ok(calls<=4+10,`${calls} requests: nothing more is asked after the failure`)
}))

type RecoveryFixture = Awaited<ReturnType<typeof setup>>
async function uncertainIssue(h:RecoveryFixture, delivery=true, fail?:AutomationHost['launch']){
  const api=h.host.api
  h.host.api=async(path,paged)=>{
    if(path.endsWith('/issues/1'))return {...h.issue,labels:[]}
    if(paged&&/\/(timeline|branches|pulls)\?/.test(path))return [[]]
    return api(path,paged)
  }
  h.host.inspectIssue=async()=>{}
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'],undefined,delivery?deliveryChoice:undefined)
  const rule=h.store.rules()[0]!
  h.store.setLimits(rule.id,rule.revision,'',1,2,false)
  await h.store.setMode(rule.id,'automatic',rule.revision,h.store.projectLimits('project').version)
  h.assign()
  const launch=h.host.launch
  h.host.launch=fail??(async()=>{throw new Error('token=never-record-this')})
  await h.store.tick()
  h.host.launch=launch
  return h.store.previews()[0]!.id
}
function editRecovery(h:RecoveryFixture,sql:string){
  const db=new DatabaseSync(h.path)
  try{db.exec(sql)}finally{db.close()}
}

test('a manual retry rolls back without exposing SQLite diagnostics or losing ownership',async()=>fixture(async h=>{
  const id=await uncertainIssue(h)
  const token=(await h.store.inspectIssue(id)).confirmation!
  editRecovery(h,"CREATE TRIGGER blocked BEFORE INSERT ON issue_attempts BEGIN SELECT RAISE(ABORT,'private retry data'); END")
  await assert.rejects(h.store.retryIssue(id,token),{message:'Automation storage is unavailable.'})
  assert.equal(h.store.polling().stopped,'Automation storage')
  assert.doesNotMatch(JSON.stringify(h.store.polling()),/private retry data/)
  editRecovery(h,'DROP TRIGGER blocked')
  h.reopen()
  assert.equal(h.store.previews()[0]?.state,'uncertain')
  assert.equal(h.store.rules()[0]?.dayLaunches,1)
  assert.equal(h.launches(),0)
}))

test('a retry clears the previous Git diagnostic without releasing the issue reservation',async()=>fixture(async h=>{
  const failure=checkoutFailure('revision','timeout',30_000,30_010)
  const id=await uncertainIssue(h,true,async()=>{throw failure})
  assert.deepEqual(h.store.previews()[0]!.checkoutFailure,failure.diagnostic)
  const report=await h.store.inspectIssue(id)
  assert.ok(report.confirmation)
  const launch=h.host.launch
  const second=checkoutFailure('fetch','timeout',180_000,180_010)
  h.host.launch=async()=>{throw new AutomationLaunchRefused(second.message,'start',second.diagnostic)}
  await h.store.retryIssue(id,report.confirmation)
  h.reopen()
  assert.equal(h.store.previews()[0]!.state,'uncertain')
  assert.deepEqual(h.store.previews()[0]!.checkoutFailure,second.diagnostic)
  assert.equal(h.store.rules()[0]!.dayLaunches,1)
  h.host.launch=launch
  const next=await h.store.inspectIssue(id)
  assert.ok(next.confirmation)
  await h.store.retryIssue(id,next.confirmation)
  const [preview]=h.store.previews()
  assert.equal(preview!.checkoutFailure,undefined)
  assert.equal(preview!.state,'started')
  assert.equal(h.store.rules()[0]!.dayLaunches,1)
}))

test('a held issue retry keeps its slot while its rule and other rules keep polling',async()=>fixture(async h=>{
  const id=await uncertainIssue(h),rule=h.store.rules()[0]!
  h.store.setLimits(rule.id,rule.revision,h.store.projectLimits('project').version,1,1,false)
  await h.store.configure('project','owner/repo','default-ci',['actions'])
  const ci=h.store.rules().find(r=>r.template==='default-ci')!
  await h.store.setMode(ci.id,'automatic',ci.revision,h.store.projectLimits('project').version)
  const token=(await h.store.inspectIssue(id)).confirmation!
  const inspection=barrier(),launching=barrier(),{api,launch}=h.host
  let polls=0
  h.host.api=async(path,paged)=>{if(path===issueList)polls++;return api(path,paged)}
  h.host.inspectIssue=async()=>inspection.wait
  h.host.launch=async(...args)=>{
    if(args[0].id===rule.id){await args[4]();await launching.wait}
    return launch(...args)
  }
  const retry=h.store.retryIssue(id,token)
  try{
    await flush()
    h.advance();h.fail(1);await h.store.tick()
    assert.ok(polls>0)
    const waiting=h.store.previews().find(p=>p.ruleId===ci.id)!
    assert.equal(waiting.state,'preview')
    await assert.rejects(h.store.startPreview(waiting.id),/slots/)
    inspection.release();await flush()
    assert.equal(h.store.previews().find(p=>p.id===id)!.state,'launching')
    const before=polls
    h.advance();await h.store.tick()
    assert.ok(polls>before)
    assert.equal(h.launches(),0)
  }finally{inspection.release();launching.release();await retry}
  await h.store.tick()
  assert.deepEqual(h.store.previews().map(p=>p.state),['started','started'])
  assert.equal(h.launches(),2)
  assert.equal(h.store.rules().find(r=>r.id===rule.id)!.dayLaunches,1)
}))

test('shutdown during retry inspection prevents a late reservation',async()=>fixture(async h=>{
  const id=await uncertainIssue(h),token=(await h.store.inspectIssue(id)).confirmation!
  h.host.inspectIssue=async()=>h.reopen()
  await assert.rejects(h.store.retryIssue(id,token),/Automation is unavailable/)
  assert.equal(h.store.previews()[0]!.state,'uncertain')
  assert.equal(h.launches(),0)
}))

test('same-day retries re-inspect and compete for just the original reservation even at the daily limit',async()=>fixture(async h=>{
  const id=await uncertainIssue(h)
  const report=await h.store.inspectIssue(id)
  assert.ok(report.confirmation,JSON.stringify(report.blockers))
  assert.equal(report.history[0]?.stage,'preflight')
  assert.match(report.history[0]!.reason,/checks failed/)
  assert.doesNotMatch(JSON.stringify(report),/never-record-this/)
  const token=report.confirmation
  const results=await Promise.allSettled([h.store.retryIssue(id,token),h.store.retryIssue(id,token)])
  assert.deepEqual(results.map(r=>r.status).sort(),['fulfilled','rejected'])
  assert.equal(h.launches(),1)
  assert.equal(h.store.previews()[0]!.state,'started')
  const [rule]=h.store.rules()
  assert.deepEqual([rule!.launches,rule!.dayLaunches],[1,1])
  await assert.rejects(h.store.retryIssue(id,token))
}))

test('a delivery retry waits before repeating inspection and checks reviewers again before charging a new day',async()=>fixture(async h=>{
  const id=await uncertainIssue(h)
  const pool=reviewerPool(h)
  const report=await h.store.inspectIssue(id)
  assert.ok(report.confirmation,'read-only inspection is available even with no free seats')
  const original=h.store.rules()[0]!
  h.advance(86400000)
  const reads=h.reads()
  await assert.rejects(h.store.retryIssue(id,report.confirmation),/Waiting for 2/)
  assert.equal(h.reads(),reads)
  pool.free=2
  h.host.inspectIssue=async()=>{pool.free=1}
  await assert.rejects(h.store.retryIssue(id,report.confirmation),/Waiting for 2/)
  assert.equal(h.store.rules()[0]!.day,original.day)
  assert.equal(h.store.previews()[0]!.state,'uncertain')
  assert.equal((await h.store.inspectIssue(id)).history.length,1)
  assert.equal(h.launches(),0)
}))

for(const later of [false,true])test('a late reviewer shortage on retry preserves prior ownership, evidence and charges, later day='+later,async()=>fixture(async h=>{
  const id=await uncertainIssue(h)
  const pool=reviewerPool(h)
  pool.free=2
  const original=await h.store.inspectIssue(id)
  assert.ok(original.confirmation)
  if(later)h.advance(86400000)
  const launch=h.host.launch
  h.host.launch=async(...args)=>{
    pool.free=1
    args[6]!()
    return launch(...args)
  }
  await assert.rejects(h.store.retryIssue(id,original.confirmation),/Waiting for 2/)
  assert.equal(h.launches(),0)
  h.reopen()
  assert.equal(h.store.previews()[0]!.state,'uncertain')
  const rule=h.store.rules()[0]!
  assert.deepEqual([rule.launches,rule.dayLaunches],[1,later?0:1])
  const report=await h.store.inspectIssue(id)
  assert.equal(report.history.length,2)
  assert.deepEqual(report.history[0],original.history[0])
  assert.match(report.history[1]!.reason,/refused/)
  assert.ok(report.confirmation,JSON.stringify(report.blockers))
  pool.free=2
  h.host.launch=launch
  await assert.rejects(h.store.retryIssue(id,original.confirmation),/changed/)
  await h.store.retryIssue(id,report.confirmation)
  assert.equal(h.launches(),1)
  assert.equal(h.store.previews()[0]!.state,'started')
  assert.deepEqual(h.store.rules().map(r=>[r.launches,r.dayLaunches]),[[1,1]])
}))

test('refusal on a later UTC day keeps the owner, earlier evidence and exactly one current charge',async()=>fixture(async h=>{
  const id=await uncertainIssue(h,true,async(_r,_e,_a,_reserve,_check,record)=>{
    record!('creating',{name:'desktop-fix-issue-1-123abc'})
    record!('checkout')
    throw new Error('private checkout error')
  })
  const launch=h.host.launch
  h.advance(86400000)
  h.host.launch=async()=>{throw new AutomationLaunchRefused('private refusal')}
  const token=(await h.store.inspectIssue(id)).confirmation!
  await h.store.retryIssue(id,token)
  h.reopen()
  const report=await h.store.inspectIssue(id)
  assert.deepEqual(report.history.map(a=>a.stage),['checkout','preflight'])
  assert.equal(report.history[0]?.name,'desktop-fix-issue-1-123abc')
  assert.match(report.history[1]!.reason,/refused/)
  assert.ok(report.confirmation)
  assert.doesNotMatch(JSON.stringify(report),/private/)
  h.host.launch=launch
  await assert.rejects(h.store.retryIssue(id,token))
  h.host.inspectIssue=async(target,report)=>{
    if(target.attempts.some(a=>a.name))report.blockers.push('earlier worktree returned')
  }
  await assert.rejects(h.store.retryIssue(id,report.confirmation),/earlier worktree/)
  h.host.inspectIssue=async()=>{}
  await h.store.retryIssue(id,report.confirmation)
  const rule=h.store.rules()[0]!
  assert.deepEqual([rule.launches,rule.dayLaunches,rule.day,h.launches()],[1,1,Math.floor(h.host.now!()/86400000),1])
}))

for(const phase of ['preflight','creating','checkout','handoff'] as const)
test('restart during '+phase+' keeps issue ownership and distinguishes interrupted creation',async()=>fixture(async h=>{
  const id=await uncertainIssue(h,true,async(_r,_e,_a,_reserve,_check,record)=>{
    if(phase!=='preflight')record!('creating',{name:'desktop-fix-issue-1-123abc'})
    if(phase==='checkout'||phase==='handoff')record!('checkout')
    if(phase==='handoff')record!('handoff',{tabId:'tab-2',sessionId:'abc'})
    h.store.stop()
    throw new Error('shutdown')
  })
  h.reopen()
  const result=await h.store.inspectIssue(id)
  assert.match(result.history[0]!.reason,/restarted/)
  assert.equal(result.history[0]?.stage,phase)
  assert.equal(!!result.confirmation,phase==='preflight')
  h.advance()
  await h.store.tick()
  assert.equal(h.launches(),0)
  assert.equal(h.store.previews()[0]!.state,'uncertain')
}))

test('a retry that crashes after creation intent cannot run again after restart',async()=>fixture(async h=>{
  const id=await uncertainIssue(h)
  h.host.launch=async(_r,_e,_a,_reserve,_check,record)=>{
    record!('creating',{name:'desktop-fix-issue-1-123abc'})
    h.store.stop()
    throw new Error('shutdown')
  }
  await h.store.retryIssue(id,(await h.store.inspectIssue(id)).confirmation!)
  h.reopen()
  const result=await h.store.inspectIssue(id)
  assert.equal(result.history.length,2)
  assert.equal(result.confirmation,undefined)
  assert.equal(h.store.rules()[0]!.launches,1)
}))

test('reassignment never launches by itself, and requires a new explicit inspection',async()=>fixture(async h=>{
  const id=await uncertainIssue(h)
  const token=(await h.store.inspectIssue(id)).confirmation!
  h.issue.assignees=[]
  await assert.rejects(h.store.retryIssue(id,token),/assignment/)
  h.issue.assignees=[{id:8}]
  h.assign(9);h.advance()
  await h.store.tick()
  assert.equal(h.launches(),0)
  await assert.rejects(h.store.retryIssue(id,token),/assignment/)
  const report=await h.store.inspectIssue(id)
  assert.match(report.notes.join(' '),/reassigned/)
  await h.store.retryIssue(id,report.confirmation!)
  assert.equal(h.launches(),1)
  assert.equal(h.store.rules()[0]!.launches,1)
}))

test('even with a clean checkout and no session, handoff and worker evidence block another launch',async()=>fixture(async h=>{
  const id=await uncertainIssue(h,true,async(_r,_e,_a,reserve,_check,record)=>{
    const name='desktop-fix-issue-1-abcdef'
    record!('creating',{name})
    record!('handoff',{tabId:'tab-8'})
    reserve(name,'/tmp/'+name)
    throw new Error('receipt lost')
  })
  h.reopen()
  const result=await h.store.inspectIssue(id)
  assert.equal(result.confirmation,undefined)
  assert.match(result.blockers.join(' '),/delivered.*worker/)
  editRecovery(h,'DELETE FROM issue_attempts')
  const legacy=await h.store.inspectIssue(id)
  assert.equal(legacy.legacy,true)
  assert.match(legacy.blockers.join(' '),/older record.*worker/)
  assert.equal(legacy.confirmation,undefined)
}))

test('a malformed Git diagnostic is discarded without losing an uncertain issue or its owner',async()=>fixture(async h=>{
  const id=await uncertainIssue(h,true,async()=>{throw checkoutFailure('add','timeout',60_000,60_010)})
  editRecovery(h,"UPDATE previews SET value=json_set(value,'$.checkoutFailure.path','/private/token')")
  h.reopen()
  const [preview]=h.store.previews()
  assert.equal(preview!.state,'uncertain')
  assert.equal(preview!.checkoutFailure,undefined)
  assert.doesNotMatch(JSON.stringify(preview),/private/)
  await assert.rejects(h.store.startPreview(id))
  assert.equal(h.store.rules()[0]!.dayLaunches,1)
}))

test('corrupt attempt diagnostics cannot disable the store or grant a retry',async()=>fixture(async h=>{
  const id=await uncertainIssue(h)
  editRecovery(h,"UPDATE issue_attempts SET value='not-json'")
  h.reopen()
  assert.equal(h.store.failed,false)
  const report=await h.store.inspectIssue(id)
  assert.equal(report.confirmation,undefined)
  assert.match(report.blockers.join(' '),/damaged/)
  assert.equal(h.store.previews()[0]?.state,'uncertain')
}))

test('a missing legacy delivery ledger after a rule move cannot prove a clean launch',async()=>fixture(async h=>{
  const id=await uncertainIssue(h)
  editRecovery(h,'DELETE FROM issue_attempts')
  const rule=h.store.rules()[0]!
  await h.store.configure('other','owner/repo','assigned-issue',['assigner'],rule.id,deliveryChoice)
  const result=await h.store.inspectIssue(id)
  assert.match(result.blockers.join(' '),/original project/)
  assert.equal(result.confirmation,undefined)
  await assert.rejects(h.store.retryIssue(id,'0'.repeat(64)))
}))

test('in-flight rule deletion aborts retry and prunes attempts without freeing the issue',async()=>fixture(async h=>{
  const id=await uncertainIssue(h),rule=h.store.rules()[0]!
  const token=(await h.store.inspectIssue(id)).confirmation!
  h.host.inspectIssue=async()=>h.store.remove(rule.id)
  await assert.rejects(h.store.retryIssue(id,token))
  const db=new DatabaseSync(h.path)
  try{
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM issue_attempts').get()?.n,0)
    assert.equal(db.prepare('SELECT preview FROM owners').get()?.preview,id)
  }finally{db.close()}
  assert.equal(h.launches(),0)
}))

test('a retry revalidates investigation text, pause epochs, limits, settings and available slots',async()=>fixture(async h=>{
  const id=await uncertainIssue(h,false),token=(await h.store.inspectIssue(id)).confirmation!
  const original=h.issue.body
  h.issue.body='Changed after inspection'
  await assert.rejects(h.store.retryIssue(id,token),/text changed/)
  h.issue.body=original
  h.host.ready=()=>false
  await assert.rejects(h.store.retryIssue(id,token),/slots/)
  h.host.ready=()=>true
  h.host.inspectIssue=async()=>{
    await h.store.setPaused(true,'project')
    await h.store.setPaused(false,'project')
  }
  await assert.rejects(h.store.retryIssue(id,token),/pause changed/)
  h.host.inspectIssue=async()=>{}
  h.revoke()
  await assert.rejects(h.store.retryIssue(id,token))
  assert.equal(h.store.previews()[0]?.state,'uncertain')
  assert.equal(h.store.rules()[0]!.dayLaunches,1)
  assert.equal(h.launches(),0)
}))

test('failed checkpoint prevents prompt handoff, and an indeterminate checkout cannot be retried',async()=>fixture(async h=>{
  let sent=false
  const id=await uncertainIssue(h,false,async(_r,_e,_a,_reserve,_check,record)=>{
    record!('creating',{name:'desktop-investigate-issue-1-123abc'})
    editRecovery(h,`CREATE TRIGGER broken BEFORE UPDATE ON issue_attempts
      WHEN json_extract(NEW.value,'$.stage')='handoff' BEGIN SELECT RAISE(ABORT,'write failed'); END;`)
    record!('handoff',{sessionId:'session'})
    sent=true
    throw new Error('not reached')
  })
  assert.equal(sent,false)
    assert.equal(h.store.polling().stopped,'Automation storage')
    await assert.rejects(h.store.inspectIssue(id),/unavailable/)
    editRecovery(h,'DROP TRIGGER broken')
    h.reopen()
  h.host.launch=async(_r,_e,_a,_reserve,_check,record)=>{
    record!('creating',{name:'desktop-investigate-issue-1-456abc'})
    throw checkoutFailure('add','timeout',60_000,60_012)
  }
  await h.store.retryIssue(id,(await h.store.inspectIssue(id)).confirmation!)
  const report=await h.store.inspectIssue(id)
  assert.equal(report.confirmation,undefined)
  assert.match(report.history.at(-1)!.reason,/timeout/)
}))

test('an intervening charge prevents moving a retry into a full UTC day',async()=>fixture(async h=>{
  const id=await uncertainIssue(h)
  const token=(await h.store.inspectIssue(id)).confirmation!
  h.advance(86400000)
  const day=Math.floor(h.host.now!()/86400000)
  editRecovery(h,`UPDATE rules SET value=json_set(value,'$.day',${day},'$.launches',2,'$.dayLaunches',1)`)
  await assert.rejects(h.store.retryIssue(id,token),/daily limit/)
  const rule=h.store.rules()[0]!
  assert.deepEqual([rule.launches,rule.dayLaunches,h.store.previews()[0]!.state],[2,1,'uncertain'])
}))

test('inspection never grants a retry on a failed probe or a new claim, even after an earlier clean inspection',async()=>fixture(async h=>{
  const id=await uncertainIssue(h)
  const token=(await h.store.inspectIssue(id)).confirmation!
  const api=h.host.api
  h.host.api=async(path,paged)=>path.endsWith('/issues/1')?{...h.issue,labels:[{name:'in-progress'}]}:api(path,paged)
  await assert.rejects(h.store.retryIssue(id,token),/label/)
  h.host.api=api
  h.host.inspectIssue=async()=>{throw new Error('private path')}
  await assert.rejects(h.store.retryIssue(id,token),/Could not verify the original project/)
  assert.equal(h.store.previews()[0]?.state,'uncertain')
  assert.equal(h.launches(),0)
}))

test('an unchanged action can recover after mode change only when the rule is enabled and re-inspected',async()=>fixture(async h=>{
  const id=await uncertainIssue(h)
  const token=(await h.store.inspectIssue(id)).confirmation!
  const rule=h.store.rules()[0]!
  await h.store.setMode(rule.id,'off',rule.revision)
  await assert.rejects(h.store.retryIssue(id,token),/mode/)
  await h.store.setMode(rule.id,'preview',h.store.rules()[0]!.revision)
  await assert.rejects(h.store.retryIssue(id,token),/changed/)
  await h.store.retryIssue(id,(await h.store.inspectIssue(id)).confirmation!)
  assert.equal(h.launches(),1)
}))
