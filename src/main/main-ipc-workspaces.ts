/**
 * IPC registrations for workspaces: the sidebar view, selecting and creating workspaces, WSL distributions and
 * tools, and activating or removing a profile.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import {
  checkDistribution,
  checkWslToolDirectories,
  listWslDistributions,
} from './wsl-process.js'
import { validDistribution } from './wsl-location.js'
import { workspaceRevealPath } from './workspace-reveal.js'
import {
  dialog,
  ipcMain,
  shell,
} from 'electron'
import type { SidebarView } from './types.js'
import { refreshMenus } from './main-window-tray.js'
import {
  cancelWorkspaceClone,
  startWorkspaceClone,
} from './main-workspace-clone.js'
import {
  createGeneralWorkspace,
  selectWorkspace,
} from './main-workspaces.js'
import { assertMainWindowSender } from './main-file-tabs.js'
import { shuttingDown } from './main-state.js'
import { assertTrustedIpcSender } from './main-paths.js'
import {
  openDocument,
  ownsSessionTerminal,
  snapshot,
} from './main-session-windows.js'
import { activateWorkspace } from './main-session-start.js'
import { openSelectedProfile } from './main-ipc-helpers.js'
import {
  wsl,
  wslVersions,
} from './main.js'
import {
  configWritesBlocked,
  desktopConfig,
  mainWindow,
  multipleDocuments,
  tabsState,
} from './main-variables.js'
import { removeWorkspace } from './main-workspace-switch.js'

/** Ask the main window for its new-session dialog, where the session is named before it starts (menu and tray). */
// Mirrors the renderer's saved choice so the View menu can check the right items.
export let sidebarView: SidebarView = { group: 'workspace', order: 'manual' }

export function registerWorkspaceIpc(): void {
  ipcMain.handle('desktop:sidebar-view-changed', (event, view: unknown) => {
    // The renderer also reports this on mount. It only mirrors the sidebar's selection in the native menu.
    assertTrustedIpcSender(event, true)
    const { group, order } = (view ?? {}) as Partial<Record<keyof SidebarView, unknown>>
    if ((group !== 'workspace' && group !== 'list') || (order !== 'manual' && order !== 'last-updated')) throw new Error('Invalid sidebar view')
    sidebarView = { group, order }
    refreshMenus()
  })
  ipcMain.handle('desktop:select-workspace', (event) => {
    assertTrustedIpcSender(event)
    return selectWorkspace()
  })
  ipcMain.handle('desktop:clone-workspace', startWorkspaceClone)
  ipcMain.handle('desktop:cancel-workspace-clone', cancelWorkspaceClone)
  ipcMain.handle('desktop:wsl-distributions', event => {
    assertMainWindowSender(event)
    return listWslDistributions()
  })
  ipcMain.handle('desktop:wsl-tool-preferences', async (event, distro: unknown) => {
    assertMainWindowSender(event)
    if (!validDistribution(distro)) throw new Error('Choose a WSL distribution.')
    await checkDistribution(distro)
    assertMainWindowSender(event)
    return wsl.tools.read(distro)
  })
  ipcMain.handle('desktop:wsl-save-tool-paths', async (event, distro: unknown, directories: unknown) => {
    assertMainWindowSender(event)
    if (!validDistribution(distro)) throw new Error('Choose a WSL distribution.')
    const check = async () => {
      await checkDistribution(distro)
      assertMainWindowSender(event)
      if (shuttingDown() || configWritesBlocked) throw new Error('Desktop cannot save Linux tool paths right now.')
    }
    await check()
    return wsl.tools.save(distro, directories, async paths => {
      const answer = await dialog.showMessageBox(mainWindow!, {
        type: 'warning', title: 'Linux tools', message: `Trust these tool directories in ${distro.name}?`,
        detail: 'Desktop will look here first for programs used by all workspaces, sessions, helpers and background checks in this distribution. Only add directories you trust.\n\n'
          + paths.join('\n'),
        buttons: ['Cancel', 'Trust and save'], cancelId: 0, defaultId: 0,
      })
      if (answer.response !== 1) throw new Error('Linux tool paths were not changed.')
      assertMainWindowSender(event)
      await checkWslToolDirectories(distro, paths)
    }, check)
  })
  ipcMain.handle('desktop:wsl-inspect-tools', (event, distro: unknown) => {
    assertMainWindowSender(event)
    return wsl.inspectTools(distro)
  })
  ipcMain.handle('desktop:wsl-recheck-cli', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    const tab = tabsState.tabs.find(t => t.id === tabId)
    if (!tab?.wslDistro || !ownsSessionTerminal(event, tab.id) || (tab.status !== 'running' && tab.status !== 'approval-needed')
      || !wslVersions.view(tab.id, desktopConfig.profiles.find(p => p.id === tab.workspaceProfileId)?.wsl, tab.cli ?? 'copilot')) {
      throw new Error('Recheck from the running WSL tab.')
    }
    return wslVersions.recheck(tab.id)
  })
  ipcMain.handle('desktop:wsl-browse', (event, distro: unknown, path: unknown) => {
    assertMainWindowSender(event)
    return wsl.browse(distro, path)
  })
  ipcMain.handle('desktop:wsl-open', async (event, distro: unknown, path: unknown) => {
    assertMainWindowSender(event)
    if (typeof path !== 'string') throw new Error('Enter a Linux folder.')
    const { target } = await wsl.browse(distro, path)
    assertMainWindowSender(event)
    if (shuttingDown() || configWritesBlocked) throw new Error('Desktop cannot add a workspace right now.')
    const profile = activateWorkspace(target, { manualSessionStart: true })
    return openSelectedProfile(profile.id)
  })

  ipcMain.handle('desktop:create-general-workspace', (event, name: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof name !== 'string') throw new Error('Invalid workspace name')
    return createGeneralWorkspace(name)
  })
  ipcMain.handle('desktop:activate-profile', (event, profileId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof profileId !== 'string') throw new Error('Invalid workspace profile')
    if (multipleDocuments && tabsState.activeTabId && tabsState.tabs.some(tab => tab.id === tabsState.activeTabId && tab.workspaceProfileId === profileId)) {
      openDocument(tabsState.activeTabId)
    }
    return openSelectedProfile(profileId)
  })
  ipcMain.handle('desktop:remove-profile', async (event, profileId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof profileId !== 'string') throw new Error('Invalid workspace profile')
    await removeWorkspace(profileId)
    return snapshot()
  })
  ipcMain.handle('desktop:reveal-workspace', async (event, profileId: unknown) => {
    assertMainWindowSender(event)
    const find = () => desktopConfig.profiles.find(profile => profile.id === profileId) ?? null
    const profile = find()
    if (!profile) throw new Error('Invalid workspace profile')
    shell.showItemInFolder(await workspaceRevealPath(profile, { platform: process.platform, checkDistribution, current: find }))
  })
}
