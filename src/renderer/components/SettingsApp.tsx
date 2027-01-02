import { DisabledClis, useDisabledClis } from '../disabled-clis.js'
import { validHistoryModel, type WslHistoryModel } from '../../main/wsl-history-model.js'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { JSX } from 'react'
import { workspaceLabel, wslKey, type WslLocation } from '../../main/wsl-location.js'
import type { PluginList } from '../../main/wsl-protocol.js'
import type { CredentialName } from '../../main/secure-credentials.js'
import { PERMISSION_PRESET_INFO, PERMISSION_PRESETS, type PermissionPreset } from '../../main/permission-presets.js'
import type { ResumeMode } from '../../main/resume-args.js'
import type { DesktopSettingsSnapshot } from '../global.js'
import type { CopilotProviderConfig } from '../../main/provider-config.js'
import {
  ACCESS_FIELDS, WORKSPACE_FIELDS, WORKSPACE_FIELD_LABELS, changedWorkspaceFields, editDefaults,
  usesDesktopDefaults, workspaceDraft, workspaceValue, type DefaultsEdit, type LaunchSettings, type WorkspaceChanges,
  type WorkspaceDefaults, type WorkspaceField,
} from '../../main/workspace-defaults.js'
import type { WorkspaceProfile } from '../../main/types.js'
import { REASONING_EFFORTS } from '../../main/session-launch.js'
import { AUTOMATION_FIELDS, DEFAULT_AUTOMATION_SCHEDULE, type AutomationSchedule } from '../../main/automation-schedule.js'
import { REVIEWER_LIMIT_FIELDS, type ReviewerLimits } from '../../main/reviewer-capacity.js'
import { DEFAULT_SCHEDULE_LIMITS, SCHEDULE_LIMIT_FIELDS, scheduleLimitsError, type ScheduleLimits } from '../../main/schedule-limits.js'
import type { TimedReviewerSlot } from '../../main/reviewer-slots.js'
import { reviewerEfforts, profileModelEffortError, reviewerModelEffortError, reviewerWorkspaceModels, type ReviewerEntry } from '../../main/reviewer-settings.js'
import type { CliModelOption } from '../../main/cli-model-catalog.js'
import { AGENT_CLI_SETTINGS, otherCliReasoningEfforts } from '../../main/agent-cli-settings.js'
import { OTHER_CLIS, SESSION_CLIS, SUPPORTED_REVIEWER_CLIS, sessionCliLabel, type OtherCli, type ReviewerCli, type SessionCli } from '../../main/session-cli.js'
import type { CopilotResourceAction, CopilotResourceKind } from '../../main/copilot-resources.js'
import type { CopilotUpdateChannel } from '../../main/copilot-auto-update.js'
import type { CliUpdatePreferences } from '../../main/cli-update-preferences.js'
import type { LocalStorageResult } from '../../main/local-storage.js'
import { UsageSettings } from './UsageSettings.js'
import { MigrationSettings } from './MigrationSettings.js'
import { LocalStorageSettings } from './LocalStorageSettings.js'
import { isLinux, isMac, isWindows, TRASH_LABEL } from '../platform.js'
import { DEFAULT_CHECKOUT_TIMEOUTS, MAX_GIT_FETCH_SECONDS, MAX_GIT_READ_SECONDS } from '../../main/checkout-timeouts.js'
import { MAX_WORKTREE_TIMEOUT_MINUTES } from '../../main/worktree-timeout.js'
import {
  DEFAULT_MEETING_SEAT_TIMEOUTS, formatMeetingSeatTimeout, MAX_MEETING_MAX_ROUNDS,
  MAX_MEETING_ROUND_TIMEOUT_MINUTES, MAX_MEETING_SEAT_MINUTES, meetingSeatTimeoutMs,
} from '../../main/meeting-settings.js'
import { MAX_MINOR_DEFERRAL_ROUNDS, MIN_MINOR_DEFERRAL_ROUNDS } from '../../main/review-deferral.js'
import { MAX_PR_REVIEW_ROUNDS, DEFAULT_PR_REVIEWER_TIMEOUT_MINUTES, MAX_PR_REVIEWER_TIMEOUT_MINUTES, MIN_PR_REVIEW_ROUNDS } from '../../main/pr-review-limit.js'
import { PR_VERIFICATION_LABELS, type PrVerificationMode } from '../../main/pr-verification.js'
import { DEFAULT_TIERED_REVIEW, REVIEW_TIERS, REVIEW_TIER_LABEL, TIERED_REVIEW_CLIS, tierDefaults, usesChecker, type ReviewTier, type TieredReviewSettings } from '../../main/tiered-review-settings.js'
import { MAX_MAX_SESSION_TABS } from '../../main/session-tab-limit.js'
import { errorMessage } from '../errors.js'
import { matchesSearch, searchHits, searchTerms } from '../settings-search.js'
import {
  captureWorkspaceProfileDraftBase,
  editTrackedDraft,
  failTrackedDraftSave,
  finishTrackedDraftSave,
  hasEditedFieldConflict,
  hasWorkspaceProfileDraftConflict,
  isTieredReviewScopeRemoved,
  reconcileTrackedDraft,
  sameProviderValue,
  sameReviewerEntryList,
  sameTieredReviewValue,
  shouldApplySnapshotRevision,
  type TrackedDraft,
  type WorkspaceProfileDraftBases,
  type WorkspaceProfileDraftGroup,
  workspaceProfileEditableSlice,
} from '../settings-draft-conflict.js'

type NoticeKind = 'success' | 'error' | 'info'
type Notify = (text: string, kind?: NoticeKind) => void
/** Runs a settings save, applies the returned snapshot, and reports success or the error. */
type Save = (operation: Promise<DesktopSettingsSnapshot>, success: string, failure?: string) => Promise<void>

const SEARCH_HIGHLIGHT = 'settings-search'

/** What a search can find in a section: its text (including closed <select> options) plus field placeholders and labels. */
function searchableText(section: HTMLElement): string {
  const attributes = Array.from(section.querySelectorAll('[placeholder], [aria-label]'), (element) =>
    `${element.getAttribute('placeholder') ?? ''} ${element.getAttribute('aria-label') ?? ''}`)
  return `${section.textContent ?? ''} ${attributes.join(' ')}`
}

/** Marks matches with the CSS Custom Highlight API, which styles text without changing the DOM React owns. */
function highlightMatches(sections: HTMLElement[], terms: readonly string[]): void {
  if (typeof Highlight === 'undefined' || !('highlights' in CSS)) return
  CSS.highlights.delete(SEARCH_HIGHLIGHT)
  if (terms.length === 0) return
  const ranges: Range[] = []
  for (const section of sections) {
    const walker = document.createTreeWalker(section, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => node.parentElement?.closest('option, script, style') ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
    })
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const length = node.textContent?.length ?? 0
      for (const hit of searchHits(node.textContent ?? '', terms)) {
        if (hit.end > length) continue
        const range = document.createRange()
        range.setStart(node, hit.start)
        range.setEnd(node, hit.end)
        ranges.push(range)
      }
    }
  }
  CSS.highlights.set(SEARCH_HIGHLIGHT, new Highlight(...ranges))
}

const PERMISSION_OPTIONS: Array<{ value: PermissionPreset; label: string }> = PERMISSION_PRESETS.map((value) => ({
  value,
  label: PERMISSION_PRESET_INFO[value].label,
}))

const RESUME_OPTIONS: Array<{ value: ResumeMode; label: string }> = [
  { value: 'new', label: 'Always start a new session' },
  { value: 'auto-resume', label: 'Auto-resume the last known session' },
  { value: 'picker', label: 'Choose a saved session' },
  { value: 'continue', label: 'Continue the most recent session (--continue)' },
]

const CREDENTIAL_LABELS: Record<CredentialName, string> = {
  COPILOT_PROVIDER_BASE_URL: 'COPILOT_PROVIDER_BASE_URL (legacy protected endpoint)',
  COPILOT_PROVIDER_API_KEY: 'COPILOT_PROVIDER_API_KEY (BYOK API key)',
  COPILOT_GITHUB_TOKEN: 'COPILOT_GITHUB_TOKEN (preferred GitHub token)',
  GH_TOKEN: 'GH_TOKEN (GitHub auth override)',
  GITHUB_TOKEN: 'GITHUB_TOKEN (GitHub auth fallback)',
}

type ModelCatalogs = Partial<Record<SessionCli, CliModelOption[]>>

const effortLabels: Record<string, string> = {
  none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra high',
  max: 'Maximum', ultra: 'Ultra', persistent: 'Persistent', ultracode: 'Ultracode',
}
const COPILOT_EFFORTS = REASONING_EFFORTS.filter((effort) => effort !== 'default')
const CUSTOM_MODEL = '--custom-model'

function ModelFields({ label, catalog, model, effort, fallbackEfforts = [], inheritedModel, workspaceDefaults = false, explicit = false, onChange, scope }: {
  label: string
  catalog: CliModelOption[] | undefined
  model: string
  effort?: string
  fallbackEfforts?: readonly string[]
  inheritedModel?: string | undefined
  workspaceDefaults?: boolean
  explicit?: boolean
  scope?: (key: 'model' | 'reasoningEffort') => JSX.Element | null
  onChange: (model: string, effort: string) => void
}): JSX.Element {
  const [custom, setCustom] = useState(false)
  const selected = catalog?.find((entry) => entry.id === model)
  const selectedEfforts = catalog?.find((entry) => entry.id === (model || inheritedModel))?.efforts ?? fallbackEfforts
  const chooseModel = (next: string): void => {
    const levels = catalog?.find((entry) => entry.id === (next || inheritedModel))?.efforts ?? fallbackEfforts
    onChange(next, effort && (effort === 'default' || levels.includes(effort)) ? effort : '')
  }
  return <>
    <div className="model-field">
      <label>
        {label}
        <select value={custom ? CUSTOM_MODEL : model} onChange={(event) => {
          const next = event.target.value
          setCustom(next === CUSTOM_MODEL)
          if (next !== CUSTOM_MODEL) chooseModel(next)
        }}>
          <option value="">{explicit ? 'Select a model' : workspaceDefaults ? (inheritedModel ? `Workspace default (${inheritedModel})` : 'Workspace default') : 'Use CLI default'}</option>
          {model && !selected && !custom && <option value={model}>{model} (saved)</option>}
          {catalog?.filter(entry => !explicit || entry.id !== 'auto').map((entry) => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
          {!explicit && <option value={CUSTOM_MODEL}>Custom model…</option>}
        </select>
        {!catalog?.length && <small role="status">{catalog ? 'Model list unavailable' : 'Loading models…'}</small>}
      </label>
      {scope?.('model')}
    </div>
    {custom && (
      <label>
        Custom model ID
        <input
          type="text"
          value={model}
          maxLength={200}
          onChange={(event) => onChange(event.target.value, effort ?? '')}
        />
      </label>
    )}
    {effort !== undefined && (
      <div className="model-field">
        <label>
          Reasoning effort
          <select value={effort} disabled={!workspaceDefaults && !effort && selectedEfforts.length === 0} onChange={(event) => onChange(model, event.target.value)}>
            <option value="">{workspaceDefaults ? 'Workspace default' : 'Model default'}</option>
            {workspaceDefaults && <option value="default">Model default</option>}
            {effort && effort !== 'default' && !selectedEfforts.includes(effort) && <option value={effort}>{effortLabels[effort] ?? effort} (saved)</option>}
            {selectedEfforts.map((level) => <option key={level} value={level}>{effortLabels[level] ?? level}</option>)}
          </select>
        </label>
        {scope?.('reasoningEffort')}
      </div>
    )}
  </>
}

function ReviewerEditor({ entries, catalogs, workspaceModels, disabled, minEntries = 1, maxEntries, checker = false, explicit = false, onChange }: {
  entries: readonly ReviewerEntry[]
  catalogs: ModelCatalogs
  workspaceModels?: Readonly<Record<ReviewerCli, string>>
  disabled?: boolean
  /** The global list keeps at least one reviewer; a workspace's own list may be emptied. */
  minEntries?: number
  maxEntries: number
  checker?: boolean
  explicit?: boolean
  onChange: (entries: ReviewerEntry[]) => void
}): JSX.Element {
  const blocked = useDisabledClis()
  const first = (explicit ? TIERED_REVIEW_CLIS : SUPPORTED_REVIEWER_CLIS).find(cli => !blocked.includes(cli))
  const update = (entry: ReviewerEntry): void => onChange(entries.map((other) => other.id === entry.id ? entry : other))
  // Moving keeps each reviewer as it is (its id, model and effort); only the order changes.
  const move = (index: number, by: -1 | 1): void => {
    const next = [...entries]
    const [entry] = next.splice(index, 1)
    next.splice(index + by, 0, entry!)
    onChange(next)
  }
  return <>
    <ul className="reviewer-settings-list" aria-label={checker ? 'Checker' : 'Reviewers'}>
      {entries.map(({ id, cli, model, reasoningEffort }, index) => {
        const efforts = reviewerEfforts(cli)
        const effortError = reviewerModelEffortError(model ?? workspaceModels?.[cli], reasoningEffort, catalogs[cli])
        return (
          <li key={id}>
            <fieldset className="settings-form-grid" disabled={disabled}>
              <legend>{checker ? 'Checker' : `Reviewer ${index + 1}`}</legend>
              <label>
                CLI
                <select value={cli} onChange={(event) => update({ id, cli: event.target.value as ReviewerCli })}>
                  {SUPPORTED_REVIEWER_CLIS.filter(option => !explicit || TIERED_REVIEW_CLIS.some(provider => provider === option) || option === cli).map((option) => <option key={option} value={option} disabled={blocked.includes(option)}>{sessionCliLabel(option)}{blocked.includes(option) ? ' (disabled)' : ''}</option>)}
                </select>
              </label>
              <ModelFields
                key={cli}
                label="Model"
                catalog={catalogs[cli]}
                model={model ?? ''}
                inheritedModel={workspaceModels?.[cli]}
                workspaceDefaults={!explicit}
                explicit={explicit}
                {...(efforts.length ? { effort: reasoningEffort ?? '', fallbackEfforts: efforts } : {})}
                onChange={(nextModel, effort) => update({
                  id, cli, ...(nextModel ? { model: nextModel } : {}), ...(effort ? { reasoningEffort: effort } : {}),
                })}
              />
              {blocked.includes(cli) && <p className="settings-grid-wide reviewer-settings-error" role="status">
                Blocked. Enable {sessionCliLabel(cli)} in Enabled CLIs or choose a different CLI.
              </p>}
              {effortError && <p className="settings-grid-wide reviewer-settings-error" role="alert">{effortError}</p>}
              <div className="reviewer-settings-remove">
                {!checker && <><button type="button" disabled={index === 0} aria-label={`Move reviewer ${index + 1} up`} onClick={() => move(index, -1)}>Move up</button>
                  <button type="button" disabled={index === entries.length - 1} aria-label={`Move reviewer ${index + 1} down`} onClick={() => move(index, 1)}>Move down</button></>}
                <button type="button" disabled={entries.length <= minEntries} onClick={() => onChange(entries.filter((entry) => entry.id !== id))}>{checker ? 'Remove checker' : 'Remove reviewer'}</button>
              </div>
            </fieldset>
          </li>
        )
      })}
    </ul>
    <button type="button" disabled={disabled || !first || entries.length >= maxEntries} onClick={() => first && onChange([
      ...entries, { id: crypto.randomUUID(), cli: first },
    ])}>{checker ? 'Assign checker' : 'Add reviewer'}</button>
    {!first && <p className="settings-disclaimer">Enable a supported CLI in Enabled CLIs first.</p>}
  </>
}

function ReviewerSlotList({ slots, recent = false }: { slots: TimedReviewerSlot[]; recent?: boolean }): JSX.Element {
  return <ul className="reviewer-slot-list" aria-label={recent ? 'Recent releases' : 'Current reviewer sessions'}>
    {slots.map(({ run, reviewer, held, reason, state, finishedAt, releasedAt }, index) => {
      const ms = releasedAt !== null && finishedAt !== null ? Math.max(0, releasedAt - finishedAt) : null
      return <li key={index}>
        <div><strong>{run}</strong> · {reviewer}</div>
        <span>{recent ? new Date(releasedAt!).toLocaleTimeString() : state} · {held ? 'Slot held' : 'Slot released'}
          {ms !== null && <> in {ms < 1000 ? ms + ' ms' : (ms / 1000).toFixed(1) + ' s'}</>}
        </span>
        {!recent && <div className="settings-disclaimer">{reason}</div>}
      </li>
    })}
  </ul>
}

export function ScheduleLimitSettings({ limits, save }: { limits: ScheduleLimits; save: Save }): JSX.Element {
  const [draft, setDraft] = useState<Partial<Record<keyof ScheduleLimits, string>>>({})
  const [draftBases, setDraftBases] = useState<Partial<Record<keyof ScheduleLimits, number>>>({})
  const [saving, setSaving] = useState(false)
  const next = { ...limits }
  for (const { key } of SCHEDULE_LIMIT_FIELDS) if (draft[key] !== undefined) next[key] = Number(draft[key])
  const error = scheduleLimitsError(next)
  const changed = SCHEDULE_LIMIT_FIELDS.some(({ key }) => next[key] !== limits[key])
  const conflicted = !saving && Object.keys(draft).length > 0 && hasEditedFieldConflict(draftBases, limits)
  const clearDraft = (): void => { setDraft({}); setDraftBases({}) }
  const apply = (scheduleLimits: ScheduleLimits): void => {
    setSaving(true)
    void save(window.copilotDesktopSettings.updatePreferences({ scheduleLimits }).then(snapshot => {
      clearDraft()
      return snapshot
    }), 'Schedule limits saved.').finally(() => setSaving(false))
  }
  return <fieldset className="settings-form-grid" disabled={saving}>
    <legend>Copilot session prompts</legend>
    <p className="settings-disclaimer settings-grid-wide">
      These limits apply across local and WSL conversations. Project schedules have separate limits.
      Held prompts count toward both quotas. You can add a schedule when both counts are below their limits.
    </p>
    {SCHEDULE_LIMIT_FIELDS.map(({ key, label, min, max }) => <label key={key}>
      {label} ({min}–{max})
      <input type="number" min={min} max={max} step={1} required value={draft[key] ?? limits[key]}
        onChange={event => {
          setDraftBases(bases => key in bases ? bases : { ...bases, [key]: limits[key] })
          setDraft({ ...draft, [key]: event.target.value })
        }} />
    </label>)}
    <p className="settings-disclaimer settings-grid-wide">
      Existing schedules keep their timing and grace until you change when they run.
      Beyond the grace period, one-time prompts wait for you and repeats skip missed times.
      Reset saves all six defaults immediately.
    </p>
    {conflicted && <div className="settings-warning settings-grid-wide" role="alert">
      Schedule limits changed elsewhere while you were editing. Reload latest before saving.
      {' '}<button type="button" onClick={clearDraft}>Reload latest</button>
    </div>}
    {error && <p className="settings-grid-wide reviewer-settings-error" role="alert">{error}</p>}
    <div className="settings-actions settings-grid-wide">
      <button type="button" disabled={!!error || !changed || conflicted} onClick={() => apply(next)}>Save schedule limits</button>
      <button type="button" disabled={conflicted} onClick={() => apply(DEFAULT_SCHEDULE_LIMITS)}>Reset schedule limits</button>
      {Object.keys(draft).length > 0 && <button type="button" onClick={clearDraft}>Discard changes</button>}
    </div>
  </fieldset>
}

export function AutomationScheduleSettings({ snapshot, update }: {
  snapshot: AutomationSchedule
  update: (patch: Partial<AutomationSchedule>) => void
}): JSX.Element {
  const polls = snapshot.automationRuleLimit * 3600 / snapshot.automationDiscoverySeconds
  return <>
    <p className="settings-disclaimer">
      Lowering the limit only blocks new rules. Existing rules keep running. Discovery checks GitHub for new work.
      Only refusals before creation can retry automatically. Capacity changes may wake waiting work sooner.
    </p>
    {AUTOMATION_FIELDS.map(({ key, label, min, max }) => <div key={key}>
      <label className="settings-row settings-row-number">
        {label}
        <input key={snapshot[key]} type="number" min={min} max={max} step={1} required
          defaultValue={snapshot[key]}
          onBlur={event => {
            const input = event.currentTarget
            if (!input.reportValidity()) {
              input.value = String(snapshot[key])
              return
            }
            if (input.valueAsNumber !== snapshot[key]) update({ [key]: input.valueAsNumber })
          }} />
      </label>
      <p className="settings-disclaimer">Enter a whole number from {min} to {max}. Default {DEFAULT_AUTOMATION_SCHEDULE[key]}.</p>
    </div>)}
    <p className="settings-disclaimer">
      At this limit, idle assignment rules could use about {Math.ceil(5 * polls).toLocaleString()} GitHub requests
      per hour locally or {Math.ceil(14 * polls).toLocaleString()} in WSL. Each retry can add requests per preview.
      If you approach your account’s rate limit, increase the intervals.
    </p>
    <button type="button" onClick={() => update(DEFAULT_AUTOMATION_SCHEDULE)}>Reset automation schedule</button>
  </>
}

export function ReviewerCapacitySettings({ snapshot, save }: {
  snapshot: Pick<DesktopSettingsSnapshot, keyof ReviewerLimits | 'hiddenReviewerSlotsInUse' | 'profiles' | 'reviewerEntries'>
    & Partial<Pick<DesktopSettingsSnapshot, 'reviewerSlots' | 'recentReleases'>>
  save: Save
}): JSX.Element {
  const [draft, setDraft] = useState<Partial<Record<keyof ReviewerLimits, string>>>({})
  const [draftBases, setDraftBases] = useState<Partial<Record<keyof ReviewerLimits, number>>>({})
  const [saving, setSaving] = useState(false)
  const patch: Partial<ReviewerLimits> = {}
  let error = ''
  for (const { key, label, max } of REVIEWER_LIMIT_FIELDS) {
    if (draft[key] === undefined) continue
    const value = Number(draft[key])
    if (!Number.isInteger(value) || value < 1 || value > max) {
      error = `${label} must be a whole number from 1 to ${max}.`
      break
    }
    if (value !== snapshot[key]) patch[key] = value
  }
  const conflicted = !saving && Object.keys(draft).length > 0 && hasEditedFieldConflict(draftBases, snapshot)
  const clearDraft = (): void => { setDraft({}); setDraftBases({}) }
  const used = snapshot.hiddenReviewerSlotsInUse
  const meetingLimit = patch.meetingParticipantLimit ?? snapshot.meetingParticipantLimit
  const tooLarge = [
    ...(snapshot.reviewerEntries.length > meetingLimit ? ['Desktop'] : []),
    ...snapshot.profiles.filter(p => !p.general && p.reviewerOverride && (p.reviewerEntries?.length ?? 0) > meetingLimit).map(p => p.name),
  ]
  return <fieldset className="settings-form-grid" disabled={saving}>
    <legend>Reviewer capacity</legend>
    <p className="settings-grid-wide" role="status">
      <strong>{used} of {snapshot.hiddenReviewerSlots} hidden slots in use</strong> · {Math.max(0, snapshot.hiddenReviewerSlots - used)} available
    </p>
    {!!snapshot.reviewerSlots?.length && <div className="settings-grid-wide">
      <ReviewerSlotList slots={snapshot.reviewerSlots} />
    </div>}
    {!!snapshot.recentReleases?.length && <details className="settings-grid-wide reviewer-slot-history">
      <summary>Recent releases ({snapshot.recentReleases.length})</summary>
      <p className="settings-disclaimer">Time from the first observed completion, failure or stop to slot release. Kept until Desktop closes.</p>
      <ReviewerSlotList slots={snapshot.recentReleases} recent />
    </details>}
    {REVIEWER_LIMIT_FIELDS.map(({ key, label, max }) => <label key={key}>
      {label} (1–{max})
      <input type="number" min={1} max={max} step={1} required value={draft[key] ?? snapshot[key]}
        onChange={event => {
          setDraftBases(bases => key in bases ? bases : { ...bases, [key]: snapshot[key] })
          setDraft({ ...draft, [key]: event.target.value })
        }} />
    </label>)}
    <p className="settings-disclaimer settings-grid-wide">
      Meetings and PR reviews share slots across workspaces. With all 12 default slots free, six pairs can run at once.
      More slots can increase memory and CPU use. Lowering a limit keeps existing sessions and reservations.
    </p>
    <p className="settings-disclaimer settings-grid-wide">
      Each configured reviewer needs a slot and, in a meeting, a participant place. Invitations reserve places too.
      The host is excluded. Regular tabs and automation concurrency have separate limits.
    </p>
    {tooLarge.length > 0 && <p className="settings-grid-wide reviewer-settings-error" role="status">
      The meeting limit of {meetingLimit} is too low for {tooLarge.join(', ')}. These lists can still run PR reviews.
    </p>}
    {conflicted && <div className="settings-warning settings-grid-wide" role="alert">
      Reviewer limits changed elsewhere while you were editing. Reload latest before saving.
      {' '}<button type="button" onClick={clearDraft}>Reload latest</button>
    </div>}
    {error && <p className="settings-grid-wide reviewer-settings-error" role="alert">{error}</p>}
    <div className="settings-actions settings-grid-wide">
      <button type="button" disabled={!!error || !Object.keys(patch).length || conflicted} onClick={() => {
        setSaving(true)
        void save(window.copilotDesktopSettings.updatePreferences(patch).then(next => {
          clearDraft()
          return next
        }), 'Reviewer limits saved').finally(() => setSaving(false))
      }}>Save reviewer limits</button>
      {Object.keys(draft).length > 0 && <button type="button" onClick={clearDraft}>Discard changes</button>}
    </div>
  </fieldset>
}

export function TieredReviewEditor({ snapshot, catalogs, save }: { snapshot: DesktopSettingsSnapshot; catalogs: ModelCatalogs; save: Save }): JSX.Element {
  const [scope, setScope] = useState('')
  const [tracked, setTracked] = useState<TrackedDraft<TieredReviewSettings> | null>(null)
  const [saving, setSaving] = useState(false)
  const global = snapshot.tieredReview ?? DEFAULT_TIERED_REVIEW
  const profile = snapshot.profiles.find(profile => !profile.general && profile.id === scope)
  const scopeRemoved = isTieredReviewScopeRemoved(scope, snapshot.profiles)
  const linuxId = profile?.wsl ? profile.id : undefined
  const [linuxModels, setLinuxModels] = useState<ModelCatalogs>({})
  useEffect(() => {
    setLinuxModels({})
    if (!linuxId) return
    let active = true
    for (const cli of ['claude','codex'] as const) {
      void window.copilotDesktopSettings.getModelCatalog(cli, false, linuxId).catch(() => []).then(models => {
        if (active) setLinuxModels(old => ({ ...old, [cli]: models }))
      })
    }
    return () => { active = false }
  }, [linuxId])
  const available = linuxId ? linuxModels : catalogs
  const liveValue = profile?.tieredReview ?? global
  const inheritingScope = Boolean(profile && !profile.tieredReview)
  const draftOptions = { collapseOnEqual: !inheritingScope }
  const reconciled = scopeRemoved ? tracked : reconcileTrackedDraft(tracked, liveValue, saving, sameTieredReviewValue, draftOptions)
  useEffect(() => {
    if (!scopeRemoved && reconciled !== tracked) setTracked(reconciled)
  }, [scopeRemoved, reconciled, tracked])
  const draft = reconciled?.value ?? null
  const conflicted = scopeRemoved || (reconciled?.conflicted === true)
  const current = draft ?? liveValue
  const inherited = Boolean(profile && !profile.tieredReview && !draft)
  const defaults = tierDefaults(current.tier)
  const update = (fields: Partial<TieredReviewSettings>) => {
    const nextValue = { ...current, ...fields }
    setTracked(prev => editTrackedDraft(liveValue, prev, nextValue, saving, sameTieredReviewValue, draftOptions))
  }
  const persist = (value: TieredReviewSettings | null): void => {
    if (scopeRemoved) return
    const targetId = scope ? scope : null
    setSaving(true)
    const operation = window.copilotDesktopSettings.saveTieredReview(targetId, value)
      .then(result => {
        if (value === null) {
          setTracked(null)
        } else {
          const savedProfile = targetId ? result.profiles.find(item => !item.general && item.id === targetId) : undefined
          const savedValue = savedProfile?.tieredReview ?? result.tieredReview ?? DEFAULT_TIERED_REVIEW
          setTracked(prev => finishTrackedDraftSave(prev, value, savedValue, savedValue, sameTieredReviewValue))
        }
        return result
      }, error => {
        setTracked(prev => failTrackedDraftSave(prev, liveValue, sameTieredReviewValue, draftOptions))
        throw error
      })
    void save(operation, 'PR review settings saved')
      .finally(() => setSaving(false))
  }
  const numberField = (label: string, key: 'concurrency' | 'quorum' | 'timeoutMinutes', max: number, fallback: number) => (
    <label>{label}<input type="number" min={1} max={max} step={1} value={current[key] ?? ''} placeholder={String(fallback)}
      onChange={event => update({ [key]: event.target.value === '' ? null : Number(event.target.value) })} /></label>
  )
  return <fieldset className="settings-form-grid" disabled={saving}>
    <legend>Manual PR review</legend>
    <label>Settings for<select value={scopeRemoved ? scope : (profile?.id ?? '')} onChange={event => { setScope(event.target.value); setTracked(null) }}>
      {scopeRemoved && <option value={scope} disabled>Removed workspace</option>}
      <option value="">Desktop default</option>
      {snapshot.profiles.filter(profile => !profile.general).map(profile => <option key={profile.id} value={profile.id}>{profile.name}</option>)}
    </select></label>
    {scopeRemoved && <div className="settings-warning settings-grid-wide" role="alert">
      This workspace was removed. Select another scope or reload latest before saving.
      {' '}<button type="button" onClick={() => { setScope(''); setTracked(null) }}>Reload latest</button>
    </div>}
    {!scopeRemoved && conflicted && <div className="settings-warning settings-grid-wide" role="alert">
      PR review settings changed elsewhere while you were editing. Reload latest before saving.
      {' '}<button type="button" onClick={() => setTracked(null)}>Reload latest</button>
    </div>}
    <label>Review tier<select value={current.tier} onChange={event => update({ tier: event.target.value as ReviewTier })}>
      {REVIEW_TIERS.map(tier => <option key={tier} value={tier}>{REVIEW_TIER_LABEL[tier]}</option>)}
    </select></label>
    {inherited && <p className="settings-grid-wide">This workspace inherits the Desktop default. Save changes here to override it.</p>}
    {current.tier === 'existing' ? <p className="settings-grid-wide">Run the existing review loop on GitHub.</p> : <>
      <p className="settings-grid-wide">Suggested reviewer count is {defaults.seats}. Reviewers independently analyze the same diff. {usesChecker(current.tier) ? 'A checker verifies findings against the pinned source.' : 'Findings are grouped and counted against the quorum.'}</p>
      {numberField('Concurrent reviewers', 'concurrency', snapshot.reviewerListLimit, defaults.seats)}
      {current.tier === 'lite' && numberField('Votes required', 'quorum', snapshot.reviewerListLimit, defaults.quorum)}
      {numberField('Total timeout (minutes)', 'timeoutMinutes', 60, defaults.timeoutMinutes)}
      <div className="settings-grid-wide">
        <ReviewerEditor explicit maxEntries={snapshot.reviewerListLimit} entries={current.reviewers} catalogs={available} minEntries={0} onChange={reviewers => update({ reviewers })} />
        {usesChecker(current.tier) && <ReviewerEditor explicit checker entries={current.checker ? [current.checker] : []}
          catalogs={available} minEntries={0} maxEntries={1} onChange={entries => update({ checker: entries[0] ?? null })} />}
      </div>
    </>}
    <div className="settings-actions settings-grid-wide">
      <button type="button" disabled={!draft || conflicted} onClick={() => { if (draft && !conflicted) persist(draft) }}>Save PR review settings</button>
      {draft && <button type="button" onClick={() => { if (scopeRemoved) setScope(''); setTracked(null) }}>Discard changes</button>}
      {!scopeRemoved && profile?.tieredReview && <button type="button" disabled={conflicted} onClick={() => { setTracked(null); persist(null) }}>Use Desktop default</button>}
    </div>
  </fieldset>
}

function LaunchFields({ settings, modelCatalogs, update, wsl = false }: {
  wsl?: boolean
  settings: LaunchSettings
  modelCatalogs: ModelCatalogs
  update: (changes: WorkspaceChanges) => void
}): JSX.Element {
  const { permissionPreset, defaultResumeMode, launch, otherCli = {}, overriddenFields } = settings
  const [activeCli, setActiveCli] = useState<OtherCli>(OTHER_CLIS[0])
  const nullableNumber = (value: string): number | null => value === '' ? null : Number(value)
  const pin = (field: WorkspaceField, value: ReturnType<typeof workspaceValue>): void => update({ [field]: { value } })
  const scope = (field: WorkspaceField): JSX.Element | null => {
    if (!overriddenFields) return null
    const pinned = overriddenFields.includes(field)
    return <div className="launch-source" data-field={field}>
      <span>{pinned ? 'Workspace override' : 'Desktop default'}</span>
      <button type="button" aria-label={`${pinned ? 'Use Desktop default for' : 'Pin'} ${WORKSPACE_FIELD_LABELS[field]}`}
        onClick={() => pinned ? update({ [field]: 'reset' }) : pin(field, workspaceValue(settings, field))}>
        {pinned ? 'Use Desktop default' : 'Pin here'}
      </button>
    </div>
  }
  const activeDescriptor = AGENT_CLI_SETTINGS[activeCli]
  const activeConfig = otherCli[activeCli] ?? {}
  return <>
    <div className="settings-form-grid">
      <div className="launch-field">
        <label>
          Startup permission
          <select value={permissionPreset} onChange={(event) => pin('permissionPreset', event.target.value)}>
            {PERMISSION_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
        {scope('permissionPreset')}
      </div>
      {!wsl && <div className="launch-field">
        <label>
          Session restoration
          <select value={defaultResumeMode} onChange={(event) => pin('defaultResumeMode', event.target.value)}>
            {RESUME_OPTIONS.map((option) => <option key={option.value} value={option.value}>{option.label}</option>)}
          </select>
        </label>
        {scope('defaultResumeMode')}
      </div>}
      <ModelFields
        label="Initial model"
        scope={key => scope(`launch.${key}`)}
        catalog={modelCatalogs.copilot}
        model={launch.model}
        effort={launch.reasoningEffort === 'default' ? '' : launch.reasoningEffort}
        fallbackEfforts={COPILOT_EFFORTS}
        onChange={(model, effort) => {
          if (model !== launch.model) pin('launch.model', model)
          if ((effort || 'default') !== launch.reasoningEffort) pin('launch.reasoningEffort', effort || 'default')
        }}
      />
      <div className="launch-field">
        <label>
          Custom agent
          <input
            type="text"
            value={launch.agent}
            placeholder="Default agent"
            onChange={(event) => pin('launch.agent', event.target.value)}
          />
        </label>
        {scope('launch.agent')}
      </div>
      <div className="launch-field">
        <label>
          Context window
          <select
            value={launch.contextTier}
            onChange={(event) => pin('launch.contextTier', event.target.value)}
          >
            <option value="default">Default</option>
            <option value="long_context">Long context</option>
          </select>
        </label>
        {scope('launch.contextTier')}
      </div>
      <div className="launch-field">
        <label>
          Initial mode
          <select
            value={launch.mode}
            onChange={(event) => pin('launch.mode', event.target.value)}
          >
            <option value="interactive">Interactive</option>
            <option value="plan">Plan</option>
            <option value="autopilot">Autopilot</option>
            <option value="plan-autopilot">Plan, then autopilot</option>
          </select>
        </label>
        {scope('launch.mode')}
      </div>
      <div className="launch-field">
        <label>
          Autopilot continuation limit
          <input
            type="number"
            min={0}
            max={10000}
            value={launch.maxAutopilotContinues ?? ''}
            placeholder="Unlimited"
            onChange={(event) => pin('launch.maxAutopilotContinues', nullableNumber(event.target.value))}
          />
        </label>
        {scope('launch.maxAutopilotContinues')}
      </div>
      <div className="launch-field">
        <label>
          AI credit limit
          <input
            type="number"
            min={1}
            max={100000}
            value={launch.maxAiCredits ?? ''}
            placeholder="Copilot default"
            onChange={(event) => pin('launch.maxAiCredits', nullableNumber(event.target.value))}
          />
        </label>
        {scope('launch.maxAiCredits')}
      </div>
      <div className="launch-field">
        <label>
          Remote control
          <select
            value={launch.remoteControl}
            onChange={(event) => pin('launch.remoteControl', event.target.value)}
          >
            <option value="inherit">Use Copilot setting</option>
            <option value="enable">Enable</option>
            <option value="disable">Disable</option>
          </select>
        </label>
        {scope('launch.remoteControl')}
      </div>
      <div className="launch-field">
        <label>
          Session export/sync
          <select
            value={launch.remoteExport}
            onChange={(event) => pin('launch.remoteExport', event.target.value)}
          >
            <option value="inherit">Use Copilot setting</option>
            <option value="enable">Enable export</option>
            <option value="disable">Disable export</option>
          </select>
        </label>
        {scope('launch.remoteExport')}
      </div>
    </div>
    {!wsl && <div className="launch-field">
      <label className="settings-row">
        <input
          type="checkbox"
          checked={launch.worktree}
          onChange={(event) => pin('launch.worktree', event.target.checked)}
        />
        New sessions work in an isolated Git worktree by default (each new session can choose)
      </label>
      {scope('launch.worktree')}
    </div>}
    <div className="launch-field">
      <label className="settings-row">
        <input
          type="checkbox"
          checked={launch.screenReader}
          onChange={(event) => pin('launch.screenReader', event.target.checked)}
        />
        Enable Copilot screen-reader optimizations
      </label>
      {scope('launch.screenReader')}
    </div>
    <div className="other-cli-settings">
      <div className="other-cli-heading">
        <strong>Other CLIs</strong>
        <span>Choose how new sessions start. Use CLI settings to omit a launch flag.</span>
      </div>
      <div className="other-cli-tabs" role="tablist" aria-label="CLI">
        {OTHER_CLIS.map((cli) => {
          const configured = Object.keys(otherCli[cli] ?? {}).length > 0
          return (
            <button
              key={cli}
              type="button"
              role="tab"
              aria-selected={activeCli === cli}
              className={`other-cli-tab${activeCli === cli ? ' other-cli-tab-active' : ''}`}
              onClick={() => setActiveCli(cli)}
            >
              {sessionCliLabel(cli)}{configured ? ' •' : ''}
            </button>
          )
        })}
      </div>
      <div className="settings-form-grid">
        {activeDescriptor.selectors.map((selector) => {
          const sandboxBypassed = activeCli === 'codex' && selector.key === 'sandbox' && activeConfig.approval === 'allow-all'
          return (
            <div className="launch-field" key={selector.key}>
              <label>
                {selector.label}
                <select
                  value={activeConfig[selector.key] ?? ''}
                  disabled={sandboxBypassed}
                  title={sandboxBypassed ? 'Bypassed when Approval is set to Allow all' : undefined}
                  onChange={(event) => pin(`otherCli.${activeCli}.${selector.key}` as WorkspaceField, event.target.value || null)}
                >
                  <option value="">{selector.inheritLabel}</option>
                  {selector.levels.map((level) => (
                    <option key={level.value} value={level.value}>{level.label}</option>
                  ))}
                  {activeConfig[selector.key] && !selector.levels.some((level) => level.value === activeConfig[selector.key]) && (
                    <option value={activeConfig[selector.key]}>{activeConfig[selector.key]} (not supported — choose another)</option>
                  )}
                </select>
              </label>
              {scope(`otherCli.${activeCli}.${selector.key}` as WorkspaceField)}
            </div>
          )
        })}
        <ModelFields
          key={activeCli}
          scope={key => scope(`otherCli.${activeCli}.${key}` as WorkspaceField)}
          label={activeCli === 'antigravity' ? 'Model and thinking' : 'Model'}
          catalog={modelCatalogs[activeCli]}
          model={activeConfig.model ?? ''}
          fallbackEfforts={otherCliReasoningEfforts(activeCli)}
          {...(activeCli === 'antigravity' ? {} : { effort: activeConfig.reasoningEffort ?? '' })}
          onChange={(model, effort) => {
            if (model !== (activeConfig.model ?? '')) pin(`otherCli.${activeCli}.model`, model || null)
            if (activeCli !== 'antigravity' && effort !== (activeConfig.reasoningEffort ?? '')) pin(`otherCli.${activeCli}.reasoningEffort`, effort || null)
          }}
        />
      </div>
      {activeDescriptor.permissionNote && <p className="settings-disclaimer">{activeDescriptor.permissionNote}</p>}
    </div>
  </>
}

function displayValue(settings: WorkspaceDefaults, field: WorkspaceField): string {
  const value = workspaceValue(settings, field)
  if (field === 'permissionPreset') return PERMISSION_PRESET_INFO[settings.permissionPreset].label
  if (field === 'defaultResumeMode') return RESUME_OPTIONS.find(option => option.value === value)?.label ?? String(value)
  if (value === null && field.startsWith('launch.')) return 'No limit set'
  if (value === null || value === '' || value === 'inherit') return 'Use CLI settings'
  return typeof value === 'boolean' ? value ? 'On' : 'Off' : String(value)
}

function describeField(field: WorkspaceField, before: WorkspaceDefaults, after: WorkspaceDefaults): string {
  return `${WORKSPACE_FIELD_LABELS[field]} · ${displayValue(before, field)} → ${displayValue(after, field)}`
}

function DefaultsPreview({ snapshot, changes, follow }: {
  snapshot: DesktopSettingsSnapshot
  changes: WorkspaceChanges
  follow: DefaultsEdit['follow']
}): JSX.Element {
  const before = snapshot.workspaceDefaults
  const after = editDefaults(before, changes)
  const changed = changedWorkspaceFields(before, after)
  const affected = snapshot.profiles.flatMap(profile => {
    const fields = changed.filter(field => !profile.overriddenFields?.includes(field))
    const following = follow?.id === profile.id ? follow.fields : []
    if (!fields.length && !following.length) return []
    const copilot = profile.tabs.filter(tab => !tab.cli && !tab.sideChat)
    const usesFallback = copilot.filter(tab => (fields.includes('permissionPreset') && !tab.sessionPermissionPreset)
      || (fields.includes('launch.worktree') && tab.launchWorktree === undefined))
    return [<li key={profile.id}>
      <strong>{profile.name}{profile.general ? ' (General)' : ''}</strong> · {workspaceLabel(profile)}
      {fields.length > 0 && <div>{fields.map(field => WORKSPACE_FIELD_LABELS[field]).join(', ')}</div>}
      {following.length > 0 && <div>Remove overrides for {following.map(field => WORKSPACE_FIELD_LABELS[field]).join(', ')}</div>}
      {profile.tabs.length > 0 && <div>{profile.tabs.length} saved tabs</div>}
      {usesFallback.length > 0 && <div className="settings-warning">Saved tabs using workspace permissions or worktree settings on next start: {usesFallback.map(tab => tab.title).join(', ')}</div>}
    </li>]
  })
  return <div className="defaults-preview" role="region" aria-label="Preview Desktop defaults">
    <strong>Review Desktop defaults</strong>
    <ul>{changed.map(field => <li key={field}>{describeField(field, before, after)}</li>)}</ul>
    {changed.some(field => ACCESS_FIELDS.includes(field)) && <p className="settings-warning">
      Check access before saving. These choices can grant broader permissions, allow unattended work or enable remote access.
    </p>}
    {((after.launch.worktree && changed.includes('launch.worktree')) || (after.launch.agent && changed.includes('launch.agent'))) &&
      <p className="settings-warning">Worktrees require a Git repository. General workspaces may have none. Custom agents must be available in each workspace.</p>}
    <p>Future workspaces inherit these defaults. Running processes stay unchanged. Saved Copilot tabs can pick up launch options such as mode, agent and remote access when restarted or resumed.</p>
    <strong>{affected.length ? 'Affected workspaces' : 'No existing workspaces change'}</strong>
    <ul>{affected}</ul>
  </div>
}

function DesktopDefaultsEditor({ snapshot, modelCatalogs, onSave, refresh }: {
  snapshot: DesktopSettingsSnapshot
  modelCatalogs: ModelCatalogs
  onSave: Save
  refresh: (next: DesktopSettingsSnapshot) => void
}): JSX.Element {
  const [open, setOpen] = useState(!snapshot.profiles.length)
  const [changes, setChanges] = useState<WorkspaceChanges>({})
  const [sourceId, setSourceId] = useState('')
  const [selected, setSelected] = useState<WorkspaceField[]>([])
  const [follow, setFollow] = useState<DefaultsEdit['follow']>()
  const [preview, setPreview] = useState<DesktopSettingsSnapshot | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const sources = snapshot.profiles.filter(profile => !usesDesktopDefaults(profile))
  const source = sources.find(profile => profile.id === sourceId)
  const defaults = editDefaults(snapshot.workspaceDefaults, changes)
  const update = (patch: WorkspaceChanges): void => {
    setChanges(current => ({ ...current, ...patch }))
    setFollow(current => current && { ...current, fields: current.fields.filter(field => !patch[field]) })
    setPreview(null)
    setError('')
  }
  const reset = (): void => {
    setChanges({})
    setSourceId('')
    setFollow(undefined)
    setPreview(null)
    setError('')
  }
  const review = async (): Promise<void> => {
    setSaving(true)
    try {
      const latest = await window.copilotDesktopSettings.get()
      refresh(latest)
      setPreview(latest)
      setError('')
    } catch (e) { setError(errorMessage(e)) }
    finally { setSaving(false) }
  }
  const save = (): void => {
    if (!preview) return
    setSaving(true)
    void onSave(window.copilotDesktopSettings.updateWorkspaceDefaults({
      changes, revision: preview.workspaceRevision, ...(follow?.fields.length ? { follow } : {}),
    }).then(next => { reset(); return next }), 'Desktop defaults saved.', 'Could not save Desktop defaults')
      .finally(() => { setSaving(false); setPreview(null) })
  }
  return <div className="settings-card desktop-defaults">
    <div className="settings-card-heading">
      <strong>Desktop defaults</strong>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>{open ? 'Collapse' : 'Edit defaults'}</button>
    </div>
    <p className="settings-disclaimer">New workspaces use these settings. Existing workspaces follow each field unless you pin it there.</p>
    {open && <fieldset disabled={saving}>
      {sources.length > 0 && <details className="defaults-copy">
        <summary>Copy from workspace</summary>
        <label>Copy saved settings from <select value={sourceId} onChange={event => {
          setSourceId(event.target.value)
          setSelected(WORKSPACE_FIELDS.filter(field => field.endsWith('.model') || field.endsWith('.reasoningEffort')))
        }}>
          <option value="">Select workspace…</option>
          {sources.map(profile => <option key={profile.id} value={profile.id}>{profile.name} · {workspaceLabel(profile)}</option>)}
        </select></label>
        {source && <>
          <div className="settings-form-grid">
            {WORKSPACE_FIELDS.map(field => <label key={field} className="settings-checkbox">
              <input type="checkbox" checked={selected.includes(field)} onChange={event =>
                setSelected(event.target.checked ? [...selected, field] : selected.filter(key => key !== field))} />
              {WORKSPACE_FIELD_LABELS[field]} · {displayValue(source, field)}
            </label>)}
          </div>
          <div className="settings-actions">
            {[false, true].map(unpin => <button key={String(unpin)} type="button" disabled={!selected.length} onClick={() => {
              update(Object.fromEntries(selected.map(field => [field, { value: workspaceValue(source, field) }])))
              setFollow(unpin ? { id: source.id, fields: selected.filter(field => source.overriddenFields?.includes(field)) } : undefined)
              setSourceId('')
            }}>{unpin ? 'Copy and let this workspace follow' : 'Copy selected values'}</button>)}
          </div>
        </>}
      </details>}
      <LaunchFields settings={defaults} modelCatalogs={modelCatalogs} update={update} />
      {error && <p role="alert" className="settings-warning">{error}</p>}
      {preview && <DefaultsPreview snapshot={preview} changes={changes} follow={follow} />}
      <div className="settings-actions">
        {preview ? <button type="button" onClick={save}>Save Desktop defaults</button>
          : <button type="button" disabled={!changedWorkspaceFields(defaults, snapshot.workspaceDefaults).length && !follow?.fields.length}
            onClick={() => void review()}>Preview changes</button>}
        <button type="button" onClick={reset}>Discard changes</button>
      </div>
    </fieldset>}
  </div>
}

function VerificationDepth({ mode, inherited, disabled, onChange }: {
  mode: PrVerificationMode | null
  inherited?: PrVerificationMode
  disabled?: boolean
  onChange: (mode: PrVerificationMode | null) => void
}): JSX.Element {
  return <div className="settings-form-grid">
    <label>PR verification depth
      <select value={mode ?? ''} disabled={disabled} onChange={event => onChange((event.target.value || null) as PrVerificationMode | null)}>
        {inherited && <option value="">Use Desktop default ({PR_VERIFICATION_LABELS[inherited]})</option>}
        {Object.entries(PR_VERIFICATION_LABELS).map(([id, label]) =>
          <option key={id} value={id}>{label} Review{id === 'verified' ? ' (recommended)' : ''}</option>)}
      </select>
    </label>
    <p className="settings-disclaimer settings-grid-wide">
      Quick checks the diff and callers. Verified adds temporary tests on the base and PR revisions.
      Deep can also run the app and integration tests. New reviews keep required checks and existing permissions.
      Unrestricted reviewers can run code as you.
    </p>
  </div>
}

function WslHistorySettings({ value, change, saving }: {
  value: WslHistoryModel
  change: (value: WslHistoryModel) => void
  saving: boolean
}): JSX.Element {
  const disabled = useDisabledClis().includes('copilot')
  const enabled = value.title || value.summary
  return <div className="other-cli-settings wsl-history-settings">
    <div className="other-cli-heading">
      <strong>Session history</strong>
      <span>Use Linux Copilot for this workspace. Automatic names always stay offline.</span>
    </div>
    <p className="settings-disclaimer">
      Both options send short conversation excerpts from Copilot, Claude Code, Codex and Antigravity to GitHub Copilot.
      The selected Linux account may use quota even if you cancel. Offline results remain available if the model fails.
    </p>
    {disabled && <p className="settings-warning">Copilot is disabled. All names and previews will stay offline.</p>}
    <label className="settings-row">
      <input type="checkbox" disabled={saving} checked={value.title} onChange={e => change({ ...value, title: e.target.checked })} />
      Use Linux Copilot for Rename from chat history
    </label>
    <label className="settings-row">
      <input type="checkbox" disabled={saving} checked={value.summary} onChange={e => change({ ...value, summary: e.target.checked })} />
      Use Linux Copilot for close previews
    </label>
    {enabled && <>
      <div className="settings-form-grid">
        <label>Linux sign-in
          <select disabled={saving} value={value.auth} onChange={e => change({ ...value, auth: e.target.value === 'gh-cli' ? 'gh-cli' : 'copilot' })}>
            <option value="copilot">Copilot CLI</option>
            <option value="gh-cli">GitHub CLI (gh)</option>
          </select>
        </label>
        <label>GitHub host
          <input disabled={saving} value={value.host} onChange={e => change({ ...value, host: e.target.value.trim() })} />
        </label>
        <label>GitHub username
          <input disabled={saving} value={value.login} maxLength={100} onChange={e => change({ ...value, login: e.target.value.trim() })} />
        </label>
        <label>Copilot model ID
          <input disabled={saving} value={value.model} maxLength={200} onChange={e => change({ ...value, model: e.target.value.trim() })} />
        </label>
      </div>
      <p className="settings-disclaimer">
        Enter <code>auto</code> to let GitHub Copilot choose the underlying model, or specify a model ID.
        Desktop checks your Linux sign-in and account before sending excerpts.
      </p>
      {!validHistoryModel(value) && <p className="reviewer-settings-error" role="alert">
        Enter a GitHub username, github.com or a host ending in .ghe.com, and a model ID.
      </p>}
    </>}
  </div>
}

export function WorkspaceProfileEditor({
  profile,
  active,
  defaults,
  defaultReviewers,
  reviewerListLimit,
  defaultVerification,
  modelCatalogs,
  onSave,
}: {
  profile: WorkspaceProfile
  active: boolean
  defaults: WorkspaceDefaults
  defaultReviewers: readonly ReviewerEntry[]
  reviewerListLimit: number
  defaultVerification: PrVerificationMode
  modelCatalogs: ModelCatalogs
  onSave: Save
}): JSX.Element {
  const [saving, setSaving] = useState(false)
  const [nameDraft, setNameDraft] = useState<string | undefined>(undefined)
  const [changes, setChanges] = useState<WorkspaceChanges>({})
  const [modeDraft, setModeDraft] = useState<boolean>()
  const [reviewerOverrideDraft, setReviewerOverrideDraft] = useState<boolean | undefined>(undefined)
  const [verification, setVerification] = useState<PrVerificationMode | null>()
  const [historyEdit, setHistoryEdit] = useState<WslHistoryModel>()
  const [ownReviewersDraft, setOwnReviewersDraft] = useState<ReviewerEntry[] | undefined>(undefined)
  const [draftBases, setDraftBases] = useState<WorkspaceProfileDraftBases>({})

  const liveOwnReviewers = (() => {
    const own = profile.reviewerOverride ? profile.reviewerEntries ?? [] : profile.inactiveReviewerEntries
    return own ? [...own] : null
  })()
  const name = nameDraft ?? profile.name
  const reviewerOverride = reviewerOverrideDraft ?? (profile.reviewerOverride === true)
  const ownReviewers = ownReviewersDraft !== undefined ? ownReviewersDraft : liveOwnReviewers
  const follow = modeDraft ?? usesDesktopDefaults(profile)
  const settings = workspaceDraft(defaults, profile, changes, follow)
  const switching = follow !== usesDesktopDefaults(profile)
  const changed = switching ? changedWorkspaceFields(profile, settings) : []
  const firstUse = usesDesktopDefaults(profile) && !profile.inactiveLaunchPins
  const { permissionPreset, defaultResumeMode, launch, otherCli = {}, overriddenFields } = settings
  const history = historyEdit ?? profile.wslHistoryModel ?? {
    location: profile.wsl ? wslKey(profile.wsl) : '', title: false, summary: false,
    auth: 'copilot' as const, login: '', host: 'github.com', model: '',
  }
  const useHistory = history.title || history.summary

  const liveSlice = workspaceProfileEditableSlice(profile)
  const dirty = nameDraft !== undefined
    || modeDraft !== undefined
    || Object.keys(changes).length > 0
    || reviewerOverrideDraft !== undefined
    || ownReviewersDraft !== undefined
    || verification !== undefined
    || historyEdit !== undefined
  const markDirty = (group: WorkspaceProfileDraftGroup): void => {
    setDraftBases((current) => captureWorkspaceProfileDraftBase(current, liveSlice, group))
  }
  const resetDrafts = (): void => {
    setNameDraft(undefined)
    setModeDraft(undefined)
    setChanges({})
    setReviewerOverrideDraft(undefined)
    setOwnReviewersDraft(undefined)
    setVerification(undefined)
    setHistoryEdit(undefined)
    setDraftBases({})
  }
  useEffect(() => {
    if (!dirty && Object.keys(draftBases).length > 0) setDraftBases({})
  }, [dirty, draftBases])
  const conflicted = !saving && dirty && hasWorkspaceProfileDraftConflict(draftBases, liveSlice)
  const workspaceModels = reviewerWorkspaceModels(launch, otherCli)
  const effortErrors = profile.wsl ? [] : [
    profileModelEffortError(sessionCliLabel('copilot'), modelCatalogs.copilot, launch, profile.launch),
    ...OTHER_CLIS.map(cli => profileModelEffortError(sessionCliLabel(cli), modelCatalogs[cli], otherCli[cli], profile.otherCli?.[cli])),
  ].filter(Boolean)

  return (
    <div className="settings-card">
      <div className="settings-card-heading">
        <strong>{profile.name}</strong>
        <span>{active ? 'Active' : 'Recent'}</span>
      </div>
      <div className="profile-path">{workspaceLabel(profile)}</div>
      {conflicted && <div className="settings-warning" role="alert">
        Workspace settings changed elsewhere while you were editing. Reload latest before saving.
        {' '}<button type="button" onClick={resetDrafts}>Reload latest</button>
      </div>}
      {profile.wsl && <p className="settings-disclaimer">Sessions use the Linux CLI’s sign-in and settings. Use a custom model ID to override its default.
        To start a session in a new or an existing Git worktree, choose it under Start in when you start the session. The session opens as a tab of this workspace and runs in the worktree.
        Install and sign in to reviewer CLIs in this distribution. Reviewers use private Linux checkouts.
        For pull requests, configure Git and forge access in Linux.</p>}
      <div className="settings-form-grid">
        <label>Profile name
          <input type="text" maxLength={100} value={name} onChange={(event) => {
            markDirty({ kind: 'name' })
            setNameDraft(event.target.value)
          }} />
        </label>
        <div className="workspace-default-toggle">
          <label>
            <input type="checkbox" checked={follow} disabled={saving}
              aria-describedby={`launch-help-${profile.id}`}
              onChange={event => {
                markDirty({ kind: 'mode' })
                setModeDraft(event.target.checked)
              }} />
            Use Desktop defaults for this workspace
          </label>
          <p id={`launch-help-${profile.id}`}>
            {firstUse
              ? follow
                ? 'This workspace follows Desktop defaults. Uncheck to customize launch settings.'
                : 'Saving pins all fields, including permissions, unless you choose “Use Desktop default” for a field.'
              : follow
                ? 'This workspace follows Desktop defaults. Uncheck to restore your saved overrides.'
                : 'Workspace overrides are enabled. Check to use Desktop defaults and keep your saved overrides.'}
            {follow && Object.keys(changes).length > 0 && ' Unsaved launch edits will be discarded on save.'}
          </p>
        </div>
      </div>
      {changed.length > 0 && <div className="defaults-preview" role="status">
        <strong>Launch changes on save</strong>
        <ul>{changed.map(field => <li key={field}>{describeField(field, profile, settings)}</li>)}</ul>
        {changed.some(field => ACCESS_FIELDS.includes(field)) && <p className="settings-warning">
          Review access before saving. These changes can grant broader permissions or enable unattended or remote access.
        </p>}
      </div>}
      {!follow && <LaunchFields settings={settings} wsl={!!profile.wsl}
        modelCatalogs={profile.wsl ? { copilot: [], claude: [], codex: [], antigravity: [] } : modelCatalogs}
        update={patch => {
          markDirty({ kind: 'launchFields', fields: Object.keys(patch) as WorkspaceField[] })
          setChanges(current => ({ ...current, ...patch }))
        }} />}
      {profile.wsl && <WslHistorySettings value={history} saving={saving} change={next => {
        markDirty({ kind: 'wslHistory' })
        setHistoryEdit(next)
      }} />}
      <div className="other-cli-settings">
        <div className="other-cli-heading">
          <strong>Reviewers</strong>
          <span>Hidden reviewers for <code>review-meeting</code> and <code>review-and-fix-pr</code> in this workspace.</span>
        </div>
        {/* The General workspace has no project to review, so neither flow starts hidden reviewers from it. */}
        {profile.general ? (
          <p className="settings-disclaimer reviewer-settings-general">Hidden reviewers start from project workspaces, not from General.</p>
        ) : <>
        <VerificationDepth mode={verification === undefined ? profile.prVerificationMode ?? null : verification}
          inherited={defaultVerification} disabled={saving} onChange={next => {
            markDirty({ kind: 'verification' })
            setVerification(next)
          }} />
        <label className="settings-row">
          <input
            type="checkbox"
            checked={reviewerOverride}
            onChange={(event) => {
              markDirty({ kind: 'reviewers' })
              setReviewerOverrideDraft(event.target.checked)
            }}
          />
          Override the global reviewer list
        </label>
        {!reviewerOverride ? <>
          <p className="settings-disclaimer">
            This workspace uses the global list in Settings → Reviewers.
            {ownReviewers?.length ? ` Its own list (${ownReviewers.length}) is kept for when the override is on again.` : ''}
          </p>
          {defaultReviewers.map(({ id, cli, model, reasoningEffort }, index) => {
            const error = reviewerModelEffortError(model ?? workspaceModels[cli], reasoningEffort, modelCatalogs[cli])
            return error && <p key={id} className="reviewer-settings-error" role="alert">Desktop reviewer {index + 1} ({sessionCliLabel(cli)}). {error}</p>
          })}
        </> : <>
          {!(ownReviewers ?? defaultReviewers).length && <p className="reviewer-settings-error reviewer-settings-empty" role="status">
            No reviewers: hidden reviewers will not start for pull request reviews or review meetings from this workspace. The
            global list is not used while the override is on.
          </p>}
          <ReviewerEditor
            maxEntries={reviewerListLimit}
            entries={ownReviewers ?? defaultReviewers}
            catalogs={modelCatalogs}
            workspaceModels={workspaceModels}
            disabled={saving}
            minEntries={0}
            onChange={(entries) => {
              markDirty({ kind: 'reviewers' })
              setOwnReviewersDraft(entries)
            }}
          />
        </>}
        </>}
      </div>
      {effortErrors.map(error => <p key={error} className="reviewer-settings-error" role="alert">{error}</p>)}
      <div className="settings-actions">
        <button
          type="button"
          disabled={saving || conflicted || effortErrors.length > 0 || (useHistory && !validHistoryModel(history))}
          onClick={() => {
            // Saving the override on makes the shown copy of the global list the workspace's own.
            const savedOwnReviewers = ownReviewers ?? (reviewerOverride ? defaultReviewers.map((entry) => ({ ...entry })) : null)
            const submittedName = name
            const submittedOverride = reviewerOverride
            setSaving(true)
            void onSave(
              window.copilotDesktopSettings.updateWorkspaceProfile(
                profile.id,
                submittedName,
                permissionPreset,
                defaultResumeMode,
                launch,
                Object.keys(otherCli).length > 0 ? otherCli : undefined,
                // Leave reviewer settings alone on workspaces without reviewer controls.
                profile.general ? undefined : savedOwnReviewers ?? undefined,
                profile.general ? undefined : submittedOverride,
                follow ? {} : changes,
                follow,
                verification,
                historyEdit && !useHistory ? null : historyEdit,
              ).then((next) => {
                // Do not discard a draft edit made while the previous save was pending.
                const saved = next.profiles.find(item => item.id === profile.id)
                if (saved) {
                  const savedSlice = workspaceProfileEditableSlice(saved)
                  setNameDraft(current => current === submittedName ? undefined : current)
                  setModeDraft(undefined)
                  setVerification(undefined)
                  setHistoryEdit(undefined)
                  setReviewerOverrideDraft(current => current === submittedOverride ? undefined : current)
                  setOwnReviewersDraft(current => current && savedOwnReviewers && sameReviewerEntryList(current, savedOwnReviewers) ? undefined : current)
                  setChanges(current => {
                    if (follow) return {}
                    const remaining = { ...current }
                    for (const field of WORKSPACE_FIELDS) {
                      if (changes[field] && changes[field] === current[field] && workspaceValue(saved, field) === workspaceValue(settings, field)
                        && saved.overriddenFields?.includes(field) === overriddenFields.includes(field)) delete remaining[field]
                    }
                    return remaining
                  })
                  setDraftBases(current => {
                    let nextBases: WorkspaceProfileDraftBases = {}
                    if (current.name !== undefined) nextBases = captureWorkspaceProfileDraftBase(nextBases, savedSlice, { kind: 'name' })
                    if (current.reviewers !== undefined) nextBases = captureWorkspaceProfileDraftBase(nextBases, savedSlice, { kind: 'reviewers' })
                    if (current.launchFields) {
                      const remainingFields = (Object.keys(current.launchFields) as WorkspaceField[]).filter(
                        field => !changes[field] || workspaceValue(saved, field) !== workspaceValue(settings, field),
                      )
                      if (remainingFields.length > 0) {
                        nextBases = captureWorkspaceProfileDraftBase(nextBases, savedSlice, { kind: 'launchFields', fields: remainingFields })
                      }
                    }
                    return nextBases
                  })
                }
                return next
              }),
              `Saved profile "${submittedName.trim() || profile.name}".`,
              `Could not save profile "${profile.name}"`,
            ).finally(() => setSaving(false))
          }}
        >
          {saving ? 'Saving…' : 'Save profile'}
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={() => {
            if (!window.confirm(`Remove the workspace "${profile.name}" from Copilot CLI Desktop?

Its project folder and files are not changed. Saved SSH connections, terminal preferences and default terminal logs for this workspace will be deleted. Logs in a custom folder are kept. Add the workspace again any time.`)) return
            setSaving(true)
            void onSave(
              window.copilotDesktopSettings.removeWorkspaceProfile(profile.id),
              `Removed workspace "${profile.name}".`,
              `Could not remove workspace "${profile.name}"`,
            ).finally(() => setSaving(false))
          }}
        >
          Remove workspace
        </button>
      </div>
    </div>
  )
}

export function sameProviderConfig(a: CopilotProviderConfig, b: CopilotProviderConfig): boolean {
  return a.type === b.type && a.baseUrl === b.baseUrl && a.model === b.model && a.offline === b.offline
}

export function editProviderDraft(
  saved: CopilotProviderConfig,
  draft: CopilotProviderConfig | null,
  patch: Partial<CopilotProviderConfig>,
  saving = false,
): CopilotProviderConfig | null {
  const next = { ...(draft ?? saved), ...patch }
  return !saving && sameProviderConfig(next, saved) ? null : next
}

export function reconcileProviderAfterSave(
  submitted: CopilotProviderConfig,
  currentDraft: CopilotProviderConfig | null,
  saved: CopilotProviderConfig,
): CopilotProviderConfig | null {
  if (currentDraft === null) return null
  return sameProviderConfig(currentDraft, submitted) || sameProviderConfig(currentDraft, saved) ? null : currentDraft
}

export function ProviderSettings({
  provider,
  onSave,
}: {
  provider: CopilotProviderConfig
  onSave: Save
}): JSX.Element {
  const [saving, setSaving] = useState(false)
  const [tracked, setTracked] = useState<TrackedDraft<CopilotProviderConfig> | null>(null)
  const reconciled = reconcileTrackedDraft(tracked, provider, saving, sameProviderValue)
  useEffect(() => {
    if (reconciled !== tracked) setTracked(reconciled)
  }, [reconciled, tracked])
  const activeDraft = reconciled?.value ?? null
  const value = activeDraft ?? provider
  const custom = value.type !== 'github'
  const conflicted = reconciled?.conflicted === true
  const update = (patch: Partial<CopilotProviderConfig>): void => {
    setTracked((prev) => editTrackedDraft(provider, prev, { ...(prev?.value ?? provider), ...patch }, saving, sameProviderValue))
  }
  const clearDraft = (): void => {
    setTracked(null)
  }
  return (
    <section>
      <h2>Model provider</h2>
      <p>Use GitHub-hosted models or configure an official Copilot CLI BYOK provider.</p>
      {conflicted && (
        <div className="settings-warning" role="alert">
          Model provider changed elsewhere while you were editing. Reload latest before saving.
          {' '}<button type="button" onClick={clearDraft}>Reload latest</button>
        </div>
      )}
      <div className="settings-form-grid">
        <label>
          Provider
          <select
            value={value.type}
            onChange={(event) => update({ type: event.target.value as CopilotProviderConfig['type'] })}
          >
            <option value="github">GitHub Copilot</option>
            <option value="openai">OpenAI-compatible</option>
            <option value="azure">Azure OpenAI</option>
            <option value="anthropic">Anthropic</option>
          </select>
        </label>
        <label>
          Model
          <input
            type="text"
            disabled={!custom}
            value={value.model}
            placeholder="Model or deployment identifier"
            onChange={(event) => update({ model: event.target.value })}
          />
        </label>
        <label className="settings-grid-wide">
          Provider base URL
          <input
            type="url"
            disabled={!custom}
            value={value.baseUrl}
            placeholder="https://api.example.com/v1"
            onChange={(event) => update({ baseUrl: event.target.value })}
          />
        </label>
      </div>
      <label className="settings-row">
        <input
          type="checkbox"
          disabled={!custom}
          checked={value.offline}
          onChange={(event) => update({ offline: event.target.checked })}
        />
        Offline mode (prevent GitHub network access; the configured provider may still be remote)
      </label>
      <div className="settings-actions">
        <button
          type="button"
          disabled={saving || conflicted}
          onClick={() => {
            const submitted = activeDraft ?? provider
            setSaving(true)
            void onSave(
              window.copilotDesktopSettings.updateProvider(submitted).then((next) => {
                setTracked((prev) => finishTrackedDraftSave(prev, submitted, next.provider, next.provider, sameProviderValue))
                return next
              }, (error: unknown) => {
                setTracked((prev) => failTrackedDraftSave(prev, provider, sameProviderValue))
                throw error
              }),
              'Saved model provider. New sessions will use it.',
              'Could not save the model provider',
            ).finally(() => setSaving(false))
          }}
        >
          {saving ? 'Saving…' : 'Save provider'}
        </button>
        {activeDraft !== null && (
          <button type="button" disabled={saving} onClick={clearDraft}>
            Discard changes
          </button>
        )}
      </div>
      <p className="settings-disclaimer">Provider changes apply to new Copilot sessions.</p>
    </section>
  )
}

function LinuxPluginsSettings({ id, location }: { id: string; location: WslLocation }): JSX.Element {
  const [list, setList] = useState<PluginList>()
  const [source, setSource] = useState('')
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [notice, setNotice] = useState('')
  const [error, setError] = useState('')
  const key = wslKey(location)

  async function run(action?: 'install' | CopilotResourceAction) {
    const api = window.copilotDesktopSettings
    setBusy(true)
    setError('')
    setNotice('')
    let changed = false
    try {
      if (action) {
        const value = (action === 'install' ? source : name).trim()
        if (!list) return
        const warning = await api.changeLinuxPlugin(id, key, list.target, action, value)
        if (warning === false) return
        changed = true
        setNotice(warning
          ? 'Copilot CLI finished with a warning. Check the plugin list. If the plugin changed, restart running Linux Copilot sessions. ' + warning
          : 'Plugin change succeeded. Restart running Linux Copilot sessions to load the change.')
      }
      setList(await api.linuxPlugins(id, key))
    } catch (cause) {
      setList(undefined)
      setError((changed ? 'Could not refresh plugins. ' : '') + errorMessage(cause))
    } finally { setBusy(false) }
  }

  return <section>
    <h2>Copilot extensions · {location.name}</h2>
    <p>Linux Copilot CLI · <code>{list?.target ?? 'Refresh to check the installation in this distribution.'}</code></p>
    <button type="button" disabled={busy} onClick={() => void run()}>{busy ? 'Working…' : 'Refresh plugins'}</button>
    {notice && <p role="status">{notice}</p>}
    {error && <p role="alert">{error}</p>}
    {list && <>
      <pre className="resource-output">{list.output || 'No plugins reported.'}</pre>
      <div className="settings-card">
        <div className="settings-form-grid">
          <label>Plugin source<input value={source} placeholder="owner/repo" onChange={event => setSource(event.target.value)} /></label>
          <button type="button" disabled={busy || !source.trim()} onClick={() => void run('install')}>Install plugin</button>
        </div>
      </div>
      <div className="settings-card">
        <label>Plugin name<input value={name} onChange={event => setName(event.target.value)} /></label>
        <div className="settings-actions">
          <button type="button" disabled={busy || !name.trim()} onClick={() => void run('enable')}>Enable</button>
          <button type="button" disabled={busy || !name.trim()} onClick={() => void run('disable')}>Disable</button>
          <button type="button" disabled={busy || !name.trim()} onClick={() => void run('remove')}>Remove</button>
        </div>
      </div>
    </>}
  </section>
}

function CopilotResourcesSettings({
  snapshot,
  onSaved,
  notify,
}: {
  snapshot: DesktopSettingsSnapshot
  onSaved: (snapshot: DesktopSettingsSnapshot) => void
  notify: Notify
}): JSX.Element {
  const [resourceName, setResourceName] = useState('')
  const [resourceKind, setResourceKind] = useState<CopilotResourceKind>('plugin')
  const [pluginSource, setPluginSource] = useState('')
  const [skillSource, setSkillSource] = useState('')
  const [projectSkill, setProjectSkill] = useState(true)
  const [mcpName, setMcpName] = useState('')
  const [mcpUrl, setMcpUrl] = useState('')
  const [mcpTransport, setMcpTransport] = useState<'http' | 'sse'>('http')
  const run = (operation: Promise<DesktopSettingsSnapshot>, success: string): void => {
    void operation.then((next) => {
      onSaved(next)
      notify(success)
    }).catch((error: unknown) => notify(errorMessage(error), 'error'))
  }
  const mutate = (action: CopilotResourceAction): void => {
    if (action === 'remove' && !window.confirm(`Remove ${resourceKind} "${resourceName}" from Copilot?`)) return
    run(window.copilotDesktopSettings.mutateCopilotResource(action, resourceKind, resourceName), `Resource ${action} completed.`)
  }
  const active = snapshot.profiles.find(profile => profile.id === snapshot.activeProfileId)
  if (active?.wsl) return <LinuxPluginsSettings key={active.id + wslKey(active.wsl)} id={active.id} location={active.wsl} />

  return (
    <section>
      <h2>Copilot extensions</h2>
      <p>Manage plugins discovered for the active workspace, and install skills and MCP servers.</p>
      <div className="settings-actions">
        <button
          type="button"
          disabled={!snapshot.cliVersion || snapshot.resources.status === 'loading'}
          onClick={() => run(window.copilotDesktopSettings.refreshCopilotResources(), 'Copilot resources refreshed.')}
        >
          Refresh resources
        </button>
        <button
          type="button"
          onClick={() => void window.copilotDesktopSettings.openCopilotConfig()
            .catch((error: unknown) => notify(errorMessage(error), 'error'))}
        >
          Open Copilot config folder
        </button>
      </div>
      <p>{snapshot.resources.message}</p>
      {snapshot.resources.output && <pre className="resource-output">{snapshot.resources.output}</pre>}

      <div className="settings-card">
        <strong>Enable, disable, or remove</strong>
        <div className="settings-form-grid">
          <label>
            Resource kind
            <select value={resourceKind} onChange={(event) => setResourceKind(event.target.value as CopilotResourceKind)}>
              <option value="plugin">Plugin</option>
              <option value="mcp">MCP server</option>
              <option value="skill">Skill</option>
            </select>
          </label>
          <label>
            Name
            <input type="text" value={resourceName} onChange={(event) => setResourceName(event.target.value)} />
          </label>
        </div>
        <div className="settings-actions">
          <button type="button" disabled={!resourceName} onClick={() => mutate('enable')}>Enable</button>
          <button type="button" disabled={!resourceName} onClick={() => mutate('disable')}>Disable</button>
          <button type="button" disabled={!resourceName} onClick={() => mutate('remove')}>Remove</button>
        </div>
      </div>

      <div className="settings-card">
        <strong>Install plugin or skill</strong>
        <div className="settings-form-grid">
          <label>
            Plugin source
            <input
              type="text"
              value={pluginSource}
              placeholder="marketplace spec, repository, URL, or local path"
              onChange={(event) => setPluginSource(event.target.value)}
            />
          </label>
          <div className="settings-field-action">
            <button
              type="button"
              disabled={!pluginSource}
              onClick={() => run(window.copilotDesktopSettings.installCopilotPlugin(pluginSource), 'Plugin installed.')}
            >Install plugin</button>
          </div>
          <label>
            Skill source
            <input
              type="text"
              value={skillSource}
              placeholder="directory, SKILL.md file, or HTTPS SKILL.md URL"
              onChange={(event) => setSkillSource(event.target.value)}
            />
          </label>
          <div className="settings-field-action">
            <label className="settings-row">
              <input type="checkbox" checked={projectSkill} onChange={(event) => setProjectSkill(event.target.checked)} />
              Project scope (single-file and HTTPS URL skills only)
            </label>
            <button
              type="button"
              disabled={!skillSource}
              onClick={() => run(window.copilotDesktopSettings.installCopilotSkill(skillSource, projectSkill), 'Skill installed.')}
            >Install skill</button>
          </div>
          <p className="settings-disclaimer">A directory is registered for personal use; Project scope applies to a local SKILL.md file or single HTTPS SKILL.md URL.</p>
        </div>
      </div>

      <div className="settings-card">
        <strong>Add remote MCP server</strong>
        <div className="settings-form-grid">
          <label>
            Server name
            <input type="text" value={mcpName} onChange={(event) => setMcpName(event.target.value)} />
          </label>
          <label>
            Transport
            <select value={mcpTransport} onChange={(event) => setMcpTransport(event.target.value as 'http' | 'sse')}>
              <option value="http">Streamable HTTP</option>
              <option value="sse">Server-sent events</option>
            </select>
          </label>
          <label className="settings-grid-wide">
            URL
            <input type="url" value={mcpUrl} onChange={(event) => setMcpUrl(event.target.value)} />
          </label>
        </div>
        <button
          type="button"
          disabled={!mcpName || !mcpUrl}
          onClick={() => run(window.copilotDesktopSettings.addCopilotMcp(mcpName, mcpUrl, mcpTransport), 'MCP server added.')}
        >Add MCP server</button>
      </div>
      <p className="settings-disclaimer">Custom agents, hooks, and LSP definitions can be supplied by installed plugins or edited in the Copilot configuration folder.</p>
    </section>
  )
}

export function SettingsApp(): JSX.Element | null {
  const [snapshot, setSnapshot] = useState<DesktopSettingsSnapshot | null>(null)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [reviewerDraft, setReviewerDraft] = useState<TrackedDraft<ReviewerEntry[]> | null>(null)
  const [savingClis, setSavingClis] = useState(false)
  const [savingReviewers, setSavingReviewers] = useState(false)
  const [modelCatalogs, setModelCatalogs] = useState<ModelCatalogs>({})
  const [catalogRefresh, setCatalogRefresh] = useState(0)
  const lastCatalogRefresh = useRef(0)
  const providerKey = snapshot ? JSON.stringify([snapshot.provider, snapshot.copilotModelCatalogRevision]) : null
  const [credentialDrafts, setCredentialDrafts] = useState<Record<string, string>>({})
  const [installPending, setInstallPending] = useState(false)
  const [cliMaintenancePending, setCliMaintenancePending] = useState(false)
  const [capabilityCheckPending, setCapabilityCheckPending] = useState(false)
  const [cliAutoUpdatePending, setCliAutoUpdatePending] = useState(false)
  const [notice, setNotice] = useState<{ text: string; kind: NoticeKind } | null>(null)
  const noticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [query, setQuery] = useState('')
  const [visibleSections, setVisibleSections] = useState<Array<{ element: HTMLElement; title: string }>>([])
  const [storageResult, setStorageResult] = useState<LocalStorageResult | 'unavailable' | null>(null)
  const [measuringStorage, setMeasuringStorage] = useState(false)
  const [savingCheckpoints, setSavingCheckpoints] = useState(false)
  const checkpointSavePending = useRef(false)
  const preferenceEdits = useRef(new Map<string, Partial<DesktopSettingsSnapshot>>())
  const snapshotLoaded = useRef(false)
  const latestSettingsRevision = useRef<number | undefined>(undefined)
  const storagePending = useRef(false)
  const storageGeneration = useRef(0)
  const scrollRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const terms = searchTerms(query)

  useLayoutEffect(() => {
    setStorageResult(null)
    return () => { storageGeneration.current++ }
  }, [snapshot?.turnCheckpoints])

  // Filtering reads the rendered text instead of a hand-kept keyword list, so a new
  // setting is findable by its label, help text and option names without extra work.
  useLayoutEffect(() => {
    const content = scrollRef.current
    if (!content) return
    const sections = Array.from(content.querySelectorAll<HTMLElement>(':scope > section'))
    const visible: HTMLElement[] = []
    for (const section of sections) {
      section.hidden = !matchesSearch(searchableText(section), terms)
      if (!section.hidden) visible.push(section)
    }
    highlightMatches(visible, terms)
    setVisibleSections(visible.map((element) => ({
      element,
      title: element.querySelector('h2')?.textContent ?? '',
    })))
  }, [query, snapshot, modelCatalogs, storageResult, measuringStorage, savingCheckpoints])

  async function measureStorage(): Promise<void> {
    if (storagePending.current || checkpointSavePending.current) return
    storagePending.current = true
    setMeasuringStorage(true)
    const generation = storageGeneration.current
    try {
      const result = await window.copilotDesktopSettings.measureLocalStorage()
      if (generation === storageGeneration.current) setStorageResult(result)
    } catch {
      if (generation === storageGeneration.current) setStorageResult('unavailable')
    } finally {
      storagePending.current = false
      if (scrollRef.current) setMeasuringStorage(false)
    }
  }

  useEffect(() => {
    if (providerKey === null) return
    const reload = lastCatalogRefresh.current !== catalogRefresh
    lastCatalogRefresh.current = catalogRefresh
    setModelCatalogs({})
    let active = true
    for (const cli of SESSION_CLIS) {
      void window.copilotDesktopSettings.getModelCatalog(cli, reload)
        .catch(() => [])
        .then((catalog) => {
          if (active) setModelCatalogs((current) => ({ ...current, [cli]: catalog }))
        })
    }
    return () => { active = false }
  }, [catalogRefresh, providerKey])

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: 0 })
  }, [query])

  useEffect(() => {
    const focusSearch = (event: KeyboardEvent): void => {
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f') {
        event.preventDefault()
        searchRef.current?.focus()
        searchRef.current?.select()
      }
    }
    window.addEventListener('keydown', focusSearch)
    return () => {
      window.removeEventListener('keydown', focusSearch)
      clearTimeout(noticeTimer.current)
      if ('highlights' in CSS) CSS.highlights.delete(SEARCH_HIGHLIGHT)
    }
  }, [])

  useEffect(() => {
    let active = true
    void window.copilotDesktopSettings.get().then(
      initial => {
        if (!active) return
        snapshotLoaded.current = true
        latestSettingsRevision.current = initial.settingsRevision
        setSnapshot(initial)
      },
      error => { if (active) setLoadError(errorMessage(error)) },
    )
    return () => { active = false }
  }, [loadAttempt])

  useEffect(() => {
    const unsubscribeUpdate = window.copilotDesktopSettings.onUpdateStateChanged((update) => {
      setSnapshot((previous) => (previous ? { ...previous, update } : previous))
    })
    const unsubscribeUsage = window.copilotDesktopSettings.onReviewerUsageChanged(usage => {
      setSnapshot(previous => previous ? { ...previous, ...usage } : previous)
    })
    const unsubscribePreferences = window.copilotDesktopSettings.onPreferencesChanged((preferences) => {
      if (!snapshotLoaded.current) return
      if (!shouldApplySnapshotRevision(latestSettingsRevision.current, preferences.settingsRevision)) return
      if (preferences.settingsRevision !== undefined) latestSettingsRevision.current = preferences.settingsRevision
      for (const key of Object.keys(preferences)) {
        if (key !== 'settingsRevision') preferenceEdits.current.delete(key)
      }
      setSnapshot((previous) => {
        if (!previous) return previous
        if (!shouldApplySnapshotRevision(previous.settingsRevision, preferences.settingsRevision)) return previous
        return {
          ...previous,
          ...preferences,
          settingsRevision: preferences.settingsRevision ?? previous.settingsRevision,
        }
      })
    })
    const unsubscribeSnapshot = window.copilotDesktopSettings.onSnapshotChanged?.((change) => {
      if (!snapshotLoaded.current) return
      if (!shouldApplySnapshotRevision(latestSettingsRevision.current, change.settingsRevision)) return
      if (change.settingsRevision !== undefined) latestSettingsRevision.current = change.settingsRevision
      setSnapshot((previous) => {
        if (!previous) return previous
        if (!shouldApplySnapshotRevision(previous.settingsRevision, change.settingsRevision)) return previous
        if (!('workspaceDefaults' in change)) return { ...previous, ...change }
        const { settingsWarning: _previousWarning, ...rest } = previous
        return {
          ...rest,
          ...change,
          ...(change.settingsWarning ? { settingsWarning: change.settingsWarning } : {}),
        }
      })
    }) ?? (() => {})
    const unsubscribeCopilotState = window.copilotDesktopSettings.onCopilotStateChanged((copilotState) => {
      setSnapshot((previous) => (previous ? { ...previous, ...copilotState } : previous))
    })
    const unsubscribeCodexUpdate = window.copilotDesktopSettings.onCodexUpdateChanged((codexUpdate) => {
      setSnapshot((previous) => previous ? { ...previous, codexUpdate } : previous)
    })
    return () => {
      unsubscribeUpdate()
      unsubscribeUsage()
      unsubscribePreferences()
      unsubscribeSnapshot()
      unsubscribeCopilotState()
      unsubscribeCodexUpdate()
    }
  }, [])

  const reconciledReviewers = snapshot
    ? reconcileTrackedDraft(reviewerDraft, snapshot.reviewerEntries, savingReviewers, sameReviewerEntryList)
    : reviewerDraft
  useEffect(() => {
    if (snapshot && reconciledReviewers !== reviewerDraft) setReviewerDraft(reconciledReviewers)
  }, [snapshot, reconciledReviewers, reviewerDraft])

  if (!snapshot) return <div className="loading-screen">
    {loadError === null ? <p>Loading settings…</p> : <div>
      <p role="alert">Could not load settings. {loadError}</p>
      <button type="button" onClick={() => { setLoadError(null); setLoadAttempt(value => value + 1) }}>Retry</button>
    </div>}
  </div>

  const refresh = (next: DesktopSettingsSnapshot): void => {
    snapshotLoaded.current = true
    latestSettingsRevision.current = next.settingsRevision
    preferenceEdits.current.clear()
    setSnapshot(next)
  }
  // Errors stay up longer than confirmations so there is time to read them.
  const notify: Notify = (text, kind = 'success') => {
    clearTimeout(noticeTimer.current)
    setNotice({ text, kind })
    noticeTimer.current = setTimeout(() => setNotice(null), kind === 'error' ? 10_000 : 3_000)
  }
  const notifyError = (error: unknown, context?: string): void =>
    notify(context ? `${context}: ${errorMessage(error)}` : errorMessage(error), 'error')
  const save: Save = (operation, success, failure = 'Could not save') => operation.then(
    (next) => {
      refresh(next)
      notify(success)
    },
    (error: unknown) => notifyError(error, failure),
  )
  const maintainCli = (operation: 'install' | 'update'): void => {
    setCliMaintenancePending(true)
    notify(operation === 'install' ? 'Installing Copilot CLI…' : 'Updating Copilot CLI…', 'info')
    const request = operation === 'install'
      ? window.copilotDesktopSettings.installCopilot()
      : window.copilotDesktopSettings.updateCopilot()
    void request
      .then(refresh)
      .catch((error: unknown) => notifyError(error))
      .finally(() => setCliMaintenancePending(false))
  }
  const setCopilotAutoUpdate = (enabled: boolean, channel: CopilotUpdateChannel): void => {
    setCliAutoUpdatePending(true)
    void save(
      window.copilotDesktopSettings.setCopilotAutoUpdate(enabled, channel),
      `Copilot CLI automatic updates ${enabled ? `enabled on the ${channel} channel` : 'disabled'}.`,
      'Could not change Copilot CLI automatic updates',
    ).finally(() => setCliAutoUpdatePending(false))
  }
  // Send only the field(s) the user changed. Besides making rapid toggles
  // independent, this prevents an open Settings window from posting an old
  // close behavior over a newer choice remembered by the native close dialog.
  const updatePreference = (
    patch: Partial<Pick<
      DesktopSettingsSnapshot,
      'meetingSeatJoinMinutes' | 'meetingSeatDeliveryMinutes' |
      'prVerificationMode' |
      keyof AutomationSchedule | keyof CliUpdatePreferences | 'closeBehavior' | 'trayEnabled' | 'notifications' | 'automaticUpdateChecks' | 'globalShortcutEnabled' | 'reopenShortcut' | 'browserProfile' | 'browserOverrides' | 'worktreeTimeoutMinutes' | 'gitReadTimeoutSeconds' | 'gitFetchTimeoutSeconds' | 'worktreeCleanup' | 'meetingMaxRounds' | 'meetingRoundTimeoutMinutes' | 'meetingDiscussion' | 'multipleDocuments' | 'maxSessionTabs' | 'conversationOnly' | 'desktopControl' | 'openFilesOutsideWorkspace' | 'turnCheckpoints' | 'reviewerAllowAll' | 'prReviewRoundLimit' | 'prReviewMaxRounds' | 'prReviewerTimeoutMinutes' | 'rereviewOnTargetAdvance' | 'minorFindingDeferral' | 'minorFindingDeferralRounds' | 'showCliUsage'
    >>,
  ): void => {
    const changesCheckpoints = patch.turnCheckpoints !== undefined
    if (changesCheckpoints) {
      if (checkpointSavePending.current) return
      checkpointSavePending.current = true
      storageGeneration.current++
      setStorageResult(null)
      setSavingCheckpoints(true)
    }
    const fields = Object.keys(patch) as (keyof typeof patch)[]
    for (const key of fields) preferenceEdits.current.set(key, patch)
    setSnapshot((previous) => (previous ? { ...previous, ...patch } : previous))
    void window.copilotDesktopSettings
      .updatePreferences(patch)
      .then((next) => {
        if (!scrollRef.current) return
        refresh(next)
        notify('Setting saved.')
      })
      .catch((error: unknown) => {
        if (!scrollRef.current) return
        notifyError(error, changesCheckpoints ? 'Turn checkpoints' : 'Setting not saved')
        // Independent changes can fail together. Restore only fields still
        // owned by this edit, never a later edit or an incoming broadcast.
        const restore = (saved: DesktopSettingsSnapshot, readError?: unknown): void => {
          const owned = fields.filter(key => preferenceEdits.current.get(key) === patch)
          if (!scrollRef.current || !owned.length) return
          for (const key of owned) preferenceEdits.current.delete(key)
          const values = Object.fromEntries(owned.map(key => [key, saved[key]]))
          setSnapshot(current => current && { ...current, ...values })
          if (readError !== undefined) notifyError(readError, 'Setting not saved. Could not reload settings')
        }
        void window.copilotDesktopSettings.get().then(restore, (readError: unknown) => restore(snapshot, readError))
      })
      .finally(() => {
        if (changesCheckpoints) {
          checkpointSavePending.current = false
          if (scrollRef.current) setSavingCheckpoints(false)
        }
      })
  }

  return (
    <DisabledClis.Provider value={snapshot.disabledClis}>
    <div className="settings-app" ref={scrollRef}>
      <header className="settings-search-bar">
        <input
          ref={searchRef}
          type="search"
          className="settings-search"
          value={query}
          placeholder="Search settings"
          aria-label="Search settings"
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Escape' && query) {
              event.preventDefault()
              setQuery('')
            }
          }}
        />
        <nav className="settings-nav" aria-label="Settings sections">
          {visibleSections.map(({ element, title }) => (
            <button key={title} type="button" onClick={() => element.scrollIntoView({ block: 'start' })}>{title}</button>
          ))}
        </nav>
      </header>

      {terms.length > 0 && visibleSections.length === 0 && (
        <p className="settings-search-empty">No settings match "{query.trim()}".</p>
      )}

      <section>
        <h2>Window and startup</h2>
        <label className="settings-row settings-row-select">
          When the main window closes
          <select
            value={snapshot.closeBehavior}
            onChange={(event) => updatePreference({
              closeBehavior: event.target.value as DesktopSettingsSnapshot['closeBehavior'],
            })}
          >
            <option value="ask">Ask every time</option>
            <option value="tray">Minimize to tray</option>
            <option value="quit">Exit the application</option>
          </select>
        </label>
        <label className="settings-row">
          <input
            type="checkbox"
            checked={snapshot.trayEnabled}
            onChange={(event) => updatePreference({ trayEnabled: event.target.checked })}
          />
          Show a tray icon
        </label>
        <label className="settings-row">
          <input
            type="checkbox"
            checked={snapshot.notifications}
            onChange={(event) => updatePreference({ notifications: event.target.checked })}
          />
          Show native notifications (approval needed, session finished/crashed)
        </label>
        <label className="settings-row">
          <input
            type="checkbox"
            checked={snapshot.globalShortcutEnabled}
            onChange={(event) => updatePreference({ globalShortcutEnabled: event.target.checked })}
          />
          Register {snapshot.globalShortcutAccelerator} to show/hide the window
        </label>
        <label className="settings-row">
          Reopen last closed session
          <select value={snapshot.reopenShortcut} onChange={event => {
            const key = event.target.value
            if (key === 't' || key === 'j' || key === 'off') updatePreference({ reopenShortcut: key })
          }}>
            <option value="t">{isMac ? 'Cmd' : 'Ctrl'}+Shift+T</option>
            <option value="j">{isMac ? 'Cmd' : 'Ctrl'}+Shift+J</option>
            <option value="off">Off</option>
          </select>
        </label>
        <label className="settings-row">
          <input
            type="checkbox"
            checked={snapshot.launchAtLogin}
            disabled={!snapshot.launchAtLoginAvailable}
            onChange={(event) => {
              const enabled = event.target.checked
              void save(
                window.copilotDesktopSettings.setLaunchAtLogin(enabled),
                enabled ? 'Copilot CLI Desktop will launch at sign-in.' : 'Launch at sign-in turned off.',
                'Could not change launch at sign-in',
              )
            }}
          />
          Launch at sign-in{!snapshot.launchAtLoginAvailable ? ' (installed builds only)' : ''}
        </label>
        <label className="settings-row settings-row-select">
          Document mode
          <select value={snapshot.multipleDocuments ? 'multiple' : 'single'}
            onChange={event => updatePreference({ multipleDocuments: event.target.value === 'multiple' })}>
            <option value="single">Single document</option>
            <option value="multiple">Multiple documents</option>
          </select>
        </label>
        <p className="settings-disclaimer">Multiple documents opens each session in its own window. Closing a session window keeps the CLI running. Select it in the sidebar to reopen it. Switching to Single document returns sessions to the main window.</p>
        <label className="settings-row settings-row-select">
          Default session view
          <select value={snapshot.conversationOnly ? 'conversation' : 'terminal'}
            onChange={event => updatePreference({ conversationOnly: event.target.value === 'conversation' })}>
            <option value="terminal">Full Terminal</option>
            <option value="conversation">Conversation Only</option>
          </select>
        </label>
        <p className="settings-disclaimer">Conversation Only shows your prompts and the assistant’s replies above the CLI input. Full Terminal appears for interactions or when the conversation is unavailable. Use the session toolbar to override this setting for one tab.</p>
        <label className="settings-row settings-row-number">
          Most session tabs open at once
          <input
            key={snapshot.maxSessionTabs}
            type="number"
            min={1}
            max={MAX_MAX_SESSION_TABS}
            step={1}
            required
            defaultValue={snapshot.maxSessionTabs}
            onBlur={(event) => {
              const input = event.currentTarget
              if (!input.reportValidity()) return
              const tabs = input.valueAsNumber
              if (tabs !== snapshot.maxSessionTabs) updatePreference({ maxSessionTabs: tabs })
            }}
          />
        </label>
        <p className="settings-disclaimer">
          Default 20. Saved and unloaded tabs count too. Lowering it closes nothing: tabs already open stay until you close them.
        </p>
      </section>

      <section>
        <h2>Worktrees</h2>
        <label className="settings-row settings-row-number">
          Worktree timeout (minutes)
          <input
            key={snapshot.worktreeTimeoutMinutes}
            type="number"
            min={1}
            max={MAX_WORKTREE_TIMEOUT_MINUTES}
            step={1}
            required
            defaultValue={snapshot.worktreeTimeoutMinutes}
            onBlur={(event) => {
              const input = event.currentTarget
              if (!input.reportValidity()) return
              const minutes = input.valueAsNumber
              if (minutes !== snapshot.worktreeTimeoutMinutes) updatePreference({ worktreeTimeoutMinutes: minutes })
            }}
          />
        </label>
        <p className="settings-disclaimer">
          Maximum time to create a new Git worktree. Default: 10 minutes. Changes apply to worktree creation started after saving.
        </p>
        <label className="settings-row settings-row-select">
          When a worktree session closes
          <select
            value={snapshot.worktreeCleanup}
            onChange={(event) => updatePreference({
              worktreeCleanup: event.target.value as DesktopSettingsSnapshot['worktreeCleanup'],
            })}
          >
            <option value="safe">Remove the worktree when nothing is lost</option>
            <option value="ask">Ask every time</option>
            <option value="keep">Keep the worktree</option>
          </select>
        </label>
        <p className="settings-disclaimer">
          Applies when you close the session that created a worktree. Existing worktrees are kept.
          In WSL, removal is permanent. Desktop keeps shared checkouts and those with changes, ignored files or unique commits.
          It can delete an unchanged generated branch if another branch contains its commits.
        </p>
        <p className="settings-disclaimer">
          For local worktrees, Desktop can remove a clean checkout and delete its branch if every commit is on another branch.
          Removing a worktree with changes requires confirmation and moves it to the {TRASH_LABEL}.
          Local cleanup includes ignored files such as build output and node_modules.
        </p>
      </section>

      <section>
        <h2>Automation &amp; Review</h2>
        <AutomationScheduleSettings snapshot={snapshot} update={updatePreference} />
        <p className="settings-disclaimer">
          New rule launches use these Git timeouts. Worktree creation uses the timeout in Worktrees.
          Checking all objects in a commit has a separate 60-second limit.
        </p>
        {([
          ['gitReadTimeoutSeconds', 'Git read and worktree list', MAX_GIT_READ_SECONDS, 'Local and WSL checkouts'],
          ['gitFetchTimeoutSeconds', 'Git fetch', MAX_GIT_FETCH_SECONDS, 'Local issue deliveries and investigations only'],
        ] as const).map(([field, label, max, scope]) => <div key={field}>
          <label className="settings-row settings-row-number">
            {label} timeout (seconds)
            <input key={snapshot[field]} type="number" min={1} max={max} step={1} required
              defaultValue={snapshot[field]}
              onBlur={event => {
                const input = event.currentTarget
                if (!input.reportValidity()) {
                  input.value = String(snapshot[field])
                  return
                }
                if (input.valueAsNumber !== snapshot[field]) updatePreference({ [field]: input.valueAsNumber })
              }} />
          </label>
          <p className="settings-disclaimer">{scope}. Enter 1–{max} seconds. Default {DEFAULT_CHECKOUT_TIMEOUTS[field]} seconds.</p>
        </div>)}
        <button type="button" onClick={() => updatePreference(DEFAULT_CHECKOUT_TIMEOUTS)}>Reset Git timeouts</button>

        <h3>Meeting reviewer timeouts</h3>
        <p className="settings-disclaimer">
          For local hidden reviewers and background Session Chat participants. Linux workers in WSL use separate startup and delivery paths.
          Enter 1–{MAX_MEETING_SEAT_MINUTES} whole minutes. Changes apply to new waits, including retries. Active waits keep their deadlines.
        </p>
        {([
          ['meetingSeatJoinMinutes', 'Join', snapshot.meetingSeatJoinOverrideMs, 'COPILOT_DESKTOP_MEETING_SEAT_JOIN_MS',
            'Round 1 waits for each reviewer to join after its session starts. Checkout time is separate.'],
          ['meetingSeatDeliveryMinutes', 'Delivery', snapshot.meetingSeatDeliveryOverrideMs, 'COPILOT_DESKTOP_MEETING_SEAT_DELIVERY_MS',
            'Only for stalled messages to interactive Copilot reviewers. Undelivered messages can extend a round beyond its reply timeout.'],
        ] as const).map(([field, label, override, variable, help]) => {
          const minutes = DEFAULT_MEETING_SEAT_TIMEOUTS[field]
          const effective = meetingSeatTimeoutMs(snapshot[field], override)
          return <div key={field}>
            <div className="settings-row settings-row-number">
              <label htmlFor={field}>{label} timeout (minutes)</label>
              <input id={field} key={snapshot[field]} type="number" min={1} max={MAX_MEETING_SEAT_MINUTES} step={1}
                required disabled={snapshot.settingsReadOnly} defaultValue={snapshot[field]} aria-describedby={field + 'Help'}
                onBlur={event => {
                  const input = event.currentTarget
                  if (!input.checkValidity()) {
                    input.value = String(snapshot[field])
                    return
                  }
                  if (input.valueAsNumber !== snapshot[field]) updatePreference({ [field]: input.valueAsNumber })
                }} />
              <button type="button" id={field + 'Reset'} disabled={snapshot.settingsReadOnly}
                aria-label={`Reset ${label.toLowerCase()} timeout to ${minutes} minutes`}
                // A pointer reset replaces the draft without a blur save. Tabbing to Reset still saves the edit.
                onMouseDown={event => { if (event.button === 0) event.preventDefault() }}
                onClick={() => {
                  const input = document.getElementById(field)
                  if (input instanceof HTMLInputElement) input.value = String(minutes)
                  if (snapshot[field] !== minutes) updatePreference({ [field]: minutes })
                }}>Reset</button>
            </div>
            <div id={field + 'Help'}>
              <small role="status" className={override === 'invalid' ? 'settings-warning' : undefined}>
                <strong>Effective {formatMeetingSeatTimeout(effective)}.</strong>
                {typeof override === 'number' && <> <code>{variable}</code> overrides the saved value.</>}
                {override === 'invalid' && <> <code>{variable}</code> is invalid and ignored. Using the saved value.
                  Enter 1,000–3,600,000 ms for the override.</>}
              </small>
              <p className="settings-disclaimer">{help} Default {minutes} minutes.</p>
            </div>
          </div>
        })}
      </section>

      <section>
        <h2>Advanced schedule limits</h2>
        <ScheduleLimitSettings limits={snapshot.scheduleLimits} save={save} />
      </section>

      <section>
        <h2>Review meetings</h2>
        <label className="settings-row settings-row-number">
          Meeting round limit
          <input
            key={snapshot.meetingMaxRounds}
            type="number"
            min={1}
            max={MAX_MEETING_MAX_ROUNDS}
            step={1}
            required
            defaultValue={snapshot.meetingMaxRounds}
            onBlur={(event) => {
              const input = event.currentTarget
              if (!input.reportValidity()) return
              const rounds = input.valueAsNumber
              if (rounds !== snapshot.meetingMaxRounds) updatePreference({ meetingMaxRounds: rounds })
            }}
          />
        </label>
        <label className="settings-row settings-row-number">
          Meeting round timeout (minutes)
          <input
            key={snapshot.meetingRoundTimeoutMinutes}
            type="number"
            min={1}
            max={MAX_MEETING_ROUND_TIMEOUT_MINUTES}
            step={1}
            required
            defaultValue={snapshot.meetingRoundTimeoutMinutes}
            onBlur={(event) => {
              const input = event.currentTarget
              if (!input.reportValidity()) return
              const minutes = input.valueAsNumber
              if (minutes !== snapshot.meetingRoundTimeoutMinutes) updatePreference({ meetingRoundTimeoutMinutes: minutes })
            }}
          />
        </label>
        <p className="settings-disclaimer">
          A review meeting between sessions pauses after this many rounds and asks whether to go on. Default: 6 rounds. A round
          stops waiting for reviewers who have not replied after the timeout. Default: 10 minutes. Meetings already open keep their
          round limit.
        </p>
        <label className="settings-row">
          <input
            type="checkbox"
            checked={snapshot.meetingDiscussion}
            onChange={(event) => updatePreference({ meetingDiscussion: event.target.checked })}
          />
          Let meeting reviewers answer each other before the host replies
        </label>
        <p className="settings-disclaimer">
          With two or more reviewers, each one reads the others' replies to a round and answers them in one more turn; the host
          then gets the reviews and that discussion together. It costs one more turn per reviewer per round. Votes are not
          discussed. Off by default.
        </p>
      </section>

      <section>
        <h2>Reviewers</h2>
        <ReviewerCapacitySettings snapshot={snapshot} save={save} />
        <VerificationDepth mode={snapshot.prVerificationMode} onChange={mode => { if (mode) updatePreference({ prVerificationMode: mode }) }} />
        <TieredReviewEditor snapshot={snapshot} catalogs={modelCatalogs} save={save} />
        <p className="settings-disclaimer">Default reviewer list for meetings and pull requests. A workspace can set its own list.</p>
        {(() => {
          const reviewerConflicted = reconciledReviewers?.conflicted === true
          return <>
            {reviewerConflicted && <div className="settings-warning" role="alert">
              Default reviewers changed elsewhere while you were editing. Reload latest before saving.
              {' '}<button type="button" onClick={() => setReviewerDraft(null)}>Reload latest</button>
            </div>}
            <ReviewerEditor
              maxEntries={snapshot.reviewerListLimit}
              entries={reconciledReviewers?.value ?? snapshot.reviewerEntries}
              catalogs={modelCatalogs}
              disabled={savingReviewers}
              onChange={(entries) => setReviewerDraft((prev) => editTrackedDraft(snapshot.reviewerEntries, prev, entries, savingReviewers, sameReviewerEntryList))}
            />
            {reconciledReviewers && <div className="settings-actions">
              <button type="button" disabled={savingReviewers || reviewerConflicted} onClick={() => {
                const submitted = reconciledReviewers.value
                setSavingReviewers(true)
                void window.copilotDesktopSettings.updatePreferences({ reviewerEntries: submitted }).then((next) => {
                  refresh(next)
                  setReviewerDraft((prev) => finishTrackedDraftSave(prev, submitted, next.reviewerEntries, next.reviewerEntries, sameReviewerEntryList))
                  notify('Reviewers saved.')
                }).catch((error: unknown) => {
                  setReviewerDraft((prev) => failTrackedDraftSave(prev, snapshot.reviewerEntries, sameReviewerEntryList))
                  notifyError(error, 'Reviewers not saved')
                }).finally(() => setSavingReviewers(false))
              }}>Save reviewers</button>
              <button type="button" disabled={savingReviewers} onClick={() => setReviewerDraft(null)}>Cancel</button>
            </div>}
          </>
        })()}
        <label className="settings-row">
          <input
            type="checkbox"
            checked={snapshot.reviewerAllowAll}
            onChange={(event) => updatePreference({ reviewerAllowAll: event.target.checked })}
          />
          Allow all permissions in hidden reviewer sessions
        </label>
        <p className="settings-disclaimer">
          For pull requests, each reviewer runs <code>review-pr</code> in an isolated detached Git worktree and
          posts its comments and approvals directly onto the pull request. Keeping &ldquo;Allow all permissions&rdquo; enabled
          launches hidden reviewers with <code>--allow-all</code> (Copilot CLI), <code>--dangerously-skip-permissions</code>{' '}
          (Claude Code and Antigravity CLI), and <code>--dangerously-bypass-approvals-and-sandbox</code> (Codex CLI) so background
          reviews do not stall on terminal prompts.
        </p>
        <p className="settings-disclaimer">
          Adding a reviewer gives it the same access to source code and changes as the host, including
          new files shared from any workspace or worktree. Reviews run without additional confirmation.
          Reviewers may send code to their AI providers using your accounts.
        </p>
        <div className="settings-row">
          <button
            type="button"
            onClick={() =>
              void window.copilotDesktopSettings.clearMeetingPermissions()
                .then(() => {
                  notify('Forgot saved meeting permissions.')
                }, (error: unknown) => notifyError(error, 'Could not forget saved meeting permissions'))
            }
          >
            Forget saved meeting permissions
          </button>
        </div>
        <p className="settings-disclaimer">
          Clears saved permissions for manual meetings. Configured reviewers and active meetings keep their access.
        </p>
        <div className="settings-row settings-deferral-row">
          <label className="settings-row-label">
            <input
              type="checkbox"
              checked={snapshot.prReviewRoundLimit}
              onChange={(event) => updatePreference({ prReviewRoundLimit: event.target.checked })}
            />
            Limit pull request reviews to
          </label>
          <input
            key={snapshot.prReviewMaxRounds}
            className="settings-inline-number"
            type="number"
            aria-label="Maximum pull request review rounds"
            min={MIN_PR_REVIEW_ROUNDS}
            max={MAX_PR_REVIEW_ROUNDS}
            step={1}
            required
            disabled={!snapshot.prReviewRoundLimit}
            defaultValue={snapshot.prReviewMaxRounds}
            onBlur={(event) => {
              const input = event.currentTarget
              if (!input.reportValidity()) return
              const rounds = input.valueAsNumber
              if (rounds !== snapshot.prReviewMaxRounds) updatePreference({ prReviewMaxRounds: rounds })
            }}
          />
          <span>rounds</span>
        </div>
        <p className="settings-disclaimer">
          Each run allows 9 rounds by default. At the limit, the author records outstanding findings on the PR.
          Fixing a verified blocker starts one fresh run (up to 18 rounds total by default).
          If blockers remain at the second limit, the PR stays open. Changes apply to new runs.
        </p>
        <label className="settings-row settings-row-number">
          PR reviewer timeout (minutes)
          <input
            key={snapshot.prReviewerTimeoutMinutes}
            type="number"
            min={1}
            max={MAX_PR_REVIEWER_TIMEOUT_MINUTES}
            step={1}
            required
            defaultValue={snapshot.prReviewerTimeoutMinutes}
            onBlur={(event) => {
              const input = event.currentTarget
              if (!input.reportValidity()) return
              const minutes = input.valueAsNumber
              if (minutes !== snapshot.prReviewerTimeoutMinutes) updatePreference({ prReviewerTimeoutMinutes: minutes })
            }}
          />
        </label>
        <p className="settings-disclaimer">
          Each PR reviewer gets this much time per round (default {DEFAULT_PR_REVIEWER_TIMEOUT_MINUTES} minutes).
          Changes apply to new rounds and retries. Meeting rounds have a separate timeout.
          {snapshot.prReviewerTimeoutOverrideMs !== null && <>
            {' '}COPILOT_DESKTOP_REVIEWER_TIMEOUT_MS currently overrides this setting with {snapshot.prReviewerTimeoutOverrideMs} ms.
          </>}
        </p>
        <label className="settings-row">
          <input
            type="checkbox"
            checked={snapshot.rereviewOnTargetAdvance}
            onChange={(event) => updatePreference({ rereviewOnTargetAdvance: event.target.checked })}
          />
          Require re-review when the target branch advances without conflicts
        </label>
        <p className="settings-disclaimer">
          Off by default: a completed review is kept when only the target branch moved forward and the pull request still
          merges cleanly. The new target commits are not reviewed again. New commits, conflicts, a changed target branch or
          rewritten history always need a fresh review. Applies to running reviews at their next check.
        </p>
        {/* Only the checkbox and its text are its label: a click by the round field must not toggle the setting. */}
        <div className="settings-row settings-deferral-row">
          <label className="settings-row-label">
            <input
              type="checkbox"
              checked={snapshot.minorFindingDeferral}
              onChange={(event) => updatePreference({ minorFindingDeferral: event.target.checked })}
            />
            Allow minor findings to be deferred after
          </label>
          <input
            key={snapshot.minorFindingDeferralRounds}
            className="settings-inline-number"
            type="number"
            aria-label="Rounds before minor findings may be deferred"
            min={MIN_MINOR_DEFERRAL_ROUNDS}
            max={MAX_MINOR_DEFERRAL_ROUNDS}
            step={1}
            required
            disabled={!snapshot.minorFindingDeferral}
            defaultValue={snapshot.minorFindingDeferralRounds}
            onBlur={(event) => {
              const input = event.currentTarget
              if (!input.reportValidity()) return
              const rounds = input.valueAsNumber
              if (rounds !== snapshot.minorFindingDeferralRounds) updatePreference({ minorFindingDeferralRounds: rounds })
            }}
          />
          <span>rounds</span>
        </div>
        <p className="settings-disclaimer">
          Off by default. When on, from that review round of a pull request review or a review meeting, reviewers may record
          minor points (cosmetic, naming, readability, small cleanups) as follow-ups instead of holding the review open for
          them. Follow-ups stay visible in the approval or the meeting record. Anything with a correctness, security, data or
          test impact, anything blocking, and anything of uncertain severity is still handled as usual, and reaching the round
          never approves a pull request or closes a meeting by itself. The close vote right after a meeting's last allowed
          round can still go out once deferral applies.
        </p>
      </section>

      <section>
        <h2>Desktop control</h2>
        <label className="settings-row">
          <input
            type="checkbox"
            checked={snapshot.desktopControl}
            disabled={!isWindows && !isLinux}
            onChange={(event) => updatePreference({ desktopControl: event.target.checked })}
          />
          {isLinux ? 'Allow virtual displays for Linux GUI tests' : 'Let sessions request desktop control'}
        </label>
        {isLinux ? <p className="settings-disclaimer">
          Start a separate X11 test display from each new local Copilot session. Apps run through the helper with a
          private home folder. The session can capture that display and send test input, including to password fields.
          Use test data only. Apps still run as your Linux user. Turning this off stops all virtual displays.
        </p> : isWindows ? <p className="settings-disclaimer">
          New Windows and WSL Copilot sessions with shell access ask when they first need desktop access.
          WSL can request application windows only. You can allow one action, allow access for the session,
          or turn it on from the session toolbar. Copilot sees and uses only apps you approve. It can never control this app, terminals,
          File Explorer, Start, sign-in or password windows, or administrator windows, and it never types into password fields.
          A banner shows while it is on, and Ctrl+Alt+Shift+X stops it anywhere. Turning this off turns desktop control off in
          every session. Off by default.
        </p> : <p className="settings-disclaimer">Desktop control is available on Windows and Linux.</p>}
      </section>

      <section>
        <h2>File links</h2>
        <label className="settings-row">
          <input
            type="checkbox"
            checked={snapshot.openFilesOutsideWorkspace}
            onChange={(event) => updatePreference({ openFilesOutsideWorkspace: event.target.checked })}
          />
          Open files outside the workspace
        </label>
        <p className="settings-disclaimer">
          A file path you click in a session terminal, a File tab or the Git panel opens in a File tab only when it is inside
          that workspace or one of its worktrees. Turn this on to open any file on this computer the same way, read only. Turning
          it off again also stops File tabs already showing such files from reading them. Off by default.
        </p>
      </section>

      <section>
        <h2>Turn checkpoints</h2>
        <label className="settings-row">
          <input
            type="checkbox"
            checked={snapshot.turnCheckpoints}
            disabled={savingCheckpoints}
            onChange={(event) => updatePreference({ turnCheckpoints: event.target.checked })}
          />
          Snapshot the working folder at each turn
        </label>
        <p className="settings-disclaimer">
          When you send a prompt in a Copilot session, and again when Copilot finishes, the files in its Git repository are
          snapshotted so you can compare them in Git → Turns. Desktop keeps snapshots outside your repository, in
          its app data or in your Linux home for WSL sessions. Local storage totals exclude Linux snapshots.
          Ignored untracked files, links, files over 25 MB and submodules are left out. Old snapshots expire automatically.
          Turning this off deletes snapshots and may start WSL distributions. Cleanup can wait until the original
          Linux user and home folder are available again. On by default.
        </p>
      </section>

      <LocalStorageSettings result={storageResult} measuring={measuringStorage} savingCheckpoints={savingCheckpoints} measure={() => void measureStorage()} />

      <section>
        <h2>Project browsers</h2>
        <label className="settings-row settings-row-select">
          Cookies, logins and site storage
          <select
            value={snapshot.browserProfile}
            onChange={(event) => updatePreference({
              browserProfile: event.target.value as DesktopSettingsSnapshot['browserProfile'],
            })}
          >
            <option value="separate">Separate for each project</option>
            <option value="shared">Shared by all projects, like Chrome</option>
          </select>
        </label>
        <p className="settings-disclaimer">
          Separate gives each project its own cookies and site storage. Closing tabs or CLI sessions keeps your logins.
          Removing a workspace forgets its private browser profile, so adding it again starts with fresh logins; its
          cookies and site storage are deleted at the next app start, or later while a settings recovery is pending.
          Shared uses one profile across projects. Open browsers keep their profile until all their project's pages close or the app restarts.
          History, site permissions and zoom are shared either way.
        </p>
        <label className="settings-row settings-row-select">
          Default Local Overrides for new project browsers
          <select
            value={snapshot.browserOverrides}
            onChange={(event) => updatePreference({
              browserOverrides: event.target.value as DesktopSettingsSnapshot['browserOverrides'],
            })}
          >
            <option value="shared">Shared settings</option>
            <option value="private">Separate for each project</option>
          </select>
        </label>
        <p className="settings-disclaimer">
          Each project remembers its Local Overrides choice in Browser settings. Private keeps that project's DevTools
          settings and folders separate. Shared uses common defaults. Changes to a project's choice apply after all its
          browser tabs close and a new Browser opens. With shared cookies, the overrides switch is also shared.
        </p>
        <div className="settings-actions">
          <button
            type="button"
            onClick={() => {
              if (!window.confirm('Sign every project out of the shared browser profile and remove its cookies, site storage and cache?')) return
              void window.copilotDesktopSettings.clearSharedBrowserData()
                .then(() => notify('Cleared shared browser data.'), (error: unknown) => notifyError(error, 'Could not clear shared browser data'))
            }}
          >
            Clear shared browser data
          </button>
          <button
            type="button"
            onClick={() =>
              void window.copilotDesktopSettings.clearBrowserHistory()
                .then(() => notify('Cleared browsing history.'), (error: unknown) => notifyError(error, 'Could not clear browsing history'))
            }
          >
            Clear browsing history
          </button>
        </div>
      </section>

      <section>
        <h2>Workspace profiles</h2>
        {snapshot.profiles.length === 0 && <p>No workspaces yet. Choose one from the main window.</p>}
        {snapshot.settingsWarning && <p className="settings-warning" role="alert">{snapshot.settingsWarning}</p>}
        {!snapshot.settingsReadOnly && <DesktopDefaultsEditor snapshot={snapshot} modelCatalogs={modelCatalogs} onSave={save} refresh={refresh} />}
        <div className="settings-actions">
          <button type="button" disabled={SESSION_CLIS.some((cli) => !modelCatalogs[cli])} onClick={() => setCatalogRefresh((current) => current + 1)}>Refresh models</button>
        </div>
        {snapshot.profiles.map((profile) => snapshot.settingsReadOnly ? (
          <div key={profile.id} className="settings-card">
            <strong>{profile.name} · Saved launch settings</strong>
            <div className="profile-path">{workspaceLabel(profile)}</div>
            <dl className="settings-definition-list">
              {WORKSPACE_FIELDS.map(field => <div key={field}>
                <dt>{WORKSPACE_FIELD_LABELS[field]}</dt><dd>{displayValue(profile, field)}</dd>
              </div>)}
            </dl>
          </div>
        ) : (
          <WorkspaceProfileEditor
            key={profile.id}
            profile={profile}
            defaults={snapshot.workspaceDefaults}
            active={profile.id === snapshot.activeProfileId}
            defaultReviewers={snapshot.reviewerEntries}
            reviewerListLimit={snapshot.reviewerListLimit}
            defaultVerification={snapshot.prVerificationMode}
            modelCatalogs={modelCatalogs}
            onSave={save}
          />
        ))}
      </section>

      <section>
        <h2>Access status</h2>
        <dl className="settings-definition-list">
          <div><dt>Configured startup permission</dt><dd>{snapshot.access.permissionLabel} ({snapshot.access.permissionSource})</dd></div>
          <div><dt>{isWindows ? 'Windows process' : 'Desktop process'}</dt><dd>{snapshot.access.elevation === 'administrator' ? 'Administrator' : snapshot.access.elevation === 'standard-user' ? 'Standard user' : 'Unknown'}</dd></div>
        </dl>
        {snapshot.access.warning && <p className="settings-warning">{snapshot.access.warning}</p>}
        <p className="settings-disclaimer">This setting is the startup default for newly created sessions. Existing sessions keep their own launch restrictions and Copilot approval mode across Restart and app restoration. It cannot remove rights already held by this Windows account — e.g. if the desktop app itself is running elevated, its Copilot sessions inherit administrator rights regardless of this preset.</p>
      </section>

      <ProviderSettings provider={snapshot.provider} onSave={save} />
      <UsageSettings
        showCliUsage={snapshot.showCliUsage}
        onToggleCliUsage={(enabled) => updatePreference({ showCliUsage: enabled })}
      />
      {/* Migration moves a setup between Windows computers only. */}
      {isWindows && <MigrationSettings onSaved={refresh} profiles={snapshot.profiles} readOnly={snapshot.settingsReadOnly} />}

      <CopilotResourcesSettings snapshot={snapshot} onSaved={refresh} notify={notify} />

      <section>
        <h2>Protected credential vault</h2>
        <p>
          Values are encrypted with {isWindows ? 'Windows DPAPI' : isMac ? 'the macOS Keychain' : 'your keyring (libsecret or KWallet)'} via Electron <code>safeStorage</code> and injected only into
          spawned <code>copilot</code> sessions — never returned to any renderer. If protected storage is
          unavailable, saving is refused rather than falling back to plaintext.
        </p>
        {!snapshot.credentials?.available && <p className="settings-warning">Protected storage is unavailable in this session.</p>}
        {snapshot.credentials?.entries.map((entry) => (
          <div key={entry.name} className="credential-row">
            <label>{CREDENTIAL_LABELS[entry.name]}</label>
            <div className="credential-status">
              {entry.configured ? `Configured (${entry.source})` : 'Not configured'}
            </div>
            <input
              type="password"
              placeholder="Enter a new value"
              value={credentialDrafts[entry.name] ?? ''}
              onChange={(event) => setCredentialDrafts((prev) => ({ ...prev, [entry.name]: event.target.value }))}
            />
            <button
              type="button"
              disabled={!snapshot.credentials?.available || !credentialDrafts[entry.name]}
              onClick={() =>
                void window.copilotDesktopSettings.saveCredential(entry.name, credentialDrafts[entry.name] ?? '').then((next) => {
                  refresh(next)
                  setCredentialDrafts((prev) => ({ ...prev, [entry.name]: '' }))
                  notify(`Saved ${entry.name}.`)
                }, (error: unknown) => notifyError(error, `Could not save ${entry.name}`))
              }
            >
              Save
            </button>
            <button
              type="button"
              disabled={!entry.configured || entry.source !== 'protected-store'}
              onClick={() => void save(
                window.copilotDesktopSettings.deleteCredential(entry.name),
                `Removed ${entry.name}.`,
                `Could not remove ${entry.name}`,
              )}
            >
              Remove
            </button>
          </div>
        ))}
      </section>

      <section>
        <h2>Enabled CLIs</h2>
        <div className="settings-card">
          <p className="settings-disclaimer">Choose which CLIs can start sessions and reviews across all workspaces.
            Running sessions continue. A disabled reviewer blocks the review until you enable it or change the reviewer list.</p>
          {SESSION_CLIS.map(cli => <label className="settings-row" key={cli}>
            <input type="checkbox" disabled={savingClis} checked={!snapshot.disabledClis.includes(cli)}
              onChange={event => {
                const disabledClis = event.target.checked
                  ? snapshot.disabledClis.filter(item => item !== cli)
                  : [...snapshot.disabledClis, cli]
                setSavingClis(true)
                void save(window.copilotDesktopSettings.updatePreferences({ disabledClis }), 'Enabled CLIs saved.')
                  .finally(() => setSavingClis(false))
              }} />
            {sessionCliLabel(cli)}
          </label>)}
        </div>
      </section>

      <section>
        <h2>CLI updates</h2>
        <div className="settings-card">
          <label className="settings-row">
            <input
              type="checkbox"
              checked={snapshot.cliAutoUpdate.enabled}
              disabled={cliAutoUpdatePending || snapshot.cliAutoUpdate.error !== null}
              onChange={(event) => setCopilotAutoUpdate(event.target.checked, snapshot.cliAutoUpdate.channel)}
            />
            Automatically update Copilot CLI when a session starts
          </label>
          <label>
            Update channel
            <select
              value={snapshot.cliAutoUpdate.channel}
              disabled={cliAutoUpdatePending || snapshot.cliAutoUpdate.error !== null}
              onChange={(event) => setCopilotAutoUpdate(
                snapshot.cliAutoUpdate.enabled,
                event.target.value as CopilotUpdateChannel,
              )}
            >
              <option value="stable">Stable</option>
              <option value="prerelease">Prerelease</option>
            </select>
          </label>
          {snapshot.cliAutoUpdate.error && <p className="settings-warning">{snapshot.cliAutoUpdate.error}</p>}
          <p className="settings-disclaimer">
            Saved in Copilot CLI’s own settings. Existing sessions keep their current CLI and are marked until restarted.
          </p>
        </div>
        <div className="settings-card">
          <label className="settings-row">
            <input type="checkbox" checked={snapshot.allowClaudeAutoUpdate}
              onChange={(event) => updatePreference({ allowClaudeAutoUpdate: event.target.checked })} />
            Allow native automatic updates for Claude Code
          </label>
          <label className="settings-row">
            <input type="checkbox" checked={snapshot.allowAntigravityAutoUpdate}
              onChange={(event) => updatePreference({ allowAntigravityAutoUpdate: event.target.checked })} />
            Allow native automatic updates for Antigravity CLI
          </label>
          <p className="settings-disclaimer">Applies to new Desktop sessions. Package managers and organization settings can control updates.</p>
          {snapshot.nativeCliUpdatesBlocked.length > 0 && <p className="settings-disclaimer">
            Your environment disables native updates for {snapshot.nativeCliUpdatesBlocked.map(sessionCliLabel).join(' and ')}.
          </p>}
        </div>
        <div className="settings-card">
          <label className="settings-row">
            <input type="checkbox" checked={snapshot.autoUpdateCodex}
              onChange={(event) => updatePreference({ autoUpdateCodex: event.target.checked })} />
            Automatically update Codex CLI through npm
          </label>
          <p className="settings-disclaimer">Takes effect when Desktop restarts. It updates the global npm installation Desktop uses. Keep this off if your organization manages CLI updates.</p>
          {snapshot.codexUpdate.message && <p role="status" className={snapshot.codexUpdate.status === 'failed' ? 'settings-warning' : 'settings-disclaimer'}>
            {snapshot.codexUpdate.message}
          </p>}
        </div>
      </section>

      <section>
        <h2>Copilot CLI</h2>
        <p>Detected version: {snapshot.cliVersion ?? 'not installed'}</p>
        <p>{snapshot.cliMaintenance.message}</p>
        {snapshot.cliVersion && (
          <dl className="settings-definition-list">
            <div><dt>Session IDs and names</dt><dd>{snapshot.cliCapabilities.sessionIdentity ? 'Supported' : 'Unavailable'}</dd></div>
            <div><dt>Tool allowlists</dt><dd>{snapshot.cliCapabilities.toolAllowlist ? 'Supported' : 'Unavailable'}</dd></div>
            <div><dt>Launch profiles</dt><dd>{snapshot.cliCapabilities.launchProfiles ? 'Supported' : 'Unavailable'}</dd></div>
            <div><dt>Remote sessions</dt><dd>{snapshot.cliCapabilities.remoteSessions ? 'Supported' : 'Unavailable'}</dd></div>
            <div><dt>Plugins dashboard</dt><dd>{snapshot.cliCapabilities.plugins ? 'Supported' : 'Unavailable'}</dd></div>
            <div><dt>ACP</dt><dd>{snapshot.cliCapabilities.acp ? 'Supported (preview)' : 'Unavailable'}</dd></div>
          </dl>
        )}
        <div className="settings-actions">
          <button
            type="button"
            disabled={cliMaintenancePending || capabilityCheckPending || snapshot.cliMaintenance.status === 'running'}
            onClick={() => maintainCli('install')}
          >
            {snapshot.cliVersion ? 'Repair installation' : 'Install Copilot CLI'}
          </button>
          <button
            type="button"
            disabled={!snapshot.cliVersion || cliMaintenancePending || capabilityCheckPending || snapshot.cliMaintenance.status === 'running'}
            onClick={() => maintainCli('update')}
          >
            Update Copilot CLI
          </button>
          <button
            type="button"
            disabled={!snapshot.cliVersion || cliMaintenancePending || capabilityCheckPending || snapshot.cliMaintenance.status === 'running'}
            onClick={() => {
              setCapabilityCheckPending(true)
              notify('Rechecking Copilot CLI capabilities…', 'info')
              void save(
                window.copilotDesktopSettings.recheckCopilotCapabilities(),
                'Copilot CLI capabilities rechecked.',
                'Could not recheck Copilot CLI capabilities',
              ).finally(() => setCapabilityCheckPending(false))
            }}
          >
            {capabilityCheckPending ? 'Rechecking capabilities…' : 'Recheck capabilities'}
          </button>
        </div>
        <p className="settings-disclaimer">Close active sessions before installing or updating the CLI.</p>
      </section>

      <section>
        <h2>Desktop updates</h2>
        <label className="settings-row">
          <input
            type="checkbox"
            checked={snapshot.automaticUpdateChecks}
            disabled={snapshot.update.status === 'unavailable'}
            onChange={(event) => updatePreference({ automaticUpdateChecks: event.target.checked })}
          />
          Automatically check for and download Desktop updates
        </label>
        <p>Desktop {snapshot.update.currentVersion}{snapshot.update.availableVersion ? ` · Available ${snapshot.update.availableVersion}` : ''}</p>
        <p role="status">{snapshot.update.message}</p>
        {snapshot.update.canInstall && <p className="settings-disclaimer">
          Installing puts local CLI sessions and side chats to sleep across all workspaces.
          Desktop asks before interrupting work or disconnecting remote tabs. Tabs without a saved
          conversation may start fresh. Finish meetings, chats, reviews and automatic tasks first.
          Desktop asks before stopping PowerShell or closing verified idle Bash shells on Linux or WSL.
          Save input, finish jobs and close SSH or unverified terminals when safe. New terminal input cancels the update.
          {snapshot.update.deb && <> Desktop will save the .deb in a new Copilot-CLI-Desktop folder in Downloads.
            Wait for Desktop to quit before approving the installation, then reopen Desktop.
            If no installer opens, use your system package manager to install the saved file.</>}
        </p>}
        {snapshot.update.downloadPercent !== null && <progress max={100} value={snapshot.update.downloadPercent} />}
        <div className="settings-actions">
          <button
            type="button"
            disabled={installPending || !snapshot.update.canCheck}
            onClick={() => void window.copilotDesktopSettings.checkForUpdates()
              .then(refresh, (error: unknown) => notifyError(error, 'Could not check for updates'))}
          >
            Check for updates
          </button>
          <button
            type="button"
            disabled={!snapshot.update.canDownload}
            onClick={() => void window.copilotDesktopSettings.downloadUpdate()
              .then(refresh, (error: unknown) => notifyError(error, 'Could not download the update'))}
          >
            Download
          </button>
          <button
            type="button"
            disabled={installPending || !snapshot.update.canInstall}
            onClick={() => {
              setInstallPending(true)
              void window.copilotDesktopSettings.installUpdate()
                .catch((error: unknown) => notifyError(error, 'Could not install the update'))
                .finally(() => setInstallPending(false))
            }}
          >
            {snapshot.update.deb ? 'Open installer and quit' : 'Restart to update'}
          </button>
          <button type="button" onClick={() => void window.copilotDesktopSettings.openReleases()}>
            View releases
          </button>
          {snapshot.rollbackVersion && (
            <button type="button" onClick={() => void window.copilotDesktopSettings.openRollbackRelease()}>
              Open rollback v{snapshot.rollbackVersion}
            </button>
          )}
        </div>
        {snapshot.rollbackVersion && <p>Previous version: {snapshot.rollbackVersion}</p>}
      </section>

      {notice && (
        <div className={`settings-toast settings-toast-${notice.kind}`} role={notice.kind === 'error' ? 'alert' : 'status'}>
          <span>{notice.text}</span>
          <button type="button" aria-label="Dismiss message" onClick={() => setNotice(null)}>×</button>
        </div>
      )}

      <p className="settings-disclaimer">
        Copilot CLI Desktop is an unofficial, community-built wrapper around the public <code>copilot</code> CLI.
        It is not affiliated with, endorsed by, or supported by GitHub or Microsoft.
      </p>
    </div>
    </DisabledClis.Provider>
  )
}
