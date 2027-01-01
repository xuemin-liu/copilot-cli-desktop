import type { IpcMainInvokeEvent } from 'electron'
import { isForkSessionId } from './copilot-rpc.js'
import { isCatalogTab } from './desktop-session-catalog.js'
import {
  type PendingEdit,
  validPendingEdit,
} from './pending-edit.js'
import { readPendingEdit } from './pending-edit-reader.js'
import { copilotSessionRoot } from './session-fork.js'
import { workspaceIdentity } from './wsl-location.js'
import { wslLaunchIds } from './wsl-session.js'
import {
  ambiguousCloseSummarySessions,
  unverifiedSwitchSources,
} from './main-other-cli.js'
import { knownReviewerSessionIds } from './main-reviewer-tasks.js'
import { wsl } from './main.js'
import { ownsSessionTerminal } from './main-session-windows.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import {
  desktopConfig,
  tabsState,
} from './main-variables.js'

const reading = new Set<string>()

/** The renderer chooses only a tab. Derive the conversation, launch and
 * folder here, then confirm the same owner still holds them after every read. */
export async function pendingEditForTab(event: IpcMainInvokeEvent, tabId: string): Promise<PendingEdit | null> {
  const tab = tabsState.tabs.find(item => item.id === tabId)
  const session = managedTabs.get(tabId)?.session
  const profile = desktopConfig.profiles.find(item => item.id === tab?.workspaceProfileId)
  if (!tab || tab.cli || !session || !profile || profile.general || reading.has(tabId)) return null
  const id = session.lastSessionId
  const pid = session.processId
  if (!isForkSessionId(id) || !pid) return null
  const location = workspaceIdentity(profile)
  const boundary = session.pendingEditBoundary
  const launchId = wslLaunchIds.get(session)
  const { sender } = event
  let cancelled = false
  const cancel = () => { cancelled = true }
  const current = () => {
    const live = tabsState.tabs.find(item => item.id === tabId)
    const workspace = desktopConfig.profiles.find(item => item.id === profile.id)
    return !cancelled && !shuttingDown() && !sender.isDestroyed() && ownsSessionTerminal(event, tabId)
      && live && !live.cli && (live.status === 'running' || live.status === 'approval-needed')
      && isCatalogTab(live, knownReviewerSessionIds) && !live.invalidWslWorktree
      && live.catalogId === tab.catalogId && live.lastSessionId === id && live.processId === pid
      && live.workspaceProfileId === profile.id && workspace && workspaceIdentity(workspace) === location
      && live.worktree?.path === tab.worktree?.path && live.launchWorktreePath === tab.launchWorktreePath
      && live.launchWorktree === tab.launchWorktree && live.sessionCwd === tab.sessionCwd
      && live.wslWorktree?.path === tab.wslWorktree?.path && live.wslDistro === tab.wslDistro
      && managedTabs.get(tabId)?.session === session && session.acceptsInput && session.lastSessionId === id
      && session.processId === pid && wslLaunchIds.get(session) === launchId && session.pendingEditBoundary === boundary
      && !ambiguousCloseSummarySessions.has(session) && unverifiedSwitchSources.get(tabId) !== id
  }
  if (!current()) return null
  reading.add(tabId)
  sender.on('did-navigate', cancel)
  try {
    if (profile.wsl) {
      if (!launchId || tab.wslDistro !== profile.wsl.name) return null
      const root = tab.wslWorktree?.path ?? profile.wsl.root
      const connected = () => wsl.existingSession(profile.id, tab.wslWorktree?.path)
      const client = connected()
      if (!client?.started || client.target.guid !== profile.wsl.guid
        || client.target.name !== profile.wsl.name || client.target.root !== root) return null
      const maxAgeMs = Math.floor(performance.now() - boundary.tick)
      const edit = await client.call({ op: 'pending-edit', id, launchId, project: profile.wsl.root, maxAgeMs })
      return current() && client.started && connected() === client && validPendingEdit(edit, id, root) ? edit : null
    }
    const launch = session.closeSummaryLaunch
    if (!launch || tab.wslDistro || tab.wslWorktree || launchId) return null
    const root = tab.launchWorktreePath ?? (tab.launchWorktree ? tab.worktree?.path : launch.cwd)
    if (!root || (launch.cwd !== profile.path && launch.cwd !== root) || session.sessionCwd !== root
      || (tab.worktree && tab.worktree.path !== root)) return null
    const edit = await readPendingEdit({
      id, root, project: profile.path, since: boundary.since, store: copilotSessionRoot({ ...process.env, ...launch.env }),
      owns: async owner => !!current() && session.sessionCwd === root && await session.ownsPendingEdit(id, owner),
    })
    return current() && session.sessionCwd === root ? edit : null
  } catch { return null }
  finally {
    sender.removeListener('did-navigate', cancel)
    reading.delete(tabId)
  }
}
