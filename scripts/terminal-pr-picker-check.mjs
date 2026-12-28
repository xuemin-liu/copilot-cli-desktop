import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

/** Runs in the links check's Electron pop-out with the actual preload and terminal, without link scanning. */
export async function checkPullPicker({ window, ipcMain, ui, until, written, calls, artifacts }) {
  const workspace = { repository: 'org/repo', branch: 'fix/render' }
  const summary = (number, title, matchesBranch = false, base = 'main') => ({ number, title, matchesBranch, base })
  const page = { ...workspace, branchAfter: null, openAfter: 'cursor' }
  const first = { kind: 'ready', workspace, next: page, pulls: [
    summary(15, 'Keep focus while loading', true), summary(17, 'Add docs'), summary(18, 'Fix rendering'),
  ] }
  const second = { kind: 'ready', workspace, next: null, pulls: [
    summary(18, 'Fix rendering'), summary(26, '<strong>New docs</strong>'),
  ] }
  const lists = [], details = [], cancellations = []
  let reply = first
  for (const channel of ['terminal-pr-list', 'terminal-pr-preview', 'cancel-terminal-pr-preview']) ipcMain.removeHandler('desktop:' + channel)
  ipcMain.handle('desktop:terminal-pr-list', (_event, tabId, id, page, processId) => {
    lists.push({ tabId, id, page, processId })
    return reply
  })
  ipcMain.handle('desktop:terminal-pr-preview', (_event, tabId, id, url, processId) => {
    details.push({ tabId, id, url, processId })
    return { kind: 'ready', title: 'Preview from GitHub', head: 'd'.repeat(40), state: 'open', checks: 'passed' }
  })
  ipcMain.handle('desktop:cancel-terminal-pr-preview', (_event, _tabId, id) => { cancellations.push(id) })
  const click = selector => ui(`document.querySelector('${selector}').click()`)
  const press = (keyCode, modifiers = []) => {
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
    if (keyCode === 'Enter') window.webContents.sendInputEvent({ type: 'char', keyCode: '\r', modifiers })
    window.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
  }
  const search = '.terminal-pull-dialog input'
  const rows = '.terminal-pull-options button'
  const count = () => ui(`document.querySelectorAll('${rows}').length`)
  const contents = () => ui('document.querySelector(".terminal-pull-dialog")?.innerText ?? ""')
  const expectText = text => until(async () => (await contents()).includes(text), 'picker text ' + text)
  const focused = selector => ui(`document.activeElement.matches('${selector}')`)
  const open = async (keyboard = false) => {
    const n = lists.length
    if (keyboard) press('P', [process.platform === 'darwin' ? 'meta' : 'control', 'shift'])
    else await click('.terminal-pull-action')
    await until(async () => lists.length > n && await focused(search), 'picker is ready for input')
    assert.equal(lists.length, n + 1)
  }
  const close = async () => {
    press('Escape')
    await until(() => focused('.xterm-helper-textarea'), 'dismissal restores xterm focus')
  }
  const enter = async text => {
    await ui(`document.querySelector('${search}').select()`)
    await window.webContents.insertText(text)
    await until(() => ui(`document.querySelector('${search}').value === ${JSON.stringify(text)}`), 'typed filter')
  }
  window.setContentSize(660, 630)
  await ui('document.querySelector(".xterm-helper-textarea").focus()')
  written.length = 0
  const pending = Promise.withResolvers()
  reply = pending.promise
  await open(true)
  assert.equal(details.length, 0)
  await enter('DoCs')
  pending.resolve(first)
  await expectText('Add docs')
  assert.equal(await focused(search), true, 'results never steal focus')
  assert.equal(await count(), 1)
  await enter('not present')
  await expectText('More PRs are available')
  assert.equal(await count(), 0)
  reply = second
  await click('.terminal-pull-dialog .input-dialog-actions button:first-child')
  await until(() => lists.length === 2, 'load more')
  assert.deepEqual(lists[1].page, page)
  await expectText('No matching open PRs')
  await enter('docs')
  assert.equal(await count(), 2)
  assert.match(await contents(), /<strong>New docs<\/strong>/)
  await enter('18')
  assert.equal(await count(), 1)
  await enter(' ')
  assert.equal(await count(), 4, 'page repeats are deduplicated')
  assert.match(await ui('document.querySelector(".terminal-pull-match").textContent'), /#15/)
  assert.equal(lists.length, 2, 'filtering is local')
  await writeFile(join(artifacts, 'pr-picker.png'), (await window.webContents.capturePage()).toPNG())
  press('Down')
  await until(() => focused('.terminal-pull-match'), 'keyboard branch selection')
  press('Enter')
  await expectText('Preview from GitHub')
  assert.equal(details[0].url, 'https://github.com/org/repo/pull/15')
  assert.match(await contents(), /passed/i)
  await click('.terminal-pull-dialog > button')
  await until(() => calls.at(-1)?.text === details[0].url, 'open on GitHub')
  await click('.terminal-pull-dialog .input-dialog-actions button:first-child')
  await until(() => focused(search), 'back to search')
  await enter('#0609')
  assert.equal(await ui('document.querySelector(".terminal-pull-search button").disabled'), true)
  await enter('#609')
  press('Enter')
  await expectText('Preview from GitHub')
  assert.equal(details.at(-1).url, 'https://github.com/org/repo/pull/609')
  await close()

  reply = { ...first, next: { ...page, openAfter: null, branchAfter: 'more' }, pulls: [first.pulls[0]] }
  await open()
  await expectText('Current branch')
  assert.equal(await ui('!!document.querySelector(".terminal-pull-match")'), false, 'more branch matches may exist')
  reply = { ...first, next: null, pulls: [summary(42, 'Backport', true, 'release')] }
  await click('.terminal-pull-dialog .input-dialog-actions button:first-child')
  await expectText('into release')
  assert.equal(await count(), 2)
  assert.equal(await ui('!!document.querySelector(".terminal-pull-match")'), false)
  await close()
  reply = { ...first, next: null, workspace: { ...workspace, branch: null }, pulls: [] }
  await open()
  await expectText('No open PRs')
  await enter('700')
  await click('.terminal-pull-search button')
  await expectText('Preview from GitHub')
  assert.equal(details.at(-1).url, 'https://github.com/org/repo/pull/700')
  await close()

  const slow = Promise.withResolvers()
  reply = slow.promise
  await open()
  const waiting = lists.at(-1).id
  const url = 'https://github.com/elsewhere/other/pull/5'
  await enter(url)
  await click('.terminal-pull-search button')
  await until(() => cancellations.includes(waiting), 'URL submission cancels discovery')
  slow.resolve(first)
  await expectText('Preview from GitHub')
  assert.equal(details.at(-1).url, url)
  assert.equal(await count(), 0)
  await close()
  reply = { kind: 'unknown', workspace: null }
  await open()
  await expectText('Workspace repository unknown')
  await enter('12')
  assert.equal(await ui('document.querySelector(".terminal-pull-search button").disabled'), true)
  await enter(url)
  await click('.terminal-pull-search button')
  await expectText('Preview from GitHub')
  assert.equal(details.at(-1).url, url)
  await close()

  reply = { kind: 'signed-out', workspace }
  await open()
  await expectText('Sign in to GitHub CLI')
  await enter('89')
  assert.equal(await ui('document.querySelector(".terminal-pull-search button").disabled'), false)
  await close()
  const dismissed = Promise.withResolvers()
  reply = dismissed.promise
  await open()
  await close()
  await until(() => cancellations.includes(lists.at(-1).id), 'closing cancels list request')
  dismissed.resolve(first)
  assert.equal(await ui('!!document.querySelector(".terminal-pull-dialog")'), false)
  reply = { kind: 'unavailable', workspace }
  await ui('window.showWorkspace({ title: "Stopped session", popout: true, stopped: true })')
  const restart = '.session-stopped-actions .primary-button'
  await until(() => ui(`!!document.querySelector('${restart}')`), 'stopped session actions')
  await ui(`document.querySelector('${restart}').focus()`)
  await open(true)
  await expectText('Could not load open PRs')
  assert.equal(lists.at(-1).processId, null)
  press('Escape')
  await until(() => focused(restart), 'dismissal restores focus to the stopped session opener')
  assert.deepEqual(written, [], 'PR actions and focus changes do not write to the CLI')
  assert.deepEqual(await ui('window.unhandled'), [])
  console.log('PASS: PR discovery, filtering, keyboard selection, URL and number, paging, cancellation and focus without link scanning')
}
