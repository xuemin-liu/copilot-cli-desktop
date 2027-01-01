import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
} from './desktop-config.js'
import {
  SESSION_CLIS,
  type OtherCli,
} from './session-cli.js'
import { WslReviewIntent } from './wsl-review-intent.js'
import type {
  GitDiffNotesFileView,
  GitLineAskOutcome,
  GitNoteAskOutcome,
  GitNotesRequestOutcome,
} from './git-diff-notes.js'
import {
  fixture,
  FORK,
  type Harness,
} from './main-lifecycle.harness.suite.js'
import {
  checkoutGate,
  configure,
  passTime,
  pause,
  SOURCE,
  waitFor,
} from './main-lifecycle.helpers.suite.js'

const NON_WORKFLOW_VERSION = '1.0.128'

test('Git task delivery refuses a session that is no longer current', async()=>fixture(async(harness,directory)=>{
  const {profile}=configure(harness,directory);harness.createTestWindow();
  const first=(await harness.createMain()).activeTabId!;
  await harness.createMain();
  const result=await harness.request<any>('desktop:git-resolve',profile.id,'repo-1',first,'Resolve the conflicts');
  assert.equal(result.result,'refused');
  assert.match(result.message,/current session changed/);
  assert.deepEqual(harness.spawns[0]!.written,[]);
}))

test('Enter appends Git cursor context once to an ordinary prompt and holds subsequent keys until submission', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  const opened = await harness.createMain()
  const id = opened.activeTabId!
  const spawn = harness.spawns[0]!
  const context = 'Git panel cursor context\nFile: src/a.ts\nCursor: new line 42\n> +needed()'
  spawn.emitData('\x1b[?2004h> \r\n <- open sidebar | / commands\r\n')
  await harness.request('desktop:write-tab', id, 'why is this code needed?')
  assert.deepEqual(await harness.request('desktop:write-tab', id, '\r', context), { gitCursorContextAttached: true })
  assert.equal(spawn.written.length, 2)
  assert.equal(spawn.written[0], 'why is this code needed?')
  assert.equal(spawn.written[1], `\x1b[200~\n\n${context}\x1b[201~`)
  await harness.request('desktop:write-tab', id, 'next draft')
  assert.equal(spawn.written.length, 2, 'new keys cannot become part of the context paste')
  await waitFor(() => spawn.written.length, value => value === 4, 'cursor prompt submitted')
  assert.deepEqual(spawn.written.slice(-2), ['\r', 'next draft'])
  await harness.request('desktop:write-tab', id, '\x03')
  for (const question of ['', '/help', '!git status', 'question\x1b[D', '\t']) {
    await harness.request('desktop:write-tab', id, question)
    const before: number = spawn.written.length
    assert.deepEqual(await harness.request('desktop:write-tab', id, '\r', context), { gitCursorContextAttached: false })
    assert.deepEqual(spawn.written.slice(before), ['\r'], `native Enter: ${JSON.stringify(question)}`)
  }
  spawn.emitData('\x1b[?2004l')
  await harness.request('desktop:write-tab', id, 'no bracketed paste')
  const before = spawn.written.length
  assert.deepEqual(await harness.request('desktop:write-tab', id, '\r', context), { gitCursorContextAttached: false })
  assert.deepEqual(spawn.written.slice(before), ['\r'], 'no unsafe multiline fallback')
  spawn.emitData('\x1b[?2004h')
  await harness.request('desktop:write-tab', id, 'no cursor reference')
  const noContext = spawn.written.length
  await harness.request('desktop:write-tab', id, '\r')
  assert.deepEqual(spawn.written.slice(noContext), ['\r'], 'a closed panel preserves native submission')
  spawn.emitData('Allow this command?')
  assert.equal((await harness.request('desktop:get-state')).tabs[0]?.status, 'approval-needed')
  await harness.request('desktop:write-tab', id, 'yes')
  const approval = spawn.written.length
  assert.deepEqual(await harness.request('desktop:write-tab', id, '\r', context), { gitCursorContextAttached: false })
  assert.deepEqual(spawn.written.slice(approval), ['\r'], 'approval input never receives code context')
}))

for (const where of ['host', 'wsl'] as const) {
  /** An idle Copilot session with `src/a.ts` open in its Git panel. */
  const notesPanel = async (h: Harness, directory: string, ruleDelivery = false) => {
    const wsl = where === 'wsl'
    const { profile, capabilities } = configure(h, directory)
    const project = wsl ? createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default') : profile
    project.defaultResumeMode = 'new'
    h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [project], activeProfileId: project.id }, capabilities)
    h.createTestWindow()
    const rules = ruleDelivery ? await h.reviewRules() : undefined
    const id = wsl ? await h.createWslCopilot(project.id) : (await h.createMain()).activeTabId!
    if (ruleDelivery) h.updateSessionId(id, SOURCE)
    h.notesRepo(id, wsl ? '/home/u/repo' : ruleDelivery ? directory : 'C:\\work\\repo')
    const tools = await h.request<any>('desktop:tools-action', project.id, { type: 'add', kind: 'git' })
    const report = { profileId: project.id, toolTabId: tools.projects[0].tabs.at(-1).id, repoId: 'repo-1', path: 'src/a.ts', staged: false, wholeFile: false }
    await h.request('desktop:git-diff-context', report)
    const spawn = h.spawns.at(-1)!
    const text = '@@ -1,2 +1,2 @@\n-old\n+new\n context'
    h.setQuestionDiff(text)
    const line = { ...report, tabId: id, target: { kind: 'line', side: 'new', line: 1, text: '+new' },
      question: 'What does this do?', diffHash: createHash('sha256').update(['text', '0', text].join('\0')).digest('hex') }
    const rule = '─'.repeat(78)
    const draw = (rows: string[], hint: string, outside = '') => spawn.emitData('\x1b[2J\x1b[H' + outside + [rule, `❯ ${rows[0] ?? ''}`, ...rows.slice(1).map(row => '  ' + row), rule,
      ` Interactive · Manual Approval · ${hint}   Claude Sonnet 5.5 · Medium`].join('\r\n')
      // The click on Add notes took the focus, so Copilot hides its cursor and leaves it after the footer.
      + '\x1b[?25l')
    spawn.emitData('\x1b[?2004h')
    draw([], '/ commands')
    await pause(400)
    return {
      id, spawn, report, line, draw, rules,
      question: (request: unknown = line) => h.request<GitNoteAskOutcome>('desktop:git-notes-ask', request),
      read: () => h.request<GitDiffNotesFileView>('desktop:git-notes-get', report.profileId, report.repoId, report.path, false, false),
      ask: (asked: unknown = report) => h.request<GitNotesRequestOutcome>('desktop:git-notes-request', asked, id),
      directLine: () => h.request<GitLineAskOutcome>('desktop:git-line-ask', report, id,
        { side: 'new', line: 1, order: 2, quote: '+new' }, 'Why change this?'),
      typed: () => waitFor(() => spawn.written.length, count => count > 0, 'the request is typed'),
      /** The end of the paste, as a box shorter than it shows it. */
      echo: () => draw(/\x1b\[200~([\s\S]*)\x1b\[201~/.exec(spawn.written.join(''))![1]!.replace(/\s+/g, ' ').match(/.{1,70}/g)!.slice(-6), '@ files/sessions'),
    }
  }

  if (where === 'wsl') test('an idle WSL Copilot that can take a Git question still refuses generic tasks', async () => fixture(async (h, directory) => {
    const { id, spawn, directLine, typed, echo } = await notesPanel(h, directory)
    h.sessionActivity(id, 'idle')
    await passTime(2_100)
    h.deferTaskEnter()
    assert.equal(h.composedPaste(id).result, 'refused')
    assert.equal(h.automaticPaste(id, () => assert.fail('WSL must refuse before authorizing a host task')).result, 'refused')
    h.flushTaskEnter()
    assert.deepEqual(spawn.written, [])

    // The refusal is specific to task delivery. The same empty prompt accepts a verified Git question.
    const pending = directLine()
    await typed()
    assert.equal(spawn.written.length, 1)
    echo()
    assert.deepEqual(await pending, { result: 'sent' })
    assert.deepEqual(spawn.written.slice(1), ['\r'])
  }))

  if (where === 'wsl') test('a Git tab in its own window gets the notes request of a WSL Copilot session to paste, and nothing is typed', async () => fixture(async (h, directory) => {
    const { id, spawn, report, line } = await notesPanel(h, directory)
    const noteId = await h.seedNote(id, report.profileId)
    const own = await ownGitWindow(h, report)
    const outcome = await own<GitNotesRequestOutcome>('desktop:git-notes-request', report, id)
    assert.deepEqual([outcome.result, outcome.result === 'paste' && outcome.reason], ['paste', 'detached'])
    assert.ok(outcome.result === 'paste' && outcome.prompt.includes('/home/u/repo') && outcome.prompt.includes('src/a.ts'))
    // A follow-up on an AI Note is pasted too, once Desktop knows which Linux conversation it is.
    const followUp = () => own<GitNoteAskOutcome>('desktop:git-notes-ask', { ...line, target: { kind: 'note', noteId, manual: true }, question: 'And why?' })
    const pasted = await followUp()
    assert.ok(pasted.result === 'paste' && pasted.prompt.includes('And why?'), JSON.stringify(pasted))
    h.updateSessionId(id, null)
    assert.match((await followUp() as { message: string }).message, /Use a docked Git panel/)
    assert.deepEqual(spawn.written, [])
  }))

  if (where === 'host') for (const [action, scenario] of [
    ['Resolve with Copilot', 'sent'],
    ['Resolve with Copilot', 'busy'],
    ['Git note question', 'sent'],
    ['Git note question', 'busy'],
    ['Git note question', 'aborted'],
    ['Line Ask', 'sent'],
    ['Line Ask', 'busy'],
    ['Line Ask', 'aborted'],
  ] as const) {
    const resolve = action === 'Resolve with Copilot'
    const message = resolve ? 'Resolve conflicts' : 'Why this line?'
    const busy = scenario === 'busy'
    const aborted = scenario === 'aborted'
    const effect = {
      busy: 'preserves automatic tab close when busy',
      sent: 'cancels automatic tab close when sent',
      aborted: 'cancels automatic tab close when Enter is aborted after paste',
    }[scenario]
    test(`${action} ${effect}`, async () => fixture(async (h, directory) => {
      const { id, spawn, report, rules, line, question, typed, echo } = await notesPanel(h, directory, true)
      assert.ok(rules)
      const target = action === 'Git note question'
        ? { kind: 'note', noteId: await h.seedNote(id, report.profileId) } : line.target
      h.sessionActivity(id, busy ? 'working' : 'idle')
      const { tracked, reportClosed } = h.trackRuleDelivery(id)
      assert.ok(tracked())
      if (resolve && !busy) h.deferTaskEnter()
      const pending = resolve
        ? h.request<{ result: string }>('desktop:git-resolve', report.profileId, report.repoId, id, message)
        : question({ ...line, target, question: message })
      if (!busy) {
        await typed()
        // A draft also vetoes closing later. Verify takeover at the paste, before allowing any Enter.
        assert.equal(tracked(), false)
        if (aborted) await h.request('desktop:create-tab', 'new', report.profileId)
        if (resolve) h.flushTaskEnter()
        else echo()
      }
      const outcome = await pending
      if (busy) {
        assert.equal(outcome.result, resolve ? 'busy' : 'refused')
        assert.ok(tracked())
        assert.deepEqual(spawn.written, [])
      } else {
        assert.equal(outcome.result, aborted ? 'unconfirmed' : 'sent')
        assert.ok(spawn.written[0]?.includes(message))
        assert.deepEqual(spawn.written.slice(1), aborted ? [] : ['\r'])
        await passTime(2100) // Let the draft settle independently of the rule clock.
      }

      if (aborted) await h.request('desktop:activate-tab', id)
      // An open session tool independently prevents closing the tab, even if the request wrote nothing.
      await h.request('desktop:tools-action', report.profileId, { type: 'close', id: report.toolTabId })
      // Closure between turns requires another working turn to finish before the tab can close.
      h.focusMainWindow(false)
      h.sessionActivity(id, 'idle')
      reportClosed()
      h.sessionActivity(id, 'working')
      h.sessionActivity(id, 'idle')
      h.advanceRuleClock(11000)
      await rules.tick()
      assert.equal(spawn.stopped, busy)
      assert.equal(h.hasLiveTab(id), !busy)
    }))
  }

  test(`Git line question sends once after the prompt confirms its paste (${where})`, async () => fixture(async (h, directory) => {
    const { id, spawn, report, directLine: line, typed, echo } = await notesPanel(h, directory)
    const pending = line()
    await typed()
    assert.equal(spawn.written.length, 1)
    assert.match(spawn.written[0]!, /^\x1b\[200~Answer[\s\S]*new line 1[\s\S]*src\/a\.ts[\s\S]*new:1 \+new[\s\S]*Why change this\?[\s\S]*\x1b\[201~$/)
    assert.equal((await line()).result, 'refused')
    // Once pasted, this self-contained question no longer needs the panel to stay on the same file.
    await h.request('desktop:git-diff-context', { ...report, path: 'src/b.ts' })
    await h.request('desktop:write-tab', id, 'later')
    assert.equal(spawn.written.length, 1)
    echo()
    assert.deepEqual(await pending, { result: 'sent' })
    assert.deepEqual(spawn.written.slice(1), ['\r', 'later'])
  }))

  test(`Git line question keeps keys the terminal rejects after Enter (${where})`, async () => fixture(async (h, directory) => {
    const { id, spawn, directLine, typed, echo } = await notesPanel(h, directory)
    const pending = directLine()
    await typed()
    await h.request('desktop:write-tab', id, 'held text')
    const write = spawn.written.push.bind(spawn.written)
    spawn.written.push = (...keys) => {
      if (keys.includes('held text')) throw new Error('Terminal closed during replay')
      return write(...keys)
    }
    echo()
    assert.deepEqual(await pending, { result: 'sent', typed: true })
    assert.deepEqual(spawn.written.slice(1), ['\r'])
    assert.equal(await h.request('desktop:unsent-input', id), 'held text')
  }))

  test(`Git line question never pastes over a draft or into a switched conversation (${where})`, async () => fixture(async (h, directory) => {
    const { id, spawn, line: selection, directLine: line, ask, question } = await notesPanel(h, directory)
    const diff = '@@ -1,2 +1,2 @@\n-old\n+new\n context'
    let release!: () => void
    const reading = new Promise<void>(resolve => {
      h.setQuestionDiff(diff, () => new Promise<void>(done => { release = done; resolve() }))
    })
    const pending = line()
    await reading
    assert.equal((await line()).result, 'refused')
    assert.equal((await ask()).result, 'refused', 'the same tab cannot concurrently send Add notes')
    assert.equal((await question(selection)).result, 'refused', 'the same tab cannot concurrently send inline Ask')
    h.updateSessionId(id, SOURCE)
    release()
    assert.equal((await pending).result, 'refused')
    assert.deepEqual(spawn.written, [])
    h.setQuestionDiff(diff)
    await h.request('desktop:write-tab', id, 'existing draft')
    const blocked = await line()
    assert.ok(blocked.result === 'refused')
    assert.match(blocked.message, /already contains text/)
    assert.deepEqual(spawn.written, ['existing draft'])
  }))

  if (where === 'host') for (const abort of [false, true]) {
    test(`Host note question waits for delayed Enter (abort = ${abort})`, async () => fixture(async (h, directory) => {
      const { id, spawn, report, line, typed, echo, question, read } = await notesPanel(h, directory)
      const noteId = await h.seedNote(id, report.profileId)
      let finished = false
      const pending = question({ ...line, target: { kind: 'note', noteId } }).then(result => { finished = true; return result })
      await typed()
      await pause(160)
      assert.equal(finished, false)
      assert.equal(spawn.written.length, 1)
      assert.ok((await read()).notes[0]!.thread[0]?.sending)
      if (abort) h.updateSessionId(id, SOURCE)
      echo()
      assert.equal((await pending).result, abort ? 'unconfirmed' : 'sent')
      const thread = (await read()).notes[0]!.thread
      assert.equal(thread.length, 1, 'keep the original question for a possible late reply')
      assert.equal(thread[0]?.deliveryState, abort ? 'prepared' : 'submitted')
      assert.deepEqual(spawn.written.slice(1), abort ? [] : ['\r'])
    }))
  }

  test(`Refresh notes binds the visible file, preserves drafts and validates reattachment (${where})`, async () => fixture(async (h, directory) => {
    const { id, spawn, report, line, read } = await notesPanel(h, directory)
    const noteId = await h.seedNote(id, report.profileId)
    const refresh = (diffHash: string) => h.request<GitNotesRequestOutcome>('desktop:git-notes-request', report, id,
      { mode: 'regenerate', revision: 0, noteId, diffHash })
    await assert.rejects(refresh('0'.repeat(64)), /changed or could not be verified/)
    assert.deepEqual(spawn.written, [])
    await h.request('desktop:write-tab', id, 'existing draft')
    const manual = await refresh(line.diffHash)
    assert.ok(manual.result === 'paste')
    assert.equal(manual.reason, 'draft')
    assert.match(manual.prompt, /list refresh-[a-f0-9]{32}/)
    assert.ok(manual.prompt.includes(noteId))
    assert.deepEqual(spawn.written, ['existing draft'])
    const selection = { noteId, revision: 0, diffHash: line.diffHash, sourceStaged: false, side: 'new', startLine: 2, endLine: 2 }
    await assert.rejects(h.request('desktop:git-notes-reattach', { ...report, path: 'other.ts' }, selection), /open diff changed/)
    await h.request('desktop:git-notes-reattach', report, selection)
    const note = (await read()).notes[0]!
    assert.equal(note.startLine, 2)
    assert.equal(note.id, noteId)
    await assert.rejects(refresh(line.diffHash), /note changed/)
    assert.deepEqual(spawn.written, ['existing draft'])
  }))

  test(`Add notes types and submits the request itself (${where})`, async () => fixture(async (h, directory) => {
    const { id, spawn, ask, typed, echo } = await notesPanel(h, directory)
    const outcome = ask()
    await typed()
    assert.equal(spawn.written.length, 1)
    assert.match(spawn.written[0]!, /^\x1b\[200~[\s\S]*src\/a\.ts[\s\S]*\x1b\[201~$/)
    assert.ok(spawn.written[0]!.includes(where === 'wsl' ? '/home/u/repo' : 'C:\\work\\repo'))
    assert.equal(spawn.written[0]!.includes('sh "$COPILOT_DESKTOP_GIT_NOTES_HELPER"'), where === 'wsl' || process.platform !== 'win32')
    const second = await ask()
    assert.equal(second.result, 'refused', 'a double click sends one request')
    await h.request('desktop:write-tab', id, 'next')
    await pause(200)
    assert.equal(spawn.written.length, 1, 'no Enter before the box shows the request, and typed keys wait')
    echo()
    assert.deepEqual(await outcome, { result: 'sent' })
    assert.deepEqual(spawn.written.slice(1), ['\r', 'next'])
  }))

  test(`Line Ask verifies the paste, survives file navigation and receives a bound reply (${where})`, async () => fixture(async (h, directory) => {
    const { id, spawn, report, typed, echo, question, ask, read } = await notesPanel(h, directory)
    if (where === 'wsl') h.simulateLinuxPrompt(id, async () => null, true)
    const outcome = question()
    assert.equal((await question()).result, 'refused', 'one send even before the first await')
    assert.equal((await ask()).result, 'refused', 'Add notes cannot race Ask')
    await typed()
    const [note] = (await read()).notes
    assert.ok(note && note.kind === 'question')
    assert.ok(note.thread[0]?.sending)
    await assert.rejects(async () => h.request('desktop:git-notes-clear', report.profileId, report.repoId, report.path, false), /finish sending/)
    await h.request('desktop:git-diff-context', { ...report, path: 'src/b.ts' })
    await pause(750)
    assert.equal(spawn.written.length, 1)
    assert.match(spawn.written[0]!, /What does this do\?/)
    assert.ok(spawn.written[0]!.includes(`reply ${note.id} ${note.thread[0]!.id}`))
    echo()
    assert.equal((await outcome).result, 'sent')
    assert.deepEqual(spawn.written.slice(1), ['\r'])
    assert.equal((await read()).notes[0]!.thread[0]?.deliveryState, 'submitted')
    await h.replyToQuestion(id, report.profileId, note.id, note.thread[0]!.id)
    assert.equal((await read()).notes[0]?.thread[1]?.text, 'A reply from the CLI')
  }))

  test(`Line Ask refuses a stale view, busy session or prompt draft without pasting (${where})`, async () => fixture(async (h, directory) => {
    const { id, spawn, line, question, read } = await notesPanel(h, directory)
    if (where === 'wsl') h.simulateLinuxPrompt(id, async () => null, true)
    await assert.rejects(() => question({ ...line, diffHash: '0'.repeat(64) }), /diff changed/)
    assert.equal((await question({ ...line, path: 'other.ts' })).result, 'refused')
    await h.request('desktop:write-tab', id, 'my draft')
    const result = await question()
    assert.equal(result.result, 'refused')
    assert.deepEqual(spawn.written, ['my draft'])
    spawn.emitData('Allow this command?')
    assert.equal((await question()).result, 'refused')
    assert.deepEqual(spawn.written, ['my draft'])
    assert.deepEqual((await read()).notes, [])
  }))

  test(`Line Ask keeps the pending question and held keys if a real approval appears after paste (${where})`, async () => fixture(async (h, directory) => {
    const { id, spawn, line, report, draw, typed, question, read } = await notesPanel(h, directory)
    if (where === 'wsl') h.simulateLinuxPrompt(id, async () => null, true)
    const outcome = question({ ...line, question: 'Why does it say Do you want to proceed?' })
    await typed()
    await h.request('desktop:write-tab', id, 'my next question')
    const rows = spawn.written[0]!.slice(6, -6).replace(/\s+/g, ' ').match(/.{1,70}/g)!
    draw(rows.slice(-6), '@ files/sessions', 'Allow this command? [y/n]\r\n')
    const result = await outcome
    assert.ok(result.result === 'unconfirmed' && result.typed)
    assert.equal(spawn.written.length, 1, 'no Enter or Ctrl+C')
    assert.equal((await h.request('desktop:get-state')).tabs.find(t => t.id === id)?.status, 'approval-needed')
    assert.equal(await h.request('desktop:unsent-input', id), 'my next question')
    const [note] = (await read()).notes
    assert.equal(note!.thread[0]!.deliveryState, 'prepared')
    assert.equal(note!.thread[0]!.id, result.questionId)
    await h.replyToQuestion(id, report.profileId, note!.id, result.questionId)
    assert.equal((await read()).notes[0]!.thread[0]?.status, 'answered', 'a late helper reply still reaches the line')
  }))

  if (where === 'host') test('Line Ask on an idle host distinguishes an old quoted approval from a live one before paste', async () => fixture(async (h, directory) => {
    const { id, spawn, draw, typed, question } = await notesPanel(h, directory)
    h.sessionActivity(id, 'idle')
    const paint = async (outside: string) => {
      draw([], '/ commands', outside)
      await pause(150)
      h.advanceRuleClock(2_000)
      assert.equal((await h.request('desktop:get-state')).tabs.find(t => t.id === id)?.status, 'approval-needed')
    }
    await paint('Allow this command? [y/n]\r\n')
    assert.equal((await question()).result, 'refused')
    assert.equal(spawn.written.length, 0)
    const transcript = 'Why does it say Do you want to proceed?\r\nThat is an old message.\r\n'
    await paint(transcript)
    const outcome = question()
    await typed()
    const rows = spawn.written[0]!.slice(6, -6).replace(/\s+/g, ' ').match(/.{1,70}/g)!
    draw(rows.slice(-6), '@ files/sessions', transcript)
    assert.equal((await outcome).result, 'sent')
    assert.deepEqual(spawn.written.slice(1), ['\r'])
  }))

  for (const repaint of ['synchronized', 'empty box', 'transcript only']) {
    for (const approval of ['an earlier quoted approval', 'a live approval']) {
      const live = approval === 'a live approval'
      test(`Line Ask waits for a split repaint with ${approval} (${where}, ${repaint})`, async () => fixture(async (h, directory) => {
        const { id, spawn, draw, typed, question } = await notesPanel(h, directory)
        if (where === 'wsl') h.simulateLinuxPrompt(id, async () => null, true)
        const outcome = question()
        await typed()
        const transcript = live ? 'Allow this command? [y/n]\r\n' : 'Why does it say Do you want to proceed?\r\nThat is an old message.\r\n'
        if (repaint === 'synchronized') spawn.emitData('\x1b[?2026h')
        if (repaint === 'transcript only') spawn.emitData('\x1b[2J\x1b[H' + transcript)
        else draw([], '/ commands', transcript)
        await pause(150)
        assert.equal((await h.request('desktop:get-state')).tabs.find(t => t.id === id)?.status, 'approval-needed')
        assert.equal(spawn.written.length, 1)
        const rows = spawn.written[0]!.slice(6, -6).replace(/\s+/g, ' ').match(/.{1,70}/g)!
        draw(rows.slice(-6), '@ files/sessions', transcript)
        if (repaint === 'synchronized') spawn.emitData('\x1b[?2026l')
        assert.equal((await outcome).result, live ? 'unconfirmed' : 'sent')
        assert.deepEqual(spawn.written.slice(1), live ? [] : ['\r'])
        assert.equal((await h.request('desktop:get-state')).tabs.find(t => t.id === id)?.status, live ? 'approval-needed' : 'running')
      }))
    }
  }

  for (const echo of ['visible', 'delayed', 'split', 'clipped']) {
    test(`Line Ask verifies a ${echo} approval-like echo before Enter (${where})`, async () => fixture(async (h, directory) => {
      const { id, spawn, line, draw, typed, question } = await notesPanel(h, directory)
      if (where === 'wsl') h.simulateLinuxPrompt(id, async () => null, true)
      const phrase = echo === 'visible' ? 'Does this allow null?' : 'Why does it say Do you want to proceed?'
      const outcome = question({ ...line, question: phrase + (echo === 'clipped' ? '\n' + 'More context. '.repeat(40) : '') })
      await typed()
      const pasted = spawn.written[0]!.slice(6, -6).replace(/\s+/g, ' ')
      const at = pasted.indexOf(phrase)
      assert.ok(at > 0)
      const rows = [...pasted.slice(0, at).match(/.{1,70}/g)!, phrase, ...pasted.slice(at + phrase.length).match(/.{1,70}/g)!]
      const status = async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === id)?.status
      if (echo === 'visible' || echo === 'delayed') {
        if (echo === 'delayed') await pause(48)
        draw(rows, '@ files/sessions')
      } else {
        // The raw PTY sees the question before xterm has a complete frame. The next repaint can scroll it out of view.
        spawn.emitData('\x1b[?2026h')
        draw([phrase], '@ files/sessions')
        assert.equal(await status(), 'approval-needed')
        if (echo === 'split') await pause(150)
        assert.equal(spawn.written.length, 1)
        const visible = echo === 'clipped' ? rows.slice(-6) : rows
        assert.equal(visible.includes(phrase), echo !== 'clipped')
        draw(visible, '@ files/sessions')
        spawn.emitData('\x1b[?2026l')
      }
      assert.equal((await outcome).result, 'sent')
      assert.deepEqual(spawn.written.slice(1), ['\r'])
      assert.equal(await status(), 'running')
    }))
  }

  if (where === 'wsl') {
    const linux = { identity: '1'.repeat(64), offset: 12, userMessages: 3, version: '1.0.129', mode: null,
      idle: true, end: null, tool: false, done: false, takeover: false, recorded: false }
    const oldProgress = 'Earlier prose mentions Esc to interrupt.\r\n' + 'An earlier line of output.\r\n'.repeat(10)
    const askLog = async (h: Harness, directory: string) => {
      await h.flushAppLog()
      return (await readFile(join(directory, 'logs', 'app.log'), 'utf8')).split('\n')
        .filter(line => line.includes('WSL Git note Ask ')).map(line => JSON.parse(line.split('WSL Git note Ask ')[1]!))
    }
    const slashTurn = async (h: Harness, id: string, spawn: Harness['spawns'][number]) => {
      for (const key of ['/rep', '\x1b[B', '\r']) await h.request('desktop:write-tab', id, key)
      spawn.emitData('\x1b[2J\x1b[H────────\r\n❯ \r\n────────\r\n● Working esc esc edit prompt')
      await waitFor(async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === id)?.screenActivity,
        value => value === 'working', 'a sampled working turn')
      await h.request('desktop:write-tab', id, '\x1b')
    }
    test('WSL note Ask waits for a missing prompt box and refuses without a paste', async () => fixture(async (h, directory) => {
      const { id, spawn, question } = await notesPanel(h, directory)
      h.simulateLinuxPrompt(id, async () => null, true)
      spawn.emitData('\x1b[2J\x1b[H')
      await passTime(2150)
      assert.equal(h.promptRedrawWaits(), 0)
      assert.equal((await question()).result, 'refused')
      assert.ok(h.promptRedrawWaits() > 0, 'the wait observer sees a missing box')
      assert.deepEqual(spawn.written, [])
    }))

    for (const cause of ['slash completion', 'transcript', 'both']) {
      test('WSL note Ask retries once in the original thread after ' + cause, async () => fixture(async (h, directory) => {
        const { id, spawn, line, report, draw, read, question, directLine } = await notesPanel(h, directory)
        const noteId = await h.seedNote(id, report.profileId)
        const send = () => question({ ...line, target: { kind: 'note', noteId }, question: 'Private question 881' })
        let calls = 0, workflowChecks = 0
        h.simulateLinuxPrompt(id, async () => { workflowChecks++; return linux }, true)
        const relay = (await import('./wsl-desktop-send.js')).WslPromptRelay
        h.simulateLinuxPrompt(id, async request => {
          assert.deepEqual(request, { op: 'git-question-readiness' })
          calls++
          return calls === 1 ? null : { ...linux, idle: calls > 2 }
        }, true, relay, NON_WORKFLOW_VERSION)
        const transcript = cause === 'slash completion' ? '' : oldProgress
        const slash = cause !== 'transcript'
        if (slash) await slashTurn(h, id, spawn)
        draw([], '/ commands', transcript)
        await passTime(2150)
        h.desktopSendTick()
        const before = spawn.written.length
        assert.equal((await directLine()).result, 'refused', 'CLI-only does not use the Ask check')
        assert.equal(calls, 0)
        const waits = h.promptRedrawWaits()
        for (const reason of [/connection/i, /still working/i]) {
          const outcome = await send()
          assert.equal(outcome.result, 'refused')
          assert.match(outcome.message, reason)
          assert.equal(spawn.written.length, before)
          assert.deepEqual((await read()).notes[0]!.thread, [])
        }
        const pending = send()
        let settled = false
        const finish = () => { settled = true }
        void pending.then(finish, finish)
        assert.equal((await send()).result, 'refused', 'the lock covers the probe')
        await waitFor(() => spawn.written.length, length => length > before || settled, 'verified question paste')
        if (spawn.written.length === before) {
          const early = await pending
          assert.fail(early.result === 'refused' ? early.message : early.result)
        }
        const pasted = spawn.written[before]!
        assert.equal(h.promptRedrawWaits(), waits, 'a visible WSL box needs no redraw before the check or paste')
        assert.ok(pasted.startsWith('\x1b[200~') && pasted.includes('Private question 881'))
        draw(pasted.slice(6, -6).replace(/\s+/g, ' ').match(/.{1,70}/g)!.slice(-6), '@ files/sessions', transcript)
        const sent = await pending
        assert.equal(sent.result, 'sent')
        assert.deepEqual(spawn.written.slice(before + 1), ['\r'])
        assert.equal(calls, 3)
        assert.equal(workflowChecks, 0)
        await h.replyToQuestion(id, report.profileId, noteId, sent.questionId)
        const [note] = (await read()).notes
        assert.equal(note!.id, noteId)
        assert.deepEqual(note!.thread.map(m => m.text), ['Private question 881', 'A reply from the CLI'])
        const log = await askLog(h, directory)
        assert.deepEqual(log.map(row => [row.stage, row.proof]), [
          ['initial', 'unavailable'], ['initial', 'active'], ['initial', 'idle'], ['before-paste', 'idle'],
        ])
        assert.deepEqual(log[2].initialFailures, [...(transcript ? ['composer'] : []), ...(slash ? ['awaitingConversation'] : [])])
        assert.equal(log[2].conversation, slash ? 'possible' : 'stable')
        assert.equal(log[2].strict, transcript ? null : 'empty')
        assert.equal(log[2].wsl, 'empty')
        assert.equal(log[2].frameEmpty, true)
        assert.equal(log[2].outputQuiet, true)
        assert.deepEqual(log[3].failed, [])
        for (const secret of [id, report.profileId, noteId, sent.questionId, linux.identity, 'src/a.ts', 'Ubuntu', 'Test note',
          'Private question', 'Earlier prose', 'A reply from the CLI', '+new', '/rep']) assert.ok(!JSON.stringify(log).includes(secret))
      }))
    }

    for (const source of ['approval menu', 'prompt history']) {
      test('WSL note Ask after Up and Esc in the ' + source, async () => fixture(async (h, directory) => {
        const { id, spawn, question, draw, echo } = await notesPanel(h, directory)
        const activity = async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === id)?.screenActivity
        if (source === 'approval menu') {
          spawn.emitData('\x1b[2J\x1b[HAllow this command?\r\n❯ 1. Yes\r\n2. No')
          await waitFor(activity, value => value === 'approval-needed', 'approval menu')
          assert.equal((await question()).result, 'refused')
          assert.deepEqual(spawn.written, [])
        }
        const keys = ['\x1b[A', '\x1b']
        for (const key of keys) await h.request('desktop:write-tab', id, key)
        assert.deepEqual(spawn.written, keys)
        draw([], '/ commands')
        await waitFor(activity, value => value === 'idle', 'empty prompt after Esc')
        await passTime(2100)
        const outcome = question()
        if (source === 'prompt history') {
          assert.equal((await outcome).result, 'refused', 'a recalled draft still blocks an empty-looking screen')
          assert.deepEqual(spawn.written, keys)
          return
        }
        await waitFor(() => spawn.written.length, count => count > keys.length, 'question paste after dismissing the approval')
        echo()
        assert.equal((await outcome).result, 'sent')
        assert.deepEqual(spawn.written.slice(keys.length + 1), ['\r'])
      }))
    }

    test('WSL note Ask can follow an approval-like reply after slash completion only with the exact receipt', async () => fixture(async (h, directory) => {
      const { id, spawn, line, report, draw, read, question } = await notesPanel(h, directory)
      const noteId = await h.seedNote(id, report.profileId)
      const status = async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === id)?.status
      let digest = '', match = false, receipts = 0, checks = 0
      h.simulateLinuxPrompt(id, async request => {
        if (request.op === 'git-question-readiness') { checks++; return linux }
        assert.deepEqual(request, { op: 'prompt-status', fresh: true, manualDigest: digest })
        receipts++
        return { ...linux, ...(match && { manualMatch: true as const }) }
      }, true, (await import('./wsl-desktop-send.js')).WslPromptRelay, '1.0.129')
      const send = async (text: string) => {
        const before = spawn.written.length
        const pending = question({ ...line, target: { kind: 'note', noteId }, question: text })
        await waitFor(() => spawn.written.length, length => length > before, 'question paste')
        const paste = spawn.written[before]!.slice(6, -6)
        digest = createHash('sha256').update(paste.trim()).digest('hex')
        draw(paste.replace(/\s+/g, ' ').match(/.{1,70}/g)!.slice(-6), '@ files/sessions')
        const sent = await pending
        assert.equal(sent.result, 'sent')
        assert.deepEqual(spawn.written.slice(before + 1), ['\r'])
        await h.replyToQuestion(id, report.profileId, noteId, sent.questionId)
      }
      await slashTurn(h, id, spawn)
      draw([], '/ commands')
      await passTime(2150)
      await send('Does this allow null?')
      draw([], '/ commands', 'Does this allow null?\r\nAnswer delivered.\r\n')
      await passTime(2150)
      assert.equal(await status(), 'approval-needed')
      const before = spawn.written.length
      h.desktopSendTick()
      await waitFor(() => receipts, n => n === 1, 'check the quoted question')
      assert.equal(await status(), 'approval-needed', 'an idle log without a matching receipt is insufficient')
      match = true
      h.desktopSendTick()
      await waitFor(status, s => s === 'running', 'retire only the verified echo')
      assert.equal(receipts, 2)
      assert.equal(spawn.written.length, before, 'checking a receipt never sends input')
      await send('Which caller relies on it?')
      assert.equal(checks, 2, 'each click still has to verify the conversation')
      assert.deepEqual((await read()).notes[0]!.thread.map(m => m.text), [
        'Does this allow null?', 'A reply from the CLI', 'Which caller relies on it?', 'A reply from the CLI',
      ])
    }))

    for (const change of ['typing', 'redraw during Git', 'expiry during Git', 'session switch', 'root change', 'Git tab change', 'relay lost after paste']) {
      test('WSL note Ask rechecks Linux evidence after ' + change, async t => fixture(async (h, directory) => {
        const { id, spawn, report, draw, read, question, echo } = await notesPanel(h, directory)
        const gate = checkoutGate()
        let probing = false
        const control = h.simulateLinuxPrompt(id, async () => {
          probing = true
          await gate.wait
          return linux
        }, true, (await import('./wsl-desktop-send.js')).WslPromptRelay, '1.0.129')
        draw([], '/ commands', oldProgress)
        await passTime(1700)
        const pending = question()
        await waitFor(() => probing, Boolean, 'in-flight check')
        if (change === 'typing') await h.request('desktop:write-tab', id, 'my unsent draft')
        if (change === 'session switch') h.updateSessionId(id, FORK)
        if (change === 'root change') control.root = '/other'
        if (change === 'Git tab change') await h.request('desktop:git-diff-context', { ...report, path: 'other.ts' })
        if (change === 'expiry during Git') {
          t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
          h.setQuestionDiff('@@ -1,2 +1,2 @@\n-old\n+new\n context', async () => { t.mock.timers.tick(6001) })
        }
        if (change === 'redraw during Git') {
          h.setQuestionDiff('@@ -1,2 +1,2 @@\n-old\n+new\n context', async () => { draw([], '/ commands', oldProgress) })
        }
        gate.release()
        if (change === 'relay lost after paste') {
          await waitFor(() => spawn.written.length, count => count === 1, 'the one paste')
          control.connected = false
          echo()
          assert.equal((await pending).result, 'unconfirmed')
          assert.equal(spawn.written.length, 1)
          assert.equal((await read()).notes[0]!.thread[0]?.deliveryState, 'prepared')
          assert.equal((await askLog(h, directory)).at(-1).stage, 'changed')
        } else {
          assert.equal((await pending).result, 'refused')
          assert.deepEqual(spawn.written, change === 'typing' ? ['my unsent draft'] : [])
          assert.deepEqual((await read()).notes, [])
          const last = (await askLog(h, directory)).at(-1)
          assert.equal(last.stage, change.includes('Git') ? 'before-paste' : 'initial')
          assert.ok(last.failed.includes(change === 'Git tab change' ? 'gitTab' : 'wslProof'))
          if (change === 'expiry during Git') assert.equal(last.proof, 'expired')
        }
      }))
    }

    test('WSL note Ask leaves a model picker alone and reports its live hints', async () => fixture(async (h, directory) => {
      const { id, spawn, draw, question } = await notesPanel(h, directory)
      let checks = 0
      h.simulateLinuxPrompt(id, async () => { checks++; return linux }, true,
        (await import('./wsl-desktop-send.js')).WslPromptRelay, '1.0.129')
      for (const key of ['/model', '\r']) await h.request('desktop:write-tab', id, key)
      draw([], '↑/↓ to navigate · enter to select')
      await passTime(2150)
      const outcome = await question()
      assert.equal(outcome.result, 'refused')
      assert.match(outcome.message, /close.*menu/i)
      assert.equal(checks, 0)
      assert.deepEqual(spawn.written, ['/model', '\r'])
      const [entry] = await askLog(h, directory)
      assert.ok(entry.panel && entry.dialog && entry.failed.includes('dialogOpen'))
    }))

    for (const command of ['/resume', '/context']) {
      test('WSL note Ask keeps an unresolved ' + command + ' blocked even after Esc and an empty redraw', async () => fixture(async (h, directory) => {
        const { id, spawn, draw, question } = await notesPanel(h, directory)
        let checks = 0
        h.simulateLinuxPrompt(id, async () => { checks++; return linux }, true,
          (await import('./wsl-desktop-send.js')).WslPromptRelay, '1.0.129')
        for (const key of [command, '\r', '\x1b']) await h.request('desktop:write-tab', id, key)
        draw([], '/ commands')
        await passTime(2150)
        const outcome = await question()
        assert.equal(outcome.result, 'refused')
        assert.match(outcome.message, command === '/resume' ? /selecting/ : /last Enter/)
        assert.equal(checks, 0)
        assert.deepEqual(spawn.written, [command, '\r', '\x1b'])
      }))
    }
  }

  if (where === 'wsl') for (const repaint of ['instant', 'working', 'queued']) {
    test('WSL Line Ask checks only its own quoted question without a meeting relay, repaint = ' + repaint, async () => fixture(async (h, directory) => {
      const { id, spawn, line, draw, typed, echo, question } = await notesPanel(h, directory)
      let digest = '', idle = false, match = false, checks = 0
      h.simulateLinuxPrompt(id, async options => {
        checks++
        assert.equal(options.fresh, true)
        assert.equal(options.manualDigest, digest)
        return { identity: '1'.repeat(64), offset: 12, userMessages: 1, version: NON_WORKFLOW_VERSION, mode: null,
          idle, end: null, tool: false, done: false, takeover: false, recorded: false, ...(match && { manualMatch: true as const }) }
      }, true, (await import('./wsl-desktop-send.js')).WslPromptRelay, NON_WORKFLOW_VERSION)
      const outcome = question({ ...line, question: 'Why does it say Do you want to proceed?' })
      await typed()
      digest = createHash('sha256').update(spawn.written[0]!.slice(6, -6).trim()).digest('hex')
      echo()
      assert.equal((await outcome).result, 'sent')
      const status = async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === id)?.status
      // A quick answer can skip the working frame. A slow one clears the raw badge's draft suppression first.
      if (repaint !== 'instant') {
        spawn.emitData('\x1b[2J\x1b[HWhy does it say Do you want to proceed?\r\n────────\r\n❯ \r\n────────\r\n● Working esc esc edit prompt')
        await pause(250)
        assert.equal(await status(), 'approval-needed')
      }
      if (repaint === 'queued') await h.request('desktop:write-tab', id, 'a different question\r')
      draw([], '/ commands', 'Why does it say Do you want to proceed?\r\nAnswer delivered.\r\n')
      await passTime(2150)
      const tick = async () => { h.desktopSendTick(); await pause(80); return status() }
      if (repaint === 'queued') {
        idle = match = true
        assert.equal(await tick(), 'approval-needed', 'a later submission cannot use the first question’s receipt')
        assert.equal(checks, 0)
        assert.deepEqual(spawn.written.slice(1), ['\r', 'a different question\r'])
        return
      }
      assert.equal(await tick(), 'approval-needed', 'the Linux turn is still active')
      assert.equal(checks, 1, 'check the latest user message on an idle-looking screen')
      idle = true
      assert.equal(await tick(), 'approval-needed', 'an idle log alone is insufficient')
      match = true
      assert.equal(await tick(), 'running', 'the same question has finished in an empty composer')
      assert.equal(checks, 3)
      draw([], '/ commands', 'Allow this command? [y/n]\r\n')
      await passTime(2150)
      assert.equal(await tick(), 'approval-needed')
      assert.equal(checks, 3, 'the one-off check does not enable regular workflow polling')
      assert.deepEqual(spawn.written.slice(1), ['\r'], 'no other input')
    }))
  }

  if (where === 'wsl') test('WSL desktop sends stop Keep going for a Git note question', async () => fixture(async (h, directory) => {
    const { id, spawn, report, line, typed, echo, question, read } = await notesPanel(h, directory)
    const noteId = await h.seedNote(id, report.profileId)
    const control = h.simulateLinuxPrompt(id, async () => ({
      identity: '1'.repeat(64), offset: 12, userMessages: 1, version: null, mode: null,
      idle: true, end: null, tool: false, done: false, takeover: false, recorded: false,
    }), true)
    h.desktopSendTick()
    await pause(250)
    await h.request('desktop:keep-going-set', id, true, { recipient: control.recipient })
    const outcome = question({ ...line, target: { kind: 'note', noteId } })
    await typed()
    assert.equal(spawn.written.length, 1)
    echo()
    assert.equal((await outcome).result, 'sent')
    assert.deepEqual(spawn.written.slice(1), ['\r'])
    assert.equal((await read()).notes[0]!.thread[0]?.deliveryState, 'submitted')
    assert.equal((await h.request('desktop:get-state')).keepGoing![0]?.stopReason, 'person-typed')
  }))

  if (where === 'wsl') for (const queued of ['none', 'held', 'working']) {
    test('WSL desktop sends after Add notes with queued input = ' + queued, async () => fixture(async (h, directory) => {
      const { id, spawn, ask, typed, echo } = await notesPanel(h, directory)
      let userMessages = 1
      const control = h.simulateLinuxPrompt(id, async () => ({
        identity: '1'.repeat(64), offset: 12, userMessages, version: null, mode: null,
        idle: true, end: null, tool: false, done: false, takeover: false, recorded: false,
      }), true)
      const frame = (footer = 'Interactive · Manual Approval · / commands') =>
        spawn.emitData('\x1b[2J\x1b[H────────\r\n❯ \r\n────────\r\n' + footer)
      h.desktopSendTick()
      await pause(250)
      const outcome = ask()
      await typed()
      if (queued === 'held') await h.request('desktop:write-tab', id, 'next question\r')
      echo()
      assert.deepEqual(await outcome, { result: 'sent' })
      userMessages++
      if (queued === 'working') {
        frame('● Working esc esc edit prompt')
        await pause(200)
        await h.request('desktop:write-tab', id, 'next question\r')
      }
      frame()
      await h.request('desktop:schedule-create', id, { recipient: control.recipient, text: 'Check CI', kind: 'once', at: Date.now() })
      const afterNotes = spawn.written.length
      const pasted = () => spawn.written.slice(afterNotes).filter(data => data.includes('Copilot CLI Desktop'))
      await passTime(2150)
      for (let tick = 0; tick < 3; tick++) { h.desktopSendTick(); await pause(90) }
      if (queued !== 'none') {
        assert.equal(pasted().length, 0, 'the notes receipt cannot cover a queued question')
        userMessages++
        for (let tick = 0; tick < 3; tick++) { h.desktopSendTick(); await pause(90) }
      }
      assert.equal(pasted().length, 1)
    }))
  }

  test(`Add notes keeps its file when the panel shows another diff or hides while it is typed (${where})`, async () => fixture(async (h, directory) => {
    const { id, spawn, report, ask, typed, echo } = await notesPanel(h, directory)
    const outcome = ask()
    await typed()
    await h.request('desktop:git-diff-context', { ...report, path: 'src/b.ts' })
    await h.request('desktop:git-diff-context', null, report)
    echo()
    assert.deepEqual(await outcome, { result: 'sent' })
    assert.deepEqual(spawn.written.slice(1), ['\r'])
    const contextId = /list (notes-[0-9a-f]{32})/.exec(spawn.written[0]!)![1]!
    const listed = await h.gitNotesAction(id, report.profileId, { action: 'list', contextId }) as { path: string; diff: string }
    assert.equal(listed.path, 'src/a.ts')
    assert.match(listed.diff, /new:1 \+new/)
    await h.gitNotesAction(id, report.profileId, { action: 'add', contextId, notes: [{ side: 'new', startLine: 1, endLine: 1, body: 'It says new now.' }] })
    assert.equal((await h.request<GitDiffNotesFileView>('desktop:git-notes-get', report.profileId, report.repoId, report.path, false, false)).notes.length, 1)
    // A restart starts another process in the same tab, which must not use this ID either.
    if (where === 'host') await h.request('desktop:restart-tab', id)
    else spawn.emitExit(0)
    await waitFor(() => h.gitNotesAction(id, report.profileId, { action: 'list', contextId }).then(() => '', String),
      message => message.includes('Add notes again'), 'the request ends with its process')
  }))

  if (where === 'host') test(`Add notes returns all held typing when the conversation switches (${where})`, async () => fixture(async (h, directory) => {
    const { id, spawn, ask, typed } = await notesPanel(h, directory)
    h.updateSessionId(id, '11111111-1111-4111-8111-111111111111')
    const outcome = ask()
    await typed()
    const paste = 'p'.repeat(4_200)
    await h.request('desktop:write-tab', id, `\x1b[200~${paste}\x1b[201~`)
    await h.request('desktop:write-tab', id, ' please also explain the tests')
    h.updateSessionId(id, '22222222-2222-4222-8222-222222222222')
    assert.deepEqual(await outcome, { result: 'changed', typed: true })
    await pause(200)
    assert.equal(spawn.written.length, 1, 'nothing reaches the other conversation')
    const all = `${paste} please also explain the tests`
    const shown = async () => (await h.request('desktop:get-state')).tabs.find(tab => tab.id === id)?.unsentInput
    const revision = await shown()
    assert.equal(typeof revision, 'number', 'the session says it has unsent text')
    assert.ok(!JSON.stringify(await h.request('desktop:get-state')).includes(paste), 'the text itself is not broadcast')
    assert.equal(await h.request('desktop:unsent-input', id), all)
    await h.request('desktop:dismiss-unsent-input', id, revision! - 1)
    assert.equal(await h.request('desktop:unsent-input', id), all, 'text added after the shown one is not dismissed')
    await h.request('desktop:dismiss-unsent-input', id, revision)
    assert.equal(await shown(), undefined)
    assert.equal(await h.request('desktop:unsent-input', id), '')
  }))

  // It waits in real time, so once: the submit controller has its own tests.
  if (where === 'wsl') test(`Add notes leaves an unconfirmed request for the person to send (${where})`, async () => fixture(async (h, directory) => {
    const { id, spawn, ask, typed } = await notesPanel(h, directory)
    const outcome = ask()
    await typed()
    await h.request('desktop:write-tab', id, 'also explain the tests')
    assert.deepEqual(await outcome, { result: 'pasted', typed: true })
    assert.equal(await h.request('desktop:unsent-input', id), 'also explain the tests')
    assert.equal(spawn.written.length, 1, 'no Enter and no Ctrl+C')
    const again = await ask()
    assert.deepEqual([again.result, 'reason' in again && again.reason], ['paste', 'draft'])
    const log = async () => (await readFile(join(directory, 'logs', 'app.log'), 'utf8').catch(() => '')).split('\n')
      .filter(line => line.includes('Git notes request not sent ')).map(line => JSON.parse(line.split('not sent ')[1]!))
    await waitFor(log, entries => entries.length === 2, 'the log says why')
    const [pasted, refused] = await log()
    assert.deepEqual([pasted.result, pasted.failed, refused.result], ['pasted', [], 'paste'])
    assert.ok(refused.failed.includes('draftEmpty'))
    await h.request('desktop:write-tab', id, '\r')
    assert.deepEqual(spawn.written.slice(1), ['\r'], 'the keyboard works again')
  }))

  test(`Add notes types nothing over a draft or for a diff the session would not read (${where})`, async () => fixture(async (h, directory) => {
    const { id, spawn, report, ask } = await notesPanel(h, directory)
    assert.equal((await ask({ ...report, path: 'src/b.ts' })).result, 'refused')
    await assert.rejects(async () => ask({ ...report, repoId: '../x' }), /Invalid repository/)
    await assert.rejects(async () => h.request('desktop:git-notes-request', report, 'nope'), /Invalid notes request/)
    await h.request('desktop:write-tab', id, 'my draft')
    const outcome = await ask()
    assert.ok(outcome.result === 'paste')
    assert.equal(outcome.reason, 'draft')
    assert.match(outcome.prompt, /src\/a\.ts/)
    assert.deepEqual(spawn.written, ['my draft'])
  }))
}

/** An idle Claude Code, Codex or Antigravity with `src/a.ts` open in its Git panel, which made its screen narrower. */
async function otherCliPanel(h: Harness, directory: string, where: 'host' | 'wsl', cli: OtherCli, bridge = true) {
  const { profile, capabilities } = configure(h, directory)
  const wsl = where === 'wsl'
  const project = wsl ? createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default') : profile
  project.defaultResumeMode = 'new'
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [project], activeProfileId: project.id }, capabilities)
  h.createTestWindow()
  if (!wsl) h.mockOtherCliSideChat()
  h.allowTerminalMcp(!wsl && cli === 'codex')
  const id = wsl ? await h.createWslCli(project.id, cli)
    : (await h.request('desktop:create-tab', 'new', project.id, 'Task', { cli })).activeTabId!
  const folder = wsl ? '/home/u/repo' : 'C:\\work\\repo'
  const helper = wsl ? h.wslTools(id)! : null
  h.notesRepo(id, folder)
  if (bridge) helper?.codexTools(cli === 'codex')
  else helper?.close()
  const tools = await h.request<any>('desktop:tools-action', project.id, { type: 'add', kind: 'git' })
  const report = { profileId: project.id, toolTabId: tools.projects[0].tabs.at(-1).id, repoId: 'repo-1', path: 'src/a.ts', staged: false, wholeFile: false }
  await h.request('desktop:git-diff-context', report)
  const diff = '@@ -1,2 +1,2 @@\n-old\n+new\n context'
  h.setQuestionDiff(diff)
  const spawn = h.spawns.at(-1)!
  const screen = { claude: { glyph: '❯', idle: '  ⏸ manual mode on · ? for shortcuts', working: ['· Hatching…', '  ⏸ manual mode on · esc to interrupt'] },
    codex: { glyph: '›', idle: '  ? for shortcuts', working: ['• Working (3s • esc to interrupt)', '  ? for shortcuts'] },
    antigravity: { glyph: '>', idle: ' auto · Gemini 4 Neon · high', working: ['', ' esc to cancel'] } }[cli]
  let cols = 120
  // ConPTY lets Claude's full rules wrap into the next row.
  const rule = () => '─'.repeat(cols) + (cli === 'claude' ? '' : '\r\n')
  const draw = (rows: string[], footer = screen.idle, above = '') => spawn.emitData('\x1b[2J\x1b[H' + above + '\r\n' + rule() + [screen.glyph + ' ' + (rows[0] ?? ''),
    ...rows.slice(1).map(row => '  ' + row), rule() + footer].join('\r\n') + (rows.length ? '\x1b[?25l' : '\x1b[?25h\x1b[3;3H'))
  const reach = (wanted: string) => waitFor(async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === id)?.screenActivity,
    value => value === wanted, cli + ' ' + wanted)
  const working = async () => { draw([], screen.working[1]!, screen.working[0]!); await reach('working') }
  /** `above` is what the conversation shows. Desktop waits for a settled screen, and for two seconds after the last Enter. */
  const idle = async (above = '') => { draw([], undefined, above); await reach('idle'); await passTime(2_100); spawn.written.length = 0 }
  const paste = () => /\x1b\[200~([\s\S]*)\x1b\[201~/.exec(spawn.written.join(''))?.[1]
  const echo = (rows = 6) => draw(paste()!.replace(/\s+/g, ' ').match(/.{1,70}/g)!.slice(-rows))
  /** What Desktop typed for `outcome`, or a failure with the refusal. */
  const typed = async (outcome: Promise<unknown>) => (await Promise.race([outcome.then(early => assert.fail(JSON.stringify(early))),
    waitFor(paste, value => !!value, 'the request is typed')]))!
  spawn.emitData('\x1b[?1049h\x1b[?2004h')
  await h.request('desktop:resize-tab', id, cols, 40)
  draw([])
  await reach('idle')
  cols = 80
  await h.request('desktop:resize-tab', id, cols, 40)
  await idle()
  /** A click in the panel takes the focus from the terminal, and the CLI draws its screen again. */
  const redraw = () => { spawn.emitData('\x1b[?2026h\x1b[2J'); setTimeout(() => { draw([]); spawn.emitData('\x1b[?2026l') }, 150) }
  return { id, spawn, report, folder, draw, idle, redraw, working, reach, echo, typed,
    write: (data: string) => h.request('desktop:write-tab', id, data),
    approval: async () => { spawn.emitData('\x1b[2J\x1b[HAllow this command?\r\n❯ 1. Yes\r\n2. No'); await reach('approval-needed') },
    /** `from` asks as another window does, such as the one the Git tab was moved to. */
    ask: (target: unknown, question: string, fix?: true, from: <T>(name: string, ...args: unknown[]) => Promise<T> = (name, ...args) => h.request(name as never, ...args as never[])) =>
      from<GitNoteAskOutcome>('desktop:git-notes-ask', { ...report, tabId: id, target, question,
        diffHash: createHash('sha256').update(['text', '0', diff].join('\0')).digest('hex'), ...(fix && { fix }) }),
    notes: async () => (await h.request<GitDiffNotesFileView>('desktop:git-notes-get', report.profileId, report.repoId, report.path, false, false)).notes }
}

const OTHER_CLIS = ['claude', 'codex', 'antigravity'] as const
for (const cli of OTHER_CLIS) test('WSL ' + cli + ' gets Add notes sent, also after the panel narrowed its screen', async () => fixture(async (h, directory) => {
  const panel = await otherCliPanel(h, directory, 'wsl', cli)
  for (const rows of [6, 24]) {
    await panel.idle()
    if (rows === 6) panel.redraw()
    const outcome = h.request<GitNotesRequestOutcome>('desktop:git-notes-request', panel.report, panel.id)
    const text = await panel.typed(outcome)
    assert.ok(text.includes(panel.folder) && text.includes('src/a.ts'))
    assert.equal(text.includes('session_git_notes_read'), cli === 'codex')
    assert.equal(text.includes('COPILOT_DESKTOP_GIT_NOTES_HELPER'), cli !== 'codex', 'the shell of Codex cannot reach Desktop')
    panel.echo(rows)
    assert.deepEqual(await outcome, { result: 'sent' })
    assert.equal(panel.spawn.written.at(-1), '\r')
    await panel.working()
  }
}))

/** Move the panel's Git tab to its own window, which then shows the same diff. */
async function ownGitWindow(h: Harness, report: { profileId: string; toolTabId: string }): Promise<<T>(name: string, ...args: unknown[]) => Promise<T>> {
  await h.request('desktop:tools-action', report.profileId, { type: 'pop-out', id: report.toolTabId })
  await h.requestTool(report.toolTabId, 'desktop:git-diff-context', report)
  return (name, ...args) => h.requestTool(report.toolTabId, name, ...args)
}

const newLine = { kind: 'line', side: 'new', line: 1, text: '+new' }
for (const cli of OTHER_CLIS) test('WSL ' + cli + ' withholds Enter when an approval replaces the prompt after paste', async () => fixture(async (h, directory) => {
  const { ask, typed, write, approval, spawn } = await otherCliPanel(h, directory, 'wsl', cli)
  const outcome = ask(newLine, 'What changed?')
  const question = await typed(outcome)
  await write('\r')
  await approval()
  assert.equal((await outcome).result, 'unconfirmed')
  assert.deepEqual(spawn.written, ['\x1b[200~' + question + '\x1b[201~'], 'neither the automatic nor the held Enter reaches the approval')
}))

test('a Git tab in its own window gets the notes request and a follow-up of a WSL claude session to paste, and nothing is typed', async () => fixture(async (h, directory) => {
  const panel = await otherCliPanel(h, directory, 'wsl', 'claude')
  await panel.idle()
  const noteId = await h.seedNote(panel.id, panel.report.profileId)
  const own = await ownGitWindow(h, panel.report)
  const outcome = await own<GitNotesRequestOutcome>('desktop:git-notes-request', panel.report, panel.id)
  assert.deepEqual([outcome.result, outcome.result === 'paste' && outcome.reason], ['paste', 'detached'])
  assert.ok(outcome.result === 'paste' && outcome.prompt.includes(panel.folder) && outcome.prompt.includes('src/a.ts'))
  // A question on a line is still asked from the docked panel only. A follow-up on a note can be pasted.
  assert.match((await panel.ask(newLine, 'And this?', undefined, own) as { message: string }).message, /Use a docked Git panel/)
  const followUp = await panel.ask({ kind: 'note', noteId, manual: true }, 'And why?', undefined, own)
  assert.ok(followUp.result === 'paste' && followUp.prompt.includes('And why?'), JSON.stringify(followUp))
  assert.deepEqual(panel.spawn.written, [])
}))

for (const where of ['host', 'wsl'] as const) for (const cli of OTHER_CLIS) {
  test(`${where} ${cli} answers questions about lines and notes, first thing in a new session`, async () => fixture(async (h, directory) => {
    const { id, spawn, report, idle, redraw, working, echo, typed, ask, notes, write, approval } = await otherCliPanel(h, directory, where, cli)
    h.updateSessionId(id, null)
    // The conversation gets its first ID while the question is still being typed. Its wording looks like an approval.
    const first = ask(newLine, 'Do you want to continue with the old name?')
    const text = await typed(first)
    const [note] = await notes()
    const question = note!.thread[0]!
    assert.ok(text.includes(note!.id) && text.includes(question.id))
    // On this computer Codex gets its Desktop connection only on Windows.
    assert.equal(text.includes('session_git_notes_write'), cli === 'codex' && (where === 'wsl' || process.platform === 'win32'))
    h.updateSessionId(id, SOURCE)
    echo(20)
    assert.equal((await first).result, 'sent')
    assert.equal(spawn.written.at(-1), '\r')
    await working()
    await h.replyToQuestion(id, report.profileId, note!.id, question.id)
    // The conversation still shows that wording, which is no approval either.
    await idle('Do you want to continue with the old name?')
    const steps: [string, () => Promise<unknown>][] = [
      ['after an answer', async () => undefined],
      ['after a recalled prompt', async () => { await write('\x1b[A'); await write('\r'); await working() }],
      ['after one key answered an approval', async () => { await approval(); await write('1'); await working() }],
    ]
    for (const [label, before] of steps) {
      await before()
      await idle('Do you want to continue with the old name?')
      if (label === 'after an answer') redraw()
      const next = ask({ kind: 'note', noteId: note!.id }, 'And ' + label + '?')
      await typed(next).catch(error => { throw Error(label + ': ' + error.message) })
      echo()
      assert.equal((await next).result, 'sent', label)
      await working()
      await h.replyToQuestion(id, report.profileId, note!.id, (await notes())[0]!.thread.at(-1)!.id)
    }
    // An explicit switch is another conversation until its ID is known.
    await write('/resume')
    await write('\r')
    await idle()
    const refused = await ask({ kind: 'note', noteId: note!.id }, 'Which conversation is this?')
    assert.ok(refused.result === 'refused' && refused.message.includes({ claude: 'Claude Code', codex: 'Codex', antigravity: 'Antigravity' }[cli]), JSON.stringify(refused))
    assert.deepEqual(spawn.written, [])
  }))

  test(`${where} ${cli} retries an unsent question after its first ID, but not in another conversation`, async () => fixture(async (h, directory) => {
    const { id, idle, working, echo, typed, ask, notes, write } = await otherCliPanel(h, directory, where, cli)
    h.updateSessionId(id, null)
    const first = ask(newLine, 'Why?')
    await typed(first)
    await working()
    assert.equal((await first).result, 'unconfirmed')
    const note = (await notes())[0]!
    const retry = () => ask({ kind: 'retry', noteId: note.id, questionId: note.thread[0]!.id }, '')
    h.updateSessionId(id, SOURCE)
    // The person clears what was left in the box.
    await write('\x03')
    await idle()
    h.updateSessionId(id, FORK)
    await assert.rejects(retry(), /original diff and session/)
    h.updateSessionId(id, SOURCE)
    await idle()
    const again = retry()
    await typed(again)
    echo()
    assert.equal((await again).result, 'sent')
  }))

  test(`${where} ${cli} without a notes helper still gets a line question in the terminal`, async () => fixture(async (h, directory) => {
    const { id, report, echo, typed } = await otherCliPanel(h, directory, where, cli, false)
    const outcome = h.request<GitLineAskOutcome>('desktop:git-line-ask', report, id, { side: 'new', line: 1, order: 2, quote: '+new' }, 'Why change this?')
    assert.match(await typed(outcome), /Why change this\?/)
    echo()
    assert.equal((await outcome).result, 'sent')
  }))
}

test('only the owning document can submit Git context to a WSL session', async () => fixture(async (h, directory) => {
  const { profile, capabilities } = configure(h, directory)
  h.configure({ ...DEFAULT_DESKTOP_CONFIG, trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, capabilities)
  h.createTestWindow()
  h.windowFor().emit('show')
  const first = await h.createWslCopilot(profile.id)
  const second = await h.createWslCopilot(profile.id)
  await h.requestSettings('desktop-settings:update-preferences', { multipleDocuments: true })
  const spawn = h.spawns[0]!
  const rule = '─'.repeat(32)
  spawn.emitData('\x1b[?2004h\x1b[2J\x1b[H' + [rule, '❯', rule, '← open sidebar · Interactive · Manual Approval · / commands'].join('\r\n'))
  await waitFor(async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === first)?.screenActivity,
    value => value === 'idle', 'first WSL prompt ready')
  await h.requestIn(first, 'desktop:write-tab', first, 'Explain this line')
  const enter = ['\r', 'Git context']
  assert.deepEqual(await h.request('desktop:write-tab', first, ...enter), { gitCursorContextAttached: false })
  assert.deepEqual(await h.requestIn(second, 'desktop:write-tab', first, ...enter), { gitCursorContextAttached: false })
  assert.deepEqual(spawn.written, ['Explain this line'])
  assert.deepEqual(await h.requestIn(first, 'desktop:write-tab', first, ...enter), { gitCursorContextAttached: true })
  await waitFor(() => spawn.written.at(-1), value => value === '\r', 'only the owning CLI submits')
  assert.match(spawn.written.join(''), /Git context/)
  assert.deepEqual(h.spawns[1]!.written, [])
}))

test('WSL Git context supersedes a review and tracks input held during the paste', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const intent = new WslReviewIntent()
  const id = await h.createWslCopilot(profile.id, intent)
  const spawn = h.spawns[0]!
  const write = (text: string) => h.request('desktop:write-tab', id, text)
  const capture = () => intent.capture('review-meeting')!.current
  const rule = '─'.repeat(32)
  const redraw = async (footer: string, activity: string) => {
    spawn.emitData('\x1b[2J\x1b[H' + [rule, '❯', rule, footer].join('\r\n'))
    await waitFor(async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === id)?.screenActivity,
      value => value === activity, 'WSL prompt ' + activity)
  }
  spawn.emitData('\x1b[?2004h')
  await write('/review-meeting original\r')
  const current = capture()
  assert.ok(current && current())
  await redraw('● Working esc esc edit prompt', 'working')
  await redraw('← open sidebar · Interactive · Manual Approval · / commands', 'idle')
  await write('explain this diff')
  const block = 'Selection: new lines 1–100\n' + ('+' + 'x'.repeat(77) + '\n').repeat(100)
  assert.deepEqual(await h.request('desktop:write-tab', id, '\r', block), { gitCursorContextAttached: true })
  assert.equal(spawn.written.at(-1), `\x1b[200~\n\n${block}\x1b[201~`)
  assert.equal(current(), false, 'the previous request expires before delayed Enter')
  const pending = capture()
  await write('/review-meeting queued\r')
  assert.equal(pending(), true, 'held input has not reached the terminal')
  await waitFor(() => spawn.written.at(-1), text => text === '/review-meeting queued\r', 'queued submission')
  assert.equal(pending(), false)
  const queued = capture()
  assert.ok(queued && queued())
  await write('\x03')
  assert.equal(queued(), false)
}))

const approvalAnswers = {
  key: ['1'],
  Enter: ['\r'],
  feedback: ['\x1b[B', '\t', ..."don't use rm!", '\x7f', '.', '\r'],
  Escape: ['\x1b'],
}
for (const cli of SESSION_CLIS) for (const [label, answer] of Object.entries(approvalAnswers)) test(
  'WSL ' + cli + ' keeps the attachment recipient guard after approval by ' + label, async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const id = await h.createWslCli(profile.id, cli)
  const spawn = h.spawns[0]!
  const write = (data: string) => h.request('desktop:write-tab', id, data)
  const redraw = async (activity: 'working' | 'idle' | 'approval-needed') => {
    const rule = '─'.repeat(32)
    const working = activity === 'working'
    const lines = activity === 'approval-needed' ? ['Allow this command?', '❯ 1. Yes', '2. No'] : {
      copilot: [rule, '❯', rule, working ? '● Working esc esc edit prompt' : '← open sidebar · Interactive · Manual Approval · / commands'],
      codex: [working ? '• Working (3s • esc to interrupt)' : '', rule, '›', rule, '? for shortcuts'],
      claude: [rule, '❯', rule, working ? 'esc to interrupt' : '? for shortcuts'],
      antigravity: [rule, '>', rule, working ? 'esc to cancel' : 'auto · Gemini 4 Neon · high'],
    }[cli]
    spawn.emitData('\x1b[2J\x1b[H' + lines.join('\r\n'))
    await waitFor(async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === id)?.screenActivity,
      value => value === activity, cli + ' ' + activity)
  }
  spawn.emitData('\x1b[?2004h')
  await redraw('idle')
  for (const command of ['\x1b[A', '/resume']) {
    await write(command)
    await write('\r')
    await redraw('working')
    await redraw('idle')
    await write('run tests')
    await write('\r')
    await redraw('working')
    await redraw('approval-needed')
    const before = spawn.written.length
    for (const key of answer) await write(key)
    assert.deepEqual(spawn.written.slice(before), answer)
    await redraw('working')
    await redraw('idle')
    await passTime(2_050) // Wait out the ordinary post-submit guard.
    if (command === '/resume') assert.throws(() => h.wslAttachmentDraft(id), /intended conversation/)
    else {
      const draft = h.wslAttachmentDraft(id)
      assert.ok(draft.empty)
      assert.ok(draft.confirmRecipient)
    }
  }
}))

test('WSL Git context requires a current idle Copilot prompt and survives neither approvals nor recipient changes', async () => fixture(async (h, directory) => {
  const { profile } = configure(h, directory)
  const id = await h.createWslCopilot(profile.id)
  const spawn = h.spawns[0]!
  const write = (data: string) => h.request('desktop:write-tab', id, data)
  const enter = () => h.request('desktop:write-tab', id, '\r', 'Git context')
  const rule = '─'.repeat(32)
  const redraw = async (footer: string, expected: string | undefined) => {
    spawn.emitData('\x1b[2J\x1b[H' + [rule, '❯', rule, footer].join('\r\n'))
    await waitFor(async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === id)?.screenActivity,
      value => value === expected, 'Linux Copilot screen ' + footer)
  }
  const idle = '← open sidebar · Interactive · Manual Approval · / commands'
  const refused = async () => {
    await write('draft')
    const before = spawn.written.length
    assert.deepEqual(await enter(), { gitCursorContextAttached: false })
    assert.deepEqual(spawn.written.slice(before), ['\r'])
  }
  spawn.emitData('\x1b[?2004h')
  await redraw(idle, 'idle')
  await redraw('Thinking (Esc to cancel)', undefined)
  await refused()
  await redraw('● Working esc esc edit prompt', 'working')
  await redraw(idle, 'idle')
  await write('\x1b[A')
  assert.deepEqual(await enter(), { gitCursorContextAttached: false }, 'history recall keeps its native Enter')
  await redraw('● Working esc esc edit prompt', 'working')
  await redraw(idle, 'idle')
  await write('fresh question after history recall')
  assert.deepEqual(await enter(), { gitCursorContextAttached: true })
  await waitFor(() => spawn.written.at(-1), value => value === '\r', 'fresh prompt submitted')
  await redraw('● Working esc esc edit prompt', 'working')
  await redraw(idle, 'idle')
  spawn.emitData('\x1b[?2004l')
  await refused()
  spawn.emitData('\x1b[?2004h')
  await redraw('● Working esc esc edit prompt', 'working')
  await redraw(idle, 'idle')
  await write('/model')
  assert.deepEqual(await enter(), { gitCursorContextAttached: false })
  await redraw('Enter to select · Esc to cancel', undefined)
  await refused()
  await write('\x03')
  await redraw('● Working esc esc edit prompt', 'working')
  h.updateSession(id, 'approval')
  await write('y')
  await redraw(idle, 'idle')
  await write('question after approval')
  assert.deepEqual(await enter(), { gitCursorContextAttached: true })
  assert.equal(spawn.written.at(-1), '\x1b[200~\n\nGit context\x1b[201~')
  await write('held keys')
  h.updateSessionId(id, FORK)
  await pause(400)
  assert.equal(spawn.written.at(-1), '\x1b[200~\n\nGit context\x1b[201~', 'no Enter or replay to another recipient')
}))

test('a process restart during a Git context paste cannot submit or replay input into the replacement process', async () => fixture(async (harness, directory) => {
  const { profile } = configure(harness, directory)
  profile.defaultResumeMode = 'new'
  const opened = await harness.createMain()
  const id = opened.activeTabId!
  const old = harness.spawns[0]!
  old.emitData('\x1b[?2004h <- open sidebar\r\n')
  await harness.request('desktop:write-tab', id, 'why is this needed?')
  await harness.request('desktop:write-tab', id, '\r', 'Git panel cursor context')
  await harness.request('desktop:write-tab', id, 'queued input')
  // The restart's setup outlasts the paste's 300 ms wait for its Enter, as on a slow machine; the old process still runs.
  let setUp!: () => void
  harness.blockSpawnPlan(new Promise<void>(resolve => { setUp = resolve }))
  const restarted = harness.request('desktop:restart-tab', id)
  await pause(400)
  setUp()
  await restarted
  await pause(400)
  assert.equal(old.written.length, 2, 'the old process received only the draft and paste')
  assert.deepEqual(harness.spawns[1]?.written, [], 'no old Enter or queued keys reach the replacement')
}))
