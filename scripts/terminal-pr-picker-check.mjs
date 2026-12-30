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
  const lists = [], details = [], cancellations = [], reviews = []
  const own = { kind: 'ready', title: 'Preview from GitHub', head: 'd'.repeat(40), state: 'open', checks: 'passed', review: 'own' }
  let detail = own, launch
  let reply = first
  for (const channel of ['terminal-pr-list', 'terminal-pr-preview', 'cancel-terminal-pr-preview']) ipcMain.removeHandler('desktop:' + channel)
  ipcMain.handle('desktop:terminal-pr-list', (_event, tabId, id, page, processId) => {
    lists.push({ tabId, id, page, processId })
    return reply
  })
  ipcMain.handle('desktop:terminal-pr-preview', (_event, tabId, id, url, processId) => {
    details.push({ tabId, id, url, processId })
    return detail
  })
  ipcMain.handle('desktop:pr-review-start', (_event, ...args) => {
    reviews.push(args)
    return launch?.promise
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
  await click('.terminal-pull-github')
  await until(() => calls.at(-1)?.text === details[0].url, 'open on GitHub')
  const start = '.terminal-pull-review'
  const consent = '.terminal-pull-dialog input[type=checkbox]'
  const submit = '.terminal-pull-dialog button[type=submit]'
  const disabled = selector => ui(`document.querySelector('${selector}').disabled`)
  const preview = async value => {
    await open()
    await enter(value)
    await click('.terminal-pull-search button')
    await expectText('Preview from GitHub')
  }
  const confirm = async () => {
    await click(start)
    await until(() => focused(consent), 'focus moves to consent')
    assert.equal(await disabled(submit), true)
    await click(consent)
    assert.equal(await disabled(submit), false)
  }
  await writeFile(join(artifacts, 'pr-preview.png'), (await window.webContents.capturePage()).toPNG())
  await confirm()
  assert.equal(reviews.length, 0, 'opening and checking consent never launch')
  await expectText('sandbox with network access')
  await ui('window.configureReviews({ defaults: { tier: "lite" } })')
  await expectText('Start Lite review')
  assert.equal(await disabled(submit), true, 'a tier change needs fresh consent')
  await click(consent)
  await ui('window.configureReviews({ defaults: { tier: "lite" }, profile: { tieredReview: { tier: "balanced" } } })')
  await expectText('Start Balanced review')
  assert.equal(await disabled(submit), true)
  window.setContentSize(380, 630)
  await until(() => ui('innerWidth <= 380'), 'narrow preview')
  assert.equal(await ui(`(() => {
    const dialog = document.querySelector('.terminal-pull-dialog')
    const box = document.querySelector('${consent}').getBoundingClientRect()
    return dialog.scrollWidth <= dialog.clientWidth && box.width > 0 && box.width < 28 && box.height < 28
  })()`), true, 'confirmation fits a narrow dialog')
  await writeFile(join(artifacts, 'pr-confirm.png'), (await window.webContents.capturePage()).toPNG())
  window.setContentSize(660, 630)
  await click(consent)
  launch = Promise.withResolvers()
  await ui(`document.querySelector('${submit}').click(); document.querySelector('${submit}').form.requestSubmit()`)
  await until(() => reviews.length === 1, 'tiered launch')
  assert.deepEqual(reviews[0], [details[0].url, true, 'fixture', 'balanced'])
  assert.equal(await disabled(submit), true)
  launch.resolve()
  await expectText('Review requested')
  assert.equal(reviews.length, 1, 'rapid duplicate submission is ignored')
  assert.match(await contents(), /Tasks in the main window/)
  await click('.terminal-pull-dialog .input-dialog-actions button:first-child')
  await until(() => focused(search), 'back to search')
  await enter('#0609')
  assert.equal(await ui('document.querySelector(".terminal-pull-search button").disabled'), true)
  await enter('#609')
  press('Enter')
  await expectText('Preview from GitHub')
  assert.equal(details.at(-1).url, 'https://github.com/org/repo/pull/609')
  await ui('window.configureReviews({})')
  await confirm()
  launch = Promise.withResolvers()
  await click(submit)
  await until(() => reviews.length === 2, 'native launch')
  assert.deepEqual(reviews[1], [details.at(-1).url, true, 'fixture', 'existing'])
  await ui('window.setActive(false)')
  await until(() => ui('!document.querySelector(".terminal-pull-dialog")'), 'reviewer tab switch closes picker')
  await ui('window.setActive(true)')
  await until(() => ui('!!document.querySelector(".terminal-pull-action")'), 'original tab reactivated')
  await preview('https://github.com/Org/Repo/pull/609')
  assert.equal(await disabled(start), true, 'pending state survives unmount and case changes')
  await close()
  launch.reject(new Error('Review session stopped'))
  await until(() => ui('document.querySelector(".session-operation-error span")?.textContent.includes("Review session stopped")'), 'late error survives tab switch')
  assert.match(await ui('document.querySelector(".session-operation-error span").textContent'), /org\/repo\/pull\/609/)
  for (const change of [{ review: 'other-author' }, { review: 'fork' }, { review: 'outside-workspace' }, { review: 'unknown' },
    { state: 'closed' }, { state: 'merged' }]) {
    detail = { ...own, ...change }
    await preview('#15')
    assert.equal(await ui(`!!document.querySelector('${start}')`), false, JSON.stringify(change))
    await close()
  }
  detail = { ...own, state: 'draft' }
  await ui('window.showWorkspace({ title: "WSL", popout: true, wslDistro: "Ubuntu" })')
  await until(() => ui('document.querySelector(".session-pane-title").innerText === "WSL"'), 'WSL session')
  await preview('#15')
  assert.equal(await ui(`!!document.querySelector('${start}')`), false, 'distro mismatch')
  await ui('window.configureReviews({ profile: { wsl: { name: "Ubuntu" } } })')
  await expectText('Start AI Review')
  await confirm()
  await expectText('Linux reviewers read isolated copies in Ubuntu')
  launch = Promise.withResolvers()
  await click(submit)
  await until(() => reviews.length === 3, 'WSL launch')
  assert.deepEqual(reviews[2], [details[0].url, true, 'fixture', 'existing'])
  launch.reject(new Error('Check Linux GitHub CLI'))
  await expectText('Check Linux GitHub CLI')
  assert.doesNotMatch(await contents(), /Error invoking remote method/)
  assert.equal(await disabled(submit), true, 'retry requires fresh consent')
  await close()
  detail = own
  await ui('window.configureReviews({}); window.showWorkspace({ title: "Pop-out", popout: true })')
  await until(() => ui('document.querySelector(".session-pane-title").innerText === "Pop-out"'), 'native session restored')
  console.log('PASS: preview AI review eligibility, consent, native/WSL/tiered launches, duplicate prevention and late errors')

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
