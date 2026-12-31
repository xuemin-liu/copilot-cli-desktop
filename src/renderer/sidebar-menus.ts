import type { DesktopSessionTab, WorkspaceProfile } from '../main/types.js'
import type { ItemMenuEntry } from '../main/native-item-menu.js'
import { wslSharePath } from '../main/wsl-location.js'

/** What a sidebar row offers, for the ⋯ buttons and the right-click menu alike, so the two cannot drift apart. */
export type SessionAction = 'rename' | 'copy-session-id' | 'show-log' | 'pop-out' | 'switch-agent' | 'restart' | 'unload' | 'close'
export type WorkspaceAction = 'new-session' | 'copy-path' | 'reveal' | 'remove'
/** An action that is absent is not offered; false offers it disabled. */
export type Available<Action extends string> = Partial<Record<Action, boolean>>

type SessionRow = Pick<DesktopSessionTab, 'status' | 'remote' | 'sideChat' | 'tempReviewer' | 'reviewer' | 'folderMissing'
  | 'otherCliBlocked' | 'moveOnResume' | 'lastSessionId'>

export function sessionActions(tab: SessionRow, can: { popOut: boolean; switchAgent: boolean; showLog: boolean }): Available<SessionAction> {
  const busy = tab.status === 'starting' || tab.status === 'stopping'
  const reviewer = !!tab.tempReviewer || !!tab.reviewer
  const local = !tab.remote && !reviewer
  return {
    ...(!reviewer ? { rename: true } : {}),
    // Desktop never learns the ID of a session it only connects to, so "not known yet" would be wrong there.
    ...(tab.lastSessionId || !tab.remote ? { 'copy-session-id': !!tab.lastSessionId } : {}),
    ...(can.showLog ? { 'show-log': true } : {}),
    ...(can.popOut && !reviewer ? { 'pop-out': true } : {}),
    ...(can.switchAgent && local && !tab.sideChat
      ? { 'switch-agent': !busy && !tab.folderMissing && !tab.otherCliBlocked && !tab.moveOnResume } : {}),
    ...(local ? { restart: !busy } : {}),
    ...(local && tab.status !== 'dormant' ? { unload: !busy } : {}),
    close: true,
  }
}

export type DesktopPlatform = 'windows' | 'mac' | 'other'

export function workspaceActions(profile: Pick<WorkspaceProfile, 'path' | 'wsl'>,
  can: { newSession: boolean; remove: boolean; platform: DesktopPlatform }): Available<WorkspaceAction> {
  return {
    'new-session': can.newSession,
    'copy-path': true,
    reveal: !profile.wsl || (can.platform === 'windows' && wslSharePath(profile.wsl.name, profile.wsl.root) !== null),
    remove: can.remove,
  }
}

/** Separators stand only between groups that show something. */
function menu<Action extends string>(available: Available<Action>, groups: [Action, string][][]): ItemMenuEntry[] {
  return groups.map(group => group.filter(([id]) => available[id] !== undefined)
    .map(([id, label]): ItemMenuEntry => ({ id, label, enabled: available[id] === true })))
    .filter(group => group.length > 0)
    .flatMap((group, index) => index ? [{ separator: true } as const, ...group] : group)
}

export function sessionMenu(tab: SessionRow, available: Available<SessionAction>): ItemMenuEntry[] {
  return menu(available, [
    [['rename', 'Rename…'], ['copy-session-id', tab.lastSessionId ? 'Copy session ID' : 'Copy session ID (not known yet)'], ['show-log', 'Show session log']],
    [['pop-out', 'Open in new window'], ['switch-agent', 'Switch AI agent…'], ['restart', 'Restart session'], ['unload', 'Unload session']],
    [['close', tab.sideChat ? 'Close side chat…' : tab.tempReviewer || tab.reviewer ? 'Close reviewer…' : 'Close session…']],
  ])
}

export function workspaceMenu(available: Available<WorkspaceAction>, platform: DesktopPlatform): ItemMenuEntry[] {
  return menu(available, [
    [['new-session', 'New session…']],
    [['copy-path', 'Copy path'], ['reveal', platform === 'windows' ? 'Reveal in File Explorer' : platform === 'mac' ? 'Reveal in Finder' : 'Show in file manager']],
    [['remove', 'Remove from list…']],
  ])
}

/** The text the sidebar search looks in for a session. The ID finds a session whose copied ID was pasted. */
export function sessionSearchText(tab: Pick<DesktopSessionTab, 'title' | 'lastSessionId'>): string {
  return `${tab.title}\n${tab.lastSessionId ?? ''}`.toLowerCase()
}
