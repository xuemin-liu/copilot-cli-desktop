import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeDesktopConfig, readRestoredTabs } from './desktop-config.js'
import { wslKey, wslKeyRoot } from './wsl-location.js'
import { linuxFoldersOverlap, MAX_LISTED_WSL_WORKTREES, savedWslWorktree, wslChosenWorktree, wslWorktreeChoice, wslWorktreeFolder, wslWorktreeHolding,
  wslWorktreeList } from './wsl-worktree-workspace.js'

const name = 'desktop-fix-login-abcdef'
const guid = '11111111-2222-3333-4444-555555555555'

test('a session starts only in the folder Linux made for this worktree', () => {
  const root = '/home/u/repo'
  assert.equal(wslWorktreeFolder({ path: `/home/u/repo.worktrees/${name}` }, name, root), `/home/u/repo.worktrees/${name}`)
  // Where worktrees are kept can be a link to another disk, so the folder above it has no fixed name.
  assert.equal(wslWorktreeFolder({ path: `/data/wt/${name}` }, name, root), `/data/wt/${name}`)
  for (const answer of [null, undefined, 'x', {}, { path: 42 }, { path: `/home/u/repo.worktrees/${name}/` }, { path: `repo.worktrees/${name}` },
    { path: `/home/u/repo.worktrees/../${name}` }, { path: '/home/u/repo.worktrees/desktop-other-abcdef' }, { path: `C:\\wt\\${name}` },
    { path: `/home/u/${name}\n` }, { path: '/' }]) {
    assert.equal(wslWorktreeFolder(answer, name, root), null, JSON.stringify(answer))
  }
  // Never the project it was made from, whatever that project's folder is called.
  assert.equal(wslWorktreeFolder({ path: `/home/u/${name}` }, name, `/home/u/${name}`), null)
})

test('only existing worktrees Desktop can show and open are taken from what Linux lists', () => {
  const root = '/home/u/repo'
  const good = { path: '/home/u/repo.worktrees/a', name: 'a', branch: 'feature/a' }
  const detached = { path: '/data/wt/b', name: 'b', branch: null }
  assert.deepEqual(wslWorktreeList([good, detached], root), [good, detached])
  // Only the three fields are kept.
  assert.deepEqual(wslWorktreeList([{ ...good, gitDir: '/x', issue: null }], root), [good])
  for (const answer of [null, undefined, 'x', 42, {}, { path: good.path }, { 0: good, length: 1 }]) {
    assert.deepEqual(wslWorktreeList(answer, root), [], JSON.stringify(answer))
  }
  const bad: unknown[] = [null, 'x', 42, [], {}, { ...good, path: root }, { ...good, path: '/' }, { ...good, path: 'repo.worktrees/a' },
    { ...good, path: 'C:\\wt\\a' }, { ...good, path: '/home/u/../a' }, { ...good, path: '/home/u/a/' }, { ...good, path: '/home/u/a\nb' }, { ...good, path: 42 },
    { ...good, name: '' }, { ...good, name: '   ' }, { ...good, name: 42 }, { ...good, name: 'a\u202eb' }, { ...good, name: 'a\nb' }, { ...good, name: 'a\u2028b' },
    { ...good, name: 'a\ud800' }, { ...good, name: 'n'.repeat(256) }, { ...good, name: undefined },
    { ...good, branch: '' }, { ...good, branch: ' ' }, { ...good, branch: 42 }, { ...good, branch: undefined }, { ...good, branch: 'x\u200fy' },
    { ...good, branch: 'x\u0007y' }, { ...good, branch: 'b'.repeat(1025) }]
  for (const entry of bad) assert.deepEqual(wslWorktreeList([entry], root), [], JSON.stringify(entry))
  // A bad entry is left out, never repaired, and the rest stay in the order Linux gave.
  assert.deepEqual(wslWorktreeList([bad[5], detached, ...bad, good], root), [detached, good])
  // The same folder twice is one choice: the first.
  assert.deepEqual(wslWorktreeList([good, { ...good, name: 'again', branch: null }, detached], root), [good, detached])
  // No more than the dialog lists, whatever Linux sends.
  const many = Array.from({ length: MAX_LISTED_WSL_WORKTREES + 30 }, (_, index) => ({ path: `/wt/w${index}`, name: `w${index}`, branch: null }))
  assert.deepEqual(wslWorktreeList(many, root), many.slice(0, MAX_LISTED_WSL_WORKTREES))
})

test('a session starts only in exactly the worktree that was chosen', () => {
  const root = '/home/u/repo'
  const chosen = '/home/u/repo.worktrees/a'
  const entry = { path: chosen, name: 'a', branch: 'feature/a' }
  assert.deepEqual(wslChosenWorktree([entry], chosen, root), entry)
  // The folder became a link to a sibling worktree after it was listed: Linux follows it and names the sibling.
  assert.equal(wslChosenWorktree([{ ...entry, path: '/home/u/repo.worktrees/b' }], chosen, root), null)
  // Not a worktree any more, more than one answer, or an answer Desktop cannot show.
  assert.equal(wslChosenWorktree([], chosen, root), null)
  assert.equal(wslChosenWorktree([entry, entry], chosen, root), null)
  assert.equal(wslChosenWorktree([entry, { path: '/home/u/repo.worktrees/b', name: 'b', branch: null }], chosen, root), null)
  assert.equal(wslChosenWorktree([{ ...entry, name: '' }], chosen, root), null)
  assert.equal(wslChosenWorktree(entry, chosen, root), null)
  assert.equal(wslChosenWorktree(null, chosen, root), null)
  // Never the workspace itself, even when Linux says so.
  assert.equal(wslChosenWorktree([{ ...entry, path: root }], root, root), null)

  assert.equal(wslWorktreeChoice(chosen, root), true)
  for (const path of [root, '/', '', 'repo.worktrees/a', 'D:\\repo.worktrees\\a', '/home/u/../a', '/home/u/a/', '/home/u/a\nb', 42, null, undefined]) {
    assert.equal(wslWorktreeChoice(path, root), false, JSON.stringify(path))
  }
})

test('the worktree saved with a WSL tab is kept only as something Desktop may show and ask Linux about', () => {
  const root = '/home/u/repo'
  const saved = { path: '/home/u/repo.worktrees/a', name: 'a', branch: 'feature/a' }
  assert.deepEqual(savedWslWorktree(saved, root), saved)
  assert.deepEqual(savedWslWorktree({ ...saved, branch: null, gitDir: '/x' }, root), { ...saved, branch: null })
  for (const value of [null, undefined, 'x', [saved], { ...saved, path: root }, { ...saved, path: '/' }, { ...saved, path: 'C:\\wt\\a' },
    { ...saved, path: '/home/u/../a' }, { ...saved, name: 'a\u202eb' }, { ...saved, name: '' }, { ...saved, branch: 'x\ny' }, { ...saved, branch: 42 }]) {
    assert.equal(savedWslWorktree(value, root), null, JSON.stringify(value))
  }

  // Only a tab of a WSL workspace can name one, and it is checked against that workspace's own folder.
  const tab = { title: 'In a worktree', lastSessionId: null, wslWorktree: saved }
  const delivery = { ...tab, issueDelivery: true }
  assert.equal(readRestoredTabs([delivery], root)[0]!.issueDelivery, true)
  assert.equal(readRestoredTabs([delivery])[0]!.issueDelivery, undefined)
  assert.equal(readRestoredTabs([{ ...delivery, sideChat: true }], root)[0]!.issueDelivery, undefined)
  assert.deepEqual(readRestoredTabs([tab], root)[0]!.wslWorktree, saved)
  const owner = '11111111-2222-3333-4444-555555555555'
  const creator = { ...tab, wslWorktreeOwner: owner }
  assert.equal(readRestoredTabs([creator], root)[0]!.wslWorktreeOwner, owner)
  assert.equal(readRestoredTabs([{ ...creator, sideChat: true }], root)[0]!.wslWorktreeOwner, undefined)
  assert.equal(readRestoredTabs([creator], saved.path)[0]!.wslWorktreeOwner, undefined)
  assert.equal(readRestoredTabs([creator])[0]!.wslWorktreeOwner, undefined)
  assert.equal(readRestoredTabs([{ ...creator, wslWorktreeOwner: 'tab-1' }], root)[0]!.wslWorktreeOwner, undefined)
  assert.equal(readRestoredTabs([tab])[0]!.wslWorktree, undefined, 'a project on this computer has no Linux worktree')
  assert.equal(readRestoredTabs([tab], saved.path)[0]!.wslWorktree, undefined, 'never the workspace folder itself')
  assert.equal(readRestoredTabs([{ ...tab, wslWorktree: { ...saved, path: 'D:\\repo' } }], root)[0]!.wslWorktree, undefined)
  // A side chat reopens in its main session's worktree, checked the same way.
  assert.deepEqual(readRestoredTabs([{ ...tab, sideChat: true }], root)[0]!.wslWorktree, saved)
  assert.equal(readRestoredTabs([{ ...tab, sideChat: true }])[0]!.wslWorktree, undefined)
  assert.equal(readRestoredTabs([{ ...tab, sideChat: true, wslWorktree: { ...saved, path: root } }], root)[0]!.wslWorktree, undefined)
  // The Windows worktree fields of the same tab are not filled from it.
  assert.equal(readRestoredTabs([tab], root)[0]!.launchWorktreePath, undefined)

  // Through the whole saved configuration: kept for a WSL workspace, dropped for a project on this computer.
  const config = normalizeDesktopConfig({
    version: 2,
    profiles: [
      { id: 'aaaaaaaaaaaaaaaa', name: 'Linux', path: null, wsl: { name: 'Ubuntu', guid, root }, tabs: [tab, { ...tab, title: 'Bad', wslWorktree: { ...saved, path: root } }] },
      { id: 'bbbbbbbbbbbbbbbb', name: 'Local', path: process.platform === 'win32' ? 'C:\\repo' : '/repo', tabs: [tab] },
    ],
  })
  const linuxTabs = config.profiles.find(profile => profile.wsl)!.tabs
  assert.deepEqual(linuxTabs.map(entry => entry.wslWorktree), [saved, undefined])
  assert.equal(config.profiles.find(profile => !profile.wsl)!.tabs[0]!.wslWorktree, undefined)
})

test('a Linux path belongs to the longest session worktree that holds it, on whole path parts', () => {
  const worktrees = ['/home/u/repo.worktrees/a', '/home/u/repo/.wt/inner', '/home/u/repo/.wt/inner/deeper']
  assert.equal(wslWorktreeHolding('/home/u/repo.worktrees/a', worktrees), '/home/u/repo.worktrees/a')
  assert.equal(wslWorktreeHolding('/home/u/repo.worktrees/a/src/x.ts', worktrees), '/home/u/repo.worktrees/a')
  // A sibling whose name only starts the same is another folder.
  assert.equal(wslWorktreeHolding('/home/u/repo.worktrees/ab/src/x.ts', worktrees), null)
  assert.equal(wslWorktreeHolding('/home/u/repo.worktrees/A/src/x.ts', worktrees), null, 'Linux tells names apart by case')
  // A worktree inside the workspace folder, and one inside that: the innermost wins.
  assert.equal(wslWorktreeHolding('/home/u/repo/.wt/inner/x', worktrees), '/home/u/repo/.wt/inner')
  assert.equal(wslWorktreeHolding('/home/u/repo/.wt/inner/deeper/x', worktrees), '/home/u/repo/.wt/inner/deeper')
  assert.equal(wslWorktreeHolding('/home/u/repo/src/x.ts', worktrees), null)
  assert.equal(wslWorktreeHolding('/home/u/repo/src/x.ts', []), null)
})

test('two Linux folders overlap when they are the same or one holds the other', () => {
  assert.equal(linuxFoldersOverlap('/home/u/repo', '/home/u/repo'), true)
  assert.equal(linuxFoldersOverlap('/home/u/repo', '/home/u/repo/sub'), true)
  assert.equal(linuxFoldersOverlap('/home/u/repo/sub', '/home/u/repo'), true)
  assert.equal(linuxFoldersOverlap('/', '/home/u/repo'), true)
  assert.equal(linuxFoldersOverlap('/home/u/repo', '/'), true)
  assert.equal(linuxFoldersOverlap('/home/u/repo', '/home/u/repo.worktrees/a'), false)
  assert.equal(linuxFoldersOverlap('/home/u/repo', '/home/u/repository'), false)
  assert.equal(linuxFoldersOverlap('/home/u/repo', '/home/u/Repo'), false)
})

test('a file tab key names a Linux folder only for its own distribution', () => {
  const target = { name: 'Ubuntu', guid, root: '/home/u/repo' }
  assert.equal(wslKeyRoot(target, wslKey(target)), '/home/u/repo')
  assert.equal(wslKeyRoot(target, wslKey({ ...target, root: '/home/u/repo.worktrees/a' })), '/home/u/repo.worktrees/a')
  // A folder name may hold a colon; the distribution's id never does.
  assert.equal(wslKeyRoot(target, wslKey({ ...target, root: '/data/a:b' })), '/data/a:b')
  for (const key of [wslKey({ ...target, guid: '99999999-2222-3333-4444-555555555555' }), 'wsl:' + guid, 'wsl:' + guid + ':', 'wsl:' + guid + ':relative',
    'wsl:' + guid + ':/a/../b', 'wsl:' + guid + ':C:\\repo', '/home/u/repo', 'C:\\repo', '', 42, null, undefined]) {
    assert.equal(wslKeyRoot(target, key), null, JSON.stringify(key))
  }
})
