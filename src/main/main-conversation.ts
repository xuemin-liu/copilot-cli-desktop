// Session-owned reads only. The renderer never supplies a native ID, path,
// process or choice of CLI. Like the other main-* modules, use live state
// inside calls only and exercise IPC through the lifecycle harness.
import type { IpcMainInvokeEvent } from 'electron'
import { ConversationReader } from './conversation-reader.js'
import {
  type ConversationView,
  validConversation,
} from './conversation-view.js'
import { isForkSessionId } from './copilot-rpc.js'
import { isCatalogTab } from './desktop-session-catalog.js'
import type { PtySession } from './pty-session.js'
import { workspaceIdentity } from './wsl-location.js'
import { wslLaunchIds } from './wsl-session.js'
import {
  ambiguousCloseSummarySessions,
  unverifiedSwitchSources,
} from './main-other-cli.js'
import { knownReviewerSessionIds } from './main-reviewer-tasks.js'
import { wslSessionClient } from './main-session-start.js'
import { ownsSessionTerminal } from './main-session-windows.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import {
  desktopConfig,
  tabsState,
} from './main-variables.js'

const readers = new WeakMap<PtySession, ConversationReader>()
const reading = new Set<string>()

export async function readConversationView(event: IpcMainInvokeEvent, tabId: string): Promise<ConversationView> {
  const unavailable = { kind: 'unverified' } as const
  const { sender } = event
  const tab = tabsState.tabs.find(item => item.id === tabId)
  const session = managedTabs.get(tabId)?.session
  const profile = desktopConfig.profiles.find(item => item.id === tab?.workspaceProfileId)
  if (!tab || !profile || !session || reading.has(tabId) || tab.invalidWslWorktree
    || !isCatalogTab(tab, knownReviewerSessionIds)) return unavailable
  const cli = tab.cli ?? 'copilot'
  const id = session.lastSessionId
  if (!isForkSessionId(id)) return { kind: 'waiting' }
  const pid = session.processId
  const location = workspaceIdentity(profile)
  const launchId = wslLaunchIds.get(session)
  const root = tab.wslWorktree?.path
  let cancelled = false
  const cancel = () => { cancelled = true }
  const current = () => {
    const live = tabsState.tabs.find(item => item.id === tabId)
    const project = desktopConfig.profiles.find(item => item.id === profile.id)
    return !cancelled && !shuttingDown() && !sender.isDestroyed() && ownsSessionTerminal(event, tabId)
      && live && live.status === 'running' && (live.conversationOnly ?? desktopConfig.conversationOnly)
      && live.catalogId === tab.catalogId && live.lastSessionId === id && live.cli === tab.cli && live.processId === pid
      && isCatalogTab(live, knownReviewerSessionIds) && !live.invalidWslWorktree
      && live.workspaceProfileId === profile.id && project && workspaceIdentity(project) === location
      && live.worktree?.path === tab.worktree?.path && live.wslWorktree?.path === root && live.wslDistro === tab.wslDistro
      && managedTabs.get(tabId)?.session === session && session.acceptsInput && session.lastSessionId === id
      && session.processId === pid && wslLaunchIds.get(session) === launchId
      && !ambiguousCloseSummarySessions.has(session) && unverifiedSwitchSources.get(tabId) !== id
  }
  if (!current()) return unavailable
  reading.add(tabId)
  sender.on('did-navigate', cancel)
  try {
    if (profile.wsl) {
      if (!launchId || tab.wslDistro !== profile.wsl.name) return unavailable
      const client = await wslSessionClient(profile, root, tabId, true)
      if (!current() || !client.started || client.target.guid !== profile.wsl.guid
        || client.target.name !== profile.wsl.name || client.target.root !== (root ?? profile.wsl.root)) return unavailable
      const view = await client.call({ op: 'conversation-view', source: { cli, id, launchId }, project: profile.wsl.root })
      return current() && client.started && validConversation(view) ? view : unavailable
    }
    const launch = session.closeSummaryLaunch
    if (!pid || !launch || tab.wslDistro) return unavailable
    const bound = () => {
      if (cli !== 'copilot') return true
      const proof = session.bindingDiagnostic
      return !session.sessionBindingPending && proof.kind === 'bound' && proof.sessionId === id && proof.deliveryReady && !proof.retained
    }
    if (!bound()) return unavailable
    const cwd = tab.worktree?.path ?? launch.cwd
    let reader = readers.get(session)
    if (!reader || reader.source.id !== id || reader.source.pid !== pid || reader.source.cli !== cli || reader.source.cwd !== cwd) {
      reader = new ConversationReader({ cli, id, pid, cwd, env: launch.env })
      readers.set(session, reader)
    }
    const view = await reader.read()
    return current() && bound() ? view : unavailable
  } catch { return unavailable }
  finally {
    sender.removeListener('did-navigate', cancel)
    reading.delete(tabId)
  }
}
