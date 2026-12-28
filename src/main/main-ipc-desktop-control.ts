/**
 * IPC registrations for Codex terminal access and desktop control.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import {
  dialog,
  ipcMain,
} from 'electron'
import { isSessionTabId } from './external-targets.js'
import { LinuxDesktopControl } from './linux-desktop-control.js'
import {
  DesktopControl,
  DesktopControlError,
} from './desktop-control.js'
import { sessionWindows } from './main-tool-windows.js'
import { managedTabs } from './main-state.js'
import { assertTrustedIpcSender } from './main-paths.js'
import {
  sessionWindowId,
  snapshot,
  terminalWindow,
} from './main-session-windows.js'
import {
  desktopControlTab,
  terminalPrompts,
} from './main-desktop-control.js'
import {
  broadcastState,
  projectTools,
} from './main.js'
import {
  mainWindow,
  tabsState,
} from './main-variables.js'
import { desktopControl } from './main-desktop-control-start.js'

export function registerDesktopControlIpc(): void {
  ipcMain.handle('desktop:codex-terminal-access', async (event, id: unknown, enabled: unknown) => {
    assertTrustedIpcSender(event)
    if (!isSessionTabId(id) || typeof enabled !== 'boolean') throw new Error('Invalid terminal access request')
    const owner = terminalWindow(id)
    const session = managedTabs.get(id)?.session
    const validate = (): void => {
      assertTrustedIpcSender(event)
      if (!owner || owner.isDestroyed() || owner !== terminalWindow(id) || event.sender !== owner.webContents
        || !session || managedTabs.get(id)?.session !== session) throw new Error('Invalid terminal access target')
    }
    validate()
    if (terminalPrompts.has(id)) throw new Error('Terminal access confirmation already open.')
    terminalPrompts.add(id)
    try {
      await projectTools().setCodexTerminalAccess(id, enabled, async () => {
        const tab = tabsState.tabs.find(t => t.id === id)!
        const { response } = await dialog.showMessageBox(owner!, {
          type: 'warning', buttons: ['Cancel', 'Allow terminal'], defaultId: 0, cancelId: 0,
          ...(tab.wslDistro ? {
            message: `Allow Codex in “${tab.title}” to control its WSL terminals in ${tab.wslDistro}?`,
            detail: `Codex can read output, interrupt programs and run commands as your Linux user, outside its sandbox and approval prompts, in ${tab.wslDistro} terminals owned by this session. Other processes of this session can use the same connection. Using /clear, /resume or /permissions in Codex does not revoke access. Use Revoke terminal or end the session process.`,
          } : {
            message: `Allow Codex in “${tab.title}” to control its local terminals?`,
            detail: 'Codex can read output, interrupt programs and run commands outside its sandbox and approval prompts in local terminals owned by this session. Changing /permissions does not revoke access. Use Revoke terminal or end the session process.',
          }),
        })
        if (response !== 1) return false
        validate()
        return true
      })
      broadcastState()
    } finally {
      terminalPrompts.delete(id)
    }
  })

  ipcMain.handle('desktop:desktop-control-set', async (event, tabId: unknown, enabled: unknown) => {
    const id = desktopControlTab(event, tabId)
    if (typeof enabled !== 'boolean') throw new Error('Invalid desktop control state')
    try {
      if (enabled) await desktopControl!.enable(id)
      else await desktopControl!.disable(id)
    } catch (error) {
      if (error instanceof DesktopControlError) throw new Error(error.message)
      throw error
    }
    broadcastState()
    return snapshot(sessionWindowId(event.sender))
  })
  ipcMain.handle('desktop:desktop-control-resume', (event, tabId: unknown) => {
    desktopControl!.resume(desktopControlTab(event, tabId))
    return snapshot(sessionWindowId(event.sender))
  })
  ipcMain.handle('desktop:desktop-control-pause', (event, tabId: unknown) => {
    const id = desktopControlTab(event, tabId)
    if (!(desktopControl instanceof LinuxDesktopControl)) throw new Error('No virtual display.')
    desktopControl.pause(id)
    return snapshot(sessionWindowId(event.sender))
  })
  ipcMain.handle('desktop:desktop-control-preview', (event, tabId: unknown, frame: unknown) => {
    const id = desktopControlTab(event, tabId)
    if (event.sender !== mainWindow?.webContents && sessionWindows.get(id)?.webContents !== event.sender) throw new Error('Invalid display owner.')
    if (!(desktopControl instanceof LinuxDesktopControl) || typeof frame !== 'string') return null
    return desktopControl.preview(id, frame)
  })
  ipcMain.handle('desktop:desktop-control-revoke', (event, tabId: unknown, key: unknown) => {
    const id = desktopControlTab(event, tabId)
    if (typeof key !== 'string' || key.length > 2048) throw new Error('Invalid app')
    if (!(desktopControl instanceof DesktopControl)) throw new Error('No physical desktop.')
    desktopControl.revoke(id, key)
    return snapshot(sessionWindowId(event.sender))
  })
  ipcMain.handle('desktop:desktop-control-full-screen', (event, tabId: unknown, allowed: unknown) => {
    const id = desktopControlTab(event, tabId)
    if (tabsState.tabs.find(tab => tab.id === id)?.wslDistro) throw new Error('WSL can capture application windows only.')
    if (typeof allowed !== 'boolean') throw new Error('Invalid full-screen choice')
    if (!(desktopControl instanceof DesktopControl)) throw new Error('No physical desktop.')
    desktopControl.setFullScreen(id, allowed)
    return snapshot(sessionWindowId(event.sender))
  })
}
