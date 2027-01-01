export const MAX_SESSION_CHAT_POST_CHARS = 16_000
export const MAX_CHAT_IMAGE_BYTES = 8 * 1024 * 1024
export const CHAT_IMAGE_LIMIT = 'Paste one PNG up to 8 MiB, 8192 pixels per side and 16 megapixels.'
export const WSL_CHAT_IMAGE_ERROR = 'Image attachments are unavailable in WSL Chat. You can still send text.'
export const SESSION_CHAT_IDLE_MINUTES = 30

export type SessionChatAction =
  | { type: 'start'; text: string; image?: Uint8Array; wslTarget?: string; reviewerKey?: string; ownerGeneration: number; startId: string }
  | { type: 'send'; chatId: string; round: number; text: string; image?: Uint8Array }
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
  /** Correlates the first broadcast with the composer's pending start, even before IPC returns. */
  startId?: string
  ownerTabId: string
  round: number
  stage: 'starting' | 'answering' | 'discussing' | 'ready' | 'waiting' | 'closed'
  messages: SessionChatMessage[]
  earlierMessages: boolean
  closeReason: string | null
}
