/**
 * The Copilot CLI installation: probing and refreshing its resolution, maintenance, and its resources.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { activeWorkspaceProfile } from './desktop-config.js'
import { runCopilotCommand } from './copilot-command.js'
import {
  installCopilotCli,
  updateCopilotCli,
} from './copilot-maintenance.js'
import { resolveCopilotBinary } from './resolve-copilot.js'
import type { CopilotResolution } from './types.js'
import { invalidateCopilotModelCatalog } from './main-other-cli.js'
import {
  resolvedCopilot,
  resourceCopilotEnvironment,
} from './main-settings-windows.js'
import { bestEffortUsage } from './main-usage-update.js'
import {
  COPILOT_RESOLUTION_REFRESH_DELAYS_MS,
  managedTabs,
  shuttingDown,
  tabTransitionQueue,
} from './main-state.js'
import {
  refreshCopilotResolutionIfChanged,
  retryResolution,
  state,
  writeAppLog,
} from './main.js'
import {
  cliQuotaService,
  copilotCapabilities,
  copilotMaintenance,
  copilotResources,
  desktopConfig,
  setCopilotMaintenance,
  setCopilotResources,
  tabsState,
  usageService,
} from './main-variables.js'
import { pendingSessionCreations } from './main-session-spawn.js'

export let copilotResolutionRefreshTimer: NodeJS.Timeout | null = null
let copilotResolutionProbePromise: Promise<{ resolution: CopilotResolution; sequence: number }> | null = null
let copilotResolutionProbeSequence = 0

/** Share the executable/version probe across manual and background checks so
 * a Settings recheck cannot race the post-session-start refresh. */
export async function probeCopilotResolution(): Promise<{ resolution: CopilotResolution; sequence: number }> {
  if (copilotResolutionProbePromise) return copilotResolutionProbePromise
  const sequence = ++copilotResolutionProbeSequence
  const probe = resolveCopilotBinary().then((resolution) => ({ resolution, sequence }))
  copilotResolutionProbePromise = probe
  try {
    return await probe
  } finally {
    if (copilotResolutionProbePromise === probe) copilotResolutionProbePromise = null
  }
}

export function scheduleCopilotResolutionRefresh(attempt = 0): void {
  const delayMs = COPILOT_RESOLUTION_REFRESH_DELAYS_MS[attempt]
  if (delayMs === undefined) return
  if (copilotResolutionRefreshTimer) clearTimeout(copilotResolutionRefreshTimer)
  copilotResolutionRefreshTimer = setTimeout(() => {
    copilotResolutionRefreshTimer = null
    void refreshCopilotResolutionIfChanged()
      .then((changed) => {
        if (!changed) scheduleCopilotResolutionRefresh(attempt + 1)
      })
      .catch((error) => {
        void writeAppLog(`Failed to refresh Copilot CLI version: ${String(error)}`).catch(() => {})
        scheduleCopilotResolutionRefresh(attempt + 1)
      })
  }, delayMs)
  copilotResolutionRefreshTimer.unref()
}

/**
 * True only while the install or update command itself runs. The maintenance operation goes on after it, to find the new
 * program and open the selected workspace's sessions again, and those starts must be let through.
 */
export let copilotBeingReplaced = false

export async function maintainCopilotCli(operation: 'install' | 'update'): Promise<void> {
  if (shuttingDown()) throw new Error('Desktop is closing.')
  if (copilotMaintenance.status === 'running') throw new Error('A Copilot CLI maintenance operation is already running')
  // Only Copilot's own sessions run the program being replaced; a Claude Code or Codex tab is no reason to refuse.
  const copilotTabs = tabsState.tabs.filter((tab) => managedTabs.has(tab.id) && (tab.cli ?? 'copilot') === 'copilot').length
  if (copilotTabs > 0) throw new Error('Close all running Copilot sessions before installing or updating the CLI')
  // A session that is being prepared, restarted or stopped is not in that list yet, or is about to be again.
  if (tabTransitionQueue.size > 0 || pendingSessionCreations > 0) throw new Error('A session is starting or stopping. Install or update the CLI when it has finished.')
  const current = state.resolution
  if (operation === 'update' && (!current || current.version === null)) {
    throw new Error('Copilot CLI is not installed; use Install first')
  }
  setCopilotMaintenance({
    status: 'running',
    operation,
    message: operation === 'install' ? 'Installing @github/copilot…' : 'Updating Copilot CLI…',
  })
  // Set in the same turn as the checks above, before the first await: a session admitted while usage is being flushed
  // would otherwise start, and the command below would then replace the program under it.
  copilotBeingReplaced = true
  try {
    let output: string
    try {
      await bestEffortUsage(usageService?.flush())
      output = operation === 'install'
        ? await installCopilotCli()
        : await updateCopilotCli(current!)
    } finally { copilotBeingReplaced = false }
    await bestEffortUsage(usageService?.collect())
    invalidateCopilotModelCatalog()
    void cliQuotaService?.invalidateCopilotContext()
    await retryResolution()
    if (!state.resolution || state.resolution.version === null) {
      throw new Error('The command completed, but Copilot CLI still could not be resolved')
    }
    setCopilotMaintenance({
      status: 'succeeded',
      operation,
      message: `${operation === 'install' ? 'Installed' : 'Updated'} Copilot CLI ${state.resolution.version}.${output ? ` ${output.slice(-500)}` : ''}`,
    })
  } catch (error) {
    setCopilotMaintenance({
      status: 'failed',
      operation,
      message: error instanceof Error ? error.message : String(error),
    })
    throw error
  }
}

export async function refreshCopilotResources(environment?: NodeJS.ProcessEnv): Promise<void> {
  if (activeWorkspaceProfile(desktopConfig)?.wsl) throw new Error('Use Copilot extensions in the active WSL workspace.')
  if (!copilotCapabilities.plugins) throw new Error('This Copilot CLI version does not expose plugin management; update it first')
  const previousOutput = copilotResources.output
  setCopilotResources({ status: 'loading', output: copilotResources.output, message: 'Loading Copilot resources…' })
  try {
    const result = await runCopilotCommand(resolvedCopilot(), ['plugins', 'list', '--json'], {
      cwd: activeWorkspaceProfile(desktopConfig)?.path ?? undefined,
      env: environment ?? resourceCopilotEnvironment(),
    })
    const output = (result.stdout || result.stderr).trim().slice(0, 500_000)
    setCopilotResources({
      status: 'ready',
      output,
      message: output ? 'Resources discovered for the active workspace.' : 'No Copilot resources were reported.',
    })
  } catch (error) {
    setCopilotResources({
      status: 'error',
      output: previousOutput,
      message: error instanceof Error ? error.message : String(error),
    })
    throw error
  }
}

export async function runCopilotResourceMutation(args: string[]): Promise<void> {
  if (activeWorkspaceProfile(desktopConfig)?.wsl) throw new Error('Use Copilot extensions in the active WSL workspace.')
  const environment = resourceCopilotEnvironment()
  await runCopilotCommand(resolvedCopilot(), args, {
    cwd: activeWorkspaceProfile(desktopConfig)?.path ?? undefined,
    timeout: 2 * 60_000,
    env: environment,
  })
  try {
    await refreshCopilotResources(environment)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    setCopilotResources({
      ...copilotResources,
      status: 'error',
      message: `The change succeeded, but resources could not be refreshed: ${message}`,
    })
    void writeAppLog(`Copilot resource mutation succeeded but refresh failed: ${message}`).catch(() => {})
  }
}
