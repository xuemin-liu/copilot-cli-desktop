import { createHash } from 'node:crypto'
import type { DesktopConfig } from './desktop-config.js'
import {
  assertWorkspaceChanges, changedWorkspaceFields, editDefaults, launchSettings, replaceLaunchSettings,
  resolveWorkspace, validWorkspaceFields, validateLaunchSettings, workspaceValue,
  type DefaultsEdit, type LaunchSettings, type WorkspaceDefaults,
} from './workspace-defaults.js'
import {
  needsProfileCatalog, profileModelEffortError, reviewerCatalogClis, reviewersCheckedOnSave,
  reviewerWorkspaceModels, validateReviewerModelOverrides, type ReviewerModelCatalogs,
} from './reviewer-settings.js'
import { SESSION_CLIS, sessionCliLabel, type SessionCli } from './session-cli.js'

/** Bind the confirmation to the values, workspaces and saved tabs the person saw.
 * Exclude turn activity, window focus and other frequent, unrelated writes. */
export function workspaceRevision(config: DesktopConfig): string {
  const scopes = config.profiles.map(profile => [
    profile.id, profile.name, profile.general, profile.path, launchSettings(profile), profile.overriddenFields,
    profile.tabs.map(tab => [tab.title, tab.cli, tab.sideChat, tab.lastSessionId, tab.sessionPermissionPreset, tab.launchWorktree]),
  ])
  return createHash('sha256').update(JSON.stringify([config.workspaceDefaults, scopes])).digest('hex')
}

export function launchChecks(previous: WorkspaceDefaults, next: LaunchSettings, reviewers: ReturnType<typeof reviewersCheckedOnSave>) {
  const draft = (cli: SessionCli) => cli === 'copilot' ? next.launch : next.otherCli?.[cli]
  const saved = (cli: SessionCli) => cli === 'copilot' ? previous.launch : previous.otherCli?.[cli]
  const models = reviewerWorkspaceModels(next.launch, next.otherCli)
  const required = new Set(reviewerCatalogClis(reviewers.entries, [models]))
  for (const cli of SESSION_CLIS) if (needsProfileCatalog(draft(cli), saved(cli))) required.add(cli)
  return {
    required: [...required],
    validate(catalogs: ReviewerModelCatalogs) {
      validateLaunchSettings(next, previous)
      for (const cli of SESSION_CLIS) {
        const error = profileModelEffortError(sessionCliLabel(cli), catalogs[cli], draft(cli), saved(cli))
        if (error) throw new Error(error)
      }
      validateReviewerModelOverrides(reviewers.entries, catalogs, models, reviewers.label)
    },
  }
}

/** Called again at the front of the write queue, after any catalog fetch. */
export function prepareDefaultsEdit(config: DesktopConfig, edit: DefaultsEdit) {
  if (!edit || typeof edit !== 'object') throw new Error('Invalid Desktop defaults')
  assertWorkspaceChanges(edit.changes, false)
  if (edit.revision !== workspaceRevision(config)) throw new Error('Workspaces changed. Preview the current defaults again before saving.')
  const previous = config.workspaceDefaults
  const next = editDefaults(previous, edit.changes)
  const { follow } = edit
  if (follow !== undefined) {
    const source = config.profiles.find(p => p.id === follow?.id)
    if (!source || !validWorkspaceFields(follow.fields) || follow.fields.some(field =>
      !edit.changes[field] || workspaceValue(source, field) !== workspaceValue(next, field))) {
      throw new Error('Choose the workspace and fields to copy again.')
    }
  }
  const originalProfiles = new Set(config.profiles)
  const updates = config.profiles.map(profile => {
    const resets = profile.id === follow?.id ? Object.fromEntries(follow.fields.map(key => [key, 'reset'])) : {}
    return { profile, before: { ...profile }, after: resolveWorkspace(next, profile, resets) }
  }).filter(({ profile, after }) => changedWorkspaceFields(profile, after).length || profile.id === follow?.id)

  // The Desktop pair must work even before the first workspace is created.
  const checks = [
    { name: 'Desktop defaults', check: launchChecks(previous, next, { entries: config.reviewerEntries }) },
    ...updates.map(({ profile, after }) => ({
      name: profile.name, check: launchChecks(profile, after, reviewersCheckedOnSave(profile, null, config.reviewerEntries)),
    })),
  ]
  return {
    required: [...new Set(checks.flatMap(({ check }) => check.required))],
    apply(catalogs: ReviewerModelCatalogs) {
      for (const { name, check } of checks) {
        try { check.validate(catalogs) }
        catch (error) { throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`) }
      }
      config.workspaceDefaults = next
      for (const { profile, after } of updates) replaceLaunchSettings(profile, after)
      return () => {
        config.workspaceDefaults = previous
        for (const { profile, before } of updates) replaceLaunchSettings(profile, before)
        // A project added while the file was flushing may already have inherited
        // the provisional defaults. A later tab save must not publish them.
        for (const profile of config.profiles) {
          if (!originalProfiles.has(profile)) replaceLaunchSettings(profile, resolveWorkspace(previous, profile))
        }
      }
    },
  }
}
