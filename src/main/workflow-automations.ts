import { WorkflowSourceError, type OpenSource } from './wsl-workflow-source.js'
import { deliveryOutcome, IssueDeliveryWorkers, type CompletedDelivery, type DeliveryOutcome, type LiveDelivery } from './issue-delivery-workers.js'
import { DEFAULT_CONCURRENCY, DEFAULT_DAILY_LIMIT, UTC_DAY, increasedLimit, startsToday, validConcurrency, validDailyLimit, type DailyLimit, type ProjectCapacity } from './automation-limits.js'
import { validDelivery, validPullReview, type IssueDelivery, type PullReview } from './automation-delivery.js'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { redactDiagnosticText } from './desktop-diagnostics.js'
import { validGithubRepository, type GithubApi } from './workflow-github.js'
import { AUTOMATION_TEMPLATES,AssignedIssueLimitError,AssignmentMemory,automationActorKind,investigationDigest,readAutomationEvents,replacementVersion,resolveAutomationActors,type AssignedIssueRead,type AutomationActor,type AutomationEvent,type AutomationTemplate } from './workflow-automation-source.js'
/** Only the host may assert that it refused before creating a session, checkout or submitting input. */
export class AutomationLaunchRefused extends Error {
  /**
   * `needsPerson` stops automatic retries, because only the person can fix it: `start` when Start then works, `rule` when the
   * fix is in the rule or its project settings, which gives the rule a new revision and leaves this preview behind.
   */
  constructor(message:string,readonly needsPerson?:'start'|'rule'){super(message)}
}
/** Refused because what the rule was about to work on is gone. It is refunded like any refusal, and never tried again. */
export class AutomationSourceClosed extends AutomationLaunchRefused {}
class InvestigationEdited extends AutomationLaunchRefused {
  constructor(readonly latest:AutomationEvent){super('The issue changed. Review its updated text before starting.')}
}

const EXHAUSTED_NOTICE='Review this previously exhausted rule before enabling Automatic again.'
export interface AutomationRule {owner?:string;held?:boolean;upgradeCutoff?:number;exhaustedOnUpgrade?:true;dailyLimit:DailyLimit;capacity?:ProjectCapacity;delivery?:IssueDelivery;pullReview?:PullReview;id:string;revision:string;projectId:string;scopeKey:string;repository:string;template:AutomationTemplate;actors:AutomationActor[];mode:'off'|'preview'|'automatic';seen:Record<string,string>;activatedAt:number;health:string;launches:number;day:number;dayLaunches:number}
export interface AutomationPreview {delivery?:IssueDelivery;deliveryBranch?:string;pullReview?:PullReview;
  deliveryOutcome?:DeliveryOutcome
  /** The worktree of a pull request review, saved before it is made, so an interrupted start still names it. */
  worktreeName?:string
  /** Refused for something only the person can fix. Nothing retries it until they select Start. */
  needsPerson?:'start'|'rule';id:string;ruleId:string;revision:string;key:string;version:string;title:string;summary:string;createdAt:number;state:'preview'|'launching'|'started'|'uncertain'|'stale'|'overlap'|'limit';refusal?:string;sessionId?:string;taskId?:string;
  issueDigest?:string
  /** A replacement always requires an explicit start, including after refusal or restart. */
  reviewRequired?:'changed'|'legacy'
  /** The rule had used its starts for the day: this one waits until then, and its evidence is read again before it starts. */
  waitUntil?:number}
export interface AutomationHost {api:GithubApi;changed():void;interrupt(projectId?:string,ruleId?:string):void;ready(projectId:string):boolean; capacity?(projectId:string):{active:number;tabLimit:number};
  deliveries?():LiveDelivery[]
  deliveryCompleted?(live:LiveDelivery, evidence:CompletedDelivery):void
  closeCompleted?(allowed:(project:string)=>boolean):Promise<void>
  source?: OpenSource
  scopeKey(projectId:string,delivery?:IssueDelivery,pullReview?:PullReview,savedKey?:string):string|null;
  /** The chat queue that reviews new pull requests: loaded first, then asked in the same turn as the write it guards. */
  loadReviewQueue?():Promise<void>;reviewQueueOn?(repository:string):boolean;
  /**
   * `reserve` records a review's name before creation, or a delivery's exact path before launch. `recheck` reads the source again
   * and refuses when the event is gone or a draft: the last check, for a host whose own checks took a while.
   */
  launch(rule:AutomationRule,event:AutomationEvent,authorized:()=>boolean,reserve:(worktreeName:string,path?:string)=>void,recheck:()=>Promise<void>):Promise<{sessionId:string;taskId:string}|{deliveryBranch:string}|{worktreeName:string}>;now?:()=>number;
  /** Milliseconds that never jump when the computer's time is set. */
  elapsed?:()=>number}
/** A rule whose sessions can act: they open a normal session in their own worktree instead of a restricted investigation. */
export const sessionAction=(rule:Pick<AutomationRule,'delivery'|'pullReview'>):IssueDelivery|PullReview|undefined=>rule.delivery??rule.pullReview

/** Older rules that allowed merging appended false. Match either encoding of the live settings even after a rewrite. */
export function deliveryScopeKey(snapshot:unknown, choice:IssueDelivery, savedKey?:string):string {
  const scope=['deliver-pr',snapshot,choice.cli,choice.model,choice.reasoningEffort]
  const hash=(parts:unknown[])=>createHash('sha256').update(JSON.stringify(parts)).digest('hex')
  const key=hash(scope)
  if(savedKey && savedKey!==key && savedKey===hash([...scope,false]))return savedKey
  return key
}

/** Only persisted issue deliveries can contain the retired checkbox. Keep all other validation strict. */
function storedDelivery(value:unknown):IssueDelivery {
  if(value && typeof value==='object' && Object.hasOwn(value,'requireMergeApproval')){
    const {requireMergeApproval,...choice}=value as Record<string,unknown>
    if(typeof requireMergeApproval!=='boolean')throw new Error('Invalid stored issue delivery')
    value=choice
  }
  if(!validDelivery(value))throw new Error('Invalid stored issue delivery')
  return value
}

const WORKTREE_NAME=/^desktop-[a-z0-9-]{1,60}$/
const DRAFT_RECHECK_MS=120_000
interface SourceFailure {count:number;retryAt:number;health:string}
interface SourceRead extends AssignedIssueRead {explicit?:boolean;reserved?:boolean}
interface PendingStart {key:string;projectId:string;owner:string|undefined;closed:boolean;draft:boolean}
/** Observed instead of a version: a new pull request that has no preview yet, and one that was closed before it got one. */
const PENDING='pending',CLOSED='closed'
const clean=(value:string,max:number):string=>{
  let result=redactDiagnosticText(value.replace(/[\p{Cf}\p{Cc}]/gu,' '))
  // Cutting a redaction placeholder in half can expand again on decode. Keep stored values bounded and idempotent.
  while(result.length>max)result=redactDiagnosticText(result.slice(0,Math.max(0,max-16)))
  return result
}
/** Person-owned rules. Source payloads cannot enable rules or change the fixed investigation launch profile. */
export class WorkflowAutomations {
  private db:DatabaseSync;private discovering=false;private stopped=false;private timer:NodeJS.Timeout|null=null
  private next=new Map<string,number>();private now:()=>number
  private pauseEpoch=0
  /** Assignment revisions survive Resume. Only a pause covering this rule cancels its in-flight reads and launches. */
  private readonly assignmentPauses=new Map<string,number>()
  private readonly nextLaunch=new Map<string,number>()
  /** The last reading of open pull requests that is under way or waiting, by repository. */
  private readonly listings=new Map<string,Promise<unknown>>()
  /**
   * Count a start from revalidation through launch. Once reserved, its preview is no longer waiting, so track
   * any closure and the latest draft state here while a launch is in flight.
   */
  private readonly starting=new Set<PendingStart>()
  private readonly pollingRules=new Set<string>()
  private readonly dispatchingRules=new Set<string>()
  private readonly sourceFailures=new Map<string,SourceFailure>()
  private readonly assignments:AssignmentMemory
  readonly workers:IssueDeliveryWorkers
  failed=false
  constructor(path:string,private host:AutomationHost){
    this.now=host.now??Date.now;this.assignments=new AssignmentMemory(host.elapsed);this.db=new DatabaseSync(path)
    try{
      const version=(this.db.prepare('PRAGMA user_version').get() as {user_version:number}).user_version
      if(version!==0&&version!==1&&version!==2)throw new Error('Unsupported automation schema')
      this.db.exec('PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;BEGIN IMMEDIATE')
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS rules(id TEXT PRIMARY KEY,value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS previews(id TEXT PRIMARY KEY,rule TEXT NOT NULL,revision TEXT NOT NULL,source TEXT NOT NULL,version TEXT NOT NULL,value TEXT NOT NULL,UNIQUE(rule,revision,source,version));
        CREATE TABLE IF NOT EXISTS owners(source TEXT PRIMARY KEY,preview TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS switches(id TEXT PRIMARY KEY,value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS observations(rule TEXT NOT NULL,source TEXT NOT NULL,version TEXT NOT NULL,PRIMARY KEY(rule,source));
        CREATE TABLE IF NOT EXISTS project_limits(project TEXT PRIMARY KEY,concurrency INTEGER NOT NULL,version TEXT NOT NULL);
        PRAGMA user_version=2;`)
      this.workers=new IssueDeliveryWorkers(this.db,host)
      if(version===1)this.upgradeRules()
      // Validate existing rules while startup can still disable only the automation store.
      for (const rule of this.rules()) this.projectLimits(rule.projectId)
      for(const preview of this.previews().filter(p=>p.state==='launching'))this.savePreview({...preview,state:'uncertain'})
      this.db.exec('COMMIT')
    }catch(error){this.db.close();throw error}
  }
  private upgradeRules():void {
    const saturated = (this.db.prepare('SELECT COUNT(*) AS n FROM owners').get() as {n:number}).n >= 1000
    const previews = this.previews()
    for (const {value} of this.db.prepare('SELECT value FROM rules').all() as {value:string}[]) {
      const legacy = JSON.parse(value)
      if (legacy.launches > 10 || legacy.dayLaunches > 3) throw new Error('Invalid v1 automation record')
      const rule = this.ruleValue(JSON.stringify({...legacy, dailyLimit:DEFAULT_DAILY_LIMIT}))
      // Previously blocked intake must not turn the old backlog into new work.
      if (saturated || Object.keys(rule.seen).length >= 1000 || rule.health === 'history limit' || rule.health === 'source limit')
        rule.upgradeCutoff = Math.max(rule.activatedAt, this.now())
      if (rule.mode === 'automatic' && rule.launches >= 10) {
        rule.mode = 'preview'
        rule.exhaustedOnUpgrade = true
        rule.health = EXHAUSTED_NOTICE
      }
      this.observe(rule.id,rule.seen)
      // v1 could stop after writing a preview but before saving the observation.
      const add = this.db.prepare('INSERT OR IGNORE INTO observations VALUES(?,?,?)')
      for (const p of previews) if (p.ruleId===rule.id && p.revision===rule.revision) add.run(rule.id,p.key,p.version)
      this.writeRule({...rule,seen:{}})
    }
  }

  private observe(id:string, seen:Record<string,string>):void {
    const put = this.db.prepare('INSERT OR REPLACE INTO observations VALUES(?,?,?)')
    for (const [key, version] of Object.entries(seen)) put.run(id,key,version)
  }

  projectLimits(projectId:string):{limit:number;version:string} {
    const row=this.db.prepare('SELECT concurrency,version FROM project_limits WHERE project=?').get(projectId)
    if (!row) return {limit:DEFAULT_CONCURRENCY,version:''}
    if (!validConcurrency(row.concurrency) || typeof row.version!=='string' || !/^[-a-f0-9]{36}$/.test(row.version))
      throw new Error('Invalid project concurrency settings')
    return {limit:row.concurrency,version:row.version}
  }

  views():AutomationRule[] {
    return this.rules().map(rule=>({...rule,capacity:{
      ...this.projectLimits(rule.projectId),...(this.host.capacity?.(rule.projectId)??{active:0,tabLimit:0}),
    }}))
  }

  // An edit does not rotate the evidence revision. The project version protects
  // every editor and activation prompt sharing these slots from stale writes.
  setLimits(id:string, revision:string, version:string, daily:unknown, concurrency:unknown, confirmed:unknown):void {
    if (!validDailyLimit(daily) || !validConcurrency(concurrency) || typeof confirmed!=='boolean')
      throw new Error('Invalid automation limits')
    if (this.discovering || this.dispatchingRules.has(id) || this.stopped || this.failed) throw new Error('Automation is busy. Try again shortly.')
    const rule=this.rules().find(r=>r.id===id)
    if (!rule || revision!==rule.revision) throw new Error('Rule changed. Review the limits again.')
    const current=this.projectLimits(rule.projectId)
    if (current.version!==version) throw new Error('Limits changed. Review them again.')
    if (!confirmed && (increasedLimit(rule.dailyLimit,daily) || concurrency>current.limit))
      throw new Error('Confirm the increase in automatic work.')
    const previews=this.previews().filter(p=>p.ruleId===id && p.revision===revision)
    if (previews.some(p=>p.state==='launching')) throw new Error('A session is launching. Try again shortly.')
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.db.prepare('INSERT OR REPLACE INTO project_limits VALUES(?,?,?)').run(rule.projectId,concurrency,randomUUID())
      this.writeRule({...rule,dailyLimit:daily})
      if (daily===null || startsToday(rule,Math.floor(this.now()/UTC_DAY))<daily) {
        for (const p of previews) if (p.state==='preview' && p.waitUntil!==undefined) {
          const {waitUntil,...rest}=p
          this.writePreview(rest)
          if (this.nextLaunch.get(p.id)===waitUntil) this.nextLaunch.delete(p.id)
        }
      }
      this.db.exec('COMMIT')
    } catch (error) {this.db.exec('ROLLBACK');throw error}
    this.host.changed()
  }

  rules():AutomationRule[]{return (this.db.prepare('SELECT value FROM rules ORDER BY rowid').all() as {value:string}[]).map(row=>this.ruleValue(row.value))}
  previews():AutomationPreview[]{
    const rows=this.db.prepare('SELECT p.value,w.outcome FROM previews p LEFT JOIN issue_workers w ON w.id=p.id ORDER BY p.rowid DESC').all()
    return rows.map(row=>{
      const preview=this.previewValue(row.value as string)
      const outcome=deliveryOutcome(row.outcome)
      return outcome ? {...preview,deliveryOutcome:outcome} : preview
    })
  }
  paused(projectId?:string):boolean {
    const ids=projectId?['all',`project/${projectId}`]:['all']
    return ids.some(id=>(this.db.prepare('SELECT value FROM switches WHERE id=?').get(id) as {value:string}|undefined)?.value==='paused')
  }
  projectPaused(projectId:string):boolean {return (this.db.prepare('SELECT value FROM switches WHERE id=?').get(`project/${projectId}`) as {value:string}|undefined)?.value==='paused'}
  async setPaused(paused:boolean,projectId?:string):Promise<void>{
    if(typeof paused!=='boolean'||(projectId!==undefined&&(typeof projectId!=='string'||projectId.length>200)))throw new Error('Invalid pause control')
    const epoch=++this.pauseEpoch
    const resuming=!paused&&(projectId?this.projectPaused(projectId):this.paused())
    const affected=(rule:AutomationRule)=>rule.mode!=='off'&&(!projectId||rule.projectId===projectId)
    // Only CI and PR rules start fresh. Assignment observations and pending previews belong to the existing revision.
    if(!paused)await Promise.all(this.rules().filter(r=>affected(r)&&r.template!=='assigned-issue').map(async rule=>{
      const asked=this.now()
      const events=await this.read(rule).catch(error=>{if(!rule.owner && !(error instanceof WorkflowSourceError))throw error;return null})
      if(this.stopped)return
      const current=this.rules().find(r=>r.id===rule.id)
      if(epoch!==this.pauseEpoch||current?.revision!==rule.revision)throw new Error('Pause or rule changed while resuming; try again')
      if(!events){this.saveRule({...current,revision:randomUUID(),held:true});return}
      this.saveRule({...current,held:false,revision:randomUUID(),seen:Object.fromEntries(events.map(e=>[e.key,e.version])),activatedAt:this.activation(asked,rule.pullReview)})
    }))
    if(this.stopped)return
    if(epoch!==this.pauseEpoch)throw new Error('Pause changed while resuming; try again')
    this.db.prepare('INSERT OR REPLACE INTO switches VALUES(?,?)').run(projectId?`project/${projectId}`:'all',paused?'paused':'running')
    if(paused||resuming){
      for(const rule of this.rules()){
        if(rule.template!=='assigned-issue'||!affected(rule))continue
        if(paused)this.assignmentPauses.set(rule.id,epoch)
        // Make the first poll due, without lifting a source or launch retry delay.
        else if(!this.paused(rule.projectId))this.next.delete(rule.id)
      }
    }
    if(paused)this.host.interrupt(projectId)
    this.host.changed()
  }
  async configure(projectId:string,repository:string,template:AutomationTemplate,names:string[],id?:string,delivery?:IssueDelivery,pullReview?:PullReview):Promise<void>{
    if(delivery!==undefined&&(template!=='assigned-issue'||!validDelivery(delivery)))throw new Error('Invalid issue delivery settings')
    if((template==='opened-pr')!==(pullReview!==undefined)||(pullReview!==undefined&&!validPullReview(pullReview)))throw new Error('Invalid pull request review settings')
    if(typeof projectId!=='string'||!projectId||projectId.length>200||!validGithubRepository(repository)||!AUTOMATION_TEMPLATES.includes(template))throw new Error('Invalid automation settings')
    const previous=id?this.rules().find(r=>r.id===id):undefined
    const scopeKey=this.host.scopeKey(projectId,delivery,pullReview)
    if(!scopeKey)throw new Error(pullReview?'Select a repository project whose settings allow edits. Read-only and plan mode cannot review':'Select a supported local project first')
    if(id&&!previous)throw new Error('Unknown automation rule')
    if(!previous&&this.rules().length>=5)throw new Error('Five rules maximum')
    const source=await this.host.source?.(projectId,repository,undefined,true)
    const api=source?.api??this.host.api
    const actors=await resolveAutomationActors(api,template,names)
    const asked=this.now()
    const events=pullReview?await this.listOpen(repository.toLowerCase(),source?.owner,()=>readAutomationEvents(api,repository,template,()=>this.waitingFor(repository.toLowerCase(),source?.owner)))
      :await readAutomationEvents(api,repository,template,undefined,{memory:this.assignments})
    if(this.stopped)return
    if(this.host.scopeKey(projectId,delivery,pullReview)!==scopeKey)throw new Error('Project settings changed; try again')
    const current=previous?this.rules().find(r=>r.id===id):undefined
    if(previous&&current?.revision!==previous.revision)throw new Error('Rule changed; try again')
    if(!previous&&this.rules().length>=5)throw new Error('Five rules maximum')
    if(previous)this.host.interrupt(previous.projectId,previous.id)
    this.saveRule({...(source?.owner?{owner:source.owner}:{}),dailyLimit:current ? current.dailyLimit : DEFAULT_DAILY_LIMIT,...(delivery?{delivery}:{}),...(pullReview?{pullReview}:{}),id:previous?.id??randomUUID(),revision:randomUUID(),projectId,scopeKey,repository:repository.toLowerCase(),template,actors,mode:'preview',
      seen:Object.fromEntries(events.map(e=>[e.key,e.version])),activatedAt:this.activation(asked,pullReview),health:'preview',launches:current?.launches??0,day:current?.day??Math.floor(this.now()/86400000),dayLaunches:current?.dayLaunches??0})
  }
  async setMode(id:string,mode:AutomationRule['mode'],expectedRevision?:string,version='',confirmed=false):Promise<void>{
    if(!['off','preview','automatic'].includes(mode))throw new Error('Invalid rule mode')
    const rule=this.rules().find(r=>r.id===id);if(!rule)throw new Error('Unknown rule')
    if((expectedRevision!==undefined||sessionAction(rule)&&mode==='automatic')&&expectedRevision!==rule.revision)
      throw new Error('Rule changed. Review it again before enabling automatic work.')
    const limits=this.projectLimits(rule.projectId)
    if (mode==='automatic' && (limits.version!==version ||
        ((increasedLimit(DEFAULT_DAILY_LIMIT,rule.dailyLimit) || limits.limit>DEFAULT_CONCURRENCY) && confirmed!==true)))
      throw new Error('Review and confirm the current limits before enabling Automatic.')
    if(mode==='automatic'&&rule.pullReview)await this.host.loadReviewQueue?.()
    const asked=this.now(),events=mode==='off'?[]:await this.read(rule)
    if(this.stopped)return
    const current=this.rules().find(r=>r.id===id)
    if(current?.revision!==rule.revision)throw new Error('Rule changed; try again')
    // Nothing is awaited between this and the save, so the queue cannot turn on in between.
    if(mode==='automatic'&&rule.pullReview&&this.host.reviewQueueOn?.(rule.repository))
      throw new Error('“Review new PRs” is already on for this repository. Say “stop reviewing new PRs” in that project first, then enable Automatic.')
    if(mode==='automatic' && this.projectLimits(rule.projectId).version!==version)throw new Error('Limits changed. Try again.')
    if(mode==='automatic'&&sessionAction(rule)&&this.scope(rule)!==rule.scopeKey)
      throw new Error('Project settings changed. Edit and save this rule before enabling it.')
    const {exhaustedOnUpgrade:_notice,...updated}=current
    this.saveRule({...updated,held:false,mode,revision:randomUUID(),seen:Object.fromEntries(events.map(e=>[e.key,e.version])),activatedAt:this.activation(asked,rule.pullReview),health:mode})
    if(mode!=='automatic')this.host.interrupt(rule.projectId,rule.id)
  }
  /**
   * Deletes a rule and its previews. What it started stays: sessions and tasks are not touched, and the record of which
   * events were handled is kept, so no other rule starts the same event again.
   */
  async remove(id:string):Promise<void>{
    if(this.discovering||this.dispatchingRules.has(id))throw new Error('Automation is checking sources; try again shortly')
    const rule=this.rules().find(r=>r.id===id);if(!rule)throw new Error('Unknown rule')
    if(this.previews().some(p=>p.ruleId===id&&p.state==='launching'))throw new Error('This rule is starting a session; delete it when that has finished')
    this.host.interrupt(rule.projectId,rule.id)
    this.db.exec('BEGIN IMMEDIATE')
    try{
      for(const preview of this.previews().filter(p=>p.ruleId===id))this.nextLaunch.delete(preview.id)
      this.db.prepare('DELETE FROM previews WHERE rule=?').run(id)
      this.db.prepare('DELETE FROM observations WHERE rule=?').run(id)
      this.db.prepare('DELETE FROM rules WHERE id=?').run(id)
      this.db.exec('COMMIT')
    }catch(error){this.db.exec('ROLLBACK');throw error}
    this.next.delete(id);this.sourceFailures.delete(id);this.assignmentPauses.delete(id)
    this.host.changed()
  }
  async startPreview(id:string):Promise<void>{
    const preview=this.previews().find(p=>p.id===id),rule=preview?this.rules().find(r=>r.id===preview.ruleId):null
    if(!preview||!rule||preview.state!=='preview'||rule.revision!==preview.revision||rule.mode==='off')throw new Error('This preview is stale; wait for current evidence')
    if(this.pollingRules.has(rule.id)||this.dispatchingRules.has(rule.id))throw new Error('This rule is checking its source or starting a session. Try again shortly.')
    this.dispatchingRules.add(rule.id)
    try{await this.dispatch(rule,preview,true)}finally{this.dispatchingRules.delete(rule.id)}
  }
  private scope(rule:AutomationRule):string|null {return this.host.scopeKey(rule.projectId,rule.delivery,rule.pullReview,rule.scopeKey)}
  /** Whether a rule set to Automatic reviews this repository's new pull requests. The chat queue then leaves them alone. */
  reviewsNewPulls(repository:string):boolean {
    return this.rules().some(rule=>rule.pullReview&&rule.mode==='automatic'&&rule.repository===repository.toLowerCase())
  }
  private permitted(rule:AutomationRule,manual=false):boolean {
    if(this.stopped||this.failed)return false
    const current=this.rules().find(r=>r.id===rule.id)
    return !rule.held&&!this.stopped&&!this.failed&&!this.paused(rule.projectId)&&this.scope(rule)===rule.scopeKey&&current?.revision===rule.revision&&(manual?current.mode!=='off':current.mode==='automatic')
  }
  private pauseGuard(rule:AutomationRule):()=>boolean {
    const pause=this.assignmentPauses.get(rule.id)
    return ()=>this.assignmentPauses.get(rule.id)===pause
  }
  async tick():Promise<void>{
    if(this.stopped||this.discovering||this.failed)return
    this.discovering=true
    const launches:Promise<void>[]=[]
    try {
      const epoch=this.pauseEpoch
      const allowed=(project:string)=>!this.stopped&&!this.failed&&epoch===this.pauseEpoch&&!this.paused(project)
      await this.workers.poll(this.now(),allowed)
      if(this.stopped||this.failed)return
      await this.host.closeCompleted?.(allowed)
      if(this.stopped||this.failed)return
      const check=async(rule:AutomationRule)=>{
        if(this.stopped||this.failed||rule.mode==='off'||this.paused(rule.projectId))return
        const uninterrupted=this.pauseGuard(rule)
        this.pollingRules.add(rule.id)
        try {
          if(Math.max(this.next.get(rule.id)??0,this.sourceFailures.get(rule.id)?.retryAt??0)<=this.now()){
            // Ask for assignment events on the first poll after Resume, even for a previously settled issue.
            const reuse=!rule.held&&this.next.has(rule.id)&&!this.sourceFailures.has(rule.id)
            this.next.set(rule.id,this.now()+120000)
            const asked=this.now()
            const events=await this.read(rule,{reuse}).catch(()=>null)
            if(this.stopped||this.failed||!events||!uninterrupted())return
            const current=this.rules().find(r=>r.id===rule.id)
            if(current?.revision!==rule.revision||current.mode==='off'||this.paused(rule.projectId))return
            const health=this.sourceFailures.get(rule.id)?.health??(current.exhaustedOnUpgrade ? EXHAUSTED_NOTICE : current.mode)
            if(current.held){
              // Older versions already erased the observations of held assignment rules. Rebuild them once without replay.
              this.saveRule({...current,held:false,health:current.template==='assigned-issue'?health:current.mode,
                revision:randomUUID(),seen:Object.fromEntries(events.map(e=>[e.key,e.version])),activatedAt:this.activation(asked,rule.pullReview)})
              return
            }
            const changed=sessionAction(current)&&this.scope(current)!==current.scopeKey
            this.collect(current,events,changed?'Project settings changed. Edit and save the rule.':health)
          }
        }finally{this.pollingRules.delete(rule.id)}
        if(this.stopped||this.failed||rule.mode!=='automatic'||rule.held||this.dispatchingRules.has(rule.id)||this.backingOff(rule.id))return
        const pass=this.dispatchPending(rule,uninterrupted)
        // A pass can fail while discovery is still awaiting another rule.
        void pass.catch(()=>this.fail())
        launches.push(pass)
      }
      const rules=this.rules()
      const native=async()=>{for(const rule of rules)if(!rule.owner&&!this.stopped)await check(rule)}
      await Promise.all([native(),...rules.filter(rule=>rule.owner).map(check)])
    }finally{this.discovering=false}
    // Direct callers wait for their own starts. Later ticks never queue behind them.
    await Promise.all(launches)
  }
  private async dispatchPending(rule:AutomationRule,uninterrupted:()=>boolean):Promise<void>{
    this.dispatchingRules.add(rule.id)
    try{
      // A refusal can leave a row eligible. Visit it once and leave new arrivals for the next pass.
      const pending=this.previews().filter(p=>p.ruleId===rule.id&&p.revision===rule.revision&&p.state==='preview'&&!p.reviewRequired&&!p.needsPerson).map(p=>p.id)
      for(const id of pending.reverse()){
        if(this.stopped||this.failed||!uninterrupted()||this.backingOff(rule.id)||!this.ready(rule.projectId))return
        if((this.nextLaunch.get(id)??0)>this.now())continue
        const latest=this.rules().find(r=>r.id===rule.id)
        if(latest?.revision!==rule.revision)return
        const preview=this.pendingPreview(latest,id)
        if(preview)await this.dispatch(latest,preview)
      }
    }finally{this.dispatchingRules.delete(rule.id)}
  }
  private backingOff(id:string):boolean {
    return (this.sourceFailures.get(id)?.retryAt??0)>this.now()
  }
  private pendingPreview(rule:AutomationRule,id:string,manual=false):AutomationPreview|undefined {
    const row=this.db.prepare('SELECT value FROM previews WHERE id=?').get(id)
    if(!row)return
    const preview=this.previewValue(row.value as string)
    if(preview.ruleId===rule.id&&preview.revision===rule.revision&&preview.state==='preview'
      &&(manual||(!preview.reviewRequired&&!preview.needsPerson)))return preview
  }
  private ready(projectId:string,own?:PendingStart):boolean {
    // The host counts a launch only after preflight. Its slots and our starts can overlap.
    if(!this.host.ready(projectId))return false
    const pending=[...this.starting].filter(s=>s!==own&&s.projectId===projectId).length
    return !pending||pending<this.projectLimits(projectId).limit
  }
  private fail():void {
    if(this.stopped||this.failed)return
    this.failed=true
    this.cancelTimer()
    this.host.changed()
  }
  start():void {
    if(this.timer||this.stopped||this.failed)return
    const run=()=>{void this.tick().catch(()=>this.fail())}
    this.timer=setInterval(run,10_000)
    this.timer.unref()
    run()
  }
  private cancelTimer():void {if(this.timer)clearInterval(this.timer);this.timer=null}
  stop():void{this.stopped=true;this.cancelTimer()}
  close():void{this.stop();this.db.close()}
  private makePreview(rule:AutomationRule,event:AutomationEvent,reviewRequired?:AutomationPreview['reviewRequired']):AutomationPreview {
    const id=randomUUID()
    return {
      id,ruleId:rule.id,revision:rule.revision,key:event.key,
      ...(rule.delivery?{delivery:rule.delivery}:{}),
      ...(rule.pullReview?{pullReview:rule.pullReview}:{}),
      ...(rule.template==='assigned-issue'&&!rule.delivery?{issueDigest:investigationDigest(event)}:{}),
      ...(reviewRequired?{reviewRequired,version:replacementVersion(event,id)}:{version:event.version}),
      title:clean(event.title,120),summary:clean(`Matched ${rule.template}; allowed actor ${event.actorId}. ${event.body}`,2000),
      createdAt:this.now(),state:'preview',
    }
  }
  private atDailyLimit(rule:AutomationRule,preview:AutomationPreview,day:number,manual:boolean):boolean {
    if(rule.dailyLimit===null || startsToday(rule,day)<rule.dailyLimit) return false
    const waitUntil=(day+1)*UTC_DAY
    this.nextLaunch.set(preview.id,waitUntil)
    if(preview.waitUntil!==waitUntil)this.savePreview({...preview,waitUntil})
    if(manual)throw new Error(`This rule has started ${rule.dayLaunches} sessions today. It can start this one tomorrow.`)
    return true
  }
  private async dispatch(rule:AutomationRule,preview:AutomationPreview,manual=false):Promise<void>{
    if(!manual&&(preview.reviewRequired||preview.needsPerson))return
    if(!this.permitted(rule,manual)||!this.ready(rule.projectId)){
      if(manual)throw new Error('Check automatic work, project settings and available project slots.')
      return
    }
    if(this.atDailyLimit(rule,preview,Math.floor(this.now()/UTC_DAY),manual))return
    if(preview.waitUntil!==undefined){const {waitUntil:_waited,...rest}=preview;preview=rest}
    // A competing start may still be refunded. Keep its competitor eligible without polling it every tick.
    if([...this.starting].some(start=>start.key===preview.key)){
      if(manual)throw new Error('Another rule is starting this source. Try again when it finishes.')
      return
    }
    const starting={key:preview.key,projectId:rule.projectId,owner:rule.owner,closed:false,draft:false}
    this.starting.add(starting)
    try{await this.startChecked(rule,preview,manual,starting)}finally{this.starting.delete(starting)}
  }
  private async startChecked(rule:AutomationRule,preview:AutomationPreview,manual:boolean,starting:PendingStart):Promise<void>{
    const uninterrupted=this.pauseGuard(rule)
    const authorized=()=>uninterrupted()&&this.permitted(rule,manual)
    // What GitHub says about this one issue now. The other events of the rule do not matter for its start.
    const check={explicit:manual,...(rule.template==='assigned-issue'?{only:preview.key}:{})}
    let events:AutomationEvent[]
    try{events=await this.read(rule,check)}catch{return}
    if(!authorized()||(!manual&&this.backingOff(rule.id))||!this.ready(rule.projectId,starting))return
    // A concurrent poll may have closed this preview while we read. No await from here to reservation.
    const live=this.pendingPreview(rule,preview.id,manual)
    if(!live||live.key!==preview.key||live.version!==preview.version||starting.closed)return
    const current=(e:AutomationEvent)=>e.key===preview.key&&rule.actors.some(a=>a.id===e.actorId)
      &&(preview.reviewRequired?replacementVersion(e,preview.id):e.version)===preview.version
    const event=events.find(current)
    if(!event){this.savePreview({...preview,state:'stale'});return}
    if(event.draft||starting.draft){
      // Every waiting preview reads the source again, so a draft is asked about no more often than the source is polled.
      this.nextLaunch.set(preview.id,this.now()+DRAFT_RECHECK_MS)
      if(manual)throw new Error('This pull request is a draft. It can start when it is ready for review.')
      return
    }
    const needsReview=rule.template==='assigned-issue'&&!rule.delivery&&preview.issueDigest!==investigationDigest(event)
    // Re-read usage after the network call. UTC midnight may have passed in the meantime.
    this.db.exec('BEGIN IMMEDIATE')
    let day:number
    try{
      if(!uninterrupted()){this.db.exec('ROLLBACK');return}
      const current=this.rules().find(r=>r.id===rule.id)
      if(!current || current.revision!==rule.revision)throw new Error('Rule changed before reservation')
      day=Math.floor(this.now()/UTC_DAY)
      const count=startsToday(current,day)
      if(current.dailyLimit!==null && count>=current.dailyLimit) {
        this.db.exec('ROLLBACK')
        return
      }
      if(current.launches===Number.MAX_SAFE_INTEGER)throw new Error('Automation counter overflow')
      // One durable owner per source across all rules, revisions and restarts.
      if(this.db.prepare('SELECT source FROM owners WHERE source=?').get(event.key)){
        this.savePreview({...preview,state:'overlap'});this.db.exec('COMMIT');return
      }
      if(needsReview){
        // Publish the stale row and manual replacement together, retaining the original observation.
        this.writePreview({...preview,state:'stale'})
        if(this.historyCapacity(rule.projectId,preview.id)()){
          this.writePreview(this.makePreview(rule,event,preview.issueDigest?'changed':'legacy'))
        }else this.writeRule({...current,health:'history limit'})
      }else{
        this.db.prepare('INSERT INTO owners VALUES(?,?)').run(event.key,preview.id)
        this.writePreview({...preview,state:'launching'})
        this.writeRule({...current,launches:current.launches+1,day,dayLaunches:count+1})
      }
      this.db.exec('COMMIT')
    }catch(error){this.db.exec('ROLLBACK');throw error}
    if(needsReview){
      this.nextLaunch.delete(preview.id)
      this.host.changed()
      return
    }
    try{
      this.host.changed()
      if(this.stopped||this.failed)return
      const canLaunch=()=>!starting.closed&&!starting.draft&&authorized()
      const receipt=await this.host.launch(rule,event,canLaunch,(worktreeName,path)=>{
        if(!canLaunch())throw new Error('Automation was interrupted before recording the worktree')
        if(rule.delivery && path && WORKTREE_NAME.test(worktreeName)){
          this.workers.register(preview.id,rule,event,path)
          return
        }
        if(!rule.pullReview||!WORKTREE_NAME.test(worktreeName))throw new Error('Invalid worktree name')
        // Every later write starts from `preview`, so the name also stays when the start fails.
        preview={...preview,worktreeName}
        this.savePreview({...preview,state:'launching'})
      },async()=>{
        if(!authorized())throw new AutomationLaunchRefused('Automatic work is paused or unavailable')
        const latest=(await this.read(rule,{...check,reserved:true}).catch(()=>{throw new AutomationLaunchRefused('GitHub could not be read')})).find(current)
        if(!authorized())throw new AutomationLaunchRefused('Automatic work is paused or unavailable')
        if(!latest||starting.closed)throw new AutomationSourceClosed(rule.pullReview
          ? 'The pull request was closed while Desktop checked the project'
          : 'The source is no longer available for this rule')
        if(rule.template==='assigned-issue'&&!rule.delivery&&investigationDigest(latest)!==investigationDigest(event))
          throw new InvestigationEdited(latest)
        if(!rule.pullReview&&(latest.head!==event.head||latest.branch!==event.branch))
          throw new AutomationLaunchRefused('The default branch changed. Check the updated checkout before retrying.')
        if(latest.draft)throw new AutomationLaunchRefused('The pull request became a draft while Desktop checked the project')
      })
      if(!this.stopped)this.savePreview({...preview,...receipt,state:'started'})
    }catch(error){
      if(this.stopped)return
      if(error instanceof AutomationLaunchRefused){
        // This typed host assertion is emitted only before session/worktree creation. Refund exactly our reservation.
        this.db.exec('BEGIN IMMEDIATE')
        try{
          const owner=this.db.prepare('SELECT preview FROM owners WHERE source=?').get(preview.key) as {preview:string}|undefined
          if(owner?.preview!==preview.id)throw new Error('Launch ownership changed')
          this.db.prepare('DELETE FROM owners WHERE source=? AND preview=?').run(preview.key,preview.id)
          const current=this.rules().find(r=>r.id===rule.id)
          if(!current)throw new Error('Launch rule is missing')
          const refunded={...current,launches:Math.max(0,current.launches-1),dayLaunches:current.day===day?Math.max(0,current.dayLaunches-1):current.dayLaunches}
          this.writeRule(refunded)
          const {worktreeName:_unused,needsPerson:_earlier,...rest}=preview
          const closed=starting.closed||error instanceof AutomationSourceClosed||error instanceof InvestigationEdited
          this.writePreview({...rest,state:closed?'stale':'preview',refusal:clean(error.message,300),...(rule.pullReview&&error.needsPerson?{needsPerson:error.needsPerson}:{})})
          if(error instanceof InvestigationEdited && current.revision===rule.revision && current.mode!=='off'){
            if(this.historyCapacity(rule.projectId,preview.id)())this.writePreview(this.makePreview(rule,error.latest,'changed'))
            else this.writeRule({...refunded,health:'history limit'})
          }
          this.db.exec('COMMIT')
          if(closed)this.nextLaunch.delete(preview.id)
          else this.nextLaunch.set(preview.id,this.now()+120000)
        }catch(failure){this.db.exec('ROLLBACK');throw failure}
        this.host.changed()
      }else this.savePreview({...preview,state:'uncertain'})
    }
  }
  private sourceFailed(rule:AutomationRule,prior:SourceFailure|undefined,error:unknown):void {
    if(this.stopped||this.failed)return
    const current=this.rules().find(r=>r.id===rule.id)
    if(current?.revision!==rule.revision)return
    const health=error instanceof WorkflowSourceError||error instanceof AssignedIssueLimitError?error.message:'source unavailable'
    const failure=this.sourceFailures.get(rule.id)
    if(failure===prior){
      const count=(prior?.count??0)+1
      const retryAt=this.now()+Math.min(1800000,120000*2**Math.min(count-1,4))
      this.sourceFailures.set(rule.id,{count,retryAt,health})
    }else{
      // Concurrent discovery and revalidation report one outage. Keep the more specific explanation.
      if(!failure||failure.health!=='source unavailable'||health===failure.health)return
      this.sourceFailures.set(rule.id,{...failure,health})
    }
    this.saveRule({...current,health})
  }
  private async read(rule:AutomationRule,{explicit=false,reserved=false,...assigned}:SourceRead={}):Promise<AutomationEvent[]>{
    const prior=this.sourceFailures.get(rule.id)
    // WSL rechecks after creating the worktree. A reserved start must still verify its source,
    // without changing the poll's retry deadline or granting manual access.
    const preserveBackoff=reserved&&this.backingOff(rule.id)
    // A poll can have waited behind a PR listing that just failed, or for its source to open.
    const available=()=>!this.stopped&&!this.failed&&(reserved||explicit||this.sourceFailures.get(rule.id)===prior||!this.backingOff(rule.id))
    const list=async()=>{
      if(!available())throw new Error('Automation is unavailable')
      try{
        const source=this.host.source ? await this.host.source(rule.projectId,rule.repository,rule.owner,explicit) : undefined
        if(!available())throw new Error('Automation is unavailable')
        if(source?.owner!==rule.owner)throw new WorkflowSourceError('GitHub polling changed. Edit and save this rule to establish a new baseline.')
        return await readAutomationEvents(source?.api??this.host.api,rule.repository,rule.template,()=>this.waitingFor(rule.repository,rule.owner),{...assigned,memory:this.assignments})
      }catch(error){
        if(!preserveBackoff)this.sourceFailed(rule,prior,error)
        throw error
      }
    }
    const events=await(rule.pullReview?this.listOpen(rule.repository,rule.owner,list):list())
    // A single issue says nothing about a failed list. An older success cannot clear a newer failure.
    if(!preserveBackoff&&!this.stopped&&!this.failed&&!assigned.only&&prior&&this.sourceFailures.get(rule.id)===prior
      &&this.rules().find(r=>r.id===rule.id)?.revision===rule.revision)this.sourceFailures.delete(rule.id)
    return events
  }
  /** One reading of a repository at a time, settled before the next one asks, so none can overtake another and bring back an older state. */
  private async listOpen(repository:string,owner:string|undefined,list:()=>Promise<AutomationEvent[]>):Promise<AutomationEvent[]>{
    const source=JSON.stringify([repository,owner])
    const turn=async()=>{
      if(this.stopped||this.failed)throw new Error('Automation is unavailable')
      const events=await list()
      if(!this.stopped&&!this.failed)this.settleClosed(repository,owner,events)
      return events
    }
    const listing=(this.listings.get(source)??Promise.resolve()).then(turn,turn)
    this.listings.set(source,listing)
    try{return await listing}finally{if(this.listings.get(source)===listing)this.listings.delete(source)}
  }
  /**
   * GitHub gives the second a pull request opened, and one can open while the baseline is being read. So these rules count from
   * the second the baseline was asked for: what it lists is already known, and is not new work.
   */
  private activation(asked:number,pullReview?:PullReview):number {return pullReview?Math.floor(asked/1000)*1000:this.now()}
  /** The pull request rules at work. An Off or paused rule collects nothing, and starts from a new baseline when it is back. */
  private pullRules(repository:string,owner:string|undefined):Map<string,AutomationRule>{
    return new Map(this.rules().filter(r=>r.owner===owner&&r.pullReview&&r.repository===repository&&r.mode!=='off'&&!this.paused(r.projectId)).map(r=>[r.id,r]))
  }
  /** Every pull request of the repository that has not started yet, or is starting: what `settleClosed` looks for. */
  private waitingFor(repository:string,owner:string|undefined):string[]{
    if(this.stopped||this.failed)return []
    const rules=this.pullRules(repository,owner),prefix=`github/${repository}/pull/`
    const pending=this.db.prepare('SELECT source FROM observations WHERE rule=? AND version=?')
    const keys=[...this.previews().filter(p=>p.state==='preview'&&rules.get(p.ruleId)?.revision===p.revision).map(p=>p.key),
      ...[...rules.keys()].flatMap(rule=>(pending.all(rule,PENDING) as {source:string}[]).map(row=>row.source)),
      ...[...this.starting].filter(s=>s.owner===owner).map(s=>s.key)]
    return [...new Set(keys)].filter(key=>key.startsWith(prefix))
  }
  /**
   * The listing is every open pull request, drafts included, so one that is missing was closed before it started. Every
   * successful reading settles that at once for every rule of the repository, and remembers each new one it is the first to
   * see: whichever reading sees it closed, it does not start when it reopens.
   */
  private settleClosed(repository:string,owner:string|undefined,events:AutomationEvent[]):void {
    const open=new Set(events.map(e=>e.key))
    for(const start of this.starting)if(start.owner===owner&&start.key.startsWith(`github/${repository}/pull/`)){
      if(!open.has(start.key))start.closed=true
      start.draft=events.some(e=>e.key===start.key&&e.draft)
    }
    const rules=this.pullRules(repository,owner)
    if(!rules.size)return
    const closed=this.previews().filter(p=>p.state==='preview'&&rules.get(p.ruleId)?.revision===p.revision&&!open.has(p.key))
    const pending=this.db.prepare('SELECT source FROM observations WHERE rule=? AND version=?')
    const known=this.db.prepare('SELECT 1 FROM observations WHERE rule=? AND source=?')
    const observed=[...rules.values()].map(rule=>{
      const waiting=pending.all(rule.id,PENDING) as {source:string}[]
      const seen:Record<string,string>=Object.fromEntries(waiting.filter(row=>!open.has(row.source)).map(row=>[row.source,CLOSED]))
      for(const e of events)if(e.at>=rule.activatedAt&&rule.actors.some(a=>a.id===e.actorId)&&!known.get(rule.id,e.key))seen[e.key]=PENDING
      return [rule.id,seen] as const
    }).filter(([,seen])=>Object.keys(seen).length)
    if(!closed.length&&!observed.length)return
    this.db.exec('BEGIN IMMEDIATE')
    try{
      for(const p of closed)this.writePreview({...p,state:'stale'})
      for(const [id,seen] of observed)this.observe(id,seen)
      this.db.exec('COMMIT')
    }catch(error){this.db.exec('ROLLBACK');throw error}
    for(const p of closed)this.nextLaunch.delete(p.id)
  }
  private collect(rule:AutomationRule,events:AutomationEvent[],health:string):void {
    const previous=this.db.prepare('SELECT version FROM observations WHERE rule=? AND source=?')
    const seen=(key:string)=>{
      const row=previous.get(rule.id,key) as {version:string}|undefined
      return row?.version===PENDING?undefined:row
    }
    const observed:Record<string,string>={}
    const hasPreview=this.db.prepare('SELECT id FROM previews WHERE rule=? AND revision=? AND source=? AND version=?')
    let reserveSpace:(()=>boolean)|undefined
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const event of events) {
        if(event.draft)continue
        const prior=seen(event.key)
        if (prior?.version===event.version || prior?.version===CLOSED) continue
        // A changed version of a known source can also predate migration.
        const eligible=rule.upgradeCutoff!==undefined ? event.at>=rule.upgradeCutoff : prior || event.at>=rule.activatedAt
        if (eligible && rule.actors.some(a=>a.id===event.actorId)
            && !hasPreview.get(rule.id,rule.revision,event.key,event.version)) {
          reserveSpace??=this.historyCapacity(rule.projectId)
          if (!reserveSpace()) {health='history limit';break}
          this.writePreview(this.makePreview(rule,event))
        }
        observed[event.key]=event.version
      }
      this.observe(rule.id,observed)
      this.writeRule({...rule,health})
      this.db.exec('COMMIT')
    } catch(error) {this.db.exec('ROLLBACK');throw error}
    this.host.changed()
  }

  // Limit only the visible history. Never evict unresolved or still actionable work.
  private historyCapacity(projectId:string,keepId?:string):()=>boolean {
    const rules=new Map(this.rules().filter(r=>r.projectId===projectId).map(r=>[r.id,r]))
    const rows=this.previews().filter(p=>rules.has(p.ruleId))
    let size=rows.length
    const removable=rows.filter(p=>{
      const rule=rules.get(p.ruleId)!
      return p.id!==keepId && p.state!=='launching' && p.state!=='uncertain' &&
        (p.state!=='preview'||rule.revision!==p.revision||rule.mode==='off')
    }).reverse()
    const remove=this.db.prepare('DELETE FROM previews WHERE id=?')
    const drop=(p:AutomationPreview)=>{remove.run(p.id);this.nextLaunch.delete(p.id);size--}
    const expired=this.now()-30*UTC_DAY
    const candidates:AutomationPreview[]=[]
    for (const row of removable) {
      if (row.createdAt<expired) drop(row)
      else candidates.push(row)
    }
    candidates.sort((a,b)=>Number(b.state==='stale')-Number(a.state==='stale'))
    return ()=>{
      if (size>=1000) {
        const oldest=candidates.shift()
        if (!oldest) return false
        drop(oldest)
      }
      size++
      return true
    }
  }

  private saveRule(rule:AutomationRule):void {
    const old=this.db.prepare('SELECT value FROM rules WHERE id=?').get(rule.id) as {value:string}|undefined
    if(!old || this.ruleValue(old.value).revision!==rule.revision) {
      this.db.exec('BEGIN IMMEDIATE')
      try {
        this.db.prepare('DELETE FROM observations WHERE rule=?').run(rule.id)
        this.observe(rule.id,rule.seen)
        // Every new revision has its own baseline. Resuming an assignment rule keeps its revision.
        const {upgradeCutoff:_cutoff,...fresh}=rule
        this.writeRule({...fresh,seen:{}})
        this.db.exec('COMMIT')
      } catch(error) {this.db.exec('ROLLBACK');throw error}
      this.next.delete(rule.id);this.sourceFailures.delete(rule.id)
    } else this.writeRule(rule)
    this.host.changed()
  }
  private writeRule(rule:AutomationRule):void {
    this.db.prepare('INSERT OR REPLACE INTO rules VALUES(?,?)').run(rule.id,JSON.stringify(rule))
  }
  private writePreview(p:AutomationPreview):void {
    this.db.prepare('INSERT INTO previews VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(p.id,p.ruleId,p.revision,p.key,p.version,JSON.stringify(p))
  }
  private savePreview(p:AutomationPreview):void {this.writePreview(p);this.host.changed()}
  private ruleValue(value:string):AutomationRule {
    const r=JSON.parse(value) as AutomationRule
    if(r?.delivery!==undefined)r.delivery=storedDelivery(r.delivery)
    if(!r||(r.template==='opened-pr')!==(r.pullReview!==undefined)||(r.pullReview!==undefined&&!validPullReview(r.pullReview))||(r.delivery!==undefined&&r.template!=='assigned-issue')||!/^[-a-f0-9]{36}$/.test(r.id)||!/^[-a-f0-9]{36}$/.test(r.revision)||typeof r.projectId!=='string'||!validGithubRepository(r.repository)
      ||!AUTOMATION_TEMPLATES.includes(r.template)||!['off','preview','automatic'].includes(r.mode)||!Array.isArray(r.actors)||r.actors.length>10
      ||!r.actors.every(a=>Number.isSafeInteger(a.id)&&a.id>0&&typeof a.login==='string'&&/^[a-zA-Z0-9-]+(?:\[bot\])?$/.test(a.login)&&a.kind===automationActorKind(r.template))
      ||typeof r.scopeKey!=='string'||!/^[a-f0-9]{64}$/.test(r.scopeKey)||!r.seen||Object.keys(r.seen).length>1000||!Object.entries(r.seen).every(([k,v])=>k.startsWith('github/')&&k.length<=300&&/^[a-f0-9]{64}$/.test(v))
      || (r.owner!==undefined&&!/^[a-f0-9]{64}$/.test(r.owner)) || (r.held!==undefined&&typeof r.held!=='boolean')
      || (r.upgradeCutoff!==undefined&&!Number.isFinite(r.upgradeCutoff)) || (r.exhaustedOnUpgrade!==undefined&&r.exhaustedOnUpgrade!==true)
      ||!Number.isFinite(r.activatedAt)||typeof r.health!=='string'||r.health.length>100||!validDailyLimit(r.dailyLimit)||!Number.isSafeInteger(r.launches)||r.launches<0||!Number.isSafeInteger(r.day)||!Number.isSafeInteger(r.dayLaunches)||r.dayLaunches<0||r.dayLaunches>r.launches)throw new Error('Invalid automation record')
    return r
  }
  private previewValue(value:string):AutomationPreview {
    const p=JSON.parse(value) as AutomationPreview
    if(p?.delivery!==undefined)p.delivery=storedDelivery(p.delivery)
    if(!p
      ||(p.pullReview!==undefined&&(!!p.delivery||!validPullReview(p.pullReview)))
      ||(p.worktreeName!==undefined&&(!p.pullReview||typeof p.worktreeName!=='string'||!WORKTREE_NAME.test(p.worktreeName)))
      ||(p.needsPerson!==undefined&&(!p.pullReview||!['start','rule'].includes(p.needsPerson)))
      ||(p.issueDigest!==undefined&&(typeof p.issueDigest!=='string'||!/^[a-f0-9]{64}$/.test(p.issueDigest)))
      ||(p.reviewRequired!==undefined&&(!p.issueDigest||p.delivery||p.pullReview||!['changed','legacy'].includes(p.reviewRequired)))
      ||(p.deliveryBranch!==undefined&&(!p.delivery||typeof p.deliveryBranch!=='string'||!WORKTREE_NAME.test(p.deliveryBranch)))
      ||!/^[-a-f0-9]{36}$/.test(p.id)||!/^[-a-f0-9]{36}$/.test(p.ruleId)||!/^[-a-f0-9]{36}$/.test(p.revision)||typeof p.key!=='string'||!p.key.startsWith('github/')||p.key.length>300||!/^[a-f0-9]{64}$/.test(p.version)
      ||typeof p.title!=='string'||p.title!==clean(p.title,120)||typeof p.summary!=='string'||p.summary!==clean(p.summary,2000)||!Number.isFinite(p.createdAt)
      ||(p.refusal!==undefined&&(typeof p.refusal!=='string'||p.refusal!==clean(p.refusal,300)))
      ||(p.waitUntil!==undefined&&!Number.isSafeInteger(p.waitUntil))
      ||!['preview','launching','started','uncertain','stale','overlap','limit'].includes(p.state))throw new Error('Invalid preview record')
    return p
  }
}
