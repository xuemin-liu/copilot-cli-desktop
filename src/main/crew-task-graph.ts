import { randomUUID } from 'node:crypto'
import { parseSafeHttpUrl } from './external-targets.js'
import { isValidSessionId } from './session-id.js'

const MAX_TASKS = 32
const MAX_DEPS = 8
const MAX_ATTEMPTS = 6
const MAX_ARTIFACTS = 64
const MAX_ARTIFACTS_PER_ATTEMPT = 4
const MAX_TITLE = 120
const MAX_INSTRUCTIONS = 2_000
const MAX_NOTE = 1_000
const MAX_ARTIFACT_VALUE = 1_024
const MAX_CONCURRENCY = 32
const MAX_MINUTES = 120
const REQUEST_ID = /^[a-zA-Z0-9_-]{1,80}$/
const GIT_COMMIT = /^(?:[a-fA-F0-9]{7,40}|[a-fA-F0-9]{64})$/
const OUTCOMES = ['active', 'succeeded', 'failed', 'interrupted', 'stopped'] as const
const ARTIFACT_KINDS = ['text', 'link', 'commit'] as const

type Outcome = typeof OUTCOMES[number]
type ArtifactKind = typeof ARTIFACT_KINDS[number]
export type CrewTaskStatus = Outcome | 'ready' | 'waiting' | 'blocked' | 'unassigned'

export interface CrewTaskOwner {
  id: string
  title: string
}

export interface CrewArtifact {
  id: string
  requestId: string
  kind: ArtifactKind
  title: string
  value: string
  publishedAt: number
}

export interface CrewAttempt {
  id: string
  owner: CrewTaskOwner
  claimedAt: number
  deadline: number
  outcome: Outcome
  endedAt: number | null
  note: string
  artifacts: CrewArtifact[]
}

export interface CrewTask {
  id: string
  title: string
  instructions: string
  assigneeId: string | null
  prerequisites: string[]
  intent: 'queued' | 'attempted' | 'stopped'
  attempts: CrewAttempt[]
}

export interface CrewTaskBoard {
  mode: 'paused' | 'running'
  concurrency: number
  minutes: number
  tasks: CrewTask[]
}

export interface CrewTaskView extends CrewTask {
  status: CrewTaskStatus
}

export const newTaskBoard = (): CrewTaskBoard => ({ mode: 'paused', concurrency: 2, minutes: 30, tasks: [] })
export const latestAttempt = (task: CrewTask): CrewAttempt | undefined => task.attempts.at(-1)

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && isValidSessionId(value)
}

function integer(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

function timestamp(value: unknown): value is number {
  return integer(value, 0, 8_640_000_000_000_000)
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && value.trim().length > 0
}

function note(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_NOTE
}

function artifactValue(kind: unknown, value: unknown): value is string {
  if (!text(value, MAX_ARTIFACT_VALUE)) return false
  if (kind === 'text') return true
  if (kind === 'commit') return GIT_COMMIT.test(value)
  if (kind !== 'link') return false
  try { parseSafeHttpUrl(value); return true } catch { return false }
}

function validArtifact(value: unknown): value is CrewArtifact {
  return record(value) && identifier(value.id) && typeof value.requestId === 'string' && REQUEST_ID.test(value.requestId)
    && ARTIFACT_KINDS.some(kind => kind === value.kind) && text(value.title, MAX_TITLE) && artifactValue(value.kind, value.value)
    && timestamp(value.publishedAt)
}

function validAttempt(value: unknown): value is CrewAttempt {
  return record(value) && identifier(value.id) && record(value.owner) && identifier(value.owner.id) && text(value.owner.title, MAX_TITLE)
    && timestamp(value.claimedAt) && timestamp(value.deadline) && value.deadline > value.claimedAt
    && OUTCOMES.some(outcome => outcome === value.outcome) && note(value.note)
    && (value.outcome === 'active' ? value.endedAt === null : timestamp(value.endedAt))
    && Array.isArray(value.artifacts) && value.artifacts.length <= MAX_ARTIFACTS_PER_ATTEMPT && value.artifacts.every(validArtifact)
    && new Set(value.artifacts.map(artifact => artifact.requestId)).size === value.artifacts.length
}

function validDependencies(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= MAX_DEPS && value.every(identifier) && new Set(value).size === value.length
}

function validTask(value: unknown): value is CrewTask {
  if (!record(value) || !identifier(value.id) || !text(value.title, MAX_TITLE) || !text(value.instructions, MAX_INSTRUCTIONS)
    || (value.assigneeId !== null && !identifier(value.assigneeId))
    || (value.intent !== 'queued' && value.intent !== 'attempted' && value.intent !== 'stopped')
    || !validDependencies(value.prerequisites) || !Array.isArray(value.attempts)
    || value.attempts.length > MAX_ATTEMPTS || !value.attempts.every(validAttempt)) return false
  const attempts = value.attempts
  if (value.intent === 'queued' && (attempts.length >= MAX_ATTEMPTS || attempts.at(-1)?.outcome === 'succeeded')) return false
  if (value.intent === 'attempted' && !attempts.length) return false
  return attempts.every((attempt, index) => attempt.outcome !== 'active'
    || (value.intent === 'attempted' && index === attempts.length - 1 && attempt.owner.id === value.assigneeId))
}

function validGraph(tasks: CrewTask[]): boolean {
  const byId = new Map(tasks.map(task => [task.id, task]))
  if (byId.size !== tasks.length) return false
  const visiting = new Set<string>()
  const visited = new Set<string>()
  function visit(id: string): boolean {
    if (visited.has(id)) return true
    const current = byId.get(id)
    if (!current || visiting.has(id)) return false
    visiting.add(id)
    if (!current.prerequisites.every(visit)) return false
    visiting.delete(id)
    visited.add(id)
    return true
  }
  return tasks.every(task => visit(task.id))
}

export function isTaskBoard(value: unknown): value is CrewTaskBoard {
  if (!record(value) || (value.mode !== 'paused' && value.mode !== 'running')
    || !integer(value.concurrency, 1, MAX_CONCURRENCY) || !integer(value.minutes, 1, MAX_MINUTES)
    || !Array.isArray(value.tasks) || value.tasks.length > MAX_TASKS || !value.tasks.every(validTask) || !validGraph(value.tasks)) return false
  const attempts = value.tasks.flatMap(task => task.attempts)
  const active = attempts.filter(attempt => attempt.outcome === 'active')
  const artifacts = attempts.flatMap(attempt => attempt.artifacts)
  return new Set(attempts.map(attempt => attempt.id)).size === attempts.length
    && new Set(active.map(attempt => attempt.owner.id)).size === active.length
    && artifacts.length <= MAX_ARTIFACTS && new Set(artifacts.map(artifact => artifact.id)).size === artifacts.length
}

function findTask(board: CrewTaskBoard, id: unknown): CrewTask {
  const task = board.tasks.find(task => task.id === id)
  if (!task) throw new Error('This Crew task is unavailable.')
  return task
}

export function taskViews(board: CrewTaskBoard, members: ReadonlySet<string>): CrewTaskView[] {
  const byId = new Map(board.tasks.map(task => [task.id, task]))
  const statuses = new Map<string, CrewTaskStatus>()
  function visit(task: CrewTask): CrewTaskStatus {
    const seen = statuses.get(task.id)
    if (seen) return seen
    const status = calculate(task)
    statuses.set(task.id, status)
    return status
  }
  function calculate(task: CrewTask): CrewTaskStatus {
    if (task.intent === 'stopped') return 'stopped'
    if (task.intent === 'attempted') return latestAttempt(task)!.outcome
    const prerequisites = task.prerequisites.map(id => visit(byId.get(id)!))
    if (prerequisites.some(status => ['blocked', 'failed', 'interrupted', 'stopped', 'unassigned'].includes(status))) return 'blocked'
    if (task.assigneeId === null || !members.has(task.assigneeId)) return 'unassigned'
    return prerequisites.every(status => status === 'succeeded') ? 'ready' : 'waiting'
  }
  return board.tasks.map(task => ({ ...task, status: visit(task) }))
}

function assignee(value: unknown, members: ReadonlySet<string>): string | null {
  if (value === null) return null
  if (!identifier(value) || !members.has(value)) throw new Error('Select a current Crew member.')
  return value
}

export function saveTask(board: CrewTaskBoard, input: unknown, members: ReadonlySet<string>): string {
  if (!record(input) || !text(input.title, MAX_TITLE) || !text(input.instructions, MAX_INSTRUCTIONS)
    || !validDependencies(input.prerequisites)) throw new Error('Enter a title, instructions, and up to eight prerequisites.')
  const current = input.id === undefined ? undefined : findTask(board, input.id)
  if (current?.attempts.length) throw new Error('This task has been claimed. Its instructions and prerequisites are fixed.')
  if (!current && board.tasks.length >= MAX_TASKS) throw new Error('A Crew can keep up to 32 tasks. Remove an unused draft or start a new Crew.')
  const task: CrewTask = {
    id: current?.id ?? randomUUID(), title: input.title.trim(), instructions: input.instructions.trim(),
    assigneeId: assignee(input.assigneeId, members), prerequisites: [...input.prerequisites], intent: current?.intent ?? 'queued', attempts: [],
  }
  const graph = current ? board.tasks.map(candidate => candidate.id === task.id ? task : candidate) : [...board.tasks, task]
  if (!validGraph(graph)) throw new Error('Choose existing prerequisites without creating a cycle.')
  board.tasks = graph
  return task.id
}

export function assignTask(board: CrewTaskBoard, taskId: unknown, memberId: unknown, members: ReadonlySet<string>): void {
  const task = findTask(board, taskId)
  const outcome = latestAttempt(task)?.outcome
  if (outcome === 'active' || outcome === 'succeeded') throw new Error('Only incomplete tasks that are not active can be reassigned.')
  task.assigneeId = assignee(memberId, members)
}

export function deleteDraft(board: CrewTaskBoard, taskId: unknown): void {
  const task = findTask(board, taskId)
  if (task.attempts.length) throw new Error('Only an unused draft can be deleted.')
  if (board.tasks.some(candidate => candidate.prerequisites.includes(task.id))) throw new Error('Remove this task from its dependents first.')
  board.tasks = board.tasks.filter(candidate => candidate.id !== task.id)
}

export function configureTasks(board: CrewTaskBoard, concurrency: unknown, minutes: unknown): void {
  if (!integer(concurrency, 1, MAX_CONCURRENCY) || !integer(minutes, 1, MAX_MINUTES)) {
    throw new Error('Choose 1 to 32 concurrent attempts and a deadline from 1 to 120 minutes.')
  }
  board.concurrency = concurrency
  board.minutes = minutes
}

function settle(attempt: CrewAttempt, outcome: Exclude<Outcome, 'active'>, message: string, now: number): void {
  attempt.outcome = outcome
  attempt.note = message
  attempt.endedAt = now
}

export function stopTask(task: CrewTask, now: number): void {
  const attempt = latestAttempt(task)
  if (task.intent !== 'queued' && attempt?.outcome !== 'active') return
  if (attempt?.outcome === 'active') settle(attempt, 'stopped', 'Stopped in Desktop.', now)
  task.intent = 'stopped'
}

export function controlTasks(board: CrewTaskBoard, action: unknown, taskId: unknown, now: number): void {
  switch (action) {
    case 'start': board.mode = 'running'; return
    case 'pause': board.mode = 'paused'; return
    case 'cancel':
      board.mode = 'paused'
      for (const task of board.tasks) stopTask(task, now)
      return
    case 'stop': stopTask(findTask(board, taskId), now); return
    case 'retry': {
      const task = findTask(board, taskId)
      const attempt = latestAttempt(task)
      if (task.intent === 'queued' || attempt?.outcome === 'active' || attempt?.outcome === 'succeeded') {
        throw new Error('Only a failed, stopped, or interrupted task can be retried.')
      }
      if (task.attempts.length >= MAX_ATTEMPTS) throw new Error('This task has reached its attempt limit. Create a rework task.')
      task.intent = 'queued'
      return
    }
    default: throw new Error('Invalid Crew task action.')
  }
}

export function removeTaskMember(board: CrewTaskBoard, memberId: string, now: number): boolean {
  let changed = false
  for (const task of board.tasks) {
    if (task.assigneeId !== memberId) continue
    const attempt = latestAttempt(task)
    if (attempt?.outcome === 'succeeded') continue
    if (attempt?.outcome === 'active') settle(attempt, 'interrupted', 'The member was removed from Crew.', now)
    task.assigneeId = null
    changed = true
  }
  return changed
}

export function reconcileTasks(board: CrewTaskBoard, now: number, restart: boolean): boolean {
  let changed = false
  for (const task of board.tasks) {
    const attempt = latestAttempt(task)
    if (attempt?.outcome !== 'active' || (!restart && attempt.deadline > now)) continue
    settle(attempt, 'interrupted', restart ? 'Desktop restarted before the attempt finished.' : 'The attempt reached its deadline.', now)
    changed = true
  }
  if (restart && changed) board.mode = 'paused'
  return changed
}

export function nextTaskDeadline(board: CrewTaskBoard): number {
  return board.tasks.reduce((earliest, task) => {
    const attempt = latestAttempt(task)
    return attempt?.outcome === 'active' ? Math.min(earliest, attempt.deadline) : earliest
  }, Infinity)
}

function handoff(board: CrewTaskBoard, task: CrewTask, attempt: CrewAttempt) {
  const prerequisites = task.prerequisites.map(id => {
    const previous = findTask(board, id)
    const done = latestAttempt(previous)
    return { id, title: previous.title, artifacts: done?.outcome === 'succeeded' ? done.artifacts : [] }
  })
  return { taskId: task.id, title: task.title, instructions: task.instructions, attemptId: attempt.id,
    claimedAt: attempt.claimedAt, deadline: attempt.deadline, prerequisites }
}

function activeTasks(board: CrewTaskBoard) {
  return board.tasks.flatMap(task => {
    const attempt = latestAttempt(task)
    return attempt?.outcome === 'active' ? [{ task, attempt }] : []
  })
}

function freeTaskSlots(board: CrewTaskBoard, active: ReturnType<typeof activeTasks>): number {
  return board.mode === 'running' ? Math.max(0, board.concurrency - active.length) : 0
}

function readyTask(board: CrewTaskBoard, memberId: string, members: ReadonlySet<string>) {
  return taskViews(board, members).find(task => task.assigneeId === memberId && task.status === 'ready')
}

export function taskWakeSlots(board: CrewTaskBoard, memberId: string, members: ReadonlySet<string>): number {
  const active = activeTasks(board)
  const slots = freeTaskSlots(board, active)
  if (!slots || active.some(({ attempt }) => attempt.owner.id === memberId)) return 0
  return readyTask(board, memberId, members) ? slots : 0
}

export function claimTask(board: CrewTaskBoard, owner: CrewTaskOwner, members: ReadonlySet<string>, now: number) {
  const active = activeTasks(board)
  const previous = active.find(({ attempt }) => attempt.owner.id === owner.id)
  if (previous) return { value: previous.attempt.deadline > now ? handoff(board, previous.task, previous.attempt) : null, changed: false } as const
  if (!freeTaskSlots(board, active)) return { value: null, changed: false } as const
  const ready = readyTask(board, owner.id, members)
  if (!ready) return { value: null, changed: false } as const
  const task = findTask(board, ready.id)
  const attempt: CrewAttempt = {
    id: randomUUID(), owner: { ...owner }, claimedAt: now, deadline: now + board.minutes * 60_000,
    outcome: 'active', endedAt: null, note: '', artifacts: [],
  }
  task.intent = 'attempted'
  task.attempts.push(attempt)
  return { value: handoff(board, task, attempt) }
}

function ownedAttempt(board: CrewTaskBoard, ownerId: string, attemptId: unknown): CrewAttempt {
  for (const task of board.tasks) {
    const attempt = latestAttempt(task)
    if (!attempt || attempt.id !== attemptId || attempt.owner.id !== ownerId) continue
    if (task.intent === 'attempted' || (task.intent === 'stopped' && attempt.outcome === 'stopped')) return attempt
  }
  throw new Error('This Crew attempt is no longer current for this member.')
}

export function finishTask(board: CrewTaskBoard, ownerId: string, attemptId: unknown, outcome: 'succeeded' | 'failed', message: unknown, now: number) {
  if (!note(message)) throw new Error('Enter a task note of up to 1,000 characters.')
  const attempt = ownedAttempt(board, ownerId, attemptId)
  if (attempt.outcome === outcome && attempt.note === message) return { value: attempt, changed: false } as const
  if (attempt.outcome !== 'active' || attempt.deadline <= now) throw new Error('This Crew attempt has ended or conflicts with the recorded outcome.')
  settle(attempt, outcome, message, now)
  return { value: attempt }
}

export function publishArtifact(board: CrewTaskBoard, ownerId: string, input: Record<string, unknown>, now: number) {
  const { attemptId, requestId, kind, title, value } = input
  if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId) || !text(title, MAX_TITLE)
    || !ARTIFACT_KINDS.some(item => item === kind) || !artifactValue(kind, value)) {
    throw new Error('Enter an artifact title and request ID with text, a safe HTTP link, or a Git commit ID.')
  }
  const attempt = ownedAttempt(board, ownerId, attemptId)
  if (attempt.outcome !== 'active' || attempt.deadline <= now) throw new Error('Only an active attempt can publish artifacts.')
  const known = attempt.artifacts.find(artifact => artifact.requestId === requestId)
  if (known) {
    if (known.kind !== kind || known.title !== title || known.value !== value) throw new Error('This request ID was used for a different artifact.')
    return { value: known, changed: false } as const
  }
  const total = board.tasks.flatMap(task => task.attempts).reduce((count, item) => count + item.artifacts.length, 0)
  if (attempt.artifacts.length >= MAX_ARTIFACTS_PER_ATTEMPT || total >= MAX_ARTIFACTS) throw new Error('The Crew artifact limit was reached.')
  const artifact: CrewArtifact = { id: randomUUID(), requestId, kind: kind as ArtifactKind, title, value, publishedAt: now }
  attempt.artifacts.push(artifact)
  return { value: artifact }
}
