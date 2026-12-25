import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash,randomUUID} from 'node:crypto'
import {DatabaseSync} from 'node:sqlite'
import {mkdtemp,rm,readFile} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {WorkflowAutomations,AutomationLaunchRefused,type AutomationHost} from './workflow-automations.js'
import {readAutomationEvents} from './workflow-automation-source.js'
import {deliveryScope} from './automation-delivery.js'
const head='a'.repeat(40)
async function fixture(action:(h:Awaited<ReturnType<typeof setup>>)=>Promise<void>):Promise<void>{const h=await setup();try{await action(h)}finally{h.close();await rm(h.dir,{recursive:true,force:true})}}
async function setup(){
  const dir=await mkdtemp(join(tmpdir(),'workflow-rules-')),path=join(dir,'rules.sqlite')
  let now=Date.parse('2026-11-02T12:00:00Z'),launches=0,interrupts=0,scope='a'.repeat(64),reads=0
  const checks:object[]=[],assignments:object[]=[]
  const issue={state:'open',title:'Bug token=fixture-secret',body:'Please investigate',assignees:[{id:8}]}
  let wait:(()=>Promise<void>)|null=null
  const host:AutomationHost={changed:()=>{},interrupt:()=>{interrupts++},ready:()=>true,scopeKey:()=>scope,now:()=>now,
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
      if(path==='repos/owner/repo/issues?assignee=viewer&state=open&per_page=100')return [[{number:1}]]
      if(path==='repos/owner/repo/issues/1/events?per_page=100')return [assignments]
      if(path==='repos/owner/repo/issues/1')return issue
      throw new Error('Unexpected fixture path')
    },launch:async(_rule,_event,authorized)=>{assert.equal(authorized(),true);launches++;return {sessionId:'session',taskId:'task'}},
  }
  let store=new WorkflowAutomations(path,host)
  return {dir,path,host,issue,get store(){return store},close:()=>store.close(),reopen:()=>{store.close();store=new WorkflowAutomations(path,host)},
    advance:(milliseconds=120001)=>{now+=milliseconds},launches:()=>launches,interrupts:()=>interrupts,reads:()=>reads,revoke:()=>{scope='b'.repeat(64)},
    block:(fn:()=>Promise<void>)=>{wait=fn},
    clearChecks:()=>{checks.length=0},
    fail:(id:number,{actor=9,completedAt=now+1,runId=id}={})=>{checks.push({id:runId,name:`unit-${id} token=fixture-secret`,app:{id:actor},status:'completed',conclusion:'failure',completed_at:new Date(completedAt).toISOString()})},
    pass:(id:number)=>{const index=checks.findIndex(check=>(check as {id:number}).id===id);if(index>=0)checks.splice(index,1)},
    assign:(id=assignments.length+1)=>{assignments.push({id,event:'assigned',actor:{id:7},assignee:{id:8},issue:{number:1},created_at:new Date(now+1).toISOString()})},
  }
}
test('Linux baseline failure holds only its rule and does not replay paused events after restart',async()=>fixture(async h=>{
  const owner='1'.repeat(64)
  let available=true
  h.host.source=async project=>{
    if (project==='linux'&&!available) throw new Error('Distribution not running')
    return project==='linux'?{api:h.host.api,owner}:{api:h.host.api}
  }
  await h.store.configure('linux','owner/repo','assigned-issue',['assigner'])
  await h.store.configure('native','owner/repo','default-ci',['actions'])
  for(const rule of h.store.rules()) await h.store.setMode(rule.id,'automatic')
  await h.store.setPaused(true)
  available=false
  h.reopen()
  h.assign()
  await h.store.setPaused(false)
  assert.equal(h.store.rules().find(r=>r.owner)?.held,true)
  h.fail(1)
  h.advance()
  await h.store.tick()
  assert.equal(h.launches(),1)
  available=true
  h.advance(3600000)
  await h.store.tick()
  assert.equal(h.store.rules().find(r=>r.owner)?.held,false)
  assert.equal(h.launches(),1)
  h.host.source=async project=>project==='linux'?{api:h.host.api,owner:'2'.repeat(64)}:{api:h.host.api}
  h.assign()
  h.advance()
  await h.store.tick()
  assert.equal(h.launches(),1)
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
  h.reopen();h.advance();await h.store.tick()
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
    }
    db.exec('COMMIT')
  }finally{db.close()}
}
for(const nextIntake of [false,true])test(nextIntake
  ?'new intake after a replacement preserves queued assignments at capacity'
  :'replacing a preview at capacity preserves the other queued assignment',async()=>fixture(async h=>{
  const api=h.host.api
  const second={...h.issue,body:'Unchanged'}
  const issues=[{number:1},{number:2}]
  h.host.api=async(path,paged)=>{
    if(path.includes('/issues?assignee='))return [issues]
    if(path.endsWith('/issues/2'))return second
    if(path.endsWith('/issues/3'))return {...second,body:'New issue'}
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
    issues.push({number:3})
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
test('a changed merge policy cannot reuse a saved approval-only launch scope',async()=>fixture(async h=>{
  const delivery={cli:'codex',model:'example',reasoningEffort:'high',requireMergeApproval:true} as const
  h.host.scopeKey=(_,choice)=>choice?createHash('sha256').update(JSON.stringify(deliveryScope('snapshot',choice))).digest('hex'):null
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'],undefined,delivery)
  h.assign();await h.store.tick();h.reopen()
  const rule=h.store.rules()[0]!
  assert.deepEqual(rule.delivery,delivery)
  const db=new DatabaseSync(h.path)
  try{db.prepare('UPDATE rules SET value=? WHERE id=?').run(JSON.stringify({...rule,delivery:{...delivery,requireMergeApproval:false}}),rule.id)}
  finally{db.close()}
  await assert.rejects(h.store.setMode(rule.id,'automatic',rule.revision),/settings changed/)
  await assert.rejects(h.store.startPreview(h.store.previews()[0]!.id),/project settings/)
  assert.equal(h.launches(),0)
}))

test('editing merge approval invalidates a legacy preview and preserves its original settings',async()=>fixture(async h=>{
  const delivery={cli:'codex',model:'example',reasoningEffort:'high'} as const
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'],undefined,delivery)
  h.assign();await h.store.tick();h.reopen()
  const preview=h.store.previews()[0]!
  assert.deepEqual(preview.delivery,delivery)
  assert.deepEqual(h.store.rules()[0]!.delivery,delivery)
  await h.store.configure('project','owner/repo','assigned-issue',['assigner'],preview.ruleId,{...delivery,requireMergeApproval:false})
  await assert.rejects(h.store.startPreview(preview.id),/stale/)
  h.advance();h.assign();await h.store.tick();h.reopen()
  const [fresh,original]=h.store.previews()
  assert.deepEqual(original?.delivery,delivery)
  assert.equal(fresh?.delivery?.requireMergeApproval,false)
  h.host.launch=async rule=>{
    assert.equal(rule.delivery?.requireMergeApproval,false)
    return {deliveryBranch:'desktop-manual'}
  }
  await h.store.startPreview(fresh!.id)
  assert.equal(h.store.previews()[0]?.deliveryBranch,'desktop-manual')
}))

test('issue delivery is opt-in, revision-bound and survives restart without double launching',async()=>fixture(async h=>{
  const delivery={cli:'codex',model:'example',reasoningEffort:'high',requireMergeApproval:false} as const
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
test('global/project pause persists and resume baselines accumulated events',async()=>fixture(async h=>{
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
  for(let i=0;i<4;i++)await h.store.configure('project','owner/repo','default-ci',['actions'])
  await assert.rejects(h.store.configure('project','owner/repo','default-ci',['actions']),/Five rules maximum/)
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

for (const project of [undefined,'project']) test(`resuming a ${project??'global'} pause replaces the v1 upgrade cutoff`,async()=>fixture(async h=>{
  await upgradeSaturatedDelivery(h)
  await h.store.setPaused(true,project)
  h.advance();h.assign(43);h.advance()
  // The issue is closed during the baseline scan and reopens with the same assignment.
  const api=h.host.api
  h.host.api=async(path,paged)=>path.includes('/issues?')?[[]]:api(path,paged)
  await h.store.setPaused(false,project)
  h.host.api=api
  h.reopen();await h.store.tick()
  assert.equal(h.launches(),0)
  assert.equal(h.store.previews().length,0)
  h.assign(44);h.advance();await h.store.tick()
  assert.equal(h.launches(),1)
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
  h.advance(31*86400000);h.fail(2);await h.store.tick()
  assert.equal(h.store.previews().length,1000)
  assert.equal(h.store.rules()[0]?.health,'history limit')
  await h.store.setMode(rule.id,'preview')
  h.fail(3);h.advance();await h.store.tick()
  assert.equal(h.store.previews().length,1)
  assert.equal(h.store.previews()[0]?.revision,h.store.rules()[0]?.revision)
}))

test('assignment source requires current open assignment and default-branch reads are consistent',async()=>fixture(async h=>{
  h.assign();assert.equal((await readAutomationEvents(h.host.api,'owner/repo','assigned-issue')).length,1)
  const api=h.host.api
  h.host.api=async(path,paged)=>path==='repos/owner/repo/issues/1'?{state:'closed',assignees:[{id:8}]}:api(path,paged)
  assert.equal((await readAutomationEvents(h.host.api,'owner/repo','assigned-issue')).length,0)
  let reads=0
  await assert.rejects(readAutomationEvents(async(path,paged)=>path==='repos/owner/repo/commits/main'&&++reads===2?{sha:'b'.repeat(40)}:api(path,paged),'owner/repo','default-ci'),/changed/)
}))
test('resuming invalidates earlier queued previews and a newer pause supersedes an awaited resume',async()=>fixture(async h=>{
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
