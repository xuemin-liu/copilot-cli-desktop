/**
 * IPC registrations for the session terminal: size, backlog and snapshots, fan-out pasting, the clipboard and
 * context menu, PR previews, logs and diagnostics, and installing or reconnecting Copilot.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import {
  parseTerminalPullUrl,
  type TerminalPullPreview,
} from './terminal-pr-preview-types.js'
import {
  authorizeTerminalPullPreview,
  readTerminalPullPreview,
  terminalPullRepository,
} from './terminal-pr-preview.js'
import { workspaceIdentity } from './wsl-location.js'
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  Menu,
} from 'electron'
import { activeWorkspaceProfile } from './desktop-config.js'
import { isSessionTabId } from './external-targets.js'
import { fanOutReadiness } from './fan-out-readiness.js'
import { isRemoteSessionId } from './session-id.js'
import { taskPasteSequence } from './session-task.js'
import { sessionDialogMayBeOpen } from './main-meeting-delivery.js'
import {
  sessionWindows,
  writePromptPaste,
} from './main-tool-windows.js'
import {
  copyDiagnosticsToClipboard,
  showSessionLog,
} from './main-window-tray.js'
import { assertMainWindowSender } from './main-file-tabs.js'
import {
  managedTabs,
  sessionOutputSequences,
} from './main-state.js'
import { assertTrustedIpcSender } from './main-paths.js'
import {
  ownsSessionTerminal,
  snapshot,
  terminalPullContext,
  terminalPullRequests,
} from './main-session-windows.js'
import { pendingFanOutPastes } from './main-session-launch.js'
import { createSessionTab } from './main-session-start.js'
import {
  heldInput,
  terminalSizes,
} from './main-session-names.js'
import { openWorkflowUrl } from './main-ipc-helpers.js'
import {
  desktopConfig,
  meetingGitRunner,
  multipleDocuments,
  retryResolution,
  tabsState,
} from './main.js'
import { maintainCopilotCli } from './main-copilot-cli.js'
import { showSettingsWindow } from './main-windows.js'

export function registerTerminalIpc(): void {
  ipcMain.handle('desktop:resize-tab', (event, tabId: unknown, cols: unknown, rows: unknown) => {
    assertTrustedIpcSender(event)
    if (
      !isSessionTabId(tabId)
      || typeof cols !== 'number'
      || typeof rows !== 'number'
      || !Number.isFinite(cols)
      || !Number.isFinite(rows)
      || cols < 1 || rows < 1 || cols > 1_000 || rows > 1_000
    ) {
      throw new Error('Invalid pty resize request')
    }
    if (!ownsSessionTerminal(event, tabId) || !tabsState.tabs.some((tab) => tab.id === tabId)) return
    const size = { cols: Math.max(1, Math.round(cols)), rows: Math.max(1, Math.round(rows)) }
    // Kept even when the tab has no process yet: a dormant tab's pane measures itself before its process starts.
    terminalSizes.set(tabId, size)
    managedTabs.get(tabId)?.session.resize(size.cols, size.rows)
  })
  ipcMain.handle('desktop:get-tab-backlog', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string') throw new Error('Invalid session tab')
    if (multipleDocuments && !ownsSessionTerminal(event, tabId)) throw new Error('This terminal belongs to another window')
    return managedTabs.get(tabId)?.session.recentOutputText ?? ''
  })
  // One small answer per poll: the page used to fetch the whole application state and the session's whole output for it.
  ipcMain.handle('desktop:fan-out-readiness', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId)) throw new Error('Invalid session tab')
    const managed = managedTabs.get(tabId)
    return fanOutReadiness(managed ? { poppedOut: sessionWindows.has(tabId) && !multipleDocuments, recentOutput: managed.session.recentOutputText } : null)
  })
  // The launcher has no terminal pane in Multiple mode. Only a just-created fan-out process can
  // receive this one unsent paste, and only while the prompt is ready and its document is open.
  ipcMain.handle('desktop:fan-out-paste', (event, tabId: unknown, prompt: unknown) => {
    assertMainWindowSender(event)
    if (!multipleDocuments || !isSessionTabId(tabId) || typeof prompt !== 'string' || !sessionWindows.has(tabId)) return false
    const session = managedTabs.get(tabId)?.session
    if (!session || !pendingFanOutPastes.delete(session) || !session.acceptsInput || !session.bracketedPaste
      || heldInput.has(tabId) || sessionDialogMayBeOpen(tabId)
      || fanOutReadiness({ poppedOut: false, recentOutput: session.recentOutputText }) !== 'ready') return false
    writePromptPaste(tabId, session, taskPasteSequence(prompt))
    return true
  })
  ipcMain.handle('desktop:get-tab-snapshot', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId)) throw new Error('Invalid session tab')
    if (multipleDocuments && !ownsSessionTerminal(event, tabId)) throw new Error('This terminal belongs to another window')
    return { data: managedTabs.get(tabId)?.session.recentOutputText ?? '', sequence: sessionOutputSequences.get(tabId) ?? 0 }
  })
  ipcMain.handle('desktop:open-settings', (event) => {
    assertTrustedIpcSender(event, true)
    return showSettingsWindow()
  })
  ipcMain.handle('desktop:show-session-log', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId) || !tabsState.tabs.some((tab) => tab.id === tabId)) throw new Error('Invalid session tab')
    return showSessionLog(tabId)
  })
  ipcMain.handle('desktop:copy-diagnostics', (event) => {
    assertTrustedIpcSender(event)
    copyDiagnosticsToClipboard()
  })
  ipcMain.handle('desktop:read-clipboard-text', (event) => {
    assertTrustedIpcSender(event)
    return clipboard.readText()
  })
  ipcMain.handle('desktop:copy-text', (event, text: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof text !== 'string') throw new Error('Invalid clipboard text')
    // Keep an accidentally huge terminal selection from blocking Electron's
    // main process while still allowing comfortably large command output.
    if (text.length > 1_000_000) throw new Error('Clipboard text is too large')
    clipboard.writeText(text)
  })
  ipcMain.handle('desktop:show-terminal-context-menu', (event, text: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof text !== 'string' || text.length === 0) throw new Error('Invalid clipboard text')
    if (text.length > 1_000_000) throw new Error('Clipboard text is too large')
    const owner = BrowserWindow.fromWebContents(event.sender)
    Menu.buildFromTemplate([
      { label: 'Copy', click: () => clipboard.writeText(text) },
    ]).popup(owner ? { window: owner } : {})
  })
  ipcMain.handle('desktop:terminal-pr-preview', async (event, tabId: unknown, id: unknown, url: unknown, processId: unknown): Promise<TerminalPullPreview> => {
    assertTrustedIpcSender(event)
    const target = parseTerminalPullUrl(url)
    if (!isSessionTabId(tabId) || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) || !target) return { kind: 'unavailable' }
    const context = terminalPullContext(event, tabId)
    if (!context || context.tab.processId !== processId) return { kind: 'cancelled' }
    terminalPullRequests.get(tabId)?.controller.abort()
    const controller = new AbortController()
    const current = () => !controller.signal.aborted && terminalPullContext(event, tabId)?.identity === context.identity
    const entry = { id, sender: event.sender, controller, current }
    terminalPullRequests.set(tabId, entry)
    const destroyed = () => controller.abort()
    event.sender.once('destroyed', destroyed)
    try {
      const authorized = await authorizeTerminalPullPreview(target, current,
        () => terminalPullRepository(context.folder, context.tab.launchWorktreePath, controller.signal, meetingGitRunner), async repository => {
        const owner = BrowserWindow.fromWebContents(event.sender)
        if (!owner) return false
        const consent = await dialog.showMessageBox(owner, {
          type: 'question', title: 'Preview GitHub PR', message: `Read ${target.owner}/${target.repository} with your signed-in GitHub account?`,
          detail: `Workspace repository: ${repository ?? 'Unknown'}\n${target.url}`,
          buttons: ['Cancel', 'Preview'], defaultId: 0, cancelId: 0, signal: controller.signal,
        })
        return consent.response === 1
      })
      if (!authorized) return { kind: 'cancelled' }
      return await readTerminalPullPreview(target, app.getPath('userData'), controller.signal, current)
    } catch {
      return { kind: current() ? 'unavailable' : 'cancelled' }
    } finally {
      event.sender.removeListener('destroyed', destroyed)
      if (terminalPullRequests.get(tabId) === entry) terminalPullRequests.delete(tabId)
    }
  })
  ipcMain.handle('desktop:cancel-terminal-pr-preview', (event, tabId: unknown, id: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(tabId)) return
    const request = terminalPullRequests.get(tabId)
    if (request?.sender === event.sender && request.id === id) request.controller.abort()
  })
  ipcMain.handle('desktop:retry-resolution', (event) => {
    assertTrustedIpcSender(event)
    return retryResolution()
  })
  ipcMain.handle('desktop:install-copilot', async (event) => {
    assertTrustedIpcSender(event)
    await maintainCopilotCli('install')
    return snapshot()
  })
  ipcMain.handle('desktop:connect-remote-session', (event, sessionId: unknown, workspace: unknown) => {
    assertTrustedIpcSender(event)
    if (!isRemoteSessionId(sessionId)) throw new Error('Enter a valid remote session or task ID')
    const profile = activeWorkspaceProfile(desktopConfig)
    if (!profile || workspace !== workspaceIdentity(profile)) throw new Error('The selected workspace changed. Reopen Connect to remote.')
    if (profile.wsl) assertMainWindowSender(event)
    return createSessionTab(profile, 'new', null, [], sessionId)
  })
  ipcMain.handle('desktop:open-external-url', async (event, url: unknown) => {
    assertTrustedIpcSender(event)
    await openWorkflowUrl(url)
  })
}
