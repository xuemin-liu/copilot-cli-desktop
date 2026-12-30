import { CliDisabledError } from './session-cli.js'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID, createHash } from 'node:crypto'
import type { ReviewerEntry } from './reviewer-settings.js'
import type { WorkflowStore } from './workflow-store.js'
import type { WslClient } from './wsl-client.js'
import type { LinuxPull, PullCheck } from './wsl-protocol.js'
import { GithubReadFailed, readGithubReceipt, parseGithubPullUrl, readGithubPullMetadata } from './workflow-github.js'
import { ReviewCapacityBusy } from './pr-review-queue.js'
import { BUSY_CALLS_PER_HOUR, GithubPollBudget } from './workflow-followups.js'
import { readTieredRevision } from './tiered-review-input.js'
import { validLinuxPull, exactLinuxPost, linuxVerdict } from './wsl-verdict.js'
import { PR_LOOP_LIMIT, PR_LOOP_EXTENSION, PR_LOOP_MAX_LIMIT, DEFAULT_PR_MARKER, isMarked } from './pr-loop-rules.js'
import type { OpenSource } from './wsl-workflow-source.js'

interface Job {
  id:string
  project:string
  workspace:string
  settings:string
  owner:string
  url:string
  session:string
  task:string
  refs:{head:string;base:string}
  identity:string
  actor:string
  history:string[]
  /** The first review is free of the per-head continuation charge. Claims consume budget even on interruption. */
  headCounts?:Record<string,number>
  headLimits?:Record<string,number>
  limit?:number
  extension?:{id:string;head:string}
  state:'watching'|'running'|'publishing'|'held'|'ended'
  /** Only a verified publication proves completion. Legacy claims without a receipt remain reserved. */
  published?:string[]
  /** A clean review finished but we did not get permission to post it. */
  unpublished?:string[]
  path?:string
  pending?:{key:string;body:string;pull:LinuxPull}
}

interface Project {
  checkReviewers?():void
  workspace:string
  settings:string
  reviewers:ReviewerEntry[]
  client():Pick<WslClient,'call'>
  reviewer():Pick<WslClient,'call'|'close'>
}
interface Host {
  tasks:WorkflowStore
  budget?:GithubPollBudget
  source:OpenSource
  project(id:string):Promise<Project>
  paused(id:string):boolean
  allowed(id:string,workspace:string,settings?:string):boolean
  capacity(id:string,repository:string,number:number):boolean
  reviewerCapacityError?(listSize?:number):string|null
  confirm(project:string,url:string,body:string,current:()=>boolean):Promise<boolean>
  changed():void
}


function keyOf(checked:PullCheck) {
  const {head,base,items,actorId}=checked.snapshot
  const replies=items.filter(item=>String(item.userId)===String(actorId) && typeof item.body==='string' && isMarked(item.body,DEFAULT_PR_MARKER))
    .map(item=>[item.kind,item.id,item.body]).sort()
  return createHash('sha256').update(JSON.stringify([head,base,replies])).digest('hex')
}

// A durable grant belongs to a Tasks row, never a terminal. A crash after a claim cannot
// replay a provider invocation or a POST. Only the Linux worker may remove its checkout.
export class LinuxReviewJobs {
  private readonly db:DatabaseSync
  private readonly polling=new Set<string>()
  private readonly running=new Map<string,{project:string;stop():void}>()
  private closed=false
  private readonly budget:GithubPollBudget
  private skipBusyTick=false
  constructor(path:string,private readonly host:Host) {
    this.budget=host.budget??new GithubPollBudget()
    this.db=new DatabaseSync(path)
    this.db.exec('CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, value TEXT NOT NULL)')
    // A disconnected worker may already have removed this path. Keep the ownership record
    // separate from the PR grant. Never ask Windows to inspect, reuse or delete Linux paths.
    this.db.exec('CREATE TABLE IF NOT EXISTS interrupted (session TEXT PRIMARY KEY, workspace TEXT, identity TEXT, path TEXT)')
  }
  private list():Job[] {
    if (this.closed) return []
    return this.db.prepare('SELECT value FROM jobs').all().map(row=>JSON.parse(String(row.value)) as Job)
  }
  private save(job:Job) {
    if (this.closed) throw new Error('Workflow storage closed.')
    this.db.prepare('INSERT OR REPLACE INTO jobs VALUES (?,?)').run(job.id,JSON.stringify(job))
  }
  private active(job:Job) {
    return !this.closed && job.state!=='ended' && this.host.tasks.active(job.session)?.id===job.task
  }
  private note(job:Job,message:string,status:'working'|'ready'|'blocked'|'needs-input'='working') {
    if (!this.active(job)) return
    this.host.tasks.automationStatus(job.task,status,message)
    this.host.changed()
  }
  has(repository:string,number:number) {
    const id=repository.toLowerCase()+'/'+number
    return this.running.has(id) || this.list().some(job=>job.id===id && (this.active(job)||!!job.pending))
  }
  count() {return this.list().filter(job=>this.active(job)).length}
  slots(project?:string) {return [...this.running.entries()].filter(([,v])=>!project||v.project===project).map(([id])=>id)}
  extensions():Map<string,string> {
    const offers=new Map<string,string>()
    for (const job of this.list()) if (job.extension && this.active(job)) offers.set(job.task,job.extension.id)
    return offers
  }
  extendLimit(id:string) {
    const job=this.list().find(j=>j.extension?.id===id)
    if (!job?.extension || !this.active(job) || job.state!=='watching') throw new Error('This review limit changed.')
    if (this.polling.has(job.id)) throw new Error('Review check in progress. Try again shortly.')
    const {head}=job.extension
    const headLimit=job.headLimits?.[head]??3
    job.limit=Math.min(PR_LOOP_MAX_LIMIT,(job.limit??PR_LOOP_LIMIT)+PR_LOOP_EXTENSION)
    if ((job.headCounts?.[head]??0)>=headLimit)
      job.headLimits={...job.headLimits,[head]:Math.min(PR_LOOP_MAX_LIMIT,headLimit+PR_LOOP_EXTENSION)}
    delete job.extension
    this.save(job)
    this.note(job,'Review allowance increased. Watching for updates.','ready')
  }
  cancel(task:string) {
    const job=this.list().find(job=>job.task===task)
    if (job) this.running.get(job.id)?.stop()
  }
  interrupt(project?:string) {
    for (const run of this.running.values()) if (!project || run.project===project) run.stop()
  }
  close() {
    this.closed=true
    this.interrupt()
    this.db.close()
  }
  private async check(target:Project,pull:LinuxPull,guard?:()=>void):Promise<PullCheck> {
    const result=await target.client().call({op:'workflow-pull-check',pull},guard)
    this.budget.record(result.calls)
    if (result.rateLimited) throw new GithubReadFailed(null,true)
    if (!result.check) throw new Error('Check Linux GitHub access and fetch both PR branches.')
    return result.check
  }
  /** A pause, capacity wait or GitHub cooldown before the claim can safely defer the start.
   * Other failures need a durable task because discovery already recorded the PR. */
  async startQueued(project:string,url:string,owner:string,workspace:string,current:()=>boolean) {
    if (!current()) return
    const {repository,number}=parseGithubPullUrl(url)
    const capacity = this.host.reviewerCapacityError?.()
    if (capacity) throw new ReviewCapacityBusy(capacity)
    if (this.budget.limited() || !this.host.capacity(project,repository,number))
      throw new ReviewCapacityBusy('Waiting for Linux reviewer capacity.')
    try {
      await this.start(project,url,owner,current)
    } catch (error) {
      // Stopping discovery or taking a new baseline cancels unclaimed work.
      if (!current()) return
      if (error instanceof ReviewCapacityBusy || error instanceof CliDisabledError) throw error
      if (error instanceof GithubReadFailed && error.rateLimited)
        throw new ReviewCapacityBusy('Waiting for the GitHub rate limit to reset.')
      if (!this.closed && !this.has(repository,number)) {
        const task=this.host.tasks.submitted(randomUUID(),project,'Queued Linux review of '+repository+' #'+number,
          {repositoryPath:workspace,pullUrl:url,origin:'automation',reviewOnly:true})
        this.host.tasks.automationStatus(task.id,'blocked',
          'Review did not start. Check the PR, Linux sign-in and reviewer capacity. Fetch both PR branches from origin in WSL, then ask to review PR '+number+' in that project. End tracking here to dismiss this notice.')
        this.host.changed()
      }
      throw error
    }
  }
  async start(project:string,url:string,expected?:string,current=()=>true) {
    try { await this.prepare(project,url,expected,current) }
    catch (error) { this.budget.backoff(error); throw error }
  }
  private async prepare(project:string,requestedUrl:string,expected:string|undefined,current:()=>boolean) {
    const {repository,number}=parseGithubPullUrl(requestedUrl)
    const url='https://github.com/'+repository.toLowerCase()+'/pull/'+number
    const id=repository.toLowerCase()+'/'+number
    const target=await this.host.project(project)
    const source=await this.host.source(project,repository,expected,false,this.budget.record)
    const revision=await readTieredRevision(source.api,url)
    if (!revision || !source.owner || !target.reviewers.length) throw new Error('Choose your own open same-repository PR and configure Linux reviewers.')
    const refs={head:revision.headRef,base:revision.baseRef}
    const pull={url,head:revision.head,base:revision.base,refs}
    const checkRequest=()=>{
      if (!current()) throw new Error('Linux review request changed.')
      // Pause keeps the queue revision valid. Return this unclaimed PR to the queue for resume.
      if (this.host.paused(project)) throw new ReviewCapacityBusy('Automatic work is paused.')
    }
    const checked=await this.check(target,pull)
    checkRequest()
    const me=await source.api('user') as {id:number}
    checkRequest()
    if (this.closed || !validLinuxPull(pull,checked) || !checked.inspection || String(me.id)!==String(checked.snapshot.actorId)
      || !this.host.allowed(project,target.workspace,target.settings)
      || this.has(repository,number))
      throw new Error('Check GitHub identity, Linux reviewer capacity, existing reservations and automatic work.')
    const capacity = this.host.reviewerCapacityError?.(target.reviewers.length)
    if (capacity) throw new ReviewCapacityBusy(capacity)
    if (!this.host.capacity(project,repository,number)) throw new ReviewCapacityBusy('Waiting for Linux reviewer capacity.')
    const previous=this.list().find(job=>job.id===id)
    const key=keyOf(checked)
    if (previous?.history.includes(key)) throw new Error('This revision already has a Linux review claim. Check Tasks and the PR.')
    const session=randomUUID()
    if (previous?.path) this.db.prepare('INSERT OR IGNORE INTO interrupted VALUES (?,?,?,?)')
      .run(previous.session,previous.workspace,previous.identity,previous.path)
    const task=this.host.tasks.submitted(session,project,'Linux review of '+repository+' #'+number,
      {repositoryPath:target.workspace,pullUrl:url,origin:'automation',reviewOnly:true})
    const job:Job={id,project,session,task:task.id,workspace:target.workspace,settings:target.settings,owner:source.owner,
      identity:checked.pin.identity,url,refs,actor:String(me.id),state:'watching',history:previous?.history??[],
      headCounts:previous?.headCounts??{},headLimits:previous?.headLimits??{},limit:previous?.limit??PR_LOOP_LIMIT,
      unpublished:previous?.unpublished??[],published:previous?.published??[]}
    try {this.save(job)} catch(error){this.host.tasks.finish(task.id,'cancelled');throw error}
    this.host.changed()
    void this.poll(job).catch(()=>this.host.changed())
  }
  async tick() {
    if (this.budget.limited()) return
    // The monitor ticks every minute. At high usage, skip every other background pass.
    this.skipBusyTick=this.budget.lastHour()>BUSY_CALLS_PER_HOUR && !this.skipBusyTick
    if (this.skipBusyTick) return
    await Promise.all(this.list().map(job=>this.poll(job)))
  }
  private async poll(job:Job) {
    // End tracking revokes permission to work, but an outstanding receipt still needs a read-only check.
    const receiptOnly = !this.active(job) && !!job.pending
    if (this.polling.has(job.id) || job.state==='held' || (!receiptOnly && !this.active(job))) return
    this.polling.add(job.id)
    let stopped=false
    let worker:ReturnType<Project['reviewer']>|undefined
    // No checkout exists until we send reviewer-open. A failed close leaves ownership uncertain.
    let checkoutOutstanding=false
    const current=()=>!stopped && (receiptOnly ? !this.closed : this.active(job)) && this.host.allowed(job.project,job.workspace,receiptOnly ? undefined : job.settings)
    const guard=()=>{if(!current()) throw new Error('Review paused or changed.')}
    try {
      // A temporary pause also disallows the workspace. A settings mismatch alone
      // needs the person's attention, while the original consent and claims stay pinned.
      if (!current()) {
        if (!receiptOnly && this.host.allowed(job.project,job.workspace))
          this.note(job,'Reviewer settings changed. Restore the approved settings or end tracking and start a new review with the changed settings.','blocked')
        return
      }
      if (job.state==='running' || job.path) {
        job.state='held'
        this.save(job)
        this.note(job,'Review interrupted. Inspect the Linux checkout and PR before continuing. '+(job.path??''),'needs-input')
        return
      }
      const {repository,number}=parseGithubPullUrl(job.url)
      const source=await this.host.source(job.project,repository,job.owner,false,this.budget.record)
      guard()
      if (source.owner!==job.owner) throw new Error('Linux account changed.')
      // A posted comment belongs to the PR, independent of the current checkout,
      // branch names or open state. Reconcile it before checking for new work.
      if (job.pending) {
        const receipt=await readGithubReceipt(source.api,repository,number,job.actor,job.pending.body)
        guard()
        if (receipt==='published') job.published=[...job.published??[],job.pending.key]
        else if (!receiptOnly) throw new Error('Unknown publication outcome.')
        // End tracking can release a complete negative lookup, never the claim.
        delete job.pending
        job.state=receiptOnly?'ended':'watching'
        this.save(job)
        this.host.changed()
        if (receiptOnly) return
      }
      const metadata=await readGithubPullMetadata(source.api,repository,number)
      if (!metadata.open) {
        guard()
        job.state='ended'
        this.save(job)
        this.host.tasks.automationStatus(job.task,'ready','The PR closed. Review monitoring has stopped.')
        this.host.changed()
        return
      }
      guard()
      if (metadata.branch!==job.refs.head || metadata.baseBranch!==job.refs.base) {
        this.note(job,'The PR branches changed. Check the PR, then end tracking and start a new review if needed.','blocked')
        return
      }
      const target=await this.host.project(job.project)
      guard()
      if (target.workspace!==job.workspace || target.settings!==job.settings) throw new Error('Linux settings changed.')
      const pull:LinuxPull={url:job.url,identity:job.identity,refs:job.refs,head:metadata.head,base:metadata.base}
      const read=async()=>{
        guard()
        const revision=await readTieredRevision(source.api,job.url)
        if (!revision || revision.headRef!==job.refs.head || revision.baseRef!==job.refs.base)
          throw new Error('PR changed.')
        if (revision.head!==pull.head || revision.base!==pull.base) throw new Error('PR revision changed.')
        const check=await this.check(target,pull,guard)
        guard()
        if (!check.inspection || !validLinuxPull(pull,check) || String(check.snapshot.actorId)!==job.actor) throw new Error('Linux identity changed.')
        return check
      }
      const first=await read()
      const key=keyOf(first)
      if (job.extension && (job.extension.head!==pull.head || job.history.includes(key))) {
        delete job.extension
        this.save(job)
      }
      if (job.history.includes(key)) {
        if (job.unpublished?.includes(key)) this.note(job,'No findings. Comment not posted. Watching for updates.','ready')
        else if (!job.published?.includes(key)) this.note(job,'Review completion is unverified. Check the PR. Watching for new input.','needs-input')
        else this.note(job,'Reviewed '+pull.head.slice(0,12)+'. Watching for updates and marked replies.','ready')
        return
      }
      const count=job.headCounts?.[pull.head]??0
      const headLimit=job.headLimits?.[pull.head]??3
      if (job.history.length>=(job.limit??PR_LOOP_LIMIT) || count>=headLimit) {
        const extendable=job.history.length<PR_LOOP_MAX_LIMIT
        if (extendable && !job.extension) {
          job.extension={id:'linux-review:'+randomUUID(),head:pull.head}
          this.save(job)
        }
        this.note(job,extendable ? 'Review limit reached for '+pull.head.slice(0,12)+'. Waiting for your decision.' :
          'Review limit reached. Check the PR.','needs-input')
        return
      }
      const capacity = this.host.reviewerCapacityError?.(target.reviewers.length)
      if (capacity) { this.note(job, capacity, 'blocked'); return }
      if (!this.host.capacity(job.project,repository,number)) return
      guard()
      this.running.set(job.id,{project:job.project,stop(){stopped=true;worker?.close()}})
      this.host.changed()
      const fresh=async()=>{
        const checked=await read()
        if (keyOf(checked)!==key) throw new Error('PR input changed.')
        return checked
      }
      target.checkReviewers?.()
      // Save the budget and deduplication key in the same durable claim, before opening a reviewer.
      if (job.history.length) job.headCounts={...job.headCounts,[pull.head]:count+1}
      job.history.push(key)
      job.state='running'
      this.save(job)
      this.note(job,'Reviewing '+pull.head.slice(0,12)+' in Linux.')
      const comments:string[]=[]
      let clean=true
      for (const reviewer of target.reviewers) {
        const {pin,snapshot}=await fresh()
        guard()
        worker=target.reviewer()
        checkoutOutstanding=true
        try {
          const path=await worker.call({op:'reviewer-open',code:pin,reviewer},guard)
          if (!/^\/tmp\/copilot-local-review-[A-Za-z0-9]{6}$/.test(path)) throw new Error('Invalid checkout.')
          job.path=path
          this.save(job)
          await fresh()
          const reply=await worker.call({op:'reviewer-turn',turn:{mode:'pr',kind:'post',round:1,changes:'',snapshot:'',
            post:JSON.stringify({url:job.url,head:pull.head,base:pull.base,reviewContext:snapshot.reviewContext}),
            replies:JSON.stringify(snapshot.items)}},guard)
          const verdict=linuxVerdict(reply,'['+reviewer.cli+']',pull.head,pull.base,randomUUID(),false)
          if (verdict.kind!=='approved') clean=false
          comments.push(verdict.body.replace(/^Approved at [a-f0-9]+/,'No findings'))
        } finally {
          try {
            await worker.call({op:'reviewer-close'})
            delete job.path
            checkoutOutstanding=false
            this.save(job)
          } finally {worker.close();worker=undefined}
        }
      }
      const body='Linux PR review\n\n'+comments.join('\n\n')
      await fresh()
      if (clean && !await this.host.confirm(job.project,job.url,body,current)) {
        job.unpublished=[...job.unpublished??[],key]
        job.state='watching'
        this.save(job)
        this.note(job,'No findings. Comment not posted. Watching for updates.','ready')
        return
      }
      await fresh()
      guard()
      const remote=await target.client().call({op:'pull-publish',pull,actor:job.actor,body},guard,async()=>{
        if (!current() || job.pending) return false
        // Persist before granting the single write. A refusal before this point cannot have posted.
        job.pending={body,pull,key}
        job.state='publishing'
        this.save(job)
        return true
      })
      if (!exactLinuxPost((await read()).snapshot,remote,body)) throw new Error('Unverified publication.')
      job.published=[...job.published??[],key]
      delete job.pending
      job.state='watching'
      this.save(job)
      this.note(job,'Review posted. Watching for updates and marked replies.','ready')
    } catch (error) {
      const limited=this.budget.backoff(error)
      if (this.closed) return
      if (job.pending) this.note(job,'Publication uncertain. Check the PR. Desktop will reconcile without posting again.','needs-input')
      else if (!job.path && !checkoutOutstanding && job.state==='running') {
        // A worker can reject a late push before it asks for authorization. Poll the live key again,
        // without replaying the failed claim or assuming the old review was ever published.
        job.state='watching'
        this.save(job)
        this.note(job,'Review stopped before publication. Watching for PR updates.','needs-input')
      } else if (job.state==='running') {
        job.state='held'
        this.save(job)
        this.note(job,'Review stopped after the claim. Check Linux reviewers and the PR. '+(job.path??''),'needs-input')
      } else if (limited) this.note(job,'GitHub rate limit reached. Review polling will resume in five minutes.','blocked')
      else if (error instanceof CliDisabledError) this.note(job,error.message,'blocked')
      else this.note(job,'Start WSL, run gh auth login, check project trust and fetch both PR branches.','blocked')
    } finally {
      if (this.running.delete(job.id)) this.host.changed()
      this.polling.delete(job.id)
    }
  }
}
