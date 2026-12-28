/**
 * File tabs: which files a window may open, file locations in Windows and WSL, revalidating open file tabs, and
 * quoting a file into a session.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import type { ProjectToolService } from './project-tools.js'
import type { ToolFile } from './tool-tabs.js'
import { wslPromptRelays } from './wsl-desktop-send.js'
import type { WslClient } from './wsl-client.js'
import {
  localFolder,
  wslKey,
  wslKeyRoot,
  type WslLocation,
} from './wsl-location.js'
import {
  access,
  lstat,
  realpath,
  stat,
} from 'node:fs/promises'
import { posix } from 'node:path'
import type { IpcMainInvokeEvent } from 'electron'
import {
  isLocalFilesystemPath,
  isPathWithinRoot,
} from './external-targets.js'
import type { FileQuote } from './source-selection.js'
import {
  isInsideFolder,
  isSameFolder,
  locateInRoots,
  normalizeRelativePath,
  type OpenFileResult,
} from './file-view.js'
import { isWorkspaceFolderRoot } from './workspace-folder.js'
import type { PtySession } from './pty-session.js'
import {
  wslWorktreeChoice,
  wslWorktreeHolding,
} from './wsl-worktree-workspace.js'
import { dialogOnScreen } from './session-task.js'
import type { TrustScreenTracker } from './bundled-skills.js'
import { resolveProjectWorktree } from './git-discovery.js'
import {
  hostPath,
  samePath,
} from './host-path.js'
import type { WorkspaceProfile } from './types.js'
import {
  meetingJournalTurns,
  meetingPromptSettled,
  sessionLastOutputAt,
} from './main-meeting-delivery.js'
import {
  projectTools,
  toolWindows,
  wsl,
} from './main.js'
import {
  desktopConfig,
  mainWindow,
  multipleDocuments,
  projectToolService,
  tabsState,
} from './main-variables.js'
import { activeFocusedPeekTabId } from './main-document-mode.js'
import {
  managedTabs,
  sessionOutputSequences,
  shuttingDown,
} from './main-state.js'
import { assertTrustedIpcSender } from './main-paths.js'
import { automaticTurns } from './main-automation.js'
import { ownsSessionTerminal } from './main-session-windows.js'
import {
  confirmWslWorktree,
  NOT_A_PROJECT_WORKTREE,
} from './main-session-start.js'
import { attachmentPrompt } from './main-attachments.js'
import {
  heldInput,
  inputTransitionPending,
  otherCliInput,
  promptDrafts,
} from './main-session-names.js'
import {
  desktopSendsStarting,
  desktopSendTurns,
  promptRelay,
  sameSessionRecipient,
} from './main-desktop-sends.js'
import {
  documentActor,
  panelActor,
} from './main-ipc-helpers.js'
import {
  activateToolProject,
  activeWorkspaceRegularTabId,
  sessionForTools,
} from './main-tool-windows.js'
import { hasActiveReservedTurn } from './main-git-notes.js'

export async function pathExists(candidate: string, timeoutMs = 3_000): Promise<boolean> {
  // Even local removable or offline storage can leave `access` pending. Fail
  // closed on a timeout rather than leaving this IPC request open indefinitely.
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      access(candidate).then(() => true, () => false),
      new Promise<boolean>((resolveTimeout) => { timer = setTimeout(() => resolveTimeout(false), timeoutMs) }),
    ])
  } finally {
    clearTimeout(timer)
  }
}

// --- IPC: File tabs ----------------------------------------------------
/** The folders a File tab may read from for a project: its own folder, and linked worktrees of its repository. `hints` are
 * folders that may be such worktrees (a session's folder, a Git panel repository); each is checked before it is used. */
export async function fileRoots(profile: WorkspaceProfile, hints: readonly (string | null | undefined)[]): Promise<string[]> {
  if (profile.wsl) throw new Error('Open WSL files from the Linux workspace folder.')
  const roots: string[] = []
  for (const hint of hints) {
    if (typeof hint !== 'string' || hint.length === 0 || hint.length > 4_096 || !isLocalFilesystemPath(hint) || !hostPath.isAbsolute(hint)) continue
    const worktree = await resolveProjectWorktree(profile.path, hint).catch(() => null)
    if (worktree && !roots.some(root => samePath(root, worktree.root))) roots.push(worktree.root)
  }
  // A worktree inside the project folder is its own root, so it is tried before the project.
  return [...roots, profile.path]
}
/** Timer and embedded-image requests never start a worker or run WSL diagnostics. */
export function connectedFileClient(profileId: string, root: string): WslClient {
  const client = wsl.existingSession(profileId, root)
  if (!client) throw new Error('WSL is disconnected. Choose Reload to reconnect.')
  return client
}

async function fileWorktreeClient(profileId: string, root: string, access: 'passive' | 'poll' | 'explicit'): Promise<WslClient> {
  if (access === 'explicit') return wsl.forProfile(profileId)
  if (access === 'poll') return connectedFileClient(profileId, root)
  // A worktree PTY keeps its own worker alive even after the workspace connection has gone idle.
  return wsl.existing(profileId) ?? wsl.existingSession(profileId, root) ?? wsl.passive(profileId)
}

export async function trustedFile(profileId: unknown, toolTabId: unknown, access: 'host' | 'passive' | 'poll' | 'explicit' = 'host'): Promise<{ file: ToolFile; trusted: boolean; workspace?: boolean; guest?: WslLocation }> {
  if (typeof profileId !== 'string' || typeof toolTabId !== 'string') throw new Error('Invalid file tab')
  const profile = desktopConfig.profiles.find(item => item.id === profileId)
  if (!profile) throw new Error('The workspace is unavailable')
  const saved = projectTools().fileTab(profileId, toolTabId)
  if (profile.wsl) {
    // Host filesystem watches cannot use guest files. Do not even check a linked worktree.
    if (access === 'host') return { file: saved, trusted: false }
    // A guest root is never a trusted Windows path, including when outside file links are enabled.
    if (normalizeRelativePath(saved.path) !== saved.path) throw new Error('This WSL file is unavailable.')
    if (saved.root === wslKey(profile.wsl)) return { file: saved, trusted: false, guest: profile.wsl }
    // Another folder of the distribution: a worktree a session of this workspace ran in. The saved root is only a claim,
    // so Linux is asked now, as a project's worktree on this computer is looked up again before every read. A folder
    // that is no longer one of the repository's worktrees has no guest, and reads as unavailable.
    const folder = wslKeyRoot(profile.wsl, saved.root)
    if (folder === null || !wslWorktreeChoice(folder, profile.wsl.root)) throw new Error('This WSL file is unavailable.')
    const client = await fileWorktreeClient(profileId, folder, access)
    if (!await confirmWslWorktree(profile, folder, undefined, client)) return { file: saved, trusted: false }
    return { file: saved, trusted: false, guest: { ...profile.wsl, root: folder } }
  }
  // The saved root is only a claim. It is accepted when it is, on disk, the project folder or one of its worktrees, and
  // the read then uses that approved folder, never the saved spelling: on a file system that tells names apart by case,
  // a saved path can come to name another folder than the one it was saved for.
  for (const root of await fileRoots(profile, [saved.root])) {
    if (await isSameFolder(saved.root, root)) return { file: { ...saved, root }, trusted: true, workspace: true }
  }
  // A file opened from outside the workspace keeps its own folder as its root. It is read only while the setting that
  // allowed it is still on: turning the setting off closes that door for tabs already open too.
  if (desktopConfig.openFilesOutsideWorkspace && isLocalFilesystemPath(saved.root) && hostPath.isAbsolute(saved.root)) return { file: saved, trusted: true }
  return { file: saved, trusted: false }
}
/**
 * Where a path outside every workspace folder is read from, when the setting allows it: the folder that, on disk, holds
 * the file. The link is resolved first, so the root is the real folder and the file's name is its real name. A path that
 * names no file is reported as missing by the caller; a folder is shown in the file manager.
 */
export async function outsideLocation(target: string, roots: readonly string[]): Promise<{ root: string; path: string } | null> {
  if (!isLocalFilesystemPath(target) || !hostPath.isAbsolute(target)) return null
  const real = await realpath(target).catch(() => null)
  if (!real) {
    // Missing: keep the spelling, so the caller reports it as missing rather than as outside the workspace.
    return { root: hostPath.dirname(target), path: hostPath.basename(target) }
  }
  // A link can lead to a network share or a device. Only a folder on this computer is read, and nothing is asked of the
  // target before that is known.
  if (!isLocalFilesystemPath(real) || !hostPath.isAbsolute(real)) return null
  // A link that leads back into the workspace or one of its worktrees opens the file there, in the tab it already has,
  // and keeps working when this setting is turned off.
  const inside = await locateInRealRoots(roots, real)
  if (inside) return inside
  const info = await stat(real).catch(() => null)
  if (info?.isDirectory()) return { root: real, path: '' }
  return { root: hostPath.dirname(real), path: hostPath.basename(real) }
}
/**
 * After "Open files outside the workspace" changes: a tab whose folder is no longer allowed stops being watched, so no
 * folder outside the workspace stays watched, and every File tab reads again, so the one on screen clears at once.
 * Hidden tabs read again when they are next shown.
 */
export async function revalidateFileTabs(): Promise<void> {
  // With no tools started there is no File tab to recheck; this must not start them.
  const tools = projectToolService
  if (!tools) return
  // Only files on this computer are opened from outside a workspace or watched. A WSL workspace's tabs are left alone:
  // checking one can ask Linux about a worktree, and a setting for Windows files must not start a distribution.
  const local = (profileId: string) => !desktopConfig.profiles.find(profile => profile.id === profileId)?.wsl
  const tabs = tools.state().projects.filter(project => local(project.profileId))
    .flatMap(project => project.tabs.filter(tab => tab.kind === 'file').map(tab => ({ profileId: project.profileId, id: tab.id })))
  for (const tab of tabs) {
    const { trusted } = await trustedFile(tab.profileId, tab.id).catch(() => ({ trusted: false }))
    if (!trusted) tools.watchFile(tab.profileId, tab.id, null)
  }
  for (const tab of tabs) {
    const window = tools.renderWindow(tab.profileId, tab.id)
    if (window && !window.isDestroyed()) window.webContents.send('desktop:file-changed', tab.id)
  }
}
/**
 * Which workspace root holds a real (link-resolved) path. A root can be known by a path that is not its real one (a
 * temp folder on macOS lives under /private/var but is named /var; Windows can give a short 8.3 name), so each root is
 * compared by its real path. The answer keeps the root as written, so the file gets the tab it has when opened directly.
 */
async function locateInRealRoots(roots: readonly string[], real: string): Promise<{ root: string; path: string } | null> {
  const direct = locateInRoots(roots, real)
  if (direct) return direct
  for (const root of roots) {
    const realRoot = await realpath(root).catch(() => null)
    if (!realRoot) continue
    const found = locateInRoots([realRoot], real)
    if (found) return { root: hostPath.resolve(root), path: found.path }
  }
  return null
}
export function assertMainWindowSender(event: IpcMainInvokeEvent): void {
  assertTrustedIpcSender(event)
  if (event.sender !== mainWindow?.webContents) throw new Error('This action belongs to the main window')
}
/** A File tab's request comes from the window that shows it: the main window while docked, its own window once detached. */
export function assertFileTabSender(event: IpcMainInvokeEvent, profileId: unknown, toolTabId: unknown): void {
  assertTrustedIpcSender(event)
  if (typeof profileId !== 'string' || typeof toolTabId !== 'string') throw new Error('Invalid file tab')
  if (!projectTools().rendersTab(profileId, toolTabId, event.sender.id)) throw new Error('This file tab is shown in another window')
}
export function showFileInPanel(profileId: string, file: ToolFile, options?: Parameters<ProjectToolService['openFile']>[2]): OpenFileResult & { windowed?: boolean } {
  try {
    // A file can finish opening while the last session closes. Check again just before publishing the tab.
    const target = desktopConfig.profiles.find(profile => profile.id === profileId)?.wsl
    const folder = target && wslKeyRoot(target, file.root)
    if (target && folder && wsl.reservations.busy(target.guid, folder, true)) throw new Error('This Linux checkout is being removed.')
    const { windowed } = projectTools().openFile(profileId, file, options)
    return windowed ? { ok: true, windowed } : { ok: true }
  } catch (error) {
    if (error instanceof Error && error.message.includes('files are already open')) return { ok: false, reason: 'limit', message: error.message }
    throw error
  }
}

export function workspaceFolderContext(event: IpcMainInvokeEvent, profileId: unknown, tabId: unknown) {
  assertTrustedIpcSender(event)
  const actor = panelActor(event, profileId)
  if (typeof profileId !== 'string' || (!actor && profileId !== desktopConfig.activeProfileId) || typeof tabId !== 'string') {
    throw new Error('This workspace folder tab is no longer selected.')
  }
  const profile = desktopConfig.profiles.find(profile => profile.id === profileId)
  if (!profile || (!profile.wsl && !isWorkspaceFolderRoot(profile.path))) throw new Error('The workspace folder is unavailable.')
  const selection = projectTools().workspaceFolderSelection(profileId, tabId, 'folder', actor?.ownerId)
  const owner = selection.owner ? sessionForTools(profileId, selection.owner) : undefined
  if (profile.wsl && selection.owner && (!owner || owner.wslDistro !== profile.wsl.name)) throw new Error('The WSL session changed. Refresh the folder.')
  const worktree = profile.wsl && owner?.wslWorktree?.path
  const root = profile.wsl ? wslKey({ ...profile.wsl, root: worktree ?? profile.wsl.root }) : profile.path
  return { profileId, tabId, root, profile, sessionId: owner?.id, worktree, ...selection }
}

export function workspaceFolderContextCurrent(event: IpcMainInvokeEvent, context: ReturnType<typeof workspaceFolderContext>, checkSelection = false): boolean {
  try {
    const current = workspaceFolderContext(event, context.profileId, context.tabId)
    return current.root === context.root && current.owner === context.owner && current.sessionId === context.sessionId
      && current.profile.wsl?.name === context.profile.wsl?.name && current.profile.wsl?.root === context.profile.wsl?.root
      && (!checkSelection || (current.selectionRevision === context.selectionRevision && current.openRevision === context.openRevision))
  } catch { return false }
}

export async function wslFolderClient(context: ReturnType<typeof workspaceFolderContext>, explicit: boolean) {
  const { profile, worktree, sessionId } = context
  if (worktree !== undefined) {
    const client = await fileWorktreeClient(profile.id, worktree, explicit ? 'explicit' : 'passive')
    if (!await confirmWslWorktree(profile, worktree, sessionId, client)) throw new Error(NOT_A_PROJECT_WORKTREE + '.')
  }
  return explicit ? wsl.forSession(profile.id, worktree) : wsl.passive(profile.id, worktree)
}

/** A workspace and its containing linked worktrees can all provide a valid root for one file. */
export async function equivalentFileLocations(root: string, file: ToolFile, realWorkspace?: string): Promise<ToolFile[]> {
  if (!isWorkspaceFolderRoot(root)) return []
  const realRoot = realWorkspace ?? await realpath(root).catch(() => null)
  if (!isWorkspaceFolderRoot(realRoot)) return []
  const realFileRoot = hostPath.resolve(root) === file.root ? realRoot : await realpath(file.root).catch(() => null)
  if (!realFileRoot) return []
  const absolute = hostPath.join(realFileRoot, file.path)
  const outer = locateInRoots([realRoot], absolute)
  if (!outer?.path || (realFileRoot !== realRoot && !await isInsideFolder(absolute, realRoot))) return []
  const equivalent: ToolFile[] = []
  for (let folder = hostPath.dirname(absolute); folder !== realRoot && isPathWithinRoot(realRoot, folder); folder = hostPath.dirname(folder)) {
    const marker = await lstat(hostPath.join(folder, '.git')).catch(() => null)
    if (!marker?.isFile()) continue
    const worktree = await resolveProjectWorktree(root, folder).catch(() => null)
    if (!worktree) continue
    const located = locateInRoots([worktree.root], absolute)
    if (located?.path) equivalent.push(located)
  }
  if (equivalent.length) equivalent.push({ root: hostPath.resolve(root), path: outer.path })
  return equivalent
}

/**
 * `worktrees`: the worktrees the path may lie in, tried before the workspace's folder: the one the clicking session
 * runs in, the one the opening File tab reads from, or for the Git panel those the workspace's sessions run in. The
 * one that holds the path is confirmed in Linux before the file is looked up there, and the file is then read through
 * a connection rooted in it.
 */
export async function openWslFile(event: IpcMainInvokeEvent, profile: WorkspaceProfile, base: string, candidate: string, location: unknown,
  worktrees: readonly (string | undefined)[] = [], tabId?: string): Promise<OpenFileResult> {
  const target = profile.wsl
  const where = location as { line?: unknown; column?: unknown; reveal?: unknown } | null
  if (!target || !posix.isAbsolute(base) || where?.reveal || candidate.includes('\\') || /^[A-Za-z]:/.test(candidate)) {
    return { ok: false, reason: 'outside-workspace' }
  }
  const absolute = posix.resolve(base, candidate)
  // A worktree can lie inside the workspace folder, so it is asked first, and the longest one that holds the path wins.
  const worktree = wslWorktreeHolding(absolute, worktrees.filter((folder): folder is string => wslWorktreeChoice(folder, target.root))) ?? undefined
  const folder = worktree ?? target.root
  const path = posix.relative(folder, absolute)
  if (normalizeRelativePath(path) !== path) return { ok: false, reason: 'outside-workspace' }
  if (worktree !== undefined && !await confirmWslWorktree(profile, worktree, tabId)) return { ok: false, reason: 'outside-workspace' }
  const file = await wsl.forSession(profile.id, worktree).call({ op: 'open', path })
  if (!file.ok) return file
  const windowed = toolWindows.forSender(event.sender)
  if (windowed && windowed.profileId === profile.id) {
    await activateToolProject(profile.id, projectTools().detachedTab(windowed.profileId, windowed.tabId)?.ownerId)
  }
  const ownerId = documentActor(event.sender)?.ownerId ?? (multipleDocuments && windowed ? projectTools().detachedTab(profile.id, windowed.tabId)?.ownerId : undefined)
  if ((!ownerId && profile.id !== desktopConfig.activeProfileId) || desktopConfig.profiles.find(p => p.id === profile.id)?.wsl?.guid !== target.guid) {
    throw new Error('Select the WSL workspace to view this file.')
  }
  const opened = showFileInPanel(profile.id, { root: wslKey({ ...target, root: folder }), path: file.path, ...filePosition(where) }, ownerId ? { ownerId } : {})
  if (!ownerId && opened.ok && !opened.windowed && event.sender !== mainWindow?.webContents && mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.show()
    mainWindow.focus()
  }
  return opened
}

export function filePosition(where?: { line?: unknown; column?: unknown } | null) {
  const position = (value: unknown): number | undefined => typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 10_000_000 ? value : undefined
  const line = position(where?.line), column = position(where?.column)
  return line === undefined ? {} : { line, ...(column === undefined ? {} : { column }) }
}

// Local Copilot can replay historical idle activity while startup is still asking about folder trust.
export const quoteTrust = new WeakMap<PtySession, TrustScreenTracker>()

export function quoteDestination(event: IpcMainInvokeEvent, profileId: string, fileId: string, quote: FileQuote) {
  assertTrustedIpcSender(event)
  const actor = panelActor(event, profileId)
  const id = actor?.sessionId ?? activeWorkspaceRegularTabId()
  const tab = tabsState.tabs.find(item => item.id === id)
  const profile = desktopConfig.profiles.find(item => item.id === profileId)
  const session = id && managedTabs.get(id)?.session
  if (!id || !profile || !tab || !session || tab.workspaceProfileId !== profileId || id !== quote.target.id
    || (!actor && activeFocusedPeekTabId()) || tab.wslDistro !== profile.wsl?.name || tab.sideChat || tab.remote || tab.tempReviewer || tab.reviewer
    || !ownsSessionTerminal(event, id) || session.processId === null
    || quote.target.processId !== session.processId || !sameSessionRecipient(id, session, quote.target.lastSessionId)) {
    throw new Error('Select the text again with the intended session open in this window.')
  }
  const selection = projectTools().workspaceFolderSelection(profileId, fileId, 'file', actor?.ownerId)
  const file = projectTools().fileTab(profileId, fileId)
  if (file.root !== quote.root || file.path !== quote.path) throw new Error('The file changed. Select the text again.')
  const other = tab.cli ? otherCliInput.get(id) : undefined
  const draft = tab.cli ? other?.draft : promptDrafts.get(id)
  if (profile.wsl) {
    const cwd = tab.wslWorktree?.path ?? profile.wsl.root
    if (wslKeyRoot(profile.wsl, file.root) !== cwd) throw new Error('Choose a file from this session’s Linux checkout.')
    // WSL has no host session monitor. Use the same visible-prompt and draft checks as attachment paste.
    const state = attachmentPrompt(id, session)
    const relay = wslPromptRelays.get(session)
    if (!draft || hasActiveReservedTurn(id) || shuttingDown() || session.screenActivity !== 'idle'
      || (!tab.cli && session.copilotApprovalOutsidePrompt)
      || (relay && (promptRelay(tab) !== relay || !relay.connected || relay.status?.idle === false))) {
      throw new Error('Wait for an idle Linux prompt in the intended conversation.')
    }
    return { session, draft, id, title: tab.title, cwd, project: wslKey(profile.wsl), guest: profile.wsl,
      relay, recipient: relay?.recipient(profileId), ...state, ...selection }
  }
  // The screen is only a veto. The person must also confirm the visible prompt below.
  const ready = tab.cli ? other?.session === session && !other.trust.blocked() && session.screenActivity === 'idle'
    : session.activity === 'idle' && session.sessionBindingReady && quoteTrust.get(session)?.blocked() === false
      && !dialogOnScreen(session.recentOutputText) && meetingPromptSettled(id)
  if (!ready || tab.status !== 'running' || session.status !== 'running' || !session.acceptsInput || !session.bracketedPaste
    || inputTransitionPending(id) || heldInput.has(id) || automaticTurns.has(id) || meetingJournalTurns.has(id)
    || desktopSendTurns.has(id) || desktopSendsStarting.has(id) || shuttingDown()
    || Date.now() - (sessionLastOutputAt.get(id) ?? 0) < 300) {
    throw new Error('Wait for an idle CLI prompt with bracketed paste enabled, then try again.')
  }
  if (!draft?.canQuote) throw new Error('Close menus and use an ordinary prompt with the cursor at the end. Try again after the session settles.')
  const cwd = session.sessionCwd ?? tab.sessionCwd ?? tab.launchWorktreePath ?? (tab.launchWorktree ? null : session.closeSummaryLaunch?.cwd)
  if (!cwd) throw new Error('Wait for the session’s working folder to be known.')
  return { session, draft, id, title: tab.title, cwd, project: localFolder(profile), guest: undefined,
    relay: undefined, recipient: undefined, confirmRecipient: false, output: sessionOutputSequences.get(id), revision: draft.revision, ...selection }
}

function fileActionSelection(event: IpcMainInvokeEvent, profileId: string, id: string) {
  assertFileTabSender(event, profileId, id)
  const profile = desktopConfig.profiles.find(item => item.id === profileId)
  const { root, path } = projectTools().fileTab(profileId, id)
  if (!profile || Boolean(profile.wsl) !== root.startsWith('wsl:')) throw new Error('Select a file in the current local workspace.')
  const project = profile.wsl ? profile.wsl.name + ':' + wslKey(profile.wsl) : profile.path
  if (profile.wsl && (process.platform !== 'win32' || !wslKeyRoot(profile.wsl, root))) throw new Error('This WSL file is unavailable.')
  const detached = toolWindows.forSender(event.sender)
  if (detached) {
    if (detached.kind !== 'file' || detached.profileId !== profileId || detached.tabId !== id) throw new Error('Select the file again.')
    return { root, path, project, selection: null }
  }
  const actor = panelActor(event, profileId)
  if (!actor && desktopConfig.activeProfileId !== profileId) throw new Error('Select the file again.')
  return { root, path, project, selection: projectTools().workspaceFolderSelection(profileId, id, 'file', actor?.ownerId) }
}

export function bindFileSelection(event: IpcMainInvokeEvent, profileId: string, id: string) {
  const before = fileActionSelection(event, profileId, id)
  return () => {
    const now = fileActionSelection(event, profileId, id)
    if (now.root !== before.root || now.path !== before.path || now.project !== before.project
      || now.selection?.owner !== before.selection?.owner || now.selection?.selectionRevision !== before.selection?.selectionRevision
      || now.selection?.openRevision !== before.selection?.openRevision) throw new Error('Select the file again.')
  }
}
