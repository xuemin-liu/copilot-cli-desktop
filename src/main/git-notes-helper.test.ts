import { promptInsertText } from '../renderer/prompt-insert.js'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { promisify } from 'node:util'
import vm from 'node:vm'
import { MAX_NOTE_TITLE_CHARS, parseGitNotesRequest } from './git-diff-notes.js'
import { composeAddDiffNotesPrompt, composeLineQuestionPrompt, composeNoteQuestionPrompt, PROMPT_BUDGET } from './git-prompt.js'
import { GIT_NOTES_HELPER_PS, GIT_NOTES_HELPER_SH, gitNotesInstructions, gitNotesReplyRequest, handleGitNotesHttpRequest, readBoundedStdin, WSL_GIT_NOTES_GUIDE, type BoundedStdinStream } from './git-notes-helper.js'
import { sessionBrowserAllowed, wslSessionToolsAllowed } from './session-tools-policy.js'
import { sessionTaskDecision, type SessionTaskState } from './session-task.js'
import { parseSessionCommand } from './wsl-session-command.js'

const REQUEST = 'notes-' + 'a'.repeat(32)

class FakeStdin extends EventEmitter implements BoundedStdinStream {
  isTTY?: boolean
  paused = false
  resumed = false
  pause() { this.paused = true; return this }
  resume() { this.resumed = true; return this }
}

const TARGET = 'target-' + 'a'.repeat(32)
const REVIEW = 'review-' + 'b'.repeat(32)
const FIX_REPLY = { action: 'reply', noteId: 'n-12345678', questionId: 'q-12345678', text: 'Fixed it', fixed: { startLine: 2, endLine: 3, title: 'Short', body: 'Now checks twice' } }

test('readBoundedStdin rejects TTY, enforces 256 KiB cap, times out, and reads valid UTF-8', async () => {
  const tty = new FakeStdin()
  tty.isTTY = true
  await assert.rejects(() => readBoundedStdin(tty), /Pipe input on stdin/)

  const big = new FakeStdin()
  const bigPromise = readBoundedStdin(big, 16, 1_000)
  big.emit('data', Buffer.alloc(17, 'a'))
  await assert.rejects(() => bigPromise, /exceeds/)
  assert.equal(big.paused, true)

  const slow = new FakeStdin()
  await assert.rejects(() => readBoundedStdin(slow, 1024, 30), /Timed out/)
  assert.equal(slow.paused, true)

  const ok = new FakeStdin()
  const okPromise = readBoundedStdin(ok, 1024, 1_000)
  ok.emit('data', Buffer.from('hello '))
  ok.emit('data', Buffer.from('notes'))
  ok.emit('end')
  assert.equal(await okPromise, 'hello notes')
})

test('parseSessionCommand accepts valid WSL git-notes payloads and rejects malformed ones', () => {
  const parsed = parseSessionCommand({ tool: { kind: 'git-notes', request: { action: 'current' } } })
  assert.deepEqual(parsed, { kind: 'git-notes', request: { action: 'current' } })

  const reply = parseSessionCommand({
    tool: { kind: 'git-notes', request: { action: 'reply', noteId: 'n-01234567', questionId: 'q-89abcdef', text: 'Answer' } },
  })
  assert.equal(reply.kind, 'git-notes')

  assert.throws(() => parseSessionCommand({ tool: { kind: 'git-notes', request: { action: 'add', contextId: 'bad', notes: [] } } }))
  assert.throws(() => parseSessionCommand({ tool: { kind: 'git-notes', request: { action: 'current' }, extra: true } }))
  const list = (request: object) => () => parseSessionCommand({ tool: { kind: 'git-notes', request: { action: 'list', ...request } } })
  assert.doesNotThrow(list({ contextId: REQUEST, page: 2 }))
  for (const wrong of [{ page: 2 }, { contextId: REQUEST, page: 0 }, { contextId: REQUEST, page: 1.5 }, { contextId: REQUEST, page: '2' }]) {
    assert.throws(list(wrong), /A page is a number/)
  }
})

test('the WSL channel accepts the steps for all changes, also from a new conversation', () => {
  for (const request of [{ action: 'targets' }, { action: 'open', targetId: TARGET }, { action: 'list', contextId: REVIEW + '.3', page: 2 },
    { action: 'summary', contextId: REVIEW, text: 'Orders are checked twice.' }]) {
    assert.deepEqual(parseSessionCommand({ tool: { kind: 'git-notes', request }, caller: 'process' }), { kind: 'git-notes', request })
  }
  assert.throws(() => parseSessionCommand({ tool: { kind: 'git-notes', request: { action: 'open', targetId: '/work/demo' } } }))
})

test('a caller that Linux checked only by its process can use git-notes and no other tool', () => {
  const notes = { kind: 'git-notes', request: { action: 'current' } }
  assert.deepEqual(parseSessionCommand({ tool: notes, caller: 'process' }), notes)
  assert.throws(() => parseSessionCommand({ tool: notes, caller: 'anything' }))
  for (const tool of [
    { kind: 'terminal', request: { action: 'list' } },
    { kind: 'browser', command: 'tabs', args: [] },
    { kind: 'desktop', command: 'windows', args: [] },
  ]) {
    assert.doesNotThrow(() => parseSessionCommand({ tool }))
    assert.throws(() => parseSessionCommand({ tool, caller: 'process' }))
  }
})

test('composeNoteQuestionPrompt stays under PROMPT_BUDGET, preserves tail IDs/command, masks secrets, and uses fenceFor', () => {
  const prompt = composeNoteQuestionPrompt({
    repoName: 'demo',
    folder: '/repo/demo',
    path: 'src/app.ts',
    staged: false,
    noteId: 'n-deadbeef',
    questionId: 'q-cafebabe',
    side: 'new',
    startLine: 10,
    endLine: 15,
    title: 'Caching ``` fence',
    noteBody: `${'A'.repeat(7_500)}\n\`\`\`\nend`,
    excerpt: '+const x = "```"\n+const token = "ghp_123456789012345678901234567890123456"',
    sensitive: false,
    history: Array.from({ length: 10 }, (_, i) => ({ role: i % 2 === 0 ? 'user' as const : 'assistant' as const, text: `Turn ${i}: ${'B'.repeat(600)}` })),
    question: 'Why not use WeakMap here? Also check ```code```',
    platform: 'win32',
    wsl: false,
  })
  assert.ok(prompt.length <= PROMPT_BUDGET, `prompt length ${prompt.length} exceeded ${PROMPT_BUDGET}`)
  assert.match(prompt, /n-deadbeef/)
  assert.match(prompt, /q-cafebabe/)
  assert.match(prompt, /Why not use WeakMap here\?/)
  assert.match(prompt, /COPILOT_DESKTOP_GIT_NOTES_HELPER/)
  assert.match(prompt, /````/)
  assert.doesNotMatch(prompt, /ghp_123456789012345678901234567890123456/)

  const wslPrompt = composeAddDiffNotesPrompt({
    contextId: REQUEST, repoName: 'demo', folder: '/home/u/demo', path: 'src/a.ts', staged: true, wsl: true,
  })
  assert.ok(wslPrompt.length <= PROMPT_BUDGET)
  assert.ok(wslPrompt.includes('sh "$COPILOT_DESKTOP_GIT_NOTES_HELPER" list ' + REQUEST))
  assert.match(wslPrompt, /Do NOT edit or add comments to any source code files/)
})

test('a follow-up explains failed verification without including an excerpt or claiming the path is sensitive', () => {
  const prompt = composeNoteQuestionPrompt({
    repoName: 'demo', folder: '/repo', path: 'src/app.ts', staged: true, noteId: 'n-deadbeef', questionId: 'q-cafebabe',
    side: 'new', startLine: 10, endLine: 10, noteBody: 'Earlier note', excerpt: 'unverified text',
    sensitive: false, withheldReason: 'snapshot-mismatch', history: [], question: 'What changed?',
  })
  assert.match(prompt, /excerpt withheld.*did not match/)
  assert.doesNotMatch(prompt, /sensitive|unverified text|Refresh the diff|Rescan repositories/)
})

test('a fix request tells the session to check, fix, test and answer, also for a note on a commit', () => {
  const input = {
    repoName: 'demo', folder: '/repo', path: 'src/app.ts', staged: false, noteId: 'n-deadbeef', questionId: 'q-cafebabe', side: 'new' as const,
    startLine: 10, endLine: 10, noteBody: 'Earlier note', excerpt: '+const a = 1', sensitive: false, withheldReason: null, history: [], question: 'It must be 2', wsl: true,
  }
  const prompt = composeNoteQuestionPrompt({ ...input, fix: true })
  assert.match(prompt, /^Fix a problem that the person found/)
  // The guides forbid edits for notes and replies, except for a request with this start.
  for (const guide of [WSL_GIT_NOTES_GUIDE, gitNotesInstructions('win32'), gitNotesInstructions('linux')]) assert.match(guide, /only exception is a request that starts with "Fix a problem that the person found"/)
  assert.match(prompt, /What the person says is wrong[\s\S]*It must be 2/)
  assert.match(prompt, /If the code is right, change nothing/)
  assert.match(prompt, /Do not commit, stage/)
  assert.doesNotMatch(prompt, /Do NOT edit source files/)
  const example = JSON.parse(/^ +(\{"action":"reply".*\})$/m.exec(prompt)![1]!) as unknown
  assert.deepEqual((parseGitNotesRequest(example) as { fixed?: object }).fixed, { startLine: 10, endLine: 14, title: 'Short title', body: 'What this code does now' })
  const onCommit = composeNoteQuestionPrompt({ ...input, fix: true, commit: 'a'.repeat(40) })
  assert.match(onCommit, /commit a{12} in/)
  assert.match(onCommit, /Leave that commit as it is/)
  assert.doesNotMatch(onCommit, /fixed/)
  assert.match(composeNoteQuestionPrompt(input), /Do NOT edit source files/)
})

test('a line question explains truncation without asking the CLI to stage changes', () => {
  const prompt = composeLineQuestionPrompt({
    folder: '/repo', path: 'src/app.ts', staged: true, side: 'new', line: 10,
    excerpt: 'unverified text', withheldReason: 'diff-truncated', question: 'What changed?',
  })
  assert.match(prompt, /excerpt withheld.*too large to verify/)
  assert.doesNotMatch(prompt, /unverified text|Try staging|Rescan repositories/)
})

test('the request to add notes never asks the CLI to compare with a shortened path as if it were whole', () => {
  const step = (folder: string, path = 'src/a.ts') => {
    const prompt = composeAddDiffNotesPrompt({ contextId: REQUEST, repoName: 'demo', folder, path, staged: false, wsl: true })
    assert.ok(prompt.length <= PROMPT_BUDGET)
    assert.match(prompt, /Never copy secrets into notes\.$/, 'the end is never cut off')
    return prompt.split('\n').find(line => line.startsWith('2. '))!
  }
  const long = (length: number) => '/home/u/' + 'abcdefg/'.repeat(600).slice(0, length - 9) + 'z'
  for (const length of [400, 401, 460, 4_096]) {
    assert.equal(long(length).length, length)
    assert.ok(step(long(length)).includes(`its \`repoFolder\` is \`${long(length)}\`. If not`), `${length} characters`)
  }
  const path = long(460).slice(1)
  assert.ok(step('/repo', path).includes(`matches \`${path}\` (working tree)`))
  const both = step(long(4_096), 'p'.repeat(20_000))
  assert.ok(both.includes(`is a longer path that starts with \`${long(4_096).slice(0, 400)}\`. If not`), 'too long for one request')
  assert.ok(both.includes(`matches a longer path that starts with \`${'p'.repeat(400)}\` (working tree)`))
  // Raw, a carriage return in a name would be an Enter in a terminal without bracketed paste.
  const name = 'src/odd\rname\n\t"x"\u007f\u0085.txt'
  for (const [folder, path] of [['/repo', name], ['/home/u/odd\rname', 'src/a.ts']] as const) {
    const prompt = composeAddDiffNotesPrompt({ contextId: REQUEST, repoName: 'demo', folder, path, staged: false, wsl: true })
    assert.doesNotMatch(prompt, /[^\n\x20-\x7e]/)
    assert.equal(prompt.split('\n').length, composeAddDiffNotesPrompt({ contextId: REQUEST, repoName: 'demo', folder: '/repo', path: 'a', staged: false, wsl: true }).split('\n').length)
    assert.doesNotMatch(promptInsertText(prompt, false), /[\r\n]/, 'nothing presses Enter for the person')
  }
  assert.equal(JSON.parse(/matches the JSON string (".*") \(working tree\)/.exec(step('/repo', name))![1]!), name)
  const secret = step('/home/u/ghp_123456789012345678901234567890123456')
  assert.doesNotMatch(secret, /ghp_/)
  assert.match(secret, /`repoFolder` is `[^`]*REDACTED[^`]*` \(apart from text hidden in this request\)\. If not/)
})

test('Host HTTP /git-notes route enforces POST, authorization, size cap, and policy gates', async () => {
  let allowed = true
  const received: Array<{ ownerId: string; body: unknown }> = []
  const server = createServer((req, res) => {
    void handleGitNotesHttpRequest(
      req,
      res,
      () => {
        if (!allowed) throw new Error('Forbidden: read-only session')
        return 'owner-1'
      },
      async (ownerId, body) => {
        received.push({ ownerId, body })
        return { open: true, echo: body }
      },
    )
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = (server.address() as { port: number }).port
    // GET rejected with 405
    const getRes = await fetch(`http://127.0.0.1:${port}/git-notes`)
    assert.equal(getRes.status, 405)

    // POST succeeds for eligible session (including Claude Code / Codex / Antigravity via sessionBrowserAllowed)
    assert.equal(sessionBrowserAllowed({ cli: 'claude' }), true)
    assert.equal(sessionBrowserAllowed({ cli: 'codex' }), true)
    assert.equal(sessionBrowserAllowed({ cli: 'antigravity' }), true)
    assert.equal(wslSessionToolsAllowed({ wslDistro: 'Ubuntu', sessionPermissionPreset: 'default' }), true)
    assert.equal(wslSessionToolsAllowed({ wslDistro: 'Ubuntu', cli: 'claude', sessionPermissionPreset: 'default' }), false)

    const okRes = await fetch(`http://127.0.0.1:${port}/git-notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'current' }),
    })
    assert.equal(okRes.status, 200)
    const okBody = await okRes.json() as { open: boolean }
    assert.equal(okBody.open, true)
    assert.equal(received.length, 1)

    // Oversized body > 256 KiB rejected
    const bigRes = await fetch(`http://127.0.0.1:${port}/git-notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'add', pad: 'x'.repeat(270_000) }),
    })
    assert.equal(bigRes.status, 409)

    // Denied when policy revokes access
    allowed = false
    const denied = await fetch(`http://127.0.0.1:${port}/git-notes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'current' }),
    })
    assert.equal(denied.status, 403)
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('reserved-turn collision guard prevents auto-send on an otherwise idle session', () => {
  const idleState: SessionTaskState = {
    status: 'running',
    activity: 'idle',
    promptVisible: true,
    preset: 'default',
    sideChat: false,
    remote: false,
    draft: false,
    recentInput: false,
    picker: false,
    dialog: false,
    typing: false,
    bracketedPaste: true,
  }
  assert.deepEqual(sessionTaskDecision(idleState, false), { result: 'sent' })
  const reservedTurns = new Set(['tab-1'])
  const canAutoSend = (tabId: string) => !reservedTurns.has(tabId) && sessionTaskDecision(idleState, false).result === 'sent'
  assert.equal(canAutoSend('tab-1'), false)
  reservedTurns.delete('tab-1')
  assert.equal(canAutoSend('tab-1'), true)
})

const windowsGuide = '"$env:COPILOT_DESKTOP_GIT_NOTES_GUIDE"'
const shellGuide = '"$COPILOT_DESKTOP_GIT_NOTES_GUIDE"'

function assertNoteWriting(text: string) {
  assert.match(text, /plain English/)
  assert.match(text, /why the block exists/)
  assert.match(text, /title.*what the block achieves/)
  assert.match(text, /2-5 sentences.*1-2 for a one-line change/)
  assert.match(text, /what could break or who is affected/)
  assert.match(text, /how it was checked.*"Not tested"\. Never claim a check that was not run/)
}

test('host and WSL guides teach plain-text notes and replies with usable examples', () => {
  for (const guide of [gitNotesInstructions('win32'), gitNotesInstructions('linux'), WSL_GIT_NOTES_GUIDE]) {
    const writing = guide.split('When the person asks in the chat')[0]!
    assertNoteWriting(writing)
    assert.match(writing, /plain text without Markdown/)
    assert.match(writing, /Replies.*first sentence/s)
    assert.match(writing, /identifiers.*first use/)

    const example = guide.match(/\{.*"contextId":"<contextId>".*\}/)?.[0]
    assert.ok(example)
    const payload = JSON.parse(example.replace('<contextId>', 'ctx-0123456789abcdef'))
    // The WSL helper fills in the action. The POSIX host sends the file verbatim.
    const add = parseGitNotesRequest(guide === WSL_GIT_NOTES_GUIDE ? { ...payload, action: 'add' } : payload)
    assert.equal(add.action, 'add')
    assert.deepEqual(add.notes.map(note => note.startLine), [12, 42])
    assert.ok(add.notes.every(note => note.title && note.title.length < MAX_NOTE_TITLE_CHARS))

    const reply = guide.match(/\{"action":"reply".*\}/)?.[0]
    assert.ok(reply)
    const json = reply.replace('NOTE_ID', 'n-12345678').replace('QUESTION_ID', 'q-12345678')
    assert.equal(parseGitNotesRequest(JSON.parse(json)).action, 'reply')
    if (guide === WSL_GIT_NOTES_GUIDE) {
      assert.match(guide, /reply NOTE_ID QUESTION_ID <<'REPLY'\n[^\n]+\nREPLY\n/)
      assert.match(guide, /HELPER" reply \/tmp\/git-reply\.json/)
    }
  }
})

test('note replies keep answer-first guidance and the exact command even with little room for context', () => {
  for (const [platform, wsl] of [['win32', false], ['linux', false], ['win32', true]] as const) {
    const long = 'a'.repeat(8_000)
    const prompt = composeNoteQuestionPrompt({
      platform, wsl, repoName: long, folder: long, path: long, staged: false,
      noteId: 'n-12345678', questionId: 'q-87654321', side: 'new', startLine: 1, endLine: 2,
      noteBody: long, excerpt: long, sensitive: false, question: '`'.repeat(2_000),
      history: Array.from({ length: 10 }, () => ({ role: 'user' as const, text: long })),
    })
    assert.ok(prompt.length <= PROMPT_BUDGET)
    assert.match(prompt, /plain English/)
    const advice = prompt.split('\n').find(line => line.startsWith('Answer the question directly in the first sentence'))
    assert.ok(advice)
    assert.match(advice, /^[\x20-\x7e]+$/)
    assert.match(prompt, /HELPER" reply n-12345678 q-87654321/)
    const guide = platform === 'win32' && !wsl ? windowsGuide : shellGuide
    assert.ok(prompt.includes(`${guide} for JSON file usage`))
  }
})

test('composeAddDiffNotesPrompt works without a Node process global (sandboxed renderer) for both Host and WSL', async () => {
  const source = await readFile(new URL('./git-prompt.js', import.meta.url), 'utf8')
  const body = source
    .replace(/^import .*$/gm, '')
    .replace(/^export /gm, '')
  const sandbox = { redactDiagnosticText: (s: string) => s, REQUEST }
  const out = vm.runInNewContext(
    `${body}
    ({
      win: composeAddDiffNotesPrompt({ contextId: REQUEST, repoName: 'demo', folder: 'D:\\\\repo', path: 'src/a.ts', staged: false, platform: 'win32', wsl: false }),
      wsl: composeAddDiffNotesPrompt({ contextId: REQUEST, repoName: 'demo', folder: '/home/u/repo', path: 'src/a.ts', staged: true, wsl: true }),
      fallback: composeAddDiffNotesPrompt({ contextId: REQUEST, repoName: 'demo', folder: '/repo', path: 'src/a.ts', staged: false }),
    })`,
    sandbox,
  ) as { win: string; wsl: string; fallback: string }
  assert.match(out.win, /powershell\.exe.*COPILOT_DESKTOP_GIT_NOTES_HELPER/)
  for (const prompt of [out.wsl, out.fallback]) assert.ok(prompt.includes('sh "$COPILOT_DESKTOP_GIT_NOTES_HELPER" list ' + REQUEST))
  for (const [prompt, guide] of [[out.win, windowsGuide], [out.wsl, shellGuide], [out.fallback, shellGuide]] as const) {
    assert.ok(prompt.length <= PROMPT_BUDGET)
    assertNoteWriting(prompt)
    assert.ok(prompt.includes(`${guide} for helper commands, JSON file usage`))
    assert.doesNotMatch(prompt, /For wording only/)
    assert.match(prompt, /withheldReason.*Never guess line numbers/)
    assert.ok(prompt.includes(`{"action":"add","contextId":"${REQUEST}"`))
    assert.doesNotMatch(prompt, /HELPER" current/, 'the open file can be another one by then')
    assert.match(prompt, /one focused note for each distinct changed hunk or logical code block/i)
    assert.match(prompt, /up to 50 notes per `add` call/i)
    assert.match(prompt, /Do NOT collapse multiple changes into a single file-wide summary note/i)
    assert.match(prompt, /its `repoFolder` is `/)
    // Antigravity drops other characters from a paste, which then never matches what was typed.
    assert.match(prompt, /^[\n\x20-\x7e]+$/)
    assert.match(prompt, /side: "old"` only for deleted `old:<line>` lines/i)
  }
  assert.match(GIT_NOTES_HELPER_SH, /gsub\(\/\\\\\/, "&&"\)/)
  const hostGuide = gitNotesInstructions('linux')
  for (const guide of [hostGuide, gitNotesInstructions('win32'), WSL_GIT_NOTES_GUIDE]) {
    assert.match(guide, /withheldReason.*Never guess line numbers/)
  }
  assert.match(hostGuide, /up to 50 notes/i)
  assert.match(WSL_GIT_NOTES_GUIDE, /up to 50 notes/i)
})

test('reply in WSL takes text for the IDs, and JSON from stdin or a file', async () => {
  const reply = (args: string[], stdin: string, file = '') => gitNotesReplyRequest(args, async path => { assert.equal(path, '/tmp/r.json'); return file }, async () => stdin)
  assert.deepEqual(await reply(['n-12345678', 'q-12345678'], '{"text":"not JSON for the helper"}'), { action: 'reply', noteId: 'n-12345678', questionId: 'q-12345678', text: '{"text":"not JSON for the helper"}' })
  assert.deepEqual(await reply(['n-12345678'], 'No'), { action: 'reply', noteId: 'n-12345678', text: 'No' })
  assert.deepEqual(await reply([], '\uFEFF' + JSON.stringify(FIX_REPLY)), FIX_REPLY)
  assert.deepEqual(await reply(['/tmp/r.json'], '', JSON.stringify(FIX_REPLY)), FIX_REPLY)
  assert.deepEqual(parseGitNotesRequest(await reply([], JSON.stringify(FIX_REPLY))), FIX_REPLY)
  await assert.rejects(reply([], '[1]'), /needs a JSON object/)
})

test('GIT_NOTES_HELPER_PS accepts add payloads without action and preserves UTF-8 responses', { skip: process.platform !== 'win32' }, async () => {
  const execFileAsync = promisify(execFile)
  const dir = await mkdtemp(join(tmpdir(), 'git-notes-ps-'))
  const token = 'a'.repeat(64)
  const utf8Sample = 'Retry — café (lines 1–2) 日本語'
  const received: unknown[] = []
  const server = createServer((req, res) => {
    void handleGitNotesHttpRequest(req, res, () => {
      if (req.headers.authorization !== `Bearer ${token}`) throw new Error('Unauthorized')
      return 'owner-1'
    }, async (_ownerId, body) => {
      received.push(body)
      return { ok: true, label: utf8Sample }
    })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const port = (server.address() as { port: number }).port
    const scriptPath = join(dir, 'git-notes.ps1')
    const statePath = join(dir, 'control.json')
    const addPayloadPath = join(dir, 'add.json')
    await writeFile(scriptPath, GIT_NOTES_HELPER_PS, 'utf8')
    await writeFile(statePath, JSON.stringify({ port, token }), 'utf8')
    // Intentionally omit "action" from the JSON object
    await writeFile(addPayloadPath, JSON.stringify({
      contextId: 'ctx-0123456789abcdef',
      notes: [{ side: 'new', startLine: 1, endLine: 2, body: utf8Sample }],
    }), 'utf8')
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, 'add', addPayloadPath],
      { env: { ...process.env, COPILOT_DESKTOP_GIT_NOTES_STATE: statePath }, encoding: 'utf8', timeout: 30_000 },
    )
    const parsed = JSON.parse(stdout.trim()) as { ok: boolean; label: string }
    assert.equal(parsed.ok, true)
    assert.equal(parsed.label, utf8Sample)
    assert.equal(received.length, 1)
    assert.equal((received[0] as { action?: string }).action, 'add')
    const list = (...args: string[]) => execFileAsync('powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, 'list', 'ctx-0123456789abcdef', ...args],
      { env: { ...process.env, COPILOT_DESKTOP_GIT_NOTES_STATE: statePath }, encoding: 'utf8', timeout: 30_000 })
    await list('2')
    assert.deepEqual(received[1], { action: 'list', contextId: 'ctx-0123456789abcdef', page: 2 })
    await assert.rejects(list('x'), /page number/)
    assert.equal(received.length, 2)
    const run = (...args: string[]) => execFileAsync('powershell.exe',
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args],
      { env: { ...process.env, COPILOT_DESKTOP_GIT_NOTES_STATE: statePath }, encoding: 'utf8', timeout: 30_000 })
    const summaryPath = join(dir, 'summary.txt')
    const summary = `"Quoted" and \\ kept.\n${utf8Sample}`
    await writeFile(summaryPath, summary, 'utf8')
    await run('targets')
    await run('open', TARGET)
    await run('summary', REVIEW, summaryPath)
    assert.deepEqual(received.slice(2), [{ action: 'targets' }, { action: 'open', targetId: TARGET },
      { action: 'summary', contextId: REVIEW, text: summary }])
    await assert.rejects(run('open'), /ID from targets/)
    assert.equal(received.length, 5)
    const piped = run('reply')
    piped.child.stdin!.end(JSON.stringify(FIX_REPLY))
    await piped
    assert.deepEqual(received[5], FIX_REPLY)
    const text = run('reply', FIX_REPLY.noteId, FIX_REPLY.questionId)
    text.child.stdin!.end('No')
    await text
    assert.deepEqual(received[6], { action: 'reply', noteId: FIX_REPLY.noteId, questionId: FIX_REPLY.questionId, text: 'No' })
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  }
})

test('GIT_NOTES_HELPER_SH asks for one page of a long diff', { skip: process.platform === 'win32' }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'git-notes-sh-'))
  const token = 'a'.repeat(64)
  const received: unknown[] = []
  const server = createServer((req, res) => {
    void handleGitNotesHttpRequest(req, res, () => 'owner-1', async (_ownerId, body) => { received.push(body); return { ok: true } })
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const script = join(dir, 'git-notes.sh'), state = join(dir, 'control.json')
    await writeFile(script, GIT_NOTES_HELPER_SH)
    await writeFile(state, JSON.stringify({ port: (server.address() as { port: number }).port, token }))
    const list = (...args: string[]) => promisify(execFile)('sh', [script, 'list', 'ctx-0123456789abcdef', ...args],
      { env: { ...process.env, COPILOT_DESKTOP_GIT_NOTES_STATE: state }, timeout: 30_000 })
    await list('02')
    await list()
    assert.deepEqual(received, [
      { action: 'list', contextId: 'ctx-0123456789abcdef', page: 2 }, { action: 'list', contextId: 'ctx-0123456789abcdef' },
    ])
    for (const page of ['x', '1;2', '12345']) await assert.rejects(list(page), /page number/)
    assert.equal(received.length, 2)
    const run = (...args: string[]) => promisify(execFile)('sh', [script, ...args],
      { env: { ...process.env, COPILOT_DESKTOP_GIT_NOTES_STATE: state }, timeout: 30_000 })
    const summaryPath = join(dir, 'summary.txt')
    const summary = '"Quoted" and \\ kept.\nRetry — café 日本語'
    await writeFile(summaryPath, summary)
    await run('targets')
    await run('open', TARGET)
    await run('summary', REVIEW, summaryPath)
    assert.deepEqual(received.slice(2), [{ action: 'targets' }, { action: 'open', targetId: TARGET },
      { action: 'summary', contextId: REVIEW, text: summary }])
    await assert.rejects(run('open'), /ID from targets/)
    assert.equal(received.length, 5)
    const piped = run('reply')
    piped.child.stdin!.end(JSON.stringify(FIX_REPLY))
    await piped
    const text = run('reply', FIX_REPLY.noteId, FIX_REPLY.questionId)
    text.child.stdin!.end('No')
    await text
    assert.deepEqual(received.slice(5), [FIX_REPLY, { action: 'reply', noteId: FIX_REPLY.noteId, questionId: FIX_REPLY.questionId, text: 'No' }])
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()))
    await rm(dir, { recursive: true, force: true })
  }
})

test('refresh prompts use the scoped list and add pair on every bridge', () => {
  const contextId = 'refresh-' + 'b'.repeat(32)
  for (const platform of ['win32', 'linux'] as const) for (const wsl of [true, false]) {
    const base = { contextId, repoName: 'demo', path: 'p'.repeat(12_000), folder: 'f'.repeat(4_096), staged: false, wsl, platform }
    const prompt = composeAddDiffNotesPrompt({ ...base, refresh: { mode: 'uncovered', contextId } })
    assert.match(prompt, /only uncovered added or deleted lines/)
    const single = composeAddDiffNotesPrompt({ ...base, refresh: { mode: 'regenerate', contextId,
      noteId: 'n-12345678', side: 'old', startLine: 9, endLine: 12 } })
    assert.match(single, /only the explanation for n-12345678.*side "old", startLine 9 and endLine 12/)
    for (const request of [prompt, single]) {
      assert.ok(request.length <= PROMPT_BUDGET)
      assert.match(request, /^[\n\x20-\x7e]+$/)
      assertNoteWriting(request)
      const guide = platform === 'win32' && !wsl ? windowsGuide : shellGuide
      assert.ok(request.includes(`For wording only, see ${guide}`))
      assert.ok(request.includes('list ' + contextId))
      assert.ok(request.includes('"contextId":"' + contextId + '"'))
      assert.equal(request.includes('powershell.exe'), !wsl && platform === 'win32')
      assert.doesNotMatch(request, /HELPER" current/)
      assert.match(request, /Never substitute a context/)
    }
  }
  for (const guide of [gitNotesInstructions('win32'), gitNotesInstructions('linux'), WSL_GIT_NOTES_GUIDE]) {
    assert.match(guide, /inspect it with list ID and pass that exact ID as contextId to add/)
    assert.match(guide, /changed-note-reattach-first/)
  }
})
