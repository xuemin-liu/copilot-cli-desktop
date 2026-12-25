import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import {
  BracketedPasteTracker,
  isTerminalReply,
  sessionTaskBlocker,
  sessionTaskDecision,
  taskPasteSequence,
  dialogOnScreen,
  wslNoteAskAutoSendReady,
  wslNoteAskEnterDecision,
  runWslNoteAskSubmit,
  heldKeysText,
  notesRequestBlocker,
  pasteLanded,
  runNotesRequestSubmit,
} from './session-task.js'
import type { NotesRequestState, SessionTaskState, WslNoteAskAutoSendState, WslNoteAskEnterState } from './session-task.js'
import { TerminalActivity, type Composer } from './terminal-activity.js'

const ready: SessionTaskState = {
  status: 'running', activity: 'idle', promptVisible: true, preset: 'default', sideChat: false, remote: false,
  draft: false, recentInput: false, picker: false, dialog: false, typing: false, bracketedPaste: true,
}

test('only complete terminal replies preserve an initial recipient; navigation and mixed input do not', () => {
  for (const reply of ['\x1b[?1;2c', '\x1b[>0;276;0c', '\x1b[1;1R', '\x1b[?2004;1$y', '\x1b[0n', '\x1b[I\x1b[O',
    '\x1b]11;rgb:0000/aaaa/FFFF\x1b\\', '\x1b]4;3;rgb:ff/ff/ff\x07']) assert.equal(isTerminalReply(reply), true)
  for (const input of ['', '/resume other\r', '\x1b[A', '\x1b[<0;10;20M', '\x1b[?1;2c/resume other\r',
    '\x1b]11;anything\r/resume other\x07', '\x1b[?1;2', '\x1b]11;rgb:0000/0000/0000']) assert.equal(isTerminalReply(input), false)
})

test('a task is sent only when the session is idle and its prompt box is untouched', () => {
  assert.deepEqual(sessionTaskDecision(ready), { result: 'sent' })
  assert.deepEqual(sessionTaskDecision({ ...ready, activity: null }), { result: 'sent' }, 'before the first turn the prompt footer shows it is ready')
  for (const busy of [
    { activity: 'working' as const }, { activity: null, promptVisible: false }, { status: 'approval-needed' as const },
    { draft: true }, { recentInput: true }, { picker: true }, { dialog: true }, { typing: true }, { bracketedPaste: false },
  ]) assert.equal(sessionTaskDecision({ ...ready, ...busy }).result, 'busy', JSON.stringify(busy))
})

test('a session that cannot edit files or run Git here is refused, not pasted into', () => {
  for (const [refused, reason] of [
    [{ preset: 'read-only' as const }, /read-only/], [{ sideChat: true }, /side chat/], [{ remote: true }, /another machine/],
    [{ status: 'starting' as const }, /not running/], [{ status: 'crashed' as const }, /not running/],
  ] as const) {
    const decision = sessionTaskDecision({ ...ready, ...refused })
    assert.equal(decision.result, 'refused')
    assert.match(decision.result === 'refused' ? decision.message : '', reason)
  }
})

test('a task that only asks for an answer (a meeting round) reaches read-only sessions and side chats, never remote ones', () => {
  assert.equal(sessionTaskDecision({ ...ready, preset: 'read-only' }, false).result, 'sent')
  assert.equal(sessionTaskDecision({ ...ready, sideChat: true }, false).result, 'sent')
  assert.equal(sessionTaskDecision({ ...ready, remote: true }, false).result, 'refused')
  assert.equal(sessionTaskDecision({ ...ready, status: 'crashed' }, false).result, 'refused')
})

test('a tab that runs another CLI never takes a task, whether it edits files or only asks for an answer', () => {
  const running = { status: 'running' as const, preset: null, sideChat: false, remote: false }
  for (const needsWrite of [true, false]) {
    assert.match(sessionTaskBlocker({ ...running, cli: 'claude' }, needsWrite) ?? '', /Tasks go to Copilot sessions; this one runs Claude Code/)
    assert.match(sessionTaskBlocker({ ...running, cli: 'codex' }, needsWrite) ?? '', /this one runs Codex CLI/)
  }
  assert.equal(sessionTaskBlocker({ ...running, preset: 'default' }), null)
})

test('the task is one bracketed paste that its own text cannot end early', () => {
  assert.equal(taskPasteSequence('one\r\ntwo\rthree'), '\u001b[200~one\ntwo\nthree\u001b[201~')
  assert.equal(taskPasteSequence('a\u001b[201~\rrm -rf\u0003'), '\u001b[200~a[201~\nrm -rf\u001b[201~', 'ESC and Ctrl+C are removed')
  assert.equal(taskPasteSequence('x'.repeat(20_000)).length, 12_000 + 12)
})

test('bracketed paste is tracked across chunks that split the sequence', () => {
  const tracker = new BracketedPasteTracker()
  assert.equal(tracker.on, false)
  tracker.note('banner\u001b[?20')
  tracker.note('04hprompt')
  assert.equal(tracker.on, true)
  tracker.note('output without the sequence')
  assert.equal(tracker.on, true)
  tracker.note('\u001b[?2004l\u001b[?2004h\u001b[?2004l')
  assert.equal(tracker.on, false, 'the last one wins')
})

test('a dialog is told by its key hints since the footer, and a missing footer alone proves nothing', () => {
  const footer = '\x1b[1m ← open sidebar\x1b[22m · Interactive · Manual Approval · / commands · ? help · tab next tab     ui-check-model'
  assert.equal(dialogOnScreen(`earlier output\r\n${footer}\x1b[?25h\x1b[12;3H`), false)
  assert.equal(dialogOnScreen('no footer, no hints'), false)
  // Real output: the footer is drawn once more as a dialog opens.
  assert.equal(dialogOnScreen(`${footer}\r\n ❯ ui-check-model ✓ \r\n ❯  Search models…\r\n ● Scanning local providers · ↑/↓ to navigate · enter to select`), true, '/model')
  assert.equal(dialogOnScreen(`${footer}\r\n /model  Select the AI model\r\n↑/↓ scroll · esc close`), true, '/help')
  assert.equal(dialogOnScreen(`${footer}\r\n / search · ↑/↓ navigate · enter open · r refresh`), true, 'the session picker')
  assert.equal(dialogOnScreen(`${footer}\r\n\x1b[3;1Henter\x1b[0m to \x1b[1mselect\x1b[0m · esc to cancel`), true, 'hints split up by colours')
  // Real output of /add-dir: it prints above the prompt and does not draw the footer again.
  assert.equal(dialogOnScreen(`${footer}\r\n ● Added directory to allowed list: C:\\m\\9XHV\r\n${'more printed text '.repeat(40)}\r\n❯`), false, 'a command that only prints')
  assert.equal(dialogOnScreen(`/model · ↑/↓ to navigate\r\n${footer}\r\n❯`), false, 'a dialog closed: the footer came after it')
})

const wslAskReady: WslNoteAskAutoSendState = {
  wsl: true,
  sideChat: false,
  remote: false,
  detached: false,
  reviewer: false,
  tempReviewer: false,
  activeOwner: true,
  tabStatus: 'running',
  sessionStatus: 'running',
  acceptsInput: true,
  bracketedPaste: true,
  hasRecipient: true,
  sameRecipient: true,
  idleCopilotPrompt: 'empty',
  trustBlocked: false,
  draftEmpty: true,
  draftQuiet: true,
  beforeFirstEnter: false,
  panelMayBeOpen: false,
  approvalPending: false,
  awaitingConversation: false,
  dialogOpen: false,
  inputTransitionPending: false,
  heldInput: false,
  reservedTurn: false,
  bridgeReady: true,
}

const wslEnterReady: WslNoteAskEnterState = {
  holding: true,
  hasRecipient: true,
  sameRecipient: true,
  activeOwner: true,
  tabStatus: 'running',
  sessionStatus: 'running',
  acceptsInput: true,
  bracketedPaste: true,
  inputTransitionPending: false,
  trustBlocked: false,
  dialogOpen: false,
  screenActivity: 'idle',
  idleCopilotPrompt: 'draft',
  canEnter: true,
}

test('wslNoteAskAutoSendReady requires every idle, ownership, and bridge invariant', () => {
  assert.equal(wslNoteAskAutoSendReady(wslAskReady), true)
  const blockers: Array<Partial<WslNoteAskAutoSendState>> = [
    { wsl: false },
    { cli: 'codex' },
    { sideChat: true },
    { remote: true },
    { detached: true },
    { reviewer: true },
    { tempReviewer: true },
    { activeOwner: false },
    { tabStatus: 'approval-needed' },
    { tabStatus: null },
    { sessionStatus: 'completed' },
    { acceptsInput: false },
    { bracketedPaste: false },
    { hasRecipient: false },
    { sameRecipient: false },
    { idleCopilotPrompt: 'draft' },
    { idleCopilotPrompt: null },
    { trustBlocked: true },
    { draftEmpty: false },
    { draftQuiet: false },
    { beforeFirstEnter: true },
    { panelMayBeOpen: true },
    { approvalPending: true },
    { awaitingConversation: true },
    { dialogOpen: true },
    { inputTransitionPending: true },
    { heldInput: true },
    { reservedTurn: true },
    { bridgeReady: false },
  ]
  for (const patch of blockers) {
    assert.equal(wslNoteAskAutoSendReady({ ...wslAskReady, ...patch }), false, JSON.stringify(patch))
  }
})

test('wslNoteAskEnterDecision exhaustively classifies enter, manual, abort-clear, and abort-no-clear', () => {
  assert.equal(wslNoteAskEnterDecision(wslEnterReady), 'enter')
  assert.equal(wslNoteAskEnterDecision({ ...wslEnterReady, canEnter: false }), 'abort-clear')
  assert.equal(wslNoteAskEnterDecision({ ...wslEnterReady, idleCopilotPrompt: null }), 'manual')
  assert.equal(wslNoteAskEnterDecision({ ...wslEnterReady, idleCopilotPrompt: null, canEnter: false }), 'abort-no-clear')
  assert.equal(wslNoteAskEnterDecision({ ...wslEnterReady, idleCopilotPrompt: 'empty' }), 'abort-no-clear')
  assert.equal(wslNoteAskEnterDecision({ ...wslEnterReady, idleCopilotPrompt: 'empty', canEnter: false }), 'abort-no-clear')
  for (const unsafe of [
    { holding: false },
    { hasRecipient: false },
    { sameRecipient: false },
    { activeOwner: false },
    { tabStatus: null },
    { tabStatus: 'completed' as const },
    { sessionStatus: 'crashed' as const },
    { acceptsInput: false },
    { bracketedPaste: false },
    { inputTransitionPending: true },
    { trustBlocked: true },
    { dialogOpen: true },
    { screenActivity: 'working' as const },
    { screenActivity: 'approval-needed' as const },
  ]) {
    assert.equal(wslNoteAskEnterDecision({ ...wslEnterReady, ...unsafe }), 'abort-no-clear', JSON.stringify(unsafe))
  }
})

function makeWslSubmitHarness(overrides?: {
  ready?: Partial<WslNoteAskAutoSendState>
  enter?: Partial<WslNoteAskEnterState>
  canPaste?: () => boolean
}) {
  let clock = 0
  let held = false
  let queuedKeys: string[] = []
  let activeStage: { fire: () => void; delayMs: number } | null = null
  const writes: string[] = []
  const events: string[] = []
  const replayed: string[] = []
  let submittedCount = 0
  let abortedCount = 0
  let intentInvalidations = 0
  let readyState: WslNoteAskAutoSendState = { ...wslAskReady, ...overrides?.ready }
  let enterState: WslNoteAskEnterState = { ...wslEnterReady, ...overrides?.enter }

  const controller = {
    readReady: () => readyState,
    canPaste: () => (overrides?.canPaste ? overrides.canPaste() : true),
    invalidateIntent: () => { intentInvalidations++; events.push('invalidate-intent') },
    beginHold: () => { held = true; events.push('begin-hold') },
    holding: () => held,
    scheduleStage: (action: () => void, delayMs: number) => {
      const stage = {
        delayMs,
        fire: () => {
          if (activeStage !== stage) return
          activeStage = null
          action()
        },
      }
      activeStage = stage
      events.push(`schedule:${delayMs}`)
    },
    writePaste: (seq: string) => { writes.push(seq); events.push('write-paste') },
    readEnterState: () => ({ ...enterState, holding: held }),
    onSubmitted: () => { submittedCount++; events.push('submitted') },
    writeEnter: () => { writes.push('\r'); events.push('write-enter') },
    releaseHeld: () => {
      held = false
      replayed.push(...queuedKeys)
      queuedKeys = []
      events.push('release-held')
    },
    writeCtrlC: () => { writes.push('\x03'); events.push('write-ctrl-c') },
    discardHeld: () => {
      held = false
      queuedKeys = []
      events.push('discard-held')
    },
    onAborted: () => { abortedCount++; events.push('aborted') },
    now: () => clock,
  }

  return {
    controller,
    writes,
    events,
    replayed,
    get submittedCount() { return submittedCount },
    get abortedCount() { return abortedCount },
    get intentInvalidations() { return intentInvalidations },
    get held() { return held },
    get activeStage() { return activeStage },
    setReady(patch: Partial<WslNoteAskAutoSendState>) { readyState = { ...readyState, ...patch } },
    setEnter(patch: Partial<WslNoteAskEnterState>) { enterState = { ...enterState, ...patch } },
    queueUserKey(key: string) { if (held) queuedKeys.push(key) },
    fireNext(advanceMs?: number) {
      const stage = activeStage
      assert.ok(stage, 'expected a scheduled stage')
      clock += advanceMs ?? stage.delayMs
      stage.fire()
    },
    cancelHold() {
      const stage = activeStage
      held = false
      queuedKeys = []
      events.push('cancel-hold')
      if (stage) stage.fire()
    },
  }
}

test('runWslNoteAskSubmit happy path settles from empty -> draft, sends Enter once, and replays queued keys', async () => {
  const h = makeWslSubmitHarness({ enter: { idleCopilotPrompt: 'empty' } })
  const promise = runWslNoteAskSubmit('Why backoff?', h.controller)
  assert.equal(h.intentInvalidations, 1)
  assert.equal(h.writes.length, 1)
  assert.equal(h.writes[0], '\u001b[200~Why backoff?\u001b[201~')
  h.queueUserKey('next')

  // Tick 1 (300ms): still 'empty', schedules 50ms settle retry via scheduleStage
  h.fireNext(300)
  assert.equal(h.writes.length, 1)
  assert.equal(h.submittedCount, 0)
  assert.ok(h.activeStage)

  // Paste echoes before Tick 2 -> idleCopilotPrompt becomes 'draft'
  h.setEnter({ idleCopilotPrompt: 'draft' })
  h.fireNext(50)
  const outcome = await promise
  assert.deepEqual(outcome, { result: 'sent' })
  assert.deepEqual(h.writes, ['\u001b[200~Why backoff?\u001b[201~', '\r'])
  assert.equal(h.submittedCount, 1)
  assert.equal(h.abortedCount, 0)
  assert.equal(h.held, false)
  assert.deepEqual(h.replayed, ['next'])
})

test('runWslNoteAskSubmit returns paste without invalidating intent or holding when canPaste is false', async () => {
  const h = makeWslSubmitHarness({ canPaste: () => false })
  const outcome = await runWslNoteAskSubmit('Question', h.controller)
  assert.deepEqual(outcome, { result: 'paste' })
  assert.equal(h.intentInvalidations, 0)
  assert.equal(h.writes.length, 0)
  assert.equal(h.held, false)
})

test('runWslNoteAskSubmit tall-paste settle timeout (null) returns pasted, never sends Enter/Ctrl+C, and discards queued CR', async () => {
  const h = makeWslSubmitHarness({ enter: { idleCopilotPrompt: null } })
  const promise = runWslNoteAskSubmit('Tall prompt', h.controller)
  h.queueUserKey('\r')
  // Exhaust 300ms initial + 300ms settle window (6x50ms)
  h.fireNext(300)
  for (let i = 0; i < 6; i++) h.fireNext(50)
  const outcome = await promise
  assert.deepEqual(outcome, { result: 'pasted' })
  assert.deepEqual(h.writes, ['\u001b[200~Tall prompt\u001b[201~'])
  assert.equal(h.submittedCount, 0)
  assert.equal(h.abortedCount, 0)
  assert.equal(h.held, false)
  assert.deepEqual(h.replayed, [], 'queued CR must NEVER be replayed into an unverified frame')
  assert.ok(h.events.includes('discard-held'))
})

test('runWslNoteAskSubmit empty-prompt settle timeout rolls back without Ctrl+C or pasted claim', async () => {
  const h = makeWslSubmitHarness({ enter: { idleCopilotPrompt: 'empty' } })
  const promise = runWslNoteAskSubmit('Never echoed', h.controller)
  h.fireNext(300)
  for (let i = 0; i < 6; i++) h.fireNext(50)
  const outcome = await promise
  assert.equal(outcome.result, 'refused')
  assert.deepEqual(h.writes, ['\u001b[200~Never echoed\u001b[201~'])
  assert.equal(h.submittedCount, 0)
  assert.equal(h.abortedCount, 1)
  assert.equal(h.held, false)
})

test('runWslNoteAskSubmit cancellation between settle ticks rolls back once and ignores stale callbacks', async () => {
  const h = makeWslSubmitHarness({ enter: { idleCopilotPrompt: null } })
  const promise = runWslNoteAskSubmit('Cancelled mid-settle', h.controller)
  h.queueUserKey('x')
  h.fireNext(300)
  const stageBeforeCancel = h.activeStage
  assert.ok(stageBeforeCancel)
  // Simulate cancelHeldInput (e.g. failed WSL restart or conversation swap) between tick 1 and tick 2
  h.cancelHold()
  // Firing the stale stage again must be a no-op
  stageBeforeCancel.fire()
  const outcome = await promise
  assert.equal(outcome.result, 'refused')
  assert.deepEqual(h.writes, ['\u001b[200~Cancelled mid-settle\u001b[201~'])
  assert.equal(h.abortedCount, 1)
  assert.equal(h.submittedCount, 0)
  assert.deepEqual(h.replayed, [])
})

test('runWslNoteAskSubmit sends Ctrl+C only on abort-clear (draft + !canEnter) and never on recipient swap or working/approval', async () => {
  // 1. Bridge dropped on settled idle draft -> abort-clear writes Ctrl+C
  const hClear = makeWslSubmitHarness({ enter: { idleCopilotPrompt: 'draft', canEnter: false } })
  const pClear = runWslNoteAskSubmit('Bridge dropped', hClear.controller)
  hClear.fireNext(300)
  const outClear = await pClear
  assert.equal(outClear.result, 'refused')
  assert.deepEqual(hClear.writes, ['\u001b[200~Bridge dropped\u001b[201~', '\x03'])
  assert.equal(hClear.abortedCount, 1)
  assert.equal(hClear.submittedCount, 0)

  // 2. Bridge dropped while screen is inconclusive (null) -> abort-no-clear (NO Ctrl+C, NO replay)
  const hNullUnauth = makeWslSubmitHarness({ enter: { idleCopilotPrompt: null, canEnter: false } })
  const pNullUnauth = runWslNoteAskSubmit('Bridge dropped null', hNullUnauth.controller)
  hNullUnauth.queueUserKey('\r')
  hNullUnauth.fireNext(300)
  const outNullUnauth = await pNullUnauth
  assert.equal(outNullUnauth.result, 'refused')
  assert.deepEqual(hNullUnauth.writes, ['\u001b[200~Bridge dropped null\u001b[201~'])
  assert.deepEqual(hNullUnauth.replayed, [])
  assert.equal(hNullUnauth.abortedCount, 1)

  // 3. Recipient swapped or approval/working popped up -> abort-no-clear (NO Ctrl+C, NO replay)
  for (const patch of [
    { sameRecipient: false },
    { screenActivity: 'working' as const },
    { screenActivity: 'approval-needed' as const },
    { trustBlocked: true },
    { dialogOpen: true },
    { activeOwner: false },
  ]) {
    const hUnsafe = makeWslSubmitHarness({ enter: patch })
    const pUnsafe = runWslNoteAskSubmit('Unsafe transition', hUnsafe.controller)
    hUnsafe.queueUserKey('\r')
    hUnsafe.fireNext(300)
    const outUnsafe = await pUnsafe
    assert.equal(outUnsafe.result, 'refused', JSON.stringify(patch))
    assert.deepEqual(hUnsafe.writes, ['\u001b[200~Unsafe transition\u001b[201~'], JSON.stringify(patch))
    assert.deepEqual(hUnsafe.replayed, [], JSON.stringify(patch))
    assert.equal(hUnsafe.abortedCount, 1, JSON.stringify(patch))
    assert.equal(hUnsafe.submittedCount, 0, JSON.stringify(patch))
  }
})

test('runWslNoteAskSubmit with real TerminalActivity auto-submits two consecutive Ask actions on 1.0.104 and 1.0.129 draft footers', async t => {
  const redraw = '\x1b[2J\x1b[H'
  const divider = '─'.repeat(64)
  const frame = (promptRow: string, footer: string) => `${redraw}${divider}\r\n${promptRow}\r\n${divider}\r\n${footer}`

  for (const scenario of [
    {
      name: '1.0.104/1.0.128 @ files · # issues',
      empty: 'Interactive · Allow All · / commands         claude-sonnet-4.5',
      draft1: 'Interactive · Allow All · @ files · # issues claude-sonnet-4.5',
      draft2: 'Interactive · Allow All · @ files ·  claude-sonnet-4.5',
    },
    {
      name: '1.0.129 @ files/sessions · # issues and plan hint',
      empty: 'Interactive · Allow All · / commands         claude-sonnet-4.5',
      draft1: 'Interactive · Allow All · @ files/sessions · # issues',
      draft2: 'Interactive · Allow All · @ files/sessions · # issues · ctrl+y view/edit plan',
    },
    {
      name: '1.0.129 ellipsis-clipped docked footer',
      empty: 'Interactive · Allow All · / com… claude-sonnet-4.5',
      draft1: 'Interactive · Allow All · @ files/sessions … claude-sonnet-4.5',
      draft2: 'Interactive · Allow All · @ fil… claude-sonnet-4.5',
    },
  ]) {
    const screen = new TerminalActivity('copilot', { cols: 88, rows: 24 }, () => {})
    t.after(() => screen.dispose())
    const waitForPrompt = async (expected: 'empty' | 'draft' | null) => {
      for (let i = 0; i < 100 && screen.idleCopilotPrompt !== expected; i++) await delay(15)
      assert.equal(screen.idleCopilotPrompt, expected, `${scenario.name}: expected prompt ${expected}`)
    }
    const waitForActivity = async (expected: 'idle' | 'working' | 'approval-needed' | null) => {
      for (let i = 0; i < 100 && screen.activity !== expected; i++) await delay(15)
      assert.equal(screen.activity, expected, `${scenario.name}: expected activity ${expected}`)
    }

    screen.output(frame('❯', scenario.empty))
    await waitForPrompt('empty')

    const runAsk = async (question: string, draftFooter: string) => {
      const writes: string[] = []
      let held = false
      let submitted = 0
      let aborted = 0
      const timers: NodeJS.Timeout[] = []
      const outcome = await runWslNoteAskSubmit(question, {
        readReady: () => ({ ...wslAskReady, idleCopilotPrompt: screen.idleCopilotPrompt }),
        canPaste: () => true,
        invalidateIntent: () => {},
        beginHold: () => { held = true },
        holding: () => held,
        scheduleStage: (action, delayMs) => {
          const timer = setTimeout(action, delayMs)
          timers.push(timer)
        },
        writePaste: (sequence) => {
          writes.push(sequence)
          screen.input(sequence)
          screen.output(frame('❯ [Paste #1 - 20 lines]', draftFooter))
        },
        readEnterState: () => ({
          ...wslEnterReady,
          holding: held,
          screenActivity: screen.activity,
          idleCopilotPrompt: screen.idleCopilotPrompt,
        }),
        onSubmitted: () => { submitted++ },
        writeEnter: () => {
          writes.push('\r')
          screen.input('\r')
        },
        releaseHeld: () => { held = false },
        writeCtrlC: () => { writes.push('\x03') },
        discardHeld: () => { held = false },
        onAborted: () => { aborted++ },
        initialDelayMs: 120,
        settleStepMs: 30,
        maxSettleMs: 300,
      })
      for (const timer of timers) clearTimeout(timer)
      return { outcome, writes, submitted, aborted }
    }

    // Ask #1
    const first = await runAsk('Why did this line change?', scenario.draft1)
    assert.deepEqual(first.outcome, { result: 'sent' }, `${scenario.name}: Ask #1`)
    assert.equal(first.submitted, 1)
    assert.equal(first.aborted, 0)
    assert.deepEqual(first.writes, ['\u001b[200~Why did this line change?\u001b[201~', '\r'])
    assert.equal(screen.idleCopilotPrompt, null, 'Enter suppresses idle until working frame arrives')

    // Simulated working turn clears TerminalActivity.submitted, then returns to idle empty prompt
    screen.output(frame('❯', '○ Working esc esc edit prompt'))
    await waitForActivity('working')
    screen.output(frame('❯', scenario.empty))
    await waitForPrompt('empty')

    // Ask #2
    const second = await runAsk('What about the fallback?', scenario.draft2)
    assert.deepEqual(second.outcome, { result: 'sent' }, `${scenario.name}: Ask #2`)
    assert.equal(second.submitted, 1)
    assert.equal(second.aborted, 0)
    assert.deepEqual(second.writes, ['\u001b[200~What about the fallback?\u001b[201~', '\r'])
  }
})

test('runWslNoteAskSubmit with real TerminalActivity leaves unknown draft screens for manual Enter without double-pasting', async t => {
  const redraw = '\x1b[2J\x1b[H'
  const divider = '─'.repeat(64)
  const frame = (promptRow: string, footer: string) => `${redraw}${divider}\r\n${promptRow}\r\n${divider}\r\n${footer}`
  const screen = new TerminalActivity('copilot', { cols: 88, rows: 24 }, () => {})
  t.after(() => screen.dispose())

  screen.output(frame('❯', 'Interactive · Allow All · / commands         claude-sonnet-4.5'))
  for (let i = 0; i < 100 && screen.idleCopilotPrompt !== 'empty'; i++) await delay(15)
  assert.equal(screen.idleCopilotPrompt, 'empty')

  const writes: string[] = []
  let held = false
  let submitted = 0
  const outcome = await runWslNoteAskSubmit('Check unknown footer', {
    readReady: () => ({ ...wslAskReady, idleCopilotPrompt: screen.idleCopilotPrompt }),
    canPaste: () => true,
    invalidateIntent: () => {},
    beginHold: () => { held = true },
    holding: () => held,
    scheduleStage: (action, delayMs) => { setTimeout(action, delayMs) },
    writePaste: (sequence) => {
      writes.push(sequence)
      screen.input(sequence)
      screen.output(frame('❯ [Paste #1 - 20 lines]', 'Interactive · Allow All · random unknown status'))
    },
    readEnterState: () => ({
      ...wslEnterReady,
      holding: held,
      screenActivity: screen.activity,
      idleCopilotPrompt: screen.idleCopilotPrompt,
    }),
    onSubmitted: () => { submitted++ },
    writeEnter: () => { writes.push('\r') },
    releaseHeld: () => { held = false },
    writeCtrlC: () => { writes.push('\x03') },
    discardHeld: () => { held = false },
    onAborted: () => {},
    initialDelayMs: 120,
    settleStepMs: 30,
    maxSettleMs: 120,
  })
  assert.deepEqual(outcome, { result: 'pasted' })
  assert.equal(submitted, 0)
  assert.deepEqual(writes, ['\u001b[200~Check unknown footer\u001b[201~'])
})

const notesReady: NotesRequestState = {
  turnRunning: false, tabStatus: 'running', sessionStatus: 'running', acceptsInput: true, bracketedPaste: true, activeOwner: true,
  sameRecipient: true, composer: { state: 'empty' }, trustBlocked: false, draftEmpty: true, draftQuiet: true, beforeFirstEnter: false,
  approvalPending: false, awaitingConversation: false, dialogOpen: false, inputTransitionPending: false, heldInput: false,
  reservedTurn: false, bridgeReady: true,
}
const notesPrompt = 'Add notes for `a.ts`.\n\nInstructions:\n1. Inspect the open diff and the existing notes first.\n2. Never copy secrets into notes.'
const shown = (text: string, cursorAtEnd = true): Composer => ({ state: 'text', text: text.replace(/\s+/g, ''), cursorAtEnd })

test('a paste counts as landed only when the box shows exactly that text or a marker of its size', () => {
  const lines = notesPrompt.split('\n').length
  for (const [text, landed] of [
    [notesPrompt, true],
    [notesPrompt.slice(30), true],
    ['notes.', false],
    ['', false],
    ['my draft ' + notesPrompt, false],
    [notesPrompt + ' more', false],
    [notesPrompt.slice(0, 80), false],
    [`[Pasted text #1 +${lines - 1} lines]`, true],
    [`[Paste #1 - ${lines} lines]`, true],
    ['[Pasted text #1 +40 lines]', false],
    [`draft [Pasted text #1 +${lines - 1} lines]`, false],
    [`[Pasted Content ${notesPrompt.length} chars]`, true],
    ['[Pasted Content 12 chars]', false],
  ] as const) assert.equal(pasteLanded(shown(text), notesPrompt), landed, JSON.stringify(text))
  assert.equal(pasteLanded(shown(notesPrompt, false), notesPrompt), false, 'the cursor is elsewhere')
  assert.equal(pasteLanded({ state: 'empty' }, notesPrompt), false)
  assert.equal(pasteLanded(null, notesPrompt), false)
  const suffix = shown(notesPrompt.slice(30))
  assert.equal(pasteLanded(suffix, notesPrompt, { requireClipEvidence: true }), false)
  assert.ok(suffix.state === 'text')
  assert.equal(pasteLanded({ ...suffix, clipped: true }, notesPrompt, { requireClipEvidence: true }), true)
})

test('a notes request says why it cannot be typed now', () => {
  assert.equal(notesRequestBlocker(notesReady), null)
  const cases: Array<[Partial<NotesRequestState>, string]> = [
    [{ turnRunning: true }, 'busy'], [{ tabStatus: 'approval-needed' }, 'busy'], [{ tabStatus: null }, 'busy'], [{ sessionStatus: 'completed' }, 'busy'],
    [{ approvalPending: true }, 'busy'], [{ inputTransitionPending: true }, 'busy'], [{ heldInput: true }, 'busy'], [{ reservedTurn: true }, 'busy'],
    [{ draftEmpty: false }, 'draft'], [{ composer: shown('restored by Esc') }, 'draft'],
    [{ composer: null }, 'unverified'], [{ acceptsInput: false }, 'unverified'], [{ bracketedPaste: false }, 'unverified'],
    [{ activeOwner: false }, 'unverified'], [{ sameRecipient: false }, 'unverified'], [{ trustBlocked: true }, 'unverified'],
    [{ draftQuiet: false }, 'unverified'], [{ beforeFirstEnter: true }, 'unverified'], [{ awaitingConversation: true }, 'unverified'],
    [{ dialogOpen: true }, 'unverified'], [{ bridgeReady: false }, 'unverified'],
  ]
  for (const [patch, reason] of cases) assert.equal(notesRequestBlocker({ ...notesReady, ...patch }), reason, JSON.stringify(patch))
})

function notesHarness(ready: Partial<NotesRequestState> = {}, typed = '') {
  let clock = 0, held = false, stage: (() => void) | null = null
  let state: NotesRequestState = { ...notesReady, ...ready }, diff: 'same' | 'missing' | 'different' = 'same'
  const log: string[] = []
  const outcome = runNotesRequestSubmit(notesPrompt, {
    read: () => state, diff: () => diff, now: () => clock,
    beginHold: () => { held = true }, holding: () => held,
    schedule: (action, ms) => { stage = () => { clock += ms; action() } },
    writePaste: sequence => { log.push(sequence); state = { ...state, draftEmpty: false, draftQuiet: false } },
    writeEnter: () => { log.push('enter') },
    releaseHeld: () => { held = false; log.push('release') },
    discardHeld: () => { held = false; log.push('discard'); return typed },
  })
  return {
    outcome, log,
    set(patch: Partial<NotesRequestState>) { state = { ...state, ...patch } },
    setDiff(value: typeof diff) { diff = value },
    cancelHold() { held = false },
    step(times = 1) { for (let i = 0; i < times && stage; i++) { const run = stage; stage = null; run() } },
  }
}
const pasteOf = `\u001b[200~${notesPrompt}\u001b[201~`

test('a notes request presses Enter once, after a late echo, and then passes the held keys on', async () => {
  const h = notesHarness()
  h.step(200)
  assert.deepEqual(h.log, [pasteOf], 'no Enter before the box shows the text, even after 10 seconds')
  h.setDiff('missing')
  h.set({ composer: shown(notesPrompt) })
  h.step()
  assert.deepEqual(h.log, [pasteOf], 'no Enter while the panel loads the diff again')
  h.setDiff('same')
  h.step()
  assert.deepEqual(await h.outcome, { result: 'sent' })
  h.step(5)
  assert.deepEqual(h.log, [pasteOf, 'enter', 'release'])
})

test('a notes request that is never seen in the box is left there for the person', async () => {
  for (const composer of [null, { state: 'empty' } as const, shown('something else')]) {
    const h = notesHarness()
    h.set({ composer })
    h.step(400)
    assert.deepEqual(await h.outcome, { result: 'pasted' })
    assert.deepEqual(h.log, [pasteOf, 'discard'], 'no Enter, no Ctrl+C, and the held keys are dropped')
  }
})

test('a notes request is not submitted once its session, window or diff changed', async () => {
  const changes: Array<Partial<NotesRequestState>> = [
    { activeOwner: false }, { sameRecipient: false }, { bridgeReady: false }, { trustBlocked: true }, { inputTransitionPending: true },
    { reservedTurn: true }, { tabStatus: 'approval-needed' }, { turnRunning: true }, { sessionStatus: 'completed' }, { dialogOpen: true },
  ]
  for (const patch of changes) {
    const h = notesHarness()
    h.set({ composer: shown(notesPrompt), ...patch })
    h.step()
    assert.deepEqual(await h.outcome, { result: 'changed' }, JSON.stringify(patch))
    assert.deepEqual(h.log, [pasteOf, 'discard'], JSON.stringify(patch))
  }
  const moved = notesHarness()
  moved.set({ composer: shown(notesPrompt) })
  moved.setDiff('different')
  moved.step()
  assert.deepEqual(await moved.outcome, { result: 'changed' })
  const cancelled = notesHarness()
  cancelled.cancelHold()
  cancelled.step()
  assert.deepEqual(await cancelled.outcome, { result: 'changed' }, 'a cancelled hold still answers')
  assert.deepEqual(cancelled.log, [pasteOf, 'discard'])
  const busy = notesHarness({ turnRunning: true })
  assert.deepEqual(await busy.outcome, { result: 'paste', reason: 'busy' })
  assert.deepEqual(busy.log, [], 'nothing typed')
})

test('keys typed during an unconfirmed notes request come back as text', async () => {
  const late = notesHarness({}, 'also explain the tests')
  late.step(400)
  assert.deepEqual(await late.outcome, { result: 'pasted', typed: 'also explain the tests' })
  const moved = notesHarness({}, 'also explain the tests')
  moved.setDiff('different')
  moved.step()
  assert.deepEqual(await moved.outcome, { result: 'changed', typed: 'also explain the tests' })
  assert.equal(heldKeysText(['a', 'b', '\x7f', 'c', '\x1b[D', '\x1bOA', '\x1b[I', '\x1b[200~pasted\r\x1b[201~', ' é😀', '\x7f']), 'acpasted\n é')
  assert.equal(heldKeysText(['wrong', '\x03', 'right', '\r']), 'right')
  assert.equal(heldKeysText(['\x1b[O', '\x1b[12;5R', '\x1bv']), '')
  const paste = '\tif (x)\r\n' + 'y'.repeat(500_000)
  assert.equal(heldKeysText([`\x1b[200~${paste}\x1b[201~`, ' and more']), paste.replace('\r', '') + ' and more', 'nothing is cut off')
  const switched = notesHarness({}, 'also explain the tests')
  switched.cancelHold()
  switched.step()
  assert.deepEqual(await switched.outcome, { result: 'changed', typed: 'also explain the tests' }, 'a conversation switch ended the hold first')
})
