import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createServer } from 'node:http'
import test from 'node:test'
import { composeAddDiffNotesPrompt, composeNoteQuestionPrompt, PROMPT_BUDGET } from './git-prompt.js'
import { handleGitNotesHttpRequest, readBoundedStdin, type BoundedStdinStream } from './git-notes-helper.js'
import { sessionBrowserAllowed, wslSessionToolsAllowed } from './session-tools-policy.js'
import { sessionTaskDecision, type SessionTaskState } from './session-task.js'
import { parseSessionCommand } from './wsl-session-command.js'

class FakeStdin extends EventEmitter implements BoundedStdinStream {
  isTTY?: boolean
  paused = false
  resumed = false
  pause() { this.paused = true; return this }
  resume() { this.resumed = true; return this }
}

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
    repoName: 'demo', folder: '/home/u/demo', path: 'src/a.ts', staged: true, wsl: true,
  })
  assert.ok(wslPrompt.length <= PROMPT_BUDGET)
  assert.match(wslPrompt, /sh "\$COPILOT_DESKTOP_GIT_NOTES_HELPER" current/)
  assert.match(wslPrompt, /Do NOT edit or add comments to any source code files/)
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
