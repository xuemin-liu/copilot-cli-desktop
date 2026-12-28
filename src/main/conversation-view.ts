/** The entire data contract shared by the reader, Linux worker and renderer.
 * No native event, file path or exception crosses the boundary. */
export interface ConversationTurn {
  prompts: string[]
  answer: string | null
  state: 'pending' | 'complete' | 'unconfirmed' | 'interrupted' | 'error'
}

export type ConversationView =
  | { kind: 'ready'; turns: ConversationTurn[] }
  | { kind: 'waiting' | 'unverified' | 'unsupported' | 'limit' }

export const MAX_TURNS = 300
export const MAX_TEXT = 512 * 1024
const MAX_MESSAGE = 96 * 1024

export function validConversation(value: unknown): value is ConversationView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const view = value as ConversationView
  if (view.kind !== 'ready') return Object.keys(view).length === 1
    && ['waiting', 'unverified', 'unsupported', 'limit'].includes(view.kind)
  if (Object.keys(view).length !== 2 || !Array.isArray(view.turns) || view.turns.length > MAX_TURNS) return false
  let remaining = MAX_TEXT
  function validText(text: unknown): boolean {
    return typeof text === 'string' && text.length <= MAX_MESSAGE && (remaining -= text.length) >= 0
      && !!text.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)
  }
  return view.turns.every(turn => turn && Object.keys(turn).length === 3
    && Array.isArray(turn.prompts) && turn.prompts.length > 0 && turn.prompts.length <= 100 && turn.prompts.every(validText)
    && (turn.state === 'complete' ? validText(turn.answer)
      : ['pending', 'unconfirmed', 'interrupted', 'error'].includes(turn.state) && turn.answer === null))
}

export function conversationView(turns: ConversationTurn[]): ConversationView {
  const view: ConversationView = { kind: 'ready', turns }
  return validConversation(view) ? view : { kind: 'limit' }
}
