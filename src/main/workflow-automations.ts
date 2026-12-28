import { CheckoutFailure, validCheckoutDiagnostic, type CheckoutDiagnostic } from './checkout-failure.js'
import { IssueAttempts, launchFailure, type IssueAttempt, type IssueCheckpoint } from './issue-launch-attempts.js'
import { inspectAttempts, inspectGithub, issueNameMatches, issueTarget, type IssueEvidence, type IssueInspection, type IssueTarget } from './issue-launch-inspection.js'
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
  constructor(message:string,readonly needsPerson?:'start'|'rule',readonly checkoutFailure?:CheckoutDiagnostic){super(message)}
}
/** Refused because what the rule was about to work on is gone. It is refunded like any refusal, and never tried again. */
export class AutomationSourceClosed extends AutomationLaunchRefused {}
/** Only a temporary shortage of seats can be retried on a capacity notification. */
export class ReviewerCapacityRefused extends AutomationLaunchRefused {
  constructor(seats:number,reason?:string){super(reason??`Waiting for ${seats} hidden reviewer slot${seats===1?'':'s'} for this issue delivery.`)}
}
export interface DeliveryReviewers {
  available():number
  /** Each group has to fit one list and meeting. Separate groups can share a larger pool. */
  groupLimit():number
  refusal(seats:number):string|null
  /** An invalid workspace or reviewer list is a configuration error, not a busy pool. */
  required(projectId:string):number|string
}
function slotsForGroup(pool:DeliveryReviewers,seats:number):number {
  return seats>pool.groupLimit()?0:pool.available()
}
interface ReviewerHold {
  seats:number
  projectId:string
  check():void
  /** SQLite counts the start from reservation, and the host counts the worker from worktree creation. */
  phase:'reading'|'reserved'|'creating'|'committed'
}
class InvestigationEdited extends AutomationLaunchRefused {
  constructor(readonly latest:AutomationEvent){super('The issue changed. Review its updated text before starting.')}
}

const EXHAUSTED_NOTICE='Review this previously exhausted rule before enabling Automatic again.'
const PROJECT_UNAVAILABLE='Check automatic work, project settings and available project slots.'
export interface AutomationRule {owner?:string;held?:boolean;upgradeCutoff?:number;exhaustedOnUpgrade?:true;dailyLimit:DailyLimit;capacity?:ProjectCapacity;delivery?:IssueDelivery;pullReview?:PullReview;id:string;revision:string;projectId:string;scopeKey:string;repository:string;template:AutomationTemplate;actors:AutomationActor[];mode:'off'|'preview'|'automatic';seen:Record<string,string>;activatedAt:number;health:string;launches:number;day:number;dayLaunches:number}
export interface AutomationPreview {delivery?:IssueDelivery;deliveryBranch?:string;pullReview?:PullReview;
  checkoutFailure?: CheckoutDiagnostic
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
  reviewers?:DeliveryReviewers
  inspectIssue?(target:IssueTarget,report:IssueEvidence):Promise<void>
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
   * For issue deliveries call checkReviewers once, immediately before synchronously claiming the project slot.
   */
  launch(rule:AutomationRule,event:AutomationEvent,authorized:()=>boolean,reserve:(worktreeName:string,path?:string)=>void,
    recheck:()=>Promise<void>,checkpoint:IssueCheckpoint|undefined,checkReviewers:(()=>void)|undefined,signal:AbortSignal):Promise<{sessionId:string;taskId:string}|{deliveryBranch:string}|{worktreeName:string}>;now?:()=>number;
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
  private db:DatabaseSync;private busy=false;private stopped=false;private timer:NodeJS.Timeout|null=null
  private next=new Map<string,number>();private failures=new Map<string,number>();private now:()=>number
  private pauseEpoch=0
  /** Assignment revisions survive Resume. Only a pause covering this rule cancels its in-flight reads and launches. */
  private readonly assignmentPauses=new Map<string,number>()
  private readonly nextLaunch=new Map<string,number>()
  // Delivery setup borrows capacity only from other deliveries. Actual meetings claim their own seats later.
  private readonly reviewerHolds=new Map<string,ReviewerHold>()
  private get heldSeats():number {
    let total=0
    for(const hold of this.reviewerHolds.values())total+=hold.seats
    return total
  }
  private admittedThisTick=0
  private readonly queuedDeliveries=new Map<string,AutomationPreview>()
  // A higher list or meeting limit may unblock only a larger group. Track one reading per size.
  private readonly waitingGroups=new Map<number,number>()
  private running=false
  private wakePending=false
  /** The last reading of open pull requests that is under way or waiting, by repository. */
  private readonly listings=new Map<string,Promise<unknown>>()
  /**
   * The source being started. Its preview is no longer waiting, so nothing else notes what a reading shows meanwhile: that it
   * was closed, which stays so, or whether it is a draft, where the newest reading counts.
   */
  private starting=new Set<{rule:AutomationRule;controller:AbortController;key:string;owner:string|undefined;closed:boolean;draft:boolean}>()
  private checking=new Set<string>()
  private readonly sourceRetryAt=new Map<string,number>()
  private readonly assignments:AssignmentMemory
  private readonly attempts:IssueAttempts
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
      this.attempts=new IssueAttempts(this.db,this.now)
      if(version===1)this.upgradeRules()
      // Validate existing rules while startup can still disable only the automation store.
      for (const rule of this.rules()) this.projectLimits(rule.projectId)
      for(const preview of this.previews().filter(p=>p.state==='launching')){
        this.attempts.interrupt(preview.id)
        this.savePreview({...preview,state:'uncertain'})
      }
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
    if (this.busy || this.stopped || this.failed) throw new Error('Automation is busy. Try again shortly.')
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
    if(paused){
      for(const start of this.starting)if(affected(start.rule))start.controller.abort()
      this.host.interrupt(projectId)
    }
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
    if(this.busy)throw new Error('Automation is checking sources; try again shortly')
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
    this.next.delete(id);this.failures.delete(id);this.sourceRetryAt.delete(id);this.assignmentPauses.delete(id)
    this.host.changed()
  }
  async startPreview(id:string):Promise<void>{
    const preview=this.previews().find(p=>p.id===id),rule=preview?this.rules().find(r=>r.id===preview.ruleId):null
    if(!preview||!rule||preview.state!=='preview'||rule.revision!==preview.revision||rule.mode==='off')throw new Error('This preview is stale; wait for current evidence')
    if(this.checking.has(rule.id))throw new Error('This rule is checking its source. Try again shortly.')
    this.checking.add(rule.id)
    try{await this.dispatch(rule,preview,true)}finally{this.checking.delete(rule.id)}
  }
  private uncertainIssue(id:string){
    const preview=this.previews().find(p=>p.id===id)
    const rule=preview&&this.rules().find(r=>r.id===preview.ruleId)
    if(!preview||!rule||preview.state!=='uncertain'||preview.pullReview||!preview.key.includes('/issue/'))
      throw new Error('This issue launch is no longer uncertain. Refresh the history.')
    return {preview,rule}
  }

  /** Return a reason, never release the owner or turn the evidence into a stale/overlap preview. */
  private retryBlocker(rule:AutomationRule,preview:AutomationPreview,attempts:IssueAttempt[],day:number):string|undefined{
    const last=attempts.at(-1)
    if(!last)return 'No verified launch reservation is available.'
    if(rule.template!=='assigned-issue'||!preview.key.startsWith('github/'+rule.repository+'/issue/')||
      Boolean(preview.delivery)!==Boolean(rule.delivery)||attempts.some(a=>a.projectId!==rule.projectId||
        a.repository!==rule.repository||a.scopeKey!==rule.scopeKey||a.owner!==(rule.owner??null)||a.viewer!==last.viewer))
      return 'The original rule, project, account or permissions changed.'
    if(!this.db.prepare('SELECT 1 FROM owners WHERE source=? AND preview=?').get(preview.key,preview.id))
      return 'The issue ownership record changed.'
    if(!this.permitted(rule,true)||!this.host.ready(rule.projectId))return 'Check the rule mode, pause, project settings and available slots.'
    if(this.sourceStarting(preview.key))return 'Another launch is in progress.'
    const count=startsToday(rule,day), charged=last.budgetDay===day
    if(last.budgetDay>day||rule.day>day||count+(charged?0:1)>rule.launches||(charged&&!count))
      return 'The original launch charge could not be verified.'
    if(rule.dailyLimit!==null&&count+(charged?0:1)>rule.dailyLimit)return 'This rule has reached its daily limit.'
  }

  private async inspect(id:string){
    const {preview,rule}=this.uncertainIssue(id)
    const uninterrupted=this.pauseGuard(rule)
    const {attempts,invalid}=this.attempts.read(id)
    const first=attempts[0],last=attempts.at(-1)
    const target=issueTarget(preview,first?.projectId??rule.projectId,first?first.owner??undefined:rule.owner,attempts)
    const limits=this.projectLimits(rule.projectId)
    const report:IssueInspection={history:[],notes:[],blockers:[],pulls:[],tabs:[],sessions:[],
      issueUrl:'https://github.com/'+target.repository+'/issues/'+target.number,legacy:!attempts.length,
      ...(target.owner?{linuxProject:target.projectId}:{})}
    inspectAttempts(report,attempts,invalid)
    if(!first&&preview.revision!==rule.revision)report.blockers.push('The rule changed and the original project cannot be verified.')
    if(attempts.some(a=>a.name&&!issueNameMatches(target.number,a.name)))
      report.blockers.push('A recorded worktree name does not match this issue.')
    const workers=this.db.prepare('SELECT path,project FROM issue_workers WHERE id=? OR (repository=? AND issue=?)')
      .all(id,target.repository,target.number)
    if(workers.length)report.blockers.push('A delivery worker was registered for this issue.')
    let event:AutomationEvent|undefined
    try{
      const source=await this.host.source?.(target.projectId,target.repository,target.owner,true)
      if(source?.owner!==target.owner)throw new Error('Account changed')
      const api=source?.api??this.host.api
      await inspectGithub(api,target,report)
      const events=await readAutomationEvents(api,target.repository,'assigned-issue',undefined,{only:target.key})
      event=events.find(e=>e.key===target.key&&rule.actors.some(a=>a.id===e.actorId)&&(!last||e.viewer===last.viewer))
      if(!event)report.blockers.push('Check the current assignment, GitHub account and allowed assigner.')
      else if(!preview.delivery&&preview.issueDigest!==investigationDigest(event))
        report.blockers.push('The investigation text changed or could not be verified.')
    }catch{report.blockers.push('Could not verify the original GitHub account and assignment.')}
    try{
      if(!this.host.inspectIssue)throw new Error('No inspection available')
      await this.host.inspectIssue({...target,workerPaths:workers.map(w=>String(w.path))},report)
    }catch{report.blockers.push('Could not verify the original project, sessions and checkout.')}
    const current=this.uncertainIssue(id).rule
    const blocked=this.retryBlocker(current,preview,attempts,Math.floor(this.now()/UTC_DAY))
    if(blocked)report.blockers.push(blocked)
    if(!uninterrupted()||rule.revision!==current.revision||limits.version!==this.projectLimits(rule.projectId).version)
      report.blockers.push('The rule or pause changed during inspection. Inspect again.')
    for(const field of ['blockers','notes','pulls','tabs','sessions'] as const)report[field]=[...new Set(report[field])]
    if(!report.blockers.length&&event&&last){
      if(last.assignment!==event.version)report.notes.push('The issue was reassigned. Retry uses the current assignment.')
      report.confirmation=createHash('sha256').update(JSON.stringify([id,last.id,rule.revision,limits.version,event.version,event.viewer])).digest('hex')
    }
    return {report,event,rule,preview,attempts,uninterrupted}
  }

  async inspectIssue(id:string):Promise<IssueInspection>{return (await this.inspect(id)).report}

  async retryIssue(id:string,confirmation:string):Promise<void>{
    const {rule,preview:original}=this.uncertainIssue(id)
    if(this.checking.has(rule.id))throw new Error('This rule is busy. Inspect again shortly.')
    this.checking.add(rule.id)
    let hold:ReviewerHold|undefined
    try{
      // Inspection alone is always available. A deliberate retry shares seats with other deliveries.
      if(original.delivery&&rule.delivery&&this.host.reviewers)hold=this.holdReviewers(this.host.reviewers,rule,original,true)
      const {report,event,preview,attempts,uninterrupted}=await this.inspect(id)
      const previous=attempts.at(-1)
      if(!event||!previous||!report.confirmation||confirmation!==report.confirmation)
        throw new Error(report.blockers[0]??'The launch or assignment changed. Inspect again.')
      const authorized=()=>uninterrupted()&&this.permitted(rule,true)
      hold?.check()
      this.db.exec('BEGIN IMMEDIATE')
      let attempt:IssueAttempt, day:number
      try{
        const current=this.uncertainIssue(id).rule
        const evidence=this.attempts.read(id)
        day=Math.floor(this.now()/UTC_DAY)
        if(!authorized()||evidence.invalid||JSON.stringify(evidence.attempts)!==JSON.stringify(attempts)||
          this.db.prepare('SELECT 1 FROM issue_workers WHERE id=? OR (repository=? AND issue=?)')
            .get(id,rule.repository,Number(preview.key.split('/').at(-1))))throw new Error('Issue launch evidence changed. Inspect again.')
        const blocked=this.retryBlocker(current,preview,attempts,day)
        if(blocked)throw new Error(blocked)
        attempt=this.attempts.begin(preview,current,event,day,previous.id)
        // The preview reports only this attempt. The issue ledger keeps the earlier evidence.
        delete preview.checkoutFailure
        this.writePreview({...preview,state:'launching'})
        if(previous.budgetDay!==day)this.writeRule({...current,day,dayLaunches:startsToday(current,day)+1})
        this.db.exec('COMMIT')
      }catch(error){this.db.exec('ROLLBACK');throw error}
      const shortage=await this.launch(rule,preview,event,day,true,authorized,attempt,previous,hold)
      if(shortage)throw shortage
    }finally{
      this.checking.delete(rule.id)
      if(hold)this.releaseReviewers(rule.id,hold)
    }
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
    if(this.stopped||this.busy||this.failed)return
    this.busy=true
    try {
      const epoch=this.pauseEpoch
      const allowed=(project:string)=>!this.stopped&&!this.failed&&epoch===this.pauseEpoch&&!this.paused(project)
      await this.workers.poll(this.now(),allowed)
      await this.host.closeCompleted?.(allowed)
      if(this.stopped||this.failed)return
      const check=async(rule:AutomationRule)=>{
        if(rule.mode==='off'||this.paused(rule.projectId)||this.checking.has(rule.id))return
        const uninterrupted=this.pauseGuard(rule)
        this.checking.add(rule.id)
        try {
          if(Math.max(this.next.get(rule.id)??0,this.sourceRetryAt.get(rule.id)??0)<=this.now()){
            // Ask for assignment events on the first poll after Resume, even for a previously settled issue.
            const reuse=!rule.held&&this.next.has(rule.id)&&!this.sourceRetryAt.has(rule.id)
            this.next.set(rule.id,this.now()+120000)
            const asked=this.now()
            const events=await this.read(rule,false,{reuse}).catch(()=>null)
            if(this.stopped||!events||!uninterrupted())return
            const current=this.rules().find(r=>r.id===rule.id)
            if(current?.revision!==rule.revision||current.mode==='off'||this.paused(rule.projectId))return
            const health=current.exhaustedOnUpgrade ? EXHAUSTED_NOTICE : current.mode
            if(current.held){
              // Older versions already erased the observations of held assignment rules. Rebuild them once without replay.
              this.saveRule({...current,held:false,health:current.template==='assigned-issue'?health:current.mode,
                revision:randomUUID(),seen:Object.fromEntries(events.map(e=>[e.key,e.version])),activatedAt:this.activation(asked,rule.pullReview)})
              return
            }
            const changed=sessionAction(current)&&this.scope(current)!==current.scopeKey
            this.collect(current,events,changed?'Project settings changed. Edit and save the rule.':health)
          }
          if(rule.mode!=='automatic'||rule.held)return
          const saved=this.db.prepare('SELECT value FROM previews WHERE id=?')
          const pending=this.previews().filter(p=>p.ruleId===rule.id&&p.revision===rule.revision&&p.state==='preview'&&!p.reviewRequired&&!p.needsPerson).reverse()
          if(rule.delivery)pending.sort((a,b)=>a.createdAt-b.createdAt)
          for(const preview of pending){
            if(this.stopped||!uninterrupted())return
            if(!this.host.ready(rule.projectId))break
            // A preceding dispatch may have pruned or closed another preview in this snapshot.
            const row=saved.get(preview.id) as {value:string}|undefined
            if(!row||(JSON.parse(row.value) as AutomationPreview).state!=='preview')continue
            // A previous start in this pass can exhaust the daily allowance without changing the revision.
            const latest=this.rules().find(r=>r.id===rule.id)
            if(latest?.revision!==rule.revision)break
            await this.dispatch(latest,preview)
          }
        }finally{
          this.checking.delete(rule.id)
          if(rule.delivery)for(const [id,p] of this.queuedDeliveries)if(p.ruleId===rule.id)this.queuedDeliveries.delete(id)
        }
      }
      const rules=this.rules()
      // Preserve native/WSL parallelism. A fast rule must not take seats needed by an older
      // queued delivery whose rule has not reached dispatch yet. Break age ties by insertion order.
      if(this.host.reviewers&&rules.some(r=>r.delivery)){
        const automatic=new Map(rules.filter(r=>r.delivery&&r.mode==='automatic'&&!r.held&&!this.checking.has(r.id)).map(r=>[r.id,r.revision]))
        const waiting=this.previews().reverse().filter(p=>p.delivery&&p.state==='preview'&&automatic.get(p.ruleId)===p.revision)
        for(const p of waiting.sort((a,b)=>a.createdAt-b.createdAt))this.queuedDeliveries.set(p.id,p)
      }
      const native=async()=>{for(const rule of rules)if(!rule.owner&&!this.stopped)await check(rule)}
      await Promise.all([native(),...rules.filter(rule=>rule.owner).map(check)])
    }finally{
      this.queuedDeliveries.clear()
      this.admittedThisTick=0
      this.busy=false
    }
  }
  start():void {
    if(this.running||this.stopped||this.failed)return
    this.running=true
    void this.run()
  }
  private schedule(delay:number):void {
    if(this.timer)clearTimeout(this.timer)
    this.timer=setTimeout(()=>{void this.run()},delay)
    this.timer.unref()
  }
  private async run():Promise<void>{
    this.timer=null
    this.wakePending=false
    this.waitingGroups.clear()
    try{await this.tick()}catch{if(!this.stopped){this.failed=true;this.host.changed()}}
    if(!this.stopped&&!this.failed)this.schedule(this.wakePending?0:10000)
  }
  /** Broadcasts also fire on unrelated UI activity. Only a real increase or an unused hold can wake work. */
  reviewerCapacityChanged():void {this.wakeForReviewers(false)}
  private wakeForReviewers(releasedHold:boolean):void {
    if(!this.running||this.stopped||this.failed||this.wakePending||!this.waitingGroups.size||!this.host.reviewers)return
    const pool=this.host.reviewers,limit=pool.groupLimit(),free=pool.available()
    const held=this.heldSeats+this.admittedThisTick
    for(const [seats,previous] of this.waitingGroups){
      const available=seats>limit?0:free
      this.waitingGroups.set(seats,available)
      if(available-held<seats||(!releasedHold&&available<=previous))continue
      // Broadcasts can run inside a database transaction. Never enter the scheduler inline.
      this.wakePending=true
      if(this.timer)this.schedule(0)
      return
    }
  }
  stop():void{
    this.stopped=true
    this.wakePending=false
    for(const start of this.starting)start.controller.abort()
    if(this.timer)clearTimeout(this.timer)
  }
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
  private sourceStarting(key:string):boolean {
    for(const start of this.starting)if(start.key===key)return true
    return false
  }
  private freeDeliveryWorkers(projectId:string):number {
    let slots=this.projectLimits(projectId).limit-(this.host.capacity?.(projectId).active??0)
    for(const hold of this.reviewerHolds.values()){
      if(hold.projectId===projectId&&(hold.phase==='reading'||hold.phase==='reserved'))slots--
    }
    return slots
  }
  private fitsInTurn(project:string,preview:AutomationPreview,seats:number,free:number,pool:DeliveryReviewers):boolean {
    if(this.reviewerHolds.size&&this.freeDeliveryWorkers(project)<=0)return false
    if(!this.queuedDeliveries.size)return true
    const now=this.now(),day=Math.floor(now/UTC_DAY),groupLimit=pool.groupLimit()
    // Many waiting previews may share one rule. Check its live settings and budget once.
    const rules=this.rules()
    const demands=new Map<string,{projectId:string;seats:number;remaining:number}>()
    const projectSlots=new Map<string,number>()
    for(const older of this.queuedDeliveries.values()){
      if(older.id===preview.id||older.createdAt>preview.createdAt)break
      if(older.ruleId===preview.ruleId||(this.nextLaunch.get(older.id)??0)>now||(this.sourceRetryAt.get(older.ruleId)??0)>now)continue
      if(this.sourceStarting(older.key))continue
      let demand=demands.get(older.ruleId)
      if(!demand){
        const rule=rules.find(r=>r.id===older.ruleId)
        if(!rule||rule.revision!==older.revision)continue
        const required=this.permitted(rule)&&this.host.ready(rule.projectId)
          ?pool.required(rule.projectId):undefined
        // A rule can have only one dispatch in progress. Its initial GitHub read precedes the durable charge.
        const reading=this.reviewerHolds.get(rule.id)?.phase==='reading'
        demand={projectId:rule.projectId,seats:typeof required==='number'?required:Infinity,
          remaining:rule.dailyLimit!==null?rule.dailyLimit-startsToday(rule,day)-(reading?1:0):Infinity}
        demands.set(older.ruleId,demand)
      }
      if(demand.remaining<=0||demand.seats>free||demand.seats>groupLimit)continue
      // Project concurrency is shared by all its rules, independently of their daily limits.
      const {projectId}=demand
      const slots=projectSlots.get(projectId)??this.freeDeliveryWorkers(projectId)
      if(slots<=0)continue
      projectSlots.set(projectId,slots-1)
      demand.remaining--
      free-=demand.seats
      if(free<seats||(projectId===project&&slots===1))return false
    }
    return true
  }
  private holdReviewers(pool:DeliveryReviewers,rule:AutomationRule,preview:AutomationPreview,manual:boolean):ReviewerHold {
    const seats=pool.required(rule.projectId)
    if(typeof seats==='string')throw new AutomationLaunchRefused(seats)
    // Record the pool itself before broadcasting the refusal. Finishing a successful
    // setup removes its temporary hold without making any new reviewer slots available.
    const check=(own:number)=>{
      const available=slotsForGroup(pool,seats)
      const free=available-this.heldSeats+own-this.admittedThisTick
      if(free>=seats)return free
      if(rule.mode==='automatic')this.waitingGroups.set(seats,available)
      throw new ReviewerCapacityRefused(seats,pool.refusal(seats)??undefined)
    }
    const free=check(0)
    if(!manual&&!this.fitsInTurn(rule.projectId,preview,seats,free,pool)){
      this.waitingGroups.set(seats,slotsForGroup(pool,seats))
      throw new ReviewerCapacityRefused(seats,'Waiting for an older issue delivery to take its turn.')
    }
    const hold:ReviewerHold={seats,projectId:rule.projectId,phase:'reading',check:()=>{
      if(pool.required(rule.projectId)!==seats)throw new AutomationLaunchRefused('Reviewer settings changed. Try again.')
      // Our group is already included in heldSeats. Never charge it twice.
      check(seats)
    }}
    this.reviewerHolds.set(rule.id,hold)
    return hold
  }
  private releaseReviewers(ruleId:string,hold:ReviewerHold):void {
    this.reviewerHolds.delete(ruleId)
    if(hold.phase==='committed'){
      if(this.busy)this.admittedThisTick+=hold.seats
    }else{
      // The older preview may have gone stale or been cancelled before spending its turn.
      this.wakeForReviewers(true)
    }
  }
  private async dispatch(rule:AutomationRule,preview:AutomationPreview,manual=false):Promise<void>{
    if(!manual&&preview.reviewRequired)return
    const uninterrupted=this.pauseGuard(rule)
    const authorized=()=>uninterrupted()&&this.permitted(rule,manual)
    if(!authorized()||!this.host.ready(rule.projectId)){
      if(manual)throw new Error(PROJECT_UNAVAILABLE)
      return
    }
    if(!manual&&(this.sourceRetryAt.get(rule.id)??0)>this.now())return
    if(!manual&&(this.nextLaunch.get(preview.id)??0)>this.now())return
    // A competing launch may refund its claim. Wait for that release without holding a second group.
    if(!manual&&rule.delivery&&this.host.reviewers&&this.sourceStarting(preview.key)){
      const seats=this.host.reviewers.required(rule.projectId)
      if(typeof seats==='number')this.waitingGroups.set(seats,slotsForGroup(this.host.reviewers,seats))
      return
    }
    if(this.atDailyLimit(rule,preview,Math.floor(this.now()/UTC_DAY),manual))return
    const clearedLimit=preview.waitUntil!==undefined
    if(clearedLimit){const {waitUntil:_waited,...rest}=preview;preview=rest}
    let hold:ReviewerHold|undefined
    let shortage:ReviewerCapacityRefused|void=undefined
    try{
      if(rule.delivery&&this.host.reviewers)hold=this.holdReviewers(this.host.reviewers,rule,preview,manual)
      this.queuedDeliveries.delete(preview.id)
      shortage=await this.startEligible(rule,preview,manual,uninterrupted,authorized,hold)
    }catch(error){
      if(!(error instanceof AutomationLaunchRefused)||!rule.delivery)throw error
      if(this.stopped)return
      const refusal=clean(error.message,300)
      if(clearedLimit||preview.refusal!==refusal)this.savePreview({...preview,refusal})
      if(error instanceof ReviewerCapacityRefused)shortage=error
      else this.nextLaunch.set(preview.id,this.now()+120000)
    }finally{
      this.queuedDeliveries.delete(preview.id)
      if(hold)this.releaseReviewers(rule.id,hold)
    }
    if(shortage&&manual)throw shortage
  }
  private async startEligible(rule:AutomationRule,preview:AutomationPreview,manual:boolean,uninterrupted:()=>boolean,authorized:()=>boolean,hold?:ReviewerHold):Promise<ReviewerCapacityRefused|void>{
    if(hold&&preview.refusal!==undefined){const {refusal:_reason,...rest}=preview;preview=rest}
    // What GitHub says about this one issue now. The other events of the rule do not matter for its start.
    const alone=rule.template==='assigned-issue'?{only:preview.key}:{}
    let events:AutomationEvent[]
    try{events=await this.read(rule,manual,alone)}catch{return}
    if(!authorized())return
    if(hold&&!this.host.ready(rule.projectId)){
      if(manual)throw new Error(PROJECT_UNAVAILABLE)
      return
    }
    const current=(e:AutomationEvent)=>e.key===preview.key&&rule.actors.some(a=>a.id===e.actorId)
      &&(preview.reviewRequired?replacementVersion(e,preview.id):e.version)===preview.version
    const event=events.find(current)
    // Saving another rule may have read the repository meanwhile, and seen this one closed.
    if(rule.pullReview&&this.previews().find(p=>p.id===preview.id)?.state!=='preview')return
    if(!event){this.savePreview({...preview,state:'stale'});return}
    if(event.draft){
      // Every waiting preview reads the source again, so a draft is asked about no more often than the source is polled.
      this.nextLaunch.set(preview.id,this.now()+DRAFT_RECHECK_MS)
      if(manual)throw new Error('This pull request is a draft. It can start when it is ready for review.')
      return
    }
    // A competing launch may still refund its reservation. Leave this preview eligible
    // until the owner either commits (including an uncertain start) or releases it.
    if(this.sourceStarting(event.key)){
      if(manual)throw new Error('Another rule is starting this source. Try again when it finishes.')
      return
    }
    const needsReview=rule.template==='assigned-issue'&&!rule.delivery&&preview.issueDigest!==investigationDigest(event)
    hold?.check()
    // Re-read usage after the network call. UTC midnight may have passed in the meantime.
    this.db.exec('BEGIN IMMEDIATE')
    let day:number,attempt:IssueAttempt|undefined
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
        if(rule.template==='assigned-issue')attempt=this.attempts.begin(preview,rule,event,day)
        this.writeRule({...current,launches:current.launches+1,day,dayLaunches:count+1})
      }
      this.db.exec('COMMIT')
    }catch(error){this.db.exec('ROLLBACK');throw error}
    if(needsReview){
      this.nextLaunch.delete(preview.id)
      this.host.changed()
      return
    }
    return this.launch(rule,preview,event,day,manual,authorized,attempt,undefined,hold)
  }

  private async launch(rule:AutomationRule,preview:AutomationPreview,event:AutomationEvent,day:number,manual:boolean,
    authorized:()=>boolean,attempt:IssueAttempt|undefined,previous:IssueAttempt|undefined,hold:ReviewerHold|undefined):Promise<ReviewerCapacityRefused|void>{
    if(hold)hold.phase='reserved'
    const starting={rule,controller:new AbortController(),key:preview.key,owner:rule.owner,closed:false,draft:false}
    this.starting.add(starting)
    try{
      this.host.changed()
      const receipt=await this.host.launch(rule,event,()=>!starting.closed&&!starting.draft&&authorized(),(worktreeName,path)=>{
        if(rule.delivery && path && WORKTREE_NAME.test(worktreeName)){
          this.workers.register(preview.id,rule,event,path)
          return
        }
        if(!rule.pullReview||!WORKTREE_NAME.test(worktreeName))throw new Error('Invalid worktree name')
        // Every later write starts from `preview`, so the name also stays when the start fails.
        preview={...preview,worktreeName}
        this.savePreview({...preview,state:'launching'})
      },async()=>{
        const alone=rule.template==='assigned-issue'?{only:event.key}:{}
        const latest=(await this.read(rule,manual,alone).catch(()=>{throw new AutomationLaunchRefused('GitHub could not be read')}))
          .find(e=>e.key===event.key&&e.version===event.version&&e.actorId===event.actorId&&e.viewer===event.viewer)
        if(!latest||starting.closed)throw new AutomationSourceClosed(rule.pullReview
          ? 'The pull request was closed while Desktop checked the project'
          : 'The source is no longer available for this rule')
        if(rule.template==='assigned-issue'&&!rule.delivery&&investigationDigest(latest)!==investigationDigest(event))
          throw new InvestigationEdited(latest)
        if(!rule.pullReview&&(latest.head!==event.head||latest.branch!==event.branch))
          throw new AutomationLaunchRefused('The default branch changed. Check the updated checkout before retrying.')
        if(latest.draft)throw new AutomationLaunchRefused('The pull request became a draft while Desktop checked the project')
      },attempt?this.attempts.checkpoint(attempt):undefined,hold?()=>{
        hold.check()
        hold.phase='creating'
      }:undefined,starting.controller.signal)
      if(hold)hold.phase='committed'
      if(!this.stopped)this.savePreview({...preview,...receipt,state:'started'})
    }catch(error){
      if(this.stopped)return
      const refused=error instanceof AutomationLaunchRefused&&(!attempt||attempt.stage==='preflight')
      if(!previous&&refused){
        // This typed host assertion is emitted only before session/worktree creation. Refund exactly our reservation.
        this.db.exec('BEGIN IMMEDIATE')
        try{
          const owner=this.db.prepare('SELECT preview FROM owners WHERE source=?').get(preview.key) as {preview:string}|undefined
          if(owner?.preview!==preview.id)throw new Error('Launch ownership changed')
          this.db.prepare('DELETE FROM owners WHERE source=? AND preview=?').run(preview.key,preview.id)
          const current=this.rules().find(r=>r.id===rule.id)
          if(!current)throw new Error('Launch rule is missing')
          if(attempt)this.attempts.discard(attempt)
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
          else if(!(error instanceof ReviewerCapacityRefused))this.nextLaunch.set(preview.id,this.now()+120000)
        }catch(failure){this.db.exec('ROLLBACK');throw failure}
        this.host.changed()
        if(error instanceof ReviewerCapacityRefused&&!starting.closed)return error
      }else{
        if(hold&&!refused)hold.phase='committed'
        // A retry keeps the reservation even when preflight refused it before creating anything.
        const diagnostic=error instanceof CheckoutFailure?error.diagnostic
          :error instanceof AutomationLaunchRefused?error.checkoutFailure:undefined
        if(validCheckoutDiagnostic(diagnostic))preview={...preview,checkoutFailure:diagnostic}
        if(attempt){
          try{
            if(previous&&refused&&error instanceof ReviewerCapacityRefused){
              this.refuseRetryForCapacity(preview,attempt,previous)
              this.host.changed()
              return error
            }
            this.attempts.fail(attempt,launchFailure(attempt,error,error instanceof AutomationLaunchRefused))
          }
          catch{
            // A missing outcome is itself a permanent retry blocker. Still preserve the owning preview.
            this.savePreview({...preview,state:'uncertain'})
            throw new Error('Could not save the issue launch result')
          }
        }
        this.savePreview({...preview,state:'uncertain'})
      }
    }finally{this.starting.delete(starting)}
  }
  /** A seat race before checkout can undo only this retry's new daily charge. Keep the owner and history. */
  private refuseRetryForCapacity(preview:AutomationPreview,attempt:IssueAttempt,previous:IssueAttempt):void {
    this.db.exec('BEGIN IMMEDIATE')
    try{
      if(!this.db.prepare('SELECT 1 FROM owners WHERE source=? AND preview=?').get(preview.key,preview.id))
        throw new Error('Launch ownership changed')
      if(previous.budgetDay!==attempt.budgetDay){
        const current=this.rules().find(r=>r.id===preview.ruleId)
        if(!current||current.day!==attempt.budgetDay||!current.dayLaunches)throw new Error('Launch budget changed')
        this.writeRule({...current,dayLaunches:current.dayLaunches-1})
      }
      this.attempts.refuseRetryForCapacity(attempt,previous)
      this.writePreview({...preview,state:'uncertain'})
      this.db.exec('COMMIT')
    }catch(error){this.db.exec('ROLLBACK');throw error}
  }
  private async read(rule:AutomationRule,explicit=false,assigned:AssignedIssueRead={}):Promise<AutomationEvent[]>{
    const events=await(rule.pullReview?this.listOpen(rule.repository,rule.owner,()=>this.readSource(rule,explicit,assigned)):this.readSource(rule,explicit,assigned))
    if(!this.stopped&&this.rules().find(r=>r.id===rule.id)?.revision===rule.revision){this.failures.delete(rule.id);this.sourceRetryAt.delete(rule.id)}
    return events
  }
  /** One reading of a repository at a time, settled before the next one asks, so none can overtake another and bring back an older state. */
  private async listOpen(repository:string,owner:string|undefined,list:()=>Promise<AutomationEvent[]>):Promise<AutomationEvent[]>{
    const source=JSON.stringify([repository,owner])
    const turn=async()=>{
      const events=await list()
      if(!this.stopped)this.settleClosed(repository,owner,events)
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
      // Stop outstanding Git work. Eligibility still follows the most recent draft state.
      if(start.closed||start.draft)start.controller.abort()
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
  private async readSource(rule:AutomationRule, explicit:boolean,assigned:AssignedIssueRead):Promise<AutomationEvent[]>{
    try{
      const source=this.host.source ? await this.host.source(rule.projectId,rule.repository,rule.owner,explicit) : undefined
      if(source?.owner!==rule.owner)throw new WorkflowSourceError('GitHub polling changed. Edit and save this rule to establish a new baseline.')
      return await readAutomationEvents(source?.api??this.host.api,rule.repository,rule.template,()=>this.waitingFor(rule.repository,rule.owner),{...assigned,memory:this.assignments})
    }
    catch(error){
      if(!this.stopped){
        const current=this.rules().find(r=>r.id===rule.id)
        // Failure is evidence about this observation, never authority to restore a captured rule revision.
        if(current?.revision===rule.revision){
          const failures=(this.failures.get(rule.id)??0)+1;this.failures.set(rule.id,failures)
          this.sourceRetryAt.set(rule.id,this.now()+Math.min(1800000,120000*2**Math.min(failures-1,4)))
          this.saveRule({...current,health:error instanceof WorkflowSourceError||error instanceof AssignedIssueLimitError?error.message:'source unavailable'})
        }
      }
      throw error
    }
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
      for(const start of this.starting)if(start.rule.id===rule.id)start.controller.abort()
      this.next.delete(rule.id);this.failures.delete(rule.id);this.sourceRetryAt.delete(rule.id)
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
    // An unreadable optional diagnostic must never lose the owning preview or block recovery.
    if(p?.checkoutFailure!==undefined&&(p.state!=='uncertain'||!validCheckoutDiagnostic(p.checkoutFailure)))delete p.checkoutFailure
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
