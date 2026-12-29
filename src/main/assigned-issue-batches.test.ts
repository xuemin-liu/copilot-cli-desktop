import test from 'node:test'
import assert from 'node:assert/strict'
import {DatabaseSync} from 'node:sqlite'
import {mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import {WorkflowAutomations,type AutomationHost} from './workflow-automations.js'
import {AssignmentMemory,assignmentStillCurrent,readAutomationEvents} from './workflow-automation-source.js'
import {GithubReadFailed} from './workflow-github.js'
import type {WslClient} from './wsl-client.js'
import {readWorkflowAccount} from './wsl-workflow.js'
import {wslSource} from './wsl-workflow-source.js'
const root='repos/owner/repo',MINUTE=60_000
const listPath=/^repos\/owner\/repo\/issues\?assignee=viewer&state=open&sort=updated&direction=desc&per_page=100&page=(\d+)$/
interface Row {number:number;state:string;updated:number;assignees:{id:number}[];events:{id:number;at:number;actor:number}[];pull?:true}
/** GitHub with any number of assigned issues, listed a page at a time by their last update. */
class Github {
  readonly rows=new Map<number,Row>()
  readonly unreadable=new Map<number,GithubReadFailed>()
  /** GitHub's clock minus this computer's. */
  ahead=0
  /** Called after each page is answered, to change something between two requests. */
  paged:((page:number)=>void)|undefined
  asked:number[]=[]
  pages:number[]=[]
  now=Date.parse('2026-11-02T12:00:00Z')
  elapsed=0
  private event=1000
  time():number {return this.now+this.ahead}
  assign(number:number,actor=7):Row {
    const row=this.rows.get(number)??{number,state:'open',updated:0,assignees:[],events:[]}
    row.assignees=[{id:8}];row.updated=this.time()
    row.events.push({id:++this.event,at:this.time(),actor})
    this.rows.set(number,row)
    return row
  }
  assignMany(from:number,count:number):void {for(let n=0;n<count;n++)this.assign(from+n)}
  addPulls(from:number,count:number):void {for(let n=0;n<count;n++)this.assign(from+n).pull=true}
  touch(number:number):void {this.rows.get(number)!.updated=this.time()}
  get(number:number):Row {return this.rows.get(number)!}
  private view(row:Row):object {
    return {number:row.number,repository_url:'https://api.github.com/'+root,updated_at:new Date(row.updated).toISOString(),state:row.state,
      title:'Issue',body:'Text',assignees:row.assignees,...(row.pull?{pull_request:{}}:{})}
  }
  readonly api=async(path:string,paged=false):Promise<unknown>=>{
    if(path==='user')return {id:8,login:'viewer'}
    if(path==='users/assigner')return {id:7,login:'assigner'}
    if(path===root)return {default_branch:'main'}
    if(path===root+'/commits/main')return {sha:'a'.repeat(40)}
    const page=Number(listPath.exec(path)?.[1])
    if(page){
      assert.equal(paged,false,'GitHub CLI must not follow further pages by itself')
      this.pages.push(page)
      const open=[...this.rows.values()].filter(row=>row.state==='open'&&row.assignees.some(a=>a.id===8)).sort((a,b)=>b.updated-a.updated)
      const answer=open.slice((page-1)*100,page*100).map(row=>this.view(row))
      this.paged?.(page)
      return answer
    }
    const number=Number(/^repos\/owner\/repo\/issues\/(\d+)/.exec(path)?.[1]),row=this.rows.get(number)
    if(!row)throw new Error('Unexpected GitHub read '+path)
    if(path===`${root}/issues/${number}`)return this.view(row)
    assert.equal(path,`${root}/issues/${number}/events?per_page=100`)
    this.asked.push(number)
    const failure=this.unreadable.get(number)
    if(failure)throw failure
    return [row.events.map(e=>({id:e.id,event:'assigned',actor:{id:e.actor},assignee:{id:8},created_at:new Date(e.at).toISOString()}))]
  }
}
async function fixture(action:(h:Awaited<ReturnType<typeof setup>>)=>Promise<void>):Promise<void> {
  const h=await setup()
  try{await action(h)}finally{h.store.close();await rm(h.dir,{recursive:true,force:true})}
}
async function setup(){
  const dir=await mkdtemp(join(tmpdir(),'issue-batches-')),path=join(dir,'rules.sqlite'),github=new Github()
  const started:string[]=[],tab={ready:true}
  const host:AutomationHost={changed:()=>{},interrupt:()=>{},ready:()=>tab.ready,scopeKey:()=>'a'.repeat(64),
    now:()=>github.now,elapsed:()=>github.elapsed,api:(...args)=>github.api(...args),
    launch:async(_rule,event,authorized)=>{assert.equal(authorized(),true);started.push(event.key);return {sessionId:'session',taskId:'task'}}}
  let store=new WorkflowAutomations(path,host)
  const h={dir,path,github,host,started,tab,
    get store(){return store},
    get rule(){return store.rules()[0]!},
    get view(){return store.views()[0]!},
    reopen(){store.close();store=new WorkflowAutomations(path,host)},
    advance(milliseconds=2*MINUTE+1){github.now+=milliseconds;github.elapsed+=milliseconds},
    /** One discovery, with the bound that holds for every one. */
    async poll(){
      h.advance();github.asked=[];github.pages=[]
      await store.tick()
      // Starts ask about their own issues as well.
      if(h.rule.mode==='preview'||!tab.ready)assert.ok(github.asked.length<=30,`${github.asked.length} event reads`)
      assert.ok(github.pages.length<=10,`${github.pages.length} list pages`)
      return github.asked
    },
    async polls(count:number){for(let n=0;n<count;n++)await h.poll()},
    /** Automatic without the limits that would hide a second launch. */
    async automatic(){
      const rule=h.rule
      store.setLimits(rule.id,rule.revision,store.projectLimits('project').version,null,10,true)
      await store.setMode(rule.id,'automatic',rule.revision,store.projectLimits('project').version,true)
    },
    numbers:(state?:string)=>store.previews().filter(p=>!state||p.state===state).map(p=>Number(p.key.split('/').at(-1))).sort((a,b)=>a-b),
    observed(){
      const db=new DatabaseSync(path)
      try{return db.prepare('SELECT source FROM observations').all().map(row=>Number(String(row.source).split('/').at(-1)))}finally{db.close()}
    },
  }
  return h
}
type Fixture=Awaited<ReturnType<typeof setup>>
const range=(from:number,count:number):number[]=>Array.from({length:count},(_,index)=>from+index)
const configure=(h:Fixture):Promise<void>=>h.store.configure('project','owner/repo','assigned-issue',['assigner'])

test('30 new issues fit one poll and the 31st waits for the next, without a failure',async()=>fixture(async h=>{
  await configure(h)
  h.advance();h.github.assignMany(1,30)
  await h.poll()
  assert.deepEqual(h.numbers(),range(1,30))
  assert.equal(h.view.scan,undefined)
  assert.equal(h.rule.lastPollAt,h.github.now)
  const complete=h.github.now
  h.advance();h.github.assign(31)
  h.reopen()
  await h.poll()
  assert.equal(h.rule.health,'preview')
  assert.equal(h.numbers().length,31,'the one without a saved observation is read first')
  assert.deepEqual(h.view.scan,{checked:30,listed:31,more:false,failed:0})
  assert.equal(h.rule.lastPollAt,complete,'part of a list is not a complete poll')
  await h.poll()
  assert.equal(h.rule.lastPollAt,h.github.now)
  assert.equal(h.view.scan,undefined)
}))

for(const count of [95,100,250,500])test(`all of ${count} new issues are found once, 30 at a time`,async()=>fixture(async h=>{
  await configure(h)
  h.advance();h.github.assignMany(1,count)
  let polls=0
  for(;h.numbers().length<count&&polls<20;polls++)await h.poll()
  assert.equal(polls,Math.ceil(count/30))
  await h.polls(8)
  assert.deepEqual(h.numbers(),range(1,count))
  assert.ok(h.store.previews().every(p=>p.state==='preview'))
}))

test('beyond 500 rows the pages take turns, pull requests included, until every issue was read',async()=>fixture(async h=>{
  h.github.assignMany(1,600)
  h.github.addPulls(2001,1200)
  h.advance();await configure(h)
  // Assigned, then buried: hundreds of others change before the next poll.
  h.advance();h.github.assignMany(301,20)
  h.advance()
  for(const number of [...range(2001,1200),...range(401,200)])h.github.touch(number)
  const pages=new Set<number>()
  let polls=0
  for(;h.numbers().length<20&&polls<60;polls++){
    await h.poll()
    assert.equal(h.view.scan?.more,true)
    assert.equal(h.rule.lastPollAt,undefined)
    h.github.pages.forEach(page=>pages.add(page))
  }
  assert.deepEqual(h.numbers(),range(301,20))
  assert.ok(pages.has(14)&&pages.has(1))
  for(;h.rule.lastPollAt===undefined&&polls<120;polls++)await h.poll()
  assert.ok(h.rule.lastPollAt,'the pass ends')
  assert.equal(new Set(h.observed()).size,600)
  assert.deepEqual(h.numbers(),range(301,20))
}))

test('an assignment whose event GitHub shows late does not wait for a whole round',async()=>fixture(async h=>{
  h.github.assignMany(1,300)
  h.advance();await configure(h)
  await h.polls(24)
  h.advance();const event=h.github.assign(5).events.pop()!
  assert.ok((await h.poll()).includes(5))
  assert.deepEqual(h.numbers(),[])
  h.github.get(5).events.push(event)
  await h.poll()
  assert.deepEqual(h.numbers(),[5])
}))

test('quiet issues that were read take at most ten reads of a poll',async()=>fixture(async h=>{
  h.github.assignMany(1,150)
  h.advance();await configure(h)
  await h.polls(16)
  const seen=new Set<number>()
  for(let poll=0;poll<20;poll++){
    const asked=await h.poll()
    assert.ok(asked.length<=10,`${asked.length} reads`)
    asked.forEach(number=>seen.add(number))
  }
  assert.equal(seen.size,150,'and each still gets its turn')
  // A change is read at once all the same.
  h.advance();h.github.assign(77)
  assert.ok((await h.poll()).includes(77))
  assert.deepEqual(h.numbers(),[77])
}))

test('busy issues cannot keep a quiet one from being read',async()=>fixture(async h=>{
  await configure(h)
  h.advance();h.github.assign(500)
  h.advance();h.github.assignMany(1,90)
  let polls=0
  for(;!h.numbers().includes(500)&&polls<20;polls++){
    h.advance();for(const number of range(1,90))h.github.touch(number)
    await h.poll()
  }
  assert.ok(polls<=10,`${polls} polls`)
}))

test('issues that change pages while GitHub is read are neither lost nor started twice',async()=>fixture(async h=>{
  await configure(h);await h.automatic()
  h.advance();h.github.assignMany(1,230)
  let moved=0
  h.github.paged=page=>{
    // One from the end moves to the front, so rows appear twice. One of the first closes, so others skip a page.
    if(page===1){h.github.touch(1+moved%230);moved++}
    if(page===2&&moved<12)h.github.get(230-moved).state='closed'
  }
  h.tab.ready=false
  await h.polls(16)
  h.github.paged=undefined
  await h.polls(8)
  const open=[...h.github.rows.values()].filter(row=>row.state==='open').map(row=>row.number).sort((a,b)=>a-b)
  assert.ok(open.length<230)
  for(const number of open)assert.ok(h.numbers().includes(number),`issue ${number}`)
  assert.equal(new Set(h.numbers()).size,h.numbers().length)
  h.tab.ready=true
  await h.polls(3)
  assert.equal(new Set(h.started).size,h.started.length)
  assert.deepEqual(h.started.map(key=>Number(key.split('/').at(-1))).sort((a,b)=>a-b),open)
}))

for(const [what,failure] of [['a failure',new GithubReadFailed(502,false)],['a rate limit',new GithubReadFailed(403,true)]] as const)
  test(`${what} in the middle of a batch saves nothing, and later polls find everything`,async()=>fixture(async h=>{
    await configure(h)
    h.advance();h.github.assignMany(1,70)
    await h.poll()
    const before=h.observed().sort()
    assert.equal(before.length,30)
    const next=45
    h.github.unreadable.set(next,failure)
    await h.poll()
    assert.ok(h.github.asked.includes(next))
    assert.equal(h.rule.health,'source unavailable')
    assert.deepEqual(h.observed().sort(),before)
    assert.deepEqual(h.view.scan,{checked:30,listed:70,more:false,failed:0},'progress stays')
    h.github.unreadable.clear()
    h.advance(6*MINUTE);await h.poll()
    assert.equal(h.github.asked.includes(next),failure.rateLimited,'a rate limit says nothing about the issue')
    await h.polls(3)
    assert.deepEqual(h.numbers(),range(1,70))
    assert.equal(h.rule.health,'preview')
  }))

for(const [what,failure] of [['answers 502',new GithubReadFailed(502,false)],['is listed but hidden',new GithubReadFailed(404,false)]] as const)
  test(`two issues among 31 whose history ${what} do not stop the others`,async()=>fixture(async h=>{
    await configure(h)
    h.advance();h.github.assignMany(1,31)
    h.github.unreadable.set(30,failure);h.github.unreadable.set(31,failure)
    for(let poll=0;poll<4;poll++){await h.poll();h.advance(30*MINUTE)}
    assert.deepEqual(h.numbers(),range(1,29))
    assert.deepEqual(h.observed().sort((a,b)=>a-b),range(1,29))
    assert.equal(h.rule.lastPollAt,undefined,'a pass that left one out is not complete')
    // New work is still found while they stay unreadable, and they are tried again.
    h.github.assign(40)
    const tried=new Set<number>()
    for(let poll=0;poll<12;poll++){(await h.poll()).forEach(number=>tried.add(number));h.advance(30*MINUTE)}
    assert.ok(h.numbers().includes(40))
    assert.ok(tried.has(30)&&tried.has(31))
    h.github.unreadable.clear()
    for(let poll=0;poll<12;poll++){await h.poll();h.advance(30*MINUTE)}
    assert.deepEqual(h.numbers(),[...range(1,31),40])
    assert.ok(h.rule.lastPollAt)
  }))

test('one unreadable issue does not stop a WSL rule',async()=>fixture(async h=>{
  const location={name:'Ubuntu',guid:'12345678-1234-1234-1234-123456789123',root:'/home/me/work'},identity='a'.repeat(64)
  const client={call:async(request:Parameters<typeof readWorkflowAccount>[0])=>
    readWorkflowAccount(request,h.github.api,'https://github.com/owner/repo',identity,async()=>identity)} as unknown as WslClient
  h.host.source=async(_project,repository,owner,explicit)=>wslSource(location,repository,()=>client,()=>location,owner,explicit,async()=>true)
  await configure(h)
  h.advance();h.github.assignMany(1,31)
  h.github.unreadable.set(30,new GithubReadFailed(502,false))
  for(let poll=0;poll<4;poll++){await h.poll();h.advance(30*MINUTE)}
  assert.deepEqual(h.numbers(),[...range(1,29),31])
}))

test('one unreadable issue among few on pages full of pull requests does not hide the pages after them',async()=>fixture(async h=>{
  await configure(h)
  h.advance();h.github.assignMany(101,100)
  h.advance();h.github.assignMany(1,20);h.github.addPulls(2001,480)
  h.github.unreadable.set(1,new GithubReadFailed(502,false))
  for(let poll=0;poll<12;poll++){await h.poll();h.advance(30*MINUTE)}
  assert.deepEqual(h.numbers(),[...range(2,19),...range(101,100)])
}))

test('an issue that stays unreadable does not keep one on a later page from its next try',async()=>fixture(async h=>{
  h.github.assignMany(1,100)
  h.advance();h.github.assignMany(101,500)
  h.advance();await configure(h)
  const failure=new GithubReadFailed(502,false)
  h.github.unreadable.set(150,failure);h.github.unreadable.set(50,failure)
  const counts=new Set<number|undefined>()
  let polls=0
  const pass=async()=>{
    // A pass ends when the next one starts with fewer checked issues.
    for(let checked=-1;polls<150;polls++){
      await h.poll();h.advance(30*MINUTE)
      const scan=h.view.scan
      if(scan&&scan.checked<checked)return
      checked=scan?.checked??0
      if(checked>=598)counts.add(scan?.failed)
    }
  }
  await pass()
  assert.deepEqual([...counts],[2],'both stay in the count on the pages after them')
  h.github.unreadable.delete(50)
  await pass();await pass();await pass()
  assert.ok(h.observed().includes(50))
  assert.ok(!h.observed().includes(150))
}))

test('a restart in the middle continues with the issues that were not handled',async()=>fixture(async h=>{
  await configure(h);await h.automatic()
  h.advance();h.github.assignMany(1,95)
  for(let poll=0;poll<4;poll++){
    await h.poll()
    // Twenty slots look for changes made while Desktop was closed, and ten continue the list.
    assert.equal(new Set(h.observed()).size,30+10*poll)
    h.reopen()
  }
  await h.polls(6)
  assert.equal(h.started.length,95)
  assert.equal(new Set(h.started).size,95)
}))

test('an issue reassigned during a pause starts once after Resume, in the middle of a long list',async()=>fixture(async h=>{
  h.github.assignMany(1,95)
  h.advance();await configure(h);await h.automatic()
  await h.polls(2)
  await h.store.setPaused(true)
  const checked=h.observed()[0]!
  h.advance();h.github.assign(checked)
  h.advance();h.github.assign(200)
  await h.polls(2)
  assert.equal(h.started.length,0)
  await h.store.setPaused(false)
  await h.polls(12)
  assert.deepEqual(h.started.map(key=>Number(key.split('/').at(-1))).sort((a,b)=>a-b),[checked,200].sort((a,b)=>a-b))
}))

test('Resume reads every issue again instead of relying on what was read before the pause',async()=>fixture(async h=>{
  h.github.assignMany(1,95)
  h.advance();await configure(h)
  await h.polls(12)
  assert.ok((await h.poll()).length<=10)
  await h.store.setPaused(true)
  await h.polls(2)
  await h.store.setPaused(false)
  const seen=new Set<number>()
  for(let poll=0;poll<4;poll++)(await h.poll()).forEach(number=>seen.add(number))
  assert.equal(seen.size,95)
}))

test('a reading that a pause overtakes counts nothing as read',async()=>fixture(async h=>{
  await configure(h)
  h.advance();h.github.assignMany(1,60)
  h.github.paged=()=>{h.github.paged=undefined;void h.store.setPaused(true)}
  await h.poll()
  assert.deepEqual(h.numbers(),[])
  assert.equal(h.view.scan,undefined)
  await h.store.setPaused(false)
  await h.polls(2)
  assert.deepEqual(h.numbers(),range(1,60))
}))

for(const [what,pulls,issues] of [['more issues than it reads',0,95],['only pull requests on the first page',150,20],['only pull requests on the pages it reads',700,20]] as const)
  test(`a baseline with ${what} starts nothing old, also while GitHub's clock is ahead`,async()=>fixture(async h=>{
    h.github.ahead=10*MINUTE
    h.github.assignMany(1,issues)
    h.github.now+=1000;h.github.addPulls(2001,pulls)
    h.github.asked=[];h.github.pages=[]
    await configure(h)
    assert.ok(h.github.asked.length<=30&&h.github.pages.length<=10)
    await h.automatic()
    await h.polls(14)
    assert.deepEqual(h.numbers(),[])
    assert.equal(new Set(h.observed()).size,issues)
    h.advance(11*MINUTE);h.github.assign(3)
    await h.polls(4)
    assert.deepEqual(h.numbers('started'),[3])
    assert.equal(h.started.length,1)
  }))

test('an unread issue that is reassigned after the baseline starts once',async()=>fixture(async h=>{
  h.github.assign(1);h.advance();h.github.assignMany(2,94)
  h.advance();await configure(h);await h.automatic()
  assert.ok(!h.observed().includes(1))
  h.advance();h.github.assign(1)
  await h.polls(10)
  assert.deepEqual(h.started,['github/owner/repo/issue/1'])
}))

test('two rules on one repository each find every issue, and an issue starts only once',async()=>fixture(async h=>{
  await configure(h);await h.automatic()
  await h.store.configure('other','owner/repo','assigned-issue',['assigner'])
  const other=h.store.rules()[1]!
  h.advance();h.github.assignMany(1,95)
  for(let poll=0;poll<5;poll++){h.advance();await h.store.tick()}
  assert.equal(h.store.previews(other.id).length,95)
  assert.equal(h.store.previews(h.rule.id).length,95)
  assert.equal(new Set(h.started).size,95)
  assert.equal(h.started.length,95)
}))

test('issues of a later batch are asked about again before they start',async()=>fixture(async h=>{
  await configure(h);await h.automatic()
  h.tab.ready=false
  h.advance();h.github.assignMany(1,70)
  await h.polls(3)
  assert.equal(h.numbers('preview').length,70)
  h.github.get(1).state='closed'
  h.github.get(2).assignees=[{id:99}]
  h.github.assign(3,55)
  h.tab.ready=true
  h.advance(10_000);await h.store.tick()
  assert.deepEqual(h.numbers('stale'),[1,2,3])
  assert.equal(h.started.length,67)
  await h.polls(6)
  assert.equal(h.started.length,67,'someone who may not assign starts nothing either')
}))

test('a full history repeats the batch instead of counting unsaved issues as read',async()=>fixture(async h=>{
  await configure(h)
  h.advance();h.github.assignMany(1,1020)
  // Fill the history with work that nobody may drop.
  h.github.rows.forEach(row=>{if(row.number>990)row.state='closed'})
  await h.polls(40)
  assert.equal(h.numbers().length,990)
  h.github.rows.forEach(row=>{if(row.number>990){row.state='open';h.github.touch(row.number)}})
  const progress=h.view.scan
  await h.poll()
  assert.equal(h.rule.health,'history limit')
  assert.deepEqual(h.view.scan,progress,'nothing that was not saved counts as checked')
  assert.equal(h.numbers().length,1000)
  assert.equal(new Set(h.observed()).size,1000)
  await h.poll()
  assert.equal(h.rule.health,'history limit')
  const db=new DatabaseSync(h.path)
  try{db.exec(`UPDATE previews SET value=json_set(value,'$.state','stale') WHERE CAST(substr(source,25) AS INTEGER)<=40`)}finally{db.close()}
  await h.polls(2)
  assert.equal(new Set(h.observed()).size,1020,'the rest follows as soon as there is space')
}))

test('a hidden issue is not taken for gone because it moved to the page that was already read',async()=>{
  const github=new Github()
  github.assignMany(1,150)
  const [event]=await readAutomationEvents(async(path,paged)=>/\/issues\?/.test(path)?[await github.api(root+'/issues/1')]:github.api(path,paged),
    'owner/repo','assigned-issue',undefined,{memory:new AssignmentMemory()})
  github.unreadable.set(1,new GithubReadFailed(404,false))
  github.now+=1000
  for(const number of range(20,120))github.touch(number)
  github.paged=page=>{if(page===1&&github.pages.length===1){github.now+=1000;github.touch(1)}}
  await assert.rejects(assignmentStillCurrent(github.api,'owner/repo',event!),/lists an assigned issue/)
  assert.deepEqual(github.pages,[1,2,1])
  // Closed, it is on no page.
  github.paged=undefined;github.pages=[]
  github.get(1).state='closed'
  assert.equal(await assignmentStillCurrent(github.api,'owner/repo',event!),false)
})
