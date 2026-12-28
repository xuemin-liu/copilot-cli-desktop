import { fields, finish, humanPrompt, identifier, parts, turn, type ConversationProjection, type RecordFields } from './conversation-records.js'
import { conversationView, MAX_TEXT, type ConversationTurn, type ConversationView } from './conversation-view.js'

type Entry =
  | { kind: 'skip' | 'boundary' | 'interrupt' | 'error' | 'tool' }
  | { kind: 'user'; text: string; id: string }
  | { kind: 'assistant'; text: string; id: string; end: boolean; tools: boolean }

function entry(event: RecordFields, uuid: string): Entry {
  const message = fields(event.message)
  const content = message.content
  const blocks = Array.isArray(content) ? content.map(fields) : []
  const attachment = fields(event.attachment)
  if (event.isApiErrorMessage) return { kind: 'error' }
  if (event.isCompactSummary || event.subtype === 'compact_boundary') return { kind: 'skip' }
  if (event.type === 'assistant' && message.role === 'assistant') {
    const id = identifier(message.id)
    if (!id || message.model === '<synthetic>' || event.isMeta) return { kind: 'boundary' }
    const tools = blocks.some(block => block.type === 'tool_use' || block.type === 'server_tool_use')
    return { kind: 'assistant', id, end: message.stop_reason === 'end_turn', tools: tools || message.stop_reason === 'tool_use',
      text: tools ? '' : parts(content) }
  }
  const queued = event.type === 'attachment' && attachment.type === 'queued_command'
  if (!queued && (event.type !== 'user' || message.role !== 'user')) return { kind: 'skip' }
  // Skill instructions are tool context inside this turn. Keep their parent
  // link, but neither display them nor detach the eventual answer.
  if (event.isMeta && identifier(event.sourceToolUseID)) return { kind: 'skip' }
  const text = parts(queued ? attachment.prompt : content)
  if (/^\s*\[Request interrupted by user\b/i.test(text)) return { kind: 'interrupt' }
  if (blocks.some(block => block.type === 'tool_result')) return { kind: 'tool' }
  const origin = fields(queued ? attachment.origin : event.origin).kind
  if (queued && (attachment.commandMode !== 'prompt' || origin !== 'human')) return { kind: 'skip' }
  const source = event.promptSource
  if (event.isMeta || (origin !== undefined && origin !== 'human') || !humanPrompt(text)
    || (source !== undefined && (typeof source !== 'string' || !['typed', 'queued', 'user', 'prompt', 'human', 'cli'].includes(source)))) {
    return { kind: 'boundary' }
  }
  return { kind: 'user', text, id: identifier(event.promptId ?? attachment.promptId ?? attachment.uuid) ?? uuid }
}

/** Follow the leaf, not file order. A rewind appends a sibling, leaving the
 * abandoned branch on disk. Retain only links and the fields used for display. */
export class ClaudeConversation implements ConversationProjection {
  cwd: string | null = null
  private readonly nodes = new Map<string, { parent: string | null; value: Entry }>()
  private tip: string | null = null
  private retained = 0

  constructor(private readonly id: string) {}

  append(event: RecordFields): void {
    if (event.sessionId !== this.id || event.isSidechain || event.agentId || event.parentToolCallId) return
    const uuid = identifier(event.uuid)
    const compact = event.subtype === 'compact_boundary'
    const important = event.type === 'user' || event.type === 'assistant' || compact || fields(event.attachment).type === 'queued_command'
    if (!uuid || (!compact && !('parentUuid' in event))) {
      if (important) throw new Error('Missing conversation links')
      return
    }
    const parent = compact ? event.logicalParentUuid : event.parentUuid
    if ((compact || parent !== null) && !identifier(parent)) throw new Error('Invalid conversation parent')
    const value = entry(event, uuid)
    const node = { parent: identifier(parent), value }
    const previous = this.nodes.get(uuid)
    if (previous) {
      if (JSON.stringify(previous) !== JSON.stringify(node)) throw new Error('Conflicting records')
      return
    }
    // Later records follow the shell's cd. Compare the launch folder with
    // the workspace, alongside the independent live PID/session check.
    if (important && typeof event.cwd === 'string') this.cwd ??= event.cwd
    if ('text' in value && (this.retained += value.text.length) > MAX_TEXT * 2) throw new RangeError()
    this.nodes.set(uuid, node)
    if (important) this.tip = uuid
  }

  snapshot(): ConversationView {
    const path: Entry[] = []
    let cursor = this.tip
    while (cursor) {
      const node = this.nodes.get(cursor)
      if (!node || path.length >= this.nodes.size) throw new Error('Broken conversation links')
      path.push(node.value)
      cursor = node.parent
    }
    const turns: ConversationTurn[] = []
    const prompts = new Set<string>()
    let current: ConversationTurn | undefined
    let response: { id: string; texts: string[]; tools: boolean; end: boolean } | undefined
    // Wait for all records of the assistant message. A text block and
    // tool_use can share an ID and stop reason. Join each answer only once.
    const complete = () => {
      if (current && response?.end && !response.tools) finish(current, response.texts.join('\n'))
      response = undefined
    }
    for (const value of path.reverse()) {
      if (value.kind === 'skip') continue
      if (value.kind === 'user') {
        if (prompts.has(value.id)) continue
        prompts.add(value.id)
        complete()
        if (current?.state === 'pending') current.prompts.push(value.text)
        else {
          current = turn([value.text])
          turns.push(current)
        }
      } else if (current) {
        if (value.kind === 'assistant') {
          if (response?.id !== value.id) response = { id: value.id, texts: [], tools: false, end: false }
          if (value.text) response.texts.push(value.text)
          response.tools ||= value.tools
          response.end ||= value.end
        } else if (value.kind === 'tool') {
          response = undefined
        } else {
          if (value.kind === 'boundary') complete()
          if (current.state === 'pending') finish(current, null,
            value.kind === 'interrupt' ? 'interrupted' : value.kind === 'error' ? 'error' : 'unconfirmed')
          current = undefined
          response = undefined
        }
      }
    }
    complete()
    return conversationView(turns)
  }
}
