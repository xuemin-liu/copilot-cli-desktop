import { fields, finish, humanPrompt, identifier, parts, progress, turn, type ConversationProjection, type RecordFields } from './conversation-records.js'
import { conversationView, MAX_TEXT, type ConversationTurn, type ConversationView } from './conversation-view.js'

type Entry =
  | { kind: 'skip' | 'boundary' | 'interrupt' | 'error' | 'tool' | 'meta' | 'unsupported' }
  | { kind: 'user' | 'skill'; text: string; id: string }
  | { kind: 'assistant'; text: string; id: string; end: boolean; tools: boolean }

// A typed skill starts with command-message. Local commands such as /model
// start with command-name and stay behind the shared control-message filter.
const SKILL = /^<command-message>[^<]+<\/command-message>\s*<command-name>(\/[^\s<>]+)<\/command-name>(?:\s*<command-args>([\s\S]*)<\/command-args>)?$/

const trustedSource = (source: unknown): boolean => source === undefined
  || (typeof source === 'string' && ['typed', 'queued', 'user', 'prompt', 'human', 'cli'].includes(source))

/** A skill the person typed, with its arguments as written. Null for local commands, injected skills and every other record. */
export function typedSkill(event: RecordFields): { name: string; args: string } | null {
  const { role, content } = fields(event.message)
  if (event.type !== 'user' || role !== 'user' || event.isMeta || event.isSidechain || event.isCompactSummary
    || event.agentId || event.parentToolCallId || event.sourceToolUseID
    || fields(event.origin).kind !== 'human' || !trustedSource(event.promptSource)
    || (Array.isArray(content) && content.some(block => fields(block).type === 'tool_result'))) return null
  const skill = SKILL.exec(parts(content).trim())
  return skill && { name: skill[1]!, args: skill[2] ?? '' }
}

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
      text: parts(content) }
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
  if ((origin !== undefined && origin !== 'human') || event.sourceToolUseID || !trustedSource(event.promptSource)) {
    return { kind: 'boundary' }
  }
  if (event.isMeta) return { kind: queued ? 'boundary' : 'meta' }
  const id = identifier(event.promptId ?? attachment.promptId ?? attachment.uuid) ?? uuid
  if (!queued && text.trimStart().startsWith('<command-message>')) {
    const skill = typedSkill(event)
    if (!skill) return { kind: 'unsupported' }
    return { kind: 'skill', id, text: skill.args ? skill.name + ' ' + skill.args : skill.name }
  }
  return humanPrompt(text) ? { kind: 'user', text, id } : { kind: 'boundary' }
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
    // Anything else the assistant wrote is an update on the same turn.
    const complete = () => {
      const text = response?.texts.join('\n') ?? ''
      if (current && response?.end && !response.tools) finish(current, text)
      else progress(current, text)
      response = undefined
    }
    for (const [index, value] of path.reverse().entries()) {
      if (value.kind === 'unsupported') return { kind: 'unsupported' }
      // Only the direct child on the active branch supplies the skill's
      // instructions. Later unrelated metadata still ends the exchange.
      if (value.kind === 'skip' || (value.kind === 'meta' && path[index - 1]?.kind === 'skill')) continue
      if (value.kind === 'user' || value.kind === 'skill') {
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
          if (response?.id !== value.id) {
            // The turn went on, so the message before this one was not final,
            // even if it claimed to end the turn.
            progress(current, response?.texts.join('\n') ?? null)
            response = { id: value.id, texts: [], tools: false, end: false }
          }
          if (value.text) response.texts.push(value.text)
          response.tools ||= value.tools
          response.end ||= value.end
        } else if (value.kind === 'tool') {
          if (response) response.tools = true
          complete()
        } else {
          if (response && (value.kind === 'interrupt' || value.kind === 'error')) response.tools = true
          complete()
          if (current.state === 'pending') finish(current, null,
            value.kind === 'interrupt' ? 'interrupted' : value.kind === 'error' ? 'error' : 'unconfirmed')
          current = undefined
        }
      }
    }
    complete()
    return conversationView(turns)
  }
}
