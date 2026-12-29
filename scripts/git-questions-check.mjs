import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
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
  // Like a real answer to Explain all changes: list the files, read each one, explain what is open, then save the summary.
  // Asked in the chat, it first picks the repository that Desktop marks as the default.
  function explainAllReply(chat, commit, content, results) {
    const done = text => ({ role: 'assistant', content: text })
    const plain = results.map(result => {
      const value = JSON.parse(result)
      return typeof value === 'string' ? value : value.map(part => part.text ?? '').join('')
    })
    const windows = process.platform === 'win32'
    const helper = windows ? 'powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:COPILOT_DESKTOP_GIT_NOTES_HELPER"' : 'sh "$COPILOT_DESKTOP_GIT_NOTES_HELPER"'
    const pipe = (text, command) => windows ? `'${text}' | ${helper} ${command}` : `echo '${text}' | ${helper} ${command}`
    const run = command => ({ role: 'assistant', content: null, tool_calls: [{ id: 'call_all_' + results.length, type: 'function',
      function: { name: windows ? 'powershell' : 'bash', arguments: JSON.stringify({ command, description: 'Explain all test changes in the Git panel' }) } }] })
    if (chat && !results.length) return run(helper + ' targets')
    if (chat && results.length === 1) {
      const target = plain[0].match(commit ? /"targetId":\s*"(target-[0-9a-f]{32})",\s*"kind":\s*"commit"/ : /"targetId":\s*"(target-[0-9a-f]{32})"/)?.[1]
      return target ? run(helper + ' open ' + target) : done('Explain all failed: ' + plain[0].slice(0, 300))
    }
    if (!chat && !results.length) return run(helper + ' list ' + content.match(/ list (review-[0-9a-f]{32})/)[1])
    const [listing, ...later] = plain.slice(chat ? 1 : 0)
    const review = listing.match(/"reviewId":\s*"(review-[0-9a-f]{32})"/)?.[1]
    if (!review) return done('Explain all failed: ' + listing.slice(0, 300))
    const open = [...listing.replace(/\s/g, '').matchAll(/"contextId":"(review-[0-9a-f]{32}\.\d+)","path":"[^"]*","staged":(?:true|false),"changes":\d+,"explained":\d+,"unexplained":\[(.*?)\]/g)]
      .map(match => ({ contextId: match[1], ranges: JSON.parse('[' + match[2] + ']') }))
    if (open.length && later.length === 0) return run(open.map(file => helper + ' list ' + file.contextId).join('; '))
    if (open.length && later.length === 1) {
      return run(open.map(file => pipe(JSON.stringify({ action: 'add', contextId: file.contextId,
        notes: file.ranges.map(range => ({ ...range, title: 'A new test text', body: 'Explained with all changes. Not tested.' })) }), 'add')).join('; '))
    }
    if (later.length === (open.length ? 2 : 0)) {
      return run(pipe((commit ? 'Asked about the last commit' : chat ? 'Asked in the chat' : 'Asked with the button') + ': the test texts changed. Not tested.', 'summary ' + review))
    }
    const saved = later.at(-1).replace(/\s/g, '')
    return done(saved.includes('"saved":true') && saved.includes('"unexplainedChanges":0') ? 'Finished explain-all' : 'Explain all failed: ' + later.at(-1).slice(0, 300))
  }
  const messages = request.messages ?? []
  const index = messages.findLastIndex(m => m.role === 'user')
  const content = JSON.stringify(messages[index]?.content ?? '')
  const requested = content.match(/ list (notes-[0-9a-f]{32})/)?.[1]
  if (requested) return addNotesReply(requested, messages.slice(index + 1).filter(m => m.role === 'tool').map(m => JSON.stringify(m.content)))
  const commit = content.includes('Explain the last commit in the Git panel')
  const chat = commit || content.includes('Explain all my uncommitted changes in the Git panel')
  if (chat || / list review-[0-9a-f]{32}/.test(content)) {
    return explainAllReply(chat, commit, content, messages.slice(index + 1).filter(m => m.role === 'tool').map(m => JSON.stringify(m.content)))
  }
  const key = content.match(/ask-(?:add|del|context|follow|note|again|next|commit|fix)/g)?.at(-1)
  if (!key && content.includes('Prepare the fixture conversation')) return { role: 'assistant', content: 'Fixture prepared.' }
  if (!key) return
  const done = (text) => ({ role: 'assistant', content: text })
  if (messages.slice(index + 1).some(m => m.role === 'tool')) return done('Finished ' + key)
  // A fix request shows them in the JSON of the reply.
  const ids = content.match(/reply (n-[0-9a-f]{8,16} q-[0-9a-f]{8,16})\b/)?.[1]
    ?? content.match(/noteId\W+(n-[0-9a-f]{8,16})\W+questionId\W+(q-[0-9a-f]{8,16})/)?.slice(1).join(' ')
  const note = key === 'ask-note' || key === 'ask-again' || key === 'ask-next'
  const [line, quote] = key === 'ask-commit' ? ['line 2', '+return counter + 43'] : key === 'ask-del' ? ['old line 2', '-return counter']
    : key === 'ask-context' || note ? ['line 1', 'Upper'] : ['line 2', '+return counter + 42']
  if (!ids || !content.includes(line + ' of ') || !content.includes(quote) ||
    !content.includes('COPILOT_DESKTOP_GIT_NOTES_HELPER') || (note && !content.includes('Fixture AI note')) ||
    (key === 'ask-again' && !content.includes('answer-ask-note')) ||
    (key === 'ask-next' && !content.includes('answer-ask-again')) ||
    (key === 'ask-follow' && !content.includes('answer-ask-add')) ||
    (key === 'ask-commit' && !/, commit [0-9a-f]{12} in /.test(content))) {
    return done('Missing question context for ' + key)
  }
  if (key === 'ask-fix') {
    // Edit the file, then answer with the new place and explanation of the note.
    const [, path, folder] = content.match(/ of `([^`]+)`, working tree in `[^`]*` at (`.*?`)\)/) ?? []
    if (!path || !content.includes('Fix a problem that the person found')) return done('Missing fix request')
    const [noteId, questionId] = ids.split(' ')
    const reply = JSON.stringify({ action: 'reply', noteId, questionId, text: 'answer-ask-fix', fixed: { startLine: 2, endLine: 2, title: 'The answer is 43 higher', body: 'Fixed note. Not tested.' } })
    const command = process.platform === 'win32'
      ? `$file = Join-Path '${folder.slice(1, -1).replaceAll('\\\\', '\\')}' '${path}'; (Get-Content $file -Raw).Replace('+ 42', '+ 43') | Set-Content $file -NoNewline; '${reply}' | powershell.exe -NoProfile -ExecutionPolicy Bypass -File "$env:COPILOT_DESKTOP_GIT_NOTES_HELPER" reply`
      : `cd "$(git rev-parse --show-toplevel)" && sed -i 's/+ 42/+ 43/' '${path}' && echo '${reply}' | sh "$COPILOT_DESKTOP_GIT_NOTES_HELPER" reply`
    return { role: 'assistant', content: null, tool_calls: [{ id: 'call_ask-fix', type: 'function',
      function: { name: process.platform === 'win32' ? 'powershell' : 'bash', arguments: JSON.stringify({ command, description: 'Fix the test change and reply in the Git panel' }) } }] }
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
/** `commitAll` commits every change of the project outside the app. It returns the files that no note could explain before. */
/** `conversations` lists the IDs that Linux Copilot has stored. The desktop keeps showing the conversation that it launched. */
export async function checkDiffQuestions(win, tabId, { commitAll, commands = [], conversations = () => [], beforeFollowUp } = {}) {
  const ui = code => win.webContents.executeJavaScript(code)
  const wait = async (code, label, timeout = 60_000) => {
    for (const end = Date.now() + timeout; Date.now() < end; await delay(100)) {
      if (await ui(code)) return
    }
    const panel = await ui('(document.querySelector(".git-diff-area") ?? document.querySelector(".git-panel"))?.innerText.slice(0, 3000)')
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
  const { gitNotesReadiness, gitDiffNotes, gitCommitNotes } = await import('../dist/src/main/main-git-notes.js')
  const { notesRequestBlocker } = await import('../dist/src/main/session-task.js')
  await wait(`window.copilotDesktop.getTabBacklog(${JSON.stringify(tabId)}).then(text => text.includes('commands'))`, 'initial Copilot prompt', 90_000)
  const session = managedTabs.get(tabId).session
  const { MEETING_SETTLE_MS, sessionLastOutputAt } = await import('../dist/src/main/main-meeting-delivery.js')
  // A question can quote an approval prompt. The badge that this can leave stays until a key is pressed. Until then Desktop
  // only puts a request into the prompt box, and the panel says so.
  const clearQuotedBadge = async () => {
    if (session.status !== 'approval-needed') return
    console.log('Pressing Esc to clear the badge of a quoted approval question')
    await ui(`window.copilotDesktop.writeTab(${JSON.stringify(tabId)}, '\\x1b')`)
    await delay(1000)
  }
  const readiness = () => gitNotesReadiness(tabId, session, () => true, 'inline')
  const stateNow = () => JSON.stringify({ screen: session.screenDiagnostic, activity: session.activity, status: session.status,
    composer: session.composer, quietMs: Date.now() - sessionLastOutputAt.get(tabId), readiness: readiness()() })
  // Ten seconds apart, to tell a slow session from one that Desktop no longer follows.
  const sessionState = async () => {
    const first = stateNow()
    await delay(10_000)
    return first + '\n10 seconds later: ' + stateNow() + '\n' + plain(await backlog()).slice(-900)
  }
  const waitForIdle = async (afterSlash = false) => {
    // Read anew each time, as the panel does: the conversation can be another one by then.
    const read = readiness()
    for (const end = Date.now() + 60_000; Date.now() < end; await delay(200)) {
      // A resumed or new conversation can still print its notices after the first empty frame. Asked then, Desktop offers Retry.
      const settled = Date.now() - sessionLastOutputAt.get(tabId) >= MEETING_SETTLE_MS
      if (!settled) continue
      if (afterSlash) {
        // Wait for the real prompt and any receipt check. Only the click can verify the conversation.
        if (session.status === 'running' && session.idleCopilotPrompt === 'empty' && read().draftQuiet) return
        continue
      }
      // Only the UI action itself may retire a stale host badge. Never clear it by polling the submission code here.
      if (session.status === 'approval-needed') {
        if (session.activity === 'idle' && session.composer?.state === 'empty' && !session.copilotApprovalOutsidePrompt
          && !session.copilotApprovalVisible) return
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
    const request = input => gitCommitNotes().handleCliRequest(tabId, profile, owner, input)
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
  // What the sessions send arrives here, also when it is about a commit.
  const requests = gitCommitNotes()
  const handle = requests.handleCliRequest.bind(requests)
  requests.handleCliRequest = async (tab, profile, owner, request) => {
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
  requests.handleCliRequest = handle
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
    const asked = stateNow()
    await wait(answers + ' === ' + (count + 1), 'inline answer after ' + command).catch(async error => {
      throw Error(error.message + '\nWhen asked: ' + asked + '\nNow: ' + await sessionState())
    })
    // Copilot stores a new conversation with its first message.
    for (const end = Date.now() + 30_000; conversation && conversations().every(id => before.includes(id)); await delay(1000)) {
      assert.ok(Date.now() < end, command + ' started no other conversation\n' + plain(await backlog()).slice(-400))
    }

    // This thread quotes an approval question. In a new conversation the badge that this can leave stays until a key is pressed.
    for (const end = Date.now() + 60_000; session.screenActivity !== 'idle' || session.composer?.state !== 'empty'
      || Date.now() - sessionLastOutputAt.get(tabId) < 2000; await delay(200)) {
      if (Date.now() >= end) assert.fail('no idle prompt after the answer to ' + command + ' ' + await sessionState())
    }
    await clearQuotedBadge()
    await waitForIdle()
    seen.length = 0
    requests.handleCliRequest = async (tab, profile, owner, request) => {
      const step = { action: request.action }
      seen.push(step)
      try { return await handle(tab, profile, owner, request) } catch (error) { step.error = String(error); throw error }
    }
    await click('.git-diff-add-notes:enabled')
    // The turn is over once the screen is idle again and stays so. Counting its lines fails, as /clear removes earlier ones.
    for (const end = Date.now() + 90_000; seen.length < 2 || (session.screenActivity ?? session.activity) !== 'idle'
      || Date.now() - sessionLastOutputAt.get(tabId) < 2000; await delay(200)) {
      assert.ok(Date.now() < end, 'Add notes after ' + command + ' ' + JSON.stringify(seen) + '\n' + plain(await backlog()).slice(-600))
    }
    requests.handleCliRequest = handle
    assert.deepEqual(seen, [{ action: 'list' }, { action: 'add' }])
    console.log('Ask and Add notes work after', command)
  }

  // Like Add notes, Explain all changes keeps the strict guard, and this fixture counts what was sent.
  if (beforeFollowUp) return

  // Everything at once: with the button, then asked in the chat. The panel is hidden while the CLI works.
  const summary = 'document.querySelector(".git-notes-summary-text")?.textContent ?? ""'
  const explainAll = async (label, start, first) => {
    await waitForIdle()
    await clearQuotedBadge()
    await waitForIdle()
    seen.length = 0
    requests.handleCliRequest = async (tab, profile, owner, request) => {
      const step = { action: request.action }
      seen.push(step)
      try { return await handle(tab, profile, owner, request) } catch (error) { step.error = String(error); throw error }
    }
    await start()
    const messages = '[...document.querySelectorAll(".git-panel .git-message")].map(node => node.textContent).join(" | ")'
    await click('.session-git-toggle')
    await wait('!document.querySelector(".git-panel")?.getBoundingClientRect().width', 'hidden Git panel')
    for (const end = Date.now() + 120_000; !seen.some(step => step.action === 'summary') || (session.screenActivity ?? session.activity) !== 'idle'
      || Date.now() - sessionLastOutputAt.get(tabId) < 2000; await delay(200)) {
      if (Date.now() >= end) {
        const state = await sessionState()
        // The panel only says what became of the request while it is open.
        await click('.session-git-toggle')
        await delay(3000)
        const { app } = await import('electron')
        const log = (await readFile(join(app.getPath('userData'), 'logs', 'app.log'), 'utf8').catch(() => '')).split('\n')
        assert.fail('Explain all changes ' + label + ' ' + JSON.stringify(seen) + '\nThe panel said: ' + await ui(messages) + '\n'
          + log.filter(line => line.includes('request not sent')).join('\n') + '\n' + state)
      }
    }
    requests.handleCliRequest = handle
    assert.deepEqual(seen.filter(step => step.error), [])
    assert.deepEqual(seen.slice(0, first.length).map(step => step.action), first)
    assert.ok(!seen.some(step => step.action === 'current'), 'no open diff is needed')
    await click('.session-git-toggle')
    await wait(`(${summary}).startsWith(${JSON.stringify('Asked ' + label)})`, 'the summary asked for ' + label)
    await wait('/^Notes explain all [1-9]\\d* changes that could be read/.test(document.querySelector(".git-notes-coverage")?.textContent ?? "")', 'every change explained')
    const warning = await ui('document.querySelector(".git-notes-summary .git-message")?.textContent ?? ""')
    assert.equal(warning, '', 'the summary is current ' + JSON.stringify(await ui(`window.copilotDesktop.getState().then(state =>
      window.copilotDesktop.gitNotesOverview(state.activeProfileId, ${JSON.stringify(repoId)}))`)))
    console.log('Explain all changes works', label, JSON.stringify(seen.map(step => step.action)), await ui('document.querySelector(".git-notes-coverage").textContent'))
  }
  await wait('!!document.querySelector(".git-notes-coverage")', 'the overview of all changes')
  console.log('Before:', await ui('document.querySelector(".git-notes-coverage").textContent'))
  await explainAll('with the button', () => click('.git-notes-explain-all:enabled'), ['list', 'list'])
  await explainAll('in the chat', async () => {
    await ui(`window.copilotDesktop.writeTab(${JSON.stringify(tabId)}, 'Explain all my uncommitted changes in the Git panel')`)
    await delay(800)
    await ui(`window.copilotDesktop.writeTab(${JSON.stringify(tabId)}, '\\r')`)
  }, ['targets', 'open', 'summary'])
  const binary = '[...document.querySelectorAll(".git-notes-missing li")].find(node => node.textContent.includes("logo.bin"))'
  assert.match(await ui(binary + '?.textContent ?? ""'), /Binary file/)
  await ui(binary + '.querySelector("button").click()')
  await wait(`!!document.querySelector('.git-entry-selected[title^="logo.bin"]')`, 'the listed file opens')
  console.log('Files without an explanation are listed with the reason and open with a click')

  // Say what is wrong on a note. The session edits the file, and the note follows its code with a new explanation.
  await ui('[...document.querySelectorAll(\'.git-group[aria-label="Changes"] .git-entry\')].find(node => /^a\\.txt/i.test(node.title)).click()')
  const typeInto = async (note, selector, text, label) => {
    await wait(`!!${note}?.querySelector(${JSON.stringify(selector)}) && !${note}.querySelector(${JSON.stringify(selector)}).disabled`, selector + ' ' + label)
    await ui(`${note}.querySelector(${JSON.stringify(selector)}).click()`)
    await wait(`!!${note}.querySelector('.git-diff-note-ask-form textarea')`, 'editor ' + label)
    await ui(`(() => {
      const area = ${note}.querySelector('.git-diff-note-ask-form textarea')
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(area, ${JSON.stringify(text)})
      area.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    await wait(`!!${note}.querySelector('.git-diff-note-ask-form button:first-child:enabled')`, 'send ' + label)
    await ui(`${note}.querySelector('.git-diff-note-ask-form button:first-child').click()`)
  }
  const inline = title => `[...document.querySelectorAll('.git-diff-lines .git-diff-note')].find(node => node.textContent.includes('${title}'))`
  await waitForIdle()
  await typeInto(inline('The answer is 42 higher'), '.git-diff-note-wrong', 'It must be 43: ask-fix', 'for the fix')
  await wait(`${inline('The answer is 43 higher')}?.textContent.includes('answer-ask-fix')`, 'the note on the fixed code with its answer')
  assert.match(await ui('document.querySelector(".git-diff-lines").innerText'), /return counter \+ 43/)
  assert.equal(await ui(`!!${inline('The answer is 42 higher')}`), false)
  console.log('This is wrong: the session fixed the code and the note moved to it')

  // Read only the notes, and unfold the code of one.
  const read = (area, title) => `[...document.querySelectorAll('${area} .git-reading-block')].find(node => node.textContent.includes('${title}'))`
  const unfold = async (area, title) => {
    await wait(`!!${read(area, title)} && !document.querySelector('${area} .git-diff-lines')`, 'only the notes in ' + area)
    await ui(`${read(area, title)}.querySelector('.git-reading-code summary').click()`)
    await wait(`${read(area, title)}.querySelector('.git-diff-lines')?.innerText.includes('+return counter + 43')`, 'the code of a note in ' + area)
  }
  await click('.git-diff-area .git-diff-notes-only')
  await unfold('.git-diff-area', 'The answer is 43 higher')

  // Commit everything. The notes move to the commit. Only a file that could not be read before it was committed is still open.
  await waitForIdle()
  const unread = commitAll()
  await ui('[...document.querySelectorAll(".git-panel [role=tab]")].find(node => /history/i.test(node.textContent)).click()')
  await wait('document.querySelector(".git-log-subject")?.textContent === "Commit of the notes check"', 'the new commit in History')
  await click('.git-log-subject')
  await wait(`!!document.querySelector('.git-commit-details .git-notes-coverage') && ${JSON.stringify(JSON.stringify(unread))} === JSON.stringify([...document.querySelectorAll('.git-commit-details .git-notes-missing li')]
    .filter(node => node.textContent.includes('not explained')).map(node => node.querySelector('button').textContent))`, 'the earlier notes explain the commit')
  console.log('The notes came along with the commit:', await ui('document.querySelector(".git-commit-details .git-notes-coverage").textContent'))
  await ui('[...document.querySelectorAll(".git-commit-file")].find(node => /^a\\.txt$/i.test(node.textContent)).click()')
  const moved = `[...document.querySelectorAll('.git-commit-details .git-diff-note')].find(node => node.textContent.includes('The answer is 43 higher'))`
  await unfold('.git-commit-details', 'The answer is 43 higher')
  console.log('Notes only shows the notes with their code folded, also in a commit')
  await click('.git-commit-details .git-diff-notes-only')
  await wait('!!' + moved + ' && !!document.querySelector(".git-commit-details .git-diff-viewport, .git-commit-details .git-diff > .git-diff-lines")', 'a note on the diff of the commit')
  await ui(`[...${moved}.querySelectorAll('.git-diff-note-actions button')].find(node => /ask|follow/i.test(node.textContent)).click()`)
  await wait(`!!${moved}.querySelector('.git-diff-note-ask-form textarea')`, 'question editor on the commit')
  await ui(`(() => {
    const area = ${moved}.querySelector('.git-diff-note-ask-form textarea')
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(area, 'Please explain ask-commit')
    area.dispatchEvent(new Event('input', { bubbles: true }))
  })()`)
  await wait(`!!${moved}.querySelector('.git-diff-note-ask-form button:first-child:enabled')`, 'Ask on the commit')
  // The CLI redraws its Git status after the commit. Asked during that, Desktop offers Retry.
  await waitForIdle()
  await ui(`${moved}.querySelector('.git-diff-note-ask-form button:first-child').click()`)
  await wait(`${moved}?.textContent.includes('answer-ask-commit')`, 'inline answer on the commit')
  console.log('A question about a note of the commit is answered inline')
  await explainAll('with the button', () => click('.git-commit-details .git-notes-explain-all:enabled'), unread.length ? ['list', 'list', 'add', 'summary'] : ['list', 'summary'])
  await explainAll('about the last commit', async () => {
    await ui(`window.copilotDesktop.writeTab(${JSON.stringify(tabId)}, 'Explain the last commit in the Git panel')`)
    await delay(800)
    await ui(`window.copilotDesktop.writeTab(${JSON.stringify(tabId)}, '\\r')`)
  }, ['targets', 'open', 'summary'])
}
