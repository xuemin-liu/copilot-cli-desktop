import assert from 'node:assert/strict'
import test from 'node:test'
import { assertLocalSessionOptions, newSessionOptions, newSessionTitle, worktreeNamePrefix } from './session-name.js'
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

test('another CLI may ask for a new worktree, which only a WSL project gives it', () => {
  // A WSL worktree is a workspace of its own, for any CLI. The parser no longer decides this without knowing the project.
  for (const cli of ['claude', 'codex', 'antigravity']) {
    assert.deepEqual(newSessionOptions({ cli, worktree: true }), { cli, worktree: true })
    // In a local project the desktop makes new worktrees through a Copilot option only.
    assert.throws(() => assertLocalSessionOptions(newSessionOptions({ cli, worktree: true })), /Invalid session options/)
    assert.doesNotThrow(() => assertLocalSessionOptions(newSessionOptions({ cli, worktree: false })))
    assert.doesNotThrow(() => assertLocalSessionOptions(newSessionOptions({ cli })))
    assert.doesNotThrow(() => assertLocalSessionOptions(newSessionOptions({ cli, worktreePath: 'D:\\wt' })))
  }
  assert.doesNotThrow(() => assertLocalSessionOptions(newSessionOptions({ worktree: true })))
  assert.doesNotThrow(() => assertLocalSessionOptions(newSessionOptions({ cli: 'copilot', worktree: true })))
  assert.doesNotThrow(() => assertLocalSessionOptions({}))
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
