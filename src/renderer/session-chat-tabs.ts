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
  return { ...tabs, [ownerId]: { selectedAfter, visible: true } }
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
