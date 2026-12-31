import type { ConversationTurn, ConversationView } from './conversation-view.js'
import { MEETING_MARKER_PREFIX } from './meeting-messages.js'
import { SWITCH_CONTEXT_PREFIX, transferPreamble } from './session-transfer-format.js'

export type RecordFields = Record<string, unknown>
export function fields(value: unknown): RecordFields {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as RecordFields : {}
}

export function identifier(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : null
}

export function parts(value: unknown, type = 'text'): string {
  if (typeof value === 'string') return value
  return Array.isArray(value) ? value.map(fields).filter(part => part.type === type && typeof part.text === 'string')
    .map(part => part.text).join('\n') : ''
}

/** Ignore the whole exchange for an injected prompt, including its reply. */
export function humanPrompt(text: unknown): text is string {
  if (typeof text !== 'string' || !text.trim()) return false
  const start = text.trimStart()
  return !start.startsWith(MEETING_MARKER_PREFIX) && !start.startsWith(SWITCH_CONTEXT_PREFIX)
    && !start.startsWith(transferPreamble(true)) && !start.startsWith(transferPreamble(false))
    && !/^\[Copilot CLI Desktop · (?:keep going|scheduled) · /.test(start)
    && !/^<(?:bash-|command-|local-command-|system-reminder|task-notification|environment_context|turn_aborted|developer_instructions)/i.test(start)
}

export function turn(prompts: string[]): ConversationTurn {
  return { prompts, updates: [], state: 'pending', answer: null }
}

/** Keep what the assistant said mid-turn, next to the prompt it followed. */
export function progress(current: ConversationTurn | undefined, text: string | null): void {
  if (current?.prompts.length && text?.trim()) current.updates.push({ after: current.prompts.length, text })
}

export function finish(current: ConversationTurn, answer: string | null, state: 'interrupted' | 'unconfirmed' | 'error' = 'unconfirmed'): void {
  current.answer = answer?.trim() ? answer : null
  current.state = current.answer ? 'complete' : state
}

export interface ConversationProjection {
  cwd: string | null
  append(record: RecordFields): void
  snapshot(): ConversationView
}
