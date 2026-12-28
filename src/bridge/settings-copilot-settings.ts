/**
 * window.copilotDesktopSettings, the copilot-settings part. Its calls are answered in src/main/main-ipc-copilot-settings.ts.
 *
 * A call is defined here once: its type in the interface, and below that the function the page calls, which names
 * the channel. To add one, add both here and the handler there; an event goes with the calls it belongs to.
 * src/main/ipc-channels.test.ts fails when a channel here has no handler, or a handler has no entry in these files.
 */
import type { CopilotUpdateChannel } from '../main/copilot-auto-update.js'
import type {
  CopilotResourceAction,
  CopilotResourceKind,
} from '../main/copilot-resources.js'
import type { CredentialName } from '../main/secure-credentials.js'
import type { DesktopSettingsSnapshot } from '../renderer/global.js'
import type { SettingsBridgeParts } from './parts.js'

export interface SettingsCopilotSettingsBridge {
  saveCredential(name: CredentialName, secret: string): Promise<DesktopSettingsSnapshot>
  deleteCredential(name: CredentialName): Promise<DesktopSettingsSnapshot>
  installCopilot(): Promise<DesktopSettingsSnapshot>
  updateCopilot(): Promise<DesktopSettingsSnapshot>
  setCopilotAutoUpdate(enabled: boolean, channel: CopilotUpdateChannel): Promise<DesktopSettingsSnapshot>
  recheckCopilotCapabilities(): Promise<DesktopSettingsSnapshot>
  linuxPlugins(id: string, key: string): Promise<import('../main/wsl-protocol.js').PluginList>
  /** False when the person cancelled, otherwise the CLI's warning, which is empty when it had none. */
  changeLinuxPlugin(id: string, key: string, target: string, action: 'install' | CopilotResourceAction, value: string): Promise<string | false>
  refreshCopilotResources(): Promise<DesktopSettingsSnapshot>
  mutateCopilotResource(action: CopilotResourceAction, kind: CopilotResourceKind, name: string): Promise<DesktopSettingsSnapshot>
  installCopilotPlugin(source: string): Promise<DesktopSettingsSnapshot>
  installCopilotSkill(source: string, project: boolean): Promise<DesktopSettingsSnapshot>
  addCopilotMcp(name: string, url: string, transport: 'http' | 'sse'): Promise<DesktopSettingsSnapshot>
  openCopilotConfig(): Promise<void>
}

export const settingsCopilotSettingsBridge = ({ ipcRenderer }: SettingsBridgeParts): SettingsCopilotSettingsBridge => ({
  saveCredential: (name, secret) => ipcRenderer.invoke('desktop-settings:save-credential', name, secret),
  deleteCredential: (name) => ipcRenderer.invoke('desktop-settings:delete-credential', name),
  installCopilot: () => ipcRenderer.invoke('desktop-settings:install-copilot'),
  updateCopilot: () => ipcRenderer.invoke('desktop-settings:update-copilot'),
  setCopilotAutoUpdate: (enabled, channel) =>
    ipcRenderer.invoke('desktop-settings:set-copilot-auto-update', enabled, channel),
  recheckCopilotCapabilities: () => ipcRenderer.invoke('desktop-settings:recheck-copilot-capabilities'),
  linuxPlugins: (id, key) => ipcRenderer.invoke('desktop-settings:linux-plugins', id, key),
  changeLinuxPlugin: (id, key, target, action, value) => ipcRenderer.invoke('desktop-settings:change-linux-plugin', id, key, target, action, value),
  refreshCopilotResources: () => ipcRenderer.invoke('desktop-settings:refresh-copilot-resources'),
  mutateCopilotResource: (action, kind, name) =>
    ipcRenderer.invoke('desktop-settings:mutate-copilot-resource', action, kind, name),
  installCopilotPlugin: (source) => ipcRenderer.invoke('desktop-settings:install-copilot-plugin', source),
  installCopilotSkill: (source, project) => ipcRenderer.invoke('desktop-settings:install-copilot-skill', source, project),
  addCopilotMcp: (name, url, transport) => ipcRenderer.invoke('desktop-settings:add-copilot-mcp', name, url, transport),
  openCopilotConfig: () => ipcRenderer.invoke('desktop-settings:open-copilot-config'),
})
