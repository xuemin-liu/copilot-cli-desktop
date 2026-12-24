import assert from 'node:assert/strict'
import test from 'node:test'
import { newSessionOptions, newSessionStartIn, newSessionTitle, offersExistingWorktrees, worktreeNamePrefix, type StartInChoice } from './session-name.js'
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
  const chosen = '/home/u/repo.worktrees/feature'
  const wsl = (choice: Partial<StartInChoice>) => newSessionStartIn({ wsl: true, fresh: false, worktree: null, worktreePath: null, defaultWorktree: false, offered: [chosen], ...choice })
  // `fresh` is false for Copilot in a project that took "continue" or the picker from the Desktop defaults, and true for
  // another CLI: switching between them in the dialog must not hide the list or drop the choice.
  for (const fresh of [false, true]) {
    assert.equal(offersExistingWorktrees({ wsl: true, fresh }), true)
    assert.deepEqual(wsl({ fresh }), { existing: null, newWorktree: false, value: 'folder', options: { worktree: false } })
    assert.deepEqual(wsl({ fresh, worktree: false, worktreePath: chosen }),
      { existing: chosen, newWorktree: false, value: `existing:${chosen}`, options: { worktreePath: chosen } })
    assert.deepEqual(wsl({ fresh, worktree: true }), { existing: null, newWorktree: true, value: 'new', options: { worktree: true } })
    assert.deepEqual(wsl({ fresh, worktree: false }), { existing: null, newWorktree: false, value: 'folder', options: { worktree: false } })
    // The project's own worktree setting does not apply in WSL: only a choice made in the dialog does.
    assert.deepEqual(wsl({ fresh, defaultWorktree: true }), { existing: null, newWorktree: false, value: 'folder', options: { worktree: false } })
  }
  // What is sent is what main accepts: an existing worktree and a new one are never sent together.
  assert.deepEqual(newSessionOptions(wsl({ worktree: false, worktreePath: chosen }).options), { worktreePath: chosen })
})

test('a local project offers existing worktrees only for a new session, and sends only a choice made in the dialog', () => {
  const chosen = 'D:\\repo.worktrees\\feature'
  const local = (choice: Partial<StartInChoice>) => newSessionStartIn({ wsl: false, fresh: true, worktree: null, worktreePath: null, defaultWorktree: false, offered: [chosen], ...choice })
  assert.equal(offersExistingWorktrees({ wsl: false, fresh: true }), true)
  assert.equal(offersExistingWorktrees({ wsl: false, fresh: false }), false)
  assert.deepEqual(local({}), { existing: null, newWorktree: false, value: 'folder', options: {} })
  assert.deepEqual(local({ defaultWorktree: true }), { existing: null, newWorktree: true, value: 'new', options: {} })
  assert.deepEqual(local({ defaultWorktree: true, worktree: false }), { existing: null, newWorktree: false, value: 'folder', options: { worktree: false } })
  assert.deepEqual(local({ worktree: true }), { existing: null, newWorktree: true, value: 'new', options: { worktree: true } })
  assert.deepEqual(local({ worktree: false, worktreePath: chosen, defaultWorktree: true }),
    { existing: chosen, newWorktree: false, value: `existing:${chosen}`, options: { worktreePath: chosen } })
  // Resuming an earlier session keeps the folder it ran in: nothing is chosen and nothing is sent.
  assert.deepEqual(local({ fresh: false, worktree: true, worktreePath: chosen, defaultWorktree: true }),
    { existing: null, newWorktree: false, value: 'folder', options: {} })
})

test('the session starts in the folder the Start in list shows, also when the list changes under a choice', () => {
  const topic = '/home/u/topic'
  const others = Array.from({ length: 50 }, (_, index) => `/home/u/wt/w${index}`)
  for (const wsl of [true, false]) {
    // Choosing an existing worktree sets `worktree: false` with its path, as the list does.
    const at = (offered: readonly string[]) => newSessionStartIn({ wsl, fresh: true, worktree: false, worktreePath: topic, defaultWorktree: true, offered })
    const folder = { existing: null, newWorktree: false, value: 'folder', options: { worktree: false } }
    const shown = (start: ReturnType<typeof newSessionStartIn>) => start.value.startsWith('existing:') ? start.value.slice('existing:'.length) : null
    // Listed: shown as chosen, and sent.
    assert.deepEqual(at([topic, ...others]), { existing: topic, newWorktree: false, value: `existing:${topic}`, options: { worktreePath: topic } })
    // The list is being read again, came back without the worktree (fifty others fill it), or could not be read: the list
    // has no entry to show for it and falls back to the project folder, so the project folder is what starts.
    for (const offered of [[], others, [topic + '-2'], [topic.toUpperCase()]]) {
      const start = at(offered)
      assert.deepEqual(start, folder, JSON.stringify(offered.slice(0, 2)))
      assert.equal('worktreePath' in start.options, false)
    }
    // Whatever the list holds, the path that is sent is the one shown as chosen, and one that is shown is on the list.
    for (const offered of [[], others, [topic], [topic, ...others]]) {
      const start = at(offered)
      assert.equal(start.options.worktreePath ?? null, shown(start))
      assert.equal(start.existing, shown(start))
      if (start.existing !== null) assert.ok(offered.includes(start.existing))
    }
    // The choice is kept while it is not listed, and counts again once it is.
    assert.equal(at([]).existing, null)
    assert.equal(at([topic]).existing, topic)
  }
})
