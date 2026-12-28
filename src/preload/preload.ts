/**
 * The preload script of the main window and the windows that show one session or tool: puts window.copilotDesktop
 * together from the parts in src/bridge/. scripts/build-renderer.mjs bundles it into dist/src/preload/preload.cjs,
 * because a sandboxed preload script can load nothing but electron.
 */
import {
  contextBridge,
  ipcRenderer,
  webUtils,
} from 'electron'
import { workflowsBridge } from '../bridge/workflows.js'
import { reviewsBridge } from '../bridge/reviews.js'
import { sessionTabsBridge } from '../bridge/session-tabs.js'
import { toolsBridge } from '../bridge/tools.js'
import { gitBridge } from '../bridge/git.js'
import { gitNotesBridge } from '../bridge/git-notes.js'
import { workspacesBridge } from '../bridge/workspaces.js'
import { filesBridge } from '../bridge/files.js'
import { sessionControlBridge } from '../bridge/session-control.js'
import { transfersBridge } from '../bridge/transfers.js'
import { terminalBridge } from '../bridge/terminal.js'
import { desktopControlBridge } from '../bridge/desktop-control.js'
import { skillsBridge } from '../bridge/skills.js'
import { meetingsBridge } from '../bridge/meetings.js'
import { usageMigrationBridge } from '../bridge/usage-migration.js'
import type { IpcListener } from '../bridge/parts.js'
import type { CopilotDesktopBridge } from '../renderer/global.js'

const listen = (channel: string, listener: (...args: any[]) => void): (() => void) => {
  const handler: IpcListener = (_event, ...args) => listener(...args)
  ipcRenderer.on(channel, handler)
  return () => ipcRenderer.removeListener(channel, handler)
}

// MyTerminal preload's capture-phase File -> native path bridge. Paths cannot be supplied by renderer JavaScript.
const terminalDropPaths: string[] = []
window.addEventListener('DOMContentLoaded', () => {
  document.addEventListener('drop', event => {
    terminalDropPaths.length = 0
    if (!event.isTrusted) return
    for (const file of event.dataTransfer?.files || []) {
      try { const path = webUtils.getPathForFile(file); if (path) terminalDropPaths.push(path) } catch { /* Not a native file. */ }
    }
  }, true)
})

const parts = { ipcRenderer, listen, terminalDropPaths }
const bridge: CopilotDesktopBridge = {
  ...workflowsBridge(parts),
  ...reviewsBridge(parts),
  ...sessionTabsBridge(parts),
  ...toolsBridge(parts),
  ...gitBridge(parts),
  ...gitNotesBridge(parts),
  ...workspacesBridge(parts),
  ...filesBridge(parts),
  ...sessionControlBridge(parts),
  ...transfersBridge(parts),
  ...terminalBridge(parts),
  ...desktopControlBridge(parts),
  ...skillsBridge(parts),
  ...meetingsBridge(parts),
  ...usageMigrationBridge(parts),
}
contextBridge.exposeInMainWorld('copilotDesktop', bridge)
