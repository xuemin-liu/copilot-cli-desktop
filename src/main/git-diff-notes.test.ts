import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { classifyPrivateKeyLines } from './git-diff-lines.js'
import { inspectNotesDiff } from './git-notes-inspection.js'
import { emptyResult } from './git-process.js'
import {
  GitDiffNotesService,
  MAX_THREAD_MESSAGES,
  parseGitNotesRequest,
  removeWorkspaceGitDiffNotes,
  type GitDiffNotesChangedEvent,
  type GitDiffNotesDeps,
} from './git-diff-notes.js'
import type { GitDiffView, GitRepoStatusView } from './git-types.js'

const PROFILE = 'a1b2c3d4e5f60718'
const TAB_A = '11111111-1111-4111-8111-111111111111'
const TAB_B = '22222222-2222-4222-8222-222222222222'
const TAB_SHARED = '33333333-3333-4333-8333-333333333333'

const SAMPLE_HUNK = [
  'diff --git a/src/app.ts b/src/app.ts',
  '--- a/src/app.ts',
  '+++ b/src/app.ts',
  '@@ -10,3 +10,4 @@',
  ' const keep = 1',
  '-const oldVal = 2',
  '+const nextVal = compute()',
  '+const retryLimit = 3',
  ' export { keep }',
].join('\n')

function sampleWhole(hunk: string): string {
  return hunk.replace('@@ -10,3 +10,4 @@', '@@ -1,12 +1,13 @@' + '\n earlier'.repeat(9))
}

function inspect(view: GitDiffView, whole: string, wholeFile: boolean, truncated: boolean, originalPath: string | null = null) {
  return inspectNotesDiff(view, {
    entry: { kind: 'changed', originalPath }, root: '/repo/demo', signal: new AbortController().signal,
    runner: { run: async options => {
      options.onOutput?.('stdout', whole)
      return emptyResult({ exitCode: 0, stdoutTruncated: truncated })
    } },
  }, false, wholeFile)
}

function makeFixture(userData: string) {
  let currentHunk = SAMPLE_HUNK
  let currentWhole = sampleWhole(SAMPLE_HUNK)
  let stagedHunk = ''
  let stagedWhole = ''
  let workingExists = true
  let stagedExists = false
  let entryGen = 1
  let throwStaleOnce = false
  let wholeTruncated = false
  const tabs = new Map<string, { senderId: number; ownerId: string | undefined; detached: boolean }>([
    [TAB_A, { senderId: 10, ownerId: 'owner-a', detached: false }],
    [TAB_B, { senderId: 20, ownerId: 'owner-b', detached: false }],
    [TAB_SHARED, { senderId: 10, ownerId: undefined, detached: false }],
  ])
  const sharedAccess = new Set<string>(['session-a'])
  const changed: GitDiffNotesChangedEvent[] = []

  const deps: GitDiffNotesDeps = {
    userData,
    resolveTab: (_profileId, toolTabId, senderId) => {
      const found = tabs.get(toolTabId)
      if (!found || found.senderId !== senderId) return null
      return { ownerId: found.ownerId, detached: found.detached }
    },
    canAccessSharedTab: (sessionId) => sharedAccess.has(sessionId),
    resolveRepoFolder: async (_profileId, _senderId, repoId) => (
      repoId === 'repo-1' ? { folder: '/repo/demo', name: 'demo' } : null
    ),
    readRepoStatus: async (_profileId, _senderId, repoId): Promise<GitRepoStatusView> => ({
      repoId,
      generation: entryGen,
      summary: {
        id: repoId,
        name: 'demo',
        relativePath: '.',
        folder: '/repo/demo',
        kind: 'project',
        state: 'ready',
        branch: 'main',
        detached: false,
        merging: false,
        worktreeOf: null,
        upstream: null,
        ahead: 0,
        behind: 0,
        changeCount: (workingExists ? 1 : 0) + (stagedExists ? 1 : 0),
        generation: entryGen,
        headOid: 'a'.repeat(40),
        error: null,
        reviewItems: [],
        configHash: null,
        resolver: null,
      },
      truncated: false,
      totalEntries: (workingExists ? 1 : 0) + (stagedExists ? 1 : 0),
      staged: stagedExists ? [{ id: `e${entryGen}-s`, path: 'src/app.ts', kind: 'changed', index: 'M', worktree: '.', originalPath: null, isDirectory: false, submodule: false }] : [],
      unstaged: workingExists ? [{ id: `e${entryGen}-w`, path: 'src/app.ts', kind: 'changed', index: '.', worktree: 'M', originalPath: null, isDirectory: false, submodule: false }] : [],
      untracked: [],
      conflicted: [],
    }),
    readRepoDiff: async (_profileId, _senderId, _repoId, entryId, staged, wholeFile) => {
      if (throwStaleOnce) {
        throwStaleOnce = false
        entryGen++
        const err = new Error('The file list changed since you looked')
        err.name = 'GitStaleError'
        throw err
      }
      const text = staged ? (wholeFile ? stagedWhole : stagedHunk) : (wholeFile ? currentWhole : currentHunk)
      return inspect({
        entryId,
        path: 'src/app.ts',
        kind: 'text',
        text,
        truncated: wholeFile ? wholeTruncated : false,
        added: 2,
        deleted: 1,
      }, staged ? stagedWhole : currentWhole, wholeFile, wholeTruncated)
    },
    onChanged: event => changed.push(event),
  }
  const service = new GitDiffNotesService(deps)
  return {
    service,
    deps,
    tabs,
    sharedAccess,
    changed,
    setDiff(hunk: string, whole = sampleWhole(hunk)) { currentHunk = hunk; currentWhole = whole },
    setStagedDiff(hunk: string, whole = hunk) { stagedHunk = hunk; stagedWhole = whole; stagedExists = Boolean(hunk) },
    setWorkingExists(v: boolean) { workingExists = v },
    setStagedExists(v: boolean) { stagedExists = v },
    setThrowStaleOnce(v: boolean) { throwStaleOnce = v },
    setWholeTruncated(v: boolean) { wholeTruncated = v },
  }
}

test('line questions use the sending panel and verify the visible row against a fresh diff', async () => {
  const fx = makeFixture(tmpdir())
  const report = { profileId: PROFILE, toolTabId: TAB_SHARED, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false }
  const anchor = { side: 'new', line: 11, order: 6, quote: '+const nextVal = compute()' }
  const ask = (row = anchor, question = 'Why?') => fx.service.prepareLineQuestion(10, report, row, question)
  await assert.rejects(ask(), /open diff changed/)
  fx.service.reportDiffContext(10, report)
  fx.service.reportDiffContext(10, { ...report, toolTabId: TAB_A, path: 'another.ts' })
  assert.equal(fx.service.openDiffMatches('session-a', 'owner-a', 10, report), 'different')
  assert.match(await ask(), /new line 11[\s\S]*new:11 \+const nextVal = compute\(\)[\s\S]*Why\?/)
  assert.match(await ask({ side: 'old', line: 11, order: 5, quote: '-const oldVal = 2' }), /old line 11/)
  assert.match(await ask({ side: 'new', line: 10, order: 4, quote: ' const keep = 1' }), /new line 10/)
  for (const invalid of [{ side: 'old' }, { line: 12 }, { order: 4 }, { order: 4000 }, { quote: 'wrong' }]) {
    await assert.rejects(ask({ ...anchor, ...invalid }), /line changed|Invalid line/)
  }
  for (const text of ['   ', 'x'.repeat(2001)]) await assert.rejects(ask(anchor, text), /Invalid line/)
  await assert.rejects(fx.service.prepareLineQuestion(20, report, anchor, 'Why?'), /open diff changed/)
  await assert.rejects(fx.service.prepareLineQuestion(10, { ...report, staged: true }, anchor, 'Why?'), /open diff changed/)
  fx.setDiff(SAMPLE_HUNK.replace('compute()', 'other()'))
  await assert.rejects(ask(), /line changed/)
  fx.setDiff(SAMPLE_HUNK)
  const reading = ask()
  fx.service.reportDiffContext(10, { ...report, wholeFile: true })
  await assert.rejects(reading, /open diff changed/)
  assert.deepEqual(fx.changed, [], 'sending never creates or updates a saved note')
})

test('current -> add persists notes outside source code, deduplicates overlaps, and survives reload', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'git-notes-test-'))
  try {
    const fx = makeFixture(dir)
    fx.service.reportDiffContext(10, {
      profileId: PROFILE, toolTabId: TAB_A, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
    })
    fx.setThrowStaleOnce(true) // Must transparently retry status on GitStaleError
    const cur = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'current' }) as {
      open: boolean; contextId: string; diff: string; notes: unknown[]
    }
    assert.equal(cur.open, true)
    assert.match(cur.contextId, /^ctx-/)
    assert.match(cur.diff, /new:11 \+const nextVal = compute\(\)/)
    assert.deepEqual(cur.notes, [])

    const added = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
      action: 'add',
      contextId: cur.contextId,
      notes: [
        { side: 'new', startLine: 11, endLine: 12, title: 'Retry setup', body: 'Computes value with ghp_123456789012345678901234567890123456 masked' },
        { side: 'new', startLine: 12, endLine: 12, body: 'Overlaps previous note in same batch' },
        { side: 'new', startLine: 999, endLine: 999, body: 'Out of range line' },
      ],
    }) as { added: Array<{ id: string; body: string }>; skipped: Array<{ reason: string; existingNoteId?: string }> }

    assert.equal(added.added.length, 1)
    assert.doesNotMatch(added.added[0]!.body, /ghp_/)
    assert.match(added.added[0]!.body, /\[REDACTED\]/)
    assert.equal(added.skipped.length, 2)
    assert.equal(added.skipped[0]!.reason, 'already-noted')
    assert.equal(added.skipped[0]!.existingNoteId, added.added[0]!.id)
    assert.equal(added.skipped[1]!.reason, 'invalid-line-range')
    assert.equal(fx.changed.length, 1)

    // Second add on overlapping line skips instead of duplicating
    const second = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
      action: 'add',
      contextId: cur.contextId,
      notes: [{ side: 'new', startLine: 11, endLine: 11, body: 'Duplicate attempt' }],
    }) as { added: unknown[]; skipped: Array<{ reason: string; existingNoteId?: string }> }
    assert.equal(second.added.length, 0)
    assert.equal(second.skipped[0]!.reason, 'already-noted')
    assert.equal(second.skipped[0]!.existingNoteId, added.added[0]!.id)

    // Reload from disk in a fresh service instance
    const reloaded = new GitDiffNotesService(fx.deps)
    const fileNotes = await reloaded.getFileNotes(PROFILE, 10, 'repo-1', 'src/app.ts', false)
    assert.equal(fileNotes.notes.length, 1)
    assert.equal(fileNotes.notes[0]!.title, 'Retry setup')

    // Workspace cleanup deletes the persisted JSON file
    await reloaded.removeWorkspace(PROFILE)
    const files = await stat(join(dir, 'git-diff-notes')).catch(() => null)
    assert.ok(files)
    const afterCleanup = await reloaded.getFileNotes(PROFILE, 10, 'repo-1', 'src/app.ts', false)
    assert.equal(afterCleanup.notes.length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('add rejects stale context when diff content changes even if entryId is unchanged', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'git-notes-stale-'))
  try {
    const fx = makeFixture(dir)
    fx.service.reportDiffContext(10, {
      profileId: PROFILE, toolTabId: TAB_A, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
    })
    const cur = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'current' }) as { contextId: string }

    // Mutate diff text without bumping entryId
    fx.setDiff(SAMPLE_HUNK.replace('compute()', 'computeV2()'))
    await assert.rejects(
      () => fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
        action: 'add',
        contextId: cur.contextId,
        notes: [{ side: 'new', startLine: 11, endLine: 11, body: 'Should fail on changed diff' }],
      }),
      /diff content changed/i,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('independent old/new private-key classification redacts replaced multiline keys and markers outside hunk context', async () => {
  const replacedKeyWhole = [
    'diff --git a/src/cert.ts b/src/cert.ts',
    '--- a/src/cert.ts',
    '+++ b/src/cert.ts',
    '@@ -1,6 +1,6 @@',
    ' const cert = `',
    ' -----BEGIN RSA PRIVATE KEY-----',
    '-OLD_SECRET_LINE_1',
    '-OLD_SECRET_LINE_2',
    '- -----END RSA PRIVATE KEY-----',
    '+NEW_SECRET_LINE_1',
    '+NEW_SECRET_LINE_2',
    '+-----END RSA PRIVATE KEY-----',
    ' `',
  ].join('\n')
  const replacedKeyFixed = replacedKeyWhole.replace('- -----END', '------END')
  const redacted = classifyPrivateKeyLines(replacedKeyFixed)
  // Both old deleted payload AND new added payload must be redacted even though -END precedes +NEW_SECRET_LINE_1!
  assert.equal(redacted.has('old:3'), true)
  assert.equal(redacted.has('old:4'), true)
  assert.equal(redacted.has('new:3'), true)
  assert.equal(redacted.has('new:4'), true)

  // Marker outside hunk context: wholeFile has BEGIN at line 1, hunk only shows lines 5..6
  const dir = await mkdtemp(join(tmpdir(), 'git-notes-key-'))
  try {
    const fx = makeFixture(dir)
    const wholeWithEarlyBegin = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,6 +1,6 @@',
      ' -----BEGIN PRIVATE KEY-----',
      ' line2',
      ' line3',
      ' line4',
      '-OLD_MID_KEY_SECRET',
      '+NEW_MID_KEY_SECRET',
      ' -----END PRIVATE KEY-----',
    ].join('\n')
    const hunkMidKey = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -4,2 +4,2 @@',
      ' line4',
      '-OLD_MID_KEY_SECRET',
      '+NEW_MID_KEY_SECRET',
    ].join('\n')
    fx.setDiff(hunkMidKey, wholeWithEarlyBegin)
    fx.service.reportDiffContext(10, {
      profileId: PROFILE, toolTabId: TAB_A, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
    })
    const cur = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'current' }) as {
      contextId: string; diff: string; sensitive: boolean
    }
    assert.equal(cur.sensitive, false)
    assert.doesNotMatch(cur.diff, /OLD_MID_KEY_SECRET|NEW_MID_KEY_SECRET/)
    assert.match(cur.diff, /\[REDACTED PRIVATE KEY\]/)

    const linePrompt = () => fx.service.prepareLineQuestion(10, {
      profileId: PROFILE, toolTabId: TAB_A, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
    }, { side: 'new', line: 5, order: 6, quote: '+NEW_MID_KEY_SECRET' }, 'Why this change?')
    assert.doesNotMatch(await linePrompt(), /OLD_MID_KEY_SECRET|NEW_MID_KEY_SECRET/)
    assert.match(await linePrompt(), /\[REDACTED PRIVATE KEY\]/)

    // Adding a note on the deleted old line stores redacted: true and empty quote
    const added = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
      action: 'add',
      contextId: cur.contextId,
      notes: [{ side: 'old', startLine: 5, endLine: 5, body: 'Explains key rotation' }],
    }) as { added: Array<{ id: string; redacted: boolean; quote: string }> }
    assert.equal(added.added[0]!.redacted, true)
    assert.equal(added.added[0]!.quote, '')

    // If whole-file read is truncated, withhold diff consistently in current and Ask
    fx.setWholeTruncated(true)
    const curTrunc = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'current' }) as {
      sensitive: boolean; diff: string | null; truncated: boolean; withheldReason: string
    }
    assert.equal(curTrunc.sensitive, false)
    assert.equal(curTrunc.truncated, true)
    assert.equal(curTrunc.withheldReason, 'whole-file-truncated')
    assert.equal(curTrunc.diff, null)
    assert.match(await linePrompt(), /excerpt withheld.*whole file/i)
    const panel = await fx.service.getFileNotes(PROFILE, 10, 'repo-1', 'src/app.ts', false)
    assert.equal(panel.withheldReason, 'whole-file-truncated')
    await assert.rejects(fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
      action: 'add', contextId: cur.contextId, notes: [{ side: 'new', startLine: 5, endLine: 5, body: 'No guessing' }],
    }), /whole-file-truncated/)

    const asked = await fx.service.createQuestionFromUi({
      profileId: PROFILE, senderId: 10, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
      noteId: added.added[0]!.id, question: 'Why rotate ghp_123456789012345678901234567890123456?', targetSessionId: 'session-a',
    })
    assert.equal(asked.sensitive, false)
    assert.equal(asked.withheldReason, 'whole-file-truncated')
    assert.equal(asked.excerpt, null)
    // User question itself must also be masked before persistence
    const saved = await readFile(join(dir, 'git-diff-notes', `${(await import('node:crypto')).createHash('sha256').update(PROFILE).digest('hex')}.json`), 'utf8')
    assert.doesNotMatch(saved, /ghp_123456789012345678901234567890123456/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failed scan preserves stale notes and the context expires when only the redactions change', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-notes-verification-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const fx = makeFixture(dir)
  const report = { profileId: PROFILE, toolTabId: TAB_A, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false }
  fx.service.reportDiffContext(10, report)
  const current = () => fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'current' }) as Promise<{
    contextId: string; diff: string | null; sensitive: boolean; truncated: boolean; withheldReason: string | null
  }>
  const add = (contextId: string) => fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
    action: 'add', contextId, notes: [{ side: 'new', startLine: 11, endLine: 11, body: 'The calculation' }],
  })
  const panel = () => fx.service.getFileNotes(PROFILE, 10, 'repo-1', 'src/app.ts', false)
  const initial = await current()
  fx.setDiff(SAMPLE_HUNK, sampleWhole(SAMPLE_HUNK).replace(' earlier', ' -----BEGIN PRIVATE KEY-----'))
  assert.match((await current()).diff!, /REDACTED PRIVATE KEY/)
  await assert.rejects(add(initial.contextId), /diff content changed/)

  fx.setDiff(SAMPLE_HUNK)
  await add((await current()).contextId)
  const changed = SAMPLE_HUNK.replace('compute()', 'computeAgain()')
  fx.setDiff(changed)
  assert.equal((await panel()).notes[0]!.stale, true)
  fx.setDiff(SAMPLE_HUNK, sampleWhole(changed))
  const mismatch = await current()
  assert.equal(mismatch.withheldReason, 'snapshot-mismatch')
  assert.equal(mismatch.sensitive, false)
  assert.equal(mismatch.truncated, false)
  assert.equal(mismatch.diff, null)
  await assert.rejects(add(mismatch.contextId), /snapshot-mismatch/)
  const failed = await panel()
  assert.equal(failed.notes[0]!.stale, true)
  assert.equal(failed.withheldReason, 'snapshot-mismatch')
  fx.setDiff(SAMPLE_HUNK)
  assert.equal((await panel()).notes[0]!.stale, false)

  const read = fx.deps.readRepoDiff
  fx.deps.readRepoDiff = async (...args) => {
    const result = await read(...args)
    Reflect.deleteProperty(result, 'redactedKeys')
    return result
  }
  const unverified = await current()
  assert.equal(unverified.withheldReason, 'unavailable')
  assert.equal(unverified.diff, null)
  await assert.rejects(add(unverified.contextId), /unavailable/)
})

test('partial staging keeps working-tree notes intact and only migrates disappeared anchors without overlap', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'git-notes-stage-'))
  try {
    const fx = makeFixture(dir)
    const workingBoth = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,3 +1,5 @@',
      ' const a = 1',
      '+const hunkOne = true',
      ' const b = 2',
      '+const hunkTwo = true',
      ' const c = 3',
    ].join('\n')
    fx.setDiff(workingBoth)
    fx.service.reportDiffContext(10, {
      profileId: PROFILE, toolTabId: TAB_A, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
    })
    const cur = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'current' }) as { contextId: string }
    await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
      action: 'add',
      contextId: cur.contextId,
      notes: [
        { side: 'new', startLine: 2, endLine: 2, body: 'Note on hunkOne' },
        { side: 'new', startLine: 4, endLine: 4, body: 'Note on hunkTwo' },
      ],
    })

    // User stages ONLY hunkOne: hunkTwo stays in working tree, hunkOne moves to staged
    const workingRemaining = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -2,2 +2,3 @@',
      ' const b = 2',
      '+const hunkTwo = true',
      ' const c = 3',
    ].join('\n')
    const stagedPart = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,2 +1,3 @@',
      ' const a = 1',
      '+const hunkOne = true',
      ' const b = 2',
    ].join('\n')
    fx.setDiff(workingRemaining, workingRemaining.replace('@@ -2,2 +2,3 @@', '@@ -1,3 +1,4 @@\n const a = 1'))
    fx.setStagedDiff(stagedPart)

    const stagedView = await fx.service.getFileNotes(PROFILE, 10, 'repo-1', 'src/app.ts', true)
    assert.equal(stagedView.notes.length, 1)
    assert.equal(stagedView.notes[0]!.body, 'Note on hunkOne')

    const workingView = await fx.service.getFileNotes(PROFILE, 10, 'repo-1', 'src/app.ts', false)
    assert.equal(workingView.notes.length, 1)
    assert.equal(workingView.notes[0]!.body, 'Note on hunkTwo')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('reply enforces strict session/question binding, rejects duplicates, and reserves thread reply capacity', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'git-notes-thread-'))
  try {
    const fx = makeFixture(dir)
    fx.service.reportDiffContext(10, {
      profileId: PROFILE, toolTabId: TAB_A, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
    })
    const cur = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'current' }) as { contextId: string }
    const added = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
      action: 'add',
      contextId: cur.contextId,
      notes: [{ side: 'new', startLine: 11, endLine: 11, body: 'Initial note' }],
    }) as { added: Array<{ id: string }> }
    const noteId = added.added[0]!.id

    const q1 = await fx.service.createQuestionFromUi({
      profileId: PROFILE, senderId: 10, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
      noteId, question: 'Why compute()?', targetSessionId: 'session-a',
    })
    // Cross-session reply rejected
    await assert.rejects(
      () => fx.service.handleCliRequest('session-b', PROFILE, 'owner-b', {
        action: 'reply', noteId, questionId: q1.questionId, text: 'Hijack attempt',
      }),
      /different session/i,
    )
    // Valid reply succeeds and marks answered
    const r1 = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
      action: 'reply', noteId, questionId: q1.questionId, text: 'Because caching avoids recomputing.',
    }) as { questionId: string; reply: { text: string } }
    assert.equal(r1.questionId, q1.questionId)
    assert.match(r1.reply.text, /caching/)

    // Duplicate reply to already-answered question rejected
    await assert.rejects(
      () => fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
        action: 'reply', noteId, questionId: q1.questionId, text: 'Second reply',
      }),
      /already been answered/i,
    )

    // Ambiguous omitted questionId when 2 pending questions exist
    const q2 = await fx.service.createQuestionFromUi({
      profileId: PROFILE, senderId: 10, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
      noteId, question: 'Second question', targetSessionId: 'session-a',
    })
    const q3 = await fx.service.createQuestionFromUi({
      profileId: PROFILE, senderId: 10, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
      noteId, question: 'Third question', targetSessionId: 'session-a',
    })
    await assert.rejects(
      () => fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
        action: 'reply', noteId, text: 'Ambiguous reply',
      }),
      /Specify questionId/i,
    )
    await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'reply', noteId, questionId: q2.questionId, text: 'Ans 2' })
    await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'reply', noteId, questionId: q3.questionId, text: 'Ans 3' })

    // Fill thread up to MAX_THREAD_MESSAGES (20): 6 messages exist; add 7 more pairs (= 14) -> 20 total
    for (let i = 0; i < (MAX_THREAD_MESSAGES - 6) / 2; i++) {
      const q = await fx.service.createQuestionFromUi({
        profileId: PROFILE, senderId: 10, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
        noteId, question: `Question ${i}`, targetSessionId: 'session-a',
      })
      await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
        action: 'reply', noteId, questionId: q.questionId, text: `Reply ${i}`,
      })
    }
    // Next question must be rejected so reply capacity is never violated
    await assert.rejects(
      () => fx.service.createQuestionFromUi({
        profileId: PROFILE, senderId: 10, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
        noteId, question: 'Overflow question', targetSessionId: 'session-a',
      }),
      /thread limit/i,
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('two-owner isolation and late clear ignored after detach to a new renderer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'git-notes-owners-'))
  try {
    const fx = makeFixture(dir)
    fx.service.reportDiffContext(10, {
      profileId: PROFILE, toolTabId: TAB_A, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
    })
    // Owner B cannot see Owner A's private Git tab
    const bCurrent = await fx.service.handleCliRequest('session-b', PROFILE, 'owner-b', { action: 'current' }) as { open: boolean }
    assert.equal(bCurrent.open, false)

    // Simulate pop-out: TAB_A moves from sender 10 to detached sender 99
    fx.tabs.set(TAB_A, { senderId: 99, ownerId: 'owner-a', detached: true })
    fx.service.reportDiffContext(99, {
      profileId: PROFILE, toolTabId: TAB_A, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
    })
    // Late clear from old sender 10 must be ignored
    fx.service.reportDiffContext(10, null, { profileId: PROFILE, toolTabId: TAB_A })
    const aCurrent = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'current' }) as { open: boolean }
    assert.equal(aCurrent.open, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('parseGitNotesRequest rejects unknown actions, unexpected fields, and invalid bounds', () => {
  assert.throws(() => parseGitNotesRequest({ action: 'unknown' }), /Unknown git-notes action/)
  assert.throws(() => parseGitNotesRequest({ action: 'current', extra: 1 }), /Unexpected field/)
  assert.throws(() => parseGitNotesRequest({ action: 'add', contextId: 'bad', notes: [] }), /valid contextId/)
  assert.throws(() => parseGitNotesRequest({ action: 'add', contextId: 'ctx-0123456789abcdef', notes: [{ side: 'new', startLine: 10, endLine: 5, body: 'bad' }] }), /Invalid note endLine/)
  assert.throws(() => parseGitNotesRequest({ action: 'reply', noteId: 'bad', text: 'hi' }), /Invalid noteId/)
})

test('old-side anchoring rejects context lines so old: matches GitDiffView deleted-only coordinates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'git-notes-old-side-'))
  try {
    const fx = makeFixture(dir)
    fx.service.reportDiffContext(10, {
      profileId: PROFILE, toolTabId: TAB_A, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
    })
    const cur = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'current' }) as { contextId: string }
    // In SAMPLE_HUNK: old line 10 is context (' const keep = 1'), old line 11 is deleted ('-const oldVal = 2'), old line 12 is context (' export { keep }').
    const res = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
      action: 'add',
      contextId: cur.contextId,
      notes: [
        { side: 'old', startLine: 11, endLine: 12, body: 'Ends on context line' },
        { side: 'old', startLine: 11, endLine: 11, body: 'Deleted line only' },
      ],
    }) as { added: Array<{ side: string; startLine: number; endLine: number }>; skipped: Array<{ reason: string }> }
    assert.equal(res.skipped.length, 1)
    assert.equal(res.skipped[0]!.reason, 'invalid-line-range')
    assert.equal(res.added.length, 1)
    assert.deepEqual({ side: res.added[0]!.side, startLine: res.added[0]!.startLine, endLine: res.added[0]!.endLine }, { side: 'old', startLine: 11, endLine: 11 })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('transient store read failure does not overwrite existing notes and failed saves leave no phantom cache entries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'git-notes-durability-'))
  try {
    // 1. Call current first so ENOENT initializes the empty cache cleanly on Linux and Windows,
    //    then obstruct the notes directory so the add save fails with EEXIST/ENOTDIR.
    const fx = makeFixture(dir)
    fx.service.reportDiffContext(10, {
      profileId: PROFILE, toolTabId: TAB_A, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
    })
    const cur = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'current' }) as { contextId: string }
    const blockedPath = join(dir, 'git-diff-notes')
    await writeFile(blockedPath, 'obstructing file', 'utf8')
    await assert.rejects(() => fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
      action: 'add',
      contextId: cur.contextId,
      notes: [{ side: 'new', startLine: 11, endLine: 11, body: 'First attempt fails save' }],
    }))
    // Remove obstruction and retry identical request: must persist (not return already-noted!)
    await rm(blockedPath, { force: true })
    const retried = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
      action: 'add',
      contextId: cur.contextId,
      notes: [{ side: 'new', startLine: 11, endLine: 11, body: 'First attempt fails save' }],
    }) as { added: Array<{ id: string }>; skipped: unknown[] }
    assert.equal(retried.added.length, 1)
    assert.equal(retried.skipped.length, 0)

    // 2. Corrupt/unreadable existing store must propagate error and NOT cache an empty workspace that erases prior notes
    const storeFile = join(dir, 'git-diff-notes', `${createHash('sha256').update(PROFILE).digest('hex')}.json`)
    const originalBytes = await readFile(storeFile, 'utf8')
    await writeFile(storeFile, '{corrupt-transient', 'utf8')
    const fresh = new GitDiffNotesService(fx.deps)
    fresh.reportDiffContext(10, {
      profileId: PROFILE, toolTabId: TAB_A, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
    })
    await assert.rejects(() => fresh.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'current' }))
    // Restore readable file; fresh service must reload note 1 and preserve it when adding note 2
    await writeFile(storeFile, originalBytes, 'utf8')
    const cur2 = await fresh.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'current' }) as { contextId: string; notes: unknown[] }
    assert.equal(cur2.notes.length, 1)
    await fresh.handleCliRequest('session-a', PROFILE, 'owner-a', {
      action: 'add',
      contextId: cur2.contextId,
      notes: [{ side: 'new', startLine: 12, endLine: 12, body: 'Second note' }],
    })
    const finalNotes = await fresh.getFileNotes(PROFILE, 10, 'repo-1', 'src/app.ts', false)
    assert.equal(finalNotes.notes.length, 2)

    // 3. Unconditional on-disk cleanup removes the persisted file even before any service instance is created
    await removeWorkspaceGitDiffNotes(dir, PROFILE)
    await assert.rejects(() => stat(storeFile), { code: 'ENOENT' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('hunk header source suffix is stripped and staged rename from sensitive originalPath is withheld', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'git-notes-hunk-rename-'))
  try {
    const fx = makeFixture(dir)
    const wholeWithKey = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,7 +1,7 @@',
      ' -----BEGIN PRIVATE KEY-----',
      ' SyntheticPayloadRow',
      ' line3',
      ' line4',
      ' line5',
      '-OLD_LINE_6',
      '+NEW_LINE_6',
      ' -----END PRIVATE KEY-----',
    ].join('\n')
    const hunkWithHeaderSuffix = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -3,5 +3,5 @@ SyntheticPayloadRow',
      ' line3',
      ' line4',
      ' line5',
      '-OLD_LINE_6',
      '+NEW_LINE_6',
      ' -----END PRIVATE KEY-----',
    ].join('\n')
    fx.setDiff(hunkWithHeaderSuffix, wholeWithKey)
    fx.service.reportDiffContext(10, {
      profileId: PROFILE, toolTabId: TAB_A, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
    })
    const cur = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'current' }) as { diff: string }
    assert.doesNotMatch(cur.diff, /SyntheticPayloadRow|OLD_LINE_6|NEW_LINE_6/)
    assert.match(cur.diff, /@@ -3,5 \+3,5 @@/)

    // Staged rename from .env -> config.txt must be treated as sensitive across current, add, and Ask
    const renameDeps: GitDiffNotesDeps = {
      ...fx.deps,
      readRepoStatus: async (_p, _s, repoId) => ({
        repoId,
        generation: 1,
        summary: {
          id: repoId, name: 'demo', relativePath: '.', folder: '/repo/demo', kind: 'project', state: 'ready',
          branch: 'main', detached: false, merging: false, worktreeOf: null, upstream: null, ahead: 0, behind: 0,
          changeCount: 1, generation: 1, headOid: 'a'.repeat(40), error: null, reviewItems: [], configHash: null, resolver: null,
        },
        truncated: false,
        totalEntries: 1,
        staged: [{ id: 'e1-r', path: 'config.txt', originalPath: '.env', kind: 'renamed', index: 'R', worktree: '.', isDirectory: false, submodule: false }],
        unstaged: [],
        untracked: [],
        conflicted: [],
      }),
      readRepoDiff: async () => inspect({
        entryId: 'e1-r',
        path: 'config.txt',
        kind: 'text',
        text: ['diff --git a/.env b/.env', '--- a/.env', '+++ /dev/null', '@@ -1 +0,0 @@', '-API_SETTING=super_secret_value', 'diff --git a/config.txt b/config.txt', '--- /dev/null', '+++ b/config.txt', '@@ -0,0 +1 @@', '+API_SETTING=super_secret_value'].join('\n'),
        truncated: false,
        added: 1,
        deleted: 1,
      }, '', false, false, '.env'),
    }
    const renameSvc = new GitDiffNotesService(renameDeps)
    renameSvc.reportDiffContext(10, {
      profileId: PROFILE, toolTabId: TAB_A, repoId: 'repo-1', path: 'config.txt', staged: true, wholeFile: false,
    })
    const renameCur = await renameSvc.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'current' }) as {
      contextId: string; sensitive: boolean; diff: string | null; withheldReason: string
    }
    assert.equal(renameCur.sensitive, true)
    assert.equal(renameCur.withheldReason, 'sensitive-path')
    assert.equal(renameCur.diff, null)
    const renameAdded = await renameSvc.handleCliRequest('session-a', PROFILE, 'owner-a', {
      action: 'add',
      contextId: renameCur.contextId,
      notes: [{ side: 'old', startLine: 1, endLine: 1, body: 'Explains moved config' }],
    }) as { added: Array<{ id: string; redacted: boolean; quote: string }> }
    assert.equal(renameAdded.added[0]!.redacted, true)
    assert.equal(renameAdded.added[0]!.quote, '')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('combined conflict diffs withhold content instead of exposing multiline private keys', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'git-notes-combined-diff-'))
  try {
    const fx = makeFixture(dir)
    const combinedDiffText = [
      'diff --cc src/app.ts',
      'index 1111111,2222222..3333333',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@@ -1,4 -1,4 +1,9 @@@',
      '  -----BEGIN PRIVATE KEY-----',
      '++<<<<<<< HEAD',
      ' +SYNTHETIC_CONFLICT_PAYLOAD_A',
      '++=======',
      '+ SYNTHETIC_CONFLICT_PAYLOAD_B',
      '++>>>>>>> feature',
      '  -----END PRIVATE KEY-----',
    ].join('\n')
    const conflictDeps: GitDiffNotesDeps = {
      ...fx.deps,
      readRepoStatus: async (_p, _s, repoId) => ({
        repoId,
        generation: 1,
        summary: {
          id: repoId, name: 'demo', relativePath: '.', folder: '/repo/demo', kind: 'project', state: 'ready',
          branch: 'main', detached: false, merging: true, worktreeOf: null, upstream: null, ahead: 0, behind: 0,
          changeCount: 1, generation: 1, headOid: 'a'.repeat(40), error: null, reviewItems: [], configHash: null, resolver: null,
        },
        truncated: false,
        totalEntries: 1,
        staged: [],
        unstaged: [],
        untracked: [],
        conflicted: [{ id: 'e1-u', path: 'src/app.ts', originalPath: null, kind: 'unmerged', index: 'U', worktree: 'U', isDirectory: false, submodule: false }],
      }),
      readRepoDiff: async () => inspect({
        entryId: 'e1-u',
        path: 'src/app.ts',
        kind: 'text',
        text: combinedDiffText,
        truncated: false,
        added: 4,
        deleted: 0,
      }, combinedDiffText, false, false),
    }
    const svc = new GitDiffNotesService(conflictDeps)
    svc.reportDiffContext(10, {
      profileId: PROFILE, toolTabId: TAB_A, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
    })
    const cur = await svc.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'current' }) as {
      sensitive: boolean; diff: string | null; withheldReason: string
    }
    assert.equal(cur.sensitive, false)
    assert.equal(cur.withheldReason, 'combined-diff')
    assert.equal(cur.diff, null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('restoring previously removed lines does not re-anchor an unanchored note over an existing anchored note', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'git-notes-restore-overlap-'))
  try {
    const fx = makeFixture(dir)
    const twoLineDiff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -0,0 +1,2 @@',
      '+const first = 1',
      '+const second = 2',
    ].join('\n')
    const oneLineDiff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -0,0 +1,1 @@',
      '+const first = 1',
    ].join('\n')

    fx.setDiff(twoLineDiff)
    fx.service.reportDiffContext(10, {
      profileId: PROFILE, toolTabId: TAB_A, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
    })
    const cur1 = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'current' }) as { contextId: string }
    const addA = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
      action: 'add',
      contextId: cur1.contextId,
      notes: [{ side: 'new', startLine: 1, endLine: 2, body: 'Note A on lines 1-2' }],
    }) as { added: Array<{ id: string }> }
    const noteAId = addA.added[0]!.id

    // Remove line 2 -> Note A becomes unanchored.
    fx.setDiff(oneLineDiff)
    const cur2 = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'current' }) as {
      contextId: string; notes: Array<{ id: string; unanchored?: boolean }>
    }
    assert.equal(cur2.notes.find(n => n.id === noteAId)?.unanchored, true)

    // Add Note B on line 1 while Note A is unanchored.
    const addB = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
      action: 'add',
      contextId: cur2.contextId,
      notes: [{ side: 'new', startLine: 1, endLine: 1, body: 'Note B on line 1' }],
    }) as { added: Array<{ id: string }> }
    const noteBId = addB.added[0]!.id

    // Restore line 2 -> Note B must keep its anchor and Note A must stay unanchored rather than overlapping Note B.
    fx.setDiff(twoLineDiff)
    const afterRestore = await fx.service.getFileNotes(PROFILE, 10, 'repo-1', 'src/app.ts', false)
    const noteA = afterRestore.notes.find(n => n.id === noteAId)!
    const noteB = afterRestore.notes.find(n => n.id === noteBId)!
    assert.equal(noteB.unanchored, false)
    assert.equal(noteB.stale, false)
    assert.equal(noteA.unanchored, true)
    assert.equal(noteA.stale, true)

    // Even if line 2's text changes (stale-in-place branch), Note A still must not re-anchor over Note B.
    const modifiedLine2Diff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -0,0 +1,2 @@',
      '+const first = 1',
      '+const second = 200',
    ].join('\n')
    fx.setDiff(modifiedLine2Diff)
    const afterModified = await fx.service.getFileNotes(PROFILE, 10, 'repo-1', 'src/app.ts', false)
    assert.equal(afterModified.notes.find(n => n.id === noteBId)?.unanchored, false)
    assert.equal(afterModified.notes.find(n => n.id === noteAId)?.unanchored, true)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('single add call persists multiple non-overlapping notes across multiple hunks while skipping intra-batch overlaps', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'git-notes-multi-hunk-'))
  try {
    const fx = makeFixture(dir)
    const multiHunkDiff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,3 +1,3 @@',
      ' const a = 1',
      '-const b = 2',
      '+const b = guardInput()',
      ' const c = 3',
      '@@ -20,2 +20,4 @@',
      ' const x = 10',
      '+const y = retryFetch()',
      '+const z = logResult(y)',
      ' const w = 30',
    ].join('\n')
    fx.setDiff(multiHunkDiff, multiHunkDiff.replace('@@ -1,3 +1,3 @@', '@@ -1,21 +1,23 @@')
      .replace('@@ -20,2 +20,4 @@', Array(16).fill(' unchanged').join('\n')))
    fx.service.reportDiffContext(10, {
      profileId: PROFILE, toolTabId: TAB_A, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
    })
    const cur = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'current' }) as { contextId: string }
    const res = await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
      action: 'add',
      contextId: cur.contextId,
      notes: [
        { side: 'new', startLine: 2, endLine: 2, title: 'Hunk 1', body: 'Guards invalid input' },
        { side: 'old', startLine: 2, endLine: 2, title: 'Deleted line', body: 'Old static assignment removed' },
        { side: 'new', startLine: 21, endLine: 22, title: 'Hunk 2', body: 'Retries transient fetch and logs' },
        { side: 'new', startLine: 22, endLine: 22, title: 'Overlap', body: 'Should be skipped as already-noted' },
      ],
    }) as { added: Array<{ title?: string; side: string; startLine: number; endLine: number }>; skipped: Array<{ reason: string }> }
    assert.equal(res.added.length, 3)
    assert.equal(res.skipped.length, 1)
    assert.equal(res.skipped[0]!.reason, 'already-noted')
    const persisted = await fx.service.getFileNotes(PROFILE, 10, 'repo-1', 'src/app.ts', false)
    assert.equal(persisted.notes.length, 3)
    assert.deepEqual(persisted.notes.map(n => n.title), ['Hunk 1', 'Deleted line', 'Hunk 2'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('openDiffMatches compares the clicked diff with the one the session would read, and never writes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'git-notes-test-'))
  try {
    const { service } = makeFixture(dir)
    const asked = { profileId: PROFILE, toolTabId: TAB_SHARED, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false }
    const match = (value = asked) => service.openDiffMatches('session-a', 'owner-a', 10, value)
    assert.equal(match(), 'missing')
    assert.equal(match(), 'missing', 'asking reports nothing')
    service.reportDiffContext(10, asked)
    assert.equal(match(), 'same')
    assert.equal(service.openDiffMatches('session-b', 'owner-b', 10, asked), 'missing', 'a session that cannot read the shared tab')
    for (const patch of [{ path: 'src/b.ts' }, { staged: true }, { wholeFile: true }, { repoId: 'repo-2' }]) assert.equal(match({ ...asked, ...patch }), 'different')
    // The session's own tab comes first, whichever was reported last.
    service.reportDiffContext(10, { ...asked, toolTabId: TAB_A, repoId: 'repo-2' })
    service.reportDiffContext(10, asked)
    assert.equal(match(), 'different', 'the same relative path in another repository')
    service.reportDiffContext(10, { ...asked, toolTabId: TAB_A })
    assert.equal(match(), 'same')
    service.reportDiffContext(10, null, { profileId: PROFILE, toolTabId: TAB_SHARED })
    assert.equal(match(), 'missing', 'the panel is loading the diff again')
  } finally { await rm(dir, { recursive: true, force: true }) }
})
