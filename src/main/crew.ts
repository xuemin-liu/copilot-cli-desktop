import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { writeFileAtomic } from './atomic-file.js'
import { isValidSessionId } from './session-id.js'
import { SESSION_CLIS, type SessionCli } from './session-cli.js'
import {
  assignTask, claimTask, configureTasks, controlTasks, deleteDraft, finishTask, isTaskBoard, latestAttempt, newTaskBoard,
  nextTaskDeadline, publishArtifact, reconcileTasks, removeTaskMember, saveTask, taskViews, taskWakeSlots, type CrewTaskBoard, type CrewTaskView,
} from './crew-task-graph.js'
import type { CrewWakeOutcome } from './crew-wake.js'

const MAX_CREWS = 12
const MAX_MEMBERS = 32
const MAX_HISTORY = 250
const MAX_MESSAGE = 2_000
const MAX_LABEL = 120
const MAX_SENDS_PER_MINUTE = 20
const MAX_PAGE = 50
const ONE_MINUTE = 60_000
const REQUEST_ID = /^[a-zA-Z0-9_-]{1,80}$/
const PAIRING_CODE = /^[0-9A-F]{8}$/

export interface CrewTab {
  tabId: string
  workspaceId: string
  sessionId: string
  provider: SessionCli
  workspace: string
  title: string
  model: string | null
}

export interface CrewMember extends Omit<CrewTab, 'tabId'> {
  id: string
  joinedAfter: number
  idleWake?: CrewWakePreference
}

export const MAX_WAKE_MINUTES = 30

export interface CrewWakePreference {
  minutes: number
  inbox: boolean
}

export const supportsCrewWake = (provider: SessionCli): boolean => provider === 'claude' || provider === 'codex'

export interface CrewSummary {
  id: string
  objective: string
}

export interface CrewMessage {
  sequence: number
  sender: { id: string; title: string }
  recipient: { id: string; title: string } | null
  text: string
  sentAt: number
}

interface StoredMessage extends CrewMessage {
  requestId: string
}

interface MessagingCrew extends CrewSummary {
  members: CrewMember[]
  history: StoredMessage[]
  lastSequence: number
}

interface StoredCrew extends MessagingCrew {
  board: CrewTaskBoard
}

interface CrewFile {
  version: 2
  crews: StoredCrew[]
}

export interface CrewIdentity {
  crewId: string
  memberId: string
}

export interface CrewInboxPage {
  messages: CrewMessage[]
  nextCursor: number
  hasMore: boolean
  historyGap: boolean
}

export interface CrewDesktopView {
  url: string | null
  fallbackPort: boolean
  crews: CrewSummary[]
  tabs: CrewTab[]
  selected: {
    id: string
    members: Array<CrewMember & { connected: boolean; waiting: boolean; wake: CrewWakeOutcome | null }>
    timeline: CrewMessage[]
    board: Omit<CrewTaskBoard, 'tasks'> & { tasks: CrewTaskView[] }
  } | null
}

export const isPairingCode = (code: unknown): code is string => typeof code === 'string' && PAIRING_CODE.test(code)

export function sameCrewConversation(a: Omit<CrewTab, 'tabId'>, b: Omit<CrewTab, 'tabId'>): boolean {
  return a.workspaceId === b.workspaceId && a.provider === b.provider && a.sessionId === b.sessionId
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length <= max && value.trim().length > 0
}

function cursor(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function identifier(value: unknown): value is string {
  return typeof value === 'string' && isValidSessionId(value)
}

function validWakePreference(value: unknown): value is CrewWakePreference {
  return object(value) && cursor(value.minutes) && value.minutes >= 1 && value.minutes <= MAX_WAKE_MINUTES && typeof value.inbox === 'boolean'
}

function validMember(value: unknown): value is CrewMember {
  return object(value) && identifier(value.id) && text(value.workspaceId, 120) && identifier(value.sessionId)
    && SESSION_CLIS.some(provider => provider === value.provider)
    && text(value.workspace, MAX_LABEL) && text(value.title, MAX_LABEL) && (value.model === null || text(value.model, MAX_LABEL))
    && cursor(value.joinedAfter) && (value.idleWake === undefined || validWakePreference(value.idleWake))
}

function namedMember(value: unknown): boolean {
  return object(value) && identifier(value.id) && text(value.title, MAX_LABEL)
}

function validMessage(value: unknown): value is StoredMessage {
  return object(value) && cursor(value.sequence) && value.sequence > 0 && namedMember(value.sender)
    && (value.recipient === null || namedMember(value.recipient)) && text(value.text, MAX_MESSAGE)
    && cursor(value.sentAt) && value.sentAt <= 8_640_000_000_000_000
    && typeof value.requestId === 'string' && REQUEST_ID.test(value.requestId)
}

function validMessagingCrew(value: unknown): value is MessagingCrew {
  if (!object(value) || !identifier(value.id) || !text(value.objective, MAX_LABEL) || !cursor(value.lastSequence)
    || !Array.isArray(value.members) || value.members.length > MAX_MEMBERS || !value.members.every(validMember)
    || !Array.isArray(value.history) || value.history.length > MAX_HISTORY || !value.history.every(validMessage)) return false
  const lastSequence = value.lastSequence
  return new Set(value.members.map(member => member.id)).size === value.members.length
    && value.members.every(member => member.joinedAfter <= lastSequence)
    && value.history.every((message, index, history) => message.sequence === lastSequence - history.length + index + 1)
}

function validStoredCrew(value: unknown): value is StoredCrew {
  if (!object(value) || !validMessagingCrew(value) || !isTaskBoard(value.board)) return false
  const memberIds = crewMemberIds(value)
  return value.board.tasks.every(task => task.assigneeId === null || memberIds.has(task.assigneeId)
    || latestAttempt(task)?.outcome === 'succeeded')
}

function parseCrewFile(value: unknown): CrewFile {
  if (!object(value) || !Array.isArray(value.crews) || value.crews.length > MAX_CREWS) {
    throw new Error('Unsupported or invalid Crew data.')
  }
  const crews = value.crews
  if (value.version === 1 && crews.every(validMessagingCrew) && new Set(crews.map(crew => crew.id)).size === crews.length) {
    return { version: 2, crews: crews.map(crew => ({ ...crew, board: newTaskBoard() })) }
  }
  if (value.version === 2 && crews.every(validStoredCrew) && new Set(crews.map(crew => crew.id)).size === crews.length) {
    return { version: 2, crews }
  }
  throw new Error('Unsupported or invalid Crew data.')
}

function crewMemberIds(crew: MessagingCrew): ReadonlySet<string> {
  return new Set(crew.members.map(member => member.id))
}

function publicMessage({ sequence, sender, recipient, text, sentAt }: StoredMessage): CrewMessage {
  return { sequence, sender: { ...sender }, recipient: recipient && { ...recipient }, text, sentAt }
}

function findCrew(state: CrewFile, id: string): StoredCrew {
  const crew = state.crews.find(crew => crew.id === id)
  if (!crew) throw new Error('This Crew has been removed.')
  return crew
}

function findMember(crew: StoredCrew, id: string): CrewMember {
  const member = crew.members.find(member => member.id === id)
  if (!member) throw new Error('This Crew membership is no longer active.')
  return member
}

const publicMember = ({ id, title, workspace, provider, model }: CrewMember) => ({ id, title, workspace, provider, model })
type WakeChange = { kind: 'task' | 'inbox'; crewIds: readonly string[] }
type Mutation<T> = { value: T; changed?: false; committed?: () => void; wake?: WakeChange }

function inboxStart(crew: StoredCrew, member: CrewMember, after: unknown, limit: unknown = MAX_PAGE): number {
  if (!cursor(after) || after > crew.lastSequence || !cursor(limit) || limit < 1 || limit > MAX_PAGE) {
    throw new Error(`Use an afterSeq cursor from this Crew and a limit from 1 to ${MAX_PAGE}.`)
  }
  return Math.max(after, member.joinedAfter)
}

function visibleMessage(message: CrewMessage, memberId: string, start: number): boolean {
  return message.sequence > start && (message.recipient === null || message.recipient.id === memberId)
}

function wakeAvailability(crew: StoredCrew, member: CrewMember, after: unknown) {
  const start = after === undefined ? undefined : inboxStart(crew, member, after)
  return {
    slots: taskWakeSlots(crew.board, member.id, crewMemberIds(crew)),
    inbox: start !== undefined && crew.history.some(message => message.sender.id !== member.id && visibleMessage(message, member.id, start)),
    afterSeq: typeof after === 'number' ? after : undefined,
  }
}

type WakeObserver = (change: WakeChange, read: (identity: CrewIdentity, after: number | undefined) => ReturnType<typeof wakeAvailability> | null) => void

/** The Desktop owns one writer. Mutations only become visible after the atomic file replacement. */
export class CrewStore {
  private loaded: Promise<CrewFile> | null = null
  private writes: Promise<unknown> = Promise.resolve()
  private readonly recentSends = new Map<string, number[]>()
  private startup: Promise<void> | null = null
  private deadlineTimer: ReturnType<typeof setTimeout> | null = null
  private closed = false
  private revision = 0
  private readonly taskWaiters = new Set<() => void>()
  private wakeObserver: WakeObserver | undefined

  constructor(private readonly filename: string, private readonly now = Date.now) {}

  private load(): Promise<CrewFile> {
    this.loaded ??= readFile(this.filename, 'utf8').then(raw => {
      return parseCrewFile(JSON.parse(raw))
    }).catch((error: unknown): CrewFile => {
      if (object(error) && error.code === 'ENOENT') return { version: 2, crews: [] }
      this.loaded = null
      throw new Error(`Crew data could not be loaded. Check ${this.filename} and try again.`, { cause: error })
    })
    return this.loaded
  }

  private mutate<T>(change: (state: CrewFile) => Mutation<T>): Promise<T> {
    const operation = this.writes.then(async () => {
      const state = structuredClone(await this.load())
      const { value, changed, committed, wake } = change(state)
      if (changed !== false) {
        try { await writeFileAtomic(this.filename, JSON.stringify(state)) }
        catch (error) { throw new Error('Crew data could not be saved. Try again.', { cause: error }) }
        this.loaded = Promise.resolve(state)
        committed?.()
        if (wake) this.wakeObserver?.(wake, (identity, after) => {
          const crew = state.crews.find(candidate => candidate.id === identity.crewId)
          const member = crew?.members.find(candidate => candidate.id === identity.memberId)
          return crew && member ? wakeAvailability(crew, member, after) : null
        })
      }
      return value
    })
    this.writes = operation.catch(() => undefined)
    return operation
  }

  async flush(): Promise<void> { await this.writes }

  observeWake(observer?: WakeObserver): void { this.wakeObserver = observer }

  async withWakeAvailability<T>(identity: CrewIdentity, after: unknown,
    use: (member: CrewMember, availability: ReturnType<typeof wakeAvailability>) => T): Promise<T> {
    await this.readTaskState()
    return this.mutate(state => {
      const crew = findCrew(state, identity.crewId)
      const member = findMember(crew, identity.memberId)
      return { value: use(member, wakeAvailability(crew, member, after)), changed: false }
    })
  }

  setWakePreference(identity: CrewIdentity, preference: unknown): Promise<void> {
    return this.mutate(state => {
      const member = findMember(findCrew(state, identity.crewId), identity.memberId)
      if (preference === null) delete member.idleWake
      else {
        if (!supportsCrewWake(member.provider) || !validWakePreference(preference)) throw new Error('Choose a supported session and a wake lease from 1 to 30 minutes.')
        member.idleWake = { minutes: preference.minutes, inbox: preference.inbox }
      }
      return { value: undefined }
    })
  }

  async close(): Promise<void> {
    this.closed = true
    if (this.deadlineTimer) clearTimeout(this.deadlineTimer)
    this.deadlineTimer = null
    for (const wake of this.taskWaiters) wake()
    await this.flush()
  }

  initializeTasks(): Promise<void> {
    this.startup ??= this.reconcileBoards(true).catch(error => {
      this.startup = null
      throw error
    })
    return this.startup
  }

  private async reconcileBoards(restart: boolean): Promise<void> {
    await this.mutate(state => {
      const crewIds: string[] = []
      const now = this.now()
      for (const crew of state.crews) {
        if (reconcileTasks(crew.board, now, restart)) crewIds.push(crew.id)
      }
      if (crewIds.length) return { value: undefined, wake: { kind: 'task', crewIds }, committed: () => { this.notifyTaskChange(); this.scheduleDeadline(state) } }
      this.scheduleDeadline(state)
      return { value: undefined, changed: false }
    })
  }

  private scheduleDeadline(state: CrewFile): void {
    if (this.deadlineTimer) clearTimeout(this.deadlineTimer)
    this.deadlineTimer = null
    const next = state.crews.reduce((earliest, crew) => Math.min(earliest, nextTaskDeadline(crew.board)), Infinity)
    if (this.closed || !Number.isFinite(next)) return
    this.deadlineTimer = setTimeout(() => this.expireTasks(), Math.max(0, next - this.now()))
    this.deadlineTimer.unref()
  }

  private expireTasks(): void {
    this.deadlineTimer = null
    if (this.closed) return
    void this.reconcileBoards(false).catch(() => {
      if (this.closed || this.deadlineTimer) return
      this.deadlineTimer = setTimeout(() => this.expireTasks(), 5000)
      this.deadlineTimer.unref()
    })
  }

  private notifyTaskChange(): void {
    this.revision += 1
    for (const wake of this.taskWaiters) wake()
  }

  get taskRevision(): number { return this.revision }

  waitForTaskChange(previous: number, milliseconds: number, signal: AbortSignal): Promise<boolean> {
    if (this.closed || signal.aborted || milliseconds <= 0) return Promise.resolve(false)
    if (this.revision !== previous) return Promise.resolve(true)
    return new Promise(resolve => {
      const finish = (changed: boolean): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', abort)
        this.taskWaiters.delete(wake)
        resolve(changed)
      }
      const abort = (): void => finish(false)
      const wake = (): void => finish(!this.closed && !signal.aborted)
      const timer = setTimeout(abort, milliseconds)
      timer.unref()
      this.taskWaiters.add(wake)
      signal.addEventListener('abort', abort, { once: true })
    })
  }

  private async taskMutation<T>(crewId: string, change: (crew: StoredCrew, now: number) => Mutation<T>): Promise<T> {
    await this.initializeTasks()
    const outcome = await this.mutate<{ value: T } | { error: unknown }>(state => {
      if (this.closed) throw new Error('Crew is shutting down.')
      const crew = findCrew(state, crewId)
      const now = this.now()
      const expired = reconcileTasks(crew.board, now, false)
      const recovered = expired ? structuredClone(crew.board) : null
      const committed = (): void => { this.notifyTaskChange(); this.scheduleDeadline(state) }
      const wake = { kind: 'task', crewIds: [crewId] } as const
      try {
        const result = change(crew, now)
        const value = { value: result.value }
        return result.changed === false && !expired ? { value, changed: false } : { value, committed, wake }
      } catch (error) {
        // Persist expiry even when the caller tried to use the newly interrupted attempt.
        if (!recovered) throw error
        crew.board = recovered
        return { value: { error }, committed, wake }
      }
    })
    if ('error' in outcome) throw outcome.error
    return outcome.value
  }

  saveTask(crewId: string, input: unknown): Promise<string> {
    return this.taskMutation(crewId, crew => ({ value: saveTask(crew.board, input, crewMemberIds(crew)) }))
  }

  updateTaskBoard(crewId: string, input: unknown): Promise<void> {
    return this.taskMutation(crewId, (crew, now) => {
      if (!object(input)) throw new Error('Invalid Crew task request.')
      switch (input.action) {
        case 'assign': assignTask(crew.board, input.taskId, input.assigneeId, crewMemberIds(crew)); break
        case 'delete': deleteDraft(crew.board, input.taskId); break
        case 'configure': configureTasks(crew.board, input.concurrency, input.minutes); break
        default: controlTasks(crew.board, input.action, input.taskId, now)
      }
      return { value: undefined }
    })
  }

  private async readTaskState(): Promise<CrewFile> {
    await this.initializeTasks()
    const state = await this.load()
    const now = this.now()
    if (this.closed || !state.crews.some(crew => nextTaskDeadline(crew.board) <= now)) return state
    await this.reconcileBoards(false)
    return this.load()
  }

  async tasks(identity: CrewIdentity, offset: unknown = 0, limit: unknown = 8, taskId?: unknown) {
    const crew = findCrew(await this.readTaskState(), identity.crewId)
    findMember(crew, identity.memberId)
    const tasks = taskViews(crew.board, crewMemberIds(crew))
    if (!cursor(offset) || !cursor(limit) || limit < 1 || limit > 8) throw new Error('Choose a page size from 1 to 8 and a valid offset.')
    if (taskId !== undefined) {
      const task = tasks.find(task => task.id === taskId)
      if (!task || offset > task.attempts.length) throw new Error('Choose a task from this Crew and a valid attempt offset.')
      const { attempts, instructions: _instructions, ...summary } = task
      const page = attempts.slice(offset, offset + limit)
      const next = offset + page.length
      return { task: { ...summary, attempts: page }, nextOffset: next < attempts.length ? next : null }
    }
    if (offset > tasks.length) throw new Error('Choose a valid task offset.')
    const page = tasks.slice(offset, offset + limit)
    const next = offset + page.length
    const assigned = tasks.filter(task => task.assigneeId === identity.memberId)
    return {
      mode: crew.board.mode, concurrency: crew.board.concurrency,
      readyOrWaitingForPrerequisites: assigned.filter(task => task.status === 'ready' || task.status === 'waiting').length,
      tasks: page.map(({ instructions: _instructions, attempts, ...task }) => ({
        ...task, latestAttempt: attempts.at(-1) ?? null,
      })),
      nextOffset: next < tasks.length ? next : null,
    }
  }

  claim(identity: CrewIdentity, isCurrent: () => boolean) {
    return this.taskMutation(identity.crewId, (crew, now) => {
      if (!isCurrent()) throw new Error('Pair this connection with a current Desktop session.')
      const owner = findMember(crew, identity.memberId)
      return claimTask(crew.board, { id: owner.id, title: owner.title }, crewMemberIds(crew), now)
    })
  }

  finish(identity: CrewIdentity, attemptId: unknown, outcome: 'succeeded' | 'failed', note: unknown, isCurrent: () => boolean) {
    return this.taskMutation(identity.crewId, (crew, now) => {
      if (!isCurrent()) throw new Error('Pair this connection with a current Desktop session.')
      findMember(crew, identity.memberId)
      return finishTask(crew.board, identity.memberId, attemptId, outcome, note, now)
    })
  }

  publish(identity: CrewIdentity, input: Record<string, unknown>, isCurrent: () => boolean) {
    return this.taskMutation(identity.crewId, (crew, now) => {
      if (!isCurrent()) throw new Error('Pair this connection with a current Desktop session.')
      findMember(crew, identity.memberId)
      return publishArtifact(crew.board, identity.memberId, input, now)
    })
  }

  create(objective: unknown): Promise<CrewSummary> {
    return this.mutate(state => {
      if (!text(objective, MAX_LABEL)) throw new Error('Enter a Crew objective of 1 to 120 characters.')
      if (state.crews.length >= MAX_CREWS) throw new Error(`Only ${MAX_CREWS} Crews can be kept. Remove an unused Crew first.`)
      const summary = { id: randomUUID(), objective: objective.trim() }
      state.crews.push({ ...summary, members: [], history: [], lastSequence: 0, board: newTaskBoard() })
      return { value: summary }
    })
  }

  remove(crewId: string): Promise<void> {
    return this.mutate(state => {
      const crew = findCrew(state, crewId)
      if (crew.members.length > 0) throw new Error('Remove the members before removing this Crew.')
      state.crews = state.crews.filter(crew => crew.id !== crewId)
      return { value: undefined, committed: () => { this.notifyTaskChange(); this.scheduleDeadline(state) } }
    })
  }

  join(crewId: string, tab: CrewTab, isCurrent: () => boolean): Promise<CrewIdentity> {
    return this.mutate(state => {
      const crew = findCrew(state, crewId)
      if (!isCurrent()) throw new Error('This tab changed. Select the conversation again.')
      const known = crew.members.find(member => sameCrewConversation(member, tab))
      if (!known && crew.members.length >= MAX_MEMBERS) throw new Error(`A Crew can have up to ${MAX_MEMBERS} members.`)
      const { workspaceId, provider, sessionId, title, workspace, model } = tab
      const member = {
        id: known?.id ?? randomUUID(), joinedAfter: known?.joinedAfter ?? crew.lastSequence,
        workspaceId, provider, sessionId, title, workspace, model,
      }
      if (!validMember(member)) throw new Error('The selected CLI conversation cannot be registered.')
      const value = { crewId, memberId: member.id }
      if (known && known.title === title && known.workspace === workspace && known.model === model) {
        return { value, changed: false }
      }
      if (known) Object.assign(known, { title, workspace, model })
      else crew.members.push(member)
      return { value }
    })
  }

  async leave(crewId: string, memberId: string): Promise<void> {
    await this.mutate(state => {
      const crew = findCrew(state, crewId)
      findMember(crew, memberId)
      crew.members = crew.members.filter(member => member.id !== memberId)
      const changed = removeTaskMember(crew.board, memberId, this.now())
      return changed ? { value: undefined, wake: { kind: 'task', crewIds: [crewId] },
        committed: () => { this.notifyTaskChange(); this.scheduleDeadline(state) } } : { value: undefined }
    })
    this.recentSends.delete(memberId)
  }

  async desktopView(selectedId: string | null): Promise<Pick<CrewDesktopView, 'crews'> & { selected: StoredCrew | null }> {
    const { crews } = await this.readTaskState()
    return {
      crews: crews.map(({ id, objective }) => ({ id, objective })),
      selected: crews.find(crew => crew.id === selectedId) ?? crews[0] ?? null,
    }
  }

  async members(identity: CrewIdentity) {
    const crew = findCrew(await this.load(), identity.crewId)
    const member = findMember(crew, identity.memberId)
    return { crew: { id: crew.id, objective: crew.objective }, you: publicMember(member), members: crew.members.map(publicMember) }
  }

  async inbox(identity: CrewIdentity, after: unknown = 0, limit: unknown = MAX_PAGE): Promise<CrewInboxPage> {
    const crew = findCrew(await this.load(), identity.crewId)
    const member = findMember(crew, identity.memberId)
    const start = inboxStart(crew, member, after, limit)
    const earliest = crew.history[0]?.sequence ?? crew.lastSequence + 1
    const visible = crew.history.filter(message => visibleMessage(message, member.id, start))
    const page = visible.slice(0, Number(limit))
    const hasMore = visible.length > page.length
    return {
      messages: page.map(publicMessage),
      nextCursor: hasMore ? page.at(-1)!.sequence : crew.lastSequence,
      hasMore,
      historyGap: earliest > start + 1,
    }
  }

  send(identity: CrewIdentity, input: { requestId?: unknown; text?: unknown; recipientId?: unknown }, isCurrent: () => boolean): Promise<CrewMessage> {
    return this.mutate(state => {
      if (!isCurrent()) throw new Error('Pair this connection with a current Desktop session.')
      const crew = findCrew(state, identity.crewId)
      const sender = findMember(crew, identity.memberId)
      const { requestId, text: content, recipientId = null } = input
      if (typeof requestId !== 'string' || !REQUEST_ID.test(requestId) || !text(content, MAX_MESSAGE)
        || (recipientId !== null && !identifier(recipientId))) throw new Error('Enter a request ID, message text, and an optional recipient member ID.')
      const duplicate = crew.history.find(message => message.sender.id === sender.id && message.requestId === requestId)
      if (duplicate) {
        if (duplicate.text !== content || (duplicate.recipient?.id ?? null) !== recipientId) throw new Error('This request ID was used for a different message.')
        return { value: publicMessage(duplicate), changed: false }
      }
      if (recipientId === sender.id) throw new Error('Choose another Crew member.')
      const recipient = recipientId === null ? null : findMember(crew, recipientId)
      const now = this.now()
      const recent = (this.recentSends.get(sender.id) ?? []).filter(sent => sent > now - ONE_MINUTE)
      if (recent.length >= MAX_SENDS_PER_MINUTE) throw new Error('Message limit reached. Wait a minute before sending again.')
      crew.lastSequence += 1
      const message = {
        sequence: crew.lastSequence, requestId, text: content, sentAt: now,
        sender: { id: sender.id, title: sender.title },
        recipient: recipient === null ? null : { id: recipient.id, title: recipient.title },
      }
      crew.history.push(message)
      if (crew.history.length > MAX_HISTORY) crew.history.shift()
      return { value: publicMessage(message), wake: { kind: 'inbox', crewIds: [crew.id] },
        committed: () => { this.recentSends.set(sender.id, [...recent, now]) } }
    })
  }
}
