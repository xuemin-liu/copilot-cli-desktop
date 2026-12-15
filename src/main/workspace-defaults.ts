// Shared by Settings and the main process. Only the fields listed here can be inherited.
import { normalizeOtherCliConfig, validateOtherCliConfig, type OtherCliConfig } from './agent-cli-settings.js'
import { isPermissionPreset, type PermissionPreset } from './permission-presets.js'
import { isResumeMode, type ResumeMode } from './resume-args.js'
import { normalizeSessionLaunchConfig, type SessionLaunchConfig } from './session-launch.js'
import type { OtherCli } from './session-cli.js'
import type { WorkspaceProfile } from './types.js'

export interface WorkspaceDefaults {
  permissionPreset: PermissionPreset
  defaultResumeMode: ResumeMode
  launch: SessionLaunchConfig
  otherCli?: OtherCliConfig
}

// This is also the migration baseline. Changing the defaults for new installations
// must never change how we interpret an unversioned installed profile.
// Version 1 requires complete, canonical launch values. Before adding fields or changing
// normalization, bump workspaceDefaultsVersion and migrate v1 before its consistency check.
// Keep the original version 1 fixture in desktop-config.test.ts unchanged.
export const LEGACY_WORKSPACE_DEFAULTS: WorkspaceDefaults = {
  permissionPreset: 'default',
  defaultResumeMode: 'auto-resume',
  launch: {
    model: '', reasoningEffort: 'default', contextTier: 'default', mode: 'interactive',
    maxAutopilotContinues: null, maxAiCredits: null, agent: '', worktree: false,
    screenReader: false, remoteControl: 'inherit', remoteExport: 'inherit',
  },
}

export const WORKSPACE_FIELD_LABELS = {
  permissionPreset: 'Startup permission',
  defaultResumeMode: 'Session restoration',
  'launch.model': 'Copilot model',
  'launch.reasoningEffort': 'Copilot reasoning effort',
  'launch.contextTier': 'Context window',
  'launch.mode': 'Initial mode',
  'launch.maxAutopilotContinues': 'Autopilot continuation limit',
  'launch.maxAiCredits': 'AI credit limit',
  'launch.agent': 'Custom agent',
  'launch.worktree': 'Git worktree',
  'launch.screenReader': 'Screen reader',
  'launch.remoteControl': 'Remote control',
  'launch.remoteExport': 'Session export/sync',
  'otherCli.claude.model': 'Claude Code model',
  'otherCli.claude.reasoningEffort': 'Claude Code reasoning effort',
  'otherCli.claude.approval': 'Claude Code approval',
  'otherCli.codex.model': 'Codex model',
  'otherCli.codex.reasoningEffort': 'Codex reasoning effort',
  'otherCli.codex.approval': 'Codex approval',
  'otherCli.codex.sandbox': 'Codex sandbox',
  'otherCli.antigravity.model': 'Antigravity model',
  'otherCli.antigravity.approval': 'Antigravity approval',
} as const

export type WorkspaceField = keyof typeof WORKSPACE_FIELD_LABELS
export const WORKSPACE_FIELDS = Object.keys(WORKSPACE_FIELD_LABELS) as WorkspaceField[]
export const ACCESS_FIELDS: readonly WorkspaceField[] = [
  'permissionPreset', 'launch.mode', 'launch.remoteControl', 'launch.remoteExport',
  'otherCli.claude.approval', 'otherCli.codex.approval', 'otherCli.codex.sandbox', 'otherCli.antigravity.approval',
]
type FieldValue = string | number | boolean | null
// A pinned null on an optional CLI field omits the flag even if Desktop sets it.
export type WorkspaceChanges = Partial<Record<WorkspaceField, { value: FieldValue } | 'reset'>>
export type WorkspacePins = Partial<Record<WorkspaceField, { value: FieldValue }>>
export type LaunchSettings = WorkspaceDefaults & Pick<WorkspaceProfile, 'overriddenFields' | 'useDesktopDefaults' | 'inactiveLaunchPins'>
export type ResolvedWorkspace = WorkspaceDefaults & { overriddenFields: WorkspaceField[] }
export interface DefaultsEdit {
  changes: WorkspaceChanges
  revision: string
  follow?: { id: string; fields: WorkspaceField[] }
}

export function validWorkspaceFields(value: unknown): value is WorkspaceField[] {
  return Array.isArray(value) && value.every(key => typeof key === 'string' && Object.hasOwn(WORKSPACE_FIELD_LABELS, key))
    && new Set(value).size === value.length
}

export function workspaceValue(settings: WorkspaceDefaults, field: WorkspaceField): FieldValue {
  if (field === 'permissionPreset' || field === 'defaultResumeMode') return settings[field]
  const [group, key, selector] = field.split('.')
  if (group === 'launch') return settings.launch[key as keyof SessionLaunchConfig]
  return settings.otherCli?.[key as OtherCli]?.[selector!] ?? null
}

export function changedWorkspaceFields(left: WorkspaceDefaults, right: WorkspaceDefaults): WorkspaceField[] {
  return WORKSPACE_FIELDS.filter(field => workspaceValue(left, field) !== workspaceValue(right, field))
}

export function launchSettings({ permissionPreset, defaultResumeMode, launch, otherCli }: WorkspaceDefaults): WorkspaceDefaults {
  return { permissionPreset, defaultResumeMode, launch, ...(otherCli ? { otherCli } : {}) }
}

function setValue(target: WorkspaceDefaults, field: WorkspaceField, value: FieldValue): void {
  if (field === 'permissionPreset' || field === 'defaultResumeMode') {
    Object.assign(target, { [field]: value })
    return
  }
  const [group, key, selector] = field.split('.')
  if (group === 'launch') {
    Object.assign(target.launch, { [key!]: value })
    return
  }
  const other = target.otherCli ??= {}
  const cli = key as OtherCli
  const config = other[cli] ??= {}
  if (value === null || value === '') delete config[selector!]
  else config[selector!] = value as string
  if (!Object.keys(config).length) delete other[cli]
  if (!Object.keys(other).length) delete target.otherCli
}

/** Build a fresh effective view. No shared mutable defaults, and no truthiness fallback. */
export function resolveWorkspace(defaults: WorkspaceDefaults, saved: LaunchSettings, changes: WorkspaceChanges = {}): ResolvedWorkspace {
  const effective = structuredClone(launchSettings(defaults))
  const overriddenFields: WorkspaceField[] = []
  for (const field of WORKSPACE_FIELDS) {
    const change = changes[field]
    if (change === 'reset' || (!change && !saved.overriddenFields?.includes(field))) continue
    overriddenFields.push(field)
    setValue(effective, field, change ? change.value : workspaceValue(saved, field))
  }
  return { ...effective, overriddenFields }
}

export function usesDesktopDefaults(profile: LaunchSettings): boolean {
  return profile.useDesktopDefaults ?? !profile.overriddenFields?.length
}

export function workspacePins(settings: LaunchSettings): WorkspacePins {
  return Object.fromEntries((settings.overriddenFields ?? []).map(field => [field, { value: workspaceValue(settings, field) }]))
}

/** Settings preview and queued save use the same transition. Only saved pins move into inactive storage. */
export function workspaceDraft(
  defaults: WorkspaceDefaults, profile: LaunchSettings, changes: WorkspaceChanges, useDefaults?: boolean,
) {
  const wasFollowing = usesDesktopDefaults(profile)
  // Older callers edit individual fields directly. Never silently reactivate hidden permissions.
  if (useDefaults === undefined && Object.keys(changes).length) {
    if (profile.inactiveLaunchPins) throw new Error('Restore workspace launch settings before editing them.')
    return { ...resolveWorkspace(defaults, profile, changes), useDesktopDefaults: false }
  }
  if (useDefaults ?? wasFollowing) {
    const pins = wasFollowing ? profile.inactiveLaunchPins : workspacePins(profile)
    return {
      ...resolveWorkspace(defaults, defaults), useDesktopDefaults: true,
      ...(pins ? { inactiveLaunchPins: pins } : {}),
    }
  }
  // Start with a private copy, including omitted CLI flags. Previously unpinned fields still follow Desktop.
  const own = wasFollowing
    ? profile.inactiveLaunchPins ?? workspacePins({ ...defaults, overriddenFields: WORKSPACE_FIELDS })
    : workspacePins(profile)
  return { ...resolveWorkspace(defaults, defaults, { ...own, ...changes }), useDesktopDefaults: false }
}

export function editDefaults(defaults: WorkspaceDefaults, changes: WorkspaceChanges): WorkspaceDefaults {
  const next = structuredClone(launchSettings(defaults))
  for (const field of WORKSPACE_FIELDS) {
    const change = changes[field]
    if (change && change !== 'reset') setValue(next, field, change.value)
  }
  return next
}

export function replaceLaunchSettings(profile: WorkspaceProfile, next: LaunchSettings): void {
  if (next.useDesktopDefaults === undefined) delete profile.useDesktopDefaults
  else profile.useDesktopDefaults = next.useDesktopDefaults
  if (!next.inactiveLaunchPins) delete profile.inactiveLaunchPins
  else profile.inactiveLaunchPins = next.inactiveLaunchPins
  if (!next.otherCli) delete profile.otherCli
  if (!next.overriddenFields) delete profile.overriddenFields
  Object.assign(profile, launchSettings(next), next.overriddenFields ? { overriddenFields: next.overriddenFields } : {})
}

export function normalizeWorkspaceDefaults(raw: unknown): WorkspaceDefaults {
  const value = (raw ?? {}) as Partial<WorkspaceDefaults>
  const otherCli = normalizeOtherCliConfig(value.otherCli)
  return {
    permissionPreset: isPermissionPreset(value.permissionPreset) ? value.permissionPreset : 'default',
    defaultResumeMode: isResumeMode(value.defaultResumeMode) ? value.defaultResumeMode : 'auto-resume',
    launch: normalizeSessionLaunchConfig(value.launch),
    ...(Object.keys(otherCli).length ? { otherCli } : {}),
  }
}

export function assertWorkspaceChanges(raw: unknown, allowReset: boolean): asserts raw is WorkspaceChanges {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) || !validWorkspaceFields(Object.keys(raw))) throw new Error('Invalid workspace fields')
  for (const edit of Object.values(raw)) {
    if (allowReset && edit === 'reset') continue
    if (!edit || typeof edit !== 'object' || !Object.hasOwn(edit, 'value')
      || (edit.value !== null && !['string', 'number', 'boolean'].includes(typeof edit.value))) throw new Error('Invalid workspace change')
  }
}

/** Validate after resolving, including when a reset would bypass a locally pinned sandbox. */
export function validateLaunchSettings(next: LaunchSettings, previous: WorkspaceDefaults): void {
  validateOtherCliConfig(next.otherCli, previous.otherCli)
  const invalid = changedWorkspaceFields(next, normalizeWorkspaceDefaults(next))
  if (invalid.length) throw new Error(`Invalid setting for ${WORKSPACE_FIELD_LABELS[invalid[0]!]}`)
  if (next.otherCli?.codex?.approval === 'allow-all' && next.overriddenFields?.includes('otherCli.codex.sandbox')
    && !next.overriddenFields.includes('otherCli.codex.approval')) {
    throw new Error('Inherited Codex Allow all would bypass the workspace sandbox. Override Approval or reset Sandbox.')
  }
}
