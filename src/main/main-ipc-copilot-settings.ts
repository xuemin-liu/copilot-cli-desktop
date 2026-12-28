/**
 * IPC registrations of the settings window for Copilot: credentials, installing and updating the CLI, Linux
 * plugins, and Copilot resources.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  shell,
} from 'electron'
import {
  isCopilotUpdateChannel,
  writeCopilotAutoUpdate,
} from './copilot-auto-update.js'
import {
  buildPluginInstallArgs,
  buildRemoteMcpAddArgs,
  buildResourceMutationArgs,
  buildSkillInstallArgs,
  isCopilotResourceAction,
  isCopilotResourceKind,
} from './copilot-resources.js'
import type { PluginChange } from './wsl-protocol.js'
import {
  type CredentialName,
  isCredentialName,
} from './secure-credentials.js'
import { invalidateCopilotModelCatalog } from './main-other-cli.js'
import {
  copilotUserSettingsPath,
  settingsSnapshot,
} from './main-settings-windows.js'
import { assertTrustedSettingsSender } from './main-paths.js'
import { linuxPluginContext } from './main-skills.js'
import {
  recheckCopilotCapabilities,
} from './main.js'
import {
  cliQuotaService,
  credentialStore,
} from './main-variables.js'
import {
  maintainCopilotCli,
  refreshCopilotResources,
  runCopilotResourceMutation,
} from './main-copilot-cli.js'

export function registerCopilotSettingsIpc(): void {
  ipcMain.handle('desktop-settings:save-credential', async (event, name: unknown, secret: unknown) => {
    assertTrustedSettingsSender(event)
    if (!isCredentialName(name) || typeof secret !== 'string') throw new Error('Invalid protected credential')
    if (!credentialStore) throw new Error('Protected credential storage is not initialized')
    await credentialStore.saveCredential(name as CredentialName, secret)
    invalidateCopilotModelCatalog()
    void cliQuotaService?.invalidateCopilotContext()
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:delete-credential', async (event, name: unknown) => {
    assertTrustedSettingsSender(event)
    if (!isCredentialName(name)) throw new Error('Invalid protected credential')
    if (!credentialStore) throw new Error('Protected credential storage is not initialized')
    await credentialStore.deleteCredential(name as CredentialName)
    invalidateCopilotModelCatalog()
    void cliQuotaService?.invalidateCopilotContext()
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:install-copilot', async (event) => {
    assertTrustedSettingsSender(event)
    await maintainCopilotCli('install')
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:update-copilot', async (event) => {
    assertTrustedSettingsSender(event)
    await maintainCopilotCli('update')
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:set-copilot-auto-update', async (event, enabled: unknown, channel: unknown) => {
    assertTrustedSettingsSender(event)
    if (typeof enabled !== 'boolean' || !isCopilotUpdateChannel(channel)) {
      throw new Error('Invalid Copilot CLI update preference')
    }
    await writeCopilotAutoUpdate(copilotUserSettingsPath(), enabled, channel)
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:recheck-copilot-capabilities', async (event) => {
    assertTrustedSettingsSender(event)
    await recheckCopilotCapabilities()
    return settingsSnapshot()
  })

  ipcMain.handle('desktop-settings:linux-plugins', async (event, id: unknown, key: unknown) => {
    const { check, client, explicitOnly } = linuxPluginContext(event, id, key)
    const list = await client().call({ op: 'plugins', explicitOnly }, check)
    check()
    return list
  })

  ipcMain.handle('desktop-settings:change-linux-plugin', async (event, id: unknown, key: unknown, target: unknown, action: unknown, value: unknown) => {
    const { check, name, client, explicitOnly } = linuxPluginContext(event, id, key)
    if (typeof target !== 'string' || !target.startsWith('/') || target.length > 4096 || typeof value !== 'string'
      || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(target + value) || (action !== 'install' && !isCopilotResourceAction(action))) {
      throw new Error('Invalid Linux plugin request.')
    }
    const args = action === 'install' ? buildPluginInstallArgs(value) : buildResourceMutationArgs(action, 'plugin', value)
    if (args[2] !== value) throw new Error('Invalid plugin name or source.')
    const owner = BrowserWindow.fromWebContents(event.sender)
    if (!owner) throw new Error('Settings window closed.')
    const button = action[0]!.toUpperCase() + action.slice(1)
    const { response } = await dialog.showMessageBox(owner, {
      type: 'warning', title: 'Linux Copilot plugins', buttons: ['Cancel', button], defaultId: 0, cancelId: 0,
      message: button + ' plugin in ' + name + '?',
      detail: 'Linux Copilot CLI · ' + target + '\n\n' + value + '\n\nOnly use trusted plugins. They can execute commands.',
    })
    if (response !== 1) return false
    check()
    const change: PluginChange = { action, value }
    return client().call({ op: 'change-plugin', explicitOnly, target, change }, check)
  })

  ipcMain.handle('desktop-settings:refresh-copilot-resources', async (event) => {
    assertTrustedSettingsSender(event)
    await refreshCopilotResources()
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:mutate-copilot-resource', async (
    event,
    action: unknown,
    kind: unknown,
    name: unknown,
  ) => {
    assertTrustedSettingsSender(event)
    if (!isCopilotResourceAction(action) || !isCopilotResourceKind(kind) || typeof name !== 'string') {
      throw new Error('Invalid Copilot resource operation')
    }
    await runCopilotResourceMutation(buildResourceMutationArgs(action, kind, name))
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:install-copilot-plugin', async (event, source: unknown) => {
    assertTrustedSettingsSender(event)
    if (typeof source !== 'string') throw new Error('Invalid plugin source')
    await runCopilotResourceMutation(buildPluginInstallArgs(source))
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:install-copilot-skill', async (event, source: unknown, project: unknown) => {
    assertTrustedSettingsSender(event)
    if (typeof source !== 'string' || typeof project !== 'boolean') throw new Error('Invalid skill source')
    await runCopilotResourceMutation(buildSkillInstallArgs(source, project))
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:add-copilot-mcp', async (
    event,
    name: unknown,
    url: unknown,
    transport: unknown,
  ) => {
    assertTrustedSettingsSender(event)
    if (typeof name !== 'string' || typeof url !== 'string' || (transport !== 'http' && transport !== 'sse')) {
      throw new Error('Invalid MCP server configuration')
    }
    await runCopilotResourceMutation(buildRemoteMcpAddArgs(name, url, transport))
    return settingsSnapshot()
  })
  ipcMain.handle('desktop-settings:open-copilot-config', async (event) => {
    assertTrustedSettingsSender(event)
    const configDirectory = process.env.COPILOT_HOME || join(app.getPath('home'), '.copilot')
    await mkdir(configDirectory, { recursive: true })
    const error = await shell.openPath(configDirectory)
    if (error) throw new Error(error)
  })
}
