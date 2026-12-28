import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

// Also serialized into the Linux loopback provider. Only a fixed fixture reply and validated IDs enter the shell.
export function diffQuestionReply(request) {
  const messages = request.messages ?? []
  const index = messages.findLastIndex(m => m.role === 'user')
  const content = JSON.stringify(messages[index]?.content ?? '')
  const key = content.match(/ask-(?:add|del|context|follow|note|again|next)/g)?.at(-1)
  if (!key && content.includes('Prepare the fixture conversation')) return { role: 'assistant', content: 'Fixture prepared.' }
  if (!key) return
  const done = (text) => ({ role: 'assistant', content: text })
  if (messages.slice(index + 1).some(m => m.role === 'tool')) return done('Finished ' + key)
  const ids = content.match(/reply (n-[0-9a-f]{8,16} q-[0-9a-f]{8,16})\b/)?.[1]
  const note = key === 'ask-note' || key === 'ask-again' || key === 'ask-next'
  const [line, quote] = key === 'ask-del' ? ['old line 2', '-return counter']
    : key === 'ask-context' || note ? ['line 1', 'Upper'] : ['line 2', '+return counter + 42']
  if (!ids || !content.includes(line + ' of ') || !content.includes(quote) ||
    !content.includes('COPILOT_DESKTOP_GIT_NOTES_HELPER') || (note && !content.includes('Fixture AI note')) ||
    (key === 'ask-again' && !content.includes('answer-ask-note')) ||
    (key === 'ask-next' && !content.includes('answer-ask-again')) ||
    (key === 'ask-follow' && !content.includes('answer-ask-add'))) {
    return done('Missing question context for ' + key)
  }
  const windows = process.platform === 'win32'
  const name = windows ? 'powershell' : 'bash'
  const command = windows
    ? `'answer-${key}' | powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:COPILOT_DESKTOP_GIT_NOTES_HELPER" reply ${ids}`
    : `echo 'answer-${key}' | sh "$COPILOT_DESKTOP_GIT_NOTES_HELPER" reply ${ids}`
  return { role: 'assistant', content: null, tool_calls: [{ id: 'call_' + key, type: 'function',
    function: { name, arguments: JSON.stringify({ command, description: 'Reply to the test question in the Git panel' }) } }] }
}

/** Real renderer, PTY, Copilot and reply helper. The only model is the loopback fixture above. */
export async function checkDiffQuestions(win, tabId, beforeFollowUp) {
  const ui = code => win.webContents.executeJavaScript(code)
  const wait = async (code, label, timeout = 60_000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await delay(100)) {
      if (await ui(code)) return
    }
    const panel = await ui('document.querySelector(".git-diff-area")?.innerText')
    const reason = await ui('document.querySelector(".git-diff-note-actions button:disabled")?.title')
    const terminal = await ui(`window.copilotDesktop.getTabBacklog(${JSON.stringify(tabId)})`)
    const tail = terminal.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').slice(-650)
    throw Error('Timed out waiting for ' + label + (reason ? ' (' + reason + ')' : '') + '\n' + panel + '\nFixture terminal end: ' + tail)
  }
  const find = selector => `document.querySelector(${JSON.stringify(selector)})`
  const click = async selector => {
    await wait('!!' + find(selector), selector)
    await ui(find(selector) + '.click()')
  }
  const { managedTabs } = await import('../dist/src/main/main-state.js')
  const { gitNotesReadiness, gitDiffNotes } = await import('../dist/src/main/main-git-notes.js')
  const { notesRequestBlocker } = await import('../dist/src/main/session-task.js')
  await wait(`window.copilotDesktop.getTabBacklog(${JSON.stringify(tabId)}).then(text => text.includes('commands'))`, 'initial Copilot prompt', 90_000)
  const session = managedTabs.get(tabId).session
  const { MEETING_SETTLE_MS, sessionLastOutputAt } = await import('../dist/src/main/main-meeting-delivery.js')
  const read = gitNotesReadiness(tabId, session, () => true, 'inline')
  const waitForIdle = async (afterSlash = false) => {
    for (const end = Date.now() + 60_000; Date.now() < end; await delay(200)) {
      if (afterSlash) {
        // Wait for the real prompt and any receipt check. Only the click can verify the conversation.
        if (session.status === 'running' && session.idleCopilotPrompt === 'empty' && read().draftQuiet
          && Date.now() - sessionLastOutputAt.get(tabId) >= MEETING_SETTLE_MS) return
        continue
      }
      // Only the UI action itself may retire a stale host badge. Never clear it by polling the submission code here.
      if (session.status === 'approval-needed') {
        if (session.activity === 'idle' && session.composer?.state === 'empty' && !session.copilotApprovalOutsidePrompt
          && !session.copilotApprovalVisible && Date.now() - sessionLastOutputAt.get(tabId) >= MEETING_SETTLE_MS) return
      } else if (!notesRequestBlocker(read())) return
    }
    const state = read()
    const { wslPromptRelays } = await import('../dist/src/main/wsl-desktop-send.js')
    const relay = wslPromptRelays.get(session)
    throw Error('No idle Copilot prompt ' + JSON.stringify({ ...state, composer: state.composer?.state,
      screen: session.screenActivity, idle: session.idleCopilotPrompt, approval: session.copilotApprovalVisible,
      approvalOutside: session.copilotApprovalOutsidePrompt, diagnostic: session.screenDiagnostic,
      outputAge: Date.now() - sessionLastOutputAt.get(tabId), connected: relay?.connected, linuxIdle: relay?.status?.idle,
      messages: relay?.status?.userMessages, meeting: relay?.meeting }))
  }
  const seedNote = async () => {
    const { projectTools } = await import('../dist/src/main/main.js')
    const profile = await ui('window.copilotDesktop.getState().then(s => s.activeProfileId)')
    const owner = projectTools().gitNotesOwner(tabId, profile)
    const request = input => gitDiffNotes().handleCliRequest(tabId, profile, owner, input)
    const { contextId } = await request({ action: 'current' })
    const result = await request({ action: 'add', contextId,
      notes: [{ side: 'new', startLine: 1, body: 'Fixture AI note' }] })
    assert.equal(result.added.length, 1)
  }
  const cases = ['ask-add', 'ask-follow', 'ask-del', 'ask-context', 'ask-note']
  if (beforeFollowUp) cases.push('ask-again', 'ask-next')
  for (const key of cases) {
    const next = key === 'ask-next'
    const afterSlash = key === 'ask-again' || next
    const existing = key === 'ask-note' || afterSlash
    const question = 'Please explain ' + key + (key === 'ask-add' ? '. Why does it say Do you want to proceed?'
      : existing ? '. Does this allow null?' : '')
    if (key !== 'ask-add') await waitForIdle(next)
    if (key === 'ask-again') await beforeFollowUp(session, read)
    if (key === 'ask-note') await seedNote()
    const follow = key === 'ask-follow' || existing
    const kind = existing ? 'context' : follow ? 'add' : key.slice(4)
    const row = '.git-diff-row:has(> .git-diff-' + kind + ')'
    const scope = row + (existing ? ' .git-diff-note:has(.git-diff-note-body)' : '')
    await click(scope + (follow ? ' .git-diff-note-actions button[title="Ask a follow-up question about this line"]:enabled' : ' .git-diff-gutter:enabled'))
    const editor = scope + (follow ? ' .git-diff-note-ask-form' : ' .git-diff-comment-editor')
    await wait('!!' + find(editor + ' textarea'), 'question editor')
    await ui(`(() => {
      const area = ${find(editor + ' textarea')}
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(area, ${JSON.stringify(question)})
      area.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await waitForIdle(afterSlash)
    const send = editor + (follow ? ' button:first-child:enabled' : ' .git-diff-ask:enabled')
    if (key === 'ask-context' || key === 'ask-follow') {
      await wait('!!' + find(send), 'Enter can send the question')
      await ui(find(editor + ' textarea') + '.focus()')
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
      win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' })
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
    } else await click(send)
    const hasMessage = (role, text) => `[...document.querySelectorAll(${JSON.stringify(scope + ' .git-diff-note-msg-' + role)})]
      .some(node => node.textContent.includes(${JSON.stringify(text)}))`
    await wait(hasMessage('user', question), 'submitted question for ' + key)
    await wait(hasMessage('assistant', 'answer-' + key), 'inline helper reply for ' + key)
    assert.ok(await ui('!!document.activeElement.closest(".git-diff-area")'), 'focus stayed in the diff')
    assert.equal(await ui(`document.querySelectorAll(${JSON.stringify(row + ' .git-diff-note')}).length`), existing ? 2 : 1)
    const expected = next ? 3 : key === 'ask-follow' || afterSlash ? 2 : 1
    assert.equal(await ui(`document.querySelectorAll(${JSON.stringify(scope + ' .git-diff-note-msg-user')}).length`), expected)
    await wait(`window.copilotDesktop.getTabBacklog(${JSON.stringify(tabId)}).then(text => text.replace(/\\s/g, '').includes('Finished' + ${JSON.stringify(key)}))`, 'final CLI reply')
    console.log('Inline Git answer received for', key)
  }
  assert.equal(await ui('document.querySelectorAll(".git-diff-note").length'), 4)
  assert.equal(await ui('document.querySelectorAll(".git-diff-comment").length'), 0)
}
