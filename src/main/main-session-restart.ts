/**
 * Restarting and waking sessions: catalog targets, WSL restarts, dormant tabs, folder repairs and restoring
 * meetings.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { prepareWslSession } from './wsl-session.js'
import {
  wslKey,
  type WslLocation,
} from './wsl-location.js'
import type { PtySession } from './pty-session.js'
import { otherCliModelSelection } from './agent-cli-settings.js'
import { catalogNativeKey } from './desktop-session-catalog.js'
import type {
  DesktopSessionTab,
  SessionWorktreeInfo,
} from './types.js'
import { isSideChatOtherCli } from './side-chat.js'
import type {
  DesktopState,
  RestoredTab,
  WorkspaceProfile,
} from './types.js'
import {
  wslMeetingFor,
  wslToolsFor,
} from './main-wsl-meetings.js'
import { sessionWindows } from './main-tool-windows.js'
import {
  wsl,
  wslWorkflows,
} from './main.js'
import {
  desktopConfig,
  multipleDocuments,
} from './main-variables.js'
import { restartSessionTab } from './main-session-restart-run.js'
import { observeWslSession } from './main-usage-update.js'
import { openDocument } from './main-session-windows.js'
import {
  confirmWslWorktree,
  NOT_A_PROJECT_WORKTREE,
  wslDiscovery,
} from './main-session-start.js'

export interface WslCatalogLaunch {
  profile: WorkspaceProfile
  location: WslLocation
  native: string
  cwd: string
  prepared?: Awaited<ReturnType<typeof prepareWslSession>>
  worktree?: SessionWorktreeInfo
}

export function checkCatalogTarget(tab: RestoredTab | DesktopSessionTab, profile: WorkspaceProfile, launch: WslCatalogLaunch) {
  if (!profile.wsl || profile !== launch.profile || !desktopConfig.profiles.includes(profile)
    || wslKey(profile.wsl) !== wslKey(launch.location) || profile.wsl.name !== launch.location.name
    || catalogNativeKey(tab, profile.wsl) !== launch.native || tab.invalidWslWorktree
    || (tab.wslWorktree?.path ?? profile.wsl.root) !== launch.cwd) throw new Error('The original WSL session or workspace changed.')
}

export async function prepareWslRestart(tab: RestoredTab | DesktopSessionTab, profile: WorkspaceProfile, previous?: PtySession,
  catalog?: WslCatalogLaunch) {
  if (catalog) checkCatalogTarget(tab, profile, catalog)
  const root = tab.wslWorktree?.path
  const worktree = root === undefined ? undefined : await confirmWslWorktree(profile, root) ?? undefined
  if (root !== undefined && !worktree) throw new Error(`${NOT_A_PROJECT_WORKTREE}: ${root}. Close this tab and start a new session.`)
  const id = previous?.lastSessionId ?? tab.lastSessionId
  const cli = tab.cli ?? 'copilot'
  // Decided by the saved tab alone, never by the workspace's settings.
  const side = tab.sideChat === true
  if (side && (catalog || (cli !== 'copilot' && !isSideChatOtherCli(cli)))) throw new Error('This side chat cannot be started in WSL.')
  if (side && !id) throw new Error('This side chat has no saved conversation. Close it and fork a new one.')
  if (catalog && id !== tab.lastSessionId) throw new Error('The saved conversation changed.')
  const client = wsl.forSession(profile.id, root)
  if (catalog && (client.target.guid !== catalog.location.guid || client.target.name !== catalog.location.name
    || client.target.root !== catalog.cwd)) throw new Error('The WSL connection changed. Reopen this workspace.')
  const prepared = await prepareWslSession(client, {
    cli, title: tab.autoTitle && !side ? null : tab.title, config: side ? otherCliModelSelection(tab.otherCliConfig) : tab.otherCliConfig,
    launch: { ...profile.launch, worktree: false }, preset: side ? 'read-only' : tab.sessionPermissionPreset ?? profile.permissionPreset,
    resumeMode: 'auto-resume', id, ...(catalog || tab.requireStoredWslSession ? { requireStored: true as const } : {}),
    ...(side ? { side: cli === 'claude' && tab.sideForkSourceId ? { forkFrom: tab.sideForkSourceId } : {} } : {}),
  }, wslDiscovery(profile.id, root), previous?.dimensions,
  side ? undefined : wslMeetingFor(profile, cli, root), side ? undefined : wslWorkflows(), side ? undefined : wslToolsFor(profile, cli, root),
  undefined, undefined, observeWslSession)
  return { prepared, worktree }
}

export function restartFromWindow(tabId: string): Promise<DesktopState> {
  // A restart requested from the launcher or menu also brings the session back on screen.
  if (multipleDocuments && !sessionWindows.has(tabId)) openDocument(tabId)
  return restartSessionTab(tabId)
}

export function isSavedSideParent(parent: Pick<RestoredTab, 'sideChat' | 'lastSessionId' | 'browserProfileId'>, child: RestoredTab): boolean {
  if (!child.sideChat || parent.sideChat) return false
  return child.sideParentSessionId ? parent.lastSessionId === child.sideParentSessionId
    : !!child.sideParentBrowserProfileId && parent.browserProfileId === child.sideParentBrowserProfileId
}

/** Moves only a parent that follows its child: a restored side chat finds its main tab among those already listed. */
export function parentsFirst(saved: readonly RestoredTab[]): RestoredTab[] {
  const tabs = [...saved]
  for (let index = 0; index < tabs.length; index++) {
    const child = tabs[index]!
    if (!child.sideChat) continue
    const parentIndex = tabs.findIndex(tab => isSavedSideParent(tab, child))
    if (parentIndex > index) tabs.splice(index, 0, ...tabs.splice(parentIndex, 1))
  }
  return tabs
}

export const wakingTabs = new Map<string, Promise<void>>()

/** A Copilot session of its own (not a side chat): only those resume in a folder Copilot recorded. */
export function copilotTab(tab: Pick<DesktopSessionTab, 'cli' | 'sideChat'>): boolean {
  return !tab.cli && !tab.sideChat
}

/** A session that runs in the workspace folder itself, not in a worktree of its own (one it was given or the desktop made). */
export function runsInWorkspaceFolder(tab: Pick<DesktopSessionTab, 'launchWorktree' | 'launchWorktreePath'>): boolean {
  return tab.launchWorktree !== true && !tab.launchWorktreePath
}
