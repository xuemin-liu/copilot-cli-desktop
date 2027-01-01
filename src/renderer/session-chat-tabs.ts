import type { SessionChatView } from '../main/session-chat-types.js'

/** Keep running chats reachable even when the current roster cannot start a new chat. */
export function canOpenSessionChat(canStart: boolean, chat?: SessionChatView): boolean {
  return canStart || (chat !== undefined && chat.stage !== 'closed')
}

/** The right-hand Chat tab of each main session, kept while another session is in front. */
export interface ChatTabState {
  /** The owner's dock selection stamp when Chat was last selected: a later tool selection takes over. Null when Chat was
   * selected before the owner's tools were known: Chat counts as selected, bound to the stamp of the owner's next tools. */
  selectedAfter: number | null
  /** Whether the dock shows while Chat is the selected tab. */
  visible: boolean
  /** Renderer only. A completed send can clear its own draft, never a newer edit. */
  draft?: { text: string; image?: File }
  /** A pick made while the previous conversation (if any) was closed. */
  reviewer?: { key: string; previousChatId: string | undefined }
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

export function editChatDraft(tabs: ChatTabs, ownerId: string, text: string, submitted?: ChatTabState['draft']): ChatTabs {
  const current = tabs[ownerId]
  if (!current || (submitted && submitted !== current.draft)) return tabs
  const draft = submitted ? { text } : { ...current.draft, text }
  return { ...tabs, [ownerId]: { ...current, draft } }
}

export function editChatImage(tabs: ChatTabs, ownerId: string, image: File | null): ChatTabs {
  const current = tabs[ownerId]
  if (!current) return tabs
  const draft = { text: current.draft?.text ?? '', ...(image ? { image } : {}) }
  return { ...tabs, [ownerId]: { ...current, draft } }
}

export function selectChatReviewer(tabs: ChatTabs, ownerId: string, key: string, previousChatId?: string): ChatTabs {
  const current = tabs[ownerId]
  if (!current) return tabs
  const { reviewer: _previous, ...tab } = current
  return { ...tabs, [ownerId]: key ? { ...tab, reviewer: { key, previousChatId } } : tab }
}

// A start can fail asynchronously after IPC succeeds. Keep the pick for retries until an answer arrives.
export function resetAnsweredChatReviewer(tabs: ChatTabs, chat: SessionChatView): ChatTabs {
  const pick = tabs[chat.ownerTabId]?.reviewer
  if (!pick || pick.previousChatId === chat.id || !chat.messages.some(message => message.kind === 'answer')) return tabs
  return selectChatReviewer(tabs, chat.ownerTabId, '')
}

export function closeChatTab(tabs: ChatTabs, ownerId: string): ChatTabs {
  if (!Object.hasOwn(tabs, ownerId)) return tabs
  const { [ownerId]: _closed, ...rest } = tabs
  return rest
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
