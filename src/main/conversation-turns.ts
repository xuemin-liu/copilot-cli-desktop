import { isCodexUserThread } from './codex-rollout.js'
import { conversationView, MAX_TURNS, type ConversationTurn, type ConversationView } from './conversation-view.js'
import { fields, finish, humanPrompt, identifier, parts, progress, turn, type ConversationProjection, type RecordFields } from './conversation-records.js'
import { nestedCopilotRecord } from './session-transfer.js'
import { ClaudeConversation } from './conversation-claude.js'

export function projectConversation(cli: 'claude' | 'copilot' | 'codex', id: string): ConversationProjection {
  if (cli === 'claude') return new ClaudeConversation(id)
  return cli === 'codex' ? new CodexConversation(id) : new CopilotConversation(id)
}

abstract class LinearConversation implements ConversationProjection {
  cwd: string | null = null
  protected readonly turns: ConversationTurn[] = []
  protected current: ConversationTurn | undefined
  protected candidate: string | null = null

  abstract append(record: RecordFields): void

  protected end(state: 'interrupted' | 'error' | 'unconfirmed' = 'unconfirmed'): void {
    if (this.current?.state === 'pending') {
      this.supersede()
      finish(this.current, null, state)
    }
    this.current = undefined
    this.candidate = null
  }

  /** More work followed a possible final answer. It was still said. */
  protected supersede(): void {
    progress(this.current, this.candidate)
    this.candidate = null
  }

  snapshot(): ConversationView {
    if (!this.cwd) return { kind: 'waiting' }
    return conversationView(this.turns.filter(t => t.prompts.length).map(t => ({ ...t, prompts: [...t.prompts], updates: [...t.updates] })))
  }
}

class CopilotConversation extends LinearConversation {
  private readonly interactions = new Set<string>()
  private interaction: string | null = null
  private call: string | null = null

  constructor(private readonly id: string) { super() }

  append(event: RecordFields): void {
    const data = fields(event.data)
    if (nestedCopilotRecord(event) || event.isSidechain || data.isSidechain || event.detachedFromSpawningParentSessionId) return
    if (!this.cwd) {
      const cwd = fields(data.context).cwd
      if (event.type !== 'session.start' || data.sessionId !== this.id || typeof cwd !== 'string' || !cwd) throw new Error('Invalid session')
      this.cwd = cwd
      return
    }
    if (event.type === 'session.start') throw new Error('Ambiguous session')
    if (event.type === 'session.resume' || event.type === 'session.shutdown') {
      this.end()
      this.call = null
      return
    }
    if (event.type === 'user.message') {
      this.end()
      this.call = null
      this.interaction = identifier(data.interactionId)
      if (event.isMeta || data.isMeta || data.source || data.isAutopilotContinuation || !humanPrompt(data.content)) return
      const key = this.interaction ?? identifier(event.id)
      if (key && this.interactions.has(key)) return
      if (key) this.interactions.add(key)
      if (this.turns.length >= MAX_TURNS) throw new RangeError()
      const request = turn([data.content])
      this.turns.push(request)
      if (!this.interaction) { finish(request, null); return }
      this.current = request
      return
    }
    if (!this.current) return
    if (event.type === 'abort' || event.type === 'session.error') {
      this.end(event.type === 'abort' ? 'interrupted' : 'error')
    } else if (event.type === 'assistant.turn_start') {
      this.call = data.interactionId === undefined || data.interactionId === this.interaction ? identifier(data.turnId) : null
      this.supersede()
    } else if (event.type === 'tool.execution_start' || event.type === 'tool.execution_complete' || event.type === 'assistant.reasoning') {
      this.supersede()
    } else if (event.type === 'assistant.message') {
      // A model call can end with commentary before tools run. An ambiguous
      // message must never complete the prompt. Show it as an update.
      // Hide a split one, which could be missing its other parts.
      this.supersede()
      if (event.isMeta || data.isMeta || !this.call || data.interactionId !== this.interaction
        || (data.turnId !== undefined && data.turnId !== this.call)
        || (data.chunkCount !== undefined && data.chunkCount !== 1) || typeof data.content !== 'string') return
      if (data.phase === 'final_answer'
        && (data.toolRequests === undefined || (Array.isArray(data.toolRequests) && !data.toolRequests.length))) this.candidate = data.content
      else progress(this.current, data.content)
    } else if (event.type === 'assistant.turn_end') {
      if (this.call && data.turnId === this.call && this.candidate && !data.error
        && (data.interactionId === undefined || data.interactionId === this.interaction)) {
        finish(this.current, this.candidate)
        this.end()
      }
      this.call = null
      this.supersede()
    }
  }
}

class CodexConversation extends LinearConversation {
  // Rollback counts native turns, including those without a displayable prompt.
  private readonly ids: string[] = []
  private readonly items = new Set<string>()
  private canonical = false
  private active: string | null = null

  constructor(private readonly id: string) { super() }

  append(record: RecordFields): void {
    const data = fields(record.payload)
    if (!this.cwd) {
      if (record.type !== 'session_meta' || typeof data.cwd !== 'string' || !data.cwd || data.id !== this.id
        || !isCodexUserThread({ ...data, cwd: data.cwd }, this.id) || (data.source !== undefined && data.source !== 'cli')
        || data.agent_role || data.forked_from_id) {
        throw new Error('Invalid user thread')
      }
      this.cwd = data.cwd
      return
    }
    if (record.type === 'session_meta') throw new Error('Ambiguous thread')
    if (record.agentId || record.parentToolCallId || record.isSidechain || data.agent_id || data.parent_tool_call_id) return
    const event = record.type === 'event_msg'
    if (event && data.type === 'thread_rolled_back') {
      const count = data.num_turns
      if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > this.ids.length) throw new Error('Invalid rollback')
      this.end()
      this.ids.splice(-count)
      this.turns.splice(-count)
      return
    }
    if (event && (data.type === 'task_started' || data.type === 'turn_started')) {
      if (this.current && data.turn_id === this.active) return
      this.end()
      this.active = identifier(data.turn_id)
      if (!this.active) throw new Error('Missing turn ID')
      if (this.ids.includes(this.active)) return
      if (this.ids.length >= MAX_TURNS) throw new RangeError()
      this.ids.push(this.active)
      this.current = turn([])
      this.turns.push(this.current)
      this.items.clear()
      this.canonical = false
      return
    }
    const item = fields(data.item)
    const prompt = event && (data.type === 'user_message' || (data.type === 'item_completed' && item.type === 'UserMessage'))
    if (!this.current) {
      if (prompt && !this.ids.length) throw new Error('Missing turn boundaries')
      return
    }
    if (data.turn_id !== undefined && data.turn_id !== this.active) { this.end(); return }
    if (prompt) {
      // Some rollouts include both UserMessage items and user_message events.
      // Prefer a single channel across the turn. Equal text is not identity.
      const canonical = data.type === 'user_message'
      if (canonical && !this.canonical) {
        this.supersede()
        this.current.prompts = []
        this.current.updates = this.current.updates.map(({ text }) => ({ after: 1, text }))
        this.items.clear()
        this.canonical = true
      }
      if (!canonical && this.canonical) return
      const key = identifier(data.item_id ?? item.id ?? data.id)
      if (key && this.items.has(key)) return
      if (key) this.items.add(key)
      const text = canonical ? data.message : parts(item.content)
      if (record.isMeta || data.isMeta || item.isMeta || !humanPrompt(text)) {
        this.end()
        return
      }
      this.supersede()
      this.current.prompts.push(text)
    } else if (event && (data.type === 'task_complete' || data.type === 'turn_complete')) {
      if (data.turn_id === this.active && this.current.prompts.length && !data.error
        && (data.last_agent_message == null || data.last_agent_message === this.candidate)) finish(this.current, this.candidate)
      this.end()
    } else if (event && (data.type === 'turn_aborted' || data.type === 'error')) {
      this.end(data.type === 'error' ? 'error' : 'interrupted')
    } else if (record.type === 'compacted') {
      this.supersede()
    } else if (record.type === 'response_item') {
      this.supersede()
      if (data.type !== 'message' || data.role !== 'assistant' || record.isMeta || data.isMeta || !this.current.prompts.length) return
      // Steering joins the running turn, so Codex answers it in commentary.
      const text = parts(data.content, 'output_text')
      if (data.phase === 'final_answer') this.candidate = text
      else if (data.phase === 'commentary') progress(this.current, text)
    } else if (event && (data.type === 'exec_command_begin' || data.type === 'mcp_tool_call_begin' || data.type === 'agent_reasoning'
      || (data.type === 'agent_message' && data.phase === 'commentary')
      || (data.type === 'item_started' && item.type !== 'AgentMessage'))) {
      this.supersede()
    }
  }
}
