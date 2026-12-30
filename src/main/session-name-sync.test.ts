import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { PromptDraft, nameSyncAction, parseWorkspaceName, readCopilotSessionName, renameCommand, type TitleInput } from './session-name-sync.js'

const yaml = (name: string, userNamed = false): string =>
  `id: 11111111-1111-4111-8111-111111111111\ncwd: D:\\work\nname: ${name}\nuser_named: ${userNamed}\nsummary_count: 0\n`

test('cursor context attaches only to an ordinary draft with a known insertion point', () => {
  const draft = new PromptDraft()
  assert.equal(draft.canAttachContext, false)
  for (const char of 'why is this code needed?') draft.note(char)
  assert.equal(draft.canAttachContext, true)
  draft.note('\x1b[<0;4;8M')
  assert.equal(draft.canAttachContext, true, 'terminal mouse reports do not edit the prompt')
  draft.note('\x7f')
  draft.note('?')
  assert.equal(draft.canAttachContext, true)
  draft.note('\r')
  assert.equal(draft.canAttachContext, false)
  for (const command of ['/help', '  /rename name', '!git status', ' \t']) {
    draft.note(command)
    assert.equal(draft.canAttachContext, false, command)
    draft.note('\x03')
  }
  draft.note('\x1b[200~why is this\nneeded?\x1b[201~')
  assert.equal(draft.canAttachContext, true, 'multiline paste is a draft, not a submission')
  draft.note('\x1b\r')
  draft.note('explain')
  assert.equal(draft.canAttachContext, true, 'Alt+Enter continues the question')
  draft.note('\x1b[D')
  assert.equal(draft.canAttachContext, false, 'do not insert into the middle of an edited draft')
  draft.note('\r')
  draft.note('fresh question')
  assert.equal(draft.canAttachContext, true)
  draft.note('\t')
  assert.equal(draft.canAttachContext, false, 'autocomplete may change the draft')
  const picker = new PromptDraft({ awaitingFirstEnter: true })
  picker.note('search text')
  assert.equal(picker.canAttachContext, false)
  picker.note('\r')
  picker.note('question')
  assert.equal(picker.canAttachContext, true)
})

test('the name is read from Copilot\'s workspace.yaml in the forms Copilot writes', () => {
  assert.deepEqual(parseWorkspaceName(yaml('Say hello please')), { name: 'Say hello please', userNamed: false })
  assert.deepEqual(parseWorkspaceName(yaml('copilot-cli-desktop', true)), { name: 'copilot-cli-desktop', userNamed: true })
  assert.deepEqual(parseWorkspaceName(yaml("'Side: copilot-cli-desktop'", true)), { name: 'Side: copilot-cli-desktop', userNamed: true })
  assert.equal(parseWorkspaceName(yaml("'it''s here'"))?.name, "it's here")
  assert.equal(parseWorkspaceName(yaml('"Fix \\"login\\" race"'))?.name, 'Fix "login" race')
  assert.equal(parseWorkspaceName(yaml('C# notes # trailing comment'))?.name, 'C# notes')
  assert.equal(parseWorkspaceName('id: x\ncwd: D:\\work\n'), null, 'a session Copilot has not named yet')
  assert.equal(parseWorkspaceName(yaml('')), null)
  assert.equal(parseWorkspaceName(yaml('|')), null)
  assert.equal(parseWorkspaceName('summary:\n  name: nested\n'), null, 'only the top-level field counts')
})

test('a session\'s name is read again only when its file changes', async () => {
  const root = await mkdtemp(join(tmpdir(), 'name-sync-'))
  try {
    const id = '22222222-2222-4222-8222-222222222222'
    assert.deepEqual(await readCopilotSessionName(root, id), { mtimeMs: 0, value: null })
    assert.deepEqual(await readCopilotSessionName(root, '../escape'), { mtimeMs: 0, value: null })
    await mkdir(join(root, id))
    const file = join(root, id, 'workspace.yaml')
    await writeFile(file, yaml('First'))
    await utimes(file, 1000, 1000)
    const first = await readCopilotSessionName(root, id)
    assert.equal(first.value?.name, 'First')
    await writeFile(file, yaml('Second'))
    await utimes(file, 1000, 1000)
    assert.equal((await readCopilotSessionName(root, id, first)).value?.name, 'First', 'same mtime: the known value is kept')
    await utimes(file, 2000, 2000)
    assert.equal((await readCopilotSessionName(root, id, first)).value?.name, 'Second')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('the name tracker records only known submitted rename targets', () => {
  const edits: TitleInput[] = []
  const draft = new PromptDraft({}, input => edits.push(input))
  for (const key of ['/rename Earlier  title', '\r', '/rename Cancelled', '\x03', '/rename Known', '\x1b[D', '\x1b[C', '\r',
    '/rename Unknown', '\x1b[D', 'x', '\r', '/rename Recalled', '\x1b[D', '\x1b[A', '\r', '/rename Combined\x1b[D\r', '/resume', '\r', '\x1b', '/resume other', '\r']) draft.note(key)
  assert.deepEqual(edits, [
    { kind: 'rename', name: 'Earlier title' }, { kind: 'rename', name: 'Known' },
    { kind: 'uncertain' }, { kind: 'uncertain' }, { kind: 'rename', name: 'Combined' }, { kind: 'panel' }, { kind: 'switch' },
  ])
})

test('only arrows and Enter under session picker hints preserve a queued title', () => {
  for (const [arrows, enter] of [[true, true], [false, true], [true, false], [false, false]] as const) {
    const edits: TitleInput[] = []
    const draft = new PromptDraft({}, input => edits.push(input))
    draft.note('/session')
    draft.note('\r')
    draft.note('\x1b[B', 1000, arrows)
    draft.note('\x1b[A', 1001, arrows)
    draft.note('\r', 1002, enter)
    draft.noteSessionPanelOutput('open sidebar')
    assert.deepEqual(edits.map(edit => edit.kind), arrows && enter ? ['panel'] : ['panel', 'uncertain'])
    assert.equal(draft.sessionSelectionOutput, arrows && enter ? 'open sidebar' : undefined)
    draft.note('\x1b[A', 2000, true)
    draft.note('\r', 2001, false)
    assert.equal(edits.at(-1)?.kind, 'uncertain')
  }
})

test('only an uncertain command delays a history rename, including recall and completion', () => {
  for (const keys of [['/rename Bea', '\x1b[D', 't'], ['/ren', '\t', 'Beta'], ['/rename Beta', '\x01', 'text'], ['\x1b[A']]) {
    const draft = new PromptDraft({}, () => {})
    for (const key of keys) draft.note(key, 1000)
    draft.note('\r', 1050)
    assert.equal(draft.historyTitleDelayMs(1050), 2_000)
    assert.equal(draft.historyTitleDelayMs(3049), 1)
    assert.equal(draft.canNameFromHistory(3049), false)
    assert.equal(draft.canNameFromHistory(3050), true)
  }
  const known = new PromptDraft({}, () => {})
  for (const key of ['/rename Beta', '\x1b[D', '\r', '/session', '\r', '\x1b']) known.note(key, 1000)
  assert.equal(known.canNameFromHistory(1001), true)
})

test('the rename command is one bounded line', () => {
  assert.equal(renameCommand('Fix login'), '/rename Fix login')
  assert.equal(renameCommand('  two\nlines\r\x1b[31m  '), '/rename two lines [31m')
  assert.equal(renameCommand('x'.repeat(300)), `/rename ${'x'.repeat(120)}`)
  assert.equal(renameCommand(' \n '), null)
})

test('the terminal\'s answers to the CLI\'s queries are not typing, so a session nobody typed in stays empty', () => {
  const draft = new PromptDraft()
  // As seen when a restored session's terminal attaches: focus, the 16-colour palette, then focus out.
  draft.note('\x1b[I', 1000)
  for (let index = 0; index < 16; index++) draft.note(`\x1b]4;${index};rgb:2e2e/3434/3636\x1b\\`, 1000 + index)
  draft.note('\x1b]11;rgb:0000/0000/0000\x07\x1b[24;80R\x1b[?1;2c\x1b[>0;276;0c\x1b[?2004;1$y\x1b[0n\x1b[O', 1100)
  assert.equal(draft.empty, true)
  assert.equal(draft.quiet(2_000), true, 'no key was pressed: the replies did not reset the quiet time')
  draft.note('\x1b[A', 2000)
  assert.equal(draft.empty, false, 'a key that recalls history still counts')
})

test('the prompt counts as empty only after Enter or Ctrl+C, and mouse or focus reports change nothing', () => {
  const draft = new PromptDraft()
  assert.equal(draft.empty, true, 'a new session starts with an empty prompt')
  draft.note('hello', 1000)
  assert.equal(draft.empty, false)
  draft.note('\x1b[<0;10;5M\x1b[<0;10;5m\x1b[I', 1100)
  assert.equal(draft.empty, false, 'clicks do not clear a draft')
  assert.equal(draft.quiet(2999), false, 'the last typed key counts, not the click')
  draft.note('\r', 1200)
  assert.equal(draft.empty, true)
  draft.note('\x1b[A', 1300)
  assert.equal(draft.empty, false, 'history recall puts text in the box')
  draft.note('\x03', 1400)
  assert.equal(draft.empty, true)
  draft.note('first line\x1b\r', 1500)
  assert.equal(draft.empty, false, 'Alt+Enter adds a line')
  draft.note('\x1b[200~pasted\r\x1b[201~', 1600)
  assert.equal(draft.empty, false)
  assert.equal(draft.quiet(3500), false)
  assert.equal(draft.quiet(3600), true)
  const picker = new PromptDraft({ awaitingFirstEnter: true })
  assert.equal(picker.empty, false, 'nothing is typed while the resume picker may be showing')
  picker.note('\r', 1000)
  assert.equal(picker.empty, true)
})

test('keys that add nothing leave the prompt empty, and text typed then deleted is gone', () => {
  for (const key of ['\x1b', '\x1b[C', '\x1b[D', '\x1b[H', '\x1b[F', '\x1b[5~', '\x1b[6~', '\x1bOD', '\x1b[1;5D']) {
    const draft = new PromptDraft()
    draft.note(key, 1000)
    assert.equal(draft.empty, true, JSON.stringify(key))
    assert.equal(draft.quiet(1500), false, 'it still counts as the person being at the keyboard')
  }
  const deleted = new PromptDraft()
  deleted.note('a', 1000); deleted.note('b', 1001); deleted.note('c', 1002)
  assert.equal(deleted.empty, false)
  deleted.note('\x7f', 1003); deleted.note('\x7f', 1004)
  assert.equal(deleted.empty, false, 'one character is still there')
  deleted.note('\x7f', 1005)
  assert.equal(deleted.empty, true)
  const pasted = new PromptDraft()
  pasted.note('\x1b[200~pasted\x1b[201~', 1000)
  assert.equal(pasted.typed, true)
})

test('a paste or Ctrl+U never proves the box empty, so what is left of a draft is not submitted with an automatic message', () => {
  const lines = new PromptDraft()
  lines.note('\x1b[200~KEEP THIS LINE\nremove this line\x1b[201~', 1000)
  lines.note('\x15', 1001)
  assert.equal(lines.typed, true, 'Ctrl+U clears only the line the caret is on')
  for (let index = 0; index < 500; index++) lines.note('\x7f', 1002)
  assert.equal(lines.typed, true, 'a pasted length is not followed, whatever is deleted after it')

  const wrapped = new PromptDraft()
  wrapped.note('a long line of typed words that may wrap on screen', 1000)
  wrapped.note('\x15', 1001)
  assert.equal(wrapped.typed, true, 'it may clear only what shows on one row')
  for (let index = 0; index < 500; index++) wrapped.note('\x7f', 1002)
  assert.equal(wrapped.typed, true)

  const onlyPaste = new PromptDraft()
  onlyPaste.note('\x1b[200~one line\x1b[201~', 1000)
  for (let index = 0; index < 500; index++) onlyPaste.note('\x7f', 1001)
  assert.equal(onlyPaste.typed, true)
  onlyPaste.note('\x03', 1002)
  assert.equal(onlyPaste.empty, true, 'Ctrl+C clears the whole box')

  const sent = new PromptDraft()
  sent.note('\x1b[200~the desktop\'s own message\x1b[201~', 1000)
  sent.note('\r', 1300)
  assert.equal(sent.empty, true, 'Enter submits it, so a typed delivery leaves the box empty')
})

test('what may hold the person\'s own words is never taken for empty, and only a recalled prompt can be cleared for them', () => {
  const recalled = new PromptDraft()
  recalled.note('\x1b[A', 1000)
  assert.deepEqual([recalled.empty, recalled.recalled, recalled.typed], [false, true, false])
  recalled.note('\x1b[B', 1001)
  assert.equal(recalled.recalled, true, 'Down may still show a recalled prompt')
  recalled.note('!', 1002)
  assert.deepEqual([recalled.empty, recalled.recalled, recalled.typed], [false, false, true], 'editing it makes it their own')
  recalled.note('\x7f', 1003)
  assert.equal(recalled.typed, true, 'its length is not known, so deleting cannot prove it empty')

  const caret = new PromptDraft()
  caret.note('abc', 1000); caret.note('\x1b[D', 1001); caret.note('\x7f', 1002); caret.note('\x7f', 1003); caret.note('\x7f', 1004)
  assert.equal(caret.typed, true, 'after moving the caret, Backspace may have deleted less than it seems')
  const up = new PromptDraft()
  up.note('abc', 1000); up.note('\x1b[A', 1001); up.note('\x7f', 1002); up.note('\x7f', 1003); up.note('\x7f', 1004)
  assert.equal(up.typed, true, 'Up may move within a draft of several lines')
  for (const key of ['\t', '\x17', '\x16', '\x1b[3~', '\x1b[2~', '\x1bv', '\x1b[1;2A']) {
    const unknown = new PromptDraft()
    unknown.note(key, 1000)
    assert.equal(unknown.typed, true, `${JSON.stringify(key)} is not known to add nothing`)
    unknown.note('\x7f', 1001)
    assert.equal(unknown.typed, true, 'and nothing proves it empty but Enter or Ctrl+C')
    unknown.note('\x03', 1002)
    assert.equal(unknown.empty, true)
  }
  const line = new PromptDraft()
  line.note('first\x1b\r', 1000); line.note('\x15', 1001)
  assert.equal(line.typed, true, 'Ctrl+U clears one line of several')
})

test('a tab follows Copilot\'s name until someone names it, and then Copilot is renamed to match', () => {
  const tab = { title: 'project', autoTitle: true, remote: false, lastSessionId: 'id' }
  assert.deepEqual(nameSyncAction(tab, undefined), { kind: 'none' }, 'nothing before the name is read')
  assert.deepEqual(nameSyncAction(tab, null), { kind: 'none' }, 'Copilot names it after the first prompt')
  assert.deepEqual(nameSyncAction(tab, { name: 'Say hello please', userNamed: false }), { kind: 'adopt', title: 'Say hello please' })
  assert.deepEqual(nameSyncAction({ ...tab, title: 'Say hello please' }, { name: 'Say hello please', userNamed: false }), { kind: 'none' })
  const named = { ...tab, autoTitle: false, renamePending: true, title: 'Fix login' }
  assert.deepEqual(nameSyncAction(named, { name: 'Say hello please', userNamed: false }), { kind: 'rename', title: 'Fix login' })
  assert.deepEqual(nameSyncAction(named, null), { kind: 'rename', title: 'Fix login' }, 'a session Copilot has not named yet')
  assert.deepEqual(nameSyncAction(named, { name: 'Fix login', userNamed: true }), { kind: 'confirmed' })
  const spaced = { ...named, title: 'Fix  login' }
  assert.deepEqual(nameSyncAction(spaced, null), { kind: 'rename', title: 'Fix login' })
  for (const userNamed of [false, true]) {
    const stored = { name: 'Fix login', userNamed }
    assert.deepEqual(nameSyncAction(spaced, stored), { kind: 'confirmed' })
    assert.deepEqual(nameSyncAction(spaced, stored, ['Earlier title']), { kind: 'rename', title: 'Fix login' })
    assert.deepEqual(nameSyncAction(spaced, stored, ['Earlier title', 'Fix login']), { kind: 'rename', title: 'Fix login' })
  }
  assert.deepEqual(nameSyncAction({ ...named, remote: true }, null), { kind: 'none' })
  assert.deepEqual(nameSyncAction({ ...named, lastSessionId: null }, null), { kind: 'none' })
  // A tab saved by an older release, or named when it started: nothing is typed into it unasked.
  assert.deepEqual(nameSyncAction({ ...named, renamePending: false }, { name: 'Something else', userNamed: false }), { kind: 'none' })
})

test('after a command an arrow key moves a dialog if one shows, and otherwise may have recalled text that must not be typed over', () => {
  const dialog = new PromptDraft()
  for (const key of '/theme') dialog.note(key, 1000)
  dialog.note('\r', 1001)
  assert.equal(dialog.afterCommand, true)
  dialog.note('\x1b[B', 1002, true)
  assert.deepEqual([dialog.empty, dialog.recalled, dialog.typed], [true, false, false], 'that moved a picker: nothing is in the box, and no Ctrl+C will close it')
  dialog.note('\x1b', 1003)
  assert.equal(dialog.afterCommand, false, 'Esc closes it')
  assert.equal(dialog.empty, true, 'so the waiting message can go in')

  const recalled = new PromptDraft()
  recalled.note('/usage', 1000); recalled.note('\r', 1001)
  recalled.note('\x1b[A', 1002)
  assert.deepEqual([recalled.empty, recalled.recalled, recalled.typed], [false, false, true], 'no dialog shows, so this may be a recalled prompt')
  recalled.note('\x1b', 1003)
  assert.equal(recalled.empty, false, 'Esc is not known to clear the box')
  recalled.note('\x03', 1004)
  assert.equal(recalled.empty, true, 'Ctrl+C is')

  const own = new PromptDraft()
  own.note('/rename a title', 1000); own.note('\r', 1001); own.commandOpensNoDialog()
  assert.equal(own.afterCommand, false, 'the desktop knows its own commands')
  own.note('\x1b[A', 1002)
  assert.equal(own.recalled, true, 'so Up recalls history as usual')

  for (const close of ['\x1b', '\x03', '\r']) {
    const open = new PromptDraft()
    open.note('/model', 1000); open.note('\r', 1001)
    open.note(close, 1002)
    assert.equal(open.afterCommand, false, `${JSON.stringify(close)} leaves the dialog, so the advice on the bar works`)
  }

  const prompt = new PromptDraft()
  for (const key of 'hello') prompt.note(key, 1000)
  prompt.note('\r', 1001)
  assert.equal(prompt.afterCommand, false, 'an ordinary prompt opens no dialog')
  prompt.note('\x1b[A', 1002)
  assert.equal(prompt.recalled, true)
  const caret = new PromptDraft()
  caret.note('/help', 1000); caret.note('\x1b[D', 1001); caret.note('\r', 1002)
  assert.equal(caret.afterCommand, true, 'after the caret moved, what went in is not known')
  const pasted = new PromptDraft()
  pasted.note('\x1b[200~[meeting K7QF · round 1 · from the desktop]\nPlan\x1b[201~', 1000)
  pasted.note('\r', 1300)
  assert.equal(pasted.afterCommand, false, 'a meeting message opens no dialog')
})

test('a recorded prompt clears the command flag only when it is the text of the command that set it (#352)', () => {
  const typed = (draft: PromptDraft, text: string, at = 1000): void => { for (const key of text) draft.note(key, at) }
  const matched = new PromptDraft()
  typed(matched, '/review-meeting plan for 352'); matched.note('\r', 1001)
  matched.promptRecorded('/review-meeting plan for 352\n')
  assert.equal(matched.afterCommand, false, 'the command started a turn, so it opened no dialog')
  matched.note('\x1b[A', 1002)
  assert.equal(matched.recalled, true, 'so Up recalls history as usual')

  const other = new PromptDraft()
  typed(other, '/model'); other.note('\r', 1001)
  other.promptRecorded('/review-meeting plan for 352')
  assert.equal(other.afterCommand, true, 'a newer command keeps its own flag')
  other.promptRecorded('/mod')
  assert.equal(other.afterCommand, true, 'the text must be equal, not a prefix')

  const earlier = new PromptDraft()
  typed(earlier, '/a'); earlier.note('\r', 1001); earlier.note('\x1b', 1002)
  typed(earlier, '/b', 1003); earlier.note('\r', 1004)
  earlier.promptRecorded('/a')
  assert.equal(earlier.afterCommand, true, 'an earlier command\'s record cannot clear the flag of the command after it')

  const caret = new PromptDraft()
  typed(caret, '/help'); caret.note('\x1b[D', 1001); caret.note('\r', 1002)
  caret.promptRecorded('/help')
  assert.equal(caret.afterCommand, true, 'after the caret moved, what went in is not known')
  const tab = new PromptDraft()
  typed(tab, '/rev'); tab.note('\t', 1001); tab.note('\r', 1002)
  tab.promptRecorded('/rev')
  assert.equal(tab.afterCommand, true, 'after Tab completion, what went in is not known')
  const cancelled = new PromptDraft()
  typed(cancelled, '/model'); cancelled.note('\r', 1001); cancelled.note('\x03', 1002)
  cancelled.promptRecorded('/model')
  assert.equal(cancelled.afterCommand, false)
  assert.equal(cancelled.empty, true, 'Ctrl+C left nothing to clear')

  const chunk = new PromptDraft()
  chunk.note('/review-meeting x\r', 1000)
  chunk.promptRecorded('/review-meeting x')
  assert.equal(chunk.afterCommand, false, 'a command and its Enter in one chunk')
  const deleted = new PromptDraft()
  deleted.note('/models\x7f\r', 1000)
  deleted.promptRecorded('/models\x7f')
  deleted.promptRecorded('/model')
  assert.equal(deleted.afterCommand, true, 'a chunk with a control key in it is not followed')

  const empty = new PromptDraft()
  empty.note('/x', 1000); empty.note('\x1b[D', 1001)
  empty.note('\r', 1002)
  empty.promptRecorded('')
  assert.equal(empty.afterCommand, true, 'unknown text matches nothing, not even an empty record')
})

test('an Up taken as a dialog\'s while a command was pending counts as unknown text once the command proves it opened none (#352)', () => {
  const proved = new PromptDraft()
  proved.note('/review-meeting plan', 1000); proved.note('\r', 1001)
  proved.note('\x1b[A', 1002, true)
  assert.equal(proved.empty, true)
  proved.promptRecorded('/review-meeting plan')
  assert.equal(proved.afterCommand, false)
  assert.deepEqual([proved.empty, proved.recalled, proved.typed], [false, false, true], 'it may have recalled a prompt: never cleared with Ctrl+C on a guess')

  const escaped = new PromptDraft()
  escaped.note('/review-meeting plan', 1000); escaped.note('\r', 1001)
  escaped.note('\x1b[A', 1002, true); escaped.note('\x1b', 1003)
  escaped.promptRecorded('/review-meeting plan')
  assert.equal(escaped.empty, true, 'Esc closed what the person took for a dialog, and promotes nothing')

  const own = new PromptDraft()
  own.note('/rename a title', 1000); own.note('\r', 1001)
  own.note('\x1b[A', 1002, true); own.commandOpensNoDialog()
  assert.equal(own.empty, true, 'the desktop\'s own commands keep their behaviour')
})

test('keys sent with their Enter in one chunk leave the next prompt tracked (#352)', () => {
  const draft = new PromptDraft()
  draft.note('first\r', 1000)
  for (const key of 'second') draft.note(key, 1001)
  assert.equal(draft.canAttachContext, true)
  const cancelled = new PromptDraft()
  cancelled.note('first\x03', 1000)
  for (const key of 'second') cancelled.note(key, 1001)
  assert.equal(cancelled.canAttachContext, true)
  const left = new PromptDraft()
  left.note('\x1b[D', 1000)
  for (const key of 'second') left.note(key, 1001)
  assert.equal(left.canAttachContext, false, 'a caret key still leaves the prompt untracked')
})

test('a record belongs to the oldest unrecorded submission with its text, so the same command sent again keeps its flag (#352)', () => {
  const twice = new PromptDraft()
  twice.note('/review-meeting plan', 1000); twice.note('\r', 1001)
  twice.note('/review-meeting plan', 1002); twice.note('\r', 1003)
  twice.promptRecorded('/review-meeting plan')
  assert.equal(twice.afterCommand, true, 'that record is the first one\'s: the second may have opened a dialog')
  twice.promptRecorded('/review-meeting plan')
  assert.equal(twice.afterCommand, false, 'its own record proves the second')

  const between = new PromptDraft()
  for (const text of ['/a', 'hello', '/a']) { between.note(text, 1000); between.note('\r', 1001) }
  between.promptRecorded('/a')
  assert.equal(between.afterCommand, true)
  between.promptRecorded('hello')
  assert.equal(between.afterCommand, true, 'the last /a is still not recorded')
  between.promptRecorded('/a')
  assert.equal(between.afterCommand, false)

  const skipped = new PromptDraft()
  skipped.note('/model', 1000); skipped.note('\r', 1001); skipped.note('\r', 1002) // Enter chose in its picker.
  skipped.note('/review-meeting plan', 1003); skipped.note('\r', 1004)
  skipped.promptRecorded('/review-meeting plan')
  assert.equal(skipped.afterCommand, false, 'a command that got no record does not hold back the ones after it')
  skipped.note('/review-meeting plan', 1005); skipped.note('\r', 1006)
  skipped.promptRecorded('/model')
  assert.equal(skipped.afterCommand, true, 'a recorded submission is not matched again')
})

test('a submission whose text is not known may own any record, and an Enter that chooses in a picker sends no prompt (#352)', () => {
  const edited = new PromptDraft()
  edited.note('/review-meeting plan', 1000); edited.note('\x1b[D', 1001); edited.note('\x1b[C', 1002); edited.note('\r', 1003)
  edited.note('/review-meeting plan', 1004); edited.note('\r', 1005)
  edited.promptRecorded('/review-meeting plan')
  assert.equal(edited.afterCommand, true, 'that record may be the first one\'s, whose text the desktop lost')
  edited.promptRecorded('/review-meeting plan')
  assert.equal(edited.afterCommand, false)

  const resumed = new PromptDraft()
  resumed.note('/resume', 1000); resumed.note('\r', 1001)
  resumed.note('\x1b[B', 1002, true); resumed.note('\r', 1003, true)
  resumed.note('/review-meeting plan', 1004); resumed.note('\r', 1005)
  resumed.promptRecorded('/review-meeting plan')
  assert.equal(resumed.afterCommand, false, 'the Enter that chose in /resume\'s picker owns no record')

  const picker = new PromptDraft({ awaitingFirstEnter: true })
  picker.note('\x1b[B', 1000); picker.note('\r', 1001)
  picker.note('/review-meeting plan', 1002); picker.note('\r', 1003)
  picker.promptRecorded('/review-meeting plan')
  assert.equal(picker.afterCommand, false, 'nor does the one that chose on the session picker')

  const empty = new PromptDraft()
  empty.note('/review-meeting plan', 1000); empty.note('\r', 1001); empty.note('\r', 1002)
  empty.note('/review-meeting plan', 1003); empty.note('\r', 1004)
  empty.promptRecorded('/review-meeting plan')
  assert.equal(empty.afterCommand, true, 'an Enter on an empty box sends nothing, and the first command still owns the record')
})

test('an Enter that answers an approval owns no record, and a command of unknown text is never dropped on hints alone (#352)', () => {
  const approved = new PromptDraft()
  approved.note('fix tests', 1000); approved.note('\r', 1001); approved.promptRecorded('fix tests')
  approved.suppressContext(); approved.note('\r', 1002)
  approved.note('/resume', 1003); approved.note('\r', 1004)
  approved.note('\x1b[B', 1005, true); approved.note('\r', 1006, true)
  approved.note('/review-meeting join meeting ABCD', 1007); approved.note('\r', 1008)
  approved.promptRecorded('/review-meeting join meeting ABCD')
  assert.equal(approved.afterCommand, false, 'the approval\'s Enter sent no prompt')

  const unknown = new PromptDraft()
  unknown.note('/mod', 1000); unknown.note('\x1b[D', 1001); unknown.note('\r', 1002)
  unknown.note('\r', 1003, true)
  unknown.note('/review-meeting plan', 1004); unknown.note('\r', 1005)
  unknown.promptRecorded('/review-meeting plan')
  assert.equal(unknown.afterCommand, true, 'the hints may be stale, and that record may be the first command\'s')

  const moved = new PromptDraft()
  moved.note('\x1b[C', 1000); moved.note('\r', 1001)
  moved.note('/review-meeting plan', 1002); moved.note('\r', 1003)
  moved.promptRecorded('/review-meeting plan')
  assert.equal(moved.afterCommand, false, 'Right and Enter on an empty box sent nothing')
})

test('a command typed where stale hints show still counts as sent, so the one before it cannot prove it (#352)', () => {
  const newer = new PromptDraft()
  newer.note('/review-meeting join meeting ABCD', 1000); newer.note('\r', 1001)
  newer.note('/model', 1002, true); newer.note('\r', 1003, true)
  newer.promptRecorded('/review-meeting join meeting ABCD')
  assert.equal(newer.afterCommand, true, '/model may have opened its picker')

  const resumed = new PromptDraft()
  resumed.note('/resume', 1000); resumed.note('\r', 1001)
  resumed.note('\x1b[B', 1002, true); resumed.note('\r', 1003, true)
  resumed.note('/review-meeting plan', 1004, true); resumed.note('\r', 1005, true)
  resumed.promptRecorded('/review-meeting plan')
  assert.equal(resumed.afterCommand, false, 'typed under the picker\'s old hints, the command still owns its record')
})

test('under stale hints only an Enter after nothing but moves through a dialog is a choice there: anything else typed counts as sent (#352)', () => {
  const join = '/review-meeting join meeting ABCD'
  const cases: Array<[string, (draft: PromptDraft) => void]> = [
    ['a command and its Enter in one chunk', d => { d.note('/model\r', 1002, true) }],
    ['a command finished with Tab', d => { d.note('/mo', 1002, true); d.note('\t', 1003, true); d.note('\r', 1004, true) }],
    ['a command after a caret move', d => { d.note('/model', 1002, true); d.note('\x1b[D', 1003, true); d.note('\x1b[C', 1004, true); d.note('\r', 1005, true) }],
    ['a prompt recalled with Up', d => { d.note('\x1b[A', 1002, true); d.note('\r', 1003, true) }],
  ]
  for (const [label, newer] of cases) {
    const draft = new PromptDraft()
    draft.note(join, 1000); draft.note('\r', 1001)
    newer(draft)
    draft.promptRecorded(join)
    assert.equal(draft.afterCommand, true, `${label}: the join's record does not prove it`)
  }
})

test('an empty Enter under stale hints drops nothing, so a repeat of a caret-edited command keeps its flag (#352)', () => {
  const join = '/review-meeting join meeting ABCD'
  const draft = new PromptDraft()
  draft.note(join, 1000); draft.note('\x1b[D', 1001); draft.note('\x1b[C', 1002); draft.note('\r', 1003)
  draft.note('\r', 1004, true)
  draft.note(join, 1005); draft.note('\r', 1006)
  draft.promptRecorded(join)
  assert.equal(draft.afterCommand, true, 'that record is the first join\'s, which started a turn')
  draft.promptRecorded(join)
  assert.equal(draft.afterCommand, false)
})

test('an Enter after an Up taken as a dialog\'s counts as sent once the hints are gone, so its record cannot prove a repeat (#352)', () => {
  const join = '/review-meeting join meeting ABCD'
  const draft = new PromptDraft()
  draft.note('/other', 1000); draft.note('\r', 1001)
  draft.note('\x1b[A', 1002, true)
  // The footer was drawn again before Enter: the Up may have recalled the join.
  draft.note('\r', 1003, false)
  draft.note(join, 1004); draft.note('\r', 1005)
  draft.promptRecorded(join)
  assert.equal(draft.afterCommand, true, 'that record may be the recalled join\'s')
  draft.promptRecorded(join)
  assert.equal(draft.afterCommand, false)
})

test('an Up under hints keeps its Enter counted even while the hints stay, and Esc ends an approval\'s answer (#352)', () => {
  const join = '/review-meeting join meeting ABCD'
  const stayed = new PromptDraft()
  stayed.note('/other', 1000); stayed.note('\r', 1001)
  stayed.note('\x1b[A', 1002, true); stayed.note('\r', 1003, true)
  stayed.note(join, 1004); stayed.note('\r', 1005)
  stayed.promptRecorded(join)
  assert.equal(stayed.afterCommand, true, 'the Up may have recalled the join, which that Enter sent')

  const down = new PromptDraft()
  down.note('/resume', 1000); down.note('\r', 1001)
  down.note('\x1b[A', 1002, true); down.note('\x1b[B\x1b[B', 1003, true); down.note('\r', 1004, true)
  down.note(join, 1005); down.note('\r', 1006)
  down.promptRecorded(join)
  assert.equal(down.afterCommand, false, 'back down to an empty box, the Enter only chose in the picker')

  const dismissed = new PromptDraft()
  dismissed.suppressContext(); dismissed.note('\x1b', 1000)
  dismissed.note(join, 1001); dismissed.note('\r', 1002)
  dismissed.note(join, 1003); dismissed.note('\r', 1004)
  dismissed.promptRecorded(join)
  assert.equal(dismissed.afterCommand, true, 'Esc dismissed the approval, so the first join was sent and owns that record')
  dismissed.promptRecorded(join)
  assert.equal(dismissed.afterCommand, false)
})

test('once an unanswered approval is gone, a command typed in the empty box is followed again (#352)', () => {
  const join = '/review-meeting join meeting ABCD'
  for (const end of ['Esc', 'idle']) {
    const draft = new PromptDraft()
    draft.suppressContext()
    if (end === 'Esc') draft.note('\x1b', 1000); else draft.approvalEnded()
    draft.note(join, 1001); draft.note('\r', 1002)
    draft.promptRecorded(join)
    assert.equal(draft.afterCommand, false, `after ${end}, the join's own record proves it`)
  }
})

test('moving through an approval leaves the prompt box as it was (#352)', () => {
  const join = '/review-meeting join meeting ABCD'
  for (const end of ['Esc', 'idle']) {
    const draft = new PromptDraft()
    draft.suppressContext()
    draft.note('\x1b[A', 1000); draft.note('\x1b[B', 1001)
    assert.equal(draft.empty, true, 'the keys moved the approval, and would have come back to an empty box in the history')
    if (end === 'Esc') draft.note('\x1b', 1002); else draft.approvalEnded()
    draft.note(join, 1003); draft.note('\r', 1004)
    draft.promptRecorded(join)
    assert.equal(draft.afterCommand, false, `after ${end}, the join's own record proves it`)
  }
})

test('past the cap of unrecorded submissions, a late record of a dropped one cannot prove a newer one (#352)', () => {
  const join = '/review-meeting join meeting ABCD'
  for (const between of [30, 31, 40]) {
    const draft = new PromptDraft()
    draft.note(join, 1000); draft.note('\r', 1001)
    for (let index = 0; index < between; index++) { draft.note('/add-dir .', 1002); draft.note('\r', 1003) }
    draft.note(join, 1004); draft.note('\r', 1005)
    draft.promptRecorded(join)
    assert.equal(draft.afterCommand, true, `${between} submissions between: that record may be the first join's`)
  }
})

test('each submission dropped at the cap takes one late record, so two of them cannot prove the newest (#352)', () => {
  const join = '/review-meeting join meeting ABCD'
  for (const between of [30, 31, 40]) {
    const draft = new PromptDraft()
    draft.note(join, 1000); draft.note('\r', 1001); draft.note(join, 1002); draft.note('\r', 1003)
    for (let index = 0; index < between; index++) { draft.note('/add-dir .', 1004); draft.note('\r', 1005) }
    draft.note(join, 1006); draft.note('\r', 1007)
    draft.promptRecorded(join); draft.promptRecorded(join)
    assert.equal(draft.afterCommand, true, `${between} between: both late records are the first two joins'`)
  }
})

test('an ordinary prompt and a join dropped at the cap both take their late records ahead of the newest join (#352)', () => {
  const join = '/review-meeting join meeting ABCD'
  const draft = new PromptDraft()
  draft.note('hello', 1000); draft.note('\r', 1001); draft.note(join, 1002); draft.note('\r', 1003)
  for (let index = 0; index < 30; index++) { draft.note('/add-dir .', 1004); draft.note('\r', 1005) }
  draft.note(join, 1006); draft.note('\r', 1007)
  draft.promptRecorded('hello'); draft.promptRecorded(join)
  assert.equal(draft.afterCommand, true, 'both records belong to submissions the cap dropped')
})

test('an Up taken as a recall before hints appear keeps its Enter counted once they do (#352)', () => {
  const join = '/review-meeting join meeting ABCD'
  const draft = new PromptDraft()
  draft.note('/other', 1000); draft.note('\r', 1001)
  // No hints yet: Up may have recalled the join.
  draft.note('\x1b[A', 1002, false)
  // Stale hints show by the time Enter goes in.
  draft.note('\r', 1003, true)
  draft.note(join, 1004); draft.note('\r', 1005)
  draft.promptRecorded(join)
  assert.equal(draft.afterCommand, true, 'that record may be the recalled join\'s')
})

test('only a bare Enter answers an approval read from the screen: a command typed there counts as sent (#352)', () => {
  const join = '/review-meeting join meeting ABCD'
  const falsePositive = new PromptDraft()
  falsePositive.suppressContext()
  falsePositive.note(join, 1000); falsePositive.note('\r', 1001)
  falsePositive.note(join, 1002); falsePositive.note('\r', 1003)
  falsePositive.promptRecorded(join)
  assert.equal(falsePositive.afterCommand, true, 'the badge may have been ordinary output, and the first join sent')

  const answered = new PromptDraft()
  answered.suppressContext()
  answered.note('\x1b[B', 1000); answered.note('\r', 1001)
  answered.note(join, 1002); answered.note('\r', 1003)
  answered.promptRecorded(join)
  assert.equal(answered.afterCommand, false, 'Down and Enter answered the approval, and the join owns its record')
})

test('under an approval read from the screen, Up then Enter may have sent a recalled prompt (#352)', () => {
  const join = '/review-meeting join meeting ABCD'
  const recalled = new PromptDraft()
  recalled.note(join, 1000); recalled.note('\r', 1001); recalled.promptRecorded(join)
  recalled.suppressContext()
  recalled.note('\x1b[A', 1002); recalled.note('\r', 1003)
  recalled.note(join, 1004); recalled.note('\r', 1005)
  recalled.promptRecorded(join)
  assert.equal(recalled.afterCommand, true, 'that record may be the recalled join\'s')

  for (const keys of [['\x1b[B'], ['\x1b[A', '\x1b[B']]) {
    const answered = new PromptDraft()
    answered.suppressContext()
    for (const key of keys) answered.note(key, 1000)
    answered.note('\r', 1001)
    answered.note(join, 1002); answered.note('\r', 1003)
    answered.promptRecorded(join)
    assert.equal(answered.afterCommand, false, `${JSON.stringify(keys)} and Enter answered the approval`)
  }
})
