/**
 * Main-process wiring for launch-bound Desktop settings grants and tool execution (Phase 2).
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import type { PtySession } from './pty-session.js'
import {
  SESSION_CLIS,
  type SessionCli,
} from './session-cli.js'
import {
  SETTINGS_DENIED_MESSAGE,
  SETTINGS_RESTART_MESSAGE,
  SettingsSessionGrants,
} from './settings-session-grants.js'
import {
  type CliModelsReport,
  executeSettingsTool,
  parseSettingsToolRequest,
  type SettingsToolDeps,
} from './settings-tools.js'
import {
  launchAtLoginAvailable,
  launchAtLoginEnabled,
} from './main-window-tray.js'
import {
  currentSettingsPreferences,
  currentSettingsRevision,
} from './main-settings-windows.js'
import { openSettingsWithQuery } from './main-windows.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import {
  getModelCatalog,
  wsl,
} from './main.js'
import {
  configWritesBlocked,
  desktopConfig,
  settingsWarning,
  tabsState,
} from './main-variables.js'

export const settingsSessionGrants = new SettingsSessionGrants()

/**
 * Mints a launch-bound settings grant and binds conversation-ID observation & process-exit cleanup.
 * Only called after positive interactive eligibility (`sessionSettingsAllowed` / `wslSettingsAllowed`).
 */
export function bindSettingsGrantToSession(
  tabId: string,
  launchInstance: string,
  workspaceProfileId: string,
  cli: SessionCli,
  isWsl: boolean,
  conversationId: string | null,
  session: PtySession,
): void {
  settingsSessionGrants.mint({
    tabId,
    launchInstance,
    workspaceProfileId,
    cli,
    isWsl,
    conversationId,
  })
  const onSessionId = (id: string): void => {
    settingsSessionGrants.observeConversationId(tabId, launchInstance, id)
  }
  session.on('session-id', onSessionId)
  session.once('exit', () => {
    session.off('session-id', onSessionId)
    settingsSessionGrants.dispose(tabId, launchInstance)
  })
}

export function disposeSettingsGrant(tabId: string, launchInstance?: string): void {
  settingsSessionGrants.dispose(tabId, launchInstance)
}

/**
 * Discovery gate for `/settings/mcp` (`initialize`, `ping`, `notifications/initialized`, `tools/list`)
 * and `/settings`. Allows granted launches while `status === 'starting'`; returns the specific denial
 * or restart message for non-granted or revoked launches.
 */
export function hasActiveSettingsGrant(tabId: string, launchInstance: string): { ok: true } | { ok: false; message: string } {
  if (shuttingDown()) return { ok: false, message: 'Desktop is closing.' }
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  if (!tab || tab.remote || tab.sideChat || tab.tempReviewer || tab.reviewer || tab.issueDelivery === true || tab.userInteractive !== true) {
    return { ok: false, message: SETTINGS_DENIED_MESSAGE }
  }
  return settingsSessionGrants.checkDiscovery(tabId, launchInstance)
}

async function readModelsForSettings(targetWorkspaceId: string | null): Promise<CliModelsReport> {
  const profile = targetWorkspaceId ? desktopConfig.profiles.find((candidate) => candidate.id === targetWorkspaceId) : undefined
  if (profile?.wsl) {
    const unverifiedNote = 'Unverified in WSL: Desktop does not query ordinary Linux model catalogs for this CLI.'
    if (profile.general) {
      return {
        copilot: { models: [], unverified: true, note: unverifiedNote },
        claude: { models: [], unverified: true, note: unverifiedNote },
        codex: { models: [], unverified: true, note: unverifiedNote },
        antigravity: { models: [], unverified: true, note: unverifiedNote },
      }
    }
    const [claudeResult, codexResult] = await Promise.all([
      wsl.forProfile(profile.id).call({ op: 'tier-catalog', cli: 'claude' })
        .then((models) => ({ models }))
        .catch((error: unknown) => ({ models: [], unverified: true, error: error instanceof Error ? error.message : String(error) })),
      wsl.forProfile(profile.id).call({ op: 'tier-catalog', cli: 'codex' })
        .then((models) => ({ models }))
        .catch((error: unknown) => ({ models: [], unverified: true, error: error instanceof Error ? error.message : String(error) })),
    ])
    return {
      copilot: { models: [], unverified: true, note: unverifiedNote },
      claude: claudeResult,
      codex: codexResult,
      antigravity: { models: [], unverified: true, note: unverifiedNote },
    }
  }
  const entries = await Promise.all(SESSION_CLIS.map(async (cli) => {
    try {
      const models = await getModelCatalog(cli, false)
      return [cli, { models }] as const
    } catch (error) {
      return [cli, { models: [], error: error instanceof Error ? error.message : String(error) }] as const
    }
  }))
  return Object.fromEntries(entries) as CliModelsReport
}

/**
 * Full live-session + conversation-binding authorization and execution for `settings_get`,
 * `settings_search`, and `settings_open` (shared by Local HTTP/MCP and WSL relay).
 */
export async function executeSettingsActionForSession(
  tabId: string,
  launchInstance: string,
  rawRequest: unknown,
): Promise<unknown> {
  if (shuttingDown()) throw new Error('Copilot CLI Desktop is shutting down.')
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  const managed = managedTabs.get(tabId)
  if (!tab || !managed) throw new Error(SETTINGS_DENIED_MESSAGE)
  if (tab.remote || tab.sideChat || tab.tempReviewer || tab.reviewer || tab.issueDelivery === true || tab.userInteractive !== true) {
    throw new Error(SETTINGS_DENIED_MESSAGE)
  }
  if (managed.session.status !== 'running' && managed.session.status !== 'approval-needed') {
    throw new Error(SETTINGS_RESTART_MESSAGE)
  }
  if (!desktopConfig.profiles.some((profile) => profile.id === tab.workspaceProfileId)) {
    throw new Error('This workspace profile is no longer available.')
  }
  const liveConversationId = managed.session.lastSessionId ?? tab.lastSessionId
  const check = settingsSessionGrants.verifyForCall(tabId, launchInstance, liveConversationId)
  if (!check.ok) throw new Error(check.message)
  if (check.grant.workspaceProfileId !== tab.workspaceProfileId) {
    throw new Error(SETTINGS_RESTART_MESSAGE)
  }

  const request = parseSettingsToolRequest(rawRequest)
  const deps: SettingsToolDeps = {
    callerWorkspaceId: tab.workspaceProfileId,
    readSnapshot: () => ({
      settingsRevision: currentSettingsRevision(),
      settingsReadOnly: configWritesBlocked,
      ...(settingsWarning ? { settingsWarning } : {}),
      launchAtLogin: launchAtLoginEnabled(),
      launchAtLoginAvailable: launchAtLoginAvailable(),
      preferences: currentSettingsPreferences(),
      workspaceDefaults: structuredClone(desktopConfig.workspaceDefaults),
      tieredReview: structuredClone(desktopConfig.tieredReview),
      provider: { ...desktopConfig.provider },
      profiles: desktopConfig.profiles,
    }),
    openSettings: (query) => openSettingsWithQuery(query),
    getModels: (targetWorkspaceId) => readModelsForSettings(targetWorkspaceId),
  }
  return executeSettingsTool(request, deps)
}
