import { useState } from 'react'
import { automationSummary, refusalFilter } from './AutomationRuleStatus.js'
import type { JSX } from 'react'
import type { WorkflowTask, TaskAction, TaskArtifact } from '../../main/workflow-types.js'
import type { DesktopSessionTab, WorkspaceProfile } from '../../main/types.js'
import type { TieredReviewSettings } from '../../main/tiered-review-settings.js'
import type { TieredReviewView } from '../../main/tiered-review.js'
import { isTaskConversation, tabSupportsTaskReporting } from '../../main/workflow-capabilities.js'
import { WorkflowSessionLink } from './WorkflowSessionLink.js'
import type { FollowupGrant,FollowupDefault } from '../../main/workflow-followups.js'
import { ReviewPrForm, TaskFollowups } from './WorkflowFollowups.js'
import { TieredReviewResults } from './TieredReviewResults.js'

export function WorkflowTasks({ tasks, error, notice, followups=[],prPosts=[],defaults=[],tabs=[],warnings=[],
  projectSchedules=[],automation,profiles=[],activeProfileId, tieredReviewDefault, tieredReviews=[] }: {
  tasks: readonly WorkflowTask[]; error?: string | null; notice?: string | null; followups?: readonly FollowupGrant[]
  prPosts?: readonly import('../../main/types.js').PrPostView[]; defaults?: readonly FollowupDefault[]
  tabs?: readonly DesktopSessionTab[]; warnings?: readonly { tabId: string; message: string }[]
  projectSchedules?: import('../../main/types.js').DesktopState['projectSchedules']
  automation?: import('../../main/types.js').DesktopState['workflowAutomation']
  profiles?: readonly WorkspaceProfile[]; activeProfileId?: string | null | undefined
  tieredReviewDefault?: TieredReviewSettings | undefined; tieredReviews?: readonly TieredReviewView[]
}): JSX.Element | null {
  const [failure, setFailure] = useState<string | null>(null)
  const [historyLimit, setHistoryLimit] = useState(50)
  const [sessionChoice,setSessionChoice]=useState(''),[title,setTitle]=useState(''),[pending,setPending]=useState(false)
  // Task records follow Copilot sessions: another CLI's conversation is not in Copilot's store, so it is never offered.
  const known=tabs.filter(isTaskConversation)
  const notices = warnings.filter(warning => known.some(tab => tab.id === warning.tabId))
  const selected=known.find(tab=>tab.id===sessionChoice)??known[0]
  const linuxProjects = new Map(profiles.filter(p=>p.wsl && !p.general).map(p=>[p.id,p.name]))
  const schedules = projectSchedules.filter(row=>linuxProjects.has(row.projectId) && row.history.length)
  const rules = automation?.rules.filter(rule=>linuxProjects.has(rule.projectId)) ?? []
  const ruleIds = new Set(rules.map(rule=>rule.id))
  const showRefusal = refusalFilter(rules)
  const launches = automation?.previews.filter(item=>ruleIds.has(item.ruleId)
    && (showRefusal(item) || ['uncertain','launching','started'].includes(item.state))) ?? []
  const hasTieredWorkspace = profiles.some(profile => !profile.general && (profile.tieredReview?.tier ?? tieredReviewDefault?.tier ?? 'existing') !== 'existing')
  if (!linuxProjects.size && !tasks.length && !error && !notice && !known.length && !hasTieredWorkspace && !tieredReviews.length) return null
  const finish = (id: string, action: TaskAction): void => {
    setFailure(null)
    void window.copilotDesktop.taskAction(id, action).catch(() => setFailure('The task could not be updated. Try again.'))
  }
  const chooseTask=(tabId:string,replace:boolean):void=>{
    if(!title.trim()||pending)return
    setFailure(null);setPending(true)
    void window.copilotDesktop.createTask(tabId,title.trim(),replace).then(()=>setTitle('')).catch(error=>setFailure(error instanceof Error?error.message:'The task could not be created.')).finally(()=>setPending(false))
  }
  const active = tasks.filter(task => task.outcome !== 'completed' && task.outcome !== 'cancelled')
  const history = tasks.filter(task => task.outcome === 'completed' || task.outcome === 'cancelled')
  const renderArtifacts=(artifacts:readonly TaskArtifact[]=[]):JSX.Element[]=>artifacts.map((artifact,index)=><p key={index}>{artifact.kind==='url'
    ?<button type="button" title={artifact.value} onClick={()=>{void window.copilotDesktop.openExternalUrl(artifact.value).catch(()=>setFailure('The artifact could not be opened.'))}}>{artifact.label} · {artifact.value}</button>
    :<span>{artifact.label}: {artifact.value}</span>}</p>)
  const renderTasks = (items: readonly WorkflowTask[]): JSX.Element => <ul>{items.map(task => {
    const linux = task.repositoryPath?.startsWith('wsl:')
    const tab = linux
      ? tabs.find(t=>!t.remote && t.wslDistro && t.workspaceProfileId===task.projectId && t.lastSessionId===task.sessionId)
      : known.find(t=>t.lastSessionId===task.sessionId)
    return <li key={task.id}>
      <strong>{task.title}</strong><span>{task.outcome}{task.awaitingSubmission ? ' · Awaiting submitted work' : ''}</span><p>{task.summary}</p>
      {task.question && <p><strong>Question:</strong> {task.question}</p>}
      <details><summary>Task details</summary>
        <p>{task.request || 'The original submitted request is not available for this manually tracked task.'}</p>
        <p>Origin: {task.origin ?? 'human'}{task.createdAt ? ` · Created ${new Date(task.createdAt).toLocaleString()}` : ''}</p>
        {task.completion&&<p>{task.completion.kind==='person'?'Completed by the person':`Verified merged: ${task.completion.repository} #${task.completion.number} · Head ${task.completion.head}`} · {new Date(task.completion.at).toLocaleString()}</p>}
        {task.repositoryPath && <p>Repository: {task.repositoryPath}</p>}
        {!task.reviewOnly && task.resources&&<p>Session: {task.resources.session} · Worktree: {task.resources.worktree}{task.resources.checkedAt?` (checked ${new Date(task.resources.checkedAt).toLocaleTimeString()})`:''}</p>}
        {task.worktreePath && <p>Last recorded worktree: {task.worktreePath}{task.branch ? ` · ${task.branch}` : ''}</p>}
        {task.comparisonGroup && <p>Comparison group: {task.comparisonGroup}</p>}
        {task.meetingIds?.length ? <p>Review meetings: {task.meetingIds.join(', ')}</p> : null}
        {task.pullUrl && <button type="button" onClick={() => { void window.copilotDesktop.openExternalUrl(task.pullUrl!).catch(() => setFailure('The PR could not be opened.')) }}>Open PR</button>}
        {renderArtifacts(task.artifacts)}
        {(task.reports?.length ?? 0) > 0 && <details><summary>Report history · {task.reports!.length}</summary>
          {task.reports!.map((report,index)=><div key={index}><strong>{report.outcome}</strong><p>{report.summary}</p>{report.question&&<p>{report.question}</p>}
            {renderArtifacts(report.artifacts)}
            {report.validation.map((check,n)=><p key={n}>{check.name}: {check.status}{check.revision ? ` · ${check.revision}` : ''}</p>)}
          </div>)}
        </details>}
      </details>
      {!task.reviewOnly && <WorkflowSessionLink sessionId={task.sessionId} task={task} tabs={tabs} onError={setFailure} />}
      {task.validation.map((check, index) => <span key={index}>{check.name}: {check.status}{check.revision ? ` · ${check.revision}` : ''}</span>)}
      {task.outcome !== 'completed' && task.outcome !== 'cancelled' && <>
        <label>Recorded outcome<select value={task.outcome} onChange={event=>finish(task.id,event.target.value as TaskAction)}>
          {['unknown','working','needs-input','ready','blocked','failed'].map(value=><option key={value} value={value}>{value}</option>)}
        </select></label>
        {!task.reviewOnly && (() => {
          if(!tab)return linux ? null : <p>The session is not open. Open it from History to continue.</p>
          if (tabSupportsTaskReporting(tab)) return null
          return <p>Structured reports are unavailable. Set the outcome manually.</p>
        })()}
        {task.reviewOnly && task.reviewExtension && <button type="button" disabled={pending} onClick={async()=>{
          setFailure(null)
          setPending(true)
          try { await window.copilotDesktop.extendFollowup(task.reviewExtension!) }
          catch { setFailure('Could not extend this review. Check Tasks and try again.') }
          finally { setPending(false) }
        }}>Allow ten more</button>}
        <button type="button" onClick={() => finish(task.id, 'completed')}>Mark complete</button>
        <button type="button" title={task.reviewOnly ? 'Stop this review and monitoring' : 'End task tracking; the CLI session keeps running'} onClick={() => finish(task.id, 'cancelled')}>End tracking</button>
        {!task.reviewOnly && <TaskFollowups linux={!!linux} taskId={task.id} projectId={task.projectId} createdAt={task.createdAt} projectDefault={defaults.find(value=>value.projectId===task.projectId)} grant={followups.find(g=>g.taskId===task.id)} posts={prPosts} />}
      </>}
      {['completed','cancelled'].includes(task.outcome)&&<button type="button" title="Deletes only this local task record; sessions, files, worktrees and handoff evidence are kept" onClick={()=>{if(window.confirm(`Delete local task history for "${task.title}"? Its request copy and report history will be removed. Sessions, files, worktrees and handoff evidence are kept.`))finish(task.id,'delete')}}>Delete task history</button>}
    </li>})}</ul>
  return <details className="needs-you workflow-tasks"><summary>Tasks · {tasks.length}{notices.length > 0 ? ' · Check tracking' : ''}</summary>
    {failure && <p role="status">{failure}</p>}
    {error && <p role="status">{error}</p>}
    {notice && <p role="status">Last notice · {notice}</p>}
    {notices.map(({tabId, message}) => <p role="status" key={tabId}>
      <strong>{known.find(tab => tab.id === tabId)?.title}</strong> · {message}
    </p>)}
    {known.length>0&&<form onSubmit={event=>{
      event.preventDefault();const tab=selected;if(tab)chooseTask(tab.id,tasks.some(task=>task.sessionId===tab.lastSessionId&&!['completed','cancelled'].includes(task.outcome)))
    }}>
      <label>Session<select value={selected?.id} onChange={event=>setSessionChoice(event.target.value)}>{known.map(tab=><option key={tab.id} value={tab.id}>{tab.title}</option>)}</select></label>
      <label>Task title<input required maxLength={120} value={title} onChange={event=>setTitle(event.target.value)} /></label>
      <p>Track an existing conversation, or end its current task and start another at a verified idle, empty prompt. This records an Unknown outcome; it sends no input and grants no tools.</p>
      <button disabled={pending||!title.trim()} type="submit">{tasks.some(task=>task.sessionId===selected?.lastSessionId&&!['completed','cancelled'].includes(task.outcome))?'End current task and track another':'Track this conversation'}</button>
    </form>}
    {!!(schedules.length || rules.length) && <details>
      <summary>WSL automatic work</summary>
      {schedules.map(row=><p key={row.id}>{linuxProjects.get(row.projectId)} · {row.cli} schedule · {row.status} · {row.history[0]!.result}</p>)}
      {rules.map(rule=><p key={rule.id}>{rule.repository} · {rule.template} · Mode {rule.mode} · {automationSummary(rule)}</p>)}
      {launches.slice(0,10).map(item=><p key={item.id}>{item.title} · {item.state}{item.state==='preview' && item.refusal && ' · Last attempt · '+item.refusal}</p>)}
    </details>}
    <ReviewPrForm profiles={profiles} activeProfileId={activeProfileId} defaults={tieredReviewDefault} />
    <TieredReviewResults runs={tieredReviews} />
    {active.length > 0 && <><h3>Active · {active.length}</h3>{renderTasks(active)}</>}
    {history.length > 0 && <><h3>History · {history.length}</h3>{renderTasks(history.slice(0, historyLimit))}
      {history.length > historyLimit && <button type="button" onClick={() => setHistoryLimit(limit => limit + 50)}>Show more history</button>}
    </>}
  </details>
}
