/**
 * IPC registrations for the tools panel: tool tabs, tool windows, terminals, Git drafts and the browser.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { toolWindowActor } from './project-tools.js'
import {
  isTerminalKind,
  type ToolsAction,
} from './tool-tabs.js'
import { writeFileAtomic } from './atomic-file.js'
import {
  BrowserWindow,
  dialog,
  ipcMain,
} from 'electron'
import { isSessionTabId } from './external-targets.js'
import { MAX_TASK_CHARS } from './session-task.js'
import type { ToolPromptInsert } from '../renderer/tool-window-state.js'
import {
  insertToolPrompt,
  lastDockedToolSession,
  pendingToolFlushes,
  pendingToolPrompts,
  saveBrowserRecording,
  sessionWindows,
  toolWindowState,
} from './main-tool-windows.js'
import { assertTrustedIpcSender } from './main-paths.js'
import {
  browserForSender,
  documentActor,
  panelActor,
  recordingFlag,
  recordingId,
  recordingTab,
} from './main-ipc-helpers.js'
import {
  projectTools,
  toolWindows,
} from './main.js'
import {
  desktopConfig,
  mainWindow,
  multipleDocuments,
  tabsState,
} from './main-variables.js'
import { selectSessionInMain } from './main-tab-selection.js'
import { activateProfile } from './main-workspace-switch.js'

export function registerToolTabIpc(): void {
  ipcMain.handle('desktop:tools-state', (event, width: unknown) => {
    assertTrustedIpcSender(event)
    const actor = panelActor(event)
    const initialWidth = typeof width === 'number' ? width : undefined
    if (actor) projectTools().showDocument(actor.profileId, initialWidth, actor.ownerId)
    else projectTools().showProject(desktopConfig.activeProfileId, initialWidth)
    return projectTools().panelState(actor)
  })
  ipcMain.handle('desktop:tools-action', async (event, profileId: unknown, action: unknown) => {
    assertTrustedIpcSender(event)
    const windowed = toolWindows.forSender(event.sender)
    if (typeof profileId !== 'string' || !action || typeof action !== 'object' || typeof (action as { type?: unknown }).type !== 'string') throw new Error('Invalid tools request')
    if (windowed) {
      // A tab's own window returns, renames or closes that tab only.
      const request = action as { type: string; id?: unknown }
      if (profileId !== windowed.profileId || request.id !== windowed.tabId) throw new Error('This window can only change its own tab')
      if (request.type === 'return') { await projectTools().returnToolToPanel(profileId, windowed.tabId); return null }
      const { expectedOwnerId: _ignored, ...own } = action as ToolsAction
      await projectTools().action(profileId, own as ToolsAction, toolWindowActor(windowed.tabId))
      return null
    }
    const actor = panelActor(event, profileId)
    await projectTools().action(profileId, action as ToolsAction, actor)
    return projectTools().panelState(panelActor(event, profileId))
  })
  ipcMain.handle('desktop:tool-window-state', (event) => {
    assertTrustedIpcSender(event)
    return toolWindowState(event.sender)
  })
  ipcMain.handle('desktop:tool-prompt-insert', (event, input: unknown) => {
    assertTrustedIpcSender(event)
    const entry = toolWindows.forSender(event.sender)
    const request = input as Partial<ToolPromptInsert> | null
    if (!entry || (!isTerminalKind(entry.kind) && entry.kind !== 'git') || !request || !isSessionTabId(request.tabId)
      || typeof request.text !== 'string' || !request.text.trim() || request.text.length > MAX_TASK_CHARS
      || (request.terminal !== undefined && (!isTerminalKind(entry.kind) || !request.terminal
        || typeof request.terminal.recipient !== 'string' || request.terminal.recipient.length !== 36
        || !['selection', 'split-selection', 'recent'].includes(request.terminal.excerpt)))
      || (entry.kind === 'git' ? (typeof request.repoId !== 'string' || !/^repo-[1-9]\d{0,8}$/.test(request.repoId)) : request.repoId !== undefined)
      || (request.resolve !== undefined && (request.resolve !== true || entry.kind !== 'git'))) throw new Error('Invalid tool prompt request')
    return insertToolPrompt(entry, request as ToolPromptInsert)
  })
  ipcMain.handle('desktop:tool-prompt-accept', (event, id: unknown, tabId: unknown) => {
    assertTrustedIpcSender(event)
    const request = typeof id === 'string' ? pendingToolPrompts.get(id) : undefined
    return Boolean(request && request.sender === event.sender && request.tabId === tabId && request.accept())
  })
  ipcMain.handle('desktop:tool-window-flushed', (event, requestId: unknown) => {
    assertTrustedIpcSender(event)
    const pending = typeof requestId === 'string' ? pendingToolFlushes.get(requestId) : undefined
    if (pending?.sender === event.sender) pending.accept()
  })
  ipcMain.handle('desktop:tool-terminal-handoff', (event, profileId: unknown, tabId: unknown, frames: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof profileId !== 'string' || typeof tabId !== 'string') throw new Error('Invalid terminal scrollback request')
    projectTools().setTerminalHandoff(profileId, tabId, frames, event.sender.id)
  })
  ipcMain.handle('desktop:tool-terminal-handoff-read', (event, profileId: unknown, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof profileId !== 'string' || typeof tabId !== 'string') throw new Error('Invalid terminal scrollback request')
    return projectTools().takeTerminalHandoff(profileId, tabId, event.sender.id)
  })
  ipcMain.handle('desktop:git-drafts', (event, profileId: unknown, tabId: unknown, drafts: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof profileId !== 'string' || typeof tabId !== 'string') throw new Error('Invalid Git tab')
    projectTools().setGitDrafts(profileId, tabId, drafts, event.sender.id)
  })
  ipcMain.handle('desktop:git-drafts-read', (event, profileId: unknown, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof profileId !== 'string' || typeof tabId !== 'string') throw new Error('Invalid Git tab')
    return projectTools().gitDraftsFor(profileId, tabId, event.sender.id)
  })
  ipcMain.handle('desktop:tool-terminal', (event, profileId: unknown, request: unknown) => {
    assertTrustedIpcSender(event)
    const windowed = toolWindows.forSender(event.sender)
    if (windowed) {
      if (!isTerminalKind(windowed.kind) || profileId !== windowed.profileId) throw new Error('Terminal does not belong to this window')
      return projectTools().terminalAction(windowed.profileId, request, toolWindowActor(windowed.tabId))
    }
    const actor = panelActor(event, profileId)
    if (typeof profileId !== 'string' || (!actor && profileId !== desktopConfig.activeProfileId && !['read', 'resize'].includes(String((request as { action?: unknown } | null)?.action)))) throw new Error('Terminal controls belong to the current project in the main window')
    return projectTools().terminalAction(profileId, request, actor)
  })
  ipcMain.handle('desktop:myterminal', async (event, profileId: unknown, method: unknown, args: unknown) => {
    assertTrustedIpcSender(event)
    const windowed = toolWindows.forSender(event.sender)
    if (windowed) {
      if (!isTerminalKind(windowed.kind) || profileId !== windowed.profileId || typeof method !== 'string' || !Array.isArray(args)) throw new Error('Terminal features belong to this window\'s terminal')
      return projectTools().terminalFeature(windowed.profileId, method, args, windowed.tabId, windowed.window)
    }
    const actor = panelActor(event, profileId)
    if (typeof profileId !== 'string' || (!actor && profileId !== desktopConfig.activeProfileId) || typeof method !== 'string' || !Array.isArray(args)) throw new Error('Terminal features belong to the current project')
    const result = await projectTools().terminalFeature(profileId, method, args, undefined, BrowserWindow.fromWebContents(event.sender), actor)
    return method === 'sessions:connectTemporary' ? projectTools().panelState(panelActor(event, profileId)) : result
  })
  ipcMain.handle('desktop:myterminal-drop', (event, profileId: unknown, paths: unknown) => {
    assertTrustedIpcSender(event)
    const windowed = toolWindows.forSender(event.sender)
    if ((windowed ? !isTerminalKind(windowed.kind) || profileId !== windowed.profileId : (!panelActor(event, profileId) && profileId !== desktopConfig.activeProfileId)) || typeof profileId !== 'string' || !Array.isArray(paths) || paths.length > 1000 || !paths.every(path => typeof path === 'string')) throw new Error('Invalid terminal file drop')
    projectTools().terminalDrop(profileId, paths)
  })
}

export function registerBrowserIpc(): void {
  ipcMain.handle('desktop:browser-show-main', async (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || event.sender !== sessionWindows.get(tabId)?.webContents && event.sender !== mainWindow?.webContents) throw new Error('Session window mismatch')
    const tab = tabsState.tabs.find(tab => tab.id === tabId); if (!tab) throw new Error('Session closed')
    if (tab.tempReviewer) throw new Error('Temporary reviewer sessions do not have a tools panel or browser')
    if (tab.reviewer) throw new Error('Sandboxed PR review sessions do not have a tools panel or browser')
    if (projectTools().showSessionWindow(tab.id)) return
    if (multipleDocuments) {
      const actor = panelActor(event, tab.workspaceProfileId)
      if (!actor || actor.sessionId !== tabId) throw new Error('Open the browser from its session window.')
      const browserTabId = projectTools().sessionBrowserTabId(actor.profileId, tab.id, actor)
      await projectTools().action(actor.profileId, browserTabId ? { type: 'select', id: browserTabId } : { type: 'add', kind: 'browser' }, actor)
      return
    }
    await activateProfile(tab.workspaceProfileId)
    lastDockedToolSession.set(tab.workspaceProfileId, tab.id)
    selectSessionInMain(tab.id)
    // The session's page is in its own window: bring that window forward instead of opening another page.
    if (projectTools().showSessionWindow(tab.id)) return
    await projectTools().action(tab.workspaceProfileId, { type: 'add', kind: 'browser' })
    if (mainWindow && !mainWindow.isDestroyed()) { mainWindow.show(); mainWindow.focus() }
  })

  ipcMain.handle('desktop:browser-open', (event, tabId: unknown) => {
    const { browser, pageId, allowedPageIds } = browserForSender(event, tabId)
    return browser.snapshotForPage(pageId, allowedPageIds)
  })
  ipcMain.handle('desktop:browser-state', (event, tabId: unknown) => {
    const { browser, pageId, allowedPageIds } = browserForSender(event, tabId)
    const state = browser.snapshotForPage(pageId, allowedPageIds)
    // Only the panel's own session's recording; never part of what a CLI reads.
    try { state.recording = projectTools().recordingState(tabId as string) } catch { /* The tab is closing. */ }
    return state
  })
  ipcMain.handle('desktop:browser-record-start', (event, tabId: unknown, options: unknown) => {
    const id = recordingTab(event, tabId)
    const { includeText, labels } = (options ?? {}) as { includeText?: unknown; labels?: unknown }
    return projectTools().startRecording(id, { includeText: recordingFlag(includeText), labels: recordingFlag(labels) })
  })
  ipcMain.handle('desktop:browser-record-pause', (event, tabId: unknown, pause: unknown) => projectTools().pauseRecording(recordingTab(event, tabId), recordingFlag(pause)))
  ipcMain.handle('desktop:browser-record-stop', (event, tabId: unknown) => projectTools().stopRecording(recordingTab(event, tabId)))
  ipcMain.handle('desktop:browser-record-review', (event, tabId: unknown, id: unknown, labels: unknown) =>
    projectTools().reviewRecording(recordingTab(event, tabId), recordingId(id), recordingFlag(labels)))
  ipcMain.handle('desktop:browser-record-rename', (event, tabId: unknown, id: unknown, name: unknown) => {
    if (typeof name !== 'string' || name.length > 500) throw new Error('Invalid recording name')
    projectTools().renameRecording(recordingTab(event, tabId), recordingId(id), name)
  })
  // Add to prompt: the target session is checked before the text is inserted, and again before its CLI may read the recording.
  ipcMain.handle('desktop:browser-record-prompt', (event, tabId: unknown, id: unknown, target: unknown, labels: unknown) =>
    projectTools().recordingPromptFor(recordingTab(event, tabId), recordingId(id), target, recordingFlag(labels)))
  ipcMain.handle('desktop:browser-record-share', (event, tabId: unknown, id: unknown, target: unknown, labels: unknown) => {
    projectTools().shareRecording(recordingTab(event, tabId), recordingId(id), target, recordingFlag(labels))
  })
  ipcMain.handle('desktop:browser-record-save', async (event, tabId: unknown, id: unknown, labels: unknown) => {
    const { name, json } = projectTools().recordingJson(recordingTab(event, tabId), recordingId(id), recordingFlag(labels))
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner || owner.isDestroyed()) throw new Error('Browser window has closed')
    return saveBrowserRecording(owner, name, json)
  })
  ipcMain.handle('desktop:browser-record-close', (event, tabId: unknown, id: unknown, discard: unknown) => {
    projectTools().closeRecordingReview(recordingTab(event, tabId), recordingId(id), recordingFlag(discard))
  })
  ipcMain.handle('desktop:browser-navigate', async (event, tabId: unknown, url: unknown) => {
    const { browser, pageId } = browserForSender(event, tabId)
    if (typeof url !== 'string' || url.length > 8192) throw new Error('Invalid browser URL')
    await browser.loadUrl(pageId, url)
    if (event.sender.isDestroyed()) throw new Error('Browser window has closed')
    const latest = browserForSender(event, tabId)
    return latest.browser.snapshotForPage(latest.pageId, latest.allowedPageIds)
  })
  ipcMain.handle('desktop:browser-action', (event, tabId: unknown, action: unknown) => {
    const { browser, pageId, allowedPageIds } = browserForSender(event, tabId)
    if (typeof action !== 'string') throw new Error('Invalid browser action')
    return browser.actionForPage(pageId, action, allowedPageIds)
  })
  ipcMain.handle('desktop:browser-pick', (event, tabId: unknown) => {
    const { browser, pageId } = browserForSender(event, tabId)
    return browser.pickElementForPage(pageId)
  })
  ipcMain.handle('desktop:browser-pick-many', async (event, tabId: unknown) => {
    const { browser, pageId } = browserForSender(event, tabId)
    await browser.pickElementForPage(pageId, text => { if (!event.sender.isDestroyed()) event.sender.send('desktop:browser-picked', tabId, text) })
  })
  ipcMain.handle('desktop:browser-dialog', async (event, tabId: unknown, accept: unknown, dialogPageId?: unknown) => {
    const { browser, pageId, allowedPageIds } = browserForSender(event, tabId)
    if (typeof accept !== 'boolean' || (dialogPageId !== undefined && typeof dialogPageId !== 'number')) throw new Error('Invalid dialog answer')
    await browser.answerDialogForPage(accept, dialogPageId, pageId, allowedPageIds)
    if (event.sender.isDestroyed()) throw new Error('Browser window has closed')
    const latest = browserForSender(event, tabId)
    return latest.browser.snapshotForPage(latest.pageId, latest.allowedPageIds)
  })
  ipcMain.handle('desktop:browser-screenshot', (event, tabId: unknown) => {
    const { browser, pageId } = browserForSender(event, tabId)
    return browser.screenshotPageToClipboard(pageId)
  })
  ipcMain.handle('desktop:browser-find', (event, tabId: unknown, text: unknown, forward: unknown, next: unknown) => {
    const { browser, pageId, allowedPageIds } = browserForSender(event, tabId)
    if (typeof text !== 'string' || text.length > 500 || typeof forward !== 'boolean' || typeof next !== 'boolean') throw new Error('Invalid find request')
    return browser.findInPage(pageId, text, forward, next, allowedPageIds)
  })
  ipcMain.handle('desktop:browser-find-stop', (event, tabId: unknown) => {
    const { browser, pageId, allowedPageIds } = browserForSender(event, tabId)
    return browser.stopFindInPage(pageId, allowedPageIds)
  })
  ipcMain.handle('desktop:browser-pick-cancel', (event, tabId: unknown) => {
    const { browser, pageId } = browserForSender(event, tabId)
    browser.cancelPickForPage(pageId)
  })
  ipcMain.handle('desktop:browser-export', async (event, tabId: unknown, kind: unknown) => {
    const { browser, pageId, allowedPageIds } = browserForSender(event, tabId)
    if (kind !== 'console' && kind !== 'network') throw new Error('Invalid browser export')
    // One copy of the state: `snapshot` copies all of it each time it is read, and this used to read it once per entry.
    const captured = browser.snapshotForPage(pageId, allowedPageIds)
    const data = JSON.stringify(captured[kind].filter(entry => entry.pageId === pageId), null, 2)
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner || owner.isDestroyed()) throw new Error('Browser window has closed')
    const result = await dialog.showSaveDialog(owner, { title: `Save captured ${kind} log`,
      defaultPath: `browser-${kind}-${new Date().toISOString().replaceAll(':', '-')}.json`,
      filters: [{ name: 'JSON log', extensions: ['json'] }] })
    if (!result.canceled && result.filePath) await writeFileAtomic(result.filePath, data)
  })
  ipcMain.handle('desktop:browser-bounds', (event, tabId: unknown, bounds: unknown) => {
    assertTrustedIpcSender(event)
    const isMain = Boolean(mainWindow && event.sender === mainWindow.webContents)
    const actor = !isMain && multipleDocuments ? documentActor(event.sender) : undefined
    if ((!isMain && !actor) || typeof tabId !== 'string') throw new Error('Invalid browser owner')
    if (bounds !== null && (!bounds || typeof bounds !== 'object' || !['x', 'y', 'width', 'height'].every(key => typeof (bounds as Record<string, unknown>)[key] === 'number' && Number.isFinite((bounds as Record<string, number>)[key]) && (bounds as Record<string, number>)[key]! >= 0 && (bounds as Record<string, number>)[key]! <= 20000))) throw new Error('Invalid browser bounds')
    const senderWindow = isMain ? mainWindow : BrowserWindow.fromWebContents(event.sender)
    projectTools().bounds(tabId, bounds as import('./browser-debug-types.js').BrowserBounds | null, senderWindow)
  })
}
