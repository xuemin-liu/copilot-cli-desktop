import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm} from 'node:fs/promises'
import {join} from 'node:path'
import {tmpdir} from 'node:os'
import type { WslClient } from './wsl-client.js'
import type { WslRequest } from './wsl-protocol.js'
import { LinuxReviewJobs } from './wsl-workflow-reviews.js'
import { BUSY_CALLS_PER_HOUR, GithubPollBudget, RATE_LIMIT_BACKOFF_MS } from './workflow-followups.js'
import { PrReviewQueue } from './pr-review-queue.js'
import { readWorkflowAccount, workflowRoute } from './wsl-workflow.js'
import { GithubReadFailed } from './workflow-github.js'
import { WorkflowSourceError, wslSource } from './wsl-workflow-source.js'
import { WorkflowStore } from './workflow-store.js'
import {wslKey} from './wsl-location.js'

const location={name:'Ubuntu',guid:'12345678-1234-1234-1234-123456789123',root:'/home/me/work'}
const repository='owner/repo'
const url='https://github.com/'+repository+'/pull/1'
const identity='a'.repeat(64)

test('a missing Linux PR counts only under the same repository and verified account',async()=>{
  const request={op:'workflow-read',path:'repos/owner/repo/pulls/1',repository,paged:false} as const
  const read=(status:number,second:number|null=7,root=identity)=>{
    let accounts=0
    return readWorkflowAccount(request,async path=>{
      if(path!=='user')throw new GithubReadFailed(status,status===403)
      if(++accounts===1)return {id:7}
      if(!second)throw new GithubReadFailed(404,false)
      return {id:second}
    },'https://github.com/'+repository,identity,async()=>root)
  }
  const gone=await read(410)
  assert.equal('missing' in gone && gone.missing,410)
  assert.deepEqual(await read(404,8),{problem:'account',calls:3})
  assert.deepEqual(await read(404,7,'different'),{problem:'account',calls:2})
  assert.deepEqual(await read(404,null),{problem:'source',calls:3})
  assert.deepEqual(await read(500),{problem:'source',calls:2})
  assert.deepEqual(await read(403),{problem:'rate-limit',status:403,calls:2})
})

test('only project GitHub reads are relayed, and background polling cannot start a stopped distro',async()=>{
  const route=(path:string,paged=false)=>workflowRoute({op:'workflow-read',repository,path,paged})
  assert.ok(route('repos/owner/repo/issues/1/events?per_page=100',true))
  for(const path of ['branches?per_page=100','issues/82/timeline?per_page=100']){
    assert.ok(route('repos/owner/repo/'+path,true))
    assert.equal(route('repos/owner/repo/'+path),false)
    assert.equal(route('repos/other/repo/'+path,true),false)
    assert.equal(route('repos/owner/repo/'+path+'&extra=1',true),false)
  }
  assert.ok(route('repos/owner/repo/pulls?state=open&per_page=100',true))
  const list='repos/owner/repo/issues?assignee=viewer&state=open&sort=updated&direction=desc&per_page=100&page='
  for(const page of ['1','14','9999'])assert.ok(route(list+page))
  assert.equal(route(list+'1',true),false,'gh would follow every further page')
  for(const path of [list,list+'0',list+'10000',list+'1&state=all',list.replace('viewer','a%26b')+'1',list.replace('open','all')+'1',
    list.replace('owner/repo','other/repo')+'1','repos/owner/repo/issues?assignee=viewer&state=open&per_page=100'])
    assert.equal(route(path),false,path)
  for(const path of ['repos/other/repo/pulls/1','repos/owner/repo/../secret','repos/owner/repo/actions/secrets','user?foo','--method=POST'])
    assert.equal(route(path),false)
  let running=false, calls=0, owner=identity
  const client={call:async()=>{calls++;return {owner,data:{id:1}}}} as unknown as WslClient
  const source=(expected?:string)=>wslSource(location,repository,()=>client,()=>location,expected,false,async()=>running)
  await assert.rejects(source(),/not running/)
  assert.equal(calls,0)
  running=true
  const live=await source()
  assert.deepEqual(await live.api('user'),{id:1})
  owner='b'.repeat(64)
  await assert.rejects((await source(live.owner)).api('user'),/changed/)
  const second={...location,guid:'other'}
  owner=identity
  const different=await wslSource(second,repository,()=>client,()=>second,live.owner,false,async()=>true)
  await assert.rejects(different.api('user'),/changed/)
  await assert.rejects(wslSource(location,repository,()=>({call:async()=>({problem:'auth'})} as unknown as WslClient),
    ()=>location,undefined,false,async()=>true),/gh auth login/)
})

test('a failed Linux read tells whether only that read is affected',async t=>{
  let answer:()=>Promise<unknown>=async()=>({owner:identity,data:{id:1}})
  const {api}=await wslSource(location,repository,()=>({call:async()=>answer()} as unknown as WslClient),()=>location,undefined,false,async()=>true)
  const single=async()=>api('repos/owner/repo/issues/1').then(()=>assert.fail('The read succeeded'),error=>{
    assert.ok(error instanceof WorkflowSourceError)
    return error.single
  })
  for(const [problem,expected] of [['source',true],['auth',false],['account',false],['repository',false]] as const){
    answer=async()=>({problem,calls:2})
    assert.equal(await single(),expected,problem)
  }
  answer=async()=>{throw new Error('worker lost')}
  assert.equal(await single(),false)
  t.mock.timers.enable({apis:['setTimeout']})
  answer=()=>new Promise(()=>{})
  const late=single()
  t.mock.timers.tick(12_000)
  assert.equal(await late,true)
})

test('task ownership survives restart and rejects the same conversation in a different Linux workspace',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'linux-task-'))
  const file=join(dir,'tasks.sqlite')
  let tasks=new WorkflowStore(file)
  t.after(async()=>{tasks.close();await rm(dir,{recursive:true,force:true})})
  tasks.submitted('conversation','first','task',{repositoryPath:wslKey(location)})
  tasks.close()
  tasks=new WorkflowStore(file)
  assert.throws(()=>tasks.submitted('conversation','other','other'),/another project/)
  assert.throws(()=>tasks.manual('conversation','first','other',true,{repositoryPath:wslKey({...location,guid:'new'})}),/another project/)
  assert.equal(tasks.active('conversation')?.projectId,'first')
  const local=tasks.submitted('local','parent','local request',{repositoryPath:'/repo'})
  assert.equal(tasks.submitted('local','nested','continue',{repositoryPath:'/repo/src'}).id,local.id)
  assert.throws(()=>tasks.submitted('local','nested','switch',{repositoryPath:wslKey(location)}),/another project/)
})

test('a Linux queue waits for capacity, then persists a refused inspection without replay',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'linux-queue-'))
  const taskPath=join(dir,'tasks.sqlite'), jobPath=join(dir,'jobs.sqlite')
  let tasks=new WorkflowStore(taskPath),attempts=0,listed=false
  const repo={full_name:repository}
  let now=0
  const budget=new GithubPollBudget(()=>now)
  const client={call:async()=>{
    if (++attempts===1) return {calls:5,rateLimited:true,check:null}
    throw new Error('Fetch the missing branch')
  }} as unknown as WslClient
  const host:ConstructorParameters<typeof LinuxReviewJobs>[1]={
    budget,get tasks(){return tasks}, paused:()=>false,allowed:()=>true,capacity:()=>true,confirm:async()=>false,changed(){},
    project:async()=>({workspace:wslKey(location),settings:'one',reviewers:[{cli:'codex',id:'review'}],client:()=>client,
      reviewer:()=>{throw new Error('No launch expected')}}),
    source:async()=>({owner:identity,api:async path=>path==='user'?{id:7}:
      {state:'open',number:1,user:{id:7},head:{sha:'a'.repeat(40),ref:'topic',repo},base:{sha:'b'.repeat(40),ref:'main',repo}}}),
  }
  let jobs=new LinuxReviewJobs(jobPath,host)
  t.after(async()=>{jobs.close();tasks.close();await rm(dir,{recursive:true,force:true})})
  const queue=()=>new PrReviewQueue(join(dir,'queue.json'),{
    candidates:async()=>({repository,owner:identity,pulls:listed?[{url,author:'me',title:'PR',number:1,reason:null,createdAt:Date.now()}]:[]}),
    start:(url,id,owner,current)=>jobs.startQueued(id,url,owner!,wslKey(location),current)
  })
  const initial=queue()
  await initial.enable('project')
  listed=true
  host.capacity=()=>false
  await initial.tick()
  assert.equal(attempts,0)
  assert.equal(tasks.list().length,0)
  host.capacity=()=>true
  await queue().tick()
  assert.equal(attempts,1)
  assert.equal(tasks.list().length,0,'a rate limit before launch is transient')
  now=RATE_LIMIT_BACKOFF_MS-1
  await queue().tick()
  assert.equal(attempts,1)
  now++
  await queue().tick()
  jobs.close();tasks.close()
  tasks=new WorkflowStore(taskPath)
  jobs=new LinuxReviewJobs(jobPath,host)
  await queue().tick()
  await jobs.tick()
  assert.equal(attempts,2)
  assert.equal(jobs.count(),0)
  const [notice]=tasks.list()
  assert.equal(notice?.outcome,'blocked')
  assert.equal(notice?.reviewOnly,true)
  assert.equal(notice?.pullUrl,url)
  assert.match(notice!.summary,/Fetch both PR branches.*review PR 1/)
})

for (const restart of [false,true]) test('stopping Linux discovery during inspection cancels an unclaimed review, re-enable='+restart,async t=>{
  const dir=await mkdtemp(join(tmpdir(),'linux-stop-'))
  const tasks=new WorkflowStore(join(dir,'tasks.sqlite'))
  const repo={full_name:repository},head='a'.repeat(40),base='b'.repeat(40)
  let listed=false,inspections=0,opens=0
  const client={async call(){
    inspections++
    await queue.disable('project')
    if (restart) await queue.enable('project')
    return {calls:5,rateLimited:false,check:{
      inspection:{complete:true,modifiedAgentConfigs:[]},
      pin:{identity,repository:'https://github.com/'+repository,head,base},
      snapshot:{head,base,items:[],actorId:7,open:true,merged:false,sameRepo:true,
        pull:{headRepo:repository,baseRepo:repository,headRef:'topic',baseRef:'main',number:1}}}}
  }} as unknown as WslClient
  const jobs=new LinuxReviewJobs(join(dir,'jobs.sqlite'),{
    tasks,paused:()=>false,allowed:()=>true,capacity:()=>true,confirm:async()=>false,changed(){},
    project:async()=>({workspace:wslKey(location),settings:'one',reviewers:[{cli:'codex',id:'review'}],client:()=>client,
      reviewer:()=>{opens++;throw new Error('Unexpected launch')}}),
    source:async()=>({owner:identity,api:async path=>path==='user'?{id:7}:
      {state:'open',number:1,user:{id:7},head:{sha:head,ref:'topic',repo},base:{sha:base,ref:'main',repo}}}),
  })
  t.after(async()=>{jobs.close();tasks.close();await rm(dir,{recursive:true,force:true})})
  const queue=new PrReviewQueue(join(dir,'queue.json'),{
    candidates:async()=>({repository,owner:identity,pulls:listed?[{url,author:'me',title:'PR',number:1,reason:null,createdAt:Date.now()}]:[]}),
    start:(url,id,owner,current)=>jobs.startQueued(id,url,owner!,wslKey(location),current)
  })
  await queue.enable('project')
  listed=true
  await queue.tick()
  await queue.tick()
  await jobs.tick()
  assert.equal(inspections,1)
  assert.equal(opens,0)
  assert.equal(jobs.count(),0)
  assert.equal(tasks.list().length,0)
})

for (const pauseAt of ['inspection','account check']) test('a paused Linux review survives a queue reload and starts once after resume, pause during '+pauseAt,async t=>{
  const expected=pauseAt==='account check'
  const dir=await mkdtemp(join(tmpdir(),'linux-pause-'))
  const tasks=new WorkflowStore(join(dir,'tasks.sqlite'))
  const repo={full_name:repository},head='a'.repeat(40),base='b'.repeat(40)
  let listed=false,paused=false,inspections=0,opens=0,turns=0
  let pauseOnAccountCheck=expected
  const client={async call(req:WslRequest){
    switch(req.op){
      case 'workflow-pull-check':
        if (++inspections===1 && !expected) paused=true
        return {calls:5,rateLimited:false,check:{
          inspection:{complete:true,modifiedAgentConfigs:[]},
          pin:{identity,repository:'https://github.com/'+repository,head,base},
          snapshot:{head,base,items:[],actorId:7,open:true,merged:false,sameRepo:true,
            pull:{headRepo:repository,baseRepo:repository,headRef:'topic',baseRef:'main',number:1}}}}
      case 'reviewer-open': opens++;return '/tmp/copilot-local-review-ABC123'
      case 'reviewer-turn': turns++;return JSON.stringify({verdict:'approved',summary:'Looks good',findings:[],followUps:[]})
      case 'reviewer-close': return null
      default: throw new Error('Unexpected request')
    }
  },close(){}} as unknown as WslClient
  const host={
    tasks,paused:()=>paused,allowed:()=>!paused,capacity:()=>!paused,confirm:async()=>false,changed(){},
    project:async()=>({workspace:wslKey(location),settings:'one',reviewers:[{cli:'codex' as const,id:'review'}],client:()=>client,reviewer:()=>client}),
    source:async()=>({owner:identity,api:async(path:string)=>{
      if (path==='user') {
        if (pauseOnAccountCheck && inspections===1) {
          pauseOnAccountCheck=false
          paused=true
        }
        return {id:7}
      }
      return {state:'open',number:1,user:{id:7},head:{sha:head,ref:'topic',repo},base:{sha:base,ref:'main',repo}}
    }}),
  }
  const jobs=new LinuxReviewJobs(join(dir,'jobs.sqlite'),host)
  t.after(async()=>{jobs.close();tasks.close();await rm(dir,{recursive:true,force:true})})
  const queue=()=>new PrReviewQueue(join(dir,'queue.json'),{
    paused:host.paused,
    candidates:async()=>({repository,owner:identity,pulls:listed?[{url,author:'me',title:'PR',number:1,reason:null,createdAt:Date.now()}]:[]}),
    start:(url,id,owner,current)=>jobs.startQueued(id,url,owner!,wslKey(location),current)
  })
  const initial=queue()
  await initial.enable('project')
  if (expected) await initial.expect('project',repository,1)
  listed=true
  await initial.tick()
  assert.equal(paused,true)
  assert.equal(tasks.list().length,0)
  assert.equal(jobs.count(),0)
  const restored=queue()
  await restored.tick()
  assert.deepEqual(restored.views().project?.seen,[])
  assert.equal(restored.views().project?.expected.length,expected?1:0)
  assert.equal(restored.discoveryError('project'),null)
  assert.equal(inspections,1)
  assert.equal(opens,0)
  paused=false
  await restored.tick()
  await new Promise(resolve=>setImmediate(resolve))
  await queue().tick()
  await jobs.tick()
  assert.equal(tasks.list().length,1)
  assert.equal(opens,1)
  assert.equal(turns,1)
  assert.deepEqual(restored.views().project?.seen,[1])
  assert.equal(restored.views().project?.expected.length,0)
})

for (const scenario of ['declined','paused','limit','findings']) test(scenario==='findings'
  ? 'published Linux findings wait for a Tasks extension after three continuations per head'
  : 'unpublished clean Linux reviews keep watching across restart, '+scenario,async t=>{
  const pause=scenario==='paused'
  const findings=scenario==='findings'
  const items:object[]=[]
  const posts:string[]=[]
  const dir=await mkdtemp(join(tmpdir(),'linux-monitor-'))
  const taskFile=join(dir,'tasks.sqlite')
  let tasks=new WorkflowStore(taskFile)
  const file=join(dir,'jobs.sqlite')
  const repo={full_name:repository},base='b'.repeat(40)
  let head='a'.repeat(40),closed=false,allowed=true,opens=0,questions=0,lastReplies=''
  const client={async call(req:WslRequest,before?:()=>void,authorize?:()=>Promise<boolean>){
    before?.()
    switch(req.op){
      case 'workflow-pull-check': return {calls:5,rateLimited:false,check:{
        inspection:{complete:true,modifiedAgentConfigs:[]},
        pin:{identity,repository:'https://github.com/'+repository,head,base},
        snapshot:{head,base,items,actorId:7,open:true,merged:false,sameRepo:true,
          pull:{headRepo:repository,baseRepo:repository,headRef:'topic',baseRef:'main',number:1}}}}
      case 'reviewer-open': opens++;return '/tmp/copilot-local-review-ABC123'
      case 'reviewer-turn':
        lastReplies=req.turn.replies
        return JSON.stringify(findings
          ? {verdict:'findings',summary:'Check input',findings:['Blocking: missing validation'],followUps:[]}
          : {verdict:'approved',summary:'Looks good',findings:[],followUps:[]})
      case 'reviewer-close': return null
      case 'pull-publish': {
        assert.ok(await authorize!())
        const id=items.length+1
        posts.push(req.body)
        items.push({id,kind:'issue',userId:req.actor,body:req.body})
        return id
      }
      default: throw new Error('Unexpected request')
    }
  },close(){}} as unknown as WslClient
  const host:ConstructorParameters<typeof LinuxReviewJobs>[1]={
    get tasks(){return tasks},paused:()=>false,allowed:()=>allowed,capacity:()=>true,changed(){},
    confirm:async()=>{
      questions++
      if (pause && questions===1) {allowed=false;jobs.interrupt('project')}
      return false
    },
    project:async()=>({workspace:wslKey(location),settings:'one',reviewers:[{cli:'codex',id:'review'}],client:()=>client,reviewer:()=>client}),
    source:async()=>({owner:identity,api:async path=>path==='user'?{id:7}:
      {state:closed?'closed':'open',number:1,user:{id:7},head:{sha:head,ref:'topic',repo},base:{sha:base,ref:'main',repo}}}),
  }
  let jobs=new LinuxReviewJobs(file,host)
  t.after(async()=>{jobs.close();tasks.close();await rm(dir,{recursive:true,force:true})})
  const restart=()=>{
    jobs.close()
    tasks.close()
    tasks=new WorkflowStore(taskFile)
    jobs=new LinuxReviewJobs(file,host)
  }
  const checkCounts=(expected:number)=>{
    assert.equal(opens,expected,'review starts')
    assert.equal(posts.length,findings?expected:0,'published comments')
    assert.equal(questions,findings?0:expected,'clean review confirmations')
  }
  const checkReady=(expected:number)=>{
    checkCounts(expected)
    assert.equal(tasks.list()[0]?.outcome,'ready')
    if (findings) {
      const body=posts.at(-1)!
      assert.match(body,/Review complete with findings/)
      assert.match(body,/Blocking: missing validation/)
      assert.ok(body.includes('Reviewed head: '+head))
      assert.ok(body.includes('Reviewed base: '+base))
    } else assert.match(tasks.list()[0]!.summary,/not posted/)
  }
  await jobs.start('project',url)
  await new Promise(resolve=>setImmediate(resolve))
  checkReady(1)
  allowed=true
  restart()
  await jobs.tick()
  checkReady(1)
  if (scenario==='limit' || findings) {
    const reply=async(i:number)=>{
      items.push({id:items.length+1,kind:'issue',userId:'7',body:'🤖 Author reply '+i})
      await jobs.tick()
    }
    const taskId=tasks.list()[0]!.id
    const checkWaiting=(expected:number)=>{
      checkCounts(expected)
      const task=tasks.list()[0]!
      assert.equal(task.id,taskId)
      assert.equal(task.outcome,'needs-input')
      assert.match(task.summary,/Review limit reached/)
      const offer=jobs.extensions().get(taskId)
      assert.ok(offer)
      return offer
    }
    for(let i=1;i<=3;i++){
      await reply(i)
      checkReady(i+1)
      await jobs.tick() // A finding appearing in the next snapshot must not trigger itself.
      checkReady(i+1)
    }
    restart()
    await reply(4)
    const offer=checkWaiting(4)
    await jobs.tick()
    assert.equal(checkWaiting(4),offer)
    restart()
    await jobs.tick()
    assert.equal(checkWaiting(4),offer)
    jobs.extendLimit(offer)
    assert.throws(()=>jobs.extendLimit(offer),/limit changed/)
    await jobs.tick()
    assert.match(lastReplies,/🤖 Author reply 4/)
    checkReady(5)
    assert.equal(jobs.extensions().size,0)
    await jobs.tick()
    checkReady(5)
    restart()
    await jobs.tick()
    checkReady(5)
    assert.equal(jobs.extensions().size,0)

    // The head change is itself a continuation. The old head's extension must not carry over.
    head='c'.repeat(40)
    await jobs.tick()
    checkReady(6)
    await reply(5)
    checkReady(7)
    await reply(6)
    checkReady(8)
    await reply(7)
    assert.notEqual(checkWaiting(8),offer)
    return
  }
  head='c'.repeat(40)
  await jobs.tick()
  assert.equal(opens,2)
  assert.equal(questions,2)
  closed=true
  await jobs.tick()
  assert.equal(posts.length,0)
  assert.equal(jobs.count(),0)
  assert.equal(jobs.has(repository,1),false)
})

test('Linux reviews reconcile lost posts, superseded revisions and interrupted seats across restart',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'linux-review-'))
  const tasks=new WorkflowStore(join(dir,'tasks.sqlite'))
  const file=join(dir,'jobs.sqlite')
  const repo={full_name:repository}
  let head='a'.repeat(40),base='b'.repeat(40),running=true,posts=0,opens=0,closes=0,allowed=true
  let loseReply=true, missingPost=false, incomplete=false
  let pushDuringReview=false
  let onTurn:(()=>void)|undefined, denyPost=false, disconnected=false
  let latePush=false, settings='one', actor=7, retargeted=false
  let closed=false,receiptReads=0
  let untilStale=0, replacement='b'
  let now=0,limited=false,checks=0
  const budget=new GithubPollBudget(()=>now)
  const items:object[]=[]
  const client={close(){},async call(req:WslRequest,before?:()=>void,authorize?:()=>Promise<boolean>){
    before?.()
    switch(req.op){
      case 'workflow-pull-check':
        checks++
        assert.equal(req.pull.url,url)
        if (limited) return {calls:5,rateLimited:true,check:null}
        if(untilStale>0 && --untilStale===0) {
          head=replacement.repeat(40)
          throw new Error('Revision changed before first checkout')
        }
        return {calls:5,rateLimited:false,check:{
        inspection:{complete:true,modifiedAgentConfigs:[]},
        pin:{identity,repository:'https://github.com/'+repository,head,base},
        snapshot:{head,base,items,actorId:7,open:true,merged:false,sameRepo:true,
          pull:{headRepo:repository,baseRepo:repository,headRef:'topic',baseRef:'main',number:1}}}}
      case 'reviewer-open': opens++;return '/tmp/copilot-local-review-ABC123'
      case 'reviewer-turn':
        onTurn?.()
        if(pushDuringReview){head='f'.repeat(40);pushDuringReview=false}
        return JSON.stringify({verdict:'findings',summary:'Check input',findings:['Blocking: missing validation'],followUps:[]})
      case 'reviewer-close':
        if(disconnected)throw new Error('Worker closed')
        closes++
        return null
      case 'pull-publish':{
        if (latePush) {
          latePush=false
          head='7'.repeat(40)
          throw new Error('Revision changed before authorization')
        }
        if (denyPost) {
          allowed=false
          assert.equal(await authorize!(),false)
          throw new Error('Publication refused')
        }
        assert.ok(await authorize!())
        if (missingPost) throw new Error('Lost after authorization')
        posts++
        items.push({id:posts,kind:'issue',body:req.body,userId:'7',user:{id:7}})
        if (loseReply) throw new Error('Interrupted after posting')
        return posts
      }
      default:throw new Error('unexpected operation')
    }
  }} as unknown as WslClient
  const host:ConstructorParameters<typeof LinuxReviewJobs>[1]={
    tasks,budget,paused:()=>false,allowed:(_id,_workspace,expected)=>allowed && (!expected || expected===settings),capacity:()=>true,confirm:async()=>false,changed(){},
    project:async()=>{
      if (!running || retargeted) throw new Error('stopped')
      disconnected=false
      return {workspace:wslKey(location),settings,reviewers:[{cli:'codex',id:'review'}],client:()=>client,reviewer:()=>({call:client.call,close(){disconnected=true}})}
    },
    source:async(_project,_repo,_owner,_explicit,record)=>({owner:identity,api:async path=>{
      record?.(path==='user'?2:3)
      return path==='user'?{id:actor}:
      path.endsWith('/issues/1/comments?per_page=100')?(receiptReads++,incomplete?[]:[items]):
      {state:closed?'closed':'open',number:1,user:{id:7},head:{sha:head,ref:'topic',repo},base:{sha:base,ref:retargeted?'release':'main',repo}}}}),
  }
  let jobs=new LinuxReviewJobs(file,host)
  t.after(async()=>{jobs.close();tasks.close();await rm(dir,{recursive:true,force:true})})
  // A grant may take the fifth slot during Linux preflight. An existing monitor already owns its slot.
  let otherSources=4
  host.capacity=(_project,repo,number)=>otherSources+jobs.count()<=(jobs.has(repo,number)?5:4)
  const competing=jobs.start('project',url)
  otherSources=5
  await assert.rejects(competing,/capacity/)
  assert.equal(jobs.count(),0)
  otherSources=4
  await jobs.start('project',url+'#discussion_r1234')
  assert.equal(tasks.list()[0]?.pullUrl,url)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(posts,1)
  assert.equal(tasks.list()[0]?.outcome,'needs-input')
  assert.equal(tasks.list()[0]?.reviewOnly,true)
  jobs.close()
  jobs=new LinuxReviewJobs(file,host)
  retargeted=true
  await jobs.tick()
  assert.equal(tasks.list()[0]?.outcome,'blocked')
  assert.match(tasks.list()[0]!.summary,/end tracking and start a new review/i)
  assert.equal(receiptReads,1)
  await jobs.tick()
  assert.equal(receiptReads,1,'a verified receipt is durable even on a changed target')
  assert.equal(opens,1)
  retargeted=false
  loseReply=false
  await jobs.tick()
  assert.equal(posts,1)
  assert.equal(tasks.list()[0]?.outcome,'ready')
  const before=budget.lastHour()
  await jobs.tick()
  assert.equal(budget.lastHour()-before,13,'eight relayed reads and five evidence reads')
  limited=true
  await jobs.tick()
  assert.equal(budget.limited(),true)
  assert.match(tasks.list()[0]!.summary,/rate limit/)
  const stoppedAt=checks
  now+=RATE_LIMIT_BACKOFF_MS-1
  limited=false
  await jobs.tick()
  assert.equal(checks,stoppedAt)
  now++
  await jobs.tick()
  assert.equal(checks,stoppedAt+1)
  budget.record(BUSY_CALLS_PER_HOUR)
  await jobs.tick()
  await jobs.tick()
  assert.equal(checks,stoppedAt+2,'busy monitoring skips every other minute')
  now+=3_600_001
  // Both revisions are claimed and then superseded before a checkout. Neither has a receipt.
  head='0'.repeat(40)
  for (replacement of ['1','0']) {
    untilStale=2
    await jobs.tick()
  }
  jobs.close()
  jobs=new LinuxReviewJobs(file,host)
  await jobs.tick()
  assert.equal(tasks.list()[0]?.outcome,'needs-input')
  assert.doesNotMatch(tasks.list()[0]!.summary,/Reviewed /)
  assert.equal(opens,1)
  assert.equal(posts,1)
  head='a'.repeat(40)
  await jobs.tick()
  assert.equal(tasks.list()[0]?.outcome,'ready','the earlier verified receipt survives both interruptions')
  assert.equal(posts,1)
  replacement='b'
  head='c'.repeat(40)
  allowed=false
  await jobs.tick()
  assert.equal(opens,1)
  assert.equal(tasks.list()[0]?.outcome,'ready','a temporary pause does not invalidate reviewer settings')
  allowed=true
  settings='changed'
  jobs.close()
  jobs=new LinuxReviewJobs(file,host)
  await jobs.tick()
  await jobs.tick()
  assert.equal(tasks.list()[0]?.outcome,'blocked')
  assert.match(tasks.list()[0]!.summary,/Restore the approved settings or end tracking/)
  assert.equal(jobs.has(repository,1),true)
  assert.equal(opens,1)
  assert.equal(posts,1)
  settings='one'
  await Promise.all([jobs.tick(),jobs.tick()])
  assert.equal(posts,2)
  assert.equal(tasks.list()[0]?.outcome,'ready')
  assert.equal(closes,2)
  base='d'.repeat(40)
  await jobs.tick()
  assert.equal(posts,3)
  pushDuringReview=true
  head='e'.repeat(40)
  await jobs.tick()
  assert.equal(posts,3,'superseded review is not posted')
  assert.equal(closes,4)
  jobs.close()
  jobs=new LinuxReviewJobs(file,host)
  loseReply=true
  await jobs.tick()
  assert.equal(opens,5,'a new revision after a mid-review push is reviewed once')
  assert.equal(posts,4)
  const task=tasks.list()[0]!.id
  tasks.finish(task,'cancelled')
  jobs.cancel(task)
  jobs.close()
  jobs=new LinuxReviewJobs(file,host)
  head='1'.repeat(40)
  settings='two'
  retargeted=true
  actor=8
  await jobs.tick()
  assert.equal(jobs.has(repository,1),true,'a different actor cannot settle a receipt')
  actor=7
  assert.equal(jobs.has(repository,1),true)
  await jobs.tick()
  await jobs.tick()
  assert.equal(opens,5)
  assert.equal(posts,4)
  assert.equal(jobs.has(repository,1),false,'verified receipt releases the cancelled reservation')
  retargeted=false
  for(const [index,stop] of (['end','pause','quit','deny'] as const).entries()){
    head=String(index+2).repeat(40)
    const active=()=>tasks.list().find(t=>tasks.active(t.sessionId)?.id===t.id)!
    onTurn=()=>{
      if(stop==='end'){
        const id=active().id
        tasks.finish(id,'cancelled')
        jobs.cancel(id)
      }else if(stop==='pause')jobs.interrupt()
      else if(stop==='quit')jobs.close()
    }
    denyPost=stop==='deny'
    await jobs.start('project',url)
    await new Promise(resolve=>setImmediate(resolve))
    if(stop==='quit')jobs=new LinuxReviewJobs(file,host)
    if(stop!=='end'){
      const id=active().id
      tasks.finish(id,'cancelled')
      jobs.cancel(id)
    }
    allowed=true
    jobs.close()
    jobs=new LinuxReviewJobs(file,host)
    await jobs.tick()
    assert.equal(jobs.has(repository,1),false,stop)
    assert.equal(posts,4)
  }
  assert.equal(opens,9)
  loseReply=denyPost=false
  head='6'.repeat(40)
  onTurn=()=>{
    items.push({id:101,kind:'issue',body:'🤖 Updated the implementation',userId:'7',user:{id:7}})
    onTurn=undefined
  }
  await jobs.start('project',url)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(posts,4,'a marked reply superseded the turn')
  jobs.close()
  jobs=new LinuxReviewJobs(file,host)
  latePush=true
  await jobs.tick()
  assert.equal(opens,11,'marked reply starts one new turn')
  assert.equal(posts,4,'late push prevented authorization')
  jobs.close()
  jobs=new LinuxReviewJobs(file,host)
  await jobs.tick()
  await jobs.tick()
  assert.equal(opens,12,'late push starts one new turn')
  assert.equal(posts,5)
  head='8'.repeat(40)
  missingPost=true
  await jobs.tick()
  const stopped=tasks.list().find(t=>tasks.active(t.sessionId)?.id===t.id)!
  tasks.finish(stopped.id,'cancelled')
  jobs.cancel(stopped.id)
  jobs.close()
  jobs=new LinuxReviewJobs(file,host)
  incomplete=true
  await jobs.tick()
  assert.equal(jobs.has(repository,1),true,'an incomplete page cannot settle the reservation')
  incomplete=false
  await jobs.tick()
  assert.equal(jobs.has(repository,1),false,'complete negative receipt check releases only the PR')
  await assert.rejects(jobs.start('project',url),/already has a Linux review claim/)
  assert.equal(opens,13)
  assert.equal(posts,5)
  missingPost=false
  head='9'.repeat(40)
  await jobs.start('project',url+'#issuecomment-1234')
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(posts,6)
  head='8'.repeat(20)+'0'.repeat(20)
  untilStale=2
  await jobs.tick()
  assert.equal(opens,14,'a late refusal opened no checkout')
  jobs.close()
  jobs=new LinuxReviewJobs(file,host)
  await jobs.tick()
  await jobs.tick()
  assert.equal(opens,15)
  assert.equal(posts,7,'one review of the replacement head after restart')
  loseReply=true
  head='ab'.repeat(20)
  await jobs.tick()
  assert.equal(posts,8)
  jobs.close()
  jobs=new LinuxReviewJobs(file,host)
  closed=true
  await jobs.tick()
  assert.equal(jobs.count(),0,'a verified receipt on a closed PR releases the source')
  assert.equal(jobs.has(repository,1),false)
  assert.equal(posts,8)
})
