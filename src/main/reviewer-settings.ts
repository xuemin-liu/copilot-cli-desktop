import { otherCliReasoningEfforts, type OtherCliConfig, type PerCliConfig } from './agent-cli-settings.js'
import type { CliModelOption } from './cli-model-catalog.js'
import type { PermissionPreset } from './permission-presets.js'
import { MAX_REVIEWER_ENTRIES } from './reviewer-capacity.js'
import { REASONING_EFFORTS, type ReasoningEffort, type SessionLaunchConfig } from './session-launch.js'
import { isReviewerCli, normalizeReviewerClis, sessionCliLabel, type OtherCli, type ReviewerCli } from './session-cli.js'
import type { WorkspaceProfile } from './types.js'

export interface ReviewerEntry {
  id: string
  cli: ReviewerCli
  model?: string
  /** Absent follows the workspace. 'default' lets the selected model choose its effort. */
  reasoningEffort?: string
}

export function reviewerEfforts(cli: ReviewerCli): readonly string[] {
  return cli === 'copilot' ? REASONING_EFFORTS.filter((effort) => effort !== 'default') : otherCliReasoningEfforts(cli)
}

/** Only seat choices cross the start boundary. IDs and permissions belong to Desktop. */
export type ReviewerOverrides = readonly Omit<ReviewerEntry, 'id'>[]

export function validateReviewerOverrides(value: unknown): ReviewerOverrides {
  if (!Array.isArray(value) || !value.length || value.length > MAX_REVIEWER_ENTRIES) {
    throw new Error(`Choose between 1 and ${MAX_REVIEWER_ENTRIES} reviewers.`)
  }
  return value.map((item, index) => {
    const row = validReviewerChoice(item)
    if (!row || ('model' in item && !row.model)
      || Object.keys(item).some(key => !['cli', 'model', 'reasoningEffort'].includes(key))) {
      throw new Error(`Invalid reviewer ${index + 1}. Use cli, optional nonempty model and supported reasoningEffort only.`)
    }
    return row
  })
}

export function validReviewerOverrides(value: unknown): value is ReviewerOverrides {
  // The WSL relay already normalizes the list. Only accept that form on the wire.
  try { return sameReviewerOverrides(validateReviewerOverrides(value), value as ReviewerOverrides) }
  catch { return false }
}

export function sameReviewerOverrides(a?: ReviewerOverrides, b?: ReviewerOverrides): boolean {
  return a === b || (!!a && !!b && a.length === b.length && a.every(({ cli, model, reasoningEffort }, index) =>
    cli === b[index]!.cli && model === b[index]!.model && reasoningEffort === b[index]!.reasoningEffort))
}

function validReviewerChoice(value: unknown): Omit<ReviewerEntry, 'id'> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const { cli, model: rawModel, reasoningEffort } = value as Partial<ReviewerEntry>
  if (!isReviewerCli(cli)) return null
  if (rawModel !== undefined && (typeof rawModel !== 'string' || /[\x00-\x1f\x7f]/.test(rawModel))) return null
  const model = rawModel?.trim() || undefined
  if (model && (model.length > 200 || model.startsWith('-'))) return null
  const efforts = reviewerEfforts(cli)
  if (reasoningEffort !== undefined && (!efforts.length || (reasoningEffort !== 'default' && !efforts.includes(reasoningEffort)))) return null
  return { cli, ...(model === undefined ? {} : { model }), ...(reasoningEffort === undefined ? {} : { reasoningEffort }) }
}

function validReviewerEntry(value: unknown): ReviewerEntry | null {
  const choice = validReviewerChoice(value)
  const id = (value as Partial<ReviewerEntry> | null)?.id
  return choice && typeof id === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(id) ? { id, ...choice } : null
}

export function normalizeReviewerEntries(value: unknown, legacy: unknown, fallback: readonly ReviewerCli[]): ReviewerEntry[] {
  if (Array.isArray(value)) {
    const rows = new Map<string, ReviewerEntry>()
    for (const item of value) {
      const row = validReviewerEntry(item)
      if (row && !rows.has(row.id)) rows.set(row.id, row)
      if (rows.size >= MAX_REVIEWER_ENTRIES) break
    }
    if (rows.size) return [...rows.values()]
  }
  return normalizeReviewerClis(legacy, fallback).map((cli) => ({ id: `legacy-${cli}`, cli }))
}

/** A workspace's own list as saved: valid, unique rows, possibly none. No legacy or global fallback. */
export function normalizeWorkspaceReviewerList(value: unknown): ReviewerEntry[] | undefined {
  if (!Array.isArray(value)) return undefined
  const rows = new Map<string, ReviewerEntry>()
  for (const item of value) {
    const row = validReviewerEntry(item)
    if (row && !rows.has(row.id)) rows.set(row.id, row)
    if (rows.size >= MAX_REVIEWER_ENTRIES) break
  }
  return [...rows.values()]
}

type WorkspaceReviewerFields = Pick<WorkspaceProfile, 'reviewerOverride' | 'reviewerEntries' | 'inactiveReviewerEntries'>

/**
 * A saved workspace's reviewer fields. A saved switch is kept as is: on with no valid rows stays an empty override, so
 * no reviewers start rather than the global ones. A config from before the switch existed is on exactly when it has a
 * list of its own (legacy `reviewerClis` included), as that build used it.
 */
export function workspaceReviewerFields(value: Record<string, unknown>): WorkspaceReviewerFields {
  const { reviewerOverride } = value
  if (reviewerOverride === true) return { reviewerOverride, reviewerEntries: normalizeWorkspaceReviewerList(value.reviewerEntries) ?? [] }
  if (reviewerOverride === false) {
    const inactive = normalizeWorkspaceReviewerList(value.inactiveReviewerEntries)
    return { reviewerOverride, ...(inactive === undefined ? {} : { inactiveReviewerEntries: inactive }) }
  }
  const legacy = normalizeReviewerEntries(value.reviewerEntries, value.reviewerClis, [])
  return legacy.length > 0 ? { reviewerOverride: true, reviewerEntries: legacy } : {}
}

/** The workspace's own list, wherever the switch keeps it; undefined when it never had one. */
export function workspaceOwnReviewers(profile: WorkspaceReviewerFields): ReviewerEntry[] | undefined {
  return profile.reviewerOverride ? profile.reviewerEntries ?? [] : profile.inactiveReviewerEntries
}

/** Store a workspace's switch and own list, keeping exactly one list field. */
export function setWorkspaceReviewers(profile: WorkspaceReviewerFields, override: boolean, own: readonly ReviewerEntry[] | undefined): void {
  delete profile.reviewerEntries
  delete profile.inactiveReviewerEntries
  profile.reviewerOverride = override
  if (override) profile.reviewerEntries = (own ?? []).map((entry) => ({ ...entry }))
  else if (own !== undefined) profile.inactiveReviewerEntries = own.map((entry) => ({ ...entry }))
}

/**
 * The reviewers a workspace starts: only its own list while its override is on, even an empty one (then none start),
 * and otherwise the global list. The two are never merged.
 */
export function workspaceReviewerList(
  profile: WorkspaceReviewerFields,
  global: readonly ReviewerEntry[],
): { entries: readonly ReviewerEntry[]; source: 'workspace' | 'global' } {
  return profile.reviewerOverride ? { entries: profile.reviewerEntries ?? [], source: 'workspace' } : { entries: global, source: 'global' }
}

export function reviewStartList(profile: WorkspaceReviewerFields, global: readonly ReviewerEntry[], overrides?: ReviewerOverrides) {
  if (!overrides) return workspaceReviewerList(profile, global)
  return { source: 'request', entries: overrides.map((row, index) => ({ ...row, id: `run-${index + 1}` })) }
}

/** Why a workspace's reviewers cannot start: its override is on with no reviewers. Null when they can. */
export function emptyReviewerOverrideError(profile: WorkspaceReviewerFields & Pick<WorkspaceProfile, 'name'>): string | null {
  return profile.reviewerOverride && !profile.reviewerEntries?.length
    ? `${profile.name} overrides the global reviewer list with no reviewers. Add reviewers to its own list, or turn off "Override the global reviewer list", in the workspace's settings.`
    : null
}

/**
 * The reviewers a workspace save checks against the model catalogs: the list the workspace would start after the save.
 * Its own list while the override is on (even empty, never the global one), else the global list. The General
 * workspace never starts hidden reviewers, so nothing is checked for it, not even a list an older build let it keep.
 * `next` is the save's reviewer change: null leaves the saved fields, 'clear' turns the override off.
 */
export function reviewersCheckedOnSave(
  profile: WorkspaceReviewerFields & Pick<WorkspaceProfile, 'general'>,
  next: { override: boolean; own: readonly ReviewerEntry[] | undefined } | 'clear' | null,
  global: readonly ReviewerEntry[],
): { entries: readonly ReviewerEntry[]; label?: string } {
  if (profile.general) return { entries: [] }
  const override = next === null ? profile.reviewerOverride === true : next !== 'clear' && next.override
  if (!override) return { entries: global, label: 'the Desktop list' }
  return { entries: next === null || next === 'clear' ? profile.reviewerEntries ?? [] : next.own ?? [] }
}

/** A workspace's own list from Settings: 0 to the maximum valid, unique rows. */
export function validateWorkspaceReviewerEntries(value: unknown): ReviewerEntry[] {
  if (Array.isArray(value) && value.length === 0) return []
  return validateReviewerEntries(value)
}

export function validateReviewerEntries(value: unknown): ReviewerEntry[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_REVIEWER_ENTRIES) {
    throw new Error(`Choose between 1 and ${MAX_REVIEWER_ENTRIES} reviewers.`)
  }
  const ids = new Set<string>()
  return value.map((item, index) => {
    const row = validReviewerEntry(item)
    if (!row || ids.has(row.id)) throw new Error(`Invalid settings for reviewer ${index + 1}.`)
    ids.add(row.id)
    return row
  })
}

export function reviewerModelEffortError(
  model: string | undefined,
  effort: string | undefined,
  catalog: readonly CliModelOption[] | undefined,
): string | null {
  if (!model || !effort || effort === 'default') return null
  const supported = catalog?.find((option) => option.id === model.trim())?.efforts
  return supported && !supported.includes(effort) ? `${model} does not support ${effort} reasoning effort.` : null
}

type ModelEffort = { model?: string; reasoningEffort?: string }

export function needsProfileCatalog(choice: ModelEffort | undefined, saved: ModelEffort | undefined): boolean {
  return !!choice?.model?.trim() && !!choice.reasoningEffort && choice.reasoningEffort !== 'default'
    && (choice.model.trim() !== saved?.model?.trim() || choice.reasoningEffort !== saved?.reasoningEffort)
}

export function profileModelEffortError(
  cli: string,
  catalog: readonly CliModelOption[] | undefined,
  choice: ModelEffort | undefined,
  saved: ModelEffort | undefined,
): string | null {
  if (!choice || !needsProfileCatalog(choice, saved)) return null
  const error = reviewerModelEffortError(choice.model?.trim(), choice.reasoningEffort, catalog)
  return error ? `${cli}. ${error} Choose Model default or a supported reasoning effort.` : null
}

export function reviewerWorkspaceModels(
  launch: Pick<SessionLaunchConfig, 'model'>,
  otherCli: OtherCliConfig | undefined,
): Record<ReviewerCli, string> {
  return {
    copilot: launch.model,
    claude: otherCli?.claude?.model ?? '',
    codex: otherCli?.codex?.model ?? '',
    antigravity: otherCli?.antigravity?.model ?? '',
  }
}

export type ReviewerModelCatalogs = Partial<Record<ReviewerCli, readonly CliModelOption[]>>

export function desktopReviewerWorkspaces(
  profiles: readonly Pick<WorkspaceProfile, 'name' | 'launch' | 'otherCli' | 'reviewerOverride' | 'general'>[],
): { name: string; models: Record<ReviewerCli, string> }[] {
  return profiles.filter((profile) => !profile.general && !profile.reviewerOverride).map((profile) => ({
    name: profile.name,
    models: reviewerWorkspaceModels(profile.launch, profile.otherCli),
  }))
}

export function reviewerCatalogClis(
  entries: readonly ReviewerEntry[],
  workspaceModels: readonly Readonly<Record<ReviewerCli, string>>[],
): ReviewerCli[] {
  const clis = new Set<ReviewerCli>()
  for (const { cli, model, reasoningEffort } of entries) {
    if (reasoningEffort && reasoningEffort !== 'default' && (model || workspaceModels.some((models) => models[cli]?.trim()))) {
      clis.add(cli)
    }
  }
  return [...clis]
}

export async function saveWithReviewerCatalogs(
  current: () => { required: readonly ReviewerCli[]; known: ReviewerModelCatalogs; copilotRevision: number },
  load: (cli: ReviewerCli) => Promise<readonly CliModelOption[]>,
  save: (catalogsForWrite: () => ReviewerModelCatalogs) => Promise<void>,
): Promise<void> {
  const fetched: ReviewerModelCatalogs = {}
  let fetchedCopilotRevision: number | undefined
  let firstAttempt = true
  const retry = new Error('Reviewer catalog requirements changed before the Settings write')

  function readCurrent() {
    const { required, known, copilotRevision } = current()
    if (copilotRevision !== fetchedCopilotRevision) delete fetched.copilot
    // A newer resolved catalog takes precedence. An empty result still counts as a probe.
    const catalogs = { ...fetched, ...known }
    return { catalogs, copilotRevision, required, missing: required.filter((cli) => catalogs[cli] === undefined) }
  }

  while (true) {
    const { copilotRevision, required, missing } = readCurrent()
    // On the first pass, also wait for any refresh already running for the required CLIs.
    const clisToFetch = firstAttempt ? required : missing
    firstAttempt = false
    if (clisToFetch.length) {
      await Promise.all(clisToFetch.map(async (cli) => {
        fetched[cli] = await load(cli)
      }))
    }
    fetchedCopilotRevision = copilotRevision
    try {
      await save(() => {
        const { catalogs, missing } = readCurrent()
        // Earlier writes can add a model or change which reviewer list a workspace inherits.
        // Leave the write queue before starting any additional probes.
        if (missing.length) throw retry
        return catalogs
      })
      return
    } catch (error) {
      if (error !== retry) throw error
    }
  }
}

export function validateReviewerModelOverrides(
  entries: readonly ReviewerEntry[],
  catalogs: ReviewerModelCatalogs,
  workspaceModels?: Readonly<Record<ReviewerCli, string>>,
  listLabel?: string,
): void {
  for (const [index, { cli, model, reasoningEffort }] of entries.entries()) {
    const error = reviewerModelEffortError(model ?? workspaceModels?.[cli], reasoningEffort, catalogs[cli])
    if (error) throw new Error(`Reviewer ${index + 1}${listLabel ? ` in ${listLabel}` : ''}: ${error}`)
  }
}

export function validateDesktopReviewerModels(
  entries: readonly ReviewerEntry[],
  profiles: readonly Pick<WorkspaceProfile, 'name' | 'launch' | 'otherCli' | 'reviewerOverride' | 'general'>[],
  catalogs: ReviewerModelCatalogs,
): void {
  validateReviewerModelOverrides(entries, catalogs)
  if (!entries.some(({ model, reasoningEffort }) => !model && reasoningEffort && reasoningEffort !== 'default')) return
  for (const { name, models } of desktopReviewerWorkspaces(profiles)) {
    validateReviewerModelOverrides(entries, catalogs, models, `the Desktop list for workspace "${name}"`)
  }
}

export type ResolvedReviewer = { id: string; name: string; label: string } & (
  | { cli: 'copilot'; launch: SessionLaunchConfig; permissionPreset: PermissionPreset }
  | { cli: OtherCli; config: PerCliConfig }
)

export async function resolveReviewerEntries(
  entries: readonly ReviewerEntry[],
  profile: Pick<WorkspaceProfile, 'launch' | 'otherCli' | 'permissionPreset'>,
  getCatalog: (cli: ReviewerCli) => Promise<readonly CliModelOption[]>,
): Promise<ResolvedReviewer[]> {
  const { permissionPreset, otherCli } = profile
  const launch = { ...profile.launch }
  const counts = new Map<ReviewerCli, number>()
  for (const entry of entries) counts.set(entry.cli, (counts.get(entry.cli) ?? 0) + 1)
  const ordinals = new Map<ReviewerCli, number>()
  return Promise.all(entries.map(async (entry): Promise<ResolvedReviewer> => {
    const { cli } = entry
    const ordinal = (ordinals.get(cli) ?? 0) + 1
    ordinals.set(cli, ordinal)
    const name = sessionCliLabel(cli) + ((counts.get(cli) ?? 0) > 1 ? ` ${ordinal}` : '')
    const otherConfig = cli === 'copilot' ? undefined : { ...otherCli?.[cli] }
    const workspace = otherConfig ?? launch
    const model = entry.model ?? workspace?.model
    let effort = entry.reasoningEffort ?? workspace?.reasoningEffort
    let inheritedEffortUnavailable = false
    if (model && effort && effort !== 'default') {
      const error = reviewerModelEffortError(model, effort, await getCatalog(cli))
      if (error) {
        if (entry.reasoningEffort) throw new Error(`${name}: ${error} Choose another effort or use the model default.`)
        effort = 'default'
        inheritedEffortUnavailable = true
      }
    }
    const details = [
      model,
      effort && effort !== 'default' ? `${effort} effort` : undefined,
      inheritedEffortUnavailable ? 'model default effort (workspace effort unavailable)' : entry.reasoningEffort === 'default' ? 'model default effort' : undefined,
    ].filter(Boolean)
    const label = details.length ? `${name} (${details.join(', ')})` : name
    if (cli === 'copilot') {
      const config = { ...launch, model: model ?? '', reasoningEffort: (effort ?? 'default') as ReasoningEffort, worktree: false }
      return { id: entry.id, cli, name, label, launch: config, permissionPreset }
    }
    const config = otherConfig ?? {}
    if (model) config.model = model
    if (effort && effort !== 'default') config.reasoningEffort = effort
    else delete config.reasoningEffort
    return { id: entry.id, cli, name, label, config }
  }))
}
