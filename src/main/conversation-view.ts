/** The entire data contract shared by the reader, Linux worker and renderer.
 * No native event, file path or exception crosses the boundary. */
export interface ConversationTurn {
  prompts: string[]
  /** Messages the assistant wrote before its final answer, in order. A long
   * turn answers steering prompts this way. `after` counts the prompts of
   * this turn that came first. None of these claims to be the final answer. */
  updates: { after: number; text: string }[]
  answer: string | null
  state: 'pending' | 'complete' | 'unconfirmed' | 'interrupted' | 'error'
}

export type ConversationView =
  | { kind: 'ready'; turns: ConversationTurn[] }
  | { kind: 'waiting' | 'unverified' | 'unsupported' | 'limit' }

export const MAX_TURNS = 300
export const MAX_TEXT = 512 * 1024
const MAX_MESSAGE = 96 * 1024
const MAX_UPDATES = 2000

const readable = (text: string) => text.length <= MAX_MESSAGE && !!text.trim() && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(text)

export function validConversation(value: unknown): value is ConversationView {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const view = value as ConversationView
  if (view.kind !== 'ready') return Object.keys(view).length === 1
    && ['waiting', 'unverified', 'unsupported', 'limit'].includes(view.kind)
  if (Object.keys(view).length !== 2 || !Array.isArray(view.turns) || view.turns.length > MAX_TURNS) return false
  let remaining = MAX_TEXT
  let updates = MAX_UPDATES
  function validText(text: unknown): boolean {
    return typeof text === 'string' && readable(text) && (remaining -= text.length) >= 0
  }
  return view.turns.every(turn => turn && Object.keys(turn).length === 4
    && Array.isArray(turn.prompts) && turn.prompts.length > 0 && turn.prompts.length <= 100 && turn.prompts.every(validText)
    && Array.isArray(turn.updates) && (updates -= turn.updates.length) >= 0
    && turn.updates.every((update, i) => update && Object.keys(update).length === 2 && Number.isSafeInteger(update.after)
      && update.after >= (turn.updates[i - 1]?.after ?? 1) && update.after <= turn.prompts.length && validText(update.text))
    && (turn.state === 'complete' ? validText(turn.answer)
      : ['pending', 'unconfirmed', 'interrupted', 'error'].includes(turn.state) && turn.answer === null))
}

/** Prompts and final answers come first. Updates use the space that is left,
 * newest first, so a talkative session never loses the reader because of them. */
export function conversationView(source: ConversationTurn[]): ConversationView {
  let space = MAX_TEXT
  for (const turn of source) space -= turn.prompts.reduce((sum, text) => sum + text.length, turn.answer?.length ?? 0)
  let count = MAX_UPDATES
  const turns = source.map(turn => ({ ...turn, updates: [] as ConversationTurn['updates'] }))
  trim: for (let i = source.length - 1; i >= 0; i--) {
    for (const update of source[i]!.updates.toReversed()) {
      if (!readable(update.text)) continue
      if (--count < 0 || (space -= update.text.length) < 0) break trim
      turns[i]!.updates.unshift(update)
    }
  }
  const view: ConversationView = { kind: 'ready', turns }
  return validConversation(view) ? view : { kind: 'limit' }
}
