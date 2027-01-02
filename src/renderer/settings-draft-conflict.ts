// Pure draft-base / external-conflict reconciliation helpers for SettingsApp editors.
// Kept pure (no React or Electron imports) so unit tests can exercise every state transition directly.

import type { CopilotProviderConfig } from '../main/provider-config.js'
import type { ReviewerEntry } from '../main/reviewer-settings.js'
import type { TieredReviewSettings } from '../main/tiered-review-settings.js'
import type { WorkspaceProfile } from '../main/types.js'
import {
  workspaceValue,
  type WorkspaceDefaults,
  type WorkspaceField,
  type WorkspacePins,
} from '../main/workspace-defaults.js'
import type { WslHistoryModel } from '../main/wsl-history-model.js'
import type { PrVerificationMode } from '../main/pr-verification.js'

/**
 * Only ignore snapshots with a strictly older revision (`<`).
 * Equal revisions must still be accepted so rollback broadcasts and non-bumping active-workspace updates apply.
 * Missing revisions (e.g. legacy test fixtures) are treated as applicable.
 */
export function shouldApplySnapshotRevision(
  currentRevision: number | undefined,
  incomingRevision: number | undefined,
): boolean {
  if (currentRevision === undefined || incomingRevision === undefined) return true
  return incomingRevision >= currentRevision
}

export interface TrackedDraft<T> {
  /** The edited value currently shown in the form. */
  value: T
  /** The live value that was shown when the user began editing. */
  base: T
  /** True when the live value changed underneath this dirty draft outside of the editor's own save. */
  conflicted: boolean
}

export function editTrackedDraft<T>(
  live: T,
  current: TrackedDraft<T> | null,
  nextValue: T,
  saving: boolean,
  equals: (left: T, right: T) => boolean,
  options?: { collapseOnEqual?: boolean },
): TrackedDraft<T> | null {
  const collapseOnEqual = options?.collapseOnEqual ?? true
  if (collapseOnEqual && !saving && current === null && equals(nextValue, live)) return null
  const base = current ? current.base : live
  if (collapseOnEqual && !saving && !current?.conflicted && equals(nextValue, live)) return null
  return {
    value: nextValue,
    base,
    conflicted: current?.conflicted ?? false,
  }
}

/**
 * Reconciles an incoming live value against an editor's tracked draft.
 * - While `saving === true`, defers conflict marking so the editor's own broadcast before IPC reply never raises a false conflict.
 * - If `collapseOnEqual` is true (default) and the incoming live value now equals the user's draft, collapses cleanly to `null` (live caught up).
 * - If the incoming live value differs from `base` while a dirty draft is active (and not saving), marks `conflicted: true`.
 */
export function reconcileTrackedDraft<T>(
  current: TrackedDraft<T> | null,
  live: T,
  saving: boolean,
  equals: (left: T, right: T) => boolean,
  options?: { collapseOnEqual?: boolean },
): TrackedDraft<T> | null {
  if (current === null) return null
  if (saving) return current
  if ((options?.collapseOnEqual ?? true) && equals(current.value, live)) return null
  const conflicted = current.conflicted || !equals(current.base, live)
  if (conflicted === current.conflicted) return current
  return { ...current, conflicted }
}

/**
 * Reconciles a tracked draft once an editor's own save finishes.
 * - If the user did not edit further during the save, clears the draft cleanly (or flags conflict if `live` diverged from `saved`).
 * - If the user kept typing during the save, preserves their latest draft with `base = live` and checks if `live` diverged from `saved`.
 */
export function finishTrackedDraftSave<T>(
  current: TrackedDraft<T> | null,
  submitted: T,
  saved: T,
  live: T,
  equals: (left: T, right: T) => boolean,
): TrackedDraft<T> | null {
  const effectiveLive = live
  if (current === null) return null
  if (equals(current.value, submitted) || equals(current.value, saved)) {
    if (equals(saved, effectiveLive)) return null
    return { value: current.value, base: saved, conflicted: true }
  }
  if (equals(current.value, effectiveLive)) return null
  return {
    value: current.value,
    base: effectiveLive,
    conflicted: !equals(saved, effectiveLive),
  }
}

/**
 * Reconciles a tracked draft when a save fails: if the draft matches live (e.g. user reverted during in-flight save),
 * collapses cleanly; if live diverged from base while saving, marks conflicted.
 */
export function failTrackedDraftSave<T>(
  current: TrackedDraft<T> | null,
  live: T,
  equals: (left: T, right: T) => boolean,
  options?: { collapseOnEqual?: boolean },
): TrackedDraft<T> | null {
  if (current === null) return null
  if ((options?.collapseOnEqual ?? true) && equals(current.value, live)) return null
  return {
    value: current.value,
    base: current.base,
    conflicted: current.conflicted || !equals(current.base, live),
  }
}

/** Returns true if any edited field's live value changed since the user began editing it. */
export function hasEditedFieldConflict<K extends string>(
  bases: Partial<Record<K, unknown>>,
  live: Record<K, unknown>,
): boolean {
  for (const key of Object.keys(bases) as K[]) {
    if (bases[key] !== undefined && bases[key] !== live[key]) return true
  }
  return false
}

/** True when a workspace-scoped TieredReviewEditor's target profile was removed from `profiles`. */
export function isTieredReviewScopeRemoved(
  scope: string,
  profiles: readonly Pick<WorkspaceProfile, 'id' | 'general'>[],
): boolean {
  if (!scope) return false
  return !profiles.some((profile) => !profile.general && profile.id === scope)
}

export interface WorkspaceProfileEditableSlice {
  name: string
  permissionPreset: WorkspaceDefaults['permissionPreset']
  defaultResumeMode: WorkspaceDefaults['defaultResumeMode']
  launch: WorkspaceDefaults['launch']
  otherCli: WorkspaceDefaults['otherCli']
  overriddenFields: WorkspaceField[]
  useDesktopDefaults: boolean
  inactiveLaunchPins: WorkspacePins | undefined
  reviewerOverride: boolean
  reviewerEntries: ReviewerEntry[] | undefined
  inactiveReviewerEntries: ReviewerEntry[] | undefined
  prVerificationMode: PrVerificationMode | undefined
  wslHistoryModel: WslHistoryModel | undefined
}

export interface WorkspaceProfileLaunchFieldBase {
  value: unknown
  overridden: boolean
  useDesktopDefaults: boolean
  inactiveLaunchPins: WorkspacePins | undefined
}

export interface WorkspaceProfileDraftBases {
  name?: string
  mode?: {
    permissionPreset: WorkspaceDefaults['permissionPreset']
    defaultResumeMode: WorkspaceDefaults['defaultResumeMode']
    launch: WorkspaceDefaults['launch']
    otherCli: WorkspaceDefaults['otherCli']
    overriddenFields: WorkspaceField[]
    useDesktopDefaults: boolean
    inactiveLaunchPins: WorkspacePins | undefined
  }
  launchFields?: Partial<Record<WorkspaceField, WorkspaceProfileLaunchFieldBase>>
  reviewers?: {
    reviewerOverride: boolean
    reviewerEntries: ReviewerEntry[] | undefined
    inactiveReviewerEntries: ReviewerEntry[] | undefined
  }
  verification?: { value: PrVerificationMode | undefined }
  wslHistory?: { value: WslHistoryModel | undefined }
}

export type WorkspaceProfileDraftGroup =
  | { kind: 'name' }
  | { kind: 'mode' }
  | { kind: 'launchFields'; fields: readonly WorkspaceField[] }
  | { kind: 'reviewers' }
  | { kind: 'verification' }
  | { kind: 'wslHistory' }

/**
 * Extracts only the workspace profile's own editable value slice for conflict detection.
 * Deliberately excludes `tabs`, `path`, `activeProfileId`, `settingsRevision`, `workspaceRevision`,
 * Desktop defaults, and global reviewers so edits in other sections never invalidate unrelated workspace drafts.
 */
export function workspaceProfileEditableSlice(
  profile: WorkspaceProfile,
): WorkspaceProfileEditableSlice {
  return {
    name: profile.name,
    permissionPreset: profile.permissionPreset,
    defaultResumeMode: profile.defaultResumeMode,
    launch: { ...profile.launch },
    otherCli: profile.otherCli ? structuredClone(profile.otherCli) : undefined,
    overriddenFields: [...(profile.overriddenFields ?? [])],
    useDesktopDefaults: profile.useDesktopDefaults ?? !profile.overriddenFields?.length,
    inactiveLaunchPins: profile.inactiveLaunchPins ? structuredClone(profile.inactiveLaunchPins) : undefined,
    reviewerOverride: profile.reviewerOverride === true,
    reviewerEntries: profile.reviewerEntries?.map((entry) => ({ ...entry })),
    inactiveReviewerEntries: profile.inactiveReviewerEntries?.map((entry) => ({ ...entry })),
    prVerificationMode: profile.prVerificationMode,
    wslHistoryModel: profile.wslHistoryModel ? { ...profile.wslHistoryModel } : undefined,
  }
}

function launchFieldBase(slice: WorkspaceProfileEditableSlice, field: WorkspaceField): WorkspaceProfileLaunchFieldBase {
  const defaultsView: WorkspaceDefaults = {
    permissionPreset: slice.permissionPreset,
    defaultResumeMode: slice.defaultResumeMode,
    launch: slice.launch,
    ...(slice.otherCli ? { otherCli: slice.otherCli } : {}),
  }
  return {
    value: workspaceValue(defaultsView, field),
    overridden: slice.overriddenFields.includes(field),
    useDesktopDefaults: slice.useDesktopDefaults,
    inactiveLaunchPins: slice.inactiveLaunchPins ? structuredClone(slice.inactiveLaunchPins) : undefined,
  }
}

export function captureWorkspaceProfileDraftBase(
  current: WorkspaceProfileDraftBases,
  live: WorkspaceProfileEditableSlice,
  group: WorkspaceProfileDraftGroup,
): WorkspaceProfileDraftBases {
  switch (group.kind) {
    case 'name':
      return current.name !== undefined ? current : { ...current, name: live.name }
    case 'mode':
      return current.mode !== undefined
        ? current
        : {
            ...current,
            mode: {
              permissionPreset: live.permissionPreset,
              defaultResumeMode: live.defaultResumeMode,
              launch: { ...live.launch },
              otherCli: live.otherCli ? structuredClone(live.otherCli) : undefined,
              overriddenFields: [...live.overriddenFields],
              useDesktopDefaults: live.useDesktopDefaults,
              inactiveLaunchPins: live.inactiveLaunchPins ? structuredClone(live.inactiveLaunchPins) : undefined,
            },
          }
    case 'launchFields': {
      let nextFields = current.launchFields
      for (const field of group.fields) {
        if (nextFields?.[field] !== undefined) continue
        if (!nextFields) nextFields = {}
        else if (nextFields === current.launchFields) nextFields = { ...current.launchFields }
        nextFields[field] = launchFieldBase(live, field)
      }
      return nextFields && nextFields !== current.launchFields ? { ...current, launchFields: nextFields } : current
    }
    case 'reviewers':
      return current.reviewers !== undefined
        ? current
        : {
            ...current,
            reviewers: {
              reviewerOverride: live.reviewerOverride,
              reviewerEntries: live.reviewerEntries?.map((entry) => ({ ...entry })),
              inactiveReviewerEntries: live.inactiveReviewerEntries?.map((entry) => ({ ...entry })),
            },
          }
    case 'verification':
      return current.verification !== undefined
        ? current
        : { ...current, verification: { value: live.prVerificationMode } }
    case 'wslHistory':
      return current.wslHistory !== undefined
        ? current
        : {
            ...current,
            wslHistory: { value: live.wslHistoryModel ? { ...live.wslHistoryModel } : undefined },
          }
  }
}

export function hasWorkspaceProfileDraftConflict(
  bases: WorkspaceProfileDraftBases,
  live: WorkspaceProfileEditableSlice,
): boolean {
  if (bases.name !== undefined && bases.name !== live.name) return true
  if (bases.mode !== undefined) {
    const liveMode = {
      permissionPreset: live.permissionPreset,
      defaultResumeMode: live.defaultResumeMode,
      launch: live.launch,
      otherCli: live.otherCli,
      overriddenFields: live.overriddenFields,
      useDesktopDefaults: live.useDesktopDefaults,
      inactiveLaunchPins: live.inactiveLaunchPins,
    }
    if (!sameJsonValue(bases.mode, liveMode)) return true
  }
  if (bases.launchFields) {
    for (const field of Object.keys(bases.launchFields) as WorkspaceField[]) {
      const base = bases.launchFields[field]
      if (!base) continue
      if (!sameJsonValue(base, launchFieldBase(live, field))) return true
    }
  }
  if (bases.reviewers !== undefined) {
    const liveReviewers = {
      reviewerOverride: live.reviewerOverride,
      reviewerEntries: live.reviewerEntries,
      inactiveReviewerEntries: live.inactiveReviewerEntries,
    }
    if (!sameJsonValue(bases.reviewers, liveReviewers)) return true
  }
  if (bases.verification !== undefined && bases.verification.value !== live.prVerificationMode) return true
  if (bases.wslHistory !== undefined && !sameJsonValue(bases.wslHistory.value, live.wslHistoryModel)) return true
  return false
}

export function sameJsonValue(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right)
}

export function sameProviderValue(left: CopilotProviderConfig, right: CopilotProviderConfig): boolean {
  return left.type === right.type
    && left.baseUrl === right.baseUrl
    && left.model === right.model
    && left.offline === right.offline
}

export function sameTieredReviewValue(
  left: TieredReviewSettings | undefined,
  right: TieredReviewSettings | undefined,
): boolean {
  return sameJsonValue(left, right)
}

export function sameReviewerEntryList(
  left: readonly ReviewerEntry[],
  right: readonly ReviewerEntry[],
): boolean {
  return left.length === right.length && left.every((entry, index) => {
    const other = right[index]!
    return entry.id === other.id
      && entry.cli === other.cli
      && entry.model === other.model
      && entry.reasoningEffort === other.reasoningEffort
  })
}
