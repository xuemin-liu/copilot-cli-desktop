import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parseSessionCommand } from './wsl-session-command.js'
import { classifyPrivateKeyLines } from './git-diff-lines.js'
import { inspectNotesDiff } from './git-notes-inspection.js'
import { emptyResult } from './git-process.js'
import {
  GitDiffNotesService,
  MAX_NOTE_QUOTE_CHARS,
  MAX_NOTES_PER_WORKSPACE,
  fileBucketKey,
  MAX_THREAD_MESSAGES,
  gitDiffNotesStorePath,
  parseGitNotesRequest,
  removeWorkspaceGitDiffNotes,
  type GitDiffNote,
  type GitDiffNotesChangedEvent,
  type GitDiffNotesDeps,
} from './git-diff-notes.js'
import type { GitDiffView, GitProjectView, GitRepoStatusView } from './git-types.js'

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
  const closedSessions = new Set<string>()
  let sessionFolder: string | null = null
  const changed: GitDiffNotesChangedEvent[] = []
  /** Git reads that main holds itself, by subscriber. */
  const held = new Set<number>()

  const deps: GitDiffNotesDeps = {
    userData,
    resolveTab: (_profileId, toolTabId, senderId) => {
      const found = tabs.get(toolTabId)
      if (!found || found.senderId !== senderId) return null
      return { ownerId: found.ownerId, detached: found.detached }
    },
    tabOwner: (_profileId, toolTabId) => tabs.get(toolTabId) ?? null,
    canAccessSharedTab: (sessionId) => sharedAccess.has(sessionId),
    sessionExists: (sessionId) => !closedSessions.has(sessionId),
    sessionFolder: () => sessionFolder,
    openReads: async (_profileId, subscriberId) => {
      held.add(subscriberId)
      return { repos: [{ id: 'repo-1', folder: '/repo/demo' }] } as GitProjectView
    },
    closeReads: (_profileId, subscriberId) => { held.delete(subscriberId) },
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
    closedSessions,
    changed,
    held,
    askInput: () => ({
      profileId: PROFILE, senderId: 10, toolTabId: TAB_A, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false,
      tabId: 'session-a', recipientId: 'conversation-a', diffHash: createHash('sha256').update(['text', '0', currentHunk].join('\0')).digest('hex'),
    }),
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

    const secret = await fx.service.createQuestionFromUi({
      ...fx.askInput(), target: { kind: 'line', side: 'new', line: 5, text: '+NEW_MID_KEY_SECRET' }, question: 'Why change this?',
    })
    assert.equal(secret.sensitive, false)
    assert.equal(secret.note.redacted, true)
    assert.equal(secret.excerpt, null)
    assert.equal(secret.note.quote, '')
    secret.release()
    assert.doesNotMatch(await readFile(gitDiffNotesStorePath(dir, PROFILE), 'utf8'), /NEW_MID_KEY_SECRET/)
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
    await assert.rejects(fx.service.createQuestionFromUi({
      ...fx.askInput(), target: { kind: 'line', side: 'new', line: 4, text: ' line4' }, question: 'What changed?',
    }), /whole-file-truncated/)
    await assert.rejects(fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
      action: 'add', contextId: cur.contextId, notes: [{ side: 'new', startLine: 5, endLine: 5, body: 'No guessing' }],
    }), /whole-file-truncated/)

    const asked = await fx.service.createQuestionFromUi({
      ...fx.askInput(),
      target: { kind: 'note', noteId: added.added[0]!.id }, question: 'Why rotate ghp_123456789012345678901234567890123456?',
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
    const target = { kind: 'line' as const, side: 'new' as const, line: 2, text: '+const hunkOne = true' }
    const first = await fx.service.createQuestionFromUi({ ...fx.askInput(), target, question: 'Why add this?' })
    first.release()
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

    // Ask also reconciles when it wins the race with the panel's first notes read on the staged side.
    const second = await fx.service.createQuestionFromUi({ ...fx.askInput(), staged: true, target, question: 'And now?',
      diffHash: createHash('sha256').update(['text', '0', stagedPart].join('\0')).digest('hex') })
    assert.equal(second.note.id, first.note.id)
    second.release()
    const stagedView = await fx.service.getFileNotes(PROFILE, 10, 'repo-1', 'src/app.ts', true)
    assert.equal(stagedView.notes.length, 2)
    assert.equal(stagedView.notes.find(n => n.id === first.note.id)?.thread.length, 2)
    assert.ok(stagedView.notes.some(n => n.body === 'Note on hunkOne'))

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
      ...fx.askInput(),
      target: { kind: 'note', noteId }, question: 'Why compute()?',
    })
    q1.release()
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
      ...fx.askInput(),
      target: { kind: 'note', noteId }, question: 'Second question',
    })
    q2.release()
    const q3 = await fx.service.createQuestionFromUi({
      ...fx.askInput(),
      target: { kind: 'note', noteId }, question: 'Third question',
    })
    q3.release()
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
        ...fx.askInput(),
        target: { kind: 'note', noteId }, question: `Question ${i}`,
      })
      q.release()
      await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', {
        action: 'reply', noteId, questionId: q.questionId, text: `Reply ${i}`,
      })
    }
    // Next question must be rejected so reply capacity is never violated
    await assert.rejects(
      () => fx.service.createQuestionFromUi({
        ...fx.askInput(),
        target: { kind: 'note', noteId }, question: 'Overflow question',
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

test('a request or question is accepted only for the diff that the clicked tab shows to that session', () => {
  const { service } = makeFixture(tmpdir())
  const asked = { profileId: PROFILE, toolTabId: TAB_SHARED, repoId: 'repo-1', path: 'src/app.ts', staged: false, wholeFile: false }
  const shows = (value = asked, sender = 10, detached = false) => service.tabShows('session-a', 'owner-a', sender, value, detached)
  assert.ok(!shows(), 'nothing is reported yet')
  service.reportDiffContext(10, asked)
  // The session's own tab comes first for `current`, but a request names its own target.
  service.reportDiffContext(10, { ...asked, toolTabId: TAB_A, repoId: 'repo-2' })
  assert.ok(shows())
  assert.ok(!service.tabShows('session-b', 'owner-b', 10, asked, false), 'shared access is required')
  assert.ok(!shows(asked, 20), 'wrong window')
  assert.ok(!shows(asked, 10, true), 'different docking state')
  for (const patch of [{ path: 'src/b.ts' }, { staged: true }, { wholeFile: true }, { repoId: 'repo-2' }]) assert.ok(!shows({ ...asked, ...patch }))
})

test('line questions verify the exact displayed row and survive reload, reply and follow-up', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-ask-line-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const fx = makeFixture(dir)
  for (const [side, line, text] of [
    ['new', 11, '+const nextVal = compute()'], ['old', 11, '-const oldVal = 2'], ['new', 10, ' const keep = 1'],
  ] as const) {
    const target = { kind: 'line' as const, side, line, text }
    const request = { ...fx.askInput(), target, question: 'Why this line?' }
    const first = await fx.service.createQuestionFromUi(request)
    const noteId = first.note.id
    assert.equal(first.note.kind, 'question')
    assert.equal(first.note.body, '')
    assert.equal(first.note.thread.length, 1)
    assert.equal(first.note.thread[0]?.role, 'user')
    assert.equal(first.excerpt, text)
    await first.revalidate()
    await assert.rejects(fx.service.createQuestionFromUi(request), /already being sent/)
    await assert.rejects(fx.service.deleteNoteFromUi(PROFILE, 10, 'repo-1', 'src/app.ts', false, noteId), /finish sending/)
    await assert.rejects(fx.service.deleteQuestionFromUi(PROFILE, 10, 'repo-1', 'src/app.ts', false, noteId, first.questionId), /finish sending/)
    const events = fx.changed.length
    await fx.service.markQuestionSubmitted(PROFILE, first.repoFolder, 'src/app.ts', false, noteId, first.questionId)
    first.release()
    assert.equal(fx.changed.length, events + 1, 'one refresh on settlement so duplicate Git reads do not delay the reply')
    await assert.rejects(fx.service.createQuestionFromUi(request), /already pending/)
    await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a',
      { action: 'reply', noteId, questionId: first.questionId, text: 'Here is why.' })
    assert.equal(fx.changed.length, events + 2, 'the reply triggers another refresh')
    const follow = await fx.service.createQuestionFromUi({ ...request, question: 'How does it work?' })
    assert.equal(follow.note.id, noteId)
    assert.equal(follow.note.thread[1]?.replyToId, first.questionId)
    assert.equal(follow.note.thread.length, 3)
    follow.release()
  }
  const restored = await makeFixture(dir).service.getFileNotes(PROFILE, 10, 'repo-1', 'src/app.ts', false)
  assert.equal(restored.notes.length, 3)
  assert.ok(restored.notes.every(n => n.thread[1]?.text === 'Here is why.' && !n.thread.some(m => m.sending)))
})

test('refreshing a verified conversation never queues another Git scan ahead of the reply', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-ask-refresh-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const fx = makeFixture(dir)
  const input = fx.askInput()
  const sent = await fx.service.createQuestionFromUi({ ...input,
    target: { kind: 'line', side: 'new', line: 11, text: '+const nextVal = compute()' }, question: 'What changed?' })
  await sent.revalidate()
  await fx.service.markQuestionSubmitted(PROFILE, sent.repoFolder, input.path, false, sent.note.id, sent.questionId)
  sent.release()
  const read = fx.deps.readRepoStatus
  let scans = 0
  fx.deps.readRepoStatus = (...args) => { scans++; return read(...args) }
  const refresh = (hash?: string) => fx.service.getFileNotes(PROFILE, 10, 'repo-1', input.path, false, false, hash)
  assert.equal(fx.changed.at(-1)?.threadDiffHash, input.diffHash)
  const question = refresh(fx.changed.at(-1)?.threadDiffHash)
  await fx.service.handleCliRequest('session-a', PROFILE, 'owner-a',
    { action: 'reply', noteId: sent.note.id, questionId: sent.questionId, text: 'A reply' })
  assert.equal((await question).notes[0]?.thread[0]?.deliveryState, 'submitted')
  assert.equal(fx.changed.at(-1)?.threadDiffHash, input.diffHash)
  assert.equal((await refresh(fx.changed.at(-1)?.threadDiffHash)).notes[0]?.thread[1]?.text, 'A reply')
  assert.equal(scans, 0)
  await refresh('f'.repeat(64))
  await refresh()
  assert.equal(scans, 2, 'a different display or reopening the file reconciles against Git')
})

test('unconfirmed sends keep their original IDs, enforce retry binding and accept a late reply once', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-ask-retry-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const fx = makeFixture(dir)
  const first = await fx.service.createQuestionFromUi({ ...fx.askInput(),
    target: { kind: 'line', side: 'new', line: 11, text: '+const nextVal = compute()' }, question: 'What changed?' })
  first.release()
  const noteId = first.note.id, questionId = first.questionId
  const request = { ...fx.askInput(), target: { kind: 'retry' as const, noteId, questionId }, question: '' }
  await assert.rejects(fx.service.createQuestionFromUi({ ...request, recipientId: 'replacement' }), /original diff and session/)
  await assert.rejects(fx.service.createQuestionFromUi({ ...request, tabId: 'other-tab' }), /original diff and session/)
  const again = await fx.service.createQuestionFromUi(request)
  assert.equal(again.question, 'What changed?')
  assert.equal(again.questionId, questionId)
  assert.equal(again.note.thread.length, 1)
  const reply = (text: string) => fx.service.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'reply', noteId, questionId, text })
  await assert.rejects(reply(''), /empty|Invalid/)
  assert.ok(again.pending())
  await reply('A late answer')
  assert.equal(again.pending(), false, 'no Enter if the answer arrived during retry')
  again.release()
  await assert.rejects(reply('Another answer'), /already been answered/)
  await assert.rejects(fx.service.createQuestionFromUi(request), /original diff and session/)
})

test('a changed diff, forged or hidden row cannot become a question or be substituted before typing', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-ask-stale-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const fx = makeFixture(dir)
  const request = { ...fx.askInput(), target: { kind: 'line' as const, side: 'new' as const, line: 10, text: ' const keep = 1' }, question: 'Why?' }
  for (const target of [
    { ...request.target, text: ' forged' }, { ...request.target, side: 'old' as const },
    { ...request.target, line: 4.5 }, { ...request.target, line: 1 },
  ]) await assert.rejects(fx.service.createQuestionFromUi({ ...request, target }), /line/i)
  await assert.rejects(fx.service.createQuestionFromUi({ ...request, staged: true }), /selected file/)
  await assert.rejects(fx.service.createQuestionFromUi({ ...request, question: ' \u0007 ' }), /question/)
  const first = await fx.service.createQuestionFromUi(request)
  // The displayed diff can stay identical while inspection discovers a key in hidden context.
  fx.setDiff(SAMPLE_HUNK, sampleWhole(SAMPLE_HUNK).replace(' earlier', ' -----BEGIN PRIVATE KEY-----'))
  await assert.rejects(first.revalidate(), /diff or question changed/)
  fx.setDiff(SAMPLE_HUNK.replace('compute()', 'changed()'))
  await assert.rejects(first.revalidate(), /diff changed/)
  await assert.rejects(fx.service.createQuestionFromUi(request), /diff changed/)
  await fx.service.deleteQuestionByFolder(PROFILE, first.repoFolder, 'src/app.ts', false, first.note.id, first.questionId)
  first.release()
  assert.deepEqual((await fx.service.getFileNotes(PROFILE, 10, 'repo-1', 'src/app.ts', false)).notes, [])
  fx.setDiff('@@ -1,4001 +1,4001 @@\n' + Array(4001).fill(' kept').join('\n'))
  await assert.rejects(fx.service.createQuestionFromUi({ ...request, ...fx.askInput(), target: { ...request.target, line: 4000, text: ' kept' } }), /line/)
})

test('line threads coexist with range annotations and use only a current exact matching note', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'git-ask-match-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const fx = makeFixture(dir)
  const { service } = fx
  service.reportDiffContext(10, fx.askInput())
  const { contextId } = await service.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'current' }) as { contextId: string }
  const request = { ...fx.askInput(), target: { kind: 'line' as const, side: 'new' as const, line: 11, text: '+const nextVal = compute()' }, question: 'Why here?' }
  const first = await service.createQuestionFromUi(request)
  first.release()
  const notes = [{ side: 'new', startLine: 11, endLine: 12, body: 'Range' }, { side: 'new', startLine: 10, endLine: 10, body: 'Single' }]
  const { added } = await service.handleCliRequest('session-a', PROFILE, 'owner-a', { action: 'add', contextId, notes }) as { added: { id: string }[] }
  assert.equal(added.length, 2)
  const single = await service.createQuestionFromUi({ ...request, target: { ...request.target, line: 10, text: ' const keep = 1' } })
  assert.equal(single.note.id, added[1]!.id)
  single.release()
  const inside = await service.createQuestionFromUi({ ...request, target: { ...request.target, line: 12, text: '+const retryLimit = 3' } })
  assert.notEqual(inside.note.id, added[0]!.id)
  assert.equal(inside.note.startLine, 12)
  inside.release()
  const manual = await service.createQuestionFromUi({ ...fx.askInput(), question: 'Review manually',
    target: { kind: 'note', noteId: single.note.id, manual: true } })
  assert.equal(manual.note.thread.at(-1)?.deliveryState, 'manual')
  manual.release()
  await assert.rejects(service.createQuestionFromUi({ ...fx.askInput(), question: '',
    target: { kind: 'retry', noteId: single.note.id, questionId: manual.questionId } }), /original diff and session/)
  await assert.rejects(service.createQuestionFromUi({ ...fx.askInput(), question: 'Manual fallback?',
    target: { kind: 'note', noteId: inside.note.id, manual: true } }), /need a docked Git panel/)
  const remove = (q: typeof first) => service.deleteQuestionFromUi(PROFILE, 10, 'repo-1', 'src/app.ts', false, q.note.id, q.questionId)
  await remove(inside)
  await remove(single)
  await remove(manual)
  const view = () => service.getFileNotes(PROFILE, 10, 'repo-1', 'src/app.ts', false)
  assert.deepEqual((await view()).notes.map(n => n.body), ['', 'Range', 'Single'])
  fx.setDiff(SAMPLE_HUNK.replace('compute()', 'changed()'))
  const changed = await service.createQuestionFromUi({ ...request, ...fx.askInput(), target: { ...request.target, text: '+const nextVal = changed()' } })
  assert.notEqual(changed.note.id, first.note.id)
  changed.release()
  assert.equal((await view()).notes.find(n => n.id === first.note.id)?.stale, true)
})

const appPath = 'src/app.ts'
const session = ['session-a', PROFILE, 'owner-a'] as const
const displayedHash = (text: string) => createHash('sha256').update(['text', '0', text].join('\0')).digest('hex')
const additions = (...lines: string[]) => ['@@ -0,0 +1,' + lines.length + ' @@', ...lines.map(line => '+' + line)].join('\n')

async function notebook(t: test.TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'git-note-changes-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const fx = makeFixture(dir)
  const { service } = fx
  const report = { profileId: PROFILE, toolTabId: TAB_A, repoId: 'repo-1', path: appPath, staged: false, wholeFile: false }
  const select = (staged = false, wholeFile = false) => {
    report.staged = staged
    report.wholeFile = wholeFile
    service.reportDiffContext(10, report)
  }
  select()
  const read = (staged = report.staged, whole = report.wholeFile) =>
    service.getFileNotes(PROFILE, 10, 'repo-1', appPath, staged, whole)
  const cli = (request: unknown) => service.handleCliRequest(...session, request)
  const current = () => cli({ action: 'current' }) as Promise<{ contextId: string; notes: GitDiffNote[] }>
  const list = (contextId: string) => cli({ action: 'list', contextId }) as Promise<{ notes: GitDiffNote[]; diff: string }>
  const add = async (startLine: number, endLine = startLine, contextId?: string, body = 'Saved explanation') =>
    cli({ action: 'add', contextId: contextId ?? (await current()).contextId, notes: [{ side: 'new', startLine, endLine, body }] }) as
      Promise<{ added: GitDiffNote[]; skipped: { reason: string }[]; replaced?: string[] }>
  /** What **Add notes** issues for the open diff. */
  const begin = () => service.prepareAdd(10, report, session[0], session[2], { folder: '/repo/demo', name: 'demo' })
  const ask = async (noteId: string) => {
    const q = await service.createQuestionFromUi({ ...fx.askInput(), target: { kind: 'note', noteId }, question: 'Why?' })
    q.release()
    return q.questionId
  }
  return { ...fx, dir, report, select, read, cli, current, list, add, begin, ask }
}

test('hidden context stays on the original staging side and has a verified Whole file destination', async t => {
  const fx = await notebook(t)
  fx.select(false, true)
  const whole = sampleWhole(SAMPLE_HUNK).replace(' earlier', ' unique')
  fx.setDiff(SAMPLE_HUNK, whole)
  const saved = (await fx.add(1)).added[0]!
  fx.setStagedDiff(whole)
  fx.select(true)
  assert.equal((await fx.current()).notes.length, 0, 'opening the other side cannot steal hidden context')
  fx.select()
  const hidden = (await fx.read()).notes[0]!
  assert.equal(hidden.id, saved.id)
  assert.equal(hidden.location, 'outside')
  assert.equal(hidden.stale, false)
  assert.equal((await fx.current()).notes[0]!.unanchored, false)
  assert.equal((await fx.read(false, true)).notes[0]!.location, undefined)
  assert.equal((await fx.read()).notes[0]!.location, 'outside')
})

test('CLI-first staging migrates the existing conversation before checking coverage, including on unstage', async t => {
  const fx = await notebook(t)
  const text = additions('one', 'two')
  fx.setDiff(text)
  const note = (await fx.add(1)).added[0]!
  const questionId = await fx.ask(note.id)
  fx.setWorkingExists(false)
  fx.setStagedDiff(text)
  fx.select(true)
  const firstRead = await fx.current()
  assert.equal(firstRead.notes[0]!.id, note.id)
  assert.equal((await fx.add(1, 1, firstRead.contextId)).skipped[0]?.reason, 'already-noted')
  await fx.cli({ action: 'reply', noteId: note.id, questionId, text: 'Because.' })
  fx.setStagedExists(false)
  fx.setWorkingExists(true)
  fx.select(false)
  const restored = await fx.read()
  assert.equal(restored.notes.length, 1)
  assert.equal(restored.notes[0]!.id, note.id)
  assert.equal(restored.notes[0]!.thread[1]?.text, 'Because.')
})

test('edited leftovers stay visible after a commit even for withheld, failed, and non-text diffs', async t => {
  const fx = await notebook(t)
  fx.setWorkingExists(false)
  fx.setStagedDiff(additions('previous change'))
  fx.select(true)
  const saved = (await fx.add(1)).added[0]!
  fx.setStagedExists(false)
  fx.setWorkingExists(true)
  fx.select()
  const check = async () => {
    const result = await fx.read()
    assert.equal(result.notes[0]?.id, saved.id)
    assert.equal(result.notes[0]?.sourceStaged, true)
  }
  await check()
  const original = fx.deps.readRepoDiff
  fx.deps.readRepoDiff = async (...args) => ({ ...await original(...args), withheldReason: 'sensitive-path' })
  await check()
  fx.deps.readRepoDiff = async (...args) => ({ ...await original(...args), kind: 'too-large' })
  await check()
  fx.deps.readRepoDiff = async () => { throw new Error('Unavailable') }
  await check()
  const status = fx.deps.readRepoStatus
  fx.deps.readRepoStatus = async (...args) => ({ ...await status(...args), truncated: true })
  assert.equal((await fx.read()).notes.length, 0, 'an incomplete status does not prove absence')
})

test('an exact move uses the entire range, and a changed tail or duplicate never silently moves a conversation', async t => {
  const fx = await notebook(t)
  const block = ['x'.repeat(650), 'tail']
  fx.setDiff(additions(...block))
  const note = (await fx.add(1, 2)).added[0]!
  assert.equal(note.quote.length, 600)
  fx.setDiff(additions('inserted', ...block))
  const moved = (await fx.read()).notes[0]!
  assert.equal(moved.startLine, 2)
  assert.equal(moved.endLine, 3)
  assert.equal(moved.stale, false)
  fx.setDiff(additions('inserted', block[0]!, 'different tail'))
  const edited = (await fx.read()).notes[0]!
  assert.equal(edited.location, 'changed')
  assert.equal(edited.stale, true)
  fx.setDiff(additions(...block, ...block))
  const duplicate = (await fx.read()).notes[0]!
  assert.equal(duplicate.location, 'ambiguous')
  assert.equal(duplicate.startLine, 2)
  fx.setDiff(additions('only'))
  assert.equal((await fx.read()).notes[0]?.location, 'missing')
})

test('contiguous ranges reject hunk gaps and incomplete Whole file evidence never proves absence', async t => {
  const fx = await notebook(t)
  const short = '@@ -1 +1,2 @@\n first\n+add\n@@ -6 +7,2 @@\n last\n+end'
  const full = '@@ -1,6 +1,8 @@\n first\n+add\n gap\n gap\n hidden\n gap\n last\n+end'
  fx.setDiff(short, full)
  assert.equal((await fx.add(2, 8)).skipped[0]?.reason, 'invalid-line-range')
  fx.select(false, true)
  await fx.add(5)
  fx.select()
  assert.equal((await fx.read()).notes[0]?.location, 'outside')
  const original = fx.deps.readRepoDiff
  fx.deps.readRepoDiff = async (...args) => {
    const view = await original(...args)
    return args[5] ? { ...view, text: full.replace(' first', ' other') } : view
  }
  assert.equal((await fx.read()).notes[0]?.location, 'unavailable')
  fx.deps.readRepoDiff = original
  fx.setDiff(short, full.replace('-1,6 +1,8', '-1,4006 +1,4008') + '\n context'.repeat(4000))
  assert.equal((await fx.read()).notes[0]?.location, 'unavailable')
  fx.setWholeTruncated(true)
  assert.equal((await fx.read()).notes[0]?.location, 'unavailable')
})

test('pure changed rows still migrate with a large file, without migrating a split range by content alone', async t => {
  const fx = await notebook(t)
  fx.setDiff(additions('a', 'b', 'c'))
  await fx.add(1)
  await fx.add(2, 3)
  const partial = '@@ -1,2 +1,3 @@\n a\n b\n+c'
  const full = partial.replace('-1,2 +1,3', '-1,4002 +1,4003') + '\n context'.repeat(4000)
  fx.setDiff(partial, full)
  fx.setStagedDiff(additions('a', 'b'))
  fx.select(true)
  assert.deepEqual((await fx.current()).notes.map(n => n.startLine), [1])
  fx.setDiff(partial, partial)
  fx.select()
  const split = (await fx.read()).notes
  assert.equal(split.length, 1)
  assert.equal(split[0]?.location, 'context')
  assert.equal(split[0]?.stale, true)
})

const noteRef = (note: GitDiffNote) => ({ noteId: note.id, revision: note.revision ?? 0 })

test('reattach a duplicate explicitly without losing replies, or retrying at the new anchor', async t => {
  const fx = await notebook(t)
  fx.setDiff(additions('old'))
  const saved = (await fx.add(1)).added[0]!
  const questionId = await fx.ask(saved.id)
  const text = additions('foo', 'old', 'old')
  fx.setDiff(text)
  const unmatched = (await fx.read()).notes[0]!
  assert.equal(unmatched.location, 'ambiguous')
  const target = { ...noteRef(unmatched), sourceStaged: false, diffHash: displayedHash(text), side: 'new', startLine: 3, endLine: 3 }
  const attach = (overrides: object = {}) => fx.service.reattachFromUi(10, fx.report, { ...target, ...overrides })
  await assert.rejects(attach({ revision: 0 }), /conversation changed/)
  await assert.rejects(attach({ diffHash: '0'.repeat(64) }), /could not be verified/)
  await assert.rejects(attach({ side: 'old' }), /visible range/)
  await assert.rejects(attach({ endLine: 5 }), /visible range/)
  await attach()
  const note = (await fx.read()).notes[0]!
  assert.equal(note.startLine, 3)
  assert.equal(note.location, undefined)
  assert.equal(note.id, saved.id)
  assert.equal(note.thread[0]?.id, questionId)
  await assert.rejects(attach(), /conversation changed/)
  await assert.rejects(fx.service.createQuestionFromUi({ ...fx.askInput(), target: { kind: 'retry', noteId: saved.id, questionId }, question: '' }), /original diff and session/)
  await fx.cli({ action: 'reply', noteId: saved.id, questionId, text: 'Late reply' })
  assert.equal((await fx.read()).notes[0]?.thread[1]?.text, 'Late reply')
})

test('leftovers can be reattached across buckets and cleared only for a confirmed source and version', async t => {
  const fx = await notebook(t)
  fx.setDiff(additions('old', 'gone'))
  const saved = (await fx.add(1)).added[0]!
  const questionId = await fx.ask(saved.id)
  const second = (await fx.add(2)).added[0]!
  fx.setWorkingExists(false)
  const text = additions('unrelated', 'a new location')
  fx.setStagedDiff(text)
  fx.select(true)
  await fx.add(1)
  const request = { ...noteRef((await fx.read()).notes.find(n => n.id === saved.id)!), sourceStaged: false,
    diffHash: displayedHash(text), side: 'new', startLine: 1, endLine: 1 }
  await assert.rejects(fx.service.reattachFromUi(10, fx.report, request), /already attached/)
  await fx.service.reattachFromUi(10, fx.report, { ...request, startLine: 2, endLine: 2 })
  const notes = (await fx.read()).notes
  assert.equal(notes.length, 3)
  assert.equal(notes.find(n => n.id === saved.id)?.sourceStaged, undefined)
  assert.equal(notes.find(n => n.id === saved.id)?.thread[0]?.id, questionId)
  const clear = (note: GitDiffNote) => fx.service.clearFileNotesFromUi(PROFILE, 10, 'repo-1', appPath, true,
    { leftovers: true, notes: [noteRef(note)] })
  await assert.rejects(clear(saved), /conversations changed/)
  fx.setWorkingExists(true)
  await assert.rejects(clear(second), /staged files changed/)
  fx.setWorkingExists(false)
  await clear(second)
  assert.deepEqual((await fx.read()).notes.map(n => n.startLine), [1, 2])
})

test('reattachment refuses a hidden target or changed tab and retains cached history on write failure', async t => {
  const fx = await notebook(t)
  fx.setDiff(additions('old'))
  const saved = (await fx.add(1)).added[0]!
  const text = additions('changed', 'target')
  fx.setDiff(text)
  const item = (await fx.read()).notes[0]!
  const request = { ...noteRef(item), diffHash: displayedHash(text), side: 'new', startLine: 2, endLine: 2, sourceStaged: false }
  const attach = () => fx.service.reattachFromUi(10, fx.report, request)
  fx.service.reportDiffContext(10, { ...fx.report, path: 'different' })
  await assert.rejects(attach(), /open diff changed/)
  fx.select()
  const original = fx.deps.readRepoDiff
  fx.deps.readRepoDiff = async (...args) => ({ ...await original(...args), redactedKeys: ['new:2'] })
  await assert.rejects(attach(), /redacted lines/)
  fx.deps.readRepoDiff = async (...args) => ({ ...await original(...args), withheldReason: 'sensitive-path' })
  await assert.rejects(attach(), /could not be verified/)
  fx.deps.readRepoDiff = original
  const file = gitDiffNotesStorePath(fx.dir, PROFILE)
  await rename(file, file + '.bak')
  await mkdir(file)
  await assert.rejects(attach())
  assert.equal((await fx.read()).notes[0]?.quote, saved.quote)
  await rm(file, { recursive: true })
  await rename(file + '.bak', file)
  await attach()
  assert.equal((await fx.read()).notes[0]?.quote, '+target')
})

test('Regenerate updates exactly one explanation, preserving Q&A and bounded history across reload', async t => {
  const fx = await notebook(t)
  const text = additions('first', 'other')
  fx.setDiff(text)
  const first = (await fx.add(1)).added[0]!
  const second = (await fx.add(2)).added[0]!
  const issue = (note: GitDiffNote) => fx.service.prepareRefresh(10, fx.report, session[0], session[2],
    { mode: 'regenerate', ...noteRef(note), diffHash: displayedHash(text) })
  const stale = await issue(first)
  const questionId = await fx.ask(first.id)
  await assert.rejects(fx.list(stale.scope.contextId), /note changed/)
  await assert.rejects(issue((await fx.read()).notes[0]!), /pending question/)
  await fx.cli({ action: 'reply', noteId: first.id, questionId, text: 'The answer' })
  const original = (await fx.read()).notes[0]!
  const refresh = await issue(original)
  assert.equal(refresh.scope.mode, 'regenerate')
  const id = refresh.scope.contextId
  assert.match((await fx.list(id)).diff, /new:1 \+first/)
  await assert.rejects(fx.add(2, 2, id), /exactly the selected range/)
  await assert.rejects(fx.cli({ action: 'delete', contextId: id, noteId: first.id }), /contextId/)
  const replace = () => fx.add(1, 1, id, 'New explanation')
  const file = gitDiffNotesStorePath(fx.dir, PROFILE)
  await rename(file, file + '.bak')
  await mkdir(file)
  await assert.rejects(replace())
  assert.deepEqual((await fx.read()).notes[0], original, 'failed save leaves the previous explanation and request intact')
  await rm(file, { recursive: true })
  await rename(file + '.bak', file)
  const attempts = await Promise.allSettled([replace(), replace()])
  assert.deepEqual(attempts.map(a => a.status), ['fulfilled', 'rejected'])
  await assert.rejects(replace(), /refresh again/)
  const reloaded = await new GitDiffNotesService(fx.deps).getFileNotes(PROFILE, 10, 'repo-1', appPath, false)
  assert.equal(reloaded.notes.length, 2)
  assert.equal(reloaded.notes[1]?.id, second.id)
  const note = reloaded.notes[0]!
  assert.equal(note.id, first.id)
  assert.equal(note.body, 'New explanation')
  assert.equal(note.previous?.[0]?.body, first.body)
  assert.deepEqual(note.thread, original.thread)
  assert.equal((await fx.current()).notes[0]?.previous, undefined, 'history stays out of the helper')
  for (let i = 1; i < 5; i++) {
    const next = await issue((await fx.read()).notes[0]!)
    await fx.add(1, 1, next.scope.contextId, 'Revision ' + i)
  }
  const full = (await fx.read()).notes[0]!
  await assert.rejects(issue(full), /five previous explanations/)
  assert.equal(full.previous?.length, 5)
  assert.equal(full.previous?.[0]?.body, first.body)
})

test('a scoped WSL list/add refresh replaces outdated explanations and supports batches while the panel shows something else', async t => {
  const fx = await notebook(t)
  await fx.add(11)
  const changed = SAMPLE_HUNK.replace('compute()', 'other()')
  fx.setDiff(changed)
  const refresh = await fx.service.prepareRefresh(10, fx.report, session[0], session[2], { mode: 'uncovered', diffHash: displayedHash(changed) })
  const contextId = refresh.scope.contextId
  const request = (action: string, extra = {}) => {
    const command = parseSessionCommand({ tool: { kind: 'git-notes', request: { action, contextId, ...extra } } })
    assert.equal(command.kind, 'git-notes')
    return fx.cli(command.request)
  }
  assert.match(JSON.stringify(await request('list')), /new:12/)
  await assert.rejects(fx.service.handleCliRequest('other-session', PROFILE, session[2], { action: 'list', contextId }), /refresh again/)
  const batch = (lines: number[]) => request('add', {
    notes: lines.map(startLine => ({ side: 'new', startLine, body: 'A fresh explanation' })),
  }) as Promise<{ added: GitDiffNote[]; skipped: { reason: string }[] }>
  const first = await batch([10, 11, 12])
  assert.deepEqual(first.skipped.map(s => s.reason), ['not-an-uncovered-change'])
  assert.deepEqual(first.added.map(n => n.startLine), [11, 12])
  fx.service.reportDiffContext(10, null, fx.report)
  assert.equal((await batch([12])).skipped[0]?.reason, 'already-noted')
  fx.service.reportDiffContext(10, { ...fx.report, path: 'src/other.ts' })
  assert.match(JSON.stringify(await request('list')), /new:12/)
  fx.select()
  assert.equal((await fx.add(11)).skipped[0]?.reason, 'already-noted')
  assert.equal((await fx.read()).notes.length, 2)
})

test('uncovered refresh skips shifted legacy quote prefixes and ambiguous matches on an absent side', async t => {
  const fx = await notebook(t)
  const long = 'x'.repeat(650)
  const control = 'style\x1b[0m'
  fx.setDiff(additions(long, 'dupe', control))
  await fx.add(1)
  await fx.add(2)
  await fx.add(3)
  const file = gitDiffNotesStorePath(fx.dir, PROFILE)
  const store = JSON.parse(await readFile(file, 'utf8')) as { buckets: Record<string, { notes: GitDiffNote[] }> }
  for (const bucket of Object.values(store.buckets)) for (const note of bucket.notes) delete note.anchor
  await writeFile(file, JSON.stringify(store))
  fx.service.invalidateWorkspace(PROFILE)
  fx.select()
  const text = additions('first', 'second', 'third', long, 'dupe', 'dupe', control)
  fx.setDiff(text)
  const begin = () => fx.service.prepareRefresh(10, fx.report, session[0], session[2], { mode: 'uncovered', diffHash: displayedHash(text) })
  const verify = async () => {
    const { scope } = await begin()
    for (const line of [4, 5, 6, 7]) {
      const result = await fx.add(line, line, scope.contextId)
      assert.equal(result.skipped[0]?.reason, 'possible-match-reattach-first')
    }
  }
  await verify()
  fx.setWorkingExists(false)
  fx.setStagedDiff(text)
  fx.select(true)
  await verify()
  assert.equal((await fx.read()).notes.length, 3)
})

test('refresh binds evidence, caller, view and lifetime before issuing or applying a request', async t => {
  const fx = await notebook(t)
  const begin = (diffHash = displayedHash(SAMPLE_HUNK)) =>
    fx.service.prepareRefresh(10, fx.report, session[0], session[2], { mode: 'uncovered', diffHash })
  await assert.rejects(begin('0'.repeat(64)), /changed or could not be verified/)
  const first = await begin()
  first.revoke()
  await assert.rejects(fx.list(first.scope.contextId), /refresh again/)
  const second = await begin()
  fx.setDiff(SAMPLE_HUNK, sampleWhole(SAMPLE_HUNK).replace(' earlier', ' -----BEGIN PRIVATE KEY-----'))
  await assert.rejects(fx.list(second.scope.contextId), /refresh again/)
  fx.setDiff(SAMPLE_HUNK)
  await assert.rejects(fx.add(11, 11, second.scope.contextId), /refresh again/)
  const third = await begin()
  fx.service.invalidateWorkspace(PROFILE)
  fx.select()
  await assert.rejects(fx.list(third.scope.contextId), /refresh again/)
  const fourth = await begin()
  fx.service.releaseSender(10)
  await fx.list(fourth.scope.contextId)
  fx.service.endSession(session[0])
  await assert.rejects(fx.list(fourth.scope.contextId), /refresh again/, 'a reload keeps the request, the end of its process does not')
  fx.select()
  const last = await begin()
  const later = Date.now() + 60 * 60_000
  t.mock.method(Date, 'now', () => later)
  await assert.rejects(fx.list(last.scope.contextId), /refresh again/)
  assert.equal((await fx.read()).notes.length, 0)
})

test('unreadable opposite evidence cannot cause a duplicate refresh or an automatic migration', async t => {
  const fx = await notebook(t)
  await fx.add(11)
  const text = additions('const nextVal = compute()')
  fx.setStagedDiff(text)
  fx.select(true)
  const original = fx.deps.readRepoDiff
  fx.deps.readRepoDiff = async (...args) => {
    if (!args[4]) throw new Error('Opposite side unavailable')
    return original(...args)
  }
  assert.deepEqual((await fx.read()).notes, [])
  await assert.rejects(fx.service.prepareRefresh(10, fx.report, session[0], session[2],
    { mode: 'uncovered', diffHash: displayedHash(text) }), /could not be verified/)
})

test('refresh survives a view switch but not a change of owner', async t => {
  const fx = await notebook(t)
  const begin = () => fx.service.prepareRefresh(10, fx.report, session[0], session[2],
    { mode: 'uncovered', diffHash: displayedHash(SAMPLE_HUNK) })
  const first = await begin()
  fx.select(false, true)
  await fx.list(first.scope.contextId)
  fx.select()

  const second = await begin()
  fx.service.reportDiffContext(10, { ...fx.report, toolTabId: TAB_SHARED })
  fx.tabs.get(TAB_A)!.ownerId = 'owner-b'
  await assert.rejects(fx.add(11, 11, second.scope.contextId), /refresh again/)
  await assert.rejects(begin(), /open diff changed/)
  fx.tabs.get(TAB_A)!.ownerId = 'owner-a'
  await assert.rejects(fx.list(second.scope.contextId), /refresh again/)
  assert.deepEqual((await fx.read()).notes, [])
})

test('a different renderer snapshot cannot move a note or reveal a jump to unrelated code', async t => {
  const fx = await notebook(t)
  const before = additions('one', 'two')
  const after = additions('moved', 'one', 'two')
  fx.setDiff(before)
  const original = (await fx.add(1)).added[0]!
  fx.setDiff(after)
  const read = (text: string) => fx.service.getFileNotes(PROFILE, 10, 'repo-1', appPath, false, false, undefined, displayedHash(text))
  const mismatch = await read(before)
  assert.equal(mismatch.withheldReason, 'snapshot-mismatch')
  assert.equal(mismatch.notes[0]?.startLine, 1)
  assert.equal(mismatch.notes[0]?.location, 'unavailable')
  const verified = (await read(after)).notes[0]!
  assert.equal(verified.id, original.id)
  assert.equal(verified.startLine, 2)
  assert.equal(verified.location, undefined)
})

test('a Whole file read that disagrees on redactions is not proof of a reachable hidden note', async t => {
  const fx = await notebook(t)
  fx.select(false, true)
  fx.setDiff(SAMPLE_HUNK, sampleWhole(SAMPLE_HUNK).replace(' earlier', ' unique'))
  await fx.add(1)
  fx.select()
  const original = fx.deps.readRepoDiff
  fx.deps.readRepoDiff = async (...args) => {
    const diff = await original(...args)
    return args[5] ? { ...diff, redactedKeys: ['new:11'] } : diff
  }
  assert.equal((await fx.read()).notes[0]?.location, 'unavailable')
  fx.deps.readRepoDiff = original
  assert.equal((await fx.read()).notes[0]?.location, 'outside')
})

test('a removed blank line or short complete quote does not veto unrelated additions that start the same way', async t => {
  const fx = await notebook(t)
  fx.setDiff(additions('a', 'b', 'c', '', 'const x'))
  await fx.add(4)
  await fx.add(5)
  const next = additions('fresh', 'const xy = 1')
  fx.setDiff(next)
  const { scope } = await fx.service.prepareRefresh(10, fx.report, session[0], session[2],
    { mode: 'uncovered', diffHash: displayedHash(next) })
  assert.equal((await fx.add(1, 1, scope.contextId)).added.length, 1)
  assert.equal((await fx.add(2, 2, scope.contextId)).added.length, 1)
  assert.equal((await fx.read()).notes.filter(note => note.location === 'missing').length, 2)
})

for (const [label, code] of [
  ['masked value', 'example ghp_' + 'x'.repeat(36)],
  ['control character', 'value\x1b[0m'],
] as const) {
  test(`undoing an edit restores a ${label} note at its original coordinates with its thread`, async t => {
    const fx = await notebook(t)
    const text = additions(code, 'independent')
    fx.setDiff(text)
    const saved = (await fx.add(1)).added[0]!
    const questionId = await fx.ask(saved.id)
    await fx.cli({ action: 'reply', noteId: saved.id, questionId, text: 'Original answer' })
    fx.setDiff(additions('inserted', code, 'independent'))
    const detached = (await fx.read()).notes[0]!
    assert.equal(detached.startLine, 1)
    assert.ok(detached.location)
    fx.setDiff(text)
    const restored = (await fx.read()).notes[0]!
    assert.equal(restored.id, saved.id)
    assert.equal(restored.startLine, 1)
    assert.equal(restored.location, undefined)
    assert.equal(restored.stale, false)
    assert.equal(restored.thread[0]?.id, questionId)
    assert.equal(restored.thread[1]?.text, 'Original answer')
    await fx.ask(saved.id)
  })

  test(`in-place notes on a ${label} support line questions and explicit reattachment without automatic relocation`, async t => {
    const fx = await notebook(t)
    const text = additions(code, 'independent')
    fx.setDiff(text)
    const saved = (await fx.add(1)).added[0]!
    const current = (await fx.read()).notes[0]!
    assert.equal(current.location, undefined)
    assert.equal(current.stale, false)
    assert.notEqual(current.quote, '+' + code)
    assert.equal((await fx.add(1)).skipped[0]?.reason, 'already-noted')
    const ask = await fx.service.createQuestionFromUi({ ...fx.askInput(), question: 'Explain the type',
      target: { kind: 'line', side: 'new', line: 1, text: '+' + code } })
    ask.release()
    assert.equal(ask.note.id, saved.id)
    assert.equal(ask.excerpt, current.quote)
    const moved = additions('something else', code)
    fx.setDiff(moved)
    const detached = (await fx.read()).notes[0]!
    assert.equal(detached.startLine, 1)
    assert.ok(detached.location)
    const { scope } = await fx.service.prepareRefresh(10, fx.report, session[0], session[2],
      { mode: 'uncovered', diffHash: displayedHash(moved) })
    assert.equal((await fx.add(2, 2, scope.contextId)).added.length, 0, 'do not duplicate a possible match')
    await fx.service.reattachFromUi(10, fx.report, { ...noteRef(detached), sourceStaged: false,
      diffHash: displayedHash(moved), side: 'new', startLine: 2, endLine: 2 })
    const updated = (await fx.read()).notes[0]!
    assert.equal(updated.id, saved.id)
    assert.equal(updated.startLine, 2)
    assert.equal(updated.location, undefined)
    assert.equal(updated.thread[0]?.id, ask.questionId)
    await fx.ask(updated.id)
    const stored = await readFile(gitDiffNotesStorePath(fx.dir, PROFILE), 'utf8')
    assert.ok(!stored.includes(code))
    assert.ok(!stored.includes(createHash('sha256').update('+' + code).digest('hex')))
  })
}

test('short masked quotes from existing workspaces still match in place, including a whole block', async t => {
  const fx = await notebook(t)
  const text = additions('interface Login {', '  user: string', '  password: string', '}')
  fx.setDiff(text)
  const first = (await fx.add(1, 4)).added[0]!
  const file = gitDiffNotesStorePath(fx.dir, PROFILE)
  const data = JSON.parse(await readFile(file, 'utf8')) as { buckets: Record<string, { notes: GitDiffNote[] }> }
  for (const bucket of Object.values(data.buckets)) for (const note of bucket.notes) delete note.anchor
  await writeFile(file, JSON.stringify(data))
  fx.service.invalidateWorkspace(PROFILE)
  fx.select()
  assert.equal((await fx.read()).notes[0]?.location, undefined)
  await fx.ask(first.id)
  fx.setDiff(text.replace('user: string', 'user: number'))
  assert.ok((await fx.read()).notes[0]?.location)
  fx.setDiff(text)
  assert.equal((await fx.read()).notes[0]?.location, undefined)
})

test('in-place recovery never transfers a masked conversation to identical coordinates after staging', async t => {
  const fx = await notebook(t)
  const text = additions('  token: string')
  fx.setDiff(text)
  const saved = (await fx.add(1)).added[0]!
  fx.setDiff(additions('other'))
  assert.ok((await fx.read()).notes[0]?.location)
  fx.setWorkingExists(false)
  fx.setStagedDiff(text)
  fx.select(true)
  const staged = (await fx.read()).notes
  assert.equal(staged.length, 1)
  assert.equal(staged[0]?.id, saved.id)
  assert.equal(staged[0]?.sourceStaged, false)
  const { scope } = await fx.service.prepareRefresh(10, fx.report, session[0], session[2],
    { mode: 'uncovered', diffHash: displayedHash(text) })
  assert.equal((await fx.add(1, 1, scope.contextId)).skipped[0]?.reason, 'possible-match-reattach-first')
})

test('uncovered refresh checks actual addition markers when masking spans two lines', async t => {
  const fx = await notebook(t)
  const mixed = '@@ -1 +1,2 @@\n+  token:\n     type: string'
  fx.setDiff(mixed)
  const original = await fx.service.prepareRefresh(10, fx.report, session[0], session[2],
    { mode: 'uncovered', diffHash: displayedHash(mixed) })
  assert.equal((await fx.add(1, 2, original.scope.contextId)).skipped[0]?.reason, 'not-an-uncovered-change')

  const text = additions('properties:', '  token:', '    type: string', 'other: 1')
  fx.setDiff(text)
  const { scope } = await fx.service.prepareRefresh(10, fx.report, session[0], session[2],
    { mode: 'uncovered', diffHash: displayedHash(text) })
  const { added, skipped } = await fx.add(2, 3, scope.contextId)
  assert.deepEqual(skipped, [])
  const current = (await fx.read()).notes[0]!
  assert.equal(current.id, added[0]!.id)
  assert.equal(current.location, undefined)
  assert.match(current.quote, /\[REDACTED\]/)
  assert.equal((await fx.add(2, 3, scope.contextId)).skipped[0]?.reason, 'already-noted')
})

test('uncovered refresh explains lines that were only deleted, once', async t => {
  const fx = await notebook(t)
  const text = '@@ -1,4 +1,2 @@\n keep\n-  checkAccess(user)\n-  audit(user)\n end'
  fx.setDiff(text)
  const { scope } = await fx.service.prepareRefresh(10, fx.report, session[0], session[2],
    { mode: 'uncovered', diffHash: displayedHash(text) })
  const add = (startLine: number, endLine: number) => fx.service.handleCliRequest(...session, { action: 'add', contextId: scope.contextId,
    notes: [{ side: 'old', startLine, endLine, body: 'Access is no longer checked' }] }) as Promise<{ added: GitDiffNote[]; skipped: { reason: string }[] }>
  assert.equal((await add(1, 2)).skipped[0]?.reason, 'invalid-line-range', 'shared context is not on the old side')
  assert.equal((await add(2, 3)).added[0]?.side, 'old')
  assert.equal((await add(3, 3)).skipped[0]?.reason, 'already-noted')
})

test('uncovered refresh skips a shifted multi-line masked quote but accepts an unrelated addition', async t => {
  const fx = await notebook(t)
  fx.setDiff(additions('  token:', '    type: string'))
  await fx.add(1, 2)
  const moved = additions('first', 'next', '  token:', '    type: string', 'new')
  fx.setDiff(moved)
  const { scope } = await fx.service.prepareRefresh(10, fx.report, session[0], session[2],
    { mode: 'uncovered', diffHash: displayedHash(moved) })
  assert.equal((await fx.add(4, 4, scope.contextId)).skipped[0]?.reason, 'possible-match-reattach-first')
  assert.equal((await fx.add(5, 5, scope.contextId)).added.length, 1)
  assert.equal((await fx.read()).notes[0]!.startLine, 1)
})

test('uncovered refresh recognizes shifted notes when the quote ends inside a mask', async t => {
  const mask = '[REDACTED]'
  // A lone bracket, one character short of what marks a mask, and all of it.
  for (const cut of [1, 8, 9]) {
    const fx = await notebook(t)
    const padding = 'x'.repeat(MAX_NOTE_QUOTE_CHARS - '+\n+  token: '.length - cut)
    const block = [padding, '  token: string', '}']
    fx.setDiff(additions(...block))
    const saved = (await fx.add(1, 3)).added[0]!
    const suffix = mask.slice(0, cut)
    assert.equal(saved.quote.length, MAX_NOTE_QUOTE_CHARS)
    assert.ok(saved.quote.endsWith(suffix))
    const questionId = await fx.ask(saved.id)

    const moved = additions('one', 'two', 'three', ...block, 'new')
    fx.setDiff(moved)
    const { scope } = await fx.service.prepareRefresh(10, fx.report, session[0], session[2],
      { mode: 'uncovered', diffHash: displayedHash(moved) })
    assert.equal((await fx.add(5, 5, scope.contextId)).skipped[0]?.reason, 'possible-match-reattach-first', suffix)
    assert.equal((await fx.add(7, 7, scope.contextId)).added.length, 1)
    const original = (await fx.read()).notes.find(note => note.id === saved.id)!
    assert.equal(original.startLine, 1)
    assert.equal(original.thread[0]?.id, questionId)
  }
})

test('an unrelated addition remains refreshable beside a long detached masked note', async t => {
  const fx = await notebook(t)
  const block = ['interface Configuration {', '  token: string', ...Array.from({ length: 297 }, (_, i) => `  part${i}: string`), '}']
  fx.setDiff(additions(...Array<string>(600).fill('// old'), ...block))
  const saved = (await fx.add(601, 900)).added[0]!
  // Trying every overlapping 300-row block would exhaust the probe budget on this ordinary diff.
  const lines = Array.from({ length: 580 }, (_, i) => `export const unit${i} = computeComponentForTheRevisedCalculation(input, options);`)
  const text = additions(...lines)
  fx.setDiff(text)
  const { scope } = await fx.service.prepareRefresh(10, fx.report, session[0], session[2],
    { mode: 'uncovered', diffHash: displayedHash(text) })
  assert.equal((await fx.add(300, 300, scope.contextId)).added.length, 1)
  const shifted = additions(...lines, ...block)
  fx.setDiff(shifted)
  const next = await fx.service.prepareRefresh(10, fx.report, session[0], session[2],
    { mode: 'uncovered', diffHash: displayedHash(shifted) })
  assert.equal((await fx.add(582, 582, next.scope.contextId)).skipped[0]?.reason, 'possible-match-reattach-first')
  assert.equal((await fx.read()).notes.find(note => note.id === saved.id)?.startLine, 601)
})

test('redacted rows stay inline across views and allow refresh of other additions without exposing code', async t => {
  const fx = await notebook(t)
  const text = additions('-----BEGIN PRIVATE KEY-----', 'example-only', '-----END PRIVATE KEY-----', 'visible')
  fx.setDiff(text)
  const saved = (await fx.add(2)).added[0]!
  assert.equal(saved.redacted, true)
  for (const wholeFile of [false, true, false]) {
    fx.select(false, wholeFile)
    const current = (await fx.read()).notes[0]!
    assert.equal(current.id, saved.id)
    assert.equal(current.location, undefined)
    assert.equal(current.stale, false)
    assert.equal(current.quote, '')
    assert.equal(current.anchor, undefined)
  }
  await fx.ask(saved.id)
  const { scope } = await fx.service.prepareRefresh(10, fx.report, session[0], session[2],
    { mode: 'uncovered', diffHash: displayedHash(text) })
  assert.equal((await fx.add(4, 4, scope.contextId)).added.length, 1)
  assert.doesNotMatch(await readFile(gitDiffNotesStorePath(fx.dir, PROFILE), 'utf8'), /example-only/)
  fx.setDiff(additions('new', 'unrelated', 'code', 'visible'))
  assert.ok((await fx.read()).notes[0]?.location, 'do not bind a redacted note to newly public code')
  const ask = await fx.service.createQuestionFromUi({ ...fx.askInput(), question: 'Explain the new line',
    target: { kind: 'line', side: 'new', line: 2, text: '+unrelated' } })
  ask.release()
  assert.notEqual(ask.note.id, saved.id)
})

test('sensitive paths keep visible questions on their original coordinates with follow-ups and no excerpts', async t => {
  const fx = await notebook(t)
  const path = '.env'
  const status = fx.deps.readRepoStatus
  fx.deps.readRepoStatus = async (...args) => {
    const result = await status(...args)
    return { ...result, unstaged: result.unstaged.map(entry => ({ ...entry, path })) }
  }
  const diff = fx.deps.readRepoDiff
  fx.deps.readRepoDiff = async (...args) => ({ ...await diff(...args), path, withheldReason: 'sensitive-path' })
  fx.setDiff(additions('private-row', 'second-row'))
  const input = { ...fx.askInput(), path }
  fx.service.reportDiffContext(10, { ...fx.report, path })
  const note = (await fx.add(2)).added[0]!
  const ask = await fx.service.createQuestionFromUi({ ...input, question: 'Why?',
    target: { kind: 'line', side: 'new', line: 1, text: '+private-row' } })
  ask.release()
  const result = await fx.service.getFileNotes(PROFILE, 10, 'repo-1', path, false)
  assert.equal(result.withheldReason, 'sensitive-path')
  assert.deepEqual(result.notes.map(n => n.id), [note.id, ask.note.id])
  assert.ok(result.notes.every(n => n.redacted && !n.location && !n.stale && !n.quote && !n.anchor))
  const follow = await fx.service.createQuestionFromUi({ ...input, question: 'What else?', target: { kind: 'note', noteId: ask.note.id } })
  follow.release()
  assert.equal(follow.excerpt, null)
  assert.doesNotMatch(await readFile(gitDiffNotesStorePath(fx.dir, PROFILE), 'utf8'), /private-row|second-row/)
})

test('a status from a different repository cannot authorize a note move or a refresh', async t => {
  const fx = await notebook(t)
  const first = (await fx.add(11)).added[0]!
  const status = fx.deps.readRepoStatus
  fx.deps.readRepoStatus = async (...args) => {
    const result = await status(...args)
    return { ...result, summary: { ...result.summary, folder: '/repo/other' } }
  }
  const view = await fx.read()
  assert.equal(view.notes[0]?.id, first.id)
  assert.equal(view.notes[0]?.location, 'unavailable')
  await assert.rejects(fx.service.prepareRefresh(10, fx.report, session[0], session[2],
    { mode: 'uncovered', diffHash: displayedHash(SAMPLE_HUNK) }), /repository changed/)
})

test('requested notes stay on the clicked file while the panel shows another one, hides or reloads', async t => {
  const fx = await notebook(t)
  const { contextId, pending } = fx.begin()
  assert.match(contextId, /^notes-[0-9a-f]{32}$/)
  const command = parseSessionCommand({ tool: { kind: 'git-notes', request: { action: 'list', contextId } } })
  assert.equal(command.kind, 'git-notes')
  await assert.rejects(fx.add(11, 11, contextId), /list notes-[0-9a-f]{32} before adding/)
  fx.service.reportDiffContext(10, { ...fx.report, path: 'src/other.ts' })
  const listed = await fx.cli(command.request) as Record<string, unknown>
  assert.equal(listed.contextId, contextId)
  assert.equal(listed.path, appPath)
  assert.equal(listed.repoFolder, '/repo/demo')
  assert.match(String(listed.diff), /new:11 \+const nextVal/)
  assert.equal((await fx.add(11, 11, contextId)).added.length, 1)
  fx.service.reportDiffContext(10, null, fx.report)
  assert.equal((await fx.add(12, 12, contextId)).added.length, 1)
  fx.service.releaseSender(10)
  // The tab can be closed too. The saved note is what the person asked for.
  fx.tabs.delete(TAB_A)
  assert.equal((await fx.list(contextId)).notes.length, 2)
  assert.ok(pending())
  assert.equal(fx.held.size, 1)
  assert.deepEqual((await fx.read()).notes.map(n => n.startLine).sort(), [11, 12])
})

test('requested notes ask for another read of the same ID when the diff changed', async t => {
  const fx = await notebook(t)
  const { contextId } = fx.begin()
  await fx.list(contextId)
  fx.setDiff(SAMPLE_HUNK.replace('compute()', 'other()'))
  await assert.rejects(fx.add(11, 11, contextId), new RegExp(`changed since it was read. Run list ${contextId} again`))
  await fx.list(contextId)
  assert.equal((await fx.add(11, 11, contextId)).added.length, 1)
  fx.setWorkingExists(false)
  await assert.rejects(fx.list(contextId))
  fx.setWorkingExists(true)
  await fx.list(contextId)
})

test('requested notes end with their session process, workspace, owner, withdrawal or time, and let go of their reads', async t => {
  const fx = await notebook(t)
  const ended = async (contextId: string) => {
    await assert.rejects(fx.list(contextId), /Add notes again/)
    assert.equal(fx.held.size, 0)
    fx.select()
  }
  const first = fx.begin()
  for (const [id, owner] of [['other-session', session[2]], [session[0], 'owner-b']] as const) {
    const { contextId } = fx.begin()
    await assert.rejects(fx.service.handleCliRequest(id, PROFILE, owner, { action: 'list', contextId }), /Add notes again/)
  }
  first.revoke()
  fx.service.endSession('other-session')
  fx.service.endSession(session[0])
  await ended(first.contextId)
  const second = fx.begin()
  fx.service.invalidateWorkspace(PROFILE)
  assert.ok(!second.pending())
  await ended(second.contextId)
  const third = fx.begin()
  fx.tabs.get(TAB_A)!.ownerId = 'owner-b'
  await assert.rejects(fx.list(third.contextId), /Add notes again/)
  assert.throws(() => fx.begin(), /open diff changed/)
  fx.tabs.get(TAB_A)!.ownerId = 'owner-a'
  await ended(third.contextId)
  // Use extends it. Silence ends it.
  const start = Date.now()
  let now = start
  t.mock.method(Date, 'now', () => now)
  const last = fx.begin()
  for (const minutes of [20, 40, 60]) {
    now = start + minutes * 60_000
    await fx.list(last.contextId)
  }
  now += 31 * 60_000
  await ended(last.contextId)
  const many = Array.from({ length: 33 }, () => fx.begin())
  assert.deepEqual([many[0]!.pending(), many[1]!.pending(), many[32]!.pending()], [false, true, true])
  fx.service.endSession(session[0])
  assert.equal(fx.held.size, 0)
})

test('notes asked for in the chat can be added after the panel moved on, while deleting still needs it', async t => {
  const fx = await notebook(t)
  const { contextId } = await fx.current()
  fx.service.reportDiffContext(10, { ...fx.report, path: 'src/other.ts' })
  const note = (await fx.add(11, 11, contextId)).added[0]!
  fx.service.releaseSender(10)
  assert.equal((await fx.add(12, 12, contextId)).added.length, 1)
  assert.equal(fx.held.size, 0, 'nothing keeps reading after the add')
  fx.tabs.set(TAB_A, { senderId: 99, ownerId: 'owner-a', detached: true })
  await assert.rejects(fx.cli({ action: 'delete', noteId: note.id, contextId }), /Stale or invalid contextId/)
  fx.tabs.set(TAB_A, { senderId: 10, ownerId: 'owner-b', detached: false })
  await assert.rejects(fx.add(11, 11, contextId), /Stale or invalid contextId/)
  fx.tabs.set(TAB_A, { senderId: 10, ownerId: 'owner-a', detached: false })
  fx.select()
  await fx.cli({ action: 'delete', noteId: note.id, contextId })
  assert.equal((await fx.read()).notes.length, 1)
})

test('a new explanation replaces outdated ones that have no conversation and keeps what they said', async t => {
  const fx = await notebook(t)
  const old = [(await fx.add(11, 11, undefined, 'First')).added[0]!, (await fx.add(12, 12, undefined, 'Second')).added[0]!]
  fx.setDiff(SAMPLE_HUNK.replace('compute()', 'other()').replace('retryLimit = 3', 'retryLimit = 4'))
  assert.deepEqual((await fx.read()).notes.map(n => n.stale), [true, true])
  assert.equal((await fx.add(400)).added.length, 0)
  assert.equal((await fx.read()).notes.length, 2, 'an unusable new note removes nothing')
  const result = await fx.add(11, 12, undefined, 'Both')
  assert.deepEqual(result.replaced?.sort(), old.map(n => n.id).sort())
  const [note, ...others] = (await fx.read()).notes
  assert.equal(others.length, 0)
  assert.equal(note!.body, 'Both')
  assert.equal(note!.stale, false)
  assert.deepEqual(note!.previous?.map(p => p.body).sort(), ['First', 'Second'])
  for (let i = 1; i < 6; i++) {
    fx.setDiff(SAMPLE_HUNK.replace('compute()', 'again' + i + '()'))
    assert.equal((await fx.add(11, 12, undefined, 'Round ' + i)).replaced?.length, 1)
  }
  assert.deepEqual((await fx.read()).notes[0]!.previous?.map(p => p.body), ['Both', 'Round 1', 'Round 2', 'Round 3', 'Round 4'])
})

test('a new explanation never replaces an outdated one with a conversation', async t => {
  const fx = await notebook(t)
  const kept = (await fx.add(11)).added[0]!
  await fx.add(12)
  const questionId = await fx.ask(kept.id)
  fx.setDiff(SAMPLE_HUNK.replace('compute()', 'other()').replace('retryLimit = 3', 'retryLimit = 4'))
  const result = await fx.add(11, 12, undefined, 'Both')
  assert.equal(result.skipped[0]?.reason, 'changed-note-reattach-first')
  assert.equal(result.replaced, undefined)
  const { notes } = await fx.read()
  assert.equal(notes.length, 2, 'the one without a conversation is not lost either')
  assert.equal(notes.find(n => n.id === kept.id)?.thread[0]?.id, questionId)
})

test('a new explanation keeps an older one whose code still exists elsewhere', async t => {
  const fx = await notebook(t)
  fx.setDiff(additions('first', 'return null', 'last'))
  const kept = (await fx.add(2)).added[0]!
  // The statement now appears twice, so Desktop cannot tell which one the note is for.
  const text = additions('one', 'two', 'first', 'return null', 'return null', 'last')
  fx.setDiff(text)
  assert.equal((await fx.read()).notes[0]!.location, 'ambiguous')
  const { scope } = await fx.service.prepareRefresh(10, fx.report, session[0], session[2], { mode: 'uncovered', diffHash: displayedHash(text) })
  for (const contextId of [undefined, scope.contextId]) {
    const result = await fx.add(2, 2, contextId, 'About other code')
    assert.equal(result.skipped[0]?.reason, 'changed-note-reattach-first')
    assert.equal(result.replaced, undefined)
  }
  assert.deepEqual((await fx.read()).notes.map(n => n.id), [kept.id])
})

test('notes asked for in the chat are not saved once their workspace, owner or process ended, even while they wait or read', async t => {
  const fx = await notebook(t)
  const readDiff = fx.deps.readRepoDiff
  const endings: [string, () => void][] = [
    ['workspace', () => fx.service.invalidateWorkspace(PROFILE)],
    ['owner', () => { fx.tabs.get(TAB_A)!.ownerId = 'owner-b' }],
    ['process', () => fx.service.endSession(session[0])],
  ]
  for (const [name, end] of endings) for (const during of ['wait', 'read']) {
    fx.tabs.get(TAB_A)!.ownerId = 'owner-a'
    fx.select()
    const { contextId } = await fx.current()
    if (during === 'read') fx.deps.readRepoDiff = async (...args) => { end(); return readDiff(...args) }
    const adding = fx.add(11, 11, contextId)
    if (during === 'wait') end()
    await assert.rejects(adding, /Stale or invalid contextId/, `${name}, ${during}`)
    fx.deps.readRepoDiff = readDiff
    assert.equal(fx.held.size, 0)
  }
  fx.tabs.get(TAB_A)!.ownerId = 'owner-a'
  fx.select()
  assert.deepEqual((await fx.read()).notes, [])
})

/** Added lines that need three pages. */
const longDiff = (last = 'z') => additions(...Array.from({ length: 200 }, (_, i) => i === 199 ? last.repeat(1000) : String(i % 10).repeat(1000)))

type PageResult = { diff: string; page?: number; pages?: number; more?: string; truncated: boolean }

test('a long diff is read in pages, and a note needs every page of its range', async t => {
  const fx = await notebook(t)
  fx.setDiff(longDiff())
  const { contextId } = fx.begin()
  const chat = (await fx.current()).contextId
  for (const id of [contextId, chat]) {
    const page = (number?: number) => fx.cli({ action: 'list', contextId: id, ...(number ? { page: number } : {}) }) as Promise<PageResult>
    const first = await page(1)
    assert.deepEqual([first.page, first.pages, first.truncated], [1, 3, false])
    assert.match(first.more!, new RegExp('list ' + id + ' 2'))
    const lines = (text: string) => [...text.matchAll(/^new:(\d+) /gm)].map(match => Number(match[1]))
    const lastRead = lines(first.diff).at(-1)!
    const next = lastRead + 1
    // Nothing is guessed on a page that the session has not read, nor on a range that reaches into one.
    for (const [from, to] of [[next, next], [lastRead, next]]) {
      const refused = await fx.add(from!, to, id)
      assert.deepEqual(refused.added, [])
      assert.deepEqual(refused.skipped, [{ side: 'new', startLine: from, endLine: to, reason: 'page-not-read', page: 2 }])
    }
    const second = await page(2)
    const third = await page(3)
    assert.equal(third.more, undefined)
    assert.deepEqual([first, second, third].flatMap(p => lines(p.diff)), Array.from({ length: 200 }, (_, i) => i + 1), 'the pages join without a gap')
    const added = await fx.add(lastRead, next, id)
    assert.equal(added.added.length, 1)
    await fx.service.deleteNoteFromUi(PROFILE, 10, 'repo-1', appPath, false, added.added[0]!.id)
    await assert.rejects(page(4), /has 3 pages/)
  }
  // Reading an edited diff starts over.
  fx.setDiff(longDiff('y'))
  await assert.rejects(fx.cli({ action: 'list', contextId, page: 2 }), /Read it again from the start/)
  await assert.rejects(fx.cli({ action: 'list', contextId: chat, page: 2 }), /Call current again/)
  await fx.list(contextId)
  assert.equal((await fx.add(200, 200, contextId)).skipped[0]?.reason, 'page-not-read', 'pages of the earlier diff do not count')
})

test('a fix request is answered with the new place and explanation of the note, checked against the diff', async t => {
  const fx = await notebook(t)
  fx.setDiff(additions('one', 'two', 'three'))
  const note = (await fx.add(2)).added[0]!
  const request = async (question: string) => {
    const asked = await fx.service.createQuestionFromUi({ ...fx.askInput(), diffHash: displayedHash(text), target: { kind: 'note', noteId: note.id }, question, fix: true })
    await fx.service.markQuestionSubmitted(PROFILE, '/repo/demo', appPath, false, note.id, asked.questionId)
    asked.release()
    assert.equal(asked.fix, true)
    return asked.questionId
  }
  let text = additions('one', 'two', 'three')
  const questionId = await request('It should say 2')
  // The session edits the file, so the note no longer matches its code.
  text = additions('zero', 'one', '2', 'three')
  fx.setDiff(text)
  const reply = (fixed: object | undefined, id = questionId) =>
    fx.cli({ action: 'reply', noteId: note.id, questionId: id, text: 'You were right. It says 2 now. The test passes.', ...(fixed && { fixed }) })
  await assert.rejects(reply({ startLine: 40, endLine: 41, body: 'x' }), /not in the working tree diff/)
  await assert.rejects(reply({ startLine: 3, endLine: 3 }), /needs a body/)
  await assert.rejects(reply({ startLine: 3, endLine: 2, body: 'x' }), /Invalid fixed/)
  await assert.rejects(reply({ startLine: 3, endLine: 3, body: 'x', path: '/etc/passwd' }), /Invalid fixed/)
  assert.equal((await fx.read()).notes[0]!.thread.at(-1)!.status, 'pending', 'a refused reply changes nothing')
  const done = await reply({ startLine: 3, endLine: 3, title: 'Says 2', body: 'The number is shown as a digit.' }) as { attachedTo: unknown }
  assert.deepEqual(done.attachedTo, { startLine: 3, endLine: 3, quote: '+2' })
  const [moved] = (await fx.read()).notes
  assert.deepEqual([moved!.id, moved!.startLine, moved!.title, moved!.body, moved!.stale, moved!.location], [note.id, 3, 'Says 2', 'The number is shown as a digit.', false, undefined])
  assert.equal(moved!.previous?.at(-1)?.body, 'Saved explanation')
  assert.deepEqual(moved!.thread.map(message => [message.role, message.fix ?? false, message.status]), [['user', true, 'answered'], ['assistant', false, undefined]])
  // Without a change, the answer stays plain. Only an answer to a fix request can move a note.
  await reply(undefined, await request('Still wrong'))
  const plain = await fx.service.createQuestionFromUi({ ...fx.askInput(), diffHash: displayedHash(text), target: { kind: 'note', noteId: note.id }, question: 'Why?' })
  plain.release()
  await assert.rejects(reply({ startLine: 1, endLine: 1, body: 'x' }, plain.questionId), /Only the answer to a fix request/)
  assert.equal((await fx.read()).notes[0]!.startLine, 3)
})

test('a fix of a staged change moves the conversation to the new uncommitted lines, but never onto another note', async t => {
  const fx = await notebook(t)
  const text = additions('one', 'two')
  fx.setWorkingExists(false)
  fx.setStagedDiff(text)
  fx.select(true)
  const note = (await fx.add(2)).added[0]!
  const asked = await fx.service.createQuestionFromUi({ ...fx.askInput(), staged: true, diffHash: displayedHash(text), target: { kind: 'note', noteId: note.id }, question: 'Wrong', fix: true })
  asked.release()
  const reply = (startLine: number) => fx.cli({ action: 'reply', noteId: note.id, questionId: asked.questionId, text: 'Fixed.', fixed: { startLine, endLine: startLine, body: 'Now two.' } })
  fx.setWorkingExists(true)
  fx.setDiff(['@@ -1,2 +1,3 @@', ' one', '-two', '+TWO', '+three'].join('\n'))
  fx.select(false)
  const other = (await fx.add(3)).added[0]!
  fx.changed.length = 0
  await assert.rejects(reply(3), /Another note is attached/)
  await reply(2)
  assert.deepEqual((await fx.read(false)).notes.filter(n => n.sourceStaged === undefined).map(n => [n.id, n.startLine]).sort(), [[note.id, 2], [other.id, 3]].sort())
  assert.equal((await fx.read(true)).notes.filter(n => n.sourceStaged === undefined).length, 0)
  assert.deepEqual(fx.changed.slice(-2).map(event => event.staged).sort(), [false, true], 'both sides show the change')
  assert.equal(fx.held.size, 0, 'no Git read stays open')
})

test('a fix does not move a note while another question about it is still being sent', async t => {
  const fx = await notebook(t)
  const text = additions('one', 'two')
  fx.setWorkingExists(false)
  fx.setStagedDiff(text)
  fx.select(true)
  const note = (await fx.add(2)).added[0]!
  const ask = (question: string, fix?: true) => fx.service.createQuestionFromUi({ ...fx.askInput(), staged: true, diffHash: displayedHash(text),
    target: { kind: 'note', noteId: note.id }, question, ...(fix && { fix }) })
  const asked = await ask('Wrong', true)
  await fx.service.markQuestionSubmitted(PROFILE, '/repo/demo', appPath, true, note.id, asked.questionId)
  asked.release()
  const next = await ask('And why?')
  fx.setWorkingExists(true)
  fx.setDiff(['@@ -1,2 +1,2 @@', ' one', '-two', '+TWO'].join('\n'))
  const reply = () => fx.cli({ action: 'reply', noteId: note.id, questionId: asked.questionId, text: 'Fixed.', fixed: { startLine: 2, endLine: 2, body: 'Now two.' } })
  await assert.rejects(reply(), /still being sent/)
  assert.equal(next.pending(), true, 'the question goes on to the note that it was written for')
  next.release()
  await reply()
  assert.equal((await fx.read(false)).notes.find(n => n.id === note.id)!.startLine, 2)

  // The answer to a request can arrive before Desktop has seen that the request was taken.
  fx.setWorkingExists(true)
  fx.select(false)
  const quick = await fx.service.createQuestionFromUi({ ...fx.askInput(), diffHash: displayedHash(['@@ -1,2 +1,2 @@', ' one', '-two', '+TWO'].join('\n')),
    target: { kind: 'note', noteId: note.id }, question: 'Still wrong', fix: true })
  await fx.cli({ action: 'reply', noteId: note.id, questionId: quick.questionId, text: 'Fixed.', fixed: { startLine: 2, endLine: 2, body: 'Two again.' } })
  quick.release()
  assert.equal(fx.held.size, 0)
})

test('a file at its notes limit still says so after it was staged', async t => {
  const fx = await notebook(t)
  const text = additions(...Array.from({ length: 100 }, (_, i) => 'line ' + i))
  fx.setDiff(text)
  const { contextId } = await fx.current()
  for (const from of [1, 51]) {
    await fx.cli({ action: 'add', contextId, notes: Array.from({ length: 50 }, (_, i) => ({ side: 'new', startLine: from + i, endLine: from + i, body: 'Note' })) })
  }
  assert.equal((await fx.read()).full, 'file')
  fx.setWorkingExists(false)
  fx.setStagedDiff(text)
  const staged = await fx.read(true)
  assert.equal(staged.notes.length, 100)
  assert.equal(staged.full, 'file')
})

test('a page says when it holds only the start of a very long line', async t => {
  const fx = await notebook(t)
  fx.setDiff(additions('const short = 1', 'x'.repeat(60_000) + 'END', ...Array.from({ length: 60 }, () => 'y'.repeat(1000))))
  const { contextId } = fx.begin()
  const first = await fx.cli({ action: 'list', contextId }) as PageResult
  assert.equal(first.truncated, true)
  assert.doesNotMatch(first.diff, /END/)
  const last = await fx.cli({ action: 'list', contextId, page: first.pages! }) as PageResult
  assert.equal(last.truncated, false, 'the other pages are complete')
})

test('Refresh and Regenerate read a long diff in pages, starting at the range to explain', async t => {
  const fx = await notebook(t)
  const text = longDiff()
  fx.setDiff(text)
  const { contextId } = fx.begin()
  await fx.list(contextId)
  await fx.cli({ action: 'list', contextId, page: 3 })
  const saved = (await fx.add(200, 200, contextId)).added[0]!
  const uncovered = (await fx.service.prepareRefresh(10, fx.report, session[0], session[2], { mode: 'uncovered', diffHash: displayedHash(text) })).contextId
  await fx.list(uncovered)
  assert.equal((await fx.add(199, 199, uncovered)).skipped[0]?.reason, 'page-not-read')
  const { contextId: regenerate } = await fx.service.prepareRefresh(10, fx.report, session[0], session[2],
    { mode: 'regenerate', diffHash: displayedHash(text), noteId: saved.id, revision: saved.revision ?? 0 })
  await assert.rejects(fx.add(200, 200, regenerate), /Run list refresh-[0-9a-f]{32} 3 first/)
  assert.equal((await fx.cli({ action: 'list', contextId: regenerate }) as PageResult).page, 3)
  const result = await fx.cli({ action: 'add', contextId: regenerate, notes: [{ side: 'new', startLine: 200, endLine: 200, body: 'Again' }] }) as { regenerated: GitDiffNote }
  assert.equal(result.regenerated.body, 'Again')
})

/** Other files of the workspace that hold this many notes in all, oldest first. */
async function fillWorkspace(fx: Awaited<ReturnType<typeof notebook>>, count: number, change: (note: GitDiffNote, index: number) => void) {
  const template = (await fx.add(1)).added[0]!
  await fx.service.deleteNoteFromUi(PROFILE, 10, 'repo-1', appPath, false, template.id)
  type Stored = { buckets: Record<string, { repoFolder: string; path: string; staged: boolean; notes: GitDiffNote[] }> }
  const store = fx.service as unknown as { loadWorkspace(id: string): Promise<Stored>; saveWorkspace(id: string, data: Stored): Promise<void> }
  const data = await store.loadWorkspace(PROFILE)
  for (let i = 0; i < count; i++) {
    const path = `other-${i % 10}.txt`
    const bucket = data.buckets[fileBucketKey('/repo/demo', path, false)] ??= { repoFolder: '/repo/demo', path, staged: false, notes: [] }
    const at = new Date(1_700_000_000_000 + i).toISOString()
    const note: GitDiffNote = { ...template, id: 'n-' + i.toString(16).padStart(16, '0'), createdAt: at, updatedAt: at, thread: [] }
    change(note, i)
    bucket.notes.push(note)
  }
  await store.saveWorkspace(PROFILE, data)
  return async () => Object.values((await store.loadWorkspace(PROFILE)).buckets).flatMap(bucket => bucket.notes.map(note => note.id))
}
const question = (): GitDiffNote['thread'] => [{ id: 'q-12345678', role: 'user', text: 'Why?', createdAt: '2026-01-01T00:00:00.000Z', status: 'answered' }]

test('at the workspace limit only the oldest explanation of another file makes room, for a note and for a line question', async t => {
  const fx = await notebook(t)
  fx.setDiff(additions('one', 'two', 'three'))
  // The two oldest have a conversation or are questions, so they stay.
  const ids = await fillWorkspace(fx, MAX_NOTES_PER_WORKSPACE, (note, i) => {
    if (i === 0) note.thread = question()
    if (i === 1) note.kind = 'question'
  })
  const id = (i: number) => 'n-' + i.toString(16).padStart(16, '0')
  const mine = (await fx.add(1)).added[0]!
  const first = await ids()
  assert.ok(!first.includes(id(2)))
  for (const kept of [id(0), id(1), id(3), mine.id]) assert.ok(first.includes(kept))
  const asked = await fx.service.createQuestionFromUi({ ...fx.askInput(), target: { kind: 'line', side: 'new', line: 2, text: '+two' }, question: 'Why?' })
  asked.release()
  const second = await ids()
  assert.ok(!second.includes(id(3)))
  assert.ok(second.includes(mine.id), 'the file being written keeps its notes')
  assert.equal(second.length, MAX_NOTES_PER_WORKSPACE)
})

test('a workspace full of conversations refuses new notes and questions and removes none', async t => {
  const fx = await notebook(t)
  fx.setDiff(additions('one', 'two'))
  const ids = await fillWorkspace(fx, MAX_NOTES_PER_WORKSPACE, note => { note.thread = question() })
  assert.equal((await fx.read()).full, 'workspace', 'the panel says why')
  assert.equal((await fx.add(1)).skipped[0]?.reason, 'limit-reached')
  await assert.rejects(fx.service.createQuestionFromUi({ ...fx.askInput(), target: { kind: 'line', side: 'new', line: 2, text: '+two' }, question: 'Why?' }),
    /limit has been reached/)
  assert.equal((await ids()).length, MAX_NOTES_PER_WORKSPACE)
  // The person reviews one file, also one that Git no longer shows, and clears exactly what they saw.
  const files = await fx.service.listConversations(PROFILE)
  assert.deepEqual(files.map(file => file.notes.length), Array<number>(10).fill(50))
  const { repoFolder, path, staged, notes } = files[3]!
  const seen = notes.map(note => ({ noteId: note.id, revision: note.revision ?? 0 }))
  const clear = (list: typeof seen) => fx.service.clearConversations(PROFILE, repoFolder, path, staged, list)
  await assert.rejects(clear(seen.slice(1)), /Review them again/)
  await assert.rejects(clear(seen.map((entry, i) => i ? entry : { ...entry, revision: 9 })), /Review them again/)
  assert.equal((await ids()).length, MAX_NOTES_PER_WORKSPACE)
  await clear(seen)
  assert.equal((await ids()).length, MAX_NOTES_PER_WORKSPACE - 50)
  assert.equal((await fx.read()).full, undefined)
  assert.equal((await fx.add(1)).added.length, 1)
})

test('clearing conversations keeps the explanations of that file', async t => {
  const fx = await notebook(t)
  fx.setDiff(additions('one', 'two'))
  const plain = (await fx.add(1)).added[0]!
  await fx.ask((await fx.add(2)).added[0]!.id)
  const [file] = await fx.service.listConversations(PROFILE)
  assert.equal(file!.notes.length, 1)
  await fx.service.clearConversations(PROFILE, file!.repoFolder, file!.path, file!.staged, file!.notes.map(n => ({ noteId: n.id, revision: n.revision ?? 0 })))
  assert.deepEqual((await fx.read()).notes.map(n => n.id), [plain.id])
})

test('a waiting question says when the session that got it is closed', async t => {
  const fx = await notebook(t)
  fx.setDiff(additions('one'))
  await fx.ask((await fx.add(1)).added[0]!.id)
  assert.equal((await fx.read()).notes[0]!.thread[0]!.sessionClosed, undefined)
  fx.closedSessions.add(session[0])
  assert.equal((await fx.read()).notes[0]!.thread[0]!.sessionClosed, true)
})

test('the helper cannot remove a note with a conversation, and the person still can', async t => {
  const fx = await notebook(t)
  fx.setDiff(additions('one', 'two'))
  const plain = (await fx.add(1)).added[0]!
  const talked = (await fx.add(2)).added[0]!
  await fx.ask(talked.id)
  const { contextId } = await fx.current()
  for (const extra of [{}, { contextId }]) {
    await assert.rejects(fx.cli({ action: 'delete', noteId: talked.id, ...extra }), /Only the person can remove it/)
  }
  await fx.cli({ action: 'delete', noteId: plain.id })
  assert.deepEqual((await fx.read()).notes.map(n => n.id), [talked.id])
  assert.equal(await fx.service.deleteNoteFromUi(PROFILE, 10, 'repo-1', appPath, false, talked.id), true)
})
