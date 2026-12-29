import { checkAutomationRecords, checkAutomationSchema, pauseValue } from './automation-store-validation.js'
import { automationSchedule, DEFAULT_AUTOMATION_SCHEDULE, type AutomationSchedule } from './automation-schedule.js'
import { GithubPollBudget } from './workflow-followups.js'
import { CheckoutFailure, validCheckoutDiagnostic, type CheckoutDiagnostic } from './checkout-failure.js'
import { IssueAttempts, launchFailure, type IssueAttempt, type IssueCheckpoint } from './issue-launch-attempts.js'
import { inspectAttempts, inspectGithub, issueNameMatches, issueTarget, type IssueEvidence, type IssueInspection, type IssueTarget } from './issue-launch-inspection.js'
import { WorkflowSourceError, type OpenSource } from './wsl-workflow-source.js'
import { DeliveryCheckUnavailable, deliveryOutcome, IssueDeliveryWorkers, type CompletedDelivery, type DeliveryOutcome, type LiveDelivery } from './issue-delivery-workers.js'
import { DEFAULT_CONCURRENCY, DEFAULT_DAILY_LIMIT, UTC_DAY, increasedLimit, startsToday, validConcurrency, validDailyLimit, type DailyLimit, type ProjectCapacity } from './automation-limits.js'
import { automationStatus, pendingInOrder, requiresPerson, type AutomationRuleView, type LaunchDelay, type ProjectBlock, type ReviewerPoolUsage } from './automation-status.js'
import { validDelivery, validPullReview, type IssueDelivery, type PullReview } from './automation-delivery.js'
import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import { redactDiagnosticText } from './desktop-diagnostics.js'
import { GithubReadFailed, validGithubRepository, type GithubApi } from './workflow-github.js'
import { AUTOMATION_TEMPLATES,AssignmentMemory,AssignmentScan,automationActorKind,investigationDigest,readAutomationEvents,replacementVersion,resolveAutomationActors,type AssignedIssueRead,type AutomationActor,type AutomationEvent,type AutomationTemplate,type UnreadBaseline } from './workflow-automation-source.js'
/** Only the host may assert that it refused before creating a session, checkout or submitting input. */
export class AutomationLaunchRefused extends Error {
  /**
   * `needsPerson` stops automatic retries, because only the person can fix it: `start` when Start then works, `rule` when the
   * fix is in the rule or its project settings, which gives the rule a new revision and leaves this preview behind.
   */
  constructor(message:string,readonly needsPerson?:'start'|'rule',readonly checkoutFailure?:CheckoutDiagnostic,
    /** The project is fine and another CLI may start there, so Auto goes on to the next one. */
    readonly cliOnly=false){super(message)}
}
/** A project worker or tab filled during preflight. Its release can wake dispatch. */
export class ProjectCapacityRefused extends AutomationLaunchRefused {}
/** Refused because what the rule was about to work on is gone. It is refunded like any refusal, and never tried again. */
export class AutomationSourceClosed extends AutomationLaunchRefused {}
/** Only a temporary shortage of seats can be retried on a capacity notification. */
export class ReviewerCapacityRefused extends AutomationLaunchRefused {
  constructor(seats:number,reason?:string){super(reason??`Waiting for ${seats} hidden reviewer slot${seats===1?'':'s'} for this issue delivery.`)}
}
export interface DeliveryReviewers {
  usage?():ReviewerPoolUsage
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
  pass:DeliveryPass|undefined
  seats:number
  projectId:string
  check():void
  /** SQLite counts the start from reservation, and the host counts the worker from worktree creation. */
  phase:'reading'|'reserved'|'creating'|'committed'
}
class DraftRefused extends AutomationLaunchRefused {}
class SourceReadRefused extends AutomationLaunchRefused {}
class InvestigationEdited extends AutomationLaunchRefused {
  constructor(readonly latest:AutomationEvent){super('The issue changed. Review its updated text before starting.')}
}

const EXHAUSTED_NOTICE='Review this previously exhausted rule before enabling Automatic again.'
const PROJECT_UNAVAILABLE='Check automatic work, project settings and available project slots.'
export interface AutomationRule {
  /** A lower bound in the live view only. */
  nextCheckAt?:number
  /** Last successful full discovery in the current revision. */
  lastPollAt?:number
  owner?:string;held?:boolean;upgradeCutoff?:number;exhaustedOnUpgrade?:true;dailyLimit:DailyLimit;capacity?:ProjectCapacity;delivery?:IssueDelivery;pullReview?:PullReview;id:string;revision:string;projectId:string;scopeKey:string;repository:string;template:AutomationTemplate;actors:AutomationActor[];mode:'off'|'preview'|'automatic';seen:Record<string,string>;activatedAt:number;health:string;launches:number;day:number;dayLaunches:number}
export interface AutomationPreview {delivery?:IssueDelivery;deliveryBranch?:string;pullReview?:PullReview;
  /** A lower bound in the live view only. */
  nextRetryAt?:number
  /** Capacity messages describe a past pool or tab count. Other refusals can still require manual action. */
  refusalKind?:'capacity'|'launch'
  checkoutFailure?: CheckoutDiagnostic
  deliveryOutcome?:DeliveryOutcome
  /** The worktree of a pull request review, saved before it is made, so an interrupted start still names it. */
  worktreeName?:string
  /** Which CLI Auto started, and why. */
  autoChoice?:string
  /** Refused for something only the person can fix. Nothing retries it until they select Start. */
  needsPerson?:'start'|'rule';id:string;ruleId:string;revision:string;key:string;version:string;title:string;summary:string;createdAt:number;state:'preview'|'launching'|'started'|'uncertain'|'stale'|'overlap'|'limit';refusal?:string;sessionId?:string;taskId?:string;
  issueDigest?:string
  /** A replacement always requires an explicit start, including after refusal or restart. */
  reviewRequired?:'changed'|'legacy'
  /** The rule had used its starts for the day: this one waits until then, and its evidence is read again before it starts. */
  waitUntil?:number}
export interface AutomationHost {api:GithubApi;changed():void;interrupt(projectId?:string,ruleId?:string):void;ready(projectId:string):boolean; capacity?(projectId:string):{active:number;tabLimit:number};
  schedule?:AutomationSchedule
  budget?:GithubPollBudget
  tabRefusal?(projectId:string):string|undefined
  projectBlock?(projectId:string):ProjectBlock|undefined
  reviewers?:DeliveryReviewers
  inspectIssue?(target:IssueTarget,report:IssueEvidence):Promise<void>
  deliveries?():LiveDelivery[]
  deliveryStarted?(name:string,queued:number,worker:number):void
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
    recheck:()=>Promise<void>,checkpoint:IssueCheckpoint|undefined,checkReviewers:(()=>void)|undefined,signal:AbortSignal):Promise<({sessionId:string;taskId:string}|{deliveryBranch:string}|{worktreeName:string})&{autoChoice?:string}>;now?:()=>number;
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
interface Retry {count:number;retryAt:number}
interface SourceFailure extends Retry {health:string}
type Maintenance = 'Delivery checks' | 'Session cleanup'
type FailureScope = 'Automation storage' | 'Launch ownership' | 'Reviewer capacity' | 'Rule discovery' | 'Session launch' | 'Scheduler'
export interface AutomationPolling {
  lastPoll: number|null
  stopped?: FailureScope
  reason?: string
  retries: {scope:Maintenance|'Worker release'|'GitHub source';ruleId?:string;retryAt:number;lastPoll:number|null}[]
  pauseSaved?: boolean
}
function retryAfter(now:number,prior?:Retry):Retry {
  const count=(prior?.count??0)+1
  return {count,retryAt:now+Math.min(1_800_000,120_000*2**Math.min(count-1,4))}
}
class LaunchOwnershipError extends Error {}
function sqliteError(error:unknown):boolean {
  return error instanceof Error && 'code' in error && String(error.code).startsWith('ERR_SQLITE')
}
function stopReason(scope:FailureScope,error:unknown):string {
  if(scope==='Launch ownership')return 'The saved launch reservation no longer matches its preview.'
  if(scope!=='Automation storage')return 'An unexpected error interrupted the scheduler.'
  // SQLite extended result codes retain the primary result in the low byte.
  const code=error instanceof Error&&'errcode' in error&&typeof error.errcode==='number'?error.errcode&255:0
  switch(code){
    case 5:case 6:return 'The automation database is busy or locked.'
    case 8:return 'The automation database is read-only.'
    case 11:case 26:return 'The automation database appears damaged.'
    case 13:return 'The disk is full.'
    default:return 'Desktop could not read, verify or save automation records.'
  }
}
type LaunchWait = {kind:'daily';until:number} | {kind:'draft'|'retry';since:number}
interface SourceRead extends AssignedIssueRead {
  /** User-requested mode and Resume baselines can read during cooldown without starting a stopped distribution. */
  baseline?:boolean
  explicit?:boolean
  reserved?:boolean
}
class ReadInterrupted extends Error {}
/** A failure that may lie in the issue being read, not in the connection, the account or a request limit. */
const aboutIssue=(error:unknown):boolean=>!(error instanceof ReadInterrupted||error instanceof WorkflowSourceError&&!error.single
  ||error instanceof GithubReadFailed&&(error.rateLimited||error.status===401))
interface PendingStart {id:string;key:string;rule:AutomationRule;controller?:AbortController;owner:string|undefined;manual:boolean;closed:boolean;draft:boolean}
interface DeliveryPass {queued:Map<string,AutomationPreview>;admitted:number;yielded:Set<string>}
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
  private readonly pollStarted=new Map<string,number>()
  private readonly now:()=>number
  private readonly budget:GithubPollBudget
  private preferences:AutomationSchedule
  private readonly waitingProjects=new Set<string>()
  private pauseEpoch=0
  /** Assignment revisions survive Resume. Only a pause covering this rule cancels its in-flight reads and launches. */
  private readonly assignmentPauses=new Map<string,number>()
  private readonly nextLaunch=new Map<string,LaunchWait>()
  private readonly observedScopes=new Map<string,{revision:string;key:string|null}>()
  private started=false
  private refresh:NodeJS.Immediate|undefined
  private statusDeadline=Infinity
  private cooldown=0
  // Delivery setup borrows capacity only from other deliveries. Actual meetings claim their own seats later.
  private readonly reviewerHolds=new Map<string,ReviewerHold>()
  private occupiedSeats(pass=this.deliveryPass):number {
    // A newer tick can reuse a completed group's seats. Rechecking an older hold must
    // respect both the live pool and its original pass without adding those seats twice.
    let live=0, inPass=pass?.admitted??0
    for(const hold of this.reviewerHolds.values()){
      live+=hold.seats
      if(pass===this.deliveryPass||hold.pass===pass)inPass+=hold.seats
    }
    return Math.max(live,inPass)
  }
  private deliveryPass:DeliveryPass|undefined
  // A higher list or meeting limit may unblock only a larger group. Track one reading per size.
  private readonly waitingGroups=new Map<number,number>()
  private wakePending=false
  /** The last reading of open pull requests that is under way or waiting, by repository. */
  private readonly listings=new Map<string,Promise<unknown>>()
  /**
   * Count a start from revalidation through launch. Once reserved, its preview is no longer waiting, so track
   * any closure and the latest draft state here while a launch is in flight.
   */
  private readonly starting=new Set<PendingStart>()
  private readonly pollingRules=new Set<string>()
  // A manual retry's inspection excludes other starts but may still be invalidated by an edit or deletion.
  private readonly dispatchingRules=new Map<string,'inspecting'|'starting'>()
  private readonly sourceFailures=new Map<string,SourceFailure>()
  private readonly assignments:AssignmentMemory
  /** How far each assignment rule has read its list. It belongs to one revision and is not saved. */
  private readonly scans=new Map<string,AssignmentScan>()
  private readonly attempts:IssueAttempts
  readonly workers:IssueDeliveryWorkers
  private checkedVersion:number
  private opening=true
  private failure?:{stopped:FailureScope;reason:string}
  private readonly maintenanceFailures=new Map<Maintenance,Retry>()
  private readonly lastPoll=new Map<string,number>()
  private latestPoll:number|null=null
  private pauseSaved=false
  get failed():boolean {return !!this.failure}

  /** Safe to read even when SQLite is inaccessible. Never include the exception, path or source payload. */
  polling():AutomationPolling {
    return {
      lastPoll:this.latestPoll,
      ...(this.failure && {...this.failure,pauseSaved:this.pauseSaved}),
      retries:this.failed?[]:[
        ...[...this.sourceFailures.keys()].map(ruleId=>({
          scope:'GitHub source' as const,ruleId,retryAt:this.sourceDeadline(ruleId),lastPoll:this.lastPoll.get(ruleId)??null,
        })),
        ...(this.workers.releaseRetryAt===undefined?[]:[{
          scope:'Worker release' as const,retryAt:this.workers.releaseRetryAt,lastPoll:this.latestPoll,
        }]),
        ...[...this.maintenanceFailures].map(([scope,{retryAt}])=>({scope,retryAt,lastPoll:this.latestPoll})),
      ],
    }
  }

  constructor(path:string,private host:AutomationHost){
    this.now=host.now??Date.now
    this.preferences=automationSchedule(host.schedule??DEFAULT_AUTOMATION_SCHEDULE)
    this.budget=host.budget??new GithubPollBudget(this.now)
    this.assignments=new AssignmentMemory(host.elapsed);this.db=new DatabaseSync(path)
    try{
      this.db.exec('PRAGMA journal_mode=WAL;PRAGMA synchronous=FULL;BEGIN IMMEDIATE')
      const version=checkAutomationSchema(this.db)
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
      const rules=new Set(this.rules().map(rule=>rule.id))
      const previews=this.previews()
      if(previews.some(p=>!rules.has(p.ruleId)))throw new Error('Unknown automation rule')
      for(const row of this.db.prepare('SELECT project FROM project_limits').all()){
        if(typeof row.project!=='string'||!row.project||row.project.length>200)throw new Error('Invalid automation project')
        this.projectLimits(row.project)
      }
      checkAutomationRecords(this.db)
      for(const preview of previews.filter(p=>p.state==='launching')){
        this.attempts.interrupt(preview.id)
        this.writePreview({...preview,state:'uncertain'})
      }
      this.checkedVersion=this.dataVersion()
      this.db.exec('COMMIT')
      this.opening=false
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
    return this.storage(()=>this.readLimits(projectId))
  }
  private readLimits(projectId:string):{limit:number;version:string} {
    const row=this.db.prepare('SELECT concurrency,version FROM project_limits WHERE project=?').get(projectId)
    if (!row) return {limit:DEFAULT_CONCURRENCY,version:''}
    if (!validConcurrency(row.concurrency) || typeof row.version!=='string' || !/^[-a-f0-9]{36}$/.test(row.version))
      throw new Error('Invalid project concurrency settings')
    return {limit:row.concurrency,version:row.version}
  }

  setSchedule(values:AutomationSchedule):void {
    const previous=this.preferences
    this.preferences=automationSchedule(values)
    if(previous.automationDiscoverySeconds!==this.preferences.automationDiscoverySeconds ||
       previous.automationRetrySeconds!==this.preferences.automationRetrySeconds){
      // Recompute any displayed deadlines from the original attempt times.
      this.statusDeadline=0
      this.refreshStatus()
      this.wake()
    }
  }

  private checkRuleLimit():void {
    const limit=this.preferences.automationRuleLimit
    if(this.rules().length>=limit)throw new Error(`Automation rule limit reached (${limit}). Change it in Settings → Automation & Review.`)
  }

  private sourceDeadline(id:string):number {
    return Math.max(this.sourceFailures.get(id)?.retryAt??0,this.budget.limited()?this.budget.limitedUntil:0)
  }
  private discoveryDeadline(id:string):number {
    const start=this.pollStarted.get(id)
    return Math.max(start===undefined?0:start+this.preferences.automationDiscoverySeconds*1000,this.sourceDeadline(id))
  }
  private launchDeadline(id:string):number {
    const wait=this.nextLaunch.get(id)
    if(!wait)return 0
    if(wait.kind==='daily')return wait.until
    return wait.since+(wait.kind==='draft'
      ? Math.max(DRAFT_RECHECK_MS,this.preferences.automationDiscoverySeconds*1000)
      : this.preferences.automationRetrySeconds*1000)
  }

  snapshot():{rules:AutomationRuleView[];previews:AutomationPreview[]} {
    const history=this.viewHistory()
    const rules=this.views(history)
    return {rules,previews:this.previewViews(rules,history)}
  }

  // Preview history and the rule panel must agree even when an event overrides a timed wait.
  previewViews(rules:AutomationRuleView[],history=this.viewHistory()):AutomationPreview[] {
    const retry=new Map<string,number>()
    for(const rule of rules)for(const item of rule.status?.queue??[]){
      if(item.retryAt!==undefined)retry.set(item.id,item.retryAt)
    }
    return history.map(p=>{
      const nextRetryAt=retry.get(p.id)
      return nextRetryAt===undefined?p:{...p,nextRetryAt}
    })
  }

  private launchDelay(id:string):LaunchDelay|undefined {
    const wait=this.nextLaunch.get(id)
    if(!wait)return
    return {at:this.launchDeadline(id),cause:wait.kind==='retry'?'refused':wait.kind}
  }

  views(previews=this.viewHistory()):AutomationRuleView[] {
    const rules=this.rules()
    if(!rules.length)return []
    const now=this.now(),paused=this.paused()
    const history=new Map<string,AutomationPreview[]>()
    for(const p of previews){
      const rows=history.get(p.ruleId)
      if(rows)rows.push(p)
      else history.set(p.ruleId,[p])
    }
    const starts=[...this.starting]
    const starting=new Set(starts.map(s=>s.id)),startingSources=new Set(starts.map(s=>s.key))
    const pool=rules.some(r=>r.delivery)?this.host.reviewers?.usage?.():undefined
    const occupiedSeats=this.occupiedSeats()
    const cooldown=this.budget.limited()?this.budget.limitedUntil:0
    return rules.map(rule=>{
      const {projectId}=rule
      const capacity={...this.projectLimits(projectId),...(this.host.capacity?.(projectId)??{active:0,tabLimit:0})}
      const pollBlock=rule.mode==='off'?'off':this.failed?'failed':this.stopped?'stopped':
        paused?'paused':this.projectPaused(projectId)?'project-paused':!this.started?'startup':undefined
      const required=rule.delivery&&pool?this.host.reviewers?.required(projectId):undefined
      const reviewers=rule.delivery&&pool?{...pool,needed:typeof required==='number'?required:null}:undefined
      // A rule's own launch is reported separately and never competes with itself.
      const ownHold=this.reviewerHolds.get(rule.id)
      const observed=this.observedScopes.get(rule.id)
      const due=this.discoveryDeadline(rule.id)
      const active=!this.stopped&&!this.failed&&rule.mode!=='off'&&!this.paused(projectId)
      const deliveryPreflights=[...this.reviewerHolds.values()].filter(h=>h!==ownHold&&h.projectId===projectId&&
        (h.phase==='reading'||h.phase==='reserved')).length
      const status=automationStatus(rule,capacity,{
        now,history:history.get(rule.id)??[],pollBlock,reviewers,deliveryPreflights,
        occupiedSeats:occupiedSeats-(ownHold?.seats??0),
        starting,startingSources,yielded:this.deliveryPass?.yielded,projectStarting:starts.filter(s=>s.rule.id!==rule.id&&s.rule.projectId===projectId).length,
        projectBlock:this.host.projectBlock?.(projectId),scope:observed?.revision===rule.revision?observed.key:rule.scopeKey,
        failure:this.sourceFailures.get(rule.id),nextPoll:due,cooldown,delayFor:id=>this.launchDelay(id),
      })
      const scan=rule.mode==='off'?undefined:this.scans.get(rule.id)?.progress
      return {...rule,...(active&&due>0?{nextCheckAt:due}:{}),...(scan?{scan}:{}),capacity,status}
    })
  }

  // A broadcast can update one worker while thousands of history records stay unchanged.
  // Reuse only identical, already validated JSON for display. Never use this cache to launch.
  private viewCache=new Map<string,AutomationPreview>()
  private viewHistory():AutomationPreview[] {
    const cache=new Map<string,AutomationPreview>()
    const views=this.storage(()=>this.readPreviews({cache})).map(preview=>({...preview}))
    this.viewCache=cache
    return views
  }

  // An edit does not rotate the evidence revision. The project version protects
  // every editor and activation prompt sharing these slots from stale writes.
  setLimits(id:string, revision:string, version:string, daily:unknown, concurrency:unknown, confirmed:unknown):void {
    if (!validDailyLimit(daily) || !validConcurrency(concurrency) || typeof confirmed!=='boolean')
      throw new Error('Invalid automation limits')
    if (this.pollingRules.has(id) || this.dispatchingRules.get(id)==='starting' || this.stopped || this.failed) throw new Error('Automation is busy. Try again shortly.')
    const rule=this.rules().find(r=>r.id===id)
    if (!rule || revision!==rule.revision) throw new Error('Rule changed. Review the limits again.')
    const current=this.projectLimits(rule.projectId)
    if (current.version!==version) throw new Error('Limits changed. Review them again.')
    if (!confirmed && (increasedLimit(rule.dailyLimit,daily) || concurrency>current.limit))
      throw new Error('Confirm the increase in automatic work.')
    const previews=this.previews(id).filter(p=>p.ruleId===id && p.revision===revision)
    if (previews.some(p=>p.state==='launching')) throw new Error('A session is launching. Try again shortly.')
    this.storage(()=>this.db.exec('BEGIN IMMEDIATE'))
    try {
      this.db.prepare('INSERT OR REPLACE INTO project_limits VALUES(?,?,?)').run(rule.projectId,concurrency,randomUUID())
      this.writeRule({...rule,dailyLimit:daily})
      if (daily===null || startsToday(rule,Math.floor(this.now()/UTC_DAY))<daily) {
        for (const p of previews) if (p.state==='preview' && p.waitUntil!==undefined) {
          const {waitUntil,...rest}=p
          this.writePreview(rest)
          if (this.nextLaunch.get(p.id)?.kind==='daily') this.nextLaunch.delete(p.id)
        }
      }
      this.db.exec('COMMIT')
    } catch (error) {this.rollback(error)}
    if(increasedLimit(rule.dailyLimit,daily)||concurrency>current.limit)this.wake()
    this.changed()
  }

  rules():AutomationRule[]{return this.storage(()=>this.readRules())}
  private readRules():AutomationRule[]{
    return this.db.prepare('SELECT id,value FROM rules ORDER BY rowid').all().map(row=>{
      const rule=this.ruleValue(row.value as string)
      if(rule.id!==row.id)throw new Error('Invalid rule identity')
      return rule
    })
  }
  previews(ruleId?:string):AutomationPreview[]{return this.storage(()=>this.readPreviews({ruleId}))}
  private waitingPreviews(ruleId?:string):AutomationPreview[]{
    return this.storage(()=>this.readPreviews({ruleId,waiting:true}))
  }
  private readPreviews({id,ruleId,waiting,cache}:{
    id?:string;ruleId?:string|undefined;waiting?:boolean;cache?:Map<string,AutomationPreview>
  }):AutomationPreview[]{
    const query=`SELECT p.*,w.outcome,o.preview AS owner FROM previews p
      LEFT JOIN issue_workers w ON w.id=p.id LEFT JOIN owners o ON o.source=p.source`
    const filters:string[]=[],args:string[]=[]
    if(id!==undefined){filters.push('p.id=?');args.push(id)}
    if(ruleId!==undefined){filters.push('p.rule=?');args.push(ruleId)}
    if(waiting)filters.push("json_extract(p.value,'$.state')='preview'")
    const where=filters.length?' WHERE '+filters.join(' AND '):''
    const rows=this.db.prepare(query+where+' ORDER BY p.rowid DESC').all(...args)
    return rows.map(row=>{
      const value=row.value as string
      const preview=(cache&&this.viewCache.get(value))??this.previewValue(value)
      if(cache&&cache.size<5000)cache.set(value,preview)
      if(preview.id!==row.id||preview.ruleId!==row.rule||preview.revision!==row.revision||preview.key!==row.source||preview.version!==row.version)
        throw new Error('Invalid preview identity')
      const owned=['launching','started','uncertain'].includes(preview.state)
      if(owned!==(row.owner===preview.id))throw new LaunchOwnershipError('Launch ownership changed')
      const outcome=deliveryOutcome(row.outcome)
      return outcome ? {...preview,deliveryOutcome:outcome} : preview
    })
  }
  paused(projectId?:string):boolean {
    const ids=projectId?['all',`project/${projectId}`]:['all']
    return ids.some(id=>this.switchPaused(id))
  }
  projectPaused(projectId:string):boolean {return this.switchPaused(`project/${projectId}`)}
  private switchPaused(id:string):boolean {
    return this.storage(()=>pauseValue(this.db.prepare('SELECT value FROM switches WHERE id=?').get(id)?.value))
  }
  async setPaused(paused:boolean,projectId?:string):Promise<void>{
    if(typeof paused!=='boolean'||(projectId!==undefined&&(typeof projectId!=='string'||!projectId||projectId.length>200)))throw new Error('Invalid pause control')
    if(this.stopped||!paused)this.ensureActive()
    if(this.failed){
      // A protective pause can remove authority for the next restart. Never claim
      // success for a write in an unfinished transaction or a damaged store.
      try{
        if(this.db.isTransaction)throw new Error()
        this.db.prepare('INSERT OR REPLACE INTO switches VALUES(?,?)').run(projectId?`project/${projectId}`:'all','paused')
        if(!this.switchPaused(projectId?`project/${projectId}`:'all'))throw new Error()
      }catch{throw new Error('Could not save the pause. Polling remains stopped in this session.')}
      if(!projectId)this.pauseSaved=true
      this.changed()
      return
    }
    const epoch=++this.pauseEpoch
    const resuming=!paused&&(projectId?this.projectPaused(projectId):this.paused())
    const affected=(rule:AutomationRule)=>rule.mode!=='off'&&(!projectId||rule.projectId===projectId)
    // Only CI and PR rules start fresh. Assignment observations and pending previews belong to the existing revision.
    if(!paused)await Promise.all(this.rules().filter(r=>affected(r)&&r.template!=='assigned-issue').map(async rule=>{
      const asked=this.now()
      const events=await this.read(rule,{baseline:true}).catch(error=>{
        if(this.failed||(!rule.owner && !(error instanceof WorkflowSourceError)))throw error
        return null
      })
      this.ensureActive()
      const current=this.rules().find(r=>r.id===rule.id)
      if(epoch!==this.pauseEpoch||current?.revision!==rule.revision)throw new Error('Pause or rule changed while resuming; try again')
      if(!events){this.saveRule({...current,revision:randomUUID(),held:true});return}
      this.saveRule({...current,held:false,revision:randomUUID(),seen:Object.fromEntries(events.map(e=>[e.key,e.version])),activatedAt:this.activation(asked,rule.pullReview)})
    }))
    this.ensureActive()
    if(epoch!==this.pauseEpoch)throw new Error('Pause changed while resuming; try again')
    try{this.db.prepare('INSERT OR REPLACE INTO switches VALUES(?,?)').run(projectId?`project/${projectId}`:'all',paused?'paused':'running')}
    catch(error){this.storeUnavailable(error);throw new Error('Could not save the automation pause. Polling stopped.')}
    if(paused||resuming){
      for(const rule of this.rules()){
        if(rule.template!=='assigned-issue'||!affected(rule))continue
        if(paused)this.assignmentPauses.set(rule.id,epoch)
        // Make the first poll due, without lifting a source or launch retry delay.
        else if(!this.paused(rule.projectId))this.pollStarted.delete(rule.id)
      }
    }
    if(paused){
      for(const start of this.starting)if(affected(start.rule))start.controller?.abort()
      this.host.interrupt(projectId)
    }
    this.changed()
  }
  async configure(projectId:string,repository:string,template:AutomationTemplate,names:string[],id?:string,delivery?:IssueDelivery,pullReview?:PullReview):Promise<void>{
    this.ensureActive()
    if(delivery!==undefined&&(template!=='assigned-issue'||!validDelivery(delivery)))throw new Error('Invalid issue delivery settings')
    if((template==='opened-pr')!==(pullReview!==undefined)||(pullReview!==undefined&&!validPullReview(pullReview)))throw new Error('Invalid pull request review settings')
    if(typeof projectId!=='string'||!projectId||projectId.length>200||!validGithubRepository(repository)||!AUTOMATION_TEMPLATES.includes(template))throw new Error('Invalid automation settings')
    const previous=id?this.rules().find(r=>r.id===id):undefined
    const scopeKey=this.host.scopeKey(projectId,delivery,pullReview)
    if(!scopeKey)throw new Error(pullReview?'Select a repository project whose settings allow edits. Read-only and plan mode cannot review':'Select a supported local project first')
    if(id&&!previous)throw new Error('Unknown automation rule')
    if(!previous)this.checkRuleLimit()
    const source=await this.host.source?.(projectId,repository,undefined,true,this.budget.record)
    const api=this.counted(source?.api??this.host.api,source?.metered)
    const actors=await resolveAutomationActors(api,template,names)
    const asked=this.now(),unread:UnreadBaseline={}
    this.ensureActive()
    const events=pullReview?await this.listOpen(repository.toLowerCase(),source?.owner,()=>readAutomationEvents(api,repository,template,()=>this.storage(()=>this.waitingFor(repository.toLowerCase(),source?.owner))))
      :await readAutomationEvents(api,repository,template,undefined,{memory:this.assignments,unread})
    this.ensureActive()
    if(this.host.scopeKey(projectId,delivery,pullReview)!==scopeKey)throw new Error('Project settings changed; try again')
    const current=previous?this.rules().find(r=>r.id===id):undefined
    if(previous&&current?.revision!==previous.revision)throw new Error('Rule changed; try again')
    if(!previous)this.checkRuleLimit()
    if(previous)this.host.interrupt(previous.projectId,previous.id)
    this.saveRule({...(source?.owner?{owner:source.owner}:{}),dailyLimit:current ? current.dailyLimit : DEFAULT_DAILY_LIMIT,...(delivery?{delivery}:{}),...(pullReview?{pullReview}:{}),id:previous?.id??randomUUID(),revision:randomUUID(),projectId,scopeKey,repository:repository.toLowerCase(),template,actors,mode:'preview',
      seen:Object.fromEntries(events.map(e=>[e.key,e.version])),activatedAt:this.activation(asked,pullReview,unread),health:'preview',launches:current?.launches??0,day:current?.day??Math.floor(this.now()/86400000),dayLaunches:current?.dayLaunches??0})
  }
  async setMode(id:string,mode:AutomationRule['mode'],expectedRevision?:string,version='',confirmed=false):Promise<void>{
    this.ensureActive()
    if(!['off','preview','automatic'].includes(mode))throw new Error('Invalid rule mode')
    const rule=this.rules().find(r=>r.id===id);if(!rule)throw new Error('Unknown rule')
    if((expectedRevision!==undefined||sessionAction(rule)&&mode==='automatic')&&expectedRevision!==rule.revision)
      throw new Error('Rule changed. Review it again before enabling automatic work.')
    const limits=this.projectLimits(rule.projectId)
    if (mode==='automatic' && (limits.version!==version ||
        ((increasedLimit(DEFAULT_DAILY_LIMIT,rule.dailyLimit) || limits.limit>DEFAULT_CONCURRENCY) && confirmed!==true)))
      throw new Error('Review and confirm the current limits before enabling Automatic.')
    if(mode==='automatic'&&rule.pullReview)await this.host.loadReviewQueue?.()
    const asked=this.now(),unread:UnreadBaseline={}
    const events=mode==='off'?[]:await this.read(rule,{baseline:true,unread})
    this.ensureActive()
    const current=this.rules().find(r=>r.id===id)
    if(current?.revision!==rule.revision)throw new Error('Rule changed; try again')
    // Nothing is awaited between this and the save, so the queue cannot turn on in between.
    if(mode==='automatic'&&rule.pullReview&&this.host.reviewQueueOn?.(rule.repository))
      throw new Error('“Review new PRs” is already on for this repository. Say “stop reviewing new PRs” in that project first, then enable Automatic.')
    if(mode==='automatic' && this.projectLimits(rule.projectId).version!==version)throw new Error('Limits changed. Try again.')
    if(mode==='automatic'&&sessionAction(rule)&&this.scope(rule)!==rule.scopeKey)
      throw new Error('Project settings changed. Edit and save this rule before enabling it.')
    const {exhaustedOnUpgrade:_notice,...updated}=current
    this.saveRule({...updated,held:false,mode,revision:randomUUID(),seen:Object.fromEntries(events.map(e=>[e.key,e.version])),activatedAt:this.activation(asked,rule.pullReview,unread),health:mode})
    if(mode!=='automatic')this.host.interrupt(rule.projectId,rule.id)
  }
  /**
   * Deletes a rule and its previews. What it started stays: sessions and tasks are not touched, and the record of which
   * events were handled is kept, so no other rule starts the same event again.
   */
  async remove(id:string):Promise<void>{
    this.ensureActive()
    if(this.pollingRules.has(id)||this.dispatchingRules.get(id)==='starting')throw new Error('Automation is checking sources; try again shortly')
    const rule=this.rules().find(r=>r.id===id);if(!rule)throw new Error('Unknown rule')
    if(this.previews(id).some(p=>p.ruleId===id&&p.state==='launching'))throw new Error('This rule is starting a session; delete it when that has finished')
    this.host.interrupt(rule.projectId,rule.id)
    this.storage(()=>this.db.exec('BEGIN IMMEDIATE'))
    try{
      for(const preview of this.previews(id).filter(p=>p.ruleId===id))this.nextLaunch.delete(preview.id)
      this.db.prepare('DELETE FROM previews WHERE rule=?').run(id)
      this.db.prepare('DELETE FROM observations WHERE rule=?').run(id)
      this.db.prepare('DELETE FROM rules WHERE id=?').run(id)
      this.db.exec('COMMIT')
    }catch(error){this.rollback(error)}
    this.pollStarted.delete(id);this.sourceFailures.delete(id);this.lastPoll.delete(id);this.assignmentPauses.delete(id);this.observedScopes.delete(id);this.scans.delete(id)
    this.changed()
  }
  async startPreview(id:string):Promise<void>{
    this.ensureActive()
    const preview=this.previews().find(p=>p.id===id),rule=preview?this.rules().find(r=>r.id===preview.ruleId):null
    if(!preview||!rule||preview.state!=='preview'||rule.revision!==preview.revision||rule.mode==='off')throw new Error('This preview is stale; wait for current evidence')
    if(this.pollingRules.has(rule.id)||this.dispatchingRules.has(rule.id))throw new Error('This rule is checking its source or starting a session. Try again shortly.')
    this.dispatchingRules.set(rule.id,'starting')
    try{await this.dispatch(rule,preview,true)}finally{this.dispatchingRules.delete(rule.id)}
  }
  private uncertainIssue(id:string){
    if(this.stopped||this.failed)throw new Error('Automation is unavailable')
    const preview=this.previews().find(p=>p.id===id)
    const rule=preview&&this.rules().find(r=>r.id===preview.ruleId)
    if(!preview||!rule||preview.state!=='uncertain'||preview.pullReview||!preview.key.includes('/issue/'))
      throw new Error('This issue launch is no longer uncertain. Refresh the history.')
    return {preview,rule}
  }

  /** Return a reason, never release the owner or turn the evidence into a stale/overlap preview. */
  private retryBlocker(rule:AutomationRule,preview:AutomationPreview,attempts:IssueAttempt[],day:number,own?:PendingStart):string|undefined{
    const last=attempts.at(-1)
    if(!last)return 'No verified launch reservation is available.'
    if(rule.template!=='assigned-issue'||!preview.key.startsWith('github/'+rule.repository+'/issue/')||
      Boolean(preview.delivery)!==Boolean(rule.delivery)||attempts.some(a=>a.projectId!==rule.projectId||
        a.repository!==rule.repository||a.scopeKey!==rule.scopeKey||a.owner!==(rule.owner??null)||a.viewer!==last.viewer))
      return 'The original rule, project, account or permissions changed.'
    if(!this.owns(preview))return 'The issue ownership record changed.'
    if(!this.permitted(rule,true)||!this.ready(rule.projectId,own))return 'Check the rule mode, pause, project settings and available slots.'
    if(this.sourceStarting(preview.key,own))return 'Another launch is in progress.'
    const count=startsToday(rule,day), charged=last.budgetDay===day
    if(last.budgetDay>day||rule.day>day||count+(charged?0:1)>rule.launches||(charged&&!count))
      return 'The original launch charge could not be verified.'
    if(rule.dailyLimit!==null&&count+(charged?0:1)>rule.dailyLimit)return 'This rule has reached its daily limit.'
  }

  private async inspect(id:string,own?:PendingStart){
    const {preview,rule}=this.uncertainIssue(id)
    const uninterrupted=this.pauseGuard(rule)
    const {attempts,invalid}=this.storage(()=>this.attempts.read(id))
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
    const workers=this.storage(()=>this.db.prepare('SELECT path,project FROM issue_workers WHERE id=? OR (repository=? AND issue=?)')
      .all(id,target.repository,target.number))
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
    if(this.stopped||this.failed)throw new Error('Automation is unavailable')
    try{
      if(!this.host.inspectIssue)throw new Error('No inspection available')
      await this.host.inspectIssue({...target,workerPaths:workers.map(w=>String(w.path))},report)
    }catch{report.blockers.push('Could not verify the original project, sessions and checkout.')}
    const current=this.uncertainIssue(id).rule
    const blocked=this.retryBlocker(current,preview,attempts,Math.floor(this.now()/UTC_DAY),own)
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
    const {rule,preview}=this.uncertainIssue(id)
    if(this.pollingRules.has(rule.id)||this.dispatchingRules.has(rule.id))throw new Error('This rule is busy. Inspect again shortly.')
    if(!this.ready(rule.projectId))throw new Error('Check the available project slots.')
    this.dispatchingRules.set(rule.id,'inspecting')
    const starting=this.trackStart(rule,preview,true)
    let hold:ReviewerHold|undefined
    try{
      // Inspection alone is always available. Retrying competes for seats with other deliveries.
      if(preview.delivery&&rule.delivery&&this.host.reviewers)hold=this.holdReviewers(this.host.reviewers,rule,preview,true)
      const {report,event,attempts,uninterrupted}=await this.inspect(id,starting)
      const previous=attempts.at(-1)
      if(!event||!previous||!report.confirmation||confirmation!==report.confirmation)
        throw new Error(report.blockers[0]??'The launch or assignment changed. Inspect again.')
      const authorized=()=>uninterrupted()&&this.permitted(rule,true)
      if(!authorized())throw new Error('Issue launch evidence changed. Inspect again.')
      hold?.check()
      this.storage(()=>this.db.exec('BEGIN IMMEDIATE'))
      let attempt:IssueAttempt, day:number
      try{
        const current=this.uncertainIssue(id).rule
        const evidence=this.attempts.read(id)
        day=Math.floor(this.now()/UTC_DAY)
        if(!authorized()||evidence.invalid||JSON.stringify(evidence.attempts)!==JSON.stringify(attempts)||
          this.db.prepare('SELECT 1 FROM issue_workers WHERE id=? OR (repository=? AND issue=?)')
            .get(id,rule.repository,Number(preview.key.split('/').at(-1))))throw new Error('Issue launch evidence changed. Inspect again.')
        const blocked=this.retryBlocker(current,preview,attempts,day,starting)
        if(blocked)throw new Error(blocked)
        attempt=this.attempts.begin(preview,current,event,day,previous.id)
        // The preview reports only this attempt. The issue ledger keeps the earlier evidence.
        delete preview.checkoutFailure
        this.writePreview({...preview,state:'launching'})
        if(previous.budgetDay!==day)this.writeRule({...current,day,dayLaunches:startsToday(current,day)+1})
        this.db.exec('COMMIT')
      }catch(error){this.rollback(error)}
      this.dispatchingRules.set(rule.id,'starting')
      const shortage=await this.launch(rule,preview,event,day,starting,authorized,attempt,previous,hold)
      if(shortage)throw shortage
    }finally{
      this.starting.delete(starting)
      this.dispatchingRules.delete(rule.id)
      if(hold)this.releaseReviewers(rule.id,hold)
      this.refreshStatus()
    }
  }

  // A native project check resolves the folder. Reuse only its result for display, never for permission.
  private scope(rule:AutomationRule):string|null {
    const key=this.host.scopeKey(rule.projectId,rule.delivery,rule.pullReview,rule.scopeKey)
    const prior=this.observedScopes.get(rule.id)
    const previous=prior?.revision===rule.revision?prior.key:rule.scopeKey
    this.observedScopes.set(rule.id,{revision:rule.revision,key})
    if(previous!==key)this.refreshStatus()
    return key
  }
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
    this.started=true
    // Live holds span ticks. The queue and charges for completed starts belong to one pass.
    if(this.deliveryPass?.admitted||this.deliveryPass?.yielded.size)this.refreshStatus()
    const pass:DeliveryPass={queued:new Map(),admitted:0,yielded:new Set()}
    this.deliveryPass=pass
    const launches:Promise<void>[]=[]
    try{
      this.discovering=true
      try{await this.discover(pass,launches)}catch(error){
        this.fail('Rule discovery',error)
      }finally{
        this.discovering=false
        if(this.wakePending&&this.timer)this.schedule(0)
      }
      // Direct callers wait for their own starts. Later ticks never queue behind them.
      await Promise.all(launches)
    }finally{
      if(this.deliveryPass===pass){
        this.deliveryPass=undefined
        if(pass.admitted||pass.yielded.size)this.refreshStatus()
      }
    }
  }
  private async maintain(scope:Maintenance,check:()=>Promise<void>):Promise<void>{
    const prior=this.maintenanceFailures.get(scope)
    if(prior&&this.now()<prior.retryAt)return
    const release=this.workers.releaseRetryAt
    try{
      await check()
    }catch(error){
      if(this.failed||this.stopped)return
      // Only enumeration and the optional host cleanup pass are safe to repeat. Pause reads
      // latch a storage failure at the read itself, even inside a worker's local catch.
      if(scope==='Delivery checks'&&!(error instanceof DeliveryCheckUnavailable))throw error
      this.maintenanceFailures.set(scope,retryAfter(this.now(),prior))
      this.changed()
      return
    }
    if(this.failed||this.stopped)return
    if(this.maintenanceFailures.delete(scope)||release!==this.workers.releaseRetryAt)this.changed()
  }

  private dataVersion():number {
    return (this.db.prepare('PRAGMA data_version').get() as {data_version:number}).data_version
  }
  private async discover(pass:DeliveryPass,launches:Promise<void>[]):Promise<void>{
    // Pending-only queries skip completed launches. Recheck their ownership after
    // another connection commits, even if the UI never requested a snapshot.
    this.storage(()=>{
      const version=this.dataVersion()
      if(version===this.checkedVersion)return
      this.previews()
      checkAutomationRecords(this.db)
      this.checkedVersion=version
    })
    const epoch=this.pauseEpoch
    const allowed=(project:string)=>!this.stopped&&!this.failed&&epoch===this.pauseEpoch&&!this.paused(project)
    await this.maintain('Delivery checks',()=>this.workers.poll(this.now(),allowed))
    if(this.stopped||this.failed)return
    const close=this.host.closeCompleted
    if(close)await this.maintain('Session cleanup',()=>close.call(this.host,allowed))
    if(this.stopped||this.failed)return
    const poll=async(rule:AutomationRule)=>{
      if(this.stopped||this.failed||rule.mode==='off'||this.paused(rule.projectId))return
      // Other rules can be edited or removed while this one waits for its turn.
      if(!this.storage(()=>this.db.prepare("SELECT 1 FROM rules WHERE id=? AND json_extract(value,'$.revision')=?")
        .get(rule.id,rule.revision)))return
      const uninterrupted=this.pauseGuard(rule)
      this.pollingRules.add(rule.id)
      try {
        if(this.discoveryDeadline(rule.id)<=this.now()){
          // Ask for assignment events on the first poll after Resume, even for a previously settled issue.
          const reuse=!rule.held&&this.pollStarted.has(rule.id)&&!this.sourceFailures.has(rule.id)
          const asked=this.now()
          this.pollStarted.set(rule.id,asked)
          const unread:UnreadBaseline={},scan=rule.template==='assigned-issue'&&!rule.held?this.scan(rule):undefined
          if(!reuse)scan?.distrust()
          const events=await this.read(rule,scan?{scan}:{unread}).catch(error=>{
            // Not when the reading was cut short, or failed for a reason that has nothing to do with the issue.
            if(uninterrupted()&&!this.stopped&&!this.failed&&aboutIssue(error))scan?.fail()
            return null
          })
          if(this.stopped||this.failed||!events||!uninterrupted())return
          const current=this.rules().find(r=>r.id===rule.id)
          if(current?.revision!==rule.revision||current.mode==='off'||this.paused(rule.projectId))return
          const health=this.sourceFailures.get(rule.id)?.health??(current.exhaustedOnUpgrade ? EXHAUSTED_NOTICE : current.mode)
          if(current.held){
            // Older versions already erased the observations of held assignment rules. Rebuild them once without replay.
            this.saveRule({...current,held:false,health:current.template==='assigned-issue'?health:current.mode,
              revision:randomUUID(),seen:Object.fromEntries(events.map(e=>[e.key,e.version])),activatedAt:this.activation(asked,rule.pullReview,unread)},true)
            return
          }
          const scope=this.scope(current)
          const changed=sessionAction(current)&&scope!==current.scopeKey
          this.storage(()=>this.collect(current,events,changed?'Project settings changed. Edit and save the rule.':health,scan))
        }
      }finally{this.pollingRules.delete(rule.id)}
      if(this.stopped||this.failed||rule.mode!=='automatic'||rule.held||this.dispatchingRules.has(rule.id)||this.backingOff(rule.id))return
      // Latch failures immediately, but keep waiting for every sibling. Neither Promise.all
      // may release its guard early while another rule is reading or launching.
      launches.push(this.dispatchPending(rule,uninterrupted,pass).catch(error=>this.fail('Session launch',error)))
    }
    const check=async(rule:AutomationRule)=>{
      try{await poll(rule)}catch(error){this.fail('Rule discovery',error)}
    }
    const rules=this.rules()
    // Preserve native/WSL parallelism. A fast rule must not take seats needed by an older
    // queued delivery whose rule has not reached dispatch yet. Break age ties by insertion order.
    if(this.host.reviewers&&rules.some(r=>r.delivery)){
      const automatic=new Map(rules.filter(r=>r.delivery&&r.mode==='automatic'&&!r.held&&!this.dispatchingRules.has(r.id)).map(r=>[r.id,r.revision]))
      const waiting=this.waitingPreviews().reverse().filter(p=>p.delivery&&automatic.get(p.ruleId)===p.revision)
      for(const p of waiting.sort((a,b)=>a.createdAt-b.createdAt))pass.queued.set(p.id,p)
    }
    const native=async()=>{for(const rule of rules)if(!rule.owner&&!this.stopped)await check(rule)}
    // Retain the old upper bound on simultaneous Linux source reads as the rule limit grows.
    const linux=rules.filter(rule=>rule.owner)
    const worker=async()=>{
      while(linux.length&&!this.stopped&&!this.failed)await check(linux.shift()!)
    }
    await Promise.all([native(),...Array.from({length:Math.min(5,linux.length)},worker)])
  }
  private scan(rule:AutomationRule):AssignmentScan {
    let scan=this.scans.get(rule.id)
    if(!scan){
      const seen=this.db.prepare('SELECT 1 FROM observations WHERE rule=? AND source=?')
      scan=new AssignmentScan(key=>this.storage(()=>seen.get(rule.id,key))!==undefined)
      this.scans.set(rule.id,scan)
    }
    return scan
  }
  private async dispatchPending(rule:AutomationRule,uninterrupted:()=>boolean,pass:DeliveryPass):Promise<void>{
    this.dispatchingRules.set(rule.id,'starting')
    try{
      // A refusal can leave a row eligible. Visit it once and leave new arrivals for the next pass.
      const pending=pendingInOrder(rule,this.waitingPreviews(rule.id)).filter(p=>!requiresPerson(p))
      for(const {id} of pending){
        if(this.stopped||this.failed||!uninterrupted()||this.backingOff(rule.id))return
        if(this.launchDeadline(id)>this.now())continue
        // Consumed waits cannot be revived by lengthening a preference after a later capacity refusal.
        this.nextLaunch.delete(id)
        if(!this.ready(rule.projectId)){
          this.waitingProjects.add(rule.projectId)
          return
        }
        const latest=this.rules().find(r=>r.id===rule.id)
        if(latest?.revision!==rule.revision)return
        const preview=this.pendingPreview(latest,id)
        if(preview)await this.dispatch(latest,preview,false,pass)
      }
    }finally{
      this.dispatchingRules.delete(rule.id)
      if(rule.delivery)for(const [id,p] of pass.queued)if(p.ruleId===rule.id)pass.queued.delete(id)
    }
  }
  private backingOff(id:string):boolean {
    return this.sourceDeadline(id)>this.now()
  }
  private pendingPreview(rule:AutomationRule,id:string,manual=false):AutomationPreview|undefined {
    // Revalidate indexed identity and ownership even if the record changed during a source read.
    const preview=this.storage(()=>this.readPreviews({id})[0])
    if(!preview)return
    if(preview.ruleId===rule.id&&preview.revision===rule.revision&&preview.state==='preview'
      &&(manual||(!preview.reviewRequired&&!preview.needsPerson)))return preview
  }
  private ready(projectId:string,own?:PendingStart):boolean {
    // The host counts a launch only after preflight. Its slots and our starts can overlap.
    try{if(!this.host.ready(projectId))return false}
    catch(error){this.fail('Session launch',error);throw error}
    const pending=[...this.starting].filter(s=>s!==own&&s.rule.projectId===projectId).length
    return !pending||pending<this.projectLimits(projectId).limit
  }
  private changed():void {
    if(this.stopped)return
    try{this.host.changed()}catch{ /* A failed broadcast cannot change a committed launch result. */ }
  }
  private polled(id:string):void {
    if(this.stopped||this.failed)return
    this.latestPoll=this.now()
    this.lastPoll.set(id,this.latestPoll)
  }
  private fail(scope:FailureScope,error?:unknown):void {
    if(this.opening||this.stopped||this.failed)return
    const stopped=error instanceof LaunchOwnershipError?'Launch ownership':scope
    this.failure={stopped,reason:stopReason(stopped,error)}
    this.cancelScheduledWork()
    // A failure may be inside a transaction or the state broadcast itself.
    queueMicrotask(()=>this.changed())
  }
  storeUnavailable(error:unknown):void {this.fail('Automation storage',error)}
  private storage<T>(operation:()=>T):T {
    try{return operation()}catch(error){
      this.storeUnavailable(error)
      this.rethrowStorage(error)
    }
  }
  private rethrowStorage(error:unknown):never {
    // SQLite and JSON diagnostics can quote paths or record contents in an IPC rejection.
    if(!this.opening&&(sqliteError(error)||error instanceof SyntaxError))throw new Error('Automation storage is unavailable.')
    throw error
  }
  private rollback(error:unknown):never {
    // SQLite may already have rolled back the transaction (disk full, I/O error).
    if(sqliteError(error)||error instanceof LaunchOwnershipError)this.storeUnavailable(error)
    if(this.db.isTransaction)this.storage(()=>this.db.exec('ROLLBACK'))
    this.rethrowStorage(error)
  }
  private ensureActive():void {
    if(this.failed||this.stopped)throw new Error('Automation is unavailable. Quit and restart Desktop to recheck storage.')
  }
  start():void {
    if(this.timer||this.stopped||this.failed)return
    this.statusDeadline=Math.min(this.statusDeadline,(Math.floor(this.now()/UTC_DAY)+1)*UTC_DAY)
    this.run()
    this.refreshStatus()
  }
  // A synchronous broadcast can still see the reservation and hold while launch() saves its result.
  // Publish again after cleanup, or on the next turn if revalidation is still in flight.
  private refreshStatus():void {
    if(this.refresh||this.stopped||this.failed)return
    this.refresh=setImmediate(()=>{
      this.refresh=undefined
      if(!this.failed)this.changed()
    })
  }
  private delayLaunch(id:string,wait:LaunchWait):void {
    this.nextLaunch.set(id,wait)
    this.statusDeadline=Math.min(this.statusDeadline,this.launchDeadline(id))
  }
  // Time-only changes ride the existing scheduler heartbeat, including when the source is busy.
  private refreshExpiredStatus():void {
    const now=this.now()
    const cooldown=this.budget.limited()?this.budget.limitedUntil:0
    if(now<this.statusDeadline&&cooldown===this.cooldown)return
    this.cooldown=cooldown
    this.statusDeadline=(Math.floor(now/UTC_DAY)+1)*UTC_DAY
    for(const {retryAt} of this.sourceFailures.values())if(retryAt>now)this.statusDeadline=Math.min(this.statusDeadline,retryAt)
    for(const id of this.nextLaunch.keys()){
      const at=this.launchDeadline(id)
      if(at>now)this.statusDeadline=Math.min(this.statusDeadline,at)
    }
    this.refreshStatus()
  }
  private schedule(delay:number):void {
    if(this.timer)clearTimeout(this.timer)
    this.timer=setTimeout(()=>this.run(),delay)
    this.timer.unref()
  }
  private run():void {
    if(this.stopped||this.failed)return
    // Arm the fallback before discovery or a launch can block. Keep a wake that raced a poll.
    this.schedule(10_000)
    this.refreshExpiredStatus()
    if(this.discovering)return
    this.wakePending=false
    this.waitingGroups.clear()
    this.waitingProjects.clear()
    void this.tick().catch(error=>this.fail('Scheduler',error))
  }
  private wake():void {
    // Broadcasts can run inside a transaction. Never enter the scheduler inline.
    if(!this.timer||this.stopped||this.failed||this.wakePending)return
    this.wakePending=true
    if(!this.discovering)this.schedule(0)
  }
  /** Broadcasts also fire on unrelated UI activity. Wake only projects that were blocked. */
  reviewerCapacityChanged():void {
    if(!this.timer||this.stopped||this.failed||this.wakePending)return
    try{
      for(const project of this.waitingProjects){
        if(this.ready(project)&&!this.host.tabRefusal?.(project)){
          this.wake()
          return
        }
      }
    }catch(error){this.fail('Session launch',error);return}
    this.wakeForReviewers(false)
  }
  private wakeForReviewers(releasedHold:boolean):void {
    if(!this.timer||this.stopped||this.failed||this.wakePending||!this.waitingGroups.size||!this.host.reviewers)return
    const pool=this.host.reviewers
    let limit:number,free:number
    try{limit=pool.groupLimit();free=pool.available()}catch(error){this.fail('Reviewer capacity',error);return}
    const held=this.occupiedSeats()
    for(const [seats,previous] of this.waitingGroups){
      const available=seats>limit?0:free
      this.waitingGroups.set(seats,available)
      if(available-held<seats||(!releasedHold&&available<=previous))continue
      this.wake()
      return
    }
  }
  private cancelScheduledWork():void {
    if(this.refresh)clearImmediate(this.refresh)
    this.refresh=undefined
    if(this.timer)clearTimeout(this.timer)
    this.timer=null
    this.wakePending=false
    for(const start of this.starting)start.controller?.abort()
  }
  stop():void{this.stopped=true;this.cancelScheduledWork()}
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
    this.delayLaunch(preview.id,{kind:'daily',until:waitUntil})
    if(preview.waitUntil!==waitUntil)this.savePreview({...preview,waitUntil})
    if(manual)throw new Error(`This rule has started ${rule.dayLaunches} sessions today. It can start this one tomorrow.`)
    return true
  }
  private sourceStarting(key:string,own?:PendingStart):boolean {
    for(const start of this.starting)if(start!==own&&start.key===key)return true
    return false
  }
  private freeDeliveryWorkers(projectId:string):number {
    let slots=this.projectLimits(projectId).limit-(this.host.capacity?.(projectId).active??0)
    for(const hold of this.reviewerHolds.values()){
      if(hold.projectId===projectId&&(hold.phase==='reading'||hold.phase==='reserved'))slots--
    }
    return slots
  }
  private fitsInTurn(project:string,preview:AutomationPreview,seats:number,free:number,pool:DeliveryReviewers,pass?:DeliveryPass):boolean {
    if(this.reviewerHolds.size&&this.freeDeliveryWorkers(project)<=0)return false
    if(!pass?.queued.size)return true
    const now=this.now(),day=Math.floor(now/UTC_DAY),groupLimit=pool.groupLimit()
    // Many waiting previews may share one rule. Check its live settings and budget once.
    const rules=this.rules()
    const demands=new Map<string,{projectId:string;seats:number;remaining:number}>()
    const projectSlots=new Map<string,number>()
    for(const older of pass.queued.values()){
      if(older.id===preview.id||older.createdAt>preview.createdAt)break
      if(older.ruleId===preview.ruleId||this.launchDeadline(older.id)>now||this.backingOff(older.ruleId))continue
      if(this.sourceStarting(older.key))continue
      let demand=demands.get(older.ruleId)
      if(!demand){
        const rule=rules.find(r=>r.id===older.ruleId)
        if(!rule||rule.revision!==older.revision)continue
        const required=this.permitted(rule)&&this.host.ready(rule.projectId)&&!this.host.tabRefusal?.(rule.projectId)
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
  private holdReviewers(pool:DeliveryReviewers,rule:AutomationRule,preview:AutomationPreview,manual:boolean,pass=this.deliveryPass):ReviewerHold {
    const seats=pool.required(rule.projectId)
    if(typeof seats==='string')throw new AutomationLaunchRefused(seats)
    // Record the pool itself before broadcasting the refusal. Finishing a successful
    // setup removes its temporary hold without making any new reviewer slots available.
    const check=(own:number)=>{
      const available=slotsForGroup(pool,seats)
      const free=available-this.occupiedSeats(pass)+own
      if(free>=seats)return free
      if(rule.mode==='automatic')this.waitingGroups.set(seats,available)
      throw new ReviewerCapacityRefused(seats,pool.refusal(seats)??undefined)
    }
    const free=check(0)
    if(!manual&&!this.fitsInTurn(rule.projectId,preview,seats,free,pool,pass)){
      // Report the scheduler's actual decision only for this pass, never replay old refusal text.
      pass?.yielded.add(preview.id)
      this.refreshStatus()
      this.waitingGroups.set(seats,slotsForGroup(pool,seats))
      throw new ReviewerCapacityRefused(seats,'Waiting for an older issue delivery to take its turn.')
    }
    const hold:ReviewerHold={seats,pass,projectId:rule.projectId,phase:'reading',check:()=>{
      if(pool.required(rule.projectId)!==seats)throw new AutomationLaunchRefused('Reviewer settings changed. Try again.')
      // Our group is already held. Never charge it twice.
      check(seats)
    }}
    this.reviewerHolds.set(rule.id,hold)
    return hold
  }
  private releaseReviewers(ruleId:string,hold:ReviewerHold):void {
    this.reviewerHolds.delete(ruleId)
    if(hold.phase==='committed'){
      if(hold.pass)hold.pass.admitted+=hold.seats
      if(this.deliveryPass&&this.deliveryPass!==hold.pass)this.deliveryPass.admitted+=hold.seats
    }else{
      // The older preview may have gone stale or been cancelled before spending its turn.
      this.wakeForReviewers(true)
    }
  }
  private async dispatch(rule:AutomationRule,preview:AutomationPreview,manual=false,pass=this.deliveryPass):Promise<void>{
    if(!manual&&(preview.reviewRequired||preview.needsPerson))return
    if(!this.permitted(rule,manual)||!this.ready(rule.projectId)){
      if(manual)throw new Error(PROJECT_UNAVAILABLE)
      return
    }
    // A competing start may still be refunded. Wait without holding another group.
    if(this.sourceStarting(preview.key)){
      if(manual)throw new Error('Another rule is starting this source. Try again when it finishes.')
      if(rule.delivery&&this.host.reviewers){
        const seats=this.host.reviewers.required(rule.projectId)
        if(typeof seats==='number')this.waitingGroups.set(seats,slotsForGroup(this.host.reviewers,seats))
      }
      return
    }
    if(this.atDailyLimit(rule,preview,Math.floor(this.now()/UTC_DAY),manual))return
    const tabRefusal=this.host.tabRefusal?.(rule.projectId)
    if(tabRefusal){
      if(rule.mode==='automatic')this.waitingProjects.add(rule.projectId)
      if(preview.refusal!==tabRefusal||preview.refusalKind!=='capacity')this.savePreview({...preview,refusal:tabRefusal,refusalKind:'capacity'})
      if(manual)throw new ProjectCapacityRefused(tabRefusal)
      return
    }
    const clearedLimit=preview.waitUntil!==undefined
    if(clearedLimit){const {waitUntil:_waited,...rest}=preview;preview=rest}
    let hold:ReviewerHold|undefined
    let shortage:ReviewerCapacityRefused|void=undefined
    try{
      if(rule.delivery&&this.host.reviewers)hold=this.holdReviewers(this.host.reviewers,rule,preview,manual,pass)
      pass?.queued.delete(preview.id)
      const starting=this.trackStart(rule,preview,manual)
      try{shortage=await this.startChecked(rule,preview,starting,hold)}
      finally{this.starting.delete(starting);this.refreshStatus()}
    }catch(error){
      if(!(error instanceof AutomationLaunchRefused)||!rule.delivery)throw error
      if(this.stopped||this.failed)return
      const refusal=clean(error.message,300)
      if(error instanceof ReviewerCapacityRefused)shortage=error
      else this.delayLaunch(preview.id,{kind:'retry',since:this.now()})
      const refusalKind=shortage?'capacity':'launch'
      if(clearedLimit||preview.refusal!==refusal||preview.refusalKind!==refusalKind)this.savePreview({...preview,refusal,refusalKind})
      else if(!shortage)this.refreshStatus()
    }finally{
      pass?.queued.delete(preview.id)
      if(hold)this.releaseReviewers(rule.id,hold)
    }
    if(shortage&&manual)throw shortage
  }
  private trackStart(rule:AutomationRule,preview:AutomationPreview,manual:boolean):PendingStart {
    const starting={id:preview.id,key:preview.key,rule,owner:rule.owner,manual,closed:false,draft:false}
    this.starting.add(starting)
    this.refreshStatus()
    return starting
  }
  private async startChecked(rule:AutomationRule,preview:AutomationPreview,starting:PendingStart,hold?:ReviewerHold):Promise<ReviewerCapacityRefused|void>{
    const {manual}=starting
    if(hold&&preview.refusal!==undefined){const {refusal:_reason,refusalKind:_kind,...rest}=preview;preview=rest}
    const uninterrupted=this.pauseGuard(rule)
    const authorized=()=>uninterrupted()&&this.permitted(rule,manual)
    // What GitHub says about this one issue now. The other events of the rule do not matter for its start.
    const check={explicit:manual,...(rule.template==='assigned-issue'?{only:preview.key}:{})}
    let events:AutomationEvent[]
    try{events=await this.read(rule,check)}catch{return}
    if(!authorized()||(!manual&&this.backingOff(rule.id)))return
    if(!this.ready(rule.projectId,starting)){
      if(rule.mode==='automatic')this.waitingProjects.add(rule.projectId)
      if(manual)throw new Error(PROJECT_UNAVAILABLE)
      return
    }
    // A concurrent poll may have closed this preview while we read. No await from here to reservation.
    const live=this.pendingPreview(rule,preview.id,manual)
    if(!live||live.key!==preview.key||live.version!==preview.version||starting.closed)return
    const current=(e:AutomationEvent)=>e.key===preview.key&&rule.actors.some(a=>a.id===e.actorId)
      &&(preview.reviewRequired?replacementVersion(e,preview.id):e.version)===preview.version
    const event=events.find(current)
    if(!event){this.savePreview({...preview,state:'stale'});return}
    if(event.draft||starting.draft){
      // Every waiting preview reads the source again, so a draft is asked about no more often than the source is polled.
      this.delayLaunch(preview.id,{kind:'draft',since:this.now()})
      this.refreshStatus()
      if(manual)throw new Error('This pull request is a draft. It can start when it is ready for review.')
      return
    }
    const needsReview=rule.template==='assigned-issue'&&!rule.delivery&&preview.issueDigest!==investigationDigest(event)
    hold?.check()
    // Re-read usage after the network call. UTC midnight may have passed in the meantime.
    this.storage(()=>this.db.exec('BEGIN IMMEDIATE'))
    let day:number,attempt:IssueAttempt|undefined
    try{
      if(this.stopped||this.failed||!uninterrupted()){this.db.exec('ROLLBACK');return}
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
      const owner=this.db.prepare('SELECT preview FROM owners WHERE source=?').get(event.key)
      if(owner?.preview===preview.id||(!owner&&this.db.prepare(`SELECT 1 FROM previews WHERE source=?
          AND json_extract(value,'$.state') IN ('launching','started','uncertain')`).get(event.key)))
        throw new LaunchOwnershipError('Launch ownership changed')
      if(owner){
        this.writePreview({...preview,state:'overlap'});this.db.exec('COMMIT');this.changed();return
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
    }catch(error){this.storeUnavailable(error);this.rollback(error)}
    if(needsReview){
      this.nextLaunch.delete(preview.id)
      this.changed()
      return
    }
    return this.launch(rule,preview,event,day,starting,authorized,attempt,undefined,hold)
  }

  private owns(preview:AutomationPreview):boolean {
    const owner=this.storage(()=>this.db.prepare('SELECT preview FROM owners WHERE source=?').get(preview.key))
    if(owner?.preview===preview.id)return true
    this.fail('Launch ownership')
    return false
  }

  private async launch(rule:AutomationRule,preview:AutomationPreview,event:AutomationEvent,day:number,starting:PendingStart,
    authorized:()=>boolean,attempt:IssueAttempt|undefined,previous:IssueAttempt|undefined,hold:ReviewerHold|undefined):Promise<ReviewerCapacityRefused|void>{
    if(hold)hold.phase='reserved'
    starting.controller=new AbortController()
    try{
      this.changed()
      if(this.stopped||this.failed)return
      const checkpoint=attempt?this.attempts.checkpoint(attempt):undefined
      // The host also consults this guard from delayed prompt and interruption callbacks.
      const canLaunch=()=>{
        try{return !starting.closed&&!starting.draft&&authorized()&&this.owns(preview)}
        catch(error){this.fail('Session launch',error);return false}
      }
      let workerStart:number|undefined
      const receipt=await this.host.launch(rule,event,canLaunch,(worktreeName,path)=>{
        if(!canLaunch())throw new Error('Automation was interrupted before recording the worktree')
        if(rule.delivery && path && WORKTREE_NAME.test(worktreeName)){
          this.storage(()=>this.workers.register(preview.id,rule,event,path))
          // Native and Linux call reserve immediately before handing the CLI its prompt.
          if(this.host.deliveryStarted)workerStart=this.now()
          return
        }
        if(!rule.pullReview||!WORKTREE_NAME.test(worktreeName))throw new Error('Invalid worktree name')
        // Every later write starts from `preview`, so the name also stays when the start fails.
        preview={...preview,worktreeName}
        this.savePreview({...preview,state:'launching'})
      },async()=>{
        if(!authorized())throw new AutomationLaunchRefused('Automatic work is paused or unavailable')
        const alone=rule.template==='assigned-issue'?{only:event.key}:{}
        const latest=(await this.read(rule,{...alone,explicit:starting.manual,reserved:true}).catch(error=>{
          if(this.failed)throw error
          throw new SourceReadRefused('GitHub could not be read')
        }))
          .find(e=>e.key===event.key&&e.version===event.version&&e.actorId===event.actorId&&e.viewer===event.viewer)
        if(!authorized())throw new AutomationLaunchRefused('Automatic work is paused or unavailable')
        if(!latest||starting.closed)throw new AutomationSourceClosed(rule.pullReview
          ? 'The pull request was closed while Desktop checked the project'
          : 'The source is no longer available for this rule')
        if(rule.template==='assigned-issue'&&!rule.delivery&&investigationDigest(latest)!==investigationDigest(event))
          throw new InvestigationEdited(latest)
        if(!rule.pullReview&&(latest.head!==event.head||latest.branch!==event.branch))
          throw new AutomationLaunchRefused('The default branch changed. Check the updated checkout before retrying.')
        if(latest.draft)throw new DraftRefused('The pull request became a draft while Desktop checked the project')
      },checkpoint?(stage,refs)=>{
        if(this.stopped||this.failed||!this.owns(preview))throw new Error('Automation stopped before recording the issue launch')
        this.storage(()=>checkpoint(stage,refs))
      }:undefined,hold?()=>{
        if(!canLaunch())throw new AutomationLaunchRefused('Automatic work is paused or unavailable')
        hold.check()
        hold.phase='creating'
      }:undefined,starting.controller.signal)
      if(hold)hold.phase='committed'
      if(workerStart!==undefined && 'deliveryBranch' in receipt){
        try{this.host.deliveryStarted?.(receipt.deliveryBranch,preview.createdAt,workerStart)}catch{ /* Observers never own a launch. */ }
      }
      if(!this.stopped&&this.owns(preview))this.savePreview({...preview,...receipt,state:'started'})
    }catch(error){
      if(this.stopped)return
      // The host also writes a separate handoff journal. Only the guarded automation
      // store operations above can diagnose a failure of our own database.
      const refused=error instanceof AutomationLaunchRefused&&(!attempt||attempt.stage==='preflight')
      if(!previous&&refused){
        // This typed host assertion is emitted only before session/worktree creation. Refund exactly our reservation.
        this.storage(()=>this.db.exec('BEGIN IMMEDIATE'))
        try{
          const owner=this.db.prepare('SELECT preview FROM owners WHERE source=?').get(preview.key) as {preview:string}|undefined
          if(owner?.preview!==preview.id)throw new LaunchOwnershipError('Launch ownership changed')
          this.db.prepare('DELETE FROM owners WHERE source=? AND preview=?').run(preview.key,preview.id)
          const current=this.rules().find(r=>r.id===rule.id)
          if(!current)throw new Error('Launch rule is missing')
          if(attempt)this.attempts.discard(attempt)
          const refunded={...current,launches:Math.max(0,current.launches-1),dayLaunches:current.day===day?Math.max(0,current.dayLaunches-1):current.dayLaunches}
          this.writeRule(refunded)
          const {worktreeName:_unused,needsPerson:_earlier,...rest}=preview
          const closed=starting.closed||error instanceof AutomationSourceClosed||error instanceof InvestigationEdited
          const refusal=clean(error.message,300)
          const refusalKind=error instanceof ReviewerCapacityRefused||error instanceof ProjectCapacityRefused?'capacity':'launch'
          this.writePreview({...rest,state:closed?'stale':'preview',refusal,refusalKind,...(rule.pullReview&&error.needsPerson?{needsPerson:error.needsPerson}:{})})
          if(error instanceof InvestigationEdited && current.revision===rule.revision && current.mode!=='off'){
            if(this.historyCapacity(rule.projectId,preview.id)())this.writePreview(this.makePreview(rule,error.latest,'changed'))
            else this.writeRule({...refunded,health:'history limit'})
          }
          this.db.exec('COMMIT')
          if(closed)this.nextLaunch.delete(preview.id)
          else if(error instanceof DraftRefused)this.delayLaunch(preview.id,{kind:'draft',since:this.now()})
          else if(error instanceof ProjectCapacityRefused){
            if(rule.mode==='automatic')this.waitingProjects.add(rule.projectId)
          }else if(!(error instanceof ReviewerCapacityRefused||error instanceof SourceReadRefused)){
            this.delayLaunch(preview.id,{kind:'retry',since:this.now()})
          }
        }catch(failure){this.storeUnavailable(failure);this.rollback(failure)}
        this.changed()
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
              this.changed()
              return error
            }
            this.attempts.fail(attempt,launchFailure(attempt,error,error instanceof AutomationLaunchRefused))
          }
          catch(error){
            this.storeUnavailable(error)
            // A missing outcome is itself a permanent retry blocker. Still preserve the owning preview.
            this.savePreview({...preview,state:'uncertain'})
            throw new Error('Could not save the issue launch result')
          }
        }
        this.savePreview({...preview,state:'uncertain'})
      }
    }finally{
      // Release as soon as the outcome is durable so the next rule can see it
      // before the caller resumes. The caller also covers abandoned preflights.
      this.starting.delete(starting)
    }
  }
  /** A seat race before checkout can undo only this retry's new daily charge. Keep the owner and history. */
  private refuseRetryForCapacity(preview:AutomationPreview,attempt:IssueAttempt,previous:IssueAttempt):void {
    this.storage(()=>this.db.exec('BEGIN IMMEDIATE'))
    try{
      if(!this.db.prepare('SELECT 1 FROM owners WHERE source=? AND preview=?').get(preview.key,preview.id))
        throw new LaunchOwnershipError('Launch ownership changed')
      if(previous.budgetDay!==attempt.budgetDay){
        const current=this.rules().find(r=>r.id===preview.ruleId)
        if(!current||current.day!==attempt.budgetDay||!current.dayLaunches)throw new Error('Launch budget changed')
        this.writeRule({...current,dayLaunches:current.dayLaunches-1})
      }
      this.attempts.refuseRetryForCapacity(attempt,previous)
      this.writePreview({...preview,state:'uncertain'})
      this.db.exec('COMMIT')
    }catch(error){this.rollback(error)}
  }
  private sourceFailed(rule:AutomationRule,prior:SourceFailure|undefined,error:unknown):void {
    if(this.stopped||this.failed)return
    const current=this.rules().find(r=>r.id===rule.id)
    // An unsuccessful attempt to enable an Off rule leaves nothing for the scheduler to retry.
    if(current?.revision!==rule.revision||current.mode==='off')return
    const health=error instanceof WorkflowSourceError?error.message:'source unavailable'
    const failure=this.sourceFailures.get(rule.id)
    if(failure===prior){
      const retry=retryAfter(this.now(),prior)
      this.sourceFailures.set(rule.id,{...retry,health})
      this.statusDeadline=Math.min(this.statusDeadline,retry.retryAt)
    }else{
      // Concurrent discovery and revalidation report one outage. Keep the more specific explanation.
      if(!failure||failure.health!=='source unavailable'||health===failure.health)return
      this.sourceFailures.set(rule.id,{...failure,health})
    }
    this.saveRule({...current,health})
  }
  private counted(api:GithubApi,metered=false):GithubApi {
    if(metered)return api
    return async(path,paged)=>{
      this.budget.record(1)
      const response=await api(path,paged)
      if(paged&&Array.isArray(response)&&response.length>1)this.budget.record(response.length-1)
      return response
    }
  }
  private async read(rule:AutomationRule,{baseline=false,explicit=false,reserved=false,...assigned}:SourceRead={}):Promise<AutomationEvent[]>{
    const prior=this.sourceFailures.get(rule.id)
    // WSL rechecks after creating the worktree. A reserved start must still verify its source,
    // without changing the poll's retry deadline or granting manual access.
    const preserveBackoff=reserved&&this.backingOff(rule.id)
    // A poll can have waited behind a PR listing that just failed, or for its source to open.
    const available=()=>!this.stopped&&!this.failed&&(reserved||explicit||
      ((baseline||!this.budget.limited())&&(this.sourceFailures.get(rule.id)===prior||!this.backingOff(rule.id))))
    const list=async()=>{
      if(!available())throw new ReadInterrupted('Automation is unavailable')
      try{
        const source=this.host.source ? await this.host.source(rule.projectId,rule.repository,rule.owner,explicit,this.budget.record) : undefined
        if(!available())throw new ReadInterrupted('Automation is unavailable')
        if(source?.owner!==rule.owner)throw new WorkflowSourceError('GitHub polling changed. Edit and save this rule to establish a new baseline.')
        const api=this.counted(source?.api??this.host.api,source?.metered)
        return await readAutomationEvents(api,rule.repository,rule.template,()=>this.storage(()=>this.waitingFor(rule.repository,rule.owner)),{...assigned,memory:this.assignments})
      }catch(error){
        // Yielding to another reader's cooldown is not a failure of this source.
        if(this.failed||this.stopped||error instanceof ReadInterrupted)throw error
        this.budget.backoff(error)
        if(!preserveBackoff)this.storage(()=>this.sourceFailed(rule,prior,error))
        throw error
      }
    }
    const events=await(rule.pullReview?this.listOpen(rule.repository,rule.owner,list):list())
    // A single issue says nothing about a failed list. An older success cannot clear a newer failure.
    if(!preserveBackoff&&!this.stopped&&!this.failed&&!assigned.only&&prior&&this.sourceFailures.get(rule.id)===prior
      &&this.rules().find(r=>r.id===rule.id)?.revision===rule.revision){
      this.sourceFailures.delete(rule.id)
      this.refreshStatus()
    }
    return events
  }
  /** One reading of a repository at a time, settled before the next one asks, so none can overtake another and bring back an older state. */
  private async listOpen(repository:string,owner:string|undefined,list:()=>Promise<AutomationEvent[]>):Promise<AutomationEvent[]>{
    const source=JSON.stringify([repository,owner])
    const turn=async()=>{
      if(this.stopped||this.failed)throw new Error('Automation is unavailable')
      const events=await list()
      if(!this.stopped&&!this.failed)this.storage(()=>this.settleClosed(repository,owner,events))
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
  private activation(asked:number,pullReview?:PullReview,{before=0}:UnreadBaseline={}):number {
    // Later polls read the issues that a baseline left out. Their assignments are old, also when GitHub's clock is ahead.
    return pullReview?Math.floor(asked/1000)*1000:Math.max(this.now(),before)
  }
  /** The pull request rules at work. An Off or paused rule collects nothing, and starts from a new baseline when it is back. */
  private pullRules(repository:string,owner:string|undefined):Map<string,AutomationRule>{
    return new Map(this.rules().filter(r=>r.owner===owner&&r.pullReview&&r.repository===repository&&r.mode!=='off'&&!this.paused(r.projectId)).map(r=>[r.id,r]))
  }
  /** Every pull request of the repository that has not started yet, or is starting: what `settleClosed` looks for. */
  private waitingFor(repository:string,owner:string|undefined):string[]{
    if(this.stopped||this.failed)return []
    const rules=this.pullRules(repository,owner),prefix=`github/${repository}/pull/`
    const pending=this.db.prepare('SELECT source FROM observations WHERE rule=? AND version=?')
    const keys=[...this.waitingPreviews().filter(p=>rules.get(p.ruleId)?.revision===p.revision).map(p=>p.key),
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
      if(start.closed||start.draft)start.controller?.abort()
    }
    const rules=this.pullRules(repository,owner)
    if(!rules.size)return
    const closed=this.waitingPreviews().filter(p=>rules.get(p.ruleId)?.revision===p.revision&&!open.has(p.key))
    const pending=this.db.prepare('SELECT source FROM observations WHERE rule=? AND version=?')
    const known=this.db.prepare('SELECT 1 FROM observations WHERE rule=? AND source=?')
    const observed=[...rules.values()].map(rule=>{
      const waiting=pending.all(rule.id,PENDING) as {source:string}[]
      const seen:Record<string,string>=Object.fromEntries(waiting.filter(row=>!open.has(row.source)).map(row=>[row.source,CLOSED]))
      for(const e of events)if(e.at>=rule.activatedAt&&rule.actors.some(a=>a.id===e.actorId)&&!known.get(rule.id,e.key))seen[e.key]=PENDING
      return [rule.id,seen] as const
    }).filter(([,seen])=>Object.keys(seen).length)
    if(!closed.length&&!observed.length)return
    this.storage(()=>this.db.exec('BEGIN IMMEDIATE'))
    try{
      for(const p of closed)this.writePreview({...p,state:'stale'})
      for(const [id,seen] of observed)this.observe(id,seen)
      this.db.exec('COMMIT')
    }catch(error){this.rollback(error)}
    for(const p of closed)this.nextLaunch.delete(p.id)
    if(closed.length)this.refreshStatus()
  }
  private collect(rule:AutomationRule,events:AutomationEvent[],health:string,scan?:AssignmentScan):void {
    const previous=this.db.prepare('SELECT version FROM observations WHERE rule=? AND source=?')
    const seen=(key:string)=>{
      const row=previous.get(rule.id,key) as {version:string}|undefined
      return row?.version===PENDING?undefined:row
    }
    const observed:Record<string,string>={}
    const hasPreview=this.db.prepare('SELECT id FROM previews WHERE rule=? AND revision=? AND source=? AND version=?')
    let reserveSpace:(()=>boolean)|undefined,full=false
    this.storage(()=>this.db.exec('BEGIN IMMEDIATE'))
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
          if (!reserveSpace()) {health='history limit';full=true;break}
          this.writePreview(this.makePreview(rule,event))
        }
        observed[event.key]=event.version
      }
      this.observe(rule.id,observed)
      // A baseline, one-item recheck, interrupted intake, superseded read or part of a long list is not a complete poll.
      const complete=health!=='history limit'&&!this.sourceFailures.has(rule.id)&&(!scan||scan.completes)
      this.writeRule({...rule,health,...(complete&&{lastPollAt:this.now()})})
      this.db.exec('COMMIT')
    } catch(error) {this.rollback(error)}
    // Events after a full history were not saved, so the same batch comes again.
    if(!full)scan?.commit()
    this.polled(rule.id)
    this.changed()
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

  private saveRule(rule:AutomationRule,baselinePoll=false):void {
    this.storage(()=>this.persistRule(rule))
    if(baselinePoll)this.polled(rule.id)
    this.changed()
  }
  private persistRule(rule:AutomationRule):void {
    const old=this.db.prepare('SELECT value FROM rules WHERE id=?').get(rule.id) as {value:string}|undefined
    if(!old || this.ruleValue(old.value).revision!==rule.revision) {
      this.storage(()=>this.db.exec('BEGIN IMMEDIATE'))
      try {
        this.db.prepare('DELETE FROM observations WHERE rule=?').run(rule.id)
        this.observe(rule.id,rule.seen)
        // Every new revision has its own baseline. Resuming an assignment rule keeps its revision.
        const {upgradeCutoff:_cutoff,lastPollAt:_lastPoll,...fresh}=rule
        this.writeRule({...fresh,seen:{}})
        this.db.exec('COMMIT')
      } catch(error) {this.rollback(error)}
      for(const start of this.starting)if(start.rule.id===rule.id)start.controller?.abort()
      this.pollStarted.delete(rule.id);this.sourceFailures.delete(rule.id);this.lastPoll.delete(rule.id);this.scans.delete(rule.id)
    } else this.writeRule(rule)
  }
  private writeRule(rule:AutomationRule):void {
    this.db.prepare('INSERT OR REPLACE INTO rules VALUES(?,?)').run(rule.id,JSON.stringify(rule))
  }
  private writePreview(p:AutomationPreview):void {
    this.db.prepare('INSERT INTO previews VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(p.id,p.ruleId,p.revision,p.key,p.version,JSON.stringify(p))
  }
  private savePreview(p:AutomationPreview):void {this.storage(()=>this.writePreview(p));this.changed()}
  private ruleValue(value:string):AutomationRule {
    const r=JSON.parse(value) as AutomationRule
    if(r?.lastPollAt!==undefined&&(!Number.isSafeInteger(r.lastPollAt)||r.lastPollAt<0||r.lastPollAt>8.64e15))delete r.lastPollAt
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
    if(p?.refusalKind!==undefined&&p.refusalKind!=='capacity'&&p.refusalKind!=='launch')delete p.refusalKind
    if(p?.autoChoice!==undefined&&(typeof p.autoChoice!=='string'||p.autoChoice!==clean(p.autoChoice,200)))delete p.autoChoice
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
