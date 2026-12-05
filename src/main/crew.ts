import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { writeFileAtomic } from './atomic-file.js'
import { isValidSessionId } from './session-id.js'
import { SESSION_CLIS, type SessionCli } from './session-cli.js'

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
}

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

interface StoredCrew extends CrewSummary {
  members: CrewMember[]
  history: StoredMessage[]
  lastSequence: number
}

interface CrewFile {
  version: 1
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
    members: Array<CrewMember & { connected: boolean }>
    timeline: CrewMessage[]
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

function validMember(value: unknown): value is CrewMember {
  return object(value) && identifier(value.id) && text(value.workspaceId, 120) && identifier(value.sessionId)
    && SESSION_CLIS.some(provider => provider === value.provider)
    && text(value.workspace, MAX_LABEL) && text(value.title, MAX_LABEL) && (value.model === null || text(value.model, MAX_LABEL))
    && cursor(value.joinedAfter)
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

function validCrew(value: unknown): value is StoredCrew {
  if (!object(value) || !identifier(value.id) || !text(value.objective, MAX_LABEL) || !cursor(value.lastSequence)
    || !Array.isArray(value.members) || value.members.length > MAX_MEMBERS || !value.members.every(validMember)
    || !Array.isArray(value.history) || value.history.length > MAX_HISTORY || !value.history.every(validMessage)) return false
  const lastSequence = value.lastSequence
  return new Set(value.members.map(member => member.id)).size === value.members.length
    && value.members.every(member => member.joinedAfter <= lastSequence)
    && value.history.every((message, index, history) => message.sequence === lastSequence - history.length + index + 1)
}

function validFile(value: unknown): value is CrewFile {
  return object(value) && value.version === 1 && Array.isArray(value.crews)
    && value.crews.length <= MAX_CREWS && value.crews.every(validCrew)
    && new Set(value.crews.map(crew => crew.id)).size === value.crews.length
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

/** The Desktop owns one writer. Mutations only become visible after the atomic file replacement. */
export class CrewStore {
  private loaded: Promise<CrewFile> | null = null
  private writes: Promise<unknown> = Promise.resolve()
  private readonly recentSends = new Map<string, number[]>()

  constructor(private readonly filename: string, private readonly now = Date.now) {}

  private load(): Promise<CrewFile> {
    this.loaded ??= readFile(this.filename, 'utf8').then(raw => {
      const state: unknown = JSON.parse(raw)
      if (!validFile(state)) throw new Error('Unsupported or invalid Crew data.')
      return state
    }).catch((error: unknown): CrewFile => {
      if (object(error) && error.code === 'ENOENT') return { version: 1, crews: [] }
      this.loaded = null
      throw new Error(`Crew data could not be loaded. Check ${this.filename} and try again.`, { cause: error })
    })
    return this.loaded
  }

  private mutate<T>(change: (state: CrewFile) => { value: T; changed?: false; committed?: () => void }): Promise<T> {
    const operation = this.writes.then(async () => {
      const state = structuredClone(await this.load())
      const { value, changed, committed } = change(state)
      if (changed !== false) {
        try { await writeFileAtomic(this.filename, JSON.stringify(state)) }
        catch (error) { throw new Error('Crew data could not be saved. Try again.', { cause: error }) }
        this.loaded = Promise.resolve(state)
        committed?.()
      }
      return value
    })
    this.writes = operation.catch(() => undefined)
    return operation
  }

  async flush(): Promise<void> { await this.writes }

  create(objective: unknown): Promise<CrewSummary> {
    return this.mutate(state => {
      if (!text(objective, MAX_LABEL)) throw new Error('Enter a Crew objective of 1 to 120 characters.')
      if (state.crews.length >= MAX_CREWS) throw new Error(`Only ${MAX_CREWS} Crews can be kept. Remove an unused Crew first.`)
      const summary = { id: randomUUID(), objective: objective.trim() }
      state.crews.push({ ...summary, members: [], history: [], lastSequence: 0 })
      return { value: summary }
    })
  }

  remove(crewId: string): Promise<void> {
    return this.mutate(state => {
      const crew = findCrew(state, crewId)
      if (crew.members.length > 0) throw new Error('Remove the members before removing this Crew.')
      state.crews = state.crews.filter(crew => crew.id !== crewId)
      return { value: undefined }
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
      return { value: undefined }
    })
    this.recentSends.delete(memberId)
  }

  async desktopView(selectedId: string | null): Promise<Pick<CrewDesktopView, 'crews'> & { selected: StoredCrew | null }> {
    const { crews } = await this.load()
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
    if (!cursor(after) || after > crew.lastSequence || !cursor(limit) || limit < 1 || limit > MAX_PAGE) {
      throw new Error(`Use an afterSeq cursor from this Crew and a limit from 1 to ${MAX_PAGE}.`)
    }
    const start = Math.max(after, member.joinedAfter)
    const earliest = crew.history[0]?.sequence ?? crew.lastSequence + 1
    const visible = crew.history.filter(message => message.sequence > start && (message.recipient === null || message.recipient.id === member.id))
    const page = visible.slice(0, limit)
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
      return { value: publicMessage(message), committed: () => { this.recentSends.set(sender.id, [...recent, now]) } }
    })
  }
}
