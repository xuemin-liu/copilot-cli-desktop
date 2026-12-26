import type { WorkspaceProfile } from './types.js'
import type { WorkspaceDefaults } from './workspace-defaults.js'
import type { WslLocation } from './wsl-location.js'

export const MIGRATION_CATEGORIES = ['settings', 'knowledge', 'skills', 'tools', 'desktop', 'projects', 'plugins', 'usage'] as const
export type MigrationCategory = typeof MIGRATION_CATEGORIES[number]
export const DEFAULT_MIGRATION_CATEGORIES: MigrationCategory[] = ['settings', 'knowledge', 'skills', 'desktop', 'plugins']
export interface MigrationEntry {
  path: string
  category: MigrationCategory
  size: number
  sha256: string
}
export interface MigrationProject { id: string; name: string; sourcePath: string }
/** A source label and portable settings only. Linux folders are never host project paths. */
export type MigrationWslProfile = Pick<WorkspaceProfile, 'id' | 'name' | 'permissionPreset' | 'launch' | 'otherCli'> & { wsl: WslLocation }
export interface MigrationWslMapping { id: string; target: WslLocation }
export interface WslRepair extends MigrationWslMapping { source: WslLocation }
export interface MigrationSources {
  projects: MigrationProject[]
  wslProfiles: MigrationWslProfile[]
  warnings: string[]
}
export interface OpenMigrationArchive extends MigrationSources {
  plugins: { name: string; source: string; version: string }[]
}
export interface MigrationManifest {
  version: 1
  createdAt: string
  platform: string
  appVersion: string
  cliVersion: string | null
  projects: MigrationProject[]
  entries: MigrationEntry[]
  warnings: string[]
}
export interface MigrationRoots { copilot: string; agentSkills: string; desktop: string }
export interface MigrationInventory extends MigrationSources {
  entries: MigrationEntry[]
  roots: MigrationRoots
}
export interface MigrationSelection { categories: MigrationCategory[]; projectIds: string[] }
export interface MigrationChoices {
  categories: MigrationCategory[]
  replace: string[]
  allowPermissions: boolean
  wslMappings?: MigrationWslMapping[]
}
export interface MigrationChange {
  id: string
  path: string
  category: MigrationCategory
  status: 'Add' | 'Conflict' | 'Identical' | 'Skipped'
  action: 'import' | 'keep'
  detail: string
  wsl?: { sourceId: string; preferences?: WorkspaceDefaults }
}
export interface MigrationPreview {
  id: string
  changes: MigrationChange[]
  projects: MigrationProject[]
  mappings: Record<string, string>
  warnings: string[]
}
export interface MigrationResult { imported: number; skipped: number; backup: string | null; warnings: string[] }
export interface MigrationProgress { phase: string; completed: number; total: number }
export interface MigrationRecoveryJournal { id: string; path: string; sha256: string }
export interface MigrationOutcome { status: 'completed' | 'failed' | 'cancelled'; message: string; result: MigrationResult | null }
export interface MigrationBackup { id: string; path: string; status: 'complete' | 'rolled-back' | 'dismissed' | 'usage-snapshot' | 'incomplete' | 'empty'; bytes: number; token: string }
export interface MigrationStatus {
  busy: boolean; exclusive: boolean; progress: MigrationProgress; recoveryIssues: string[]
  recoveryJournals: MigrationRecoveryJournal[]; lastImport: MigrationOutcome | null
  backups: MigrationBackup[]; warnings: string[]
}
