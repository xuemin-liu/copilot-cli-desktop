export const MAX_SESSION_CHAT_POST_CHARS = 16_000
export const SESSION_CHAT_IDLE_MINUTES = 30

export type SessionChatAction =
  | { type: 'start'; text: string; wslTarget?: string; reviewerKey?: string }
  | { type: 'send'; chatId: string; round: number; text: string }
  | { type: 'stop' | 'transcript'; chatId: string }

export interface SessionChatReviewer {
  key: string
  label: string
}

export interface SessionChatMessage {
  id: number
  kind: 'question' | 'answer' | 'discussion' | 'status'
  author: string
  text: string
}

export interface SessionChatView {
  id: string
  ownerTabId: string
  round: number
  stage: 'starting' | 'answering' | 'discussing' | 'ready' | 'waiting' | 'closed'
  messages: SessionChatMessage[]
  earlierMessages: boolean
  closeReason: string | null
}
