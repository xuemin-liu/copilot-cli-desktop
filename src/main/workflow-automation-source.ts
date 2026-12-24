import { createHash } from 'node:crypto'
import { GithubReadFailed, validGithubRepository, type GithubApi } from './workflow-github.js'
export const AUTOMATION_TEMPLATES=['assigned-issue','default-ci','opened-pr'] as const
export type AutomationTemplate=(typeof AUTOMATION_TEMPLATES)[number]
/** CI events come from GitHub apps. Everything else is done by a user or a bot user. */
export const automationActorKind=(template:AutomationTemplate):AutomationActor['kind']=>template==='default-ci'?'app':'user'
export interface AutomationActor {id:number;login:string;kind:'user'|'app'}
export interface AutomationEvent {key:string;version:string;actorId:number;at:number;title:string;body:string;head:string;branch:string;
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
async function readViewer(api:GithubApi):Promise<{viewer:number;login:string}> {
  const account=object(await api('user')),viewer=id(account.id),login=str(account.login)
  if(!/^[a-zA-Z0-9-]+$/.test(login)||login.length>100)throw new Error('Invalid authenticated GitHub login')
  return {viewer,login}
}
/** The newest assignment of one issue to the viewer, or null unless the issue is open and still assigned to them. */
async function readAssignment(api:GithubApi,root:string,number:number,viewer:number):Promise<Pick<AutomationEvent,'version'|'actorId'|'at'>&{issue:Record<string,unknown>}|null> {
  const events=await pages(api,`${root}/issues/${number}/events?per_page=100`)
  const assignments=events.filter(e=>e.event==='assigned'&&e.assignee&&object(e.assignee).id===viewer)
  const event=assignments.reduce<Record<string,unknown>|null>((latest,next)=>!latest||id(next.id)>id(latest.id)?next:latest,null)
  if(!event)return null
  const issue=object(await api(`${root}/issues/${number}`))
  if(issue.state!=='open'||issue.pull_request||!Array.isArray(issue.assignees)||!issue.assignees.some(a=>object(a).id===viewer))return null
  return {version:hash([event.id]),actorId:id(object(event.actor).id),at:at(event.created_at),issue}
}
/**
 * Whether the assignment that started a launch still stands, asked once its worktree exists. The default branch must keep its
 * name, but its commit is not read: other work merges while a launch prepares, and that is no reason to give this one up.
 */
export async function assignmentStillCurrent(api:GithubApi,repository:string,event:AutomationEvent):Promise<boolean> {
  const prefix=`github/${repository.toLowerCase()}/issue/`
  if(!validGithubRepository(repository)||!event.key.startsWith(prefix))return false
  const root=`repos/${repository}`,number=id(Number(event.key.slice(prefix.length)))
  if(object(await api(root)).default_branch!==event.branch)return false
  const found=await readAssignment(api,root,number,(await readViewer(api)).viewer)
  return found?.version===event.version&&found.actorId===event.actorId
}
/**
 * Current eligible evidence only; assignment history is rechecked against the current open issue. `expected` gives the keys of
 * pull requests whose absence would count as closed.
 */
export async function readAutomationEvents(api:GithubApi,repository:string,template:AutomationTemplate,expected:()=>string[]=()=>[]):Promise<AutomationEvent[]> {
  if(!validGithubRepository(repository))throw new Error('Use owner/repository')
  const root=`repos/${repository}`,repo=object(await api(root)),branch=str(repo.default_branch)
  const commit=object(await api(`${root}/commits/${encodeURIComponent(branch)}`)),head=str(commit.sha)
  if(!/^[a-f0-9]{40,64}$/.test(head))throw new Error('Invalid default branch revision')
  // A review starts from a commit checked on its own, so the default branch may move while this reads.
  if(template==='opened-pr')return openPullRequests(await listPullRequests(api,root,repository,expected),repository,head,branch)
  const result:AutomationEvent[]=[]
  if(template==='assigned-issue') {
    const {viewer,login}=await readViewer(api)
    // Repository history grows without bound. Inspect only currently open assigned issues and their own events.
    const candidates=await pages(api,`${root}/issues?assignee=${encodeURIComponent(login)}&state=open&per_page=100`)
    const numbers=[...new Set(candidates.filter(issue=>!issue.pull_request).map(issue=>id(issue.number)))]
    if(numbers.length>30)throw new Error('More than thirty current assigned issues; narrow the repository source')
    for(const number of numbers){
      const assignment=await readAssignment(api,root,number,viewer)
      if(!assignment)continue
      const {issue,...found}=assignment,title=str(issue.title),body=typeof issue.body==='string'?issue.body:''
      result.push({key:`github/${repository.toLowerCase()}/issue/${number}`,...found,
        title:`Investigate issue #${number}`,body:`Issue #${number}: ${title}\n${body.slice(0,5000)}`,head,branch})
    }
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
