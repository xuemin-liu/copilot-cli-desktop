import { useDisabledClis } from '../disabled-clis.js'
import { useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { createPortal } from 'react-dom'
import type { DesktopState, WorkspaceProfile } from '../../main/types.js'
import type { ProjectScheduleInput, ScheduleAction } from '../../main/project-schedules.js'
import { schedulePermissions } from '../../main/project-schedule-policy.js'
import { AUTO_CLI, AUTO_CLI_SCOPE, CLI_CHOICES, cliChoiceLabel, type CliChoice, type SessionCliChoice } from '../../main/session-cli.js'
import { errorMessage } from '../errors.js'

type Row = NonNullable<DesktopState['projectSchedules']>[number]
interface Props {
  rows: Row[]
  profiles: WorkspaceProfile[]
  activeProfileId: string | null
  paused: boolean
  pausedProjects: string[]
  error: string | null
}

export function ProjectSchedules(props: Props): JSX.Element {
  const [open, setOpen] = useState(false)
  const held = props.rows.filter(row => row.status === 'held').length
  const active = props.rows.filter(row => row.status === 'active').length
  return <>
    <button className="project-schedules-button" type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      Schedules <span>{props.error ? 'Unavailable' : held ? held + ' held' : props.paused ? 'Paused' : active + ' active'}</span>
    </button>
    {open && createPortal(<ScheduleDialog {...props} close={() => setOpen(false)} />, document.body)}
  </>
}

function suggestedTime(): string {
  const date = new Date(Date.now() + 30 * 60000)
  return new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16)
}

export function loadScheduleClis(projectId:string, list:(id:string)=>Promise<SessionCliChoice[]>,
  accept:(choices:SessionCliChoice[])=>void, fail:(error:unknown)=>void) {
  let active=true
  if (projectId) void list(projectId).then(choices=>{if(active)accept(choices)},error=>{if(active)fail(error)})
  return ()=>{active=false}
}

export function ScheduleDialog({ rows, profiles, activeProfileId, paused, pausedProjects, error, close }: Props & { close(): void }): JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null)
  const projects = profiles.filter(p => !p.general)
  const [projectId, setProject] = useState(projects.find(p => p.id === activeProfileId)?.id ?? projects[0]?.id ?? '')
  const disabledClis = useDisabledClis()
  const [cli, setCli] = useState<CliChoice>('copilot')
  const [available, setAvailable] = useState<{projectId:string; choices:SessionCliChoice[]}>()
  const choices = available?.projectId === projectId ? available.choices : []
  const [kind, setKind] = useState<ProjectScheduleInput['timing']['kind']>('once')
  const [when, setWhen] = useState(suggestedTime)
  const [time, setTime] = useState('09:00')
  const [minutes, setMinutes] = useState('60')
  const [text, setText] = useState('')
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState('')
  const [creating, setCreating] = useState(!rows.length)
  const project = projects.find(p => p.id === projectId)
  const ready = choices.some(c => (cli === AUTO_CLI || c.cli === cli) && !c.error && !disabledClis.includes(c.cli))
  const blocked = (id: string) => paused || pausedProjects.includes(id)

  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])
  useEffect(() => {
    setFailure('')
    setAvailable(undefined)
    return loadScheduleClis(projectId, id => window.copilotDesktop.listSessionClis(id),
      choices => setAvailable({projectId, choices}), e => setFailure(errorMessage(e)))
  }, [projectId])

  async function execute(work: () => Promise<void>) {
    setPending(true)
    setFailure('')
    try { await work() } catch (e) { setFailure(errorMessage(e)) } finally { setPending(false) }
  }
  function create() {
    const timing = kind === 'once' ? { kind, at: new Date(when).getTime() }
      : kind === 'daily' ? { kind, time } : { kind, minutes: Number(minutes) }
    void execute(async () => {
      await window.copilotDesktop.createProjectSchedule({ projectId, cli, text, timing })
      setText('')
      setCreating(false)
      setWhen(suggestedTime())
    })
  }
  function action(row: Row, command: ScheduleAction) {
    if (command === 'delete' && !window.confirm('Delete this schedule and its history? Open sessions will keep running.')) return
    void execute(() => window.copilotDesktop.projectScheduleAction(row.id, command))
  }
  return <dialog ref={dialog} className="input-dialog switch-agent-dialog project-schedules" aria-labelledby="project-schedule-heading"
    onCancel={event => { event.preventDefault(); close() }}>
    <header><h2 id="project-schedule-heading">Project schedules</h2><button type="button" onClick={close}>Close</button></header>
    <p>Each run opens a new session in the project folder while Desktop is running. For an existing Copilot conversation, use the Keep going button in its header.</p>
    {(failure || error) && <p role="alert">{failure || error}</p>}
    {creating ? <form onSubmit={event => { event.preventDefault(); create() }}>
      <div className="switch-agent-fields">
        <label>Project<select required value={projectId} onChange={e => setProject(e.target.value)}>
          {!project && <option value="">Choose a project</option>}
          {projects.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select></label>
        <label>CLI<select value={cli} onChange={e => setCli(e.target.value as CliChoice)}>
          {CLI_CHOICES.map(id => <option key={id} value={id} disabled={id !== AUTO_CLI && disabledClis.includes(id)}>{cliChoiceLabel(id)}{id !== AUTO_CLI && disabledClis.includes(id) ? ' (disabled)' : choices.find(c => c.cli === id)?.error ? ' (unavailable)' : ''}</option>)}
        </select></label>
        <label>Frequency<select value={kind} onChange={e => setKind(e.target.value as typeof kind)}>
          <option value="once">Once</option><option value="every">Interval</option><option value="daily">Daily</option>
        </select></label>
        {kind === 'once' ? <label>Local date and time<input type="datetime-local" required value={when} onChange={e => setWhen(e.target.value)} /></label>
          : kind === 'daily' ? <label>Local time<input type="time" required value={time} onChange={e => setTime(e.target.value)} /></label>
          : <label>Every (minutes)<input type="number" required min={15} max={10080} value={minutes} onChange={e => setMinutes(e.target.value)} /></label>}
      </div>
      <label>Prompt<textarea required rows={4} maxLength={4000} value={text} onChange={e => setText(e.target.value)} placeholder="Check the latest CI run and summarize failures" /></label>
      {project ? <p>{project.wsl ? project.wsl.name + ' · ' + project.wsl.root : project.path} · {schedulePermissions(project, cli)}</p> : <p>Add or select a project first.</p>}
      {cli === AUTO_CLI && <p>Each run uses the CLI with the most of its limit left at that time. {AUTO_CLI_SCOPE}</p>}
      <p>CLI settings and usage charges apply. Prompts are saved locally and visible in process arguments. Leave out secrets.</p>
      {blocked(projectId) && <p>Automatic work is paused. Resume it under Automation to run schedules.</p>}
      <div className="input-dialog-actions">
        {rows.length > 0 && <button type="button" onClick={() => setCreating(false)}>Cancel</button>}
        <button type="submit" className="primary-button" disabled={!project || !!error || pending || !text.trim() || !ready}>Create schedule</button>
      </div>
    </form> : <button type="button" className="primary-button" onClick={() => setCreating(true)}>New schedule</button>}
    {[...rows].sort((a, b) => (a.next ?? Infinity) - (b.next ?? Infinity)).map(row => <article key={row.id}>
      <header><strong>{projects.find(p => p.id === row.projectId)?.name ?? 'Project unavailable'} · {cliChoiceLabel(row.cli)}</strong>
        <span>{blocked(row.projectId) && row.status === 'active' ? 'Automatic work paused' : row.status}</span></header>
      <div>{row.preview}</div>
      <p>{row.timing.kind === 'every' ? 'Every ' + row.timing.minutes + ' min' : row.timing.kind === 'daily' ? 'Daily at ' + row.timing.time : 'Once'}
        {row.next !== null && row.status === 'active' && ' · Next ' + new Date(row.next).toLocaleString()} · {row.permissions}</p>
      {row.history.length > 0 && <details><summary>{row.history[0]?.result} · History ({row.history.length})</summary>
        {row.history.map(run => <p key={run.id}>{new Date(run.at).toLocaleString()} · {run.result}{run.choice && ' · ' + run.choice}</p>)}
      </details>}
      <div className="input-dialog-actions">
        {row.status === 'active' && <button disabled={pending} onClick={() => action(row, 'pause')}>Pause</button>}
        {row.status === 'paused' || row.status === 'held' && row.timing.kind !== 'once'
          ? <button disabled={pending} onClick={() => action(row, 'resume')}>Resume</button> : null}
        {row.status === 'held' && row.timing.kind === 'once' && <button disabled={pending || blocked(row.projectId)} onClick={() => action(row, 'run')}>Run now</button>}
        <button disabled={pending} onClick={() => action(row, 'delete')}>Delete</button>
      </div>
    </article>)}
  </dialog>
}
