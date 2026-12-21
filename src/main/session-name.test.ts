import assert from 'node:assert/strict'
import test from 'node:test'
import { newSessionOptions, newSessionStartIn, newSessionTitle, worktreeNamePrefix, type StartInChoice } from './session-name.js'
import { worktreeNameFor } from './session-store-discovery.js'

test('an empty or missing new-session name means the default, and a typed one is trimmed and bounded', () => {
  assert.equal(newSessionTitle(undefined), null)
  assert.equal(newSessionTitle(null), null)
  assert.equal(newSessionTitle(''), null)
  assert.equal(newSessionTitle('   '), null)
  assert.equal(newSessionTitle('  Fix login  '), 'Fix login')
  assert.equal(newSessionTitle('x'.repeat(200)), 'x'.repeat(120))
  assert.throws(() => newSessionTitle(42), /Invalid session title/)
  assert.throws(() => newSessionTitle('x'.repeat(1001)), /Invalid session title/)
})

test('the dialog previews the same worktree name a launch uses, minus its random suffix', () => {
  assert.equal(worktreeNamePrefix('project'), 'desktop-project')
  assert.equal(worktreeNamePrefix('Fix login race'), 'desktop-fix-login-race')
  assert.equal(worktreeNamePrefix('!!'), 'desktop-session')
  for (const title of ['project', 'Fix login race', '  --Weird__Title!! (v2) ', 'a'.repeat(100)]) {
    assert.equal(worktreeNameFor(title, () => 'abc123'), `${worktreeNamePrefix(title)}-abc123`)
  }
})

test('each other CLI can choose a new worktree or an existing one, never both', () => {
  for (const cli of ['claude', 'codex', 'antigravity']) {
    assert.deepEqual(newSessionOptions({ cli, worktree: true }), { cli, worktree: true })
    assert.deepEqual(newSessionOptions({ cli, worktree: false }), { cli, worktree: false })
    assert.throws(() => newSessionOptions({ cli, worktree: true, worktreePath: 'existing' }), /Invalid session options/)
  }
})

test('a new session\'s choices are optional booleans; anything else is refused', () => {
  assert.deepEqual(newSessionOptions(undefined), {})
  assert.deepEqual(newSessionOptions(null), {})
  assert.deepEqual(newSessionOptions({}), {})
  assert.deepEqual(newSessionOptions({ worktree: true }), { worktree: true })
  assert.deepEqual(newSessionOptions({ worktree: false, extra: 1 }), { worktree: false })
  assert.deepEqual(newSessionOptions({ sharedOverrides: false }), { sharedOverrides: false })
  assert.deepEqual(newSessionOptions({ worktree: true, sharedOverrides: true }), { worktree: true, sharedOverrides: true })
  assert.throws(() => newSessionOptions({ sharedOverrides: 0 }), /Invalid session options/)
  assert.throws(() => newSessionOptions({ worktree: 'yes' }), /Invalid session options/)
  assert.throws(() => newSessionOptions([]), /Invalid session options/)
  assert.throws(() => newSessionOptions('worktree'), /Invalid session options/)
  assert.deepEqual(newSessionOptions({ worktreePath: 'D:\\repo.worktrees\\feature' }), { worktreePath: 'D:\\repo.worktrees\\feature' })
  assert.deepEqual(newSessionOptions({ worktree: false, worktreePath: 'D:\\wt' }), { worktree: false, worktreePath: 'D:\\wt' })
  assert.throws(() => newSessionOptions({ worktree: true, worktreePath: 'D:\\wt' }), /Invalid session options/, 'a new worktree and an existing one')
  for (const bad of ['', 42, 'D:\\a\nb', 'x'.repeat(4_097)]) assert.throws(() => newSessionOptions({ worktreePath: bad }), /Invalid session options/)
})

test('a WSL project always offers its existing worktrees and keeps the one chosen, whatever it resumes and whichever CLI runs', () => {
  const wsl = (choice: Partial<StartInChoice>) => newSessionStartIn({ wsl: true, fresh: false, worktree: null, worktreePath: null, defaultWorktree: false, ...choice })
  const chosen = '/home/u/repo.worktrees/feature'
  // `fresh` is false for Copilot in a project that took "continue" or the picker from the Desktop defaults, and true for
  // another CLI: switching between them in the dialog must not hide the list or drop the choice.
  for (const fresh of [false, true]) {
    assert.deepEqual(wsl({ fresh }), { offersExisting: true, existing: null, newWorktree: false, options: { worktree: false } })
    assert.deepEqual(wsl({ fresh, worktree: false, worktreePath: chosen }),
      { offersExisting: true, existing: chosen, newWorktree: false, options: { worktreePath: chosen } })
    assert.deepEqual(wsl({ fresh, worktree: true }), { offersExisting: true, existing: null, newWorktree: true, options: { worktree: true } })
    assert.deepEqual(wsl({ fresh, worktree: false }), { offersExisting: true, existing: null, newWorktree: false, options: { worktree: false } })
    // The project's own worktree setting does not apply in WSL: only a choice made in the dialog does.
    assert.deepEqual(wsl({ fresh, defaultWorktree: true }), { offersExisting: true, existing: null, newWorktree: false, options: { worktree: false } })
  }
  // What is sent is what main accepts: an existing worktree and a new one are never sent together.
  assert.deepEqual(newSessionOptions(wsl({ worktree: false, worktreePath: chosen }).options), { worktreePath: chosen })
})

test('a local project offers existing worktrees only for a new session, and sends only a choice made in the dialog', () => {
  const local = (choice: Partial<StartInChoice>) => newSessionStartIn({ wsl: false, fresh: true, worktree: null, worktreePath: null, defaultWorktree: false, ...choice })
  const chosen = 'D:\\repo.worktrees\\feature'
  assert.deepEqual(local({}), { offersExisting: true, existing: null, newWorktree: false, options: {} })
  assert.deepEqual(local({ defaultWorktree: true }), { offersExisting: true, existing: null, newWorktree: true, options: {} })
  assert.deepEqual(local({ defaultWorktree: true, worktree: false }), { offersExisting: true, existing: null, newWorktree: false, options: { worktree: false } })
  assert.deepEqual(local({ worktree: true }), { offersExisting: true, existing: null, newWorktree: true, options: { worktree: true } })
  assert.deepEqual(local({ worktree: false, worktreePath: chosen, defaultWorktree: true }),
    { offersExisting: true, existing: chosen, newWorktree: false, options: { worktreePath: chosen } })
  // Resuming an earlier session keeps the folder it ran in: nothing is offered and nothing is sent.
  assert.deepEqual(local({ fresh: false, worktree: true, worktreePath: chosen, defaultWorktree: true }),
    { offersExisting: false, existing: null, newWorktree: false, options: {} })
})
