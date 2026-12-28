import { createHash } from 'node:crypto'
import { GithubReadFailed, validGithubRepository, type GithubApi } from './workflow-github.js'
export const AUTOMATION_TEMPLATES=['assigned-issue','default-ci','opened-pr'] as const
export type AutomationTemplate=(typeof AUTOMATION_TEMPLATES)[number]
/** CI events come from GitHub apps. Everything else is done by a user or a bot user. */
export const automationActorKind=(template:AutomationTemplate):AutomationActor['kind']=>template==='default-ci'?'app':'user'
export interface AutomationActor {id:number;login:string;kind:'user'|'app'}
export interface AutomationEvent {key:string;version:string;actorId:number;at:number;title:string;body:string;head:string;branch:string;
  /** GitHub account to which this issue was assigned (distinct from the assigner). */
  viewer?:number
  /** An open pull request that is not ready for review. It waits: it is neither recorded nor offered until it is ready. */
  draft?:true}
const hash=(v:unknown):string=>createHash('sha256').update(JSON.stringify(v)).digest('hex')
/** Keep preview validation and the restricted prompt on exactly the same input. */
export const investigationText=(event:AutomationEvent):string=>event.body.slice(0,6000)
export const investigationDigest=(event:AutomationEvent):string=>hash(investigationText(event))
// A replacement must be distinct even after a revert. Older clients only match the raw assignment version.
export const replacementVersion=(event:AutomationEvent,previewId:string):string=>hash([event.version,previewId])
const object=(v:unknown):Record<string,unknown>=>{if(!v||typeof v!=='object'||Array.isArray(v))throw new Error('Invalid GitHub source');return v as Record<string,unknown>}
const str=(v:unknown):string=>{if(typeof v!=='string')throw new Error('Invalid GitHub source text');return v}
const id=(v:unknown):number=>{if(!Number.isSafeInteger(v)||Number(v)<1)throw new Error('Invalid GitHub identity');return v as number}
const at=(v:unknown):number=>{const n=Date.parse(str(v));if(!Number.isFinite(n))throw new Error('Invalid GitHub event time');return n}
async function pages(api:GithubApi,path:string,field?:string):Promise<Record<string,unknown>[]> {
  const data=await api(path,true)
  if(!Array.isArray(data))throw new Error('Incomplete GitHub source')
  const rows=data.flatMap(page=>{const values=field?object(page)[field]:page;if(!Array.isArray(values))throw new Error('Invalid GitHub page');return values.map(object)})
  if(rows.length>1000)throw new Error('GitHub source limit reached')
  return rows
}
export async function resolveAutomationActors(api:GithubApi,template:AutomationTemplate,names:readonly string[]):Promise<AutomationActor[]> {
  if(!Array.isArray(names)||names.length<1||names.length>10)throw new Error('Name one to ten allowed actors')
  const actors:AutomationActor[]=[],kind=automationActorKind(template)
  for(const name of new Set(names)){
    if(typeof name!=='string'||!/^[a-zA-Z0-9-]+(?:\[bot\])?$/.test(name)||name.length>100)throw new Error('Use GitHub logins or app slugs')
    const actor=object(await api(`${kind==='user'?'users':'apps'}/${encodeURIComponent(name)}`))
    const login=str(kind==='user'?actor.login:actor.slug)
    if(login.toLowerCase()!==name.toLowerCase())throw new Error('GitHub actor identity changed')
    actors.push({id:id(actor.id),login,kind})
  }
  return actors
}
function openPullRequests(rows:Record<string,unknown>[],repository:string,head:string,branch:string):AutomationEvent[] {
  const found=new Map<string,AutomationEvent>()
  for(const pull of rows){
    // A deleted account or fork leaves nobody to match, or nothing to review. One such row must not stop the rule.
    if(pull.state!=='open'||!pull.user||!pull.head||!object(pull.head).repo)continue
    const number=id(pull.number),key=`github/${repository.toLowerCase()}/pull/${number}`
    found.set(key,{key,version:hash([id(pull.id)]),actorId:id(object(pull.user).id),at:at(pull.created_at),
      title:`Review pull request #${number}`,body:`Pull request #${number}: ${str(pull.title).slice(0,300)}`,head,branch,...(pull.draft===true?{draft:true as const}:{})})
  }
  return [...found.values()]
}
/**
 * GitHub pages by position, so one that closes while a long list is read can hide another that is still open. Each expected
 * one that such a list lacks is therefore asked for by number. When that fails, so does the reading, except that one GitHub
 * no longer shows, such as after its author's account is hidden, is gone.
 */
async function listPullRequests(api:GithubApi,root:string,repository:string,expected:()=>string[]):Promise<Record<string,unknown>[]> {
  const rows=await pages(api,`${root}/pulls?state=open&per_page=100`)
  if(rows.length<100)return rows
  const prefix=`github/${repository.toLowerCase()}/pull/`,listed=new Set(rows.map(row=>`${prefix}${id(row.number)}`))
  for(const key of expected()){
    if(listed.has(key))continue
    try{rows.push(object(await api(`${root}/pulls/${id(Number(key.slice(prefix.length)))}`)))}
    catch(error){if(!(error instanceof GithubReadFailed&&error.status===404))throw error}
  }
  return rows
}
/** GitHub no longer shows it: deleted, or moved to a repository that this account cannot read. */
const gone=(error:unknown):boolean=>error instanceof GithubReadFailed&&(error.status===404||error.status===410)
interface Assignment {id:number;actorId:number;at:number}
/** How long GitHub may take to show an event after it has shown the issue's new `updated_at`. */
const SETTLED_MS=120_000
/** How long an assignment stays certain. GitHub can answer with an outdated history at any time, and this bounds what that can hide. */
const CERTAIN_MS=600_000
/**
 * The newest assignment of each issue, so that a poll need not read the events of an issue that has not changed.
 *
 * `updated_at` is only exact to the second and can appear before the event. So an assignment counts for a value of it only
 * when the events were asked for long after this process first saw that value. Entries are kept per account.
 */
export class AssignmentMemory {
  private readonly entries=new Map<string,{updated:string;since:number;settled?:number;latest?:Assignment}>()
  /** `clock` must not follow the computer's time, which a person or a time server can move. */
  constructor(private readonly clock:()=>number=()=>performance.now()){}
  now():number {return this.clock()}
  /** Note what a list shows. Another value ends the certainty about the assignment. */
  see(key:string,updated:string):void {
    const entry=this.entries.get(key)
    if(entry?.updated===updated)return
    this.entries.set(key,{...(entry?.latest?{latest:entry.latest}:{}),updated,since:this.clock()})
  }
  /** Whether the newest known assignment can stand for the issue's newest one without asking again. */
  certain(key:string):boolean {
    const settled=this.entries.get(key)?.settled
    return settled!==undefined&&this.clock()-settled<CERTAIN_MS
  }
  /** Event IDs only grow, so a slow or outdated answer can never replace a newer assignment. */
  learn(key:string,found:Assignment):void {
    const entry=this.entries.get(key)??{updated:'',since:this.clock()}
    if(!entry.latest||found.id>entry.latest.id){entry.latest=found;delete entry.settled}
    this.entries.set(key,entry)
  }
  newest(key:string):Assignment|undefined {return this.entries.get(key)?.latest}
  /** `asked` is when the events were asked for. Call it after the list that follows them: if that shows another value, the wait starts again. */
  settle(key:string,asked:number):void {
    const entry=this.entries.get(key)
    if(entry?.latest&&asked-entry.since>=SETTLED_MS)entry.settled=asked
  }
}
export interface AssignedIssueRead {
  /** Read this issue alone. Then a list whose pages shift cannot hide it. */
  only?:string
  memory?:AssignmentMemory
  /** Skip the events of issues that `memory` is certain about. Only for polls: a baseline or a start must see GitHub's own answer. */
  reuse?:boolean
}
/** A fixed explanation safe to show in the rule's health when a background poll hits the limit. */
export class AssignedIssueLimitError extends Error {
  constructor(){super('More than 30 open issues are assigned to you in this repository. Reduce the count to 30 or fewer.')}
}
async function assignedIssues(api:GithubApi,root:string,repository:string,fullName:string,head:string,branch:string,{only,memory=new AssignmentMemory(),reuse}:AssignedIssueRead):Promise<AutomationEvent[]> {
  const account=object(await api('user')),viewer=id(account.id),login=str(account.login)
  if(!/^[a-zA-Z0-9-]+$/.test(login)||login.length>100)throw new Error('Invalid authenticated GitHub login')
  const prefix=`github/${repository.toLowerCase()}/issue/`,slot=(number:number):string=>`${viewer}/${prefix}${number}`
  // Repository history grows without bound. Inspect only currently open assigned issues and their own events.
  const list=async():Promise<Map<number,Record<string,unknown>>>=>{
    const rows=await pages(api,`${root}/issues?assignee=${encodeURIComponent(login)}&state=open&per_page=100`)
    const found=new Map(rows.filter(issue=>!issue.pull_request).map(issue=>[id(issue.number),issue]))
    for(const [number,issue] of found)memory.see(slot(number),str(issue.updated_at))
    return found
  }
  /** By number, GitHub can also answer with an issue that has moved to another repository. */
  const single=async(number:number):Promise<Record<string,unknown>|undefined>=>{
    try{
      const issue=object(await api(`${root}/issues/${number}`))
      if(issue.number===number&&str(issue.repository_url).toLowerCase().endsWith(`/repos/${fullName.toLowerCase()}`))return issue
    }catch(error){if(!gone(error))throw error}
    return undefined
  }
  /** Null without an assignment, and undefined when GitHub does not show the issue. */
  const newest=async(number:number):Promise<Assignment|null|undefined>=>{
    let events:Record<string,unknown>[]
    try{events=await pages(api,`${root}/issues/${number}/events?per_page=100`)}catch(error){if(gone(error))return undefined;throw error}
    const assignments=events.filter(e=>e.event==='assigned'&&e.assignee&&object(e.assignee).id===viewer)
    const event=assignments.reduce<Record<string,unknown>|null>((latest,next)=>!latest||id(next.id)>id(latest.id)?next:latest,null)
    return event?{id:id(event.id),actorId:id(object(event.actor).id),at:at(event.created_at)}:null
  }
  /**
   * GitHub also answers 404 for what this account cannot read just now. Taking that as a deleted issue would drop a waiting
   * one for good, or let a baseline miss one that then starts. So a list read afterwards has to agree that it is gone.
   */
  const confirmGone=(number:number,after:Map<number,unknown>):void=>{
    if(after.has(number))throw new Error('GitHub lists an assigned issue that it does not show')
  }
  const issues=new Map<number,Record<string,unknown>|undefined>(),assigned=new Set<number>()
  if(only!==undefined){
    if(!only.startsWith(prefix))throw new Error('Invalid issue source')
    const number=id(Number(only.slice(prefix.length))),event=await newest(number),issue=event?await single(number):undefined
    if(!issue)confirmGone(number,await list())
    if(event){memory.learn(slot(number),event);assigned.add(number);issues.set(number,issue)}
  }else{
    const before=await list()
    if(before.size>30)throw new AssignedIssueLimitError()
    const unread:number[]=[]
    for(const [number,issue] of before){
      issues.set(number,issue)
      if(reuse&&memory.certain(slot(number)))assigned.add(number)
      else unread.push(number)
    }
    if(unread.length){
      const asked=new Map<number,number>(),hidden:number[]=[]
      // A few at a time, so Desktop's other GitHub reads still get their turn.
      await Promise.all(Array.from({length:4},async()=>{
        for(let number:number|undefined;(number=unread.shift())!==undefined;){
          asked.set(number,memory.now())
          // One failure fails the reading, so ask GitHub nothing more, such as when it limits requests.
          const event=await newest(number).catch(error=>{unread.length=0;throw error})
          if(event){memory.learn(slot(number),event);assigned.add(number)}
          else if(event===undefined)hidden.push(number)
        }
      }))
      // The issues as they are now, after their events.
      const after=await list()
      for(const number of hidden)confirmGone(number,after)
      for(const number of assigned){
        const issue=after.get(number)
        // Closing one issue moves the others, and can move one past the page being read.
        issues.set(number,issue??await single(number))
        const since=asked.get(number)
        if(issue&&since!==undefined)memory.settle(slot(number),since)
      }
    }
  }
  const result:AutomationEvent[]=[]
  for(const [number,issue] of issues){
    if(!assigned.has(number)||!issue||issue.state!=='open'||issue.pull_request||!Array.isArray(issue.assignees)||!issue.assignees.some(a=>object(a).id===viewer))continue
    // Another reading may have seen a newer assignment while this one was waiting.
    const event=memory.newest(slot(number))
    if(!event)continue
    const title=str(issue.title),body=typeof issue.body==='string'?issue.body:''
    result.push({key:`${prefix}${number}`,version:hash([event.id]),actorId:event.actorId,viewer,
      at:event.at,title:`Investigate issue #${number}`,body:`Issue #${number}: ${title}\n${body.slice(0,5000)}`,head,branch})
  }
  return result
}
/** A renamed repository still answers to its old name, but its issues carry the new one. */
const fullName=(repo:Record<string,unknown>,repository:string):string=>typeof repo.full_name==='string'?repo.full_name:repository
/**
 * Whether the assignment that started a launch still stands, asked once its worktree exists. The default branch must keep its
 * name, but its commit is not read: other work merges while a launch prepares, and that is no reason to give this one up.
 * Only this issue is read, because trouble with another one would cost the start.
 */
export async function assignmentStillCurrent(api:GithubApi,repository:string,event:AutomationEvent,options:{checkText?:boolean}={}):Promise<boolean> {
  if(!validGithubRepository(repository)||!event.key.startsWith(`github/${repository.toLowerCase()}/issue/`))return false
  const root=`repos/${repository}`,repo=object(await api(root))
  if(repo.default_branch!==event.branch)return false
  const found=await assignedIssues(api,root,repository,fullName(repo,repository),event.head,event.branch,{only:event.key})
  return found.some(now=>now.key===event.key&&now.version===event.version&&now.actorId===event.actorId&&now.viewer===event.viewer
    &&(!options.checkText||investigationDigest(now)===investigationDigest(event)))
}
/**
 * Current eligible evidence only; assignment history is rechecked against the current open issue. `expected` gives the keys of
 * pull requests whose absence would count as closed.
 */
export async function readAutomationEvents(api:GithubApi,repository:string,template:AutomationTemplate,expected:()=>string[]=()=>[],assigned:AssignedIssueRead={}):Promise<AutomationEvent[]> {
  if(!validGithubRepository(repository))throw new Error('Use owner/repository')
  const root=`repos/${repository}`,repo=object(await api(root)),branch=str(repo.default_branch)
  const commit=object(await api(`${root}/commits/${encodeURIComponent(branch)}`)),head=str(commit.sha)
  if(!/^[a-f0-9]{40,64}$/.test(head))throw new Error('Invalid default branch revision')
  // A review starts from a commit checked on its own, so the default branch may move while this reads.
  if(template==='opened-pr')return openPullRequests(await listPullRequests(api,root,repository,expected),repository,head,branch)
  let result:AutomationEvent[]=[]
  if(template==='assigned-issue') {
    result=await assignedIssues(api,root,repository,fullName(repo,repository),head,branch,assigned)
  }else {
    const checks=await pages(api,`${root}/commits/${head}/check-runs?per_page=100`,'check_runs')
    const latest=new Map<string,Record<string,unknown>>()
    for(const check of checks){const app=id(object(check.app).id),key=`${app}/${str(check.name)}`;if(!latest.has(key)||id(check.id)>id(latest.get(key)!.id))latest.set(key,check)}
    for(const check of latest.values())if(check.status==='completed'&&['failure','timed_out'].includes(String(check.conclusion))){
      const actorId=id(object(check.app).id),name=str(check.name)
      result.push({key:`github/${repository.toLowerCase()}/ci/${head}/${hash([actorId,name]).slice(0,24)}`,version:hash([check.id,check.completed_at,check.conclusion]),actorId,
        at:at(check.completed_at),title:'Investigate default-branch CI failure',body:`Check ${name} failed on default branch ${branch} at ${head}. Inspect the cause and propose a bounded fix.`,head,branch})
    }
  }
  const verified=object(await api(`${root}/commits/${encodeURIComponent(branch)}`))
  if(verified.sha!==head)throw new Error('Default branch changed during collection')
  return result
}
