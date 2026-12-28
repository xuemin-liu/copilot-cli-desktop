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
  /** Whether events asked for at `asked` can no longer lack what changed the issue. */
  waited(key:string,asked:number):boolean {
    const entry=this.entries.get(key)
    return !!entry&&asked-entry.since>=SETTLED_MS
  }
  /** `asked` is when the events were asked for. Call it after the list that follows them: if that shows another value, the wait starts again. */
  settle(key:string,asked:number):void {
    const entry=this.entries.get(key)
    if(entry?.latest&&this.waited(key,asked))entry.settled=asked
  }
}
/** How many issues one reading may ask GitHub's events of. It bounds the reading, not the number of assigned issues. */
const BATCH=30
/** While more issues are listed: the slots for new and changed ones, and the most that unchanged ones take in a poll. */
const QUICK=20,REFRESH=10
const PAGE_ROWS=100
/** Every poll lists page 1, where a new assignment shows up, and this many more from the scan's cursor. */
const WINDOW=4
/** The last page that the Linux worker also accepts. */
const LAST_PAGE=9999
/** The most issues asked for by number because a list lacks them, and the most list pages for one hidden issue. */
const SINGLES=30,SEARCH_PAGES=10

/** What a poll has covered of a list that takes several polls. Absent once everything listed was checked. */
export interface ScanProgress {checked:number;listed:number;
  /** Further pages have not been listed in this pass. */
  more:boolean
  failed:number}
interface Asked {turn:number;updated:string;
  /** GitHub had long enough to show the event behind this `updated_at`. */
  final:boolean
  failed?:true}
interface ScanState {
  /** When each issue was last asked about. It survives failures and Resume, so the issue waiting longest is next. */
  order:Map<number,Asked>
  /** Read since the last start, Resume or failure. Only these may use an assignment from memory. */
  trusted:Set<number>
  /** Covered by the current pass over the whole list. */
  checked:Set<number>
  /**
   * The one unreadable issue that this pass tries again, because each failure also delays the readable ones. It is the one of
   * the last pass that waited longest, on whatever page, so that none keeps another from its turn.
   */
  retry:number|undefined
  /** Unreadable issues that the pass went on without, so it does not count as complete. */
  skipped:Set<number>
  page:number
  turn:number
}
interface ScanReading {
  listed:readonly number[]
  more:boolean
  read:ReadonlyMap<number,Omit<Asked,'turn'>>
  cached:readonly number[]
}
/**
 * One rule's way through its assigned issues, a batch per poll. Its state moves on only with `commit()`, which the caller owes
 * once the events of the reading are saved: until then nothing counts as read. A restart begins again, and saved observations
 * tell which issues still wait for their first look.
 */
export class AssignmentScan {
  private state:ScanState={order:new Map(),trusted:new Set(),checked:new Set(),retry:undefined,skipped:new Set(),page:2,turn:0}
  private next:{state:ScanState;progress:ScanProgress|undefined;completes:boolean}|undefined
  private blamed:number|undefined
  progress:ScanProgress|undefined
  constructor(private readonly observed:(key:string)=>boolean=()=>false){}
  get page():number {return this.state.page}
  /** Whether saving the last reading finishes a pass over everything listed. */
  get completes():boolean {return this.next?.completes??false}
  begin():void {this.next=undefined;this.blamed=undefined}
  distrust():void {this.state.trusted.clear()}
  trusts(number:number):boolean {return this.state.trusted.has(number)}
  /** Remember which issue a failing request was about. */
  blame(number:number):void {this.blamed??=number}
  /** Ask the blamed issue last from now on. Only for a failure that may lie in the issue itself. */
  fail():void {
    const number=this.blamed
    this.blamed=undefined
    if(number===undefined)return
    const {state}=this,asked=state.order.get(number)
    state.order.set(number,{updated:'',final:false,...asked,turn:++state.turn,failed:true})
    state.checked.delete(number)
    if(state.retry===number)state.retry=undefined
  }
  /** The issues to ask about now, of those that need it. `whole`: a batch covers the whole list. `updated` is what the list shows. */
  choose(need:readonly number[],whole:boolean,updated:(number:number)=>string,key:(number:number)=>string):number[] {
    if(whole)return [...need]
    const {order,trusted,checked,retry}=this.state
    const newest=(a:number,b:number)=>Date.parse(updated(b))-Date.parse(updated(a))
    const repeated=(number:number)=>order.get(number)?.updated===updated(number)
    const able=need.filter(number=>!order.get(number)?.failed)
    const settled=(number:number)=>repeated(number)&&order.get(number)!.final
    const quick=able.filter(number=>!settled(number))
      .sort((a,b)=>Number(repeated(a))-Number(repeated(b))||newest(a,b)).slice(0,QUICK)
    const batch=new Set<number>()
    // The rest had its turn. This one comes first, so that another failure costs few requests.
    if(retry!==undefined&&need.includes(retry)&&able.every(number=>checked.has(number)))batch.add(retry)
    for(const number of quick)batch.add(number)
    // Nothing overtakes the one that waited longest, however busy the others are.
    const turn=(number:number)=>order.get(number)?.turn??0
    const unseen=new Set(able.filter(number=>!turn(number)&&!this.observed(key(number))))
    let refreshed=0
    for(const number of able.filter(number=>!batch.has(number))
      .sort((a,b)=>turn(a)-turn(b)||Number(unseen.has(b))-Number(unseen.has(a))||newest(a,b))){
      if(batch.size>=BATCH)break
      if(settled(number)&&trusted.has(number)&&++refreshed>REFRESH)continue
      batch.add(number)
    }
    return [...batch]
  }
  /** Work out what a finished reading leads to, without applying it. */
  stage({listed,more,read,cached}:ScanReading):void {
    const {state}=this,order=new Map(state.order),trusted=new Set(state.trusted),checked=new Set(state.checked)
    let {turn}=state
    for(const [number,asked] of read){order.set(number,{...asked,turn:++turn});trusted.add(number);checked.add(number)}
    for(const number of cached)checked.add(number)
    const open=listed.filter(number=>!checked.has(number))
    const failed=new Set([...state.skipped,...open.filter(number=>order.get(number)?.failed)].filter(number=>!checked.has(number)))
    // An unreadable issue holds up neither the pages after it nor the next pass.
    const covered=open.every(number=>failed.has(number)&&number!==state.retry),skipped=covered?failed:state.skipped
    const last=!more||state.page+2*WINDOW>LAST_PAGE
    const partial=more||state.page>2
    const completes=covered&&!more&&!skipped.size
    const progress=completes?undefined:{checked:partial?checked.size:listed.length-open.length,listed:listed.length,more:partial,failed:failed.size}
    const oldest=[...skipped].sort((a,b)=>order.get(a)!.turn-order.get(b)!.turn)[0]
    this.next={completes,progress,state:covered&&last
      ?{order,trusted,turn,checked:new Set(),retry:oldest,skipped:new Set(),page:2}
      :{order,trusted,turn,checked,retry:state.retry,skipped,page:covered?state.page+WINDOW:state.page}}
  }
  commit():void {
    if(!this.next)return
    this.state=this.next.state
    this.progress=this.next.progress
    this.next=undefined
  }
}
/** What a baseline leaves unread. Later polls read it, and need to know that it is not new. */
export interface UnreadBaseline {
  /** Every assignment of an issue that the baseline did not read is older than this. */
  before?:number
}
export interface AssignedIssueRead {
  /** Read this issue alone. Then a list whose pages shift cannot hide it. */
  only?:string
  memory?:AssignmentMemory
  /** Read the next batch of a rule's issues. Without it, the most recently updated ones are read, as a baseline needs. */
  scan?:AssignmentScan
  unread?:UnreadBaseline
}
interface Listing {issues:Map<number,Record<string,unknown>>;
  /** The newest `updated_at` of all rows, pull requests included. */
  newest:number
  /** GitHub has further pages, or can have them. */
  more:boolean}
async function assignedIssues(api:GithubApi,root:string,repository:string,fullName:string,head:string,branch:string,{only,memory=new AssignmentMemory(),scan,unread:rest={}}:AssignedIssueRead):Promise<AutomationEvent[]> {
  const account=object(await api('user')),viewer=id(account.id),login=str(account.login)
  if(!/^[a-zA-Z0-9-]+$/.test(login)||login.length>100)throw new Error('Invalid authenticated GitHub login')
  const prefix=`github/${repository.toLowerCase()}/issue/`,slot=(number:number):string=>`${viewer}/${prefix}${number}`
  const updated=(issue:Record<string,unknown>):string=>str(issue.updated_at)
  // Repository history grows without bound. Inspect only currently open assigned issues and their own events.
  // An assignment updates its issue, so a new one is on the first page however long the list is.
  const list=async(numbers:Iterable<number>,enough=Infinity):Promise<Listing>=>{
    const found:Listing={issues:new Map(),newest:0,more:true}
    for(const page of numbers){
      const rows=await api(`${root}/issues?assignee=${encodeURIComponent(login)}&state=open&sort=updated&direction=desc&per_page=${PAGE_ROWS}&page=${page}`)
      if(!Array.isArray(rows)||rows.length>PAGE_ROWS)throw new Error('Invalid GitHub page')
      for(const issue of rows.map(object)){
        found.newest=Math.max(found.newest,at(issue.updated_at))
        if(issue.pull_request)continue
        // Pages shift while they are read, so one issue can be on two of them.
        found.issues.set(id(issue.number),issue)
        memory.see(slot(id(issue.number)),updated(issue))
      }
      if(rows.length<PAGE_ROWS){found.more=false;break}
      if(found.issues.size>=enough)break
    }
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
    if(after.has(number)){scan?.blame(number);throw new Error('GitHub lists an assigned issue that it does not show')}
  }
  const searchList=async(number:number):Promise<void>=>{
    for(let page=1;page<=SEARCH_PAGES;page++){
      const {issues,more}=await list([page])
      confirmGone(number,issues)
      if(more)continue
      // An update moves an issue to the first page, which was read before the later ones.
      if(page>1)confirmGone(number,(await list([1])).issues)
      return
    }
    throw new Error('GitHub lists too many assigned issues to confirm that one is gone')
  }
  const issues=new Map<number,Record<string,unknown>|undefined>(),assigned=new Set<number>()
  if(only!==undefined){
    if(!only.startsWith(prefix))throw new Error('Invalid issue source')
    const number=id(Number(only.slice(prefix.length))),event=await newest(number),issue=event?await single(number):undefined
    if(!issue)await searchList(number)
    if(event){memory.learn(slot(number),event);assigned.add(number);issues.set(number,issue)}
  }else{
    scan?.begin()
    const window=scan?[1,...Array.from({length:WINDOW},(_,index)=>scan.page+index)]:Array.from({length:1+WINDOW},(_,index)=>index+1)
    const relist=():Promise<Listing>=>list(window,scan?Infinity:BATCH)
    const before=await relist(),listed=[...before.issues.keys()]
    const cached=listed.filter(number=>scan?.trusts(number)&&memory.certain(slot(number)))
    const known=new Set(cached),need=listed.filter(number=>!known.has(number))
    const batch=scan?scan.choose(need,!before.more&&scan.page===2&&listed.length<=BATCH,number=>updated(before.issues.get(number)!),number=>`${prefix}${number}`):need.slice(0,BATCH)
    const read=new Map<number,{updated:string;final:boolean}>(),shown=new Set(cached)
    for(const [number,issue] of before.issues)issues.set(number,issue)
    let last=before
    if(batch.length){
      const asked=new Map<number,number>(),hidden:number[]=[],waiting=[...batch]
      // A few at a time, so Desktop's other GitHub reads still get their turn.
      await Promise.all(Array.from({length:4},async()=>{
        for(let number:number|undefined;(number=waiting.shift())!==undefined;){
          asked.set(number,memory.now())
          const final=memory.waited(slot(number),asked.get(number)!)
          // One failure fails the reading, so ask GitHub nothing more, such as when it limits requests.
          const event=await newest(number).catch(error=>{waiting.length=0;scan?.blame(number!);throw error})
          if(event===undefined){hidden.push(number);continue}
          // Not the time of the later list, or a change between the two would count as read.
          read.set(number,{updated:updated(before.issues.get(number)!),final})
          if(event){memory.learn(slot(number),event);assigned.add(number)}
        }
      }))
      // The issues as they are now, after their events.
      last=await relist()
      for(const number of hidden)confirmGone(number,last.issues)
      let singles=SINGLES
      for(const number of [...assigned,...cached]){
        let issue=last.issues.get(number)
        const since=asked.get(number)
        if(issue&&since!==undefined)memory.settle(slot(number),since)
        // Closing one issue moves the others, and can move one past the page being read.
        if(!issue){
          if(!singles--){singles=0;read.delete(number);shown.delete(number);issues.set(number,undefined);continue}
          issue=await single(number).catch(error=>{scan?.blame(number);throw error})
        }
        issues.set(number,issue)
      }
    }
    for(const number of cached)assigned.add(number)
    scan?.stage({listed:[...last.issues.keys()],more:last.more,read,cached:[...shown]})
    if(before.more||last.more||need.length>batch.length)rest.before=Math.max(before.newest,last.newest)+1000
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
