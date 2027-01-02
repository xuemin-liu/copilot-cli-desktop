/**
 * Shared main-process settings mutations used by Settings IPC handlers and future CLI settings bridges.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import {
  type CopilotProviderConfig,
  isCopilotProviderType,
  validateProviderConfig,
} from './provider-config.js'
import { queueConfigWrite } from './desktop-config.js'
import type { PermissionPreset } from './permission-presets.js'
import type { ResumeMode } from './resume-args.js'
import { validateReviewerChoices } from './session-cli.js'
import type { SessionLaunchConfig } from './session-launch.js'
import {
  invalidTieredModel,
  TIERED_REVIEW_CLIS,
  tieredReviewPlan,
  type TieredReviewSettings,
  validateTierCapacity,
  validateTieredReview,
} from './tiered-review-settings.js'
import type { DefaultsEdit } from './workspace-defaults.js'
import { prepareDefaultsEdit } from './workspace-settings-save.js'
import {
  broadcastState,
  getModelCatalog,
  persistConfig,
  writeAppLog,
  wsl,
} from './main.js'
import {
  cliQuotaService,
  configWriteQueue,
  desktopConfig,
  migrationService,
  setConfigWriteQueue,
} from './main-variables.js'
import {
  invalidateCopilotModelCatalog,
  persistReviewerSettings,
} from './main-other-cli.js'
import { assertWorkspaceListed } from './main-session-start.js'
import { syncWorkspaceState } from './main-session-windows.js'
import {
  broadcastSettingsSnapshot,
  bumpSettingsRevision,
  type DesktopSettingsSnapshot,
  settingsSnapshot,
  updateDesktopPreferences,
} from './main-settings-windows.js'
import {
  launchAtLoginAvailable,
  setLaunchAtLogin,
} from './main-window-tray.js'
import { updateWorkspaceProfile } from './main-workspaces.js'

let checkpointSettingsWrites = 0
let localStorageRevision = 0

export function isCheckpointSettingsWriteInProgress(): boolean {
  return checkpointSettingsWrites > 0
}

export function currentLocalStorageRevision(): number {
  return localStorageRevision
}

export function assertSettingsWritable(): void {
  if (migrationService?.exclusive) {
    throw new Error('Wait for migration to finish or cancel it')
  }
}

export interface SettingsWriteOptions {
  /** Synchronous check executed inside the write-queue callback before mutating `desktopConfig` or OS state. */
  preCommitCheck?: () => void
  /** Optional hook invoked inside the queued task after durable commit (errors logged, never reject the save). */
  onCommitted?: () => void
}

function runPostCommitHook(hook?: () => void): void {
  if (!hook) return
  try {
    hook()
  } catch (error) {
    void writeAppLog(`Settings post-commit hook failed: ${String(error)}`).catch(() => {})
  }
}

export async function saveDesktopPreferences(
  values: Record<string, unknown>,
  options?: SettingsWriteOptions,
): Promise<DesktopSettingsSnapshot> {
  assertSettingsWritable()
  const run = () => updateDesktopPreferences(values, {
    preCommitCheck: () => {
      assertSettingsWritable()
      options?.preCommitCheck?.()
    },
    ...(options?.onCommitted ? { onCommitted: options.onCommitted } : {}),
  })
  if (typeof values.turnCheckpoints !== 'boolean') return run()
  // This spans the preference write and checkpoint deletion, even if Settings is reopened.
  localStorageRevision++
  checkpointSettingsWrites++
  try {
    return await run()
  } finally {
    checkpointSettingsWrites--
  }
}

export async function saveWorkspaceDefaults(
  edit: DefaultsEdit,
  options?: SettingsWriteOptions,
): Promise<DesktopSettingsSnapshot> {
  assertSettingsWritable()
  let undo: (() => void) | undefined
  await persistReviewerSettings(
    () => prepareDefaultsEdit(desktopConfig, edit).required,
    (catalogs) => {
      assertSettingsWritable()
      options?.preCommitCheck?.()
      undo = prepareDefaultsEdit(desktopConfig, edit).apply(catalogs)
      syncWorkspaceState()
    },
    () => {
      if (!undo) return
      undo()
      syncWorkspaceState()
      broadcastState()
      broadcastSettingsSnapshot()
    },
    () => {
      bumpSettingsRevision()
      broadcastSettingsSnapshot()
      runPostCommitHook(options?.onCommitted)
    },
  )
  broadcastState()
  return settingsSnapshot()
}

export interface SaveWorkspaceProfileOptions extends SettingsWriteOptions {
  /** Skip upfront name validation and keep live `profile.name` intact inside the commit callback. */
  preserveName?: boolean
}

export async function saveWorkspaceProfile(
  profileId: string,
  name: string,
  permissionPreset: PermissionPreset,
  defaultResumeMode: ResumeMode,
  launch: SessionLaunchConfig,
  otherCli: unknown,
  reviewerEntries?: unknown,
  reviewerOverride?: unknown,
  changes?: unknown,
  useDesktopDefaults?: unknown,
  prVerificationMode?: unknown,
  wslHistoryModel?: unknown,
  options?: SaveWorkspaceProfileOptions,
): Promise<DesktopSettingsSnapshot> {
  assertSettingsWritable()
  await updateWorkspaceProfile(
    profileId,
    name,
    permissionPreset,
    defaultResumeMode,
    launch,
    otherCli,
    reviewerEntries,
    reviewerOverride,
    changes,
    useDesktopDefaults,
    prVerificationMode,
    wslHistoryModel,
    {
      ...(options?.preserveName ? { preserveName: true } : {}),
      preCommitCheck: () => {
        assertSettingsWritable()
        options?.preCommitCheck?.()
      },
      ...(options?.onCommitted ? { onCommitted: options.onCommitted } : {}),
    },
  )
  return settingsSnapshot()
}

export async function saveTieredReview(
  profileId: string | null,
  value: unknown,
  options?: SettingsWriteOptions,
): Promise<DesktopSettingsSnapshot> {
  assertSettingsWritable()
  const profile = desktopConfig.profiles.find((candidate) => candidate.id === profileId && !candidate.general)
  if (profileId !== null && !profile) throw new Error('Choose an open repository workspace')
  const settings = value === null && profile ? undefined : validateTieredReview(value)
  if (settings && settings.tier !== 'existing') {
    const plan = tieredReviewPlan(settings)
    const seats = [...plan.reviewers, ...(plan.checker ? [plan.checker] : [])]
    await Promise.all(seats.map(async (entry, index) => {
      const label = index === plan.reviewers.length ? 'Checker' : `Reviewer ${index + 1}`
      const cli = TIERED_REVIEW_CLIS.find((candidate) => candidate === entry.cli)
      if (!cli) throw new Error(`${label} needs a supported CLI for tiered review`)
      const problem = invalidTieredModel(
        entry,
        profile?.wsl
          ? await wsl.forProfile(profile.id).call({ op: 'tier-catalog', cli })
          : await getModelCatalog(cli),
      )
      if (problem) throw new Error(`${label}. ${problem}`)
    }))
  }
  let previous: TieredReviewSettings | undefined
  let applied = false
  await persistReviewerSettings(
    null,
    () => {
      assertSettingsWritable()
      options?.preCommitCheck?.()
      if (settings) {
        const saved = profile?.tieredReview ?? desktopConfig.tieredReview
        validateReviewerChoices(desktopConfig.disabledClis, settings.reviewers, saved.reviewers)
        validateReviewerChoices(desktopConfig.disabledClis, settings.checker ? [settings.checker] : [], saved.checker ? [saved.checker] : [])
      }
      if (settings) validateTierCapacity(settings, desktopConfig, profile ? `Tiered review for "${profile.name}"` : 'Desktop tiered review')
      if (profile) {
        assertWorkspaceListed(profile)
        previous = profile.tieredReview
        applied = true
        if (settings) profile.tieredReview = settings
        else delete profile.tieredReview
        syncWorkspaceState()
      } else {
        previous = desktopConfig.tieredReview
        applied = true
        desktopConfig.tieredReview = settings!
      }
    },
    () => {
      if (!applied) return
      if (profile) {
        if (previous) profile.tieredReview = previous
        else delete profile.tieredReview
        syncWorkspaceState()
      } else if (previous) {
        desktopConfig.tieredReview = previous
      }
      broadcastSettingsSnapshot()
    },
    () => {
      bumpSettingsRevision()
      broadcastSettingsSnapshot()
      runPostCommitHook(options?.onCommitted)
    },
  )
  broadcastState()
  return settingsSnapshot()
}

export async function saveProvider(
  provider: unknown,
  options?: SettingsWriteOptions,
): Promise<DesktopSettingsSnapshot> {
  assertSettingsWritable()
  if (!provider || typeof provider !== 'object' || Array.isArray(provider)) {
    throw new Error('Invalid Copilot provider configuration')
  }
  const value = provider as Record<string, unknown>
  if (
    !isCopilotProviderType(value.type)
    || typeof value.baseUrl !== 'string'
    || typeof value.model !== 'string'
    || typeof value.offline !== 'boolean'
  ) {
    throw new Error('Invalid Copilot provider configuration')
  }
  const next: CopilotProviderConfig = {
    type: value.type,
    baseUrl: value.baseUrl.trim().slice(0, 2_048),
    model: value.model.trim().slice(0, 200),
    offline: value.offline,
  }
  validateProviderConfig(next)
  // Changed when this save's turn in the write queue comes, and undone if it is not written,
  // so a provider that failed to save neither takes effect nor reaches disk with a later write.
  let previous: { provider: CopilotProviderConfig } | null = null
  let providerChanged = false
  await persistConfig(
    () => {
      assertSettingsWritable()
      options?.preCommitCheck?.()
      previous = { provider: desktopConfig.provider }
      providerChanged = JSON.stringify(desktopConfig.provider) !== JSON.stringify(next)
      desktopConfig.provider = next
      if (providerChanged) invalidateCopilotModelCatalog()
    },
    () => {
      if (!previous) return
      desktopConfig.provider = previous.provider
      // A catalog or usage refresh may have started for the provider that was not saved.
      if (providerChanged) {
        invalidateCopilotModelCatalog()
        void cliQuotaService?.invalidateCopilotContext()
      }
      broadcastSettingsSnapshot()
    },
    'reject',
    () => {
      bumpSettingsRevision()
      broadcastSettingsSnapshot()
      runPostCommitHook(options?.onCommitted)
    },
  )
  if (providerChanged) void cliQuotaService?.invalidateCopilotContext()
  return settingsSnapshot()
}

/**
 * Serializes OS login-item updates on `configWriteQueue` (without writing `desktop.json`)
 * so `preCommitCheck`, `assertSettingsWritable()`, and broadcasts never observe staged uncommitted state.
 */
export async function saveLaunchAtLogin(
  enabled: boolean,
  options?: SettingsWriteOptions,
): Promise<DesktopSettingsSnapshot> {
  assertSettingsWritable()
  const { operation, queue } = queueConfigWrite(
    configWriteQueue,
    async () => {
      assertSettingsWritable()
      if (!launchAtLoginAvailable()) {
        throw new Error('Launch at login is available in installed builds.')
      }
      options?.preCommitCheck?.()
      setLaunchAtLogin(enabled)
      runPostCommitHook(() => {
        bumpSettingsRevision()
        broadcastSettingsSnapshot()
        options?.onCommitted?.()
      })
    },
  )
  setConfigWriteQueue(queue)
  await operation
  return settingsSnapshot()
}
