import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import {
  BUNDLED_SKILL_INFO,
  PR_WORKFLOW_SKILL_NAMES,
  TrustScreenTracker,
  bundledSkillsPickerShown,
  bundledSkillsUnavailableReason,
  isPrWorkflowSkillName,
  skillInsertDecision,
  skillInvocation,
  skillUsageExample,
  startupTrustPromptOnScreen,
  type SkillInsertState,
} from './bundled-skills.js'
import { PR_WORKFLOW_SKILL_NAMES as INSTALLER_NAMES, provisionPrWorkflowSkillsForCli } from './pr-workflow-skills.js'
import { SESSION_CLIS } from './session-cli.js'
import { PromptDraft } from './session-name-sync.js'

const SKILLS_DIR = resolve('resources', 'pr-workflows', 'skills')

test('the picker lists exactly the skills Desktop bundles and installs', async () => {
  assert.equal(INSTALLER_NAMES, PR_WORKFLOW_SKILL_NAMES)
  const folders = (await readdir(SKILLS_DIR, { withFileTypes: true })).filter(entry => entry.isDirectory()).map(entry => entry.name)
  assert.deepEqual([...folders].sort(), [...PR_WORKFLOW_SKILL_NAMES].sort())
  assert.deepEqual(Object.keys(BUNDLED_SKILL_INFO).sort(), [...PR_WORKFLOW_SKILL_NAMES].sort())
  for (const name of PR_WORKFLOW_SKILL_NAMES) {
    const skill = await readFile(join(SKILLS_DIR, name, 'SKILL.md'), 'utf8')
    const frontmatter = /^---\r?\n([\s\S]*?)\r?\n---/.exec(skill)?.[1] ?? ''
    assert.match(frontmatter, new RegExp(`^name: ${name}$`, 'm'), `${name} SKILL.md names itself`)
    assert.match(frontmatter, /^user-invocable: true$/m, `${name} can be invoked by the person`)
    assert.ok(BUNDLED_SKILL_INFO[name].summary.length > 20)
    assert.ok(BUNDLED_SKILL_INFO[name].argument.hint)
  }
  assert.equal(isPrWorkflowSkillName('review-pr'), true)
  assert.equal(isPrWorkflowSkillName('rm -rf'), false)
  assert.equal(isPrWorkflowSkillName(undefined), false)
})

test('each CLI gets its own invocation syntax, never with a line break', () => {
  assert.equal(skillInvocation(undefined, 'review-pr'), '/review-pr ')
  assert.equal(skillInvocation('copilot', 'fix-pr'), '/fix-pr ')
  assert.equal(skillInvocation('claude', 'deliver-pr'), '/deliver-pr ')
  assert.equal(skillInvocation('antigravity', 'review-meeting'), '/review-meeting ')
  assert.equal(skillInvocation('codex', 'review-and-fix-pr'), '$review-and-fix-pr ')
  for (const cli of SESSION_CLIS) {
    for (const name of PR_WORKFLOW_SKILL_NAMES) {
      assert.doesNotMatch(skillInvocation(cli, name), /[\r\n]/)
      assert.ok(skillUsageExample(cli, name).startsWith(skillInvocation(cli, name)))
    }
  }
  assert.equal(skillUsageExample('codex', 'review-pr'), '$review-pr https://github.com/owner/repo/pull/12')
})

test('the picker is shown only for sessions that run the skills here', () => {
  assert.equal(bundledSkillsPickerShown({ remote: false }), true)
  assert.equal(bundledSkillsPickerShown({ remote: true }), false)
  assert.equal(bundledSkillsPickerShown({ remote: false, sideChat: true }), false)
  assert.equal(bundledSkillsPickerShown({ remote: false, tempReviewer: {} }), false)
  assert.equal(bundledSkillsPickerShown({ remote: false, reviewer: {} }), false)
  assert.equal(bundledSkillsUnavailableReason({ status: 'running', sessionPermissionPreset: 'default' }), null)
  assert.match(bundledSkillsUnavailableReason({ status: 'running', sessionPermissionPreset: 'read-only' }) ?? '', /read-only/)
  // A read-only preset belongs to Copilot only; another CLI's tab never carries one that matters here.
  assert.equal(bundledSkillsUnavailableReason({ cli: 'claude', status: 'running', sessionPermissionPreset: 'read-only' }), null)
  assert.match(bundledSkillsUnavailableReason({ status: 'dormant' }) ?? '', /not running/)
  assert.match(bundledSkillsUnavailableReason({ status: 'crashed' }) ?? '', /not running/)
  assert.match(bundledSkillsUnavailableReason({ status: 'starting' }) ?? '', /starting/)
  assert.match(bundledSkillsUnavailableReason({ status: 'approval-needed' }) ?? '', /approval/)
})

const ready: SkillInsertState = {
  cli: undefined, remote: false, sideChat: false, reviewer: false, status: 'running', preset: 'default',
  provisioningFailed: false, transitionPending: false, typing: false, dialog: false, picker: false, trustScreen: false, panel: false, draft: false,
}

test('the insert decision refuses every state where the prompt cannot take the invocation', () => {
  assert.deepEqual(skillInsertDecision(ready, 'review-pr'), { ok: true, text: '/review-pr ' })
  const refusals: Array<[Partial<SkillInsertState>, RegExp]> = [
    [{ remote: true }, /cannot run/],
    [{ sideChat: true }, /cannot run/],
    [{ reviewer: true }, /cannot run/],
    [{ preset: 'read-only' }, /read-only/],
    [{ status: 'approval-needed' }, /approval/],
    [{ status: 'dormant' }, /not running/],
    [{ status: 'stopping' }, /not running/],
    [{ provisioningFailed: true }, /could not install its skills for Copilot CLI/],
    [{ transitionPending: true }, /changing/],
    [{ typing: true }, /typing/],
    [{ dialog: true }, /dialog/],
    [{ picker: true }, /picker/],
  ]
  for (const [change, reason] of refusals) {
    const decision = skillInsertDecision({ ...ready, ...change }, 'review-pr')
    assert.equal(decision.ok, false, JSON.stringify(change))
    if (!decision.ok) assert.match(decision.reason, reason)
  }
})

test('drafts: Copilot and Codex insert after a space, Claude and Antigravity refuse and keep the text', () => {
  assert.deepEqual(skillInsertDecision({ ...ready, draft: true }, 'fix-pr'), { ok: true, text: ' /fix-pr ' })
  assert.deepEqual(skillInsertDecision({ ...ready, cli: 'codex', draft: true }, 'fix-pr'), { ok: true, text: ' $fix-pr ' })
  assert.deepEqual(skillInsertDecision({ ...ready, cli: 'codex' }, 'fix-pr'), { ok: true, text: '$fix-pr ' })
  for (const cli of ['claude', 'antigravity'] as const) {
    assert.deepEqual(skillInsertDecision({ ...ready, cli }, 'review-pr'), { ok: true, text: '/review-pr ' })
    const decision = skillInsertDecision({ ...ready, cli, draft: true }, 'review-pr')
    assert.equal(decision.ok, false)
    if (!decision.ok) assert.match(decision.reason, /Send or clear the text.*Ctrl\+C.*\/review-pr only at the start/)
  }
})

test('other CLIs: Copilot-only signals are ignored, the trust screen is not', () => {
  // A Copilot dialog or picker signal means nothing for another CLI, and its tabs carry no Copilot preset.
  assert.equal(skillInsertDecision({ ...ready, cli: 'claude', dialog: true, picker: true, preset: 'read-only' }, 'review-pr').ok, true)
  const trust = skillInsertDecision({ ...ready, cli: 'claude', trustScreen: true }, 'review-pr')
  assert.equal(trust.ok, false)
  if (!trust.ok) assert.match(trust.reason, /Claude Code is asking whether to trust this folder/)
  assert.equal(skillInsertDecision({ ...ready, cli: 'codex', trustScreen: true }, 'review-pr').ok, false)
  assert.equal(skillInsertDecision({ ...ready, cli: 'claude', transitionPending: true }, 'review-pr').ok, false)
  assert.equal(skillInsertDecision({ ...ready, cli: 'claude', typing: true }, 'review-pr').ok, false)
  assert.equal(skillInsertDecision({ ...ready, cli: 'claude', status: 'starting' }, 'review-pr').ok, false)
  // A bare /command may have opened another CLI's panel; Copilot's dialogs are read from its screen instead.
  const panel = skillInsertDecision({ ...ready, cli: 'antigravity', panel: true }, 'review-pr')
  assert.equal(panel.ok, false)
  if (!panel.ok) assert.match(panel.reason, /panel in Antigravity CLI. Press Esc/)
  assert.equal(skillInsertDecision({ ...ready, panel: true }, 'review-pr').ok, true)
})

test('trust prompts are recognised through terminal control sequences', () => {
  assert.equal(startupTrustPromptOnScreen('\x1b[1mDo you trust\x1b[0m the files in this folder?'), true)
  assert.equal(startupTrustPromptOnScreen('Do you\x1b[2C trust this\r\n folder?'), true)
  assert.equal(startupTrustPromptOnScreen('Allow Codex to work in this folder? Trust the workspace'), true)
  assert.equal(startupTrustPromptOnScreen('> /review-pr https://github.com/o/r/pull/1'), false)
})

test('trust screen tracker: refuses while the prompt may be up, allows once the composer is back', () => {
  let now = 1_000
  const tracker = new TrustScreenTracker(250)
  assert.equal(tracker.blocked(now), false, 'nothing seen yet')
  // Startup output with no trust prompt blocks nothing.
  tracker.noteOutput('\x1b[HLoading', now)
  assert.equal(tracker.blocked(now += 1_000), false)

  tracker.noteOutput('\x1b[2J\x1b[HDo you trust the files in this folder?\r\n 1. Yes, proceed', now)
  assert.equal(tracker.blocked(now += 1_000), true, 'prompt shown, no Enter')
  tracker.noteInput('\r')
  assert.equal(tracker.blocked(now += 1_000), true, 'Enter but no output yet')
  tracker.noteOutput('\x1b[2K\x1b[1G', now)
  assert.equal(tracker.blocked(now += 1_000), true, 'a control-only fragment proves nothing')
  // A redraw of the prompt split over two chunks is still the prompt.
  tracker.noteOutput('\x1b[HDo you t', now)
  tracker.noteOutput('rust this folder?', now)
  assert.equal(tracker.blocked(now += 1_000), true, 'split redraw after Enter')

  tracker.noteInput('\r')
  tracker.noteOutput('\x1b[H> ', now)
  assert.equal(tracker.blocked(now + 10), true, 'composer output that has not settled yet')
  assert.equal(tracker.blocked(now += 1_000), false, 'composer back and settled')
  tracker.noteOutput('more output', now)
  assert.equal(tracker.blocked(now += 1_000), false)

  // Startup is over once the screen was answered: trust wording in later output is ordinary text.
  tracker.noteOutput('Assistant: Do you trust this folder? Claude asks that on first launch.', now)
  assert.equal(tracker.blocked(now += 1_000), false, 'later output that mentions trust')
})

test('trust screen tracker: a sent prompt ends startup, so later trust wording blocks nothing', () => {
  let now = 1_000
  const tracker = new TrustScreenTracker(250)
  // An Enter with no trust prompt shown, and no output after it, blocks nothing.
  tracker.noteOutput('\x1b[H> Welcome. Ready.\r\n', now)
  tracker.noteInput('\r')
  assert.equal(tracker.blocked(now += 1_000), false)
  tracker.noteInput('explain the setup\r')
  tracker.noteOutput('Assistant: Do you trust the workspace configuration from that tutorial?\r\n> ', now += 100)
  assert.equal(tracker.blocked(now += 60_000), false)
})

test('trust screen tracker: a bare Enter while loading keeps watching for a trust screen drawn after it', () => {
  let now = 1_000
  const tracker = new TrustScreenTracker(250)
  tracker.noteOutput('Loading the workspace...\r\n', now)
  tracker.noteInput('\r')
  // Keys that type nothing (arrows, a paste of nothing, typed then deleted) prove no composer either.
  tracker.noteInput('\x1b[A\x1b[200~\x1b[201~a\x7f\r')
  assert.equal(tracker.blocked(now += 1_000), false)
  tracker.noteOutput('\x1b[2J\x1b[HDo you trust the files in this folder?\r\n 1. Yes, proceed', now)
  assert.equal(tracker.blocked(now += 1_000), true, 'the trust screen after an early Enter')
  tracker.noteInput('\r')
  tracker.noteOutput('\x1b[H> ', now)
  assert.equal(tracker.blocked(now += 1_000), false, 'answered')
})

test('trust screen tracker: a prompt typed and sent with no trust screen ends startup', () => {
  let now = 1_000
  const tracker = new TrustScreenTracker(250)
  tracker.noteOutput('\x1b[H> ', now)
  tracker.noteInput('h')
  tracker.noteInput('i\r')
  tracker.noteOutput('Assistant: Do you trust this folder?', now += 100)
  assert.equal(tracker.blocked(now += 1_000), false)
})

test('a /command marks a panel that may be open until Esc, Ctrl+C or a plain prompt, whatever its arguments', () => {
  const draft = new PromptDraft()
  draft.note('/skills\r')
  assert.equal(draft.panelMayBeOpen, true)
  draft.note('\x1b')
  assert.equal(draft.panelMayBeOpen, false, 'Esc closes it')
  draft.note('/model\r')
  assert.equal(draft.panelMayBeOpen, true)
  draft.note('\x03')
  assert.equal(draft.panelMayBeOpen, false, 'Ctrl+C')
  // Some commands open a panel with arguments too (Antigravity's /codesearch).
  draft.note('/codesearch components\r')
  assert.equal(draft.panelMayBeOpen, true, 'a command with arguments')
  draft.note('\x1b')
  // An Enter inside the panel toggles a setting or opens an item, and the panel stays up.
  draft.note('/config\r')
  draft.note('\r')
  assert.equal(draft.panelMayBeOpen, true, 'an empty Enter in the panel')
  draft.note('\x1b[B')
  draft.note('\r')
  assert.equal(draft.panelMayBeOpen, true, 'an Enter after moving through the panel')
  draft.note('\x1b')
  draft.note('/help\r')
  draft.note('fix the build\r')
  assert.equal(draft.panelMayBeOpen, false, 'a prompt after it')
  // A bundled skill opens no panel, with or without its input.
  draft.note('/review-pr https://github.com/o/r/pull/1\r')
  assert.equal(draft.panelMayBeOpen, false, 'a bundled skill')
  draft.note('\x1b[200~/review-pr \x1b[201~')
  draft.note('12\r')
  assert.equal(draft.panelMayBeOpen, false, 'a skill the picker pasted, sent with its input')
})

test('a provisioning failure from a missing bundle rejects, so main can record it', async () => {
  await assert.rejects(provisionPrWorkflowSkillsForCli('claude', resolve('does-not-exist-pr-tools'), {
    CLAUDE_CONFIG_DIR: resolve('test-results', 'bundled-skills-missing-claude'),
  }), { code: 'ENOENT' })
})
