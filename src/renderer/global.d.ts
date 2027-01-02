import type { WorkspaceDefaults } from '../main/workspace-defaults.js'
import type { DesktopState } from '../main/types.js'
import type { ReviewerUsage } from '../main/reviewer-slots.js'
import type { TieredReviewSettings } from '../main/tiered-review-settings.js'
import type { CredentialName } from '../main/secure-credentials.js'
import type { AccessStatus } from '../main/access-status.js'
import type { CopilotProviderConfig } from '../main/provider-config.js'
import type { CopilotCapabilities } from '../main/copilot-command.js'
import type { CopilotMaintenanceState } from '../main/copilot-maintenance.js'
import type { CopilotResourcesState } from '../main/copilot-resources.js'
import type { DesktopPreferences } from '../main/desktop-config.js'
import type { CopilotAutoUpdateState } from '../main/copilot-auto-update.js'
import type { CodexUpdateState } from '../main/codex-npm-update.js'
import type { OtherCli } from '../main/session-cli.js'
import type { WorkflowsBridge } from '../bridge/workflows.js'
import type { ReviewsBridge } from '../bridge/reviews.js'
import type { SessionTabsBridge } from '../bridge/session-tabs.js'
import type { ToolsBridge } from '../bridge/tools.js'
import type { GitBridge } from '../bridge/git.js'
import type { GitNotesBridge } from '../bridge/git-notes.js'
import type { WorkspacesBridge } from '../bridge/workspaces.js'
import type { FilesBridge } from '../bridge/files.js'
import type { SessionControlBridge } from '../bridge/session-control.js'
import type { TransfersBridge } from '../bridge/transfers.js'
import type { TerminalBridge } from '../bridge/terminal.js'
import type { DesktopControlBridge } from '../bridge/desktop-control.js'
import type { SkillsBridge } from '../bridge/skills.js'
import type { MeetingsBridge } from '../bridge/meetings.js'
import type { UsageMigrationBridge } from '../bridge/usage-migration.js'
import type { SettingsUsageMigrationBridge } from '../bridge/settings-usage-migration.js'
import type { SettingsGeneralBridge } from '../bridge/settings-general.js'
import type { SettingsReviewsBridge } from '../bridge/settings-reviews.js'
import type { SettingsCopilotSettingsBridge } from '../bridge/settings-copilot-settings.js'

export interface TabOutputPayload {
  sequence: number
  tabId: string
  data: string
}

export interface TabExitPayload {
  tabId: string
  exit: { exitCode: number; signal: number | undefined; expected: boolean }
}

export interface CopilotDesktopBridge extends
  WorkflowsBridge,
  ReviewsBridge,
  SessionTabsBridge,
  ToolsBridge,
  GitBridge,
  GitNotesBridge,
  WorkspacesBridge,
  FilesBridge,
  SessionControlBridge,
  TransfersBridge,
  TerminalBridge,
  DesktopControlBridge,
  SkillsBridge,
  MeetingsBridge,
  UsageMigrationBridge {}

export interface DesktopSettingsSnapshot extends DesktopPreferences, ReviewerUsage {
  settingsRevision: number
  initialSearchQuery?: string
  workspaceDefaults: WorkspaceDefaults
  workspaceRevision: string
  settingsWarning?: string
  settingsReadOnly: boolean
  tieredReview?: TieredReviewSettings
  copilotModelCatalogRevision: number
  launchAtLogin: boolean
  launchAtLoginAvailable: boolean
  globalShortcutRegistered: boolean
  globalShortcutAccelerator: string
  credentials: {
    available: boolean
    storeError: boolean
    entries: Array<{ name: CredentialName; configured: boolean; source: 'environment' | 'protected-store' | 'none' }>
  } | null
  update: import('../main/update-controller.js').DesktopUpdateState
  profiles: DesktopState['profiles']
  activeProfileId: string | null
  rollbackVersion: string | null
  access: AccessStatus
  provider: CopilotProviderConfig
  cliVersion: string | null
  cliCapabilities: CopilotCapabilities
  cliMaintenance: CopilotMaintenanceState
  cliAutoUpdate: CopilotAutoUpdateState
  codexUpdate: CodexUpdateState
  prReviewerTimeoutOverrideMs: number | null
  meetingSeatJoinOverrideMs: import('../main/meeting-settings.js').MeetingSeatOverride
  meetingSeatDeliveryOverrideMs: import('../main/meeting-settings.js').MeetingSeatOverride
  nativeCliUpdatesBlocked: OtherCli[]
  resources: CopilotResourcesState
}

export interface CopilotDesktopSettingsBridge extends
  SettingsUsageMigrationBridge,
  SettingsGeneralBridge,
  SettingsReviewsBridge,
  SettingsCopilotSettingsBridge {}

declare global {
  interface Window {
    copilotDesktop: CopilotDesktopBridge
    copilotDesktopSettings: CopilotDesktopSettingsBridge
  }
}

export {}
