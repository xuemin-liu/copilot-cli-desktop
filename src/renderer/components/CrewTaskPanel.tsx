import { useState } from 'react'
import type { FormEvent, JSX } from 'react'
import type { CrewDesktopView } from '../../main/crew.js'
import type { CrewArtifact, CrewAttempt, CrewTaskStatus, CrewTaskView } from '../../main/crew-task-graph.js'

type BoardView = NonNullable<CrewDesktopView['selected']>
type TaskAction = Parameters<typeof window.copilotDesktop.crew.updateTasks>[1]
type Draft = Parameters<typeof window.copilotDesktop.crew.saveTask>[1]

const DEFAULT_DRAFT: Draft = { title: '', instructions: '', assigneeId: null, prerequisites: [] }
const TASK_LABELS: Record<CrewTaskStatus, string> = {
  unassigned: 'Needs assignment', ready: 'Ready', waiting: 'Waiting for prerequisites', blocked: 'Blocked by prerequisites',
  active: 'Running', succeeded: 'Succeeded', failed: 'Failed', interrupted: 'Interrupted', stopped: 'Stopped',
}

export function CrewTaskPanel({ crew, pending, run }: {
  crew: BoardView
  pending: boolean
  run: (action: () => Promise<void>) => Promise<void>
}): JSX.Element {
  const [draft, setDraft] = useState<Draft | null>(null)
  const [settings, setSettings] = useState<{ concurrency: string; minutes: string } | null>(null)
  const { tasks, mode, concurrency, minutes } = crew.board
  const currentSettings = settings ?? { concurrency: String(concurrency), minutes: String(minutes) }
  const memberById = new Map(crew.members.map(member => [member.id, member]))
  const taskById = new Map(tasks.map(task => [task.id, task]))
  const draftAssignee = draft?.assigneeId && memberById.has(draft.assigneeId) ? draft.assigneeId : null
  const draftPrerequisites = draft?.prerequisites.filter(id => taskById.has(id)) ?? []

  const update = (action: TaskAction): void => { void run(() => window.copilotDesktop.crew.updateTasks(crew.id, action)) }

  function save(event: FormEvent): void {
    event.preventDefault()
    if (!draft) return
    void run(async () => {
      await window.copilotDesktop.crew.saveTask(crew.id, { ...draft, assigneeId: draftAssignee, prerequisites: draftPrerequisites })
      setDraft(null)
    })
  }

  function edit(task: CrewTaskView): void {
    setDraft({
      id: task.id, title: task.title, instructions: task.instructions, assigneeId: task.assigneeId, prerequisites: task.prerequisites,
    })
  }

  function saveSettings(event: FormEvent): void {
    event.preventDefault()
    void run(async () => {
      await window.copilotDesktop.crew.updateTasks(crew.id, {
        action: 'configure', concurrency: Number(currentSettings.concurrency), minutes: Number(currentSettings.minutes),
      })
      setSettings(null)
    })
  }

  const memberOptions = () => (
    <>
      <option value="">Unassigned</option>
      {crew.members.map(member => <option key={member.id} value={member.id}>{member.title} · {member.workspace}</option>)}
    </>
  )

  function showArtifact(artifact: CrewArtifact): JSX.Element {
    return (
      <li key={artifact.id}>
        <strong>{artifact.title}</strong>
        <p>{artifact.value}</p>
        <div className="crew-task-actions">
          <button type="button" disabled={pending} onClick={() => void run(() => window.copilotDesktop.copyText(artifact.value))}>Copy</button>
          {artifact.kind === 'link' && (
            <button type="button" disabled={pending} onClick={() => void run(() => window.copilotDesktop.openExternalUrl(artifact.value))}>Open link</button>
          )}
        </div>
      </li>
    )
  }

  function showAttempt(attempt: CrewAttempt): JSX.Element {
    return (
      <li key={attempt.id}>
        <strong>{attempt.owner.title} · {TASK_LABELS[attempt.outcome]}</strong>
        <span>Claimed {new Date(attempt.claimedAt).toLocaleString()}{attempt.endedAt === null
          ? ` · Due ${new Date(attempt.deadline).toLocaleString()}`
          : ` · Ended ${new Date(attempt.endedAt).toLocaleString()}`}</span>
        {attempt.note && <p>{attempt.note}</p>}
        {!!attempt.artifacts.length && <ul className="crew-task-artifacts">{attempt.artifacts.map(showArtifact)}</ul>}
      </li>
    )
  }

  return (
    <section className="crew-task-board" aria-label="Crew task board">
      <div className="crew-task-actions">
        <strong>{mode === 'running' ? 'Scheduling' : 'Paused'}</strong>
        <button type="button" className="primary-button" disabled={pending || !tasks.length}
          onClick={() => update({ action: mode === 'running' ? 'pause' : 'start' })}>
          {mode === 'running' ? 'Pause scheduling' : 'Start scheduling'}
        </button>
        <button type="button" disabled={pending || !tasks.some(task => task.intent === 'queued' || task.status === 'active')} onClick={() => {
          if (window.confirm('Cancel queued and active Crew tasks? Active CLI sessions will stay open.')) update({ action: 'cancel' })
        }}>Cancel work</button>
        <button type="button" disabled={pending || draft !== null} onClick={() => setDraft(DEFAULT_DRAFT)}>New task</button>
      </div>
      <details>
        <summary>Scheduling limits</summary>
        <form className="crew-task-actions crew-task-settings" onSubmit={saveSettings}>
          <label>Concurrent tasks
            <input type="number" min={1} max={32} required value={currentSettings.concurrency} disabled={pending}
              onChange={event => setSettings({ ...currentSettings, concurrency: event.target.value })} />
          </label>
          <label>Attempt deadline in minutes
            <input type="number" min={1} max={120} required value={currentSettings.minutes} disabled={pending}
              onChange={event => setSettings({ ...currentSettings, minutes: event.target.value })} />
          </label>
          <button type="submit" disabled={pending || !settings}>Save limits</button>
        </form>
      </details>
      {draft && (
        <form className="crew-task-editor" aria-label={draft.id ? 'Edit Crew task' : 'New Crew task'} onSubmit={save}>
          <label>Task title
            <input value={draft.title} required maxLength={120} disabled={pending} onChange={event => setDraft({ ...draft, title: event.target.value })} />
          </label>
          <label>Instructions
            <textarea value={draft.instructions} required maxLength={2000} disabled={pending}
              onChange={event => setDraft({ ...draft, instructions: event.target.value })} />
          </label>
          <label>Assigned member
            <select value={draftAssignee ?? ''} disabled={pending} onChange={event => setDraft({ ...draft, assigneeId: event.target.value || null })}>
              {memberOptions()}
            </select>
          </label>
          {tasks.some(task => task.id !== draft.id) && (
            <fieldset>
              <legend>Prerequisites</legend>
              {tasks.filter(task => task.id !== draft.id).map(task => (
                <label key={task.id} className="crew-task-prerequisite">
                  <input type="checkbox" checked={draftPrerequisites.includes(task.id)}
                    disabled={pending || (!draftPrerequisites.includes(task.id) && draftPrerequisites.length >= 8)}
                    onChange={event => setDraft({
                      ...draft, prerequisites: event.target.checked
                        ? [...draftPrerequisites, task.id] : draftPrerequisites.filter(id => id !== task.id),
                    })} />{task.title}
                </label>
              ))}
            </fieldset>
          )}
          <div className="crew-task-actions">
            <button type="submit" className="primary-button" disabled={pending}>Save task</button>
            <button type="button" disabled={pending} onClick={() => setDraft(null)}>Discard draft</button>
          </div>
        </form>
      )}
      {!tasks.length && !draft && <p>Create a task to assign it to a Crew member.</p>}
      <ol className="crew-task-list">
        {tasks.map(task => {
          const member = task.assigneeId ? memberById.get(task.assigneeId) : undefined
          const active = task.status === 'active'
          const finished = task.status === 'succeeded'
          const readyToRetry = task.intent !== 'queued' && !active && !finished
          return (
            <li key={task.id} className="crew-task-row">
              <div className="crew-message-header">
                <strong>{task.title}</strong>
                <span>{TASK_LABELS[task.status]}</span>
              </div>
              {member && <small>{member.title} · {member.workspace} · {member.waiting ? 'Waiting for work' : member.connected ? 'Connected' : 'Disconnected'}</small>}
              {!!task.prerequisites.length && <p>After {task.prerequisites.map(id => taskById.get(id)?.title ?? id).join(', ')}</p>}
              <p>{task.instructions}</p>
              {!active && !finished && (
                <label className="crew-task-assignee">Assignment
                  <select value={task.assigneeId ?? ''} disabled={pending}
                    onChange={event => update({ action: 'assign', taskId: task.id, assigneeId: event.target.value || null })}>
                    {memberOptions()}
                  </select>
                </label>
              )}
              <div className="crew-task-actions">
                {active && <button type="button" disabled={pending} onClick={() => update({ action: 'stop', taskId: task.id })}>Stop attempt</button>}
                {readyToRetry && <button type="button" disabled={pending} onClick={() => update({ action: 'retry', taskId: task.id })}>Retry</button>}
                {!task.attempts.length && <>
                  <button type="button" disabled={pending || draft !== null} onClick={() => edit(task)}>Edit draft</button>
                  <button type="button" disabled={pending || draft !== null || tasks.some(item => item.prerequisites.includes(task.id))}
                    onClick={() => update({ action: 'delete', taskId: task.id })}>Remove draft</button>
                </>}
              </div>
              {!!task.attempts.length && (
                <details open={active ? true : undefined}>
                  <summary>Attempts ({task.attempts.length})</summary>
                  <ol className="crew-task-attempts">{task.attempts.toReversed().map(showAttempt)}</ol>
                </details>
              )}
            </li>
          )
        })}
      </ol>
    </section>
  )
}
