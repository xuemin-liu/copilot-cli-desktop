import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import test from 'node:test'
import {
  BUNDLED_SKILL_INFO,
  PR_WORKFLOW_SKILL_NAMES,
  bundledSkillProblem,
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
  provisioningFailed: false, transitionPending: false, typing: false, dialog: false, picker: false, trustScreen: false, startupUnconfirmed: false, panel: false, draft: false,
}

test('the insert decision refuses every state where the prompt cannot take the invocation', () => {
  assert.deepEqual(skillInsertDecision(ready, 'review-pr', { promptConfirmed: true }), { ok: true, text: '/review-pr ' })
  // Copilot's startup folder-trust screen is not read: every insert waits for the person to confirm, Copilot included.
  const copilot = skillInsertDecision(ready, 'review-pr')
  assert.equal(copilot.ok, false)
  if (!copilot.ok) {
    assert.match(copilot.reason, /Check that the Copilot CLI prompt is showing \(not a trust screen/)
    assert.equal(copilot.overridable, true)
  }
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
  const seen = { promptConfirmed: true }
  assert.deepEqual(skillInsertDecision({ ...ready, draft: true }, 'fix-pr', seen), { ok: true, text: ' /fix-pr ' })
  assert.deepEqual(skillInsertDecision({ ...ready, cli: 'codex', draft: true }, 'fix-pr', seen), { ok: true, text: ' $fix-pr ' })
  assert.deepEqual(skillInsertDecision({ ...ready, cli: 'codex' }, 'fix-pr', seen), { ok: true, text: '$fix-pr ' })
  for (const cli of ['claude', 'antigravity'] as const) {
    assert.deepEqual(skillInsertDecision({ ...ready, cli }, 'review-pr', seen), { ok: true, text: '/review-pr ' })
    // Refused before any confirmation is asked for.
    const decision = skillInsertDecision({ ...ready, cli, draft: true }, 'review-pr')
    assert.equal(decision.ok, false)
    if (!decision.ok) assert.match(decision.reason, /Send or clear the text.*Ctrl\+C.*\/review-pr only at the start/)
  }
})

test('other CLIs: Copilot-only signals are ignored, the trust screen is not', () => {
  // A Copilot dialog or picker signal means nothing for another CLI, and its tabs carry no Copilot preset.
  assert.equal(skillInsertDecision({ ...ready, cli: 'claude', dialog: true, picker: true, preset: 'read-only' }, 'review-pr', { promptConfirmed: true }).ok, true)
  // Desktop cannot see another CLI's screen (an approval, say): every insert there waits for the person to confirm.
  const unseen = skillInsertDecision({ ...ready, cli: 'codex' }, 'review-pr')
  assert.equal(unseen.ok, false)
  if (!unseen.ok) {
    assert.match(unseen.reason, /Check that the Codex CLI prompt is showing \(not a trust screen, an approval/)
    assert.equal(unseen.overridable, true)
  }
  // Hard refusals stay hard, confirmed or not.
  assert.equal(skillInsertDecision({ ...ready, cli: 'codex', status: 'exited' }, 'review-pr', { promptConfirmed: true }).ok, false)
  const trust = skillInsertDecision({ ...ready, cli: 'claude', trustScreen: true }, 'review-pr')
  assert.equal(trust.ok, false)
  if (!trust.ok) {
    assert.match(trust.reason, /Claude Code may be asking whether to trust this folder/)
    assert.equal(trust.overridable, true)
  }
  assert.deepEqual(skillInsertDecision({ ...ready, cli: 'claude', trustScreen: true }, 'review-pr', { promptConfirmed: true }), { ok: true, text: '/review-pr ' })
  assert.equal(skillInsertDecision({ ...ready, cli: 'codex', trustScreen: true }, 'review-pr').ok, false)
  assert.equal(skillInsertDecision({ ...ready, cli: 'claude', transitionPending: true }, 'review-pr').ok, false)
  assert.equal(skillInsertDecision({ ...ready, cli: 'claude', typing: true }, 'review-pr').ok, false)
  assert.equal(skillInsertDecision({ ...ready, cli: 'claude', status: 'starting' }, 'review-pr').ok, false)
  // A /command may have opened another CLI's panel; Copilot's dialogs are read from its screen instead.
  const panel = skillInsertDecision({ ...ready, cli: 'antigravity', panel: true }, 'review-pr')
  assert.equal(panel.ok, false)
  if (!panel.ok) {
    assert.match(panel.reason, /panel in Antigravity CLI\. If one is open, close it with Esc first/)
    assert.equal(panel.overridable, true)
  }
  assert.equal(skillInsertDecision({ ...ready, cli: 'antigravity', panel: true }, 'review-pr', { promptConfirmed: true }).ok, true)
  // Confirming sets aside only what Desktop cannot see: a draft in a slash-at-start CLI still refuses, and is not overridable.
  const draft = skillInsertDecision({ ...ready, cli: 'antigravity', panel: true, draft: true }, 'review-pr', { promptConfirmed: true })
  assert.equal(draft.ok, false)
  if (!draft.ok) assert.equal(draft.overridable, undefined)
  assert.equal(skillInsertDecision({ ...ready, panel: true }, 'review-pr', { promptConfirmed: true }).ok, true)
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
  assert.equal(tracker.awaitingChoice, false)
  // Startup output with no trust prompt blocks nothing.
  tracker.noteOutput('\x1b[HLoading', now)
  assert.equal(tracker.blocked(now += 1_000), false)

  tracker.noteOutput('\x1b[2J\x1b[HDo you trust the files in this folder?\r\n 1. Yes, proceed', now)
  assert.equal(tracker.blocked(now += 1_000), true, 'prompt shown, no Enter')
  assert.equal(tracker.awaitingChoice, true)
  tracker.noteInput('\r')
  assert.equal(tracker.blocked(now += 1_000), true, 'Enter but no output yet')
  assert.equal(tracker.awaitingChoice, false, 'navigation after the answer may recall history')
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
  tracker.noteInput('\r', now)
  assert.equal(tracker.blocked(now), false, 'empty Enter after the prompt settled cannot reopen trust')
  tracker.noteOutput('more output', now)
  assert.equal(tracker.blocked(now += 1_000), false)

  // Startup is over once the screen was answered: trust wording in later output is ordinary text.
  tracker.noteOutput('Assistant: Do you trust this folder? Claude asks that on first launch.', now)
  assert.equal(tracker.blocked(now += 1_000), false, 'later output that mentions trust')
})

test('trust screen tracker only accepts a direct choice with settled output from a new screen', () => {
  const tracker = new TrustScreenTracker(250)
  const menu = 'Do you trust the files in this folder?\r\n1. Yes\r\n2. Yes, and remember'
  tracker.noteOutput(menu, 1000)
  tracker.noteInput('2')
  tracker.noteOutput('\r\nLoading', 1200)
  assert.equal(tracker.blocked(2000), true, 'digits outside a recognized menu are ordinary input')
  tracker.noteSelection()
  tracker.noteOutput(menu, 2100)
  assert.equal(tracker.blocked(3000), true, 'redrawing the same menu is not enough')
  tracker.noteOutput('\r\nInteractive · Manual Approval', 3200)
  assert.equal(tracker.blocked(3250), true)
  assert.equal(tracker.blocked(3600), false)
})

test('trust screen tracker: trust wording before any trust screen was answered blocks until the next Enter settles', () => {
  let now = 1_000
  const tracker = new TrustScreenTracker(250)
  tracker.noteOutput('\x1b[H> Welcome. Ready.\r\n', now)
  tracker.noteInput('explain the setup\r')
  // Desktop cannot tell this from a trust screen: refused (the person may insert anyway), until an Enter shows something new.
  tracker.noteOutput('Assistant: Do you trust the workspace configuration from that tutorial?\r\n', now += 100)
  assert.equal(tracker.blocked(now += 60_000), true)
  tracker.noteInput('thanks\r')
  tracker.noteOutput('Assistant: You are welcome.\r\n> ', now)
  assert.equal(tracker.blocked(now += 1_000), false)
  // Answered once, the watch is over.
  tracker.noteOutput('Do you trust this folder?', now)
  assert.equal(tracker.blocked(now += 1_000), false)
})

test('trust screen tracker: keys sent while loading, text or a bare Enter, never end the watch', () => {
  let now = 1_000
  const tracker = new TrustScreenTracker(250)
  tracker.noteOutput('Loading the workspace...\r\n', now)
  tracker.noteInput('\r')
  tracker.noteInput('hello\r')
  tracker.noteInput('\x1b[A\x1b[200~\x1b[201~a\x7f\r')
  assert.equal(tracker.blocked(now += 1_000), false)
  tracker.noteOutput('\x1b[2J\x1b[HDo you trust the files in this folder?\r\n 1. Yes, proceed', now)
  assert.equal(tracker.blocked(now += 1_000), true, 'the trust screen after keys sent while loading')
  tracker.noteInput('\r')
  tracker.noteOutput('\x1b[H> ', now)
  assert.equal(tracker.blocked(now += 1_000), false, 'answered')
})

test('trust screen tracker: the person confirming the prompt ends the watch', () => {
  let now = 1_000
  const tracker = new TrustScreenTracker(250)
  tracker.noteOutput('Do you trust this folder?', now)
  assert.equal(tracker.blocked(now += 1_000), true)
  tracker.promptConfirmed()
  assert.equal(tracker.blocked(now += 1_000), false)
  tracker.noteOutput('Do you trust this folder?', now)
  assert.equal(tracker.blocked(now += 1_000), false)
})

test('a /command marks a panel that may be open until Esc, Ctrl+C or a confirmed prompt, whatever its arguments', () => {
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
  // Text and an Enter may have gone to the panel (a search, a note saved in a viewer): it stays guarded.
  draft.note('widget\r')
  assert.equal(draft.panelMayBeOpen, true, 'text and an Enter inside the panel')
  draft.note('\x1b')
  // An Enter inside the panel toggles a setting or opens an item, and the panel stays up.
  draft.note('/config\r')
  draft.note('\r')
  assert.equal(draft.panelMayBeOpen, true, 'an empty Enter in the panel')
  draft.note('\x1b[B')
  draft.note('\r')
  assert.equal(draft.panelMayBeOpen, true, 'an Enter after moving through the panel')
  draft.promptConfirmed()
  assert.equal(draft.panelMayBeOpen, false, 'the person confirmed the prompt is showing')
  // A bundled skill opens no panel, with or without its input.
  draft.note('/review-pr https://github.com/o/r/pull/1\r')
  assert.equal(draft.panelMayBeOpen, false, 'a bundled skill')
  draft.note('\x1b[200~/review-pr \x1b[201~')
  draft.note('12\r')
  assert.equal(draft.panelMayBeOpen, false, 'a skill the picker pasted, sent with its input')
})

test('only commands that leave the prompt box in place rule out an open panel', () => {
  const after = (...keys: string[]) => {
    const draft = new PromptDraft()
    for (const key of keys) draft.note(key)
    return draft.panelStillPossible
  }
  for (const command of ['/new\r', '/clear\r', '/cwd /tmp\r', '/cd /tmp/a b\r']) assert.equal(after(command), false, command)
  assert.equal(after('/new\r', '/cwd /tmp\r', 'explain this\r'), false, 'several in a row')
  assert.equal(after('/new\r', '\r'), false, 'an empty Enter')
  for (const command of ['/model\r', '/cwd\r', '/new idea\r', '/newer\r', '/clear\x1b[D\r']) assert.equal(after(command), true, command)
  assert.equal(after('/model\r', '/new\r'), true, 'the earlier panel may have taken those keys')
  assert.equal(after('/new\r', '/model\r'), true, 'a later panel')
  assert.equal(after('/new\r', '\x1b[A', '\r'), true, 'a recalled prompt')
  assert.equal(after('/model\r', '\x1b', '/new\r'), false, 'Esc closed the panel')
  const draft = new PromptDraft()
  draft.note('/new\r')
  assert.equal(draft.panelMayBeOpen, true, 'other senders still wait')
})

test('a plain prompt edited with the caret or Tab is not taken for a command; an edited or recalled one may be', () => {
  const draft = new PromptDraft()
  for (const key of ['f', 'i', 'x', ' ', 't', 'p', 'y', 'o', '\x1b[D', '\x1b[D', 'x', '\r']) draft.note(key)
  assert.equal(draft.panelMayBeOpen, false, 'arrow-key edit of a plain prompt')
  for (const key of ['e', 'x', 'p', '\t', '\r']) draft.note(key)
  assert.equal(draft.panelMayBeOpen, false, 'Tab completion in a plain prompt')
  // A command edited the same way may still open a panel.
  for (const key of ['/', 'm', 'd', '\x1b[D', 'o', '\r']) draft.note(key)
  assert.equal(draft.panelMayBeOpen, true, 'an edited /command')
  draft.note('\x1b')
  // A "/" typed after the caret moved may have gone to the start.
  for (const key of ['m', 'o', 'd', 'e', 'l', '\x1b[H', '/', '\r']) draft.note(key)
  assert.equal(draft.panelMayBeOpen, true, 'a "/" typed after a caret move')
  draft.note('\x1b')
  // A recalled prompt may have been a command.
  draft.note('\x1b[A')
  draft.note('\r')
  assert.equal(draft.panelMayBeOpen, true, 'a recalled prompt')
})

test('a provisioning failure from a missing bundle rejects, so main can record it', async () => {
  await assert.rejects(provisionPrWorkflowSkillsForCli('claude', resolve('does-not-exist-pr-tools'), {
    CLAUDE_CONFIG_DIR: resolve('test-results', 'bundled-skills-missing-claude'),
  }), { code: 'ENOENT' })
})

test('other CLIs: before their prompt was seen, an insert is refused but may be confirmed', () => {
  const starting = skillInsertDecision({ ...ready, cli: 'antigravity', startupUnconfirmed: true }, 'review-pr')
  assert.equal(starting.ok, false)
  if (!starting.ok) {
    assert.match(starting.reason, /Antigravity CLI may still be starting/)
    assert.equal(starting.overridable, true)
  }
  assert.equal(skillInsertDecision({ ...ready, cli: 'antigravity', startupUnconfirmed: true }, 'review-pr', { promptConfirmed: true }).ok, true)
  // Copilot asks too, but its reason does not claim a startup Desktop does not track for it.
  assert.equal(skillInsertDecision({ ...ready, startupUnconfirmed: true }, 'review-pr', { promptConfirmed: true }).ok, true)
  const tracker = new TrustScreenTracker(250)
  tracker.noteOutput('Loading the workspace...\r\n', 1_000)
  assert.equal(tracker.startupConfirmed, false, 'loading')
  tracker.noteOutput('Do you trust this folder?', 1_100)
  tracker.noteInput('\r')
  tracker.noteOutput('Initializing workspace after trust...\r\n', 1_200)
  tracker.noteOutput('\x1b[H> ', 2_000)
  // A CLI may go on loading after its trust screen: only the person can confirm its prompt.
  assert.equal(tracker.startupConfirmed, false, 'trust screen answered')
  const confirmed = new TrustScreenTracker(250)
  confirmed.promptConfirmed()
  assert.equal(confirmed.startupConfirmed, true, 'the person confirmed')
})

test('an edit that may change the start of the line leaves its first key unknown', () => {
  const draft = new PromptDraft()
  // Typed "x/panel components", Home, Delete: the "x" is gone and the line opens with "/".
  for (const key of ['x', '/', 'p', 'a', 'n', 'e', 'l', ' ', 'c', '\x1b[H', '\x1b[3~', '\r']) draft.note(key)
  assert.equal(draft.panelMayBeOpen, true, 'Home then Delete')
  draft.note('\x1b')
  for (const key of ['x', '/', 'p', '\x1b[D', '\x1b[D', '\x7f', '\r']) draft.note(key)
  assert.equal(draft.panelMayBeOpen, true, 'Left then Backspace')
  draft.note('\x1b')
  for (const key of ['x', '/', 'p', '\x01', '\x1b[3~', '\r']) draft.note(key)
  assert.equal(draft.panelMayBeOpen, true, 'Ctrl+A then Delete')
  draft.note('\x1b')
  for (const key of ['x', '/', 'p', '\x1b[H', '\x04', '\r']) draft.note(key)
  assert.equal(draft.panelMayBeOpen, true, 'Home then Ctrl+D')
  draft.note('\x1b')
  for (const key of ['n', 'o', 't', 'e', '\x15', '/', 'p', '\x1b[D', '\r']) draft.note(key)
  assert.equal(draft.panelMayBeOpen, true, 'Ctrl+U cleared the line')
  draft.note('\x1b')
  for (const key of ['e', 'x', '\t', '\x7f', '\x7f', '/', 'p', '\x1b[D', '\r']) draft.note(key)
  assert.equal(draft.panelMayBeOpen, true, 'Backspace after Tab lost the count')
  draft.note('\x1b')
  // Backspace at the end of known text changes nothing at its start.
  for (const key of ['f', 'i', 'x', 'x', '\x7f', '\x1b[D', 'e', '\r']) draft.note(key)
  assert.equal(draft.panelMayBeOpen, false, 'a plain prompt with an ordinary typo fix')
})

test('verified local review needs native MCP or a provisioned WSL session', () => {
  assert.equal(skillInvocation('codex', 'review-and-fix-local'), '$review-and-fix-local ')
  for (const cli of SESSION_CLIS) {
    // A Copilot tab hosts through its helper, which has the local review commands on Windows only.
    assert.equal(bundledSkillProblem({ cli }, 'review-and-fix-local', true), null)
    assert.equal(!!bundledSkillProblem({ cli }, 'review-and-fix-local', false), cli === 'copilot')
    for (const windows of [true, false]) {
      assert.ok(bundledSkillProblem({ cli, wslDistro: 'Debian' }, 'review-and-fix-local', windows))
      assert.equal(bundledSkillProblem({ cli, wslDistro: 'Debian', wslSkills: ['review-and-fix-local'] }, 'review-and-fix-local', windows), null)
    }
  }
  assert.equal(bundledSkillProblem({}, 'review-and-fix-local', true), null)
  assert.match(bundledSkillProblem({}, 'review-and-fix-local', false) ?? '', /On this system.*Claude Code, Codex or Antigravity/)
})
