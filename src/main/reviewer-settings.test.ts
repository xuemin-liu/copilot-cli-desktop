import assert from 'node:assert/strict'
import test from 'node:test'
import { buildOtherCliLaunchArgs } from './agent-cli-settings.js'
import { queueConfigWrite } from './desktop-config.js'
import {
  desktopReviewerWorkspaces, profileModelEffortError, resolveReviewerEntries, reviewerCatalogClis, reviewerWorkspaceModels, saveWithReviewerCatalogs,
  validateDesktopReviewerModels, validateReviewerEntries, validateReviewerModelOverrides, type ReviewerEntry,
  emptyReviewerOverrideError, setWorkspaceReviewers, validateWorkspaceReviewerEntries, workspaceOwnReviewers, workspaceReviewerList,
  reviewersCheckedOnSave, reviewStartList, validateReviewerOverrides, sameReviewerOverrides,
} from './reviewer-settings.js'
import { buildSessionLaunchArgs, DEFAULT_SESSION_LAUNCH_CONFIG } from './session-launch.js'

test('per-run choices replace saved lists without editing them or inheriting saved seats', async () => {
  const profile = { reviewerOverride: true, reviewerEntries: [], permissionPreset: 'default' as const,
    launch: DEFAULT_SESSION_LAUNCH_CONFIG, otherCli: { codex: { model: 'workspace', reasoningEffort: 'medium' } } }
  const global = [{ id: 'saved', cli: 'claude' as const }]
  const choices = validateReviewerOverrides([{ cli: 'codex', model: ' gpt-6.3-astra ', reasoningEffort: 'high' }, { cli: 'codex' }])
  const list = reviewStartList(profile, global, choices)
  assert.equal(list.source, 'request')
  const seats = await resolveReviewerEntries(list.entries, profile, async () => [])
  assert.deepEqual(seats.map(s => [s.id, s.label]), [
    ['run-1', 'Codex CLI 1 (gpt-6.3-astra, high effort)'], ['run-2', 'Codex CLI 2 (workspace, medium effort)'],
  ])
  assert.ok(sameReviewerOverrides(choices, structuredClone(choices)))
  assert.ok(!sameReviewerOverrides(choices, [...choices].reverse()))
  assert.deepEqual(reviewStartList(profile, global), { source: 'workspace', entries: [] })
  assert.deepEqual(reviewStartList({}, global).entries, global)
  for (const bad of [null, [], true, Array(17).fill({ cli: 'codex' }), ...[
    { id: 'saved' }, { cli: 'unknown' }, { model: ' ' }, { model: '-bad' }, { model: 1 }, { modle: 'oops' },
    { effort: 'high' }, { reasoningEffort: 'bad' }, { cli: 'antigravity', reasoningEffort: 'default' }, { permissionPreset: 'all' },
  ].map(fields => [{ cli: 'claude' }, { cli: 'codex', ...fields }])]) assert.throws(() => validateReviewerOverrides(bad))
})

test('reviewer model and effort resolve together against the reviewed workspace', async () => {
  const workspace = {
    launch: { ...DEFAULT_SESSION_LAUNCH_CONFIG, model: 'copilot-team', reasoningEffort: 'high' as const, worktree: true },
    permissionPreset: 'default' as const,
    otherCli: { codex: { model: 'team', reasoningEffort: 'high', sandbox: 'workspace-write' } },
  }
  const catalog = async () => [
    { id: 'team', label: 'Team', efforts: ['low', 'high'] },
    { id: 'small', label: 'Small', efforts: ['low'] },
    { id: 'auto', label: 'Auto', efforts: [] },
  ]
  const entries: ReviewerEntry[] = [
    { id: 'one', cli: 'codex' },
    { id: 'two', cli: 'codex', model: 'small' },
    { id: 'three', cli: 'codex', reasoningEffort: 'default' },
    { id: 'four', cli: 'codex', model: 'custom', reasoningEffort: 'xhigh' },
    { id: 'five', cli: 'copilot', model: 'auto' },
  ]
  const seats = await resolveReviewerEntries(entries, workspace, catalog)
  workspace.otherCli.codex.model = 'new-default'
  workspace.otherCli.codex.sandbox = 'read-only'
  assert.deepEqual(seats.map((reviewer) => reviewer.id), entries.map((row) => row.id))
  assert.match(seats[1]!.label, /workspace effort unavailable/)
  assert.deepEqual(seats.map((reviewer) => reviewer.cli === 'copilot'
    ? buildSessionLaunchArgs(reviewer.launch, true)
    : buildOtherCliLaunchArgs(reviewer.cli, reviewer.config)), [
    ['--sandbox', 'workspace-write', '--model', 'team', '--config', 'model_reasoning_effort="high"'],
    ['--sandbox', 'workspace-write', '--model', 'small'],
    ['--sandbox', 'workspace-write', '--model', 'team'],
    ['--sandbox', 'workspace-write', '--model', 'custom', '--config', 'model_reasoning_effort="xhigh"'],
    ['--model', 'auto'],
  ])
  await assert.rejects(
    resolveReviewerEntries([{ id: 'one', cli: 'codex', reasoningEffort: 'high' }], {
      ...workspace, otherCli: { codex: { model: 'small' } },
    }, catalog),
    /Codex CLI: small does not support high/,
  )
})

test('reviewer settings validate both the entry and roster without collapsing a CLI', () => {
  const rows = [
    { id: 'one', cli: 'codex', model: 'first' },
    { id: 'two', cli: 'codex', model: 'second', reasoningEffort: 'default' },
  ]
  assert.deepEqual(validateReviewerEntries(rows), rows)
  assert.deepEqual(validateReviewerEntries([{ ...rows[0], model: ' first ' }]), [rows[0]])
  assert.throws(() => validateReviewerEntries([rows[0], rows[0]]), /reviewer 2/)
  assert.throws(() => validateReviewerEntries([{ id: 'one', cli: 'antigravity', reasoningEffort: 'high' }]), /reviewer 1/)
  assert.throws(() => validateReviewerEntries([{ id: 'one', cli: 'copilot', model: '--effort' }]), /reviewer 1/)
  assert.throws(() => validateReviewerEntries([]), /between 1 and 16/)
  assert.throws(() => validateReviewerEntries(Array.from({ length: 17 }, (_, i) => ({ id: String(i), cli: 'copilot' }))), /between 1 and 16/)
})

test('model catalog prefetch reads each CLI with a model to check once', async () => {
  const calls: string[] = []
  const entries: ReviewerEntry[] = [
    { id: 'one', cli: 'codex', model: 'full', reasoningEffort: 'high' },
    { id: 'two', cli: 'codex', reasoningEffort: 'low' },
    { id: 'three', cli: 'claude', reasoningEffort: 'default' },
    { id: 'four', cli: 'copilot', reasoningEffort: 'high' },
  ]
  const resolve = async (cli: string) => {
    calls.push(cli)
    return [{ id: 'full', label: 'Full', efforts: ['low'] }]
  }
  const workspace = reviewerWorkspaceModels(DEFAULT_SESSION_LAUNCH_CONFIG, { codex: { model: 'full' } })
  await saveWithReviewerCatalogs(
    () => ({ required: reviewerCatalogClis(entries, [workspace]), known: {}, copilotRevision: 0 }),
    resolve,
    async (catalogsForWrite) => {
      assert.throws(() => validateReviewerModelOverrides(entries, catalogsForWrite(), workspace), /full does not support high/)
    },
  )
  assert.deepEqual(calls, ['codex'], 'a second Codex row does not trigger a duplicate lookup and Copilot has no model')
  assert.deepEqual(reviewerCatalogClis([entries[3]!], [workspace]), [])
})

test('a queued reviewer save checks workspace models added while its catalog probe was pending', { timeout: 2_000 }, async () => {
  const entries: ReviewerEntry[] = [
    { id: 'one', cli: 'claude', model: 'sonnet', reasoningEffort: 'high' },
    { id: 'two', cli: 'codex', reasoningEffort: 'high' },
  ]
  const profile = { name: 'Docs', launch: DEFAULT_SESSION_LAUNCH_CONFIG, otherCli: { codex: { model: '' } } }
  let queue = Promise.resolve()
  const persist = (change: () => void) => {
    const write = queueConfigWrite(queue, async () => change())
    queue = write.queue
    return write.operation
  }
  let finishClaude!: () => void
  const claudePending = new Promise<void>((resolve) => { finishClaude = resolve })
  const probes: string[] = []
  let saved = false
  const saving = saveWithReviewerCatalogs(
    () => ({
      required: reviewerCatalogClis(entries, desktopReviewerWorkspaces([profile]).map(({ models }) => models)),
      known: {},
      copilotRevision: 0,
    }),
    async (cli) => {
      probes.push(cli)
      if (cli === 'claude') {
        await claudePending
        return []
      }
      // Unrelated writes can still proceed while the newly needed catalog loads.
      await persist(() => {})
      return [{ id: 'small', label: 'Small', efforts: ['low'] }]
    },
    (catalogsForWrite) => persist(() => {
      validateDesktopReviewerModels(entries, [profile], catalogsForWrite())
      saved = true
    }),
  )
  assert.deepEqual(probes, ['claude'])
  await persist(() => { profile.otherCli.codex.model = 'small' })
  finishClaude()
  await assert.rejects(saving, /Reviewer 2 in the Desktop list for workspace "Docs": small does not support high/)
  assert.deepEqual(probes, ['claude', 'codex'])
  assert.equal(saved, false)
})

test('catalog validation reports the incompatible reviewer before saving', () => {
  const catalogs = { codex: [{ id: 'small', label: 'Small', efforts: ['low'] }] }
  const entries: ReviewerEntry[] = [
    { id: 'inherited', cli: 'codex', reasoningEffort: 'high' },
    { id: 'override', cli: 'codex', model: 'small', reasoningEffort: 'high' },
  ]
  assert.throws(() => validateReviewerModelOverrides(entries, catalogs), /Reviewer 2: small does not support high/)
  validateReviewerModelOverrides([entries[0]!, { ...entries[1]!, reasoningEffort: 'default' }], catalogs)
  validateReviewerModelOverrides(entries, {})
})

test('workspace model edits are checked against reviewers with an effort-only override', () => {
  const entries: ReviewerEntry[] = [{ id: 'inherited', cli: 'codex', reasoningEffort: 'high' }]
  const catalogs = { codex: [
    { id: 'full', label: 'Full', efforts: ['high'] },
    { id: 'small', label: 'Small', efforts: ['low'] },
  ] }
  const withModel = (model: string) => reviewerWorkspaceModels(DEFAULT_SESSION_LAUNCH_CONFIG, { codex: { model } })
  validateReviewerModelOverrides(entries, catalogs, withModel('full'))
  assert.throws(() => validateReviewerModelOverrides(entries, catalogs, withModel('small')), /Reviewer 1: small does not support high/)
  validateReviewerModelOverrides([{ ...entries[0]!, model: 'full' }], catalogs, withModel('small'))
  validateReviewerModelOverrides(entries, catalogs)
  assert.throws(
    () => validateReviewerModelOverrides(entries, catalogs, withModel('small'), 'the Desktop list'),
    /Reviewer 1 in the Desktop list: small does not support high/,
  )
  const workspace = { name: 'Docs', launch: DEFAULT_SESSION_LAUNCH_CONFIG, otherCli: { codex: { model: 'small' } } }
  assert.throws(() => validateDesktopReviewerModels(entries, [workspace], catalogs), /Desktop list for workspace "Docs"/)
  // Only workspaces that start the Desktop list are checked against it: an override (even an empty one) is not, a
  // turned-off override is, and the General workspace never starts reviewers.
  validateDesktopReviewerModels(entries, [{ ...workspace, reviewerOverride: true }], catalogs)
  assert.throws(() => validateDesktopReviewerModels(entries, [{ ...workspace, reviewerOverride: false }], catalogs), /workspace "Docs"/)
  validateDesktopReviewerModels(entries, [{ ...workspace, general: true }], catalogs)
})

test('a workspace starts only its own list while its override is on, even an empty one', () => {
  const global: ReviewerEntry[] = [{ id: 'global', cli: 'copilot' }]
  const own: ReviewerEntry[] = [{ id: 'own-2', cli: 'codex', model: 'm', reasoningEffort: 'high' }, { id: 'own-1', cli: 'claude' }]
  assert.deepEqual(workspaceReviewerList({}, global), { entries: global, source: 'global' })
  assert.deepEqual(workspaceReviewerList({ reviewerOverride: false, inactiveReviewerEntries: own }, global), { entries: global, source: 'global' })
  assert.deepEqual(workspaceReviewerList({ reviewerOverride: true, reviewerEntries: own }, global), { entries: own, source: 'workspace' })
  assert.deepEqual(workspaceReviewerList({ reviewerOverride: true, reviewerEntries: [] }, global), { entries: [], source: 'workspace' })
  assert.deepEqual(workspaceReviewerList({ reviewerOverride: true }, global), { entries: [], source: 'workspace' })
  assert.match(emptyReviewerOverrideError({ name: 'Docs', reviewerOverride: true, reviewerEntries: [] }) ?? '', /Docs overrides the global reviewer list with no reviewers/)
  assert.equal(emptyReviewerOverrideError({ name: 'Docs', reviewerOverride: true, reviewerEntries: own }), null)
  assert.equal(emptyReviewerOverrideError({ name: 'Docs', reviewerOverride: false }), null)
  assert.equal(emptyReviewerOverrideError({ name: 'Docs' }), null)
})

test('switching a workspace override keeps its own list in exactly one field', () => {
  const own: ReviewerEntry[] = [{ id: 'b', cli: 'codex', model: 'm', reasoningEffort: 'high' }, { id: 'a', cli: 'claude' }]
  const profile: Parameters<typeof setWorkspaceReviewers>[0] = {}
  assert.equal(workspaceOwnReviewers(profile), undefined, 'never had a list')
  setWorkspaceReviewers(profile, true, own)
  assert.deepEqual(profile, { reviewerOverride: true, reviewerEntries: own })
  setWorkspaceReviewers(profile, false, workspaceOwnReviewers(profile))
  assert.deepEqual(profile, { reviewerOverride: false, inactiveReviewerEntries: own }, 'off keeps the same entries, order, models and efforts')
  setWorkspaceReviewers(profile, true, workspaceOwnReviewers(profile))
  assert.deepEqual(profile, { reviewerOverride: true, reviewerEntries: own })
  setWorkspaceReviewers(profile, true, [])
  assert.deepEqual(profile, { reviewerOverride: true, reviewerEntries: [] })
  setWorkspaceReviewers(profile, false, workspaceOwnReviewers(profile))
  assert.deepEqual(profile, { reviewerOverride: false, inactiveReviewerEntries: [] }, 'an emptied list stays empty, not never-set')
  setWorkspaceReviewers(profile, false, undefined)
  assert.deepEqual(profile, { reviewerOverride: false })
})

test('a workspace save checks the list it would start, and nothing for General', () => {
  const global: ReviewerEntry[] = [{ id: 'global', cli: 'codex', reasoningEffort: 'high' }]
  const own: ReviewerEntry[] = [{ id: 'own', cli: 'copilot', reasoningEffort: 'high' }]
  assert.deepEqual(reviewersCheckedOnSave({}, null, global), { entries: global, label: 'the Desktop list' })
  assert.deepEqual(reviewersCheckedOnSave({ reviewerOverride: true, reviewerEntries: own }, null, global), { entries: own })
  assert.deepEqual(reviewersCheckedOnSave({ reviewerOverride: true, reviewerEntries: own }, { override: false, own }, global), { entries: global, label: 'the Desktop list' })
  assert.deepEqual(reviewersCheckedOnSave({ reviewerOverride: false, inactiveReviewerEntries: own }, { override: true, own }, global), { entries: own })
  assert.deepEqual(reviewersCheckedOnSave({ reviewerOverride: true, reviewerEntries: own }, 'clear', global), { entries: global, label: 'the Desktop list' })
  assert.deepEqual(reviewersCheckedOnSave({ reviewerOverride: true, reviewerEntries: [] }, null, global), { entries: [] }, 'an empty override never checks the global list')
  // A General workspace an older build saved with its own list loads with the override on; it still starts nothing.
  const general = { general: true as const, reviewerOverride: true, reviewerEntries: own }
  assert.deepEqual(reviewersCheckedOnSave(general, null, global), { entries: [] })
  assert.deepEqual(reviewersCheckedOnSave(general, { override: true, own }, global), { entries: [] })
  assert.deepEqual(reviewersCheckedOnSave({ general: true }, null, global), { entries: [] })
  // So a General model with no reasoning efforts saves even though that hidden list asks for one.
  const catalogs = { copilot: [{ id: 'auto', label: 'Auto', efforts: [] }] }
  const generalModels = reviewerWorkspaceModels({ ...DEFAULT_SESSION_LAUNCH_CONFIG, model: 'auto' }, undefined)
  assert.throws(() => validateReviewerModelOverrides(own, catalogs, generalModels), /auto does not support high/)
  validateReviewerModelOverrides(reviewersCheckedOnSave(general, null, global).entries, catalogs, generalModels)
})

test('workspace lists from Settings may be empty, the global list may not', () => {
  assert.deepEqual(validateWorkspaceReviewerEntries([]), [])
  assert.throws(() => validateReviewerEntries([]), /Choose between 1 and/)
  assert.throws(() => validateWorkspaceReviewerEntries([{ id: 'x', cli: 'nope' }]), /Invalid settings for reviewer 1/)
  assert.throws(() => validateWorkspaceReviewerEntries(null), /Choose between 1 and/)
})

test('profile saves reject only newly incompatible model efforts and name the affected CLI', () => {
  const choice = { model: ' small ', reasoningEffort: 'high' }
  const catalog = [{ id: 'small', label: 'Small', efforts: ['low'] }]
  for (const cli of ['Copilot CLI', 'Codex CLI']) {
    assert.ok(profileModelEffortError(cli, catalog, choice, undefined)?.includes(cli + '. small does not support high'))
    assert.equal(profileModelEffortError(cli, catalog, choice, { ...choice, model: 'small' }), null)
    assert.equal(profileModelEffortError(cli, undefined, choice, undefined), null)
    assert.equal(profileModelEffortError(cli, catalog, { ...choice, reasoningEffort: 'low' }, undefined), null)
  }
})
