import { useDisabledClis } from '../disabled-clis.js'
import { checkoutMessage } from '../../main/checkout-failure.js'
import {useEffect,useReducer,useState,type JSX} from 'react'
import {deliveryEfforts, deliverySettings, type CliRun, type IssueDelivery, type PullReview} from '../../main/automation-delivery.js'
import type {AutomationTemplate} from '../../main/workflow-automation-source.js'
import {DEFAULT_CONCURRENCY, DEFAULT_DAILY_LIMIT, MAX_CONCURRENCY, increasedLimit, startsToday, validConcurrency, validDailyLimit} from '../../main/automation-limits.js'
import {AUTO_CLI, AUTO_CLI_SCOPE, CLI_CHOICES, SESSION_CLIS, cliChoiceLabel, type SessionCliChoice} from '../../main/session-cli.js'
import {schedulePermissions} from '../../main/project-schedule-policy.js'
import type {CliModelOption} from '../../main/cli-model-catalog.js'
import { isWorkflowCliVersion, WORKFLOW_CLI_VERSION } from '../../main/workflow-capabilities.js'
import type {WorkspaceProfile} from '../../main/types.js'
import type {AutomationPolling,AutomationRule,AutomationPreview} from '../../main/workflow-automations.js'
import type { AutomationRuleView } from '../../main/automation-status.js'
import { AutomationRuleStatus, issueReference, refusalFilter } from './AutomationRuleStatus.js'
import type { IssueInspection } from '../../main/issue-launch-inspection.js'
import { WorkflowSessionLink, type WorkflowSessions } from './WorkflowSessionLink.js'

function previewHeading(preview:AutomationPreview):string {
  if(preview.pullReview){
    const pull=/^github\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)$/.exec(preview.key)
    return pull?'Review '+pull[1]+'#'+pull[2]+' with review-pr':preview.title
  }
  if(!preview.delivery){
    const ci=/^github\/[\w.-]+\/[\w.-]+\/ci\/([a-f0-9]{40})\/([a-f0-9]{24})$/.exec(preview.key)
    return ci?preview.title+' · Commit '+ci[1]!.slice(0,7)+' · Check '+ci[2]!.slice(0,6):preview.title
  }
  const issue=issueReference(preview.key)
  return issue ? 'Fix '+issue+' with deliver-pr' : 'Issue delivery · '+preview.key
}

const deliveryNotice='The session can edit files, run tests, push and open a PR. It may merge the issue’s PR after reviews and checks pass, then delete its task branches when safe.'
/** Auto has no model of its own: each CLI uses the project's. */
function ruleSettings(choice:IssueDelivery) {
  return [cliChoiceLabel(choice.cli),choice.model||'Project model',choice.reasoningEffort||'Project effort']
}
function deliveryDescription(choice:IssueDelivery) {
  return ['deliver-pr',...ruleSettings(choice)].join(' · ')
}

function reviewDescription(choice:PullReview) {
  return ['review-pr',...ruleSettings(choice),'Posts one review, never approves'].join(' · ')
}

const TRIGGERS:Record<AutomationTemplate,{label:string;actors:string;placeholder:string}>={
  'assigned-issue':{label:'New issue assigned to my GitHub account',actors:'Allowed assigner logins',placeholder:'teammate, trusted-bot[bot]'},
  'opened-pr':{label:'New pull request opened',actors:'Allowed pull request authors',placeholder:'teammate, trusted-bot[bot]'},
  'default-ci':{label:'Failed default-branch CI check',actors:'Allowed GitHub app slugs',placeholder:'github-actions'},
}
const newReview:PullReview={cli:SESSION_CLIS[0],model:'',reasoningEffort:''}

type DeliveryDraft = {enabled:boolean;choice:IssueDelivery}
const newDelivery:DeliveryDraft={enabled:false,choice:{cli:SESSION_CLIS[0],model:'',reasoningEffort:''}}

// Keep the draft while the trigger or action hides the fields. Only submit it when enabled.
export function deliveryDraft(state:DeliveryDraft,action:'reset'|'investigate'|'deliver-pr'|IssueDelivery):DeliveryDraft {
  if(action==='reset')return newDelivery
  if(typeof action==='string')return {...state,enabled:action==='deliver-pr'}
  return {enabled:true,choice:action}
}

interface CliFieldsProps<T extends PullReview> {
  choice:T;profile:WorkspaceProfile|undefined;models:CliModelOption[];available:SessionCliChoice[];onChange:(choice:T)=>void
}
function CliFields<T extends PullReview>({choice,profile,models,available,onChange}:CliFieldsProps<T>):JSX.Element {
  const blocked = useDisabledClis()
  const {cli}=choice
  return <>
    <label>CLI<select value={cli} onChange={e=>{
      const next=CLI_CHOICES.find(c=>c===e.target.value)
      if(next)onChange({...choice,cli:next,model:'',reasoningEffort:''})
    }}>
      {CLI_CHOICES.map(one=>{
        const disabled=one!==AUTO_CLI && blocked.includes(one)
        const unavailable=available.find(c=>c.cli===one)?.error
        return <option key={one} value={one} disabled={disabled || !!unavailable}>{cliChoiceLabel(one)}{disabled?' (disabled)':unavailable?' (unavailable)':''}</option>
      })}
    </select></label>
    {cli===AUTO_CLI
      ?<p>Each start uses the CLI with the most of its limit left at that time, with the project’s model for it. {AUTO_CLI_SCOPE}{profile&&<> {schedulePermissions(profile,AUTO_CLI)}. A CLI in read-only or plan mode is passed over.</>}</p>
      :<ModelFields choice={{...choice,cli}} profile={profile} models={models} onChange={changed=>onChange({...choice,...changed})}/>}
  </>
}

function ModelFields({choice,profile,models,onChange}:{choice:CliRun;profile:WorkspaceProfile|undefined;models:CliModelOption[];onChange:(choice:Pick<CliRun,'model'|'reasoningEffort'>)=>void}):JSX.Element {
  const current=profile?deliverySettings(profile,choice):choice
  const efforts=deliveryEfforts(choice.cli,models.find(m=>m.id===current.model))
  return <>
    {/* The list of models is for the CLIs on Windows. The ones in a WSL distribution can offer others. */}
    {profile?.wsl?<label>Model<input value={choice.model} maxLength={200} placeholder="Project default" onChange={e=>onChange({...choice,model:e.target.value.trim()})}/></label>
    :<label>Model<select value={choice.model} onChange={e=>onChange({...choice,model:e.target.value,reasoningEffort:''})}>
      <option value="">Project default</option>
      {choice.model&&!models.some(m=>m.id===choice.model)&&<option value={choice.model}>{choice.model}</option>}
      {models.map(m=><option key={m.id} value={m.id}>{m.label}</option>)}
    </select></label>}
    {deliveryEfforts(choice.cli).length>0&&<label>Reasoning effort<select value={choice.reasoningEffort} onChange={e=>onChange({...choice,reasoningEffort:e.target.value})}>
      <option value="">Project default</option><option value="default">Model default</option>
      {choice.reasoningEffort&&choice.reasoningEffort!=='default'&&!efforts.includes(choice.reasoningEffort)&&<option disabled value={choice.reasoningEffort}>{choice.reasoningEffort} (unavailable)</option>}
      {efforts.map(e=><option key={e} value={e}>{e}</option>)}
    </select></label>}
    {profile&&<p>{current.model||'CLI default'} · {current.reasoningEffort||'default'} effort · {schedulePermissions(profile,choice.cli)}</p>}
  </>
}

export function DeliveryFields(props:CliFieldsProps<IssueDelivery>):JSX.Element {
  return <>
    <CliFields {...props}/>
    <p>{deliveryNotice}</p>
  </>
}

export function PullReviewFields(props:CliFieldsProps<PullReview>):JSX.Element {
  return <>
    <CliFields {...props}/>
    <p>One review of each new pull request, in its own worktree and posted as {props.profile?.wsl?'the GitHub account signed in to gh in this WSL distribution':'your GitHub account'}. Later pushes are not reviewed again. The session is told never to approve, edit, push or merge; that is an instruction, not an enforced block, so check permission prompts in its tab.</p>
    {(props.choice.cli==='copilot'||props.choice.cli===AUTO_CLI)&&<p>Copilot asks whether to trust each new worktree folder, and the review waits for your answer. To answer once, start Copilot in the {props.profile?.wsl?props.profile.wsl.root+'.worktrees':'“<project>.worktrees”'} folder next to the project and choose to remember it.</p>}
    <p>A review that waits for a permission keeps its project slot. Drafts wait until they are ready for review. While this rule is Automatic, “review new PRs” in chat stays off for this repository.</p>
  </>
}

export function resolveAutomationProject(profiles:readonly (Pick<WorkspaceProfile,'id'>&{wsl?:unknown})[],selected:string,editing=false):string {
  if (profiles.some(profile=>profile.id===selected)) return selected
  return editing?'':((profiles.find(profile=>!profile.wsl)??profiles[0])?.id??'')
}
function RuleLimits({rule,pending,run,projectName}:{
  rule:AutomationRule;pending:boolean;run:(action:()=>Promise<unknown>)=>void;projectName:string
}):JSX.Element {
  const capacity=rule.capacity
  const initial=capacity?.limit??DEFAULT_CONCURRENCY
  const [daily,setDaily]=useState(String(rule.dailyLimit??DEFAULT_DAILY_LIMIT))
  const [unlimited,setUnlimited]=useState(rule.dailyLimit===null)
  const [slots,setSlots]=useState(String(initial))
  const next=unlimited?null:Number(daily)
  const count=Number(slots)
  const changed=next!==rule.dailyLimit||count!==initial
  return <>
    <p>{startsToday(rule)} of {rule.dailyLimit??'unlimited'} starts today (UTC) · {rule.launches} total</p>
    <details className="automation-limits">
      <summary>Limits</summary>
      <form onSubmit={event=>{
        event.preventDefault()
        if(!validDailyLimit(next)||!validConcurrency(count)||!changed)return
        const increase=increasedLimit(rule.dailyLimit,next)||count>initial
        if(increase&&!window.confirm(`Allow ${next??'unlimited'} starts per UTC day for this rule and ${count} simultaneous workers across ${projectName}? Queued work may start automatically and incur model costs.`))return
        run(()=>window.copilotDesktop.setAutomationLimits(rule.id,rule.revision,capacity?.version??'',next,count,increase))
      }}>
        <label>Daily starts for this rule<input type="number" min={1} max={Number.MAX_SAFE_INTEGER} required disabled={unlimited} value={daily} onChange={e=>setDaily(e.target.value)}/></label>
        <label><input type="checkbox" checked={unlimited} onChange={e=>setUnlimited(e.target.checked)}/> Unlimited daily starts</label>
        <label>Concurrent workers in {projectName}<input type="number" min={1} max={MAX_CONCURRENCY} required value={slots} onChange={e=>setSlots(e.target.value)}/></label>
        <p>Shared by all rules and follow-ups in this project. Issue delivery frees its slot when the CLI is idle after working and GitHub confirms the issue is closed. A review frees its slot after working and returning to idle, or when its tab ends. A tab can stay open after its slot is free.</p>
        {capacity&&count>capacity.tabLimit&&<p>The app also limits open sessions to {capacity.tabLimit} tabs.</p>}
        <button type="submit" disabled={pending||!changed||!validDailyLimit(next)||!validConcurrency(count)}>Save limits</button>
      </form>
    </details>
  </>
}

function enableAutomatic(rule:AutomationRule):Promise<void> {
  const limit=rule.capacity?.limit??DEFAULT_CONCURRENCY
  const confirm=increasedLimit(DEFAULT_DAILY_LIMIT,rule.dailyLimit)||limit>DEFAULT_CONCURRENCY
  if(confirm&&!window.confirm(`Enable Automatic with ${rule.dailyLimit??'unlimited'} starts per UTC day and ${limit} shared project slots? Model costs are not capped.`))return Promise.resolve()
  return window.copilotDesktop.automationAction(rule.id,'automatic',rule.revision,rule.capacity?.version??'',confirm)
}

export function IssueLaunchReport({report,preview,tabs,tasks,disabled,retry,onError}: WorkflowSessions & {
  report:IssueInspection; preview:AutomationPreview; disabled:boolean; retry(confirmation:string):void; onError(message:string):void
}) {
  const open=(url:string)=>{void window.copilotDesktop.openExternalUrl(url).catch(()=>onError('The GitHub link could not be opened.'))}
  const {confirmation}=report
  return <div className="issue-launch-report">
    {report.history.map(a=><div key={a.id}>
      <strong>{new Date(a.at).toLocaleString()} · {a.stage}</strong>
      <p>{a.reason}</p>
      {a.name&&<p>Worktree and branch · <code>{a.name}</code></p>}
      {a.tabId&&<p>Original tab · {a.tabId}</p>}
      {a.sessionId&&<p>Session · {a.sessionId}</p>}
      {a.taskId&&<p>Task · {a.taskId}</p>}
      {a.deliveryId&&<p>Delivery · {a.deliveryId}</p>}
    </div>)}
    <button type="button" onClick={()=>open(report.issueUrl)}>Open {issueReference(preview.key)}</button>
    {report.tabs.map(id=><button key={id} type="button" onClick={()=>{
      void window.copilotDesktop.activateTab(id).catch(()=>onError('This tab is no longer available. Inspect again.'))
    }}>Open matching tab · {id}</button>)}
    {report.sessions.map(id=><WorkflowSessionLink key={id} sessionId={id} tabs={tabs} tasks={tasks}
      linuxProject={report.linuxProject} label="Open matching session" onError={onError}/>)}
    {report.pulls.map(url=><button type="button" key={url} onClick={()=>open(url)}>Related PR · {url.slice(19)}</button>)}
    {report.notes.map(note=><p key={note}>{note}</p>)}
    {report.blockers.length>0&&<div role="status">
      <strong>Retry unavailable</strong>
      {report.blockers.map(reason=><p key={reason}>{reason}</p>)}
      <p>Ownership stays with this launch. Check Tasks, sessions and Git → Branches before continuing existing work.</p>
      {report.legacy&&<p>Desktop cannot retry older launches. Only after independently verifying that no work started,
        {preview.delivery?' run deliver-pr with the issue URL in a project CLI tab.':' open a read-only session to investigate manually.'}</p>}
    </div>}
    {confirmation&&<div>
      <p>No earlier handoff or conflicting work found. Retry rechecks the issue and uses one start for today.</p>
      {preview.delivery&&<p>{deliveryNotice}</p>}
      <button type="button" disabled={disabled} onClick={()=>{
        if(window.confirm('Retry '+previewHeading(preview)+' for the current assignment? '+(preview.delivery?deliveryNotice:'This starts a read-only investigation.')))
          retry(confirmation)
      }}>Retry issue launch</button>
    </div>}
  </div>
}

function IssueRecovery({preview,tabs,tasks,paused}:WorkflowSessions & {preview:AutomationPreview;paused:boolean}) {
  const [report,setReport]=useState<IssueInspection>()
  const [pending,setPending]=useState(false)
  const [error,setError]=useState('')
  const inspect=async(confirmation?:string)=>{
    setPending(true)
    setError('')
    setReport(undefined)
    try {
      if(confirmation)await window.copilotDesktop.retryIssueLaunch(preview.id,confirmation)
      else setReport(await window.copilotDesktop.inspectIssueLaunch(preview.id))
    } catch(e){setError(e instanceof Error?e.message:'Could not check this launch. Inspect again.')}
    finally{setPending(false)}
  }
  return <div>
    <p>Desktop kept this issue’s reservation. It will not retry automatically.</p>
    <button type="button" data-inspect-issue disabled={pending} onClick={()=>void inspect()}>{pending?'Checking launch…':report?'Inspect again':'Inspect issue launch'}</button>
    {error&&<p role="alert">{error}</p>}
    {report&&<IssueLaunchReport preview={preview} report={report} tabs={tabs} tasks={tasks} disabled={paused||pending}
      retry={value=>void inspect(value)} onError={setError}/>}
  </div>
}

function lastPoll(at:number|null):string {
  return at===null?'None this session':new Date(at).toLocaleString()
}

export function WorkflowAutomations({tabs,tasks,profiles,rules,previews,polling,paused,pausedProjects,error,installedCliVersion}:WorkflowSessions & {polling?:AutomationPolling|undefined;installedCliVersion?:string|null;profiles:WorkspaceProfile[];rules:AutomationRuleView[];previews:AutomationPreview[];paused:boolean;pausedProjects:string[];error?:string|null}):JSX.Element {
  const [project,setProject]=useState(resolveAutomationProject(profiles,'')),[repository,setRepository]=useState(''),[template,setTemplate]=useState<AutomationTemplate>('assigned-issue'),[actors,setActors]=useState('')
  const [failure,setFailure]=useState<string|null>(null),[pending,setPending]=useState(false),[limit,setLimit]=useState(30)
  const [target,setTarget]=useState<string>()
  const byId=new Map(previews.map(p=>[p.id,p]))
  const showRefusal=refusalFilter(rules)
  useEffect(()=>{
    if(!target)return
    const index=previews.findIndex(p=>p.id===target)
    if(index>=limit){setLimit(index+1);return}
    const entry=document.getElementById('automation-preview-'+target)
    if(entry){
      const element=entry.querySelector<HTMLElement>('[data-inspect-issue]:enabled')??entry.querySelector('summary')??entry
      element.focus({preventScroll:true})
      element.scrollIntoView({block:'center'})
    }
    setTarget(undefined)
  },[target,previews,limit])
  const [editing,setEditing]=useState<string|undefined>(undefined)
  const [draft,setDelivery]=useReducer(deliveryDraft,newDelivery)
  const [review,setReview]=useState<PullReview>(newReview)
  const delivery=template==='assigned-issue'&&draft.enabled?draft.choice:undefined
  const pullReview=template==='opened-pr'?review:undefined
  const resetEditor=()=>{setEditing(undefined);setDelivery('reset');setReview(newReview)}
  const [models,setModels]=useState<CliModelOption[]>([])
  const [available,setAvailable]=useState<SessionCliChoice[]>([])
  const selectedProject=resolveAutomationProject(profiles,project,editing!==undefined)
  useEffect(()=>{if(project!==selectedProject)setProject(selectedProject)},[project,selectedProject])
  const profile=profiles.find(p=>p.id===selectedProject)
  const cli=(delivery??pullReview)?.cli
  const linux=!!profile?.wsl
  const wrongProject=linux&&!!delivery&&delivery.cli!=='copilot'
  useEffect(()=>{
    setModels([])
    setAvailable([])
    if(!cli||!selectedProject||wrongProject)return
    let active=true
    void window.copilotDesktop.listSessionClis(selectedProject).then(rows=>{if(active)setAvailable(rows)})
      .catch(()=>{if(active)setFailure('Could not check available CLIs')})
    if(!linux&&cli!==AUTO_CLI)void window.copilotDesktop.automationModels(cli).then(rows=>{if(active)setModels(rows)})
      .catch(()=>{if(active)setFailure('Could not load this CLI’s models')})
    return ()=>{active=false}
  },[cli,selectedProject,linux,wrongProject])
  const run=(action:()=>Promise<unknown>):void=>{setPending(true);setFailure(null);void action().catch(e=>setFailure(e instanceof Error?e.message:'Automation settings could not be saved')).finally(()=>setPending(false))}
  if(error||polling?.stopped)return <details className="workflow-automations">
    <summary>Automation · Polling stopped</summary>
    <p role="alert">{error??`${polling?.stopped} failed. ${polling?.reason??''} Desktop stopped automatic work, including schedules and follow-ups.`}</p>
    <p>Last successful poll (any rule this session) · {lastPoll(polling?.lastPoll??null)}</p>
    <p>Check disk space, file access and locks. Quit Desktop and restart it to verify storage before polling resumes.
      If storage is damaged, seek help restoring a verified backup. Deleting the database can start the same work twice.</p>
    {polling?.stopped&&(polling.pauseSaved?<p role="status">All automatic work will stay paused after restart.</p>:
      <button type="button" disabled={pending} onClick={()=>run(()=>window.copilotDesktop.pauseAutomatic(true))}>Keep paused after restart</button>)}
    {failure&&<p role="alert">Could not confirm the change. Check the saved settings after restarting Desktop.</p>}
  </details>
  const retrying=!!polling?.retries.length
  return <details className="workflow-automations"><summary>Automation · {paused?'Paused':retrying?'Retry pending':`${rules.length} ${rules.length===1?'rule':'rules'}`}</summary>
    {!linux && installedCliVersion && !isWorkflowCliVersion(installedCliVersion) && <p role="note">
      Automatic Copilot investigations and PR follow-ups in new Copilot sessions require CLI {WORKFLOW_CLI_VERSION}. Task tracking remains available.
    </p>}
    {failure&&<p role="alert">{failure}</p>}
    {polling?.retries.map(({scope,ruleId,retryAt,lastPoll:at})=>{
      const rule=rules.find(r=>r.id===ruleId)
      const project=profiles.find(p=>p.id===rule?.projectId)
      return <p role="status" key={ruleId??scope}>
        {rule&&<strong>{project?.name} · {rule.repository} · {rule.template}<br/></strong>}
        {scope} failed.{scope==='Worker release'&&' The slot remains in use.'} Next retry no earlier than {new Date(retryAt).toLocaleString()}.
        {' '}Last successful poll ({rule?'this rule':'any rule'} this session) · {lastPoll(at)}
      </p>
    })}
    <button type="button" disabled={pending} onClick={()=>run(()=>window.copilotDesktop.pauseAutomatic(!paused))}>{paused?'Resume all automatic work':'Pause all automatic work'}</button>
    <p>Pause applies to schedules, task follow-ups and rules, including in the tray. PR and CI rules start fresh on Resume.</p>
    <p>Resume checks pending work and missed issue assignments once both project and global automation are running.
      Automatic can start them. Preview waits for you. Re-enabling a rule after Off skips existing assignments.</p>
    <label>Project<select value={selectedProject} onChange={event=>setProject(event.target.value)}>{editing!==undefined&&!selectedProject&&<option value="" disabled>Choose a project</option>}{profiles.map(p=><option key={p.id} value={p.id}>{p.name}{p.wsl?' (WSL)':''}</option>)}</select></label>
    <button type="button" disabled={pending||!selectedProject} onClick={()=>run(()=>window.copilotDesktop.pauseAutomatic(!pausedProjects.includes(selectedProject),selectedProject))}>{pausedProjects.includes(selectedProject)?'Resume project':'Pause project'}</button>
    <form onSubmit={event=>{event.preventDefault();if(!selectedProject)return;run(async()=>{await window.copilotDesktop.configureAutomation(selectedProject,repository,template,actors.split(/[\s,]+/).filter(Boolean),editing,delivery,pullReview);resetEditor()})}}>
      <label>GitHub repository<input required value={repository} placeholder="owner/repository" onChange={event=>setRepository(event.target.value)} /></label>
      <label>Trigger<select value={template} onChange={event=>{setTemplate(event.target.value as typeof template);setDelivery('investigate')}}>{(Object.keys(TRIGGERS) as AutomationTemplate[]).map(key=><option key={key} value={key}>{TRIGGERS[key].label}</option>)}</select></label>
      {linux&&<p role="status">Rules use GitHub CLI in {profile?.wsl?.name}. Start the distribution to poll. WSL issue delivery requires Copilot to verify permission before pushing.</p>}
      <label>{TRIGGERS[template].actors}<input required value={actors} onChange={event=>setActors(event.target.value)} placeholder={TRIGGERS[template].placeholder} /></label>
      {template==='assigned-issue'&&<label>Action<select value={delivery?'deliver-pr':'investigate'} onChange={event=>{
        setDelivery(event.target.value==='deliver-pr'?'deliver-pr':'investigate')
      }}>
        <option value="investigate">Investigate (read-only)</option>
        <option value="deliver-pr">Fix issue with deliver-pr</option>
      </select></label>}
      {delivery&&<DeliveryFields choice={delivery} profile={profile} models={models} available={available} onChange={setDelivery}/>}
      {pullReview&&<PullReviewFields choice={pullReview} profile={profile} models={models} available={available} onChange={setReview}/>}
      <p>Preview starts nothing. {pullReview?
        'Automatic and Start PR review open an interactive session in a new worktree of the default branch. Pause prevents new starts and leaves review tabs open.':delivery?
        'Automatic and Start issue fix open a writable session in a separate worktree. Review permission prompts in the tab. Pause prevents new starts and leaves delivery tabs open.':
        'Automatic and Start run a read-only Copilot investigation in a dedicated worktree. Each turn has a ten-minute limit.'}</p>
      <p>Desktop can close the original idle tab after {pullReview ? 'verifying the posted review' : delivery
        ? 'GitHub confirms the issue was completed and the CLI finishes work' : 'the investigation ends and you mark it complete in Tasks'}.
        {' '}History and worktrees are kept. Tabs in use or restarted stay open.</p>
      <p>New rules default to three starts per UTC day. Set limits on the saved rule. Model costs are not capped.</p>
      <button disabled={pending||!selectedProject||wrongProject||!!((delivery||pullReview)&&(profile?.general||available.find(c=>c.cli===cli)?.error||(cli===AUTO_CLI&&available.length>0&&available.every(c=>c.error))))} type="submit">{editing?'Save changes in Preview':'Create Preview rule'}</button>
      {editing&&<button type="button" onClick={resetEditor}>Cancel editing</button>}
    </form>
    <ul>{rules.map(rule=><li key={rule.id}><strong>{rule.repository} · {rule.template}</strong><p>{rule.delivery?deliveryDescription(rule.delivery):rule.pullReview?reviewDescription(rule.pullReview):'Read-only investigation'}</p>
      {rule.delivery&&<p>{deliveryNotice} Pause leaves opened tabs running.</p>}
      {rule.pullReview&&<p>Interactive session · posts one review. Pause leaves opened tabs running.</p>}
      <p>Mode · <strong>{rule.mode}</strong> · Actors · {rule.actors.map(a=>a.login).join(', ')}</p>
      <AutomationRuleStatus rule={rule} previews={byId} heading={previewHeading} reveal={setTarget}/>
      {rule.nextCheckAt!==undefined&&rule.nextCheckAt!==rule.status?.source?.retryAt&&<p>Next discovery check no earlier than {new Date(rule.nextCheckAt).toLocaleString()}</p>}
      <RuleLimits key={rule.revision+'-'+rule.capacity?.version} rule={rule} pending={pending} run={run} projectName={profiles.find(p=>p.id===rule.projectId)?.name??'this project'}/>
      {!rule.status&&rule.mode==='automatic'&&rule.capacity&&rule.capacity.active>=rule.capacity.limit&&<p role="status">All project slots are in use. New work waits for a free slot.</p>}
      <button disabled={pending} type="button" onClick={()=>{setEditing(rule.id);setDelivery(rule.delivery??'reset');setReview(rule.pullReview??newReview);setProject(resolveAutomationProject(profiles,rule.projectId,true));setRepository(rule.repository);setTemplate(rule.template);setActors(rule.actors.map(a=>a.login).join(', '))}}>Edit rule</button>
      <button disabled={pending||rule.mode==='off'} type="button" onClick={()=>run(()=>window.copilotDesktop.automationAction(rule.id,'off',rule.revision))}>Off</button>
      <button disabled={pending||rule.mode==='preview'} type="button" onClick={()=>run(()=>window.copilotDesktop.automationAction(rule.id,'preview',rule.revision))}>Preview</button>
      <button disabled={pending||rule.mode==='automatic'} type="button" onClick={()=>run(()=>enableAutomatic(rule))}>Enable Automatic for new events</button>
      <button disabled={pending} type="button" onClick={()=>{if(window.confirm(`Delete the rule for ${rule.repository}? Its previews go with it. Sessions it started are kept.`))run(async()=>{await window.copilotDesktop.automationAction(rule.id,'delete');if(editing===rule.id)resetEditor()})}}>Delete rule</button>
    </li>)}</ul>
    <h3>Preview history · {previews.length}</h3>
    <ul className="automation-history">{previews.slice(0,limit).map(p=>{
      // Pending issue previews keep their revision across a pause.
      const rule=rules.find(r=>r.id===p.ruleId)
      const startable=p.state==='preview'&&!!rule&&rule.revision===p.revision&&rule.mode!=='off'
      const issuePaused=rule?.template==='assigned-issue'&&pausedProjects.includes(rule.projectId)
      return <li key={p.id} id={'automation-preview-'+p.id} tabIndex={-1}>
      <details open={p.state==='preview'}>
        <summary><strong>{previewHeading(p)}</strong> · {p.state}</summary>
        <p>{p.summary}</p>
      </details>
      {p.state==='preview'&&p.reviewRequired&&<p role="status">
        {p.reviewRequired==='changed'?'The issue text changed.':'The earlier preview could not verify the issue text.'}
        {' '}This summary may omit or redact changes. Review {issueReference(p.key)??p.key} on GitHub before starting manually.
      </p>}
      {p.delivery&&<p>{deliveryDescription(p.delivery)}{p.deliveryBranch&&' · '+p.deliveryBranch}</p>}
      {p.delivery&&startable&&<p>{deliveryNotice}</p>}
      {p.autoChoice&&<p>{p.autoChoice}</p>}
      {p.deliveryOutcome&&<p>Issue closed{p.deliveryOutcome==='closed'?'':' as '+p.deliveryOutcome.replace('_',' ')} · Worker slot released</p>}
      {p.pullReview&&<p>{reviewDescription(p.pullReview)}{p.worktreeName?' · Worktree '+p.worktreeName:''}</p>}
      {showRefusal(p)&&<p>Last attempt · {p.refusal}. No session or checkout was created. This refusal did not consume launch budget.
        {startable&&p.needsPerson==='start'&&' Fix this, then select Start PR review. It is not retried by itself.'}
        {startable&&p.needsPerson==='rule'&&' Change the project settings or this rule and save the rule. This preview then ends: to review this pull request, run review-pr with its URL in a CLI tab of this project.'}
      </p>}
      {p.pullReview&&p.state==='preview'&&!startable&&<p>This preview ended when its rule was saved, turned off or resumed. To review this pull request, run review-pr with its URL in a CLI tab of this project.</p>}
      {startable&&<button disabled={pending||paused||issuePaused} type="button" onClick={()=>run(()=>window.copilotDesktop.automationAction(p.id,'start'))}>{p.delivery?'Start issue fix':p.pullReview?'Start PR review':'Start selected preview'}</button>}
      {!p.delivery&&!p.pullReview&&p.sessionId&&<WorkflowSessionLink sessionId={p.sessionId} tabs={tabs} tasks={tasks}
        linuxProject={rule?.owner ? rule.projectId : undefined} label="Open task session" onError={setFailure} />}
      {startable&&p.nextRetryAt!==undefined&&<p>Next retry check no earlier than {new Date(p.nextRetryAt).toLocaleString()}</p>}
      {startable&&rule.status?.conditions.includes('daily')&&<p role="status">Daily limit reached. Check again after midnight UTC or raise the limit.</p>}
      {p.state==='limit'&&<p role="status">Skipped under the former lifetime limit.</p>}
      {p.state==='uncertain'&&p.checkoutFailure&&<p role="status">{checkoutMessage(p.checkoutFailure)}</p>}
      {p.state==='uncertain'&&(issueReference(p.key)
        ? <IssueRecovery preview={p} tabs={tabs} tasks={tasks} paused={paused||!!issuePaused||pending}/>
        : <p>Launch may have created a session or checkout. Inspect Tasks and sessions; this event will not be launched again automatically.</p>)}
    </li>})}</ul>
    {previews.length>limit&&<button type="button" onClick={()=>setLimit(n=>n+30)}>Show more previews</button>}
  </details>
}
