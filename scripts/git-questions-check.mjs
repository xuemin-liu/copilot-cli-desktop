import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'

// Also serialized into the Linux loopback provider. Only a fixed fixture reply and validated IDs enter the shell.
export function diffQuestionReply(request) {
  // Like a real answer to Add notes: read the diff by the ID of the request, then add a note to it. It waits before each step,
  // so that the person has moved on by then.
  function addNotesReply(contextId, results) {
    const done = text => ({ role: 'assistant', content: text })
    if (results.length > 1) return done(/n-[0-9a-f]{16}/.test(results[1]) ? 'Finished add-notes' : 'Add notes failed: ' + results[1].slice(0, 300))
    if (results.length && !results[0].includes('return counter + 42')) return done('Add notes read another diff: ' + results[0].slice(0, 300))
    const windows = process.platform === 'win32'
    const helper = windows ? 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:COPILOT_DESKTOP_GIT_NOTES_HELPER"' : 'sh "$COPILOT_DESKTOP_GIT_NOTES_HELPER"'
    const wait = windows ? 'Start-Sleep 5; ' : 'sleep 5; '
    const notes = JSON.stringify({ action: 'add', contextId,
      notes: [{ side: 'new', startLine: 2, endLine: 2, title: 'The answer is 42 higher', body: 'Requested note. Not tested.' }] })
    const command = wait + (results.length ? `'${notes}' | ${helper} add`.replace(/^/, windows ? '' : 'echo ') : `${helper} list ${contextId}`)
    return { role: 'assistant', content: null, tool_calls: [{ id: 'call_notes_' + results.length, type: 'function',
      function: { name: windows ? 'powershell' : 'bash', arguments: JSON.stringify({ command, description: 'Explain the test change in the Git panel' }) } }] }
  }
  const messages = request.messages ?? []
  const index = messages.findLastIndex(m => m.role === 'user')
  const content = JSON.stringify(messages[index]?.content ?? '')
  const requested = content.match(/ list (notes-[0-9a-f]{32})/)?.[1]
  if (requested) return addNotesReply(requested, messages.slice(index + 1).filter(m => m.role === 'tool').map(m => JSON.stringify(m.content)))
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
/** `conversations` lists the IDs that Linux Copilot has stored. The desktop keeps showing the conversation that it launched. */
export async function checkDiffQuestions(win, tabId, { commands = [], conversations = () => [], beforeFollowUp } = {}) {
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
  const readiness = () => gitNotesReadiness(tabId, session, () => true, 'inline')
  const waitForIdle = async (afterSlash = false) => {
    // Read anew each time, as the panel does: the conversation can be another one by then.
    const read = readiness()
    for (const end = Date.now() + 60_000; Date.now() < end; await delay(200)) {
      // A resumed CLI can repaint its startup notices after the first empty frame.
      const settled = Date.now() - sessionLastOutputAt.get(tabId) >= MEETING_SETTLE_MS
      if (beforeFollowUp && !settled) continue
      if (afterSlash) {
        // Wait for the real prompt and any receipt check. Only the click can verify the conversation.
        if (session.status === 'running' && session.idleCopilotPrompt === 'empty' && read().draftQuiet) return
        continue
      }
      // Only the UI action itself may retire a stale host badge. Never clear it by polling the submission code here.
      if (session.status === 'approval-needed') {
        if (session.activity === 'idle' && session.composer?.state === 'empty' && !session.copilotApprovalOutsidePrompt
          && !session.copilotApprovalVisible && settled) return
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
  const askQuestion = async key => {
    const next = key === 'ask-next'
    const afterSlash = key === 'ask-again' || next
    const existing = key === 'ask-note' || afterSlash
    const question = 'Please explain ' + key + (key === 'ask-add' ? '. Why does it say Do you want to proceed?'
      : existing ? '. Does this allow null?' : '')
    if (key !== 'ask-add') await waitForIdle(next)
    if (key === 'ask-again') await beforeFollowUp(session, readiness())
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
  for (const key of ['ask-add', 'ask-follow', 'ask-del', 'ask-context', 'ask-note']) await askQuestion(key)
  assert.equal(await ui('document.querySelectorAll(".git-diff-note").length'), 4)
  assert.equal(await ui('document.querySelectorAll(".git-diff-comment").length'), 0)

  // Add notes, then look at something else at once. The CLI still explains the file that was clicked.
  await waitForIdle()
  const service = gitDiffNotes()
  const { wsl } = await import('../dist/src/main/main.js')
  const [{ repoId, senderId }] = [...service.activeContexts.values()]
  const seen = []
  const handle = service.handleCliRequest.bind(service)
  service.handleCliRequest = async (tab, profile, owner, request) => {
    const panel = await ui('!!document.querySelector(".git-panel")?.getBoundingClientRect().width')
    // In WSL the hidden panel has let go of Git by now. This is what used to end the request.
    const panelRead = await wsl.git(profile, senderId, 'status', [profile, repoId])?.then(() => 'open', String)
    const step = { action: request.action, id: request.contextId, panel, panelRead }
    seen.push(step)
    try { return await handle(tab, profile, owner, request) } catch (error) { step.error = String(error); throw error }
  }
  const noteBody = '[...document.querySelectorAll(".git-diff-note-body")].some(node => node.textContent.includes("Requested note"))'
  const entries = '[...document.querySelectorAll(".git-group[aria-label=Changes] .git-entry")]'
  const clicked = await ui(`${entries}.findIndex(node => node.matches('[aria-current="true"], .git-entry-selected, [aria-selected="true"]') || /^a\\.txt/i.test(node.title))`)
  assert.ok(await ui(entries + '.length') > 1, 'the check needs another changed file to look at')
  await click('.git-diff-add-notes:enabled')
  await ui(`${entries}[${clicked === 0 ? 1 : 0}].click()`)
  await wait('!document.querySelector(".git-diff-lines")?.innerText.includes("return counter + 42")', 'another file in the panel')
  await click('.session-git-toggle')
  await wait('!document.querySelector(".git-panel")?.getBoundingClientRect().width', 'hidden Git panel')
  assert.deepEqual(seen, [], 'the CLI had not read anything yet')
  await wait(`window.copilotDesktop.getTabBacklog(${JSON.stringify(tabId)}).then(text => text.replace(/\\s/g, '').includes('Finishedadd-notes'))`, 'notes added while the panel is hidden', 90_000)
  assert.deepEqual(seen.map(step => [step.action, step.panel, step.error]), [['list', false, undefined], ['add', false, undefined]])
  assert.ok(seen.every(step => /^notes-[0-9a-f]{32}$/.test(step.id)))
  assert.ok(seen.every(step => step.panelRead === undefined || step.panelRead.includes('git-subscription-missing')), JSON.stringify(seen))
  service.handleCliRequest = handle
  await click('.session-git-toggle')
  await wait(entries + '.length > 1', 'file list again')
  await ui(`${entries}[${clicked}].click()`)
  await wait(noteBody, 'the requested note on the clicked file')
  console.log('Add notes reached the clicked file through the real helper with another file open and the panel hidden')

  // Add notes keeps its strict guard, so finish that check before creating the ambiguous slash selection.
  if (beforeFollowUp) {
    await askQuestion('ask-again')
    await askQuestion('ask-next')
  }

  // The same process goes on in another conversation or folder. Notes and questions still work there.
  const backlog = () => ui(`window.copilotDesktop.getTabBacklog(${JSON.stringify(tabId)})`)
  const plain = text => text.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\s/g, '')
  for (const { command, conversation } of commands) {
    // The redrawn transcript can quote a question that looks like an approval. The person can still type, so only the screen counts.
    for (const end = Date.now() + 60_000; session.screenActivity !== 'idle' || session.composer?.state !== 'empty'; await delay(200)) {
      assert.ok(Date.now() < end, 'no idle prompt for ' + command)
    }
    const before = conversations()
    await ui(`window.copilotDesktop.writeTab(${JSON.stringify(tabId)}, ${JSON.stringify(command)})`)
    await delay(800)
    await ui(`window.copilotDesktop.writeTab(${JSON.stringify(tabId)}, '\\r')`)
    await delay(3000)
    await waitForIdle()
    const state = await ui(`window.copilotDesktop.getState().then(s => s.tabs.find(t => t.id === ${JSON.stringify(tabId)}))`)
    assert.equal(state.gitNotesReady, true, 'notes are offered after ' + command)
    console.log('After', command, 'the other tools are', state.wslSessionTools)

    const answered = `[...document.querySelectorAll('.git-diff-note')].find(node => node.textContent.includes('answer-ask-add'))`
    const answers = `[...${answered}.querySelectorAll('.git-diff-note-msg-assistant')].filter(node => node.textContent.includes('answer-ask-follow')).length`
    const count = await ui(answers)
    await ui(`${answered}.querySelector('.git-diff-note-actions button[title="Ask a follow-up question about this line"]').click()`)
    await wait(`!!${answered}.querySelector('.git-diff-note-ask-form textarea')`, 'question editor after ' + command)
    await ui(`(() => {
      const area = ${answered}.querySelector('.git-diff-note-ask-form textarea')
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(area, ${JSON.stringify('Please explain ask-follow after ' + command.split(' ')[0].slice(1))})
      area.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await wait(`!!${answered}.querySelector('.git-diff-note-ask-form button:first-child:enabled')`, 'Ask after ' + command)
    await ui(`${answered}.querySelector('.git-diff-note-ask-form button:first-child').click()`)
    await wait(answers + ' === ' + (count + 1), 'inline answer after ' + command)
    // Copilot stores a new conversation with its first message.
    for (const end = Date.now() + 30_000; conversation && conversations().every(id => before.includes(id)); await delay(1000)) {
      assert.ok(Date.now() < end, command + ' started no other conversation\n' + plain(await backlog()).slice(-400))
    }

    // This thread quotes an approval question. In a new conversation the badge that this can leave stays until a key is pressed.
    for (const end = Date.now() + 60_000; session.screenActivity !== 'idle' || session.composer?.state !== 'empty'
      || Date.now() - sessionLastOutputAt.get(tabId) < 2000; await delay(200)) {
      assert.ok(Date.now() < end, 'no idle prompt after the answer to ' + command)
    }
    if (session.status === 'approval-needed') {
      console.log('Pressing Esc to clear the badge of a quoted approval question')
      await ui(`window.copilotDesktop.writeTab(${JSON.stringify(tabId)}, '\\x1b')`)
      await delay(1000)
    }
    await waitForIdle()
    seen.length = 0
    service.handleCliRequest = async (tab, profile, owner, request) => {
      const step = { action: request.action }
      seen.push(step)
      try { return await handle(tab, profile, owner, request) } catch (error) { step.error = String(error); throw error }
    }
    await click('.git-diff-add-notes:enabled')
    // The turn is over once the screen is idle again and stays so. Counting its lines fails, as /clear removes earlier ones.
    for (const end = Date.now() + 90_000; seen.length < 2 || session.screenActivity !== 'idle'
      || Date.now() - sessionLastOutputAt.get(tabId) < 2000; await delay(200)) {
      assert.ok(Date.now() < end, 'Add notes after ' + command + ' ' + JSON.stringify(seen) + '\n' + plain(await backlog()).slice(-600))
    }
    service.handleCliRequest = handle
    assert.deepEqual(seen, [{ action: 'list' }, { action: 'add' }])
    console.log('Ask and Add notes work after', command)
  }
}
