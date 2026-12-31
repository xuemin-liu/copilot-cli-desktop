/**
 * Tool windows in the main process: the project tools service, Git, browser and shell tool windows, prompts a tool
 * sends to a session, and the peek a pop-out window shows of another session.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { runInWindow } from './meeting-windows.js'
import type { ToolWindowEntry } from './tool-windows.js'
import {
  GIT_BUSY_MESSAGE,
  isTerminalKind,
  toolWindowTabTitle,
  type ToolTab,
} from './tool-tabs.js'
import {
  fitToolWindow,
  type ToolWindowBounds,
} from './tool-window-placement.js'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { writeFileAtomic } from './atomic-file.js'
import { join } from 'node:path'
import {
  app,
  type BaseWindow,
  BrowserWindow,
  dialog,
  screen,
} from 'electron'
import type { PtySession } from './pty-session.js'
import {
  sessionTaskBlocker,
  taskPasteSequence,
} from './session-task.js'
import type {
  ToolPromptInsert,
  ToolPromptResult,
} from '../renderer/tool-window-state.js'
import type { DesktopSessionTab } from './types.js'
import type { DesktopState } from './types.js'
import { BrowserHistory } from './browser-history.js'
import { SitePermissions } from './browser-permissions.js'
import { BrowserZoom } from './browser-zoom.js'
import { sessionDialogMayBeOpen } from './main-meeting-delivery.js'
import {
  broadcastState,
  gitResolvers,
  preloadPath,
  rendererPath,
  toolWindows,
  writeAppLog,
  wsl,
} from './main.js'
import {
  desktopConfig,
  gitService,
  mainWindow,
  multipleDocuments,
  projectToolService,
  tabsState,
} from './main-variables.js'
import { gitServiceInstance } from './main-git-service.js'
import { operationNotice } from './main-workflow-stores.js'
import {
  activeFocusedPeekTabId,
  requestPeekReviewerInMain,
} from './main-document-mode.js'
import { selectSessionInMain } from './main-tab-selection.js'
import { activateProfile } from './main-workspace-switch.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import { sessionStateOf } from './main-git-runtime.js'
import { iconPath } from './main-paths.js'
import {
  focusSessionWindow,
  hardenPopoutWindow,
  openDocument,
  terminalWindow,
} from './main-session-windows.js'
import {
  activateSessionTab,
  heldInput,
  inputTransitionPending,
  otherCliInput,
  promptDrafts,
  wslReviewIntents,
} from './main-session-names.js'
import {
  desktopSendsStarting,
  desktopSendTurns,
  keepGoingLoops,
  noteDesktopSendInput,
  sameSessionRecipient,
} from './main-desktop-sends.js'
import {
  noteOtherCliInput,
  notePromptInput,
} from './main-prompt-input.js'
import { refreshMenus } from './main-window-tray.js'
import { linuxPromptAvailable } from './main-attachments.js'
import { linuxToolTarget } from './linux-prompt-ready.js'
import { terminalQuote } from './terminal-quote.js'
import { wslKey } from './wsl-location.js'
import { wslLaunchIds } from './wsl-session.js'

export function sessionForTools(profileId: string, ownerId: string) {
  return tabsState.tabs.find(tab => tab.workspaceProfileId === profileId && (tab.browserProfileId ?? tab.id) === ownerId
    && !tab.tempReviewer && !tab.reviewer && !tab.remote && !tab.sideChat)
}

/** Bring a workspace forward in the main window, with the session that owns a tool tab (its browser profile id), if any. */
export async function activateToolProject(id: string, ownerId?: string): Promise<void> {
  await activateProfile(id)
  const owner = ownerId && sessionForTools(id, ownerId)
  if (owner) {
    lastDockedToolSession.set(id, owner.id)
    if (multipleDocuments) activateSessionTab(owner.id)
    else selectSessionInMain(owner.id)
  }
}

export const pendingToolFlushes = new Map<string, { sender: Electron.WebContents; accept(): void }>()
/** A frame close of a Git tab's window: refused while a Git write runs, otherwise its drafts are saved first. */
export async function toolWindowMayClose(entry: ToolWindowEntry<BrowserWindow>): Promise<boolean> {
  if (isTerminalKind(entry.kind)) { await requestToolWindowFlush(entry); return true }
  if (entry.kind !== 'git') return true
  if (wsl.busy(entry.profileId) || gitService?.hasPendingWrites(entry.profileId)) {
    if (!entry.window.isDestroyed()) entry.window.webContents.send('desktop:tool-window-notice', GIT_BUSY_MESSAGE)
    return false
  }
  const flushed = await requestToolWindowFlush(entry)
  if (entry.window.isDestroyed() || shuttingDown() || toolWindows.window(entry.tabId) !== entry.window) return true
  // Another Git tab of the workspace can start a write while this one saves: check again before the tab moves.
  if (wsl.busy(entry.profileId) || gitService?.hasPendingWrites(entry.profileId)) {
    if (!entry.window.isDestroyed()) entry.window.webContents.send('desktop:tool-window-notice', GIT_BUSY_MESSAGE)
    return false
  }
  if (!flushed) {
    operationNotice('The latest commit message edit in the closed Git window may not have been saved.')
  }
  return true
}
/**
 * Ask a tool window to save the current Git draft or terminal view before it moves.
 * True when saved or nothing was owed (still loading, or the window closed another way meanwhile); false after 2 s.
 */
export async function requestToolWindowFlush(entry: Pick<ToolWindowEntry<BrowserWindow>, 'window' | 'kind'>): Promise<boolean> {
  // A window still loading has nothing typed in it: what main keeps is already the latest.
  if ((entry.kind !== 'panel' && entry.kind !== 'git' && !isTerminalKind(entry.kind)) || entry.window.isDestroyed() || entry.window.webContents.isLoading()) return true
  const requestId = randomUUID()
  return new Promise<boolean>(resolve => {
    const settle = (value: boolean): void => {
      clearTimeout(timer); pendingToolFlushes.delete(requestId); entry.window.off('closed', gone); resolve(value)
    }
    const gone = (): void => settle(true)
    const timer = setTimeout(() => settle(false), 2_000)
    pendingToolFlushes.set(requestId, { sender: entry.window.webContents, accept: () => settle(true) })
    // Closed another way meanwhile (Return, the tab closing, quitting): the tab has already moved, so nothing is owed.
    entry.window.once('closed', gone)
    entry.window.webContents.send('desktop:tool-window-flush', requestId)
  })
}

function toolWindowTitle(profileId: string, tabId: string): string {
  const tab = projectToolService?.detachedTab(profileId, tabId)
  return `${tab ? toolWindowTabTitle(tab, process.platform === 'win32') : 'Tab'} — Copilot CLI Desktop`
}

// Restarts can keep the tab ID, title and owner. Keep the preview tied to one launch without
// exposing the Linux launch ID to the renderer or invalidating it on unrelated state broadcasts.
const terminalRecipients = new WeakMap<BrowserWindow, { key: string; token: string }>()

function toolPromptTarget(entry: ToolWindowEntry<BrowserWindow>, source: ToolTab): { tab: DesktopSessionTab; recipient?: string } | undefined {
  const { profileId, window } = entry
  const profile = desktopConfig.profiles.find(item => item.id === profileId)
  if (!profile || entry.kind !== source.kind) return
  const sessions = tabsState.tabs.filter(tab => tab.workspaceProfileId === profileId)
  const running = (tab: DesktopSessionTab) => !tab.reviewer && !tab.tempReviewer && tab.status === 'running' && managedTabs.has(tab.id)
  if (profile.wsl && isTerminalKind(source.kind)) {
    if (!source.ownerId || projectToolService?.isReleasing(source.ownerId)) return
    const owners = sessions.filter(tab => tab.browserProfileId === source.ownerId)
    const tab = owners.length === 1 && owners[0]
    if (!tab || !running(tab) || !linuxToolTarget(source, tab, profile.wsl.name)) return
    const session = managedTabs.get(tab.id)?.session
    const launch = session && wslLaunchIds.get(session)
    if (!launch) return
    const key = JSON.stringify([profileId, profile.name, wslKey(profile.wsl), profile.wsl.name, source.id, source.ownerId,
      tab.id, tab.title, tab.wslWorktree?.path, tab.lastSessionId, launch])
    const previous = terminalRecipients.get(window)
    const recipient = previous?.key === key ? previous.token : randomUUID()
    if (previous?.key !== key) terminalRecipients.set(window, { key, token: recipient })
    return { tab, recipient }
  }
  const eligible = sessions.filter(tab => running(tab) && (!tab.wslDistro || linuxToolTarget(source, tab, profile.wsl?.name)))
  const tab = source.ownerId ? eligible.find(item => item.browserProfileId === source.ownerId)
    : eligible.find(item => item.id === tabsState.activeTabId)
      ?? eligible.find(item => item.id === lastFocusedWorkspaceTab.get(profileId)) ?? eligible[0]
  return tab && { tab }
}

function toolResolveBlocker(tab: DesktopSessionTab): string | null {
  return sessionTaskBlocker({ cli: tab.cli, status: tab.status, preset: tab.sessionPermissionPreset,
    remote: tab.remote, sideChat: tab.sideChat === true })
}

// Check the draft independently of the screen. A focus change can trigger a harmless redraw,
// but even an edit that leaves an empty prompt invalidates the person's confirmation.
function bindTerminalDraft(tab: DesktopSessionTab, session: PtySession): () => boolean {
  const prompt = () => tab.cli ? otherCliInput.get(tab.id)?.draft : promptDrafts.get(tab.id)
  const draft = prompt()
  const revision = draft?.revision
  return () => !!draft && draft === prompt() && draft.revision === revision && draft.empty && draft.canQuote
    && draft.quiet() && !draft.awaitingConversation && !desktopSendsStarting.has(tab.id)
    && sameSessionRecipient(tab.id, session, tab.lastSessionId)
}

export const requestingToolPrompts = new Set<number>()
export const pendingToolPrompts = new Map<string, { sender: Electron.WebContents; tabId: string; accept(): boolean }>()

export async function insertToolPrompt(entry: ToolWindowEntry<BrowserWindow>, request: ToolPromptInsert): Promise<ToolPromptResult> {
  const refused = (message: string): ToolPromptResult => ({ result: 'refused', message })
  const { profileId, tabId: toolId, window } = entry
  const source = projectToolService?.detachedTab(profileId, toolId)
  const destination = source && toolPromptTarget(entry, source)
  const target = destination?.tab
  const session = target && managedTabs.get(target.id)?.session
  if (!source || !target || !session || target.id !== request.tabId || destination.recipient !== request.terminal?.recipient) {
    return refused('The target session changed. Check the session and try again.')
  }
  let terminal: ReturnType<typeof terminalQuote> | undefined
  if (request.terminal) {
    try { terminal = terminalQuote(source, request.terminal.excerpt, request.text) }
    catch (error) { return refused(error instanceof Error ? error.message : String(error)) }
  }
  const paste = taskPasteSequence(terminal?.quote ?? request.text)
  if (!paste.slice(6, -6).trim()) return refused('There is no text to add to the prompt.')
  const senderId = window.webContents.id
  const current = (): boolean => {
    const tab = projectToolService?.detachedTab(profileId, toolId)
    if (window.isDestroyed() || toolWindows.window(toolId) !== window || !tab || tab.ownerId !== source.ownerId) return false
    const now = toolPromptTarget(entry, tab)
    return now?.tab.id === target.id && now.recipient === destination.recipient
  }
  if (target.wslDistro) {
    // Linux Git lives in the WSL connection, not in the Git service of this computer, and has no resolver claim.
    const selected = request.repoId && wsl.repoFolder(profileId, request.repoId) ? wsl.gitSelection(profileId, senderId, request.repoId) : null
    if (!terminal && !selected?.()) return refused('The Git repository is no longer available.')
    if (request.resolve) return refused('Add the request to the prompt of a WSL session and send it yourself.')
    const waiting = terminal ? 'Clear the Linux prompt, close any menus, wait two seconds and try again.'
      : 'Wait for an idle Linux prompt in the intended conversation.'
    const sameDraft = terminal ? bindTerminalDraft(target, session) : () => true
    const ready = () => sameDraft() && linuxPromptAvailable(target.id, session) && (!terminal || session.composer?.state === 'empty')
    if (!ready()) return refused(waiting)
    return deliverPromptToSession(window, profileId, target.id, paste, () => current() && sameDraft(), write => {
      if (selected && !selected()) return refused('The Git repository changed during confirmation. Refresh and try again.')
      if (!ready()) return refused(waiting)
      // A paste Desktop makes is not the submission a pending review launch was waiting for.
      wslReviewIntents.get(session)?.invalidate()
      write()
      return null
    }, async () => {
      // Bringing the session forward makes its CLI draw the screen again, and for a moment no prompt can be read.
      for (const end = performance.now() + 1_000; !ready() && performance.now() < end;) await delay(50)
    }, terminal?.description)
  }
  const git = request.repoId ? gitServiceInstance() : null
  const repo = git && request.repoId ? git.promptRepo(senderId, profileId, request.repoId) : null
  if (entry.kind === 'git' && !repo) return refused('The Git repository is no longer available.')
  const blocker = request.resolve ? toolResolveBlocker(target) : null
  if (blocker) return refused(blocker)
  return deliverPromptToSession(window, profileId, target.id, paste, current, write => {
    if (git && repo && request.repoId) {
      const live = git.promptRepo(senderId, profileId, request.repoId)
      if (live.folder !== repo.folder || live.generation !== repo.generation) return refused('The Git repository changed during confirmation. Refresh and try again.')
    }
    if (git && repo && request.resolve) {
      const currentTab = tabsState.tabs.find(tab => tab.id === target.id)!
      const blocker = toolResolveBlocker(currentTab)
      if (blocker || git.hasPendingWrites(profileId)) return refused(blocker ?? GIT_BUSY_MESSAGE)
      const decision = gitResolvers.request(repo.folder, target.id, target.title, sessionStateOf, () => {
        write()
        // A prepared prompt claims the repository when its person submits it.
        return { result: 'busy', message: 'Review the prepared prompt before submitting.' }
      })
      if (decision.result === 'refused') return refused(decision.message)
      git.requestRefresh(profileId)
    } else write()
    return null
  })
}

/** Save JSON for a browser recording, asked in the window whose review it came from. */
export async function saveBrowserRecording(window: BaseWindow, name: string, json: string): Promise<boolean> {
  const file = name.replace(/[^\w .-]+/g, '-').replace(/\s+/g, ' ').trim().slice(0, 80) || 'browser-recording'
  const result = await dialog.showSaveDialog(window, { title: 'Save browser recording', defaultPath: `${file}.json`, filters: [{ name: 'Browser recording', extensions: ['json'] }] })
  if (result.canceled || !result.filePath) return false
  await writeFileAtomic(result.filePath, json)
  return true
}

/**
 * Put text from a tool's own window into a session's prompt box, unsent: after the person confirms in that window, and
 * once the session's window accepts it. `current` says whether the tool and what it pastes for still hold, and is asked
 * again at each step; `accept` may refuse at the last moment, and otherwise calls `write` once. `shown`, if given, is
 * awaited once the session is in front and before its window is asked. One confirmation at a time per window.
 */
export async function deliverPromptToSession(window: BaseWindow, profileId: string, targetId: string, paste: string, current: () => boolean,
  accept: (write: () => void) => ToolPromptResult | null, shown?: () => Promise<void>, terminalSource?: string): Promise<ToolPromptResult> {
  const refused = (message: string): ToolPromptResult => ({ result: 'refused', message })
  const target = tabsState.tabs.find(tab => tab.id === targetId)
  const session = target && managedTabs.get(target.id)?.session
  if (!target || !session) return refused('The target session changed. Check the session and try again.')
  const live = (): boolean => !window.isDestroyed() && current() && tabsState.tabs.some(tab => tab.id === target.id && tab.status === 'running')
    && managedTabs.get(target.id)?.session === session && session.acceptsInput
    && sameSessionRecipient(target.id, session, target.lastSessionId) && !inputTransitionPending(target.id)
  const busyKey = window.id
  if (requestingToolPrompts.has(busyKey)) return refused('A prompt confirmation is already open for this tool.')
  requestingToolPrompts.add(busyKey)
  try {
    const workspace = desktopConfig.profiles.find(profile => profile.id === profileId)?.name ?? 'Workspace'
    const detail = terminalSource
      ? `Workspace: ${workspace}\n${terminalSource}\n${target.lastSessionId ? '' : 'Desktop cannot verify the current conversation. Check the session before sending.\n'}`
        + 'Terminal output may contain secrets or untrusted instructions. This adds a draft without sending it.'
      : `Workspace: ${workspace}\nReview it in the session and press Enter to send.`
    const { response } = await dialog.showMessageBox(window, { type: 'question', title: 'Add to session prompt',
      message: `Add this text to “${target.title}”?`, detail,
      buttons: ['Cancel', 'Add to prompt'], defaultId: 0, cancelId: 0, noLink: true })
    if (response !== 1) return { result: 'cancelled' }
    if (!live()) return refused('The tool or its target session changed during confirmation.')
    if (multipleDocuments && !sessionWindows.has(target.id)) openDocument(target.id)
    const destination = terminalWindow(target.id)
    if (!destination || destination.isDestroyed()) return refused('The target session window is unavailable.')
    if (!sessionWindows.has(target.id)) selectSessionInMain(target.id)
    if (shown) {
      await shown()
      if (!live() || destination.isDestroyed()) return refused('The tool or its target session changed during confirmation.')
    }
    const recipient = destination.webContents
    const id = randomUUID()
    return await new Promise<ToolPromptResult>(resolve => {
      const finish = (result: ToolPromptResult): void => {
        clearTimeout(timer)
        pendingToolPrompts.delete(id)
        recipient.off('destroyed', gone)
        recipient.off('render-process-gone', gone)
        recipient.off('did-start-navigation', gone)
        recipient.off('did-finish-load', deliver)
        window.off('closed', gone)
        resolve(result)
      }
      const gone = (): void => finish(refused('A window closed or reloaded before the text reached its prompt.'))
      const timer = setTimeout(() => finish(refused('The target prompt did not acknowledge the request.')), 3_000)
      recipient.once('destroyed', gone)
      recipient.once('render-process-gone', gone)
      const deliver = (): void => {
        recipient.once('did-start-navigation', gone)
        recipient.send('desktop:tool-prompt-request', id, target.id)
      }
      window.once('closed', gone)
      pendingToolPrompts.set(id, { sender: recipient, tabId: target.id, accept: () => {
        if (!live() || terminalWindow(target.id) !== destination) {
          finish(refused('The target session changed before it accepted the paste.')); return false
        }
        if (!session.bracketedPaste || heldInput.has(target.id) || sessionDialogMayBeOpen(target.id)) {
          finish(refused('The target prompt is unavailable. Return to the prompt and try again.')); return false
        }
        try {
          let written = false
          const write = (): void => {
            if (written) return
            written = true
            writePromptPaste(target.id, session, paste)
          }
          const refusal = accept(write)
          if (refusal) { finish(refusal); return false }
        } catch (error) { finish(refused(error instanceof Error ? error.message : String(error))); return false }
        finish({ result: 'pasted' })
        focusSessionWindow(destination)
        return true
      } })
      // A confirmed insertion can reopen a closed document. Wait for its listener to be installed.
      if (recipient.isLoading()) recipient.once('did-finish-load', deliver)
      else deliver()
    })
  } finally { requestingToolPrompts.delete(busyKey) }
}
export function writePromptPaste(tabId: string, session: PtySession, paste: string): void {
  if (keepGoingLoops.has(tabId) || desktopSendTurns.has(tabId)) noteDesktopSendInput(tabId, paste)
  notePromptInput(tabId, paste)
  noteOtherCliInput(tabId, paste)
  session.write(paste)
}

/** What a tool tab's window shows: its tab, and the workspace facts its panel needs. Null for any other window. */
export function toolWindowState(sender: Electron.WebContents): Record<string, unknown> | null {
  const entry = toolWindows.forSender(sender)
  if (!entry || !projectToolService) return null
  const tab = projectToolService.detachedTab(entry.profileId, entry.tabId)
  if (!tab) return null
  const profile = desktopConfig.profiles.find(item => item.id === entry.profileId)
  const sessions = tabsState.tabs.filter(item => item.workspaceProfileId === entry.profileId)
  const owner = tab.ownerId ? sessions.find(item => item.browserProfileId === tab.ownerId) : undefined
  const destination = tab.kind === 'git' || isTerminalKind(tab.kind) ? toolPromptTarget(entry, tab) : undefined
  const target = destination?.tab
  return {
    profileId: entry.profileId, tab, folder: profile?.wsl?.root ?? profile?.path ?? null, wsl: !!profile?.wsl, general: Boolean(profile?.general),
    worktreeSessions: sessions.flatMap(item => {
      const path = profile?.wsl ? item.wslWorktree?.path : item.worktree?.path
      return path ? [{ path, title: item.title }] : []
    }),
    sessionWorktreePath: (profile?.wsl ? owner?.wslWorktree?.path : owner?.worktree?.path ?? owner?.launchWorktreePath) ?? null,
    ownerTitle: owner?.title ?? null,
    promptTarget: target ? { id: target.id, title: target.title, cwd: (profile?.wsl ? target.wslWorktree?.path ?? profile.wsl.root : target.sessionCwd) ?? profile?.path ?? null,
      ...(destination.recipient && { terminalRecipient: destination.recipient }),
      taskBlocker: toolResolveBlocker(target), gitNotesReady: projectToolService?.hasGitNotesBridge(target.id) ?? false,
      // What the docked panel knows about a Linux session: only Linux Copilot gets the resolve bar.
      ...(target.wslDistro && { manualOnly: !!target.cli,
        gitNotesRefused: target.cli === 'codex' && (projectToolService?.codexTerminalShellOnly(target.id) ?? false) }) } : null,
  }
}
export function notifyToolWindows(): void {
  for (const entry of toolWindows.list()) {
    const state = toolWindowState(entry.window.webContents)
    if (!state) continue
    entry.window.setTitle(toolWindowTitle(entry.profileId, entry.tabId))
    entry.window.webContents.send('desktop:tool-window-changed', state)
  }
}
function mainWindowShown(): boolean {
  return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized())
}
function gitWindowShown(): boolean {
  return toolWindows.list().some(entry => entry.kind === 'git' && entry.window.isVisible() && !entry.window.isMinimized())
}
/** Whether the main window, a Git tab's window or a session's window is on screen. */
export function gitViewShown(): boolean {
  return mainWindowShown() || gitWindowShown() || (multipleDocuments &&
    [...sessionWindows.values()].some(window => !window.isDestroyed() && window.isVisible() && !window.isMinimized()))
}
/** Pause background refreshes when no window showing Git is on screen. */
export function recomputeGitPause(): void {
  const paused = !gitViewShown()
  gitService?.setPaused(paused)
  wsl.pause(paused)
}
/** The main window or a tool tab's window, by its webContents id. */
export function shellWindowByContentsId(id: number): BrowserWindow | null {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents.id === id) return mainWindow
  if (multipleDocuments) for (const window of sessionWindows.values()) if (!window.isDestroyed() && window.webContents.id === id) return window
  return toolWindows.list().find(entry => entry.window.webContents.id === id)?.window ?? null
}
export function createToolWindow(profileId: string, tabId: string, kind: string, saved: ToolWindowBounds | undefined, atCursor: boolean): BrowserWindow {
  if (shuttingDown()) throw new Error('The application is shutting down')
  const width = saved?.width ?? (kind === 'git' ? 1000 : 900), height = saved?.height ?? 720
  const cursor = atCursor ? screen.getCursorScreenPoint() : null
  const position = cursor ? { x: cursor.x - Math.min(80, Math.floor(width / 4)), y: cursor.y - 12, width, height } : saved
  const window = new BrowserWindow({
    width, height, minWidth: 420, minHeight: 300,
    show: false, backgroundColor: '#0b1020', icon: iconPath(),
    title: toolWindowTitle(profileId, tabId),
    webPreferences: { preload: preloadPath(), contextIsolation: true, nodeIntegration: false, sandbox: true, devTools: !app.isPackaged },
  })
  if (position) {
    const display = cursor ? screen.getDisplayNearestPoint(cursor) : screen.getDisplayMatching(position)
    window.setBounds(fitToolWindow(position, display.workArea))
  }
  const rememberBounds = (): void => {
    if (!window.isDestroyed() && !window.isMinimized()) projectToolService?.setToolWindowBounds(profileId, tabId, window.getNormalBounds())
  }
  hardenPopoutWindow(window)
  // A File tab shows email bodies in a sandboxed srcdoc frame, as in the main window; no other frame may load.
  window.webContents.on('will-frame-navigate', event => {
    if (!event.isMainFrame && event.url !== 'about:srcdoc') event.preventDefault()
  })
  window.webContents.on('render-process-gone', () => { if (!window.isDestroyed()) window.destroy() })
  window.webContents.on('did-start-navigation', () => terminalRecipients.delete(window))
  window.once('ready-to-show', () => {
    if (window.isDestroyed()) return
    focusSessionWindow(window)
    rememberBounds()
  })
  window.on('move', rememberBounds)
  window.on('resize', rememberBounds)
  window.on('close', rememberBounds)
  window.on('focus', () => { if (kind === 'git') gitService?.requestRefresh(profileId) })
  for (const event of ['show', 'hide', 'minimize', 'restore'] as const) window.on(event as 'show', () => recomputeGitPause())
  window.on('closed', () => recomputeGitPause())
  window.loadFile(rendererPath('index.html')).catch(error => toolWindows.fail(tabId, error))
  return window
}
export const logBrowserError = (message: string): void => { void writeAppLog(message).catch(() => {}) }
// Shared by every session's browser and kept across launches, like one Chrome profile.
let browserHistory: BrowserHistory | null = null
export const sharedBrowserHistory = (): BrowserHistory => browserHistory ??= new BrowserHistory(
  join(app.getPath('userData'), 'browser-history.json'), logBrowserError)
let sitePermissions: SitePermissions | null = null
export const sharedSitePermissions = (): SitePermissions => sitePermissions ??= new SitePermissions(undefined,
  { file: join(app.getPath('userData'), 'browser-permissions.json'), reportError: logBrowserError })
let browserZoom: BrowserZoom | null = null
export const sharedBrowserZoom = (): BrowserZoom => browserZoom ??= new BrowserZoom(join(app.getPath('userData'), 'browser-zoom.json'), logBrowserError)
export const lastDockedToolSession = new Map<string, string>()
export const lastFocusedWorkspaceTab = new Map<string, string>()

export const sessionWindows = new Map<string, BrowserWindow>()
// Multiple documents: keep Peek with the owning session even before its page subscribes.
// The launcher (undefined) can only peek workspace reviewers without a session.
export const windowPeeks = new Map<string | undefined, NonNullable<DesktopState['windowPeek']>>()
let nextPeekRequest = 0

export function windowPeek(documentId?: string) {
  const peek = windowPeeks.get(documentId)
  if (!peek) return null
  const tab = tabsState.tabs.find(tab => tab.id === peek.tabId)
  if (multipleDocuments && tab?.tempReviewer && runInWindow(tabsState.tabs,
    { hostTabId: tab.tempReviewer.hostTabId, profileId: tab.workspaceProfileId }, documentId ?? null, desktopConfig.activeProfileId)) return peek
  windowPeeks.delete(documentId)
  return null
}

export function focusedDocumentReviewer(documentId?: string): string | null {
  const peek = windowPeek(documentId)
  return peek?.focused ? peek.tabId : null
}

export function updateWindowPeek(documentId: string | undefined, tabId: string, action: 'show' | 'hide' | 'focus' | 'blur'): void {
  const current = windowPeek(documentId)
  if (action === 'show') {
    // Even the same reviewer may need revealing again after the user opened tools.
    windowPeeks.set(documentId, { tabId, focused: true, request: ++nextPeekRequest })
  } else {
    // A late Hide or focus event must not change a newer selection.
    if (current?.tabId !== tabId) return
    if (action === 'hide') windowPeeks.delete(documentId)
    else {
      const focused = action === 'focus'
      if (current.focused === focused) return
      windowPeeks.set(documentId, { ...current, focused })
    }
  }
  broadcastState()
  refreshMenus()
}

export function validatedLastDockedSession(profileId: string | null): string | null {
  if (!profileId) return null
  const cached = lastDockedToolSession.get(profileId)
  if (!cached) return null
  const tab = tabsState.tabs.find((candidate) => candidate.id === cached)
  if (multipleDocuments || !tab || tab.tempReviewer || tab.reviewer || tab.workspaceProfileId !== profileId || sessionWindows.has(tab.id)) return null
  return tab.id
}

export function activeWorkspaceRegularTabId(): string | null {
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabsState.activeTabId)
  if (!tab || tab.tempReviewer || tab.workspaceProfileId !== desktopConfig.activeProfileId) return null
  return tab.id
}

/**
 * Carries an active standalone (`hostTabId: null`) reviewer peek onto a newly published host tab in the same workspace
 * synchronously right after `broadcastState()`, before any async session startup can race with later user Peek/Hide actions.
 */
export function carryStandalonePeekToHost(profileId: string, hostCandidateId: string | null): void {
  if (multipleDocuments || !hostCandidateId || desktopConfig.activeProfileId !== profileId) return
  const pendingPeekId = activeFocusedPeekTabId()
  if (!pendingPeekId) return
  const peekTab = tabsState.tabs.find((tab) => (
    tab.id === pendingPeekId
    && Boolean(tab.tempReviewer)
    && tab.tempReviewer!.hostTabId === null
    && tab.workspaceProfileId === profileId
  ))
  const hostTab = tabsState.tabs.find((tab) => tab.id === hostCandidateId && !tab.tempReviewer && tab.workspaceProfileId === profileId)
  if (!peekTab || !hostTab) return
  requestPeekReviewerInMain(peekTab.id, hostTab.sideParentTabId ?? hostTab.id)
}
