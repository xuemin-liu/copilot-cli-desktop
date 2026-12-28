/**
 * The preload script of the Settings window: puts window.copilotDesktopSettings together from the parts in
 * src/bridge/. scripts/build-renderer.mjs bundles it into dist/src/preload/settings-preload.cjs, because a sandboxed
 * preload script can load nothing but electron.
 */
import {
  contextBridge,
  ipcRenderer,
} from 'electron'
import { settingsUsageMigrationBridge } from '../bridge/settings-usage-migration.js'
import { settingsGeneralBridge } from '../bridge/settings-general.js'
import { settingsReviewsBridge } from '../bridge/settings-reviews.js'
import { settingsCopilotSettingsBridge } from '../bridge/settings-copilot-settings.js'
import type { CopilotDesktopSettingsBridge } from '../renderer/global.js'

const parts = { ipcRenderer }
const bridge: CopilotDesktopSettingsBridge = {
  ...settingsUsageMigrationBridge(parts),
  ...settingsGeneralBridge(parts),
  ...settingsReviewsBridge(parts),
  ...settingsCopilotSettingsBridge(parts),
}
contextBridge.exposeInMainWorld('copilotDesktopSettings', bridge)
