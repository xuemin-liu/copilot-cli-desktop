import assert from 'node:assert/strict'
import test from 'node:test'
import { linuxPromptReady, linuxToolTarget, type LinuxPromptState } from './linux-prompt-ready.js'

test('a Linux prompt accepts a Git window or its own terminal window in the same distribution', () => {
  const ownerId = 'owner'
  const tab = { wslDistro: 'Ubuntu', browserProfileId: ownerId, remote: false }
  const shell = { kind: 'wsl', ownerId, terminal: { distro: 'Ubuntu' } } as const
  for (const source of [{ kind: 'git' }, shell, { kind: 'local', windowsShell: true, ownerId }, { kind: 'ssh', ownerId }] as const) {
    assert.equal(linuxToolTarget(source, tab, 'Ubuntu'), true)
    assert.equal(linuxToolTarget(source, tab, 'Debian'), false)
    assert.equal(linuxToolTarget(source, tab, undefined), false)
    assert.equal(linuxToolTarget(source, { remote: false }, 'Ubuntu'), false)
    assert.equal(linuxToolTarget(source, { ...tab, remote: true }, 'Ubuntu'), false)
    assert.equal(linuxToolTarget(source, { ...tab, sideChat: true }, 'Ubuntu'), false)
    assert.equal(linuxToolTarget(source, { ...tab, invalidWslWorktree: true }, 'Ubuntu'), false)
    if (source.kind !== 'git') {
      assert.equal(linuxToolTarget({ ...source, ownerId: undefined }, tab, 'Ubuntu'), false)
      assert.equal(linuxToolTarget(source, { ...tab, browserProfileId: 'other' }, 'Ubuntu'), false)
    }
  }
  assert.equal(linuxToolTarget({ ...shell, terminal: { distro: 'Debian' } }, tab, 'Ubuntu'), false)
  for (const kind of ['wsl', 'local', 'file', 'browser'] as const) assert.equal(linuxToolTarget({ kind, ownerId }, tab, 'Ubuntu'), false)
})

const draft = { beforeFirstEnter: false, approvalPending: false, explicitResumePending: false, panelMayBeOpen: false }
const base = { tabRunning: true, sessionRunning: true, acceptsInput: true, bracketedPaste: true, transition: false, heldInput: false,
  desktopTurn: false, screenIdle: true, draft, relay: null }
const copilot: LinuxPromptState = { ...base, other: null,
  copilot: { bound: true, idlePrompt: true, dialogOpen: false, trustClear: true, approvalOutsidePrompt: false },
  relay: { own: true, connected: true, idle: true } }
const other: LinuxPromptState = { ...base, copilot: null, other: { sameProcess: true, trustBlocked: false } }

test('an idle Linux prompt takes an unsent paste, for Copilot and for the other CLIs', () => {
  assert.equal(linuxPromptReady(copilot), true)
  assert.equal(linuxPromptReady(other), true)
  // A relay that has not answered yet says nothing against it, and neither does a session without one.
  assert.equal(linuxPromptReady({ ...copilot, relay: { own: true, connected: true, idle: undefined } }), true)
  assert.equal(linuxPromptReady({ ...copilot, relay: null }), true)
})

test('every doubt about a Linux prompt refuses the paste on its own', () => {
  const doubts: Record<string, Partial<LinuxPromptState>> = {
    'tab not running': { tabRunning: false },
    'process not running': { sessionRunning: false },
    'input closed': { acceptsInput: false },
    'no bracketed paste': { bracketedPaste: false },
    'session changing': { transition: true },
    'keys held': { heldInput: true },
    'Desktop turn': { desktopTurn: true },
    'screen not idle': { screenIdle: false },
    'no draft': { draft: null },
    'resume picker': { draft: { ...draft, beforeFirstEnter: true } },
    'answering an approval': { draft: { ...draft, approvalPending: true } },
    'resume pending': { draft: { ...draft, explicitResumePending: true } },
    'panel may be open': { draft: { ...draft, panelMayBeOpen: true } },
  }
  for (const [name, change] of Object.entries(doubts)) {
    assert.equal(linuxPromptReady({ ...copilot, ...change }), false, 'Copilot: ' + name)
    assert.equal(linuxPromptReady({ ...other, ...change }), false, 'other CLI: ' + name)
  }
  const copilotDoubts: Record<string, Partial<NonNullable<LinuxPromptState['copilot']>>> = {
    'conversation unknown': { bound: false },
    'no idle prompt': { idlePrompt: false },
    'dialog open': { dialogOpen: true },
    'folder trust not settled': { trustClear: false },
    'approval outside the prompt': { approvalOutsidePrompt: true },
  }
  for (const [name, change] of Object.entries(copilotDoubts)) {
    assert.equal(linuxPromptReady({ ...copilot, copilot: { ...copilot.copilot!, ...change } }), false, name)
  }
  assert.equal(linuxPromptReady({ ...other, other: { sameProcess: false, trustBlocked: false } }), false, 'input state of an earlier process')
  assert.equal(linuxPromptReady({ ...other, other: { sameProcess: true, trustBlocked: true } }), false, 'folder trust question')
  for (const relay of [{ own: false, connected: true, idle: true }, { own: true, connected: false, idle: true }, { own: true, connected: true, idle: false }]) {
    assert.equal(linuxPromptReady({ ...copilot, relay }), false, JSON.stringify(relay))
  }
  // The state has to describe one CLI.
  assert.equal(linuxPromptReady({ ...copilot, other: other.other }), false)
  assert.equal(linuxPromptReady({ ...copilot, copilot: null }), false)
})
