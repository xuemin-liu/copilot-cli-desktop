/**
 * Desktop control: approvals, starting control for a session on Windows and Linux.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It takes the shared variables from main-variables.ts and does not import main.ts itself, but the main-*.ts files
 *   it imports do, so importing this file still loads main.ts and starts the app. It cannot be unit-tested by itself;
 *   test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import {
  dialog,
  type IpcMainInvokeEvent,
} from 'electron'
import { isSessionTabId } from './external-targets.js'
import { sessionCliLabel } from './session-cli.js'
import {
  sessionDesktopAllowed,
  wslSessionToolsAllowed,
} from './session-tools-policy.js'
import {
  DesktopControl,
  type DesktopControlHost,
} from './desktop-control.js'
import { sessionWindows } from './main-tool-windows.js'
import {
  desktopConfig,
  mainWindow,
  projectToolService,
  tabsState,
} from './main-variables.js'
import { desktopControl } from './main-desktop-control-start.js'
import { assertTrustedIpcSender } from './main-paths.js'
import { sessionWindowId } from './main-session-windows.js'

// Window names and session titles are untrusted. Keep them on a single line of the permission dialog.
function desktopLabel(value: string, limit = 160): string {
  const safe = value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ch => '\\u{' + ch.codePointAt(0)!.toString(16) + '}')
  return safe.length > limit ? safe.slice(0, limit) + '…' : safe
}

/** Ask the person whether Copilot may control an app (or capture a whole display) in a session. */
export const askDesktopApproval: DesktopControlHost['approve'] = async (request, signal) => {
  const owner = sessionWindows.get(request.tabId) ?? mainWindow
  if (!owner || owner.isDestroyed() || signal.aborted) return 'deny'
  if (owner.isMinimized()) owner.restore()
  if (!owner.isVisible()) owner.show()
  owner.focus()
  if (!owner.isFocused()) owner.flashFrame(true)
  const tab = tabsState.tabs.find(tab => tab.id === request.tabId)
  if (!tab || signal.aborted) return 'deny'
  const title = (tab.wslDistro ? 'WSL · ' + desktopLabel(tab.wslDistro) + ' · ' : '') + desktopLabel(tab.title)
  const target = tab.wslDistro && request.window
  const app = desktopLabel(request.app)
  const actions: Record<string, string> = {
    windows: 'list open windows', screenshot: 'take a screenshot of ' + app, focus: 'bring ' + app + ' to the front',
    click: 'click in ' + app, move: 'move the pointer in ' + app, drag: 'drag in ' + app,
    scroll: 'scroll in ' + app, type: 'type in ' + app, key: 'send a keystroke to ' + app,
  }
  const sessionAccess = request.screen ? 'allow full-display screenshots' : request.command === 'windows'
    ? 'keep desktop control on and ask about each app' : 'allow screenshots and input in all eligible windows of ' + app
  const { response } = await dialog.showMessageBox(owner, {
    type: request.warning ? 'warning' : 'question',
    title: 'Desktop control',
    message: `Allow “${title}” to ${actions[request.command]}?`,
    detail: [tab.wslDistro && 'Copilot session ' + desktopLabel(tab.lastSessionId ?? tab.id),
      target && 'Window ' + desktopLabel(target.id) + ' · “' + desktopLabel(target.title || 'Untitled') + '”',
      desktopLabel(request.detail, 1024), request.warning && desktopLabel(request.warning, 1024),
      request.scope === 'off' && 'Desktop control is off for this session.',
      request.scope !== 'once' && `Allow once approves this action. Allow for this session will ${sessionAccess}.`].filter(Boolean).join('\n\n'),
    buttons: request.scope === 'once' ? ['Deny', 'Allow once'] : ['Deny', 'Allow once', 'Allow for this session'],
    // A first-use prompt can appear while the person is pressing Enter in another app.
    defaultId: 0,
    cancelId: 0,
    noLink: true,
    signal,
  })
  return response === 2 ? 'session' : response === 1 ? 'once' : 'deny'
}

export function desktopSessionRefusal(tabId: string): string | null {
  const tab = tabsState.tabs.find(entry => entry.id === tabId)
  if (!tab) return 'This session is not open.'
  if (!desktopConfig.desktopControl) return 'Allow desktop control in Settings first.'
  if (tab.remote) return 'A remote session runs on another computer, so it can’t control this one.'
  if (tab.sideChat) return 'Side chats can’t use desktop control.'
  if (tab.tempReviewer || tab.reviewer) return 'PR reviewer sessions are sandboxed and cannot use desktop control.'
  if (tab.cli) return `Desktop control works with Copilot sessions, not ${sessionCliLabel(tab.cli)}.`
  if (tab.wslDistro) {
    return desktopControl instanceof DesktopControl && desktopControl.hasWslRoute(tabId) && wslSessionToolsAllowed(tab)
      && projectToolService?.wslToolsReady(tabId) ? null : 'Restart an eligible WSL Copilot session with shell access to use desktop control.'
  }
  if (!sessionDesktopAllowed(tab) || !desktopControl?.isRegistered(tabId)) return 'Restart an eligible session with shell access to use desktop control.'
  return null
}

export const terminalPrompts = new Set<string>()

/** Only the person, from the session's own window or the main window, turns desktop control on or changes its grants. */
export function desktopControlTab(event: IpcMainInvokeEvent, tabId: unknown): string {
  assertTrustedIpcSender(event)
  if (!isSessionTabId(tabId) || !tabsState.tabs.some(tab => tab.id === tabId)) throw new Error('Invalid session tab')
  const own = sessionWindowId(event.sender)
  if (own !== undefined && own !== tabId) throw new Error('Invalid session tab')
  if (!desktopControl) throw new Error('Desktop control is unavailable on this platform.')
  return tabId
}
