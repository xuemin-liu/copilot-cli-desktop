import type { SessionChatView } from '../main/session-chat-types.js'
import type { DesktopSessionTab } from '../main/types.js'

/** A temporary loss of Chat availability must not strand an existing conversation or draft. */
export function canOpenSessionChat(canStart: boolean, chat?: SessionChatView, hasDraft = false): boolean {
  return canStart || hasDraft || (chat !== undefined && chat.stage !== 'closed')
}

/** The right-hand Chat tab of each main session, kept while another session is in front. */
export interface ChatTabState {
  /** The owner's dock selection stamp when Chat was last selected: a later tool selection takes over. Null when Chat was
   * selected before the owner's tools were known: Chat counts as selected, bound to the stamp of the owner's next tools. */
  selectedAfter: number | null
  /** Whether the dock shows while Chat is the selected tab. */
  visible: boolean
}
export type ChatTabs = Readonly<Record<string, ChatTabState>>
/** What the Chat selection needs from the owner's project tools; null where there is no tools panel to compete with. */
export interface ChatToolsInfo { selection: number; hasDockedTools: boolean }

/** Open or reselect the owner's Chat tab, shown. Pass null for `selectedAfter` when the owner's tools are not known yet. */
export function openChatTab(tabs: ChatTabs, ownerId: string, selectedAfter: number | null): ChatTabs {
  const current = tabs[ownerId]
  if (current?.selectedAfter === selectedAfter && current.visible) return tabs
  return { ...tabs, [ownerId]: { ...current, selectedAfter, visible: true } }
}

export function closeChatTab(tabs: ChatTabs, ownerId: string): ChatTabs {
  if (!Object.hasOwn(tabs, ownerId)) return tabs
  const { [ownerId]: _closed, ...rest } = tabs
  return rest
}

/** Drafts live in the owning renderer, independently of the tool tab and its selection. */
export function chatDraftOwner(tab: Pick<DesktopSessionTab, 'id' | 'workspaceProfileId' | 'chatOwnerGeneration'>): string | null {
  return tab.chatOwnerGeneration === undefined ? null : JSON.stringify([tab.workspaceProfileId, tab.id, tab.chatOwnerGeneration])
}

export function ownsChatTab(id: string, windowSessionId: string | undefined, poppedOut: readonly string[] | undefined,
  multipleDocuments: boolean | undefined): boolean {
  return windowSessionId ? id === windowSessionId : !multipleDocuments && !poppedOut?.includes(id)
}

interface DraftMessage { text: string; image?: File }
interface ChatDraft {
  chatKey: string | null
  message: DraftMessage | null
  /** A choice made while an earlier transcript is visible belongs to the next chat. */
  reviewer: { key: string; previousChatKey: string | null } | null
  /** Identity, not text equality, protects edits during a send, including retyping the same text. */
  pending: DraftMessage | null
  /** Only our own start may carry an intervening edit into a new chat. */
  startId: string | null
}
export type ChatDrafts = Readonly<Record<string, ChatDraft>>
type ChatIdentity = (Pick<SessionChatView, 'id' | 'startId'> & Partial<Pick<SessionChatView, 'messages'>>) | undefined

// A short meeting ID can be reused. Match its original start as well when available.
function chatKey(chat: ChatIdentity): string | null {
  return chat ? JSON.stringify([chat.id, chat.startId]) : null
}

/** Check before painting, even if the old record has not yet been pruned. A stopped
 * transcript can expire without a new chat appearing or the live owner changing. */
export function draftForChat(entry: ChatDraft | undefined, chat: ChatIdentity): ChatDraft | undefined {
  if (!entry || !chat || entry.chatKey === chatKey(chat)) return entry
  if (!entry.startId || entry.startId !== chat.startId) return undefined
  return { ...entry, chatKey: chatKey(chat), startId: null }
}

type DraftAction =
  | { type: 'edit'; owner: string; chat: ChatIdentity; text: string }
  | { type: 'image'; owner: string; chat: ChatIdentity; image: File | null }
  | { type: 'reviewer'; owner: string; chat: ChatIdentity; key: string }
  | { type: 'close'; owner: string }
  | { type: 'submit'; owner: string; submitted: DraftMessage; startId: string | null }
  | { type: 'settle'; owner: string; submitted: DraftMessage; success: boolean }
  | { type: 'clear'; owner: string }
  | { type: 'discard'; owner: string }
  | { type: 'sync'; live: ReadonlySet<string>; owner: string | null; chat: ChatIdentity }

function storeDraft(drafts: ChatDrafts, owner: string, entry: ChatDraft | undefined): ChatDrafts {
  if (entry && (entry.message || entry.reviewer || entry.pending || entry.startId)) {
    return drafts[owner] === entry ? drafts : { ...drafts, [owner]: entry }
  }
  if (!drafts[owner]) return drafts
  const { [owner]: _removed, ...rest } = drafts
  return rest
}

export function chatDraftReducer(drafts: ChatDrafts, action: DraftAction): ChatDrafts {
  if (action.type === 'sync') {
    const { owner } = action
    // Only the foreground owner gets a chat view. Keep background drafts until that
    // owner returns, but remove ended launches and sessions moved to another window.
    for (const key of Object.keys(drafts)) {
      if (!action.live.has(key)) drafts = storeDraft(drafts, key, undefined)
    }
    if (!owner) return drafts
    const current = draftForChat(drafts[owner], action.chat)
    // A launch may fail after IPC succeeds. Keep the choice for retries until an answer arrives.
    if (current?.reviewer && current.reviewer.previousChatKey !== current.chatKey &&
        action.chat?.messages?.some(message => message.kind === 'answer')) {
      return storeDraft(drafts, owner, { ...current, reviewer: null })
    }
    return storeDraft(drafts, owner, current)
  }
  const { owner } = action
  const entry = drafts[owner]
  switch (action.type) {
    case 'edit':
    case 'image':
    case 'reviewer': {
      const current = draftForChat(entry, action.chat) ?? {
        chatKey: chatKey(action.chat), message: null, reviewer: null, pending: null, startId: null,
      }
      if (action.type === 'reviewer') {
        const reviewer = action.key ? { key: action.key, previousChatKey: current.chatKey } : null
        return storeDraft(drafts, owner, { ...current, reviewer })
      }
      const text = action.type === 'edit' ? action.text : current.message?.text ?? ''
      const image = action.type === 'image' ? action.image : current.message?.image
      const message = image ? { text, image } : text ? { text } : null
      return storeDraft(drafts, owner, { ...current, message })
    }
    case 'close':
      // Closing an empty composer still resets the picker. A draft must keep its intended recipient.
      return entry?.reviewer && !entry.message && !entry.pending ? storeDraft(drafts, owner, { ...entry, reviewer: null }) : drafts
    case 'submit':
      if (entry?.message !== action.submitted || entry.pending) return drafts
      return storeDraft(drafts, owner, { ...entry, pending: action.submitted, startId: action.startId })
    case 'settle':
      if (entry?.pending !== action.submitted) return drafts
      return storeDraft(drafts, owner, {
        ...entry, pending: null, startId: action.success ? entry.startId : null,
        message: action.success && entry.message === action.submitted ? null : entry.message,
      })
    case 'clear':
      // A successful start can still be waiting for its first chat view.
      return entry ? storeDraft(drafts, owner, { ...entry, message: null }) : drafts
    case 'discard':
      return storeDraft(drafts, owner, undefined)
  }
}

/** Show or hide the dock for the owner's Chat tab; other owners keep theirs. */
export function setChatTabVisible(tabs: ChatTabs, ownerId: string, visible: boolean): ChatTabs {
  const current = tabs[ownerId]
  if (!current || current.visible === visible) return tabs
  return { ...tabs, [ownerId]: { ...current, visible } }
}

/** Bind a Chat selection made before the owner's tools were known to the stamp of the owner's tools, once they are. */
export function bindChatTabSelection(tabs: ChatTabs, ownerId: string, selection: number): ChatTabs {
  const current = tabs[ownerId]
  if (!current || current.selectedAfter !== null) return tabs
  return { ...tabs, [ownerId]: { ...current, selectedAfter: selection } }
}

/** Keep only the Chat tabs of sessions still open in this window. */
export function pruneChatTabs(tabs: ChatTabs, liveOwnerIds: ReadonlySet<string>): ChatTabs {
  const owners = Object.keys(tabs)
  if (owners.every(id => liveOwnerIds.has(id))) return tabs
  return Object.fromEntries(owners.filter(id => liveOwnerIds.has(id)).map(id => [id, tabs[id]!]))
}

/** Chat is the selected dock tab unless a tool was selected after it; with no docked tool (or no tools panel) it always is. */
export function chatTabSelected(entry: ChatTabState | undefined, tools: ChatToolsInfo | null): boolean {
  if (!entry) return false
  return !tools || !tools.hasDockedTools || entry.selectedAfter === null || entry.selectedAfter === tools.selection
}

/** Whether a Show/Hide tabs click also goes to main's tools panel now. The Chat in front always takes the click. While
 * the tools shown are another session's (main sends a switch's tools and state apart), this session's panel and tools
 * are not known here: a Hide goes to main, which hides the panel of the session it has in front; a Show waits for the
 * session's own tools, and is decided again with them (`toolsSkewed: false`). */
export function dockToggleSendsTools({ chatSelected, toolsSkewed, panelVisible, hasDockedTools, visible }: {
  chatSelected: boolean; toolsSkewed: boolean; panelVisible: boolean; hasDockedTools: boolean; visible: boolean
}): boolean {
  if (!chatSelected) return true
  if (toolsSkewed) return !visible
  // Hiding a dock that only Chat holds open, or showing Chat with no tool to show beside it, is Chat's alone.
  return panelVisible || (visible && hasDockedTools)
}

/** A Show tabs click on Chat that waited for its session's own tools: whether it now opens that session's tools panel.
 * It is decided as the click on Chat it was, even if Chat has closed since, so a dock with no docked tool stays closed.
 * Null when nothing is waiting for this session, or its tools are not here yet. */
export function replayPendingDockShow(pendingOwnerId: string | null, chatOwnerId: string | null,
  tools: { matchesOwner: boolean; panelVisible: boolean; hasDockedTools: boolean }): boolean | null {
  if (pendingOwnerId === null || !tools.matchesOwner || pendingOwnerId !== chatOwnerId) return null
  return dockToggleSendsTools({ chatSelected: true, toolsSkewed: false, panelVisible: tools.panelVisible, hasDockedTools: tools.hasDockedTools, visible: true })
}
