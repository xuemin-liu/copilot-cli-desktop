// Uses the isolated workspaces, loopback model, and production Electron process in tool-window-check.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { BrowserWindow, webContents } from 'electron'
import { ProjectToolService } from '../dist/src/main/project-tools.js'

export async function checkDocuments({ win, ui, run, until, waitFor, toolWindows, p1, p2, workspace, directory }) {
  const state = () => ui('window.copilotDesktop.getState()')
  const invoke = (window, method, ...args) => run(window.webContents,
    'window.copilotDesktop.' + method + '(...' + JSON.stringify(args) + ')')
  const project = async window => (await invoke(window, 'toolsState')).projects.find(item => item.profileId === p1.id)
  const action = (window, request) => invoke(window, 'toolsAction', p1.id, request)
  const shortcut = async (window, keyCode, shift = false) => {
    window.focus()
    await waitFor(() => window.isFocused(), 'focus for ' + keyCode)
    await run(window.webContents, 'document.querySelector(".session-window .xterm-helper-textarea").focus()')
    const modifiers = [process.platform === 'darwin' ? 'meta' : 'control', ...(shift ? ['shift'] : [])]
    for (const type of ['keyDown', 'keyUp']) window.webContents.sendInputEvent({ type, keyCode, modifiers })
  }
  const documentFor = async id => {
    let found
    await waitFor(async () => {
      for (const window of toolWindows()) {
        if (!window.webContents.isLoading() && (await invoke(window, 'getState')).windowSessionId === id) {
          found = window
          return true
        }
      }
    }, 'find document ' + id)
    await until('document.querySelector(".session-window .xterm-screen")', 'live document terminal', found.webContents)
    return found
  }
  await waitFor(async () => (await state()).tabs.some(t => t.status === 'running' && t.processId), 'first live session')
  assert.equal((await state()).multipleDocuments, false)
  const first = (await state()).tabs[0]
  const pid = first.processId
  assert.ok(pid)
  await ui('window.copilotDesktop.openSettings()')
  let settings
  await waitFor(() => (settings = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('settings.html'))), 'settings')
  const select = "document.querySelector('option[value=multiple]')?.parentElement"
  await until(select, 'document mode selector', settings.webContents)
  const mode = async enabled => {
    console.log('[documents] setting mode', enabled)
    await run(settings.webContents, `(() => { const select = ${select}; select.value = "${enabled ? 'multiple' : 'single'}"; select.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await waitFor(async () => (await state()).multipleDocuments === enabled, 'change mode')
  }
  await mode(true)
  const a = await documentFor(first.id)
  await until('!document.querySelector(".session-pane .xterm-screen")', 'launcher relinquishes the CLI')
  const secondId = (await invoke(win, 'createTab', null, p1.id, 'Review changes')).activeTabId
  const b = await documentFor(secondId)
  assert.notEqual(a, b)
  await invoke(win, 'activateTab', first.id)
  assert.equal(toolWindows().length, 2)
  await waitFor(() => a.isFocused(), 'selection focuses existing session')
  await shortcut(a, 'T')
  await until('document.querySelector("#input-dialog-title")?.textContent === "New session"', 'new session shortcut opens launcher dialog')
  await ui('document.querySelector(".input-dialog-actions button").click()')
  await until('!document.querySelector(".input-dialog")', 'cancel new session')
  await invoke(win, 'activateTab', first.id)
  console.log('[documents] separate windows and refocus')
  await action(a, { type: 'add', kind: 'local' })
  const terminal = (await project(a)).tabs.find(t => t.kind === 'local')
  const read = w => invoke(w, 'toolTerminal', p1.id, { action: 'read', id: terminal.id })
  await waitFor(async () => (await read(a).catch(() => null))?.status === 'running', 'tool terminal', a.webContents)
  const generation = (await read(a)).generation
  await action(b, { type: 'add', kind: 'folder' })
  assert.deepEqual((await project(b)).tabs.map(t => t.kind), ['folder'])
  b.focus()
  await waitFor(() => b.isFocused(), 'focus the second document')
  const hideTabs = 'document.querySelector(\'.workspace-tools button[aria-label="Hide tabs"]\')'
  await until(hideTabs, 'show the second document panel', b.webContents)
  await run(b.webContents, `{ const button = ${hideTabs}; button.focus(); button.click() }`)
  await until('document.activeElement.matches(".session-window .xterm-helper-textarea")', 'hiding tools returns focus to the document CLI', b.webContents)
  await action(b, { type: 'visible', visible: true })
  assert.equal((await project(a)).activeId, terminal.id)
  assert.equal((await project(win)).tabs.length, 0)
  await assert.rejects(read(b), /does not belong/)
  await assert.rejects(action(b, { type: 'close', id: terminal.id }), /unavailable/)
  await assert.rejects(invoke(b, 'toolsAction', p2.id, { type: 'add', kind: 'git' }), /another window/)
  const thirdId = (await invoke(win, 'createTab', null, p2.id, 'Review changes')).activeTabId
  const c = await documentFor(thirdId)
  assert.equal(b.getTitle(), `${p1.name} - Review changes — Copilot CLI Desktop`)
  assert.equal(c.getTitle(), `${p2.name} - Review changes — Copilot CLI Desktop`)
  await invoke(c, 'toolsAction', p2.id, { type: 'add', kind: 'folder' })
  assert.equal((await state()).activeProfileId, p2.id)
  assert.equal((await read(a)).generation, generation, 'other workspace keeps its live terminal')
  const folder = (await project(b)).activeId
  assert.equal((await invoke(b, 'openWorkspaceFolderFile', p1.id, folder, 'note.md')).ok, true)
  assert.equal((await state()).activeProfileId, p2.id, 'opening a file stays local to its document')
  await invoke(win, 'unloadTab', thirdId)
  await waitFor(() => c.isDestroyed(), 'unload closes the document')
  await invoke(win, 'activateTab', first.id)
  await waitFor(() => a.isFocused(), 'return to first workspace')
  const pages = []
  for (const w of [a, b]) {
    await action(w, { type: 'add', kind: 'browser' })
    const page = (await project(w)).tabs.find(t => t.kind === 'browser')
    assert.ok(page.detached && page.resource, 'private browser uses a native window')
    pages.push(page)
  }
  assert.notEqual(pages[0].pageId, pages[1].pageId)
  await assert.rejects(action(b, { type: 'select', id: pages[0].id }), /unavailable/)
  await action(a, { type: 'select', id: pages[0].id })
  const page = webContents.fromId(pages[0].pageId)
  // A newly created tab has no renderer for keyboard input until its first navigation.
  await page.loadURL('about:blank')
  await waitFor(() => { page.focus(); return page.isFocused() }, 'focus native browser page')
  for (const type of ['keyDown', 'keyUp']) page.sendInputEvent({ type, keyCode: 'G', modifiers: ['control', 'shift'] })
  await until('document.querySelector(".tool-git-host:not([hidden])")', 'browser shortcut targets owning session', a.webContents)
  assert.ok(!(await project(win)).tabs.some(t => t.kind === 'git'))
  assert.ok(!(await project(b)).tabs.some(t => t.kind === 'git'))
  await action(a, { type: 'close', id: (await project(a)).activeId })
  await action(a, { type: 'close', id: pages[0].id })
  assert.ok((await project(b)).tabs.some(t => t.id === pages[1].id && t.detached))
  await action(b, { type: 'close', id: pages[1].id })
  console.log('[documents] background workspace, unload and independent browser windows')
  for (const w of [a, b]) {
    await invoke(w, 'openFile', { profileId: p1.id, folder: workspace }, 'note.md')
    await until('document.querySelector(".tool-file-host:not([hidden])")', 'document file', w.webContents)
  }
  const file = (await project(a)).activeId
  assert.notEqual(file, (await project(b)).activeId)
  await action(a, { type: 'pop-out', id: file })
  await waitFor(() => toolWindows().length === 3, 'detached file')
  const detached = toolWindows().find(w => w !== a && w !== b)
  await until('document.querySelector(".tool-window")', 'file window', detached.webContents)
  await run(detached.webContents, `[...document.querySelectorAll('.tool-window-header button')].find(b => b.textContent === 'Return to panel').click()`)
  await waitFor(() => detached.isDestroyed(), 'file returns')
  assert.equal((await project(a)).activeId, file)
  console.log('[documents] private tools, rejected cross-window requests, file return')
  a.close()
  await waitFor(() => a.isDestroyed(), 'close document')
  assert.equal((await state()).tabs.find(t => t.id === first.id).processId, pid)
  assert.equal(toolWindows().length, 1)
  await invoke(win, 'activateTab', first.id)
  let reopened = await documentFor(first.id)
  console.log('[documents] reopened')
  assert.equal((await read(reopened)).generation, generation)
  await action(reopened, { type: 'pop-out', id: terminal.id })
  await waitFor(() => toolWindows().length === 3, 'detached terminal')
  const shell = toolWindows().find(w => w !== reopened && w !== b)
  await until('document.querySelector(".tool-window .xterm-screen")', 'terminal window', shell.webContents)
  assert.equal((await invoke(shell, 'toolWindowState')).promptTarget.id, first.id)
  reopened.close()
  await waitFor(() => reopened.isDestroyed(), 'owner closes with terminal still detached')
  assert.equal((await invoke(shell, 'insertToolPrompt', { tabId: secondId, text: 'WRONG_SESSION' })).result, 'refused')
  assert.equal((await invoke(shell, 'insertToolPrompt', { tabId: first.id, text: 'DOCUMENT_TOOL_CONTEXT' })).result, 'pasted')
  reopened = await documentFor(first.id)
  await until('document.body.innerText.includes("DOCUMENT_TOOL_CONTEXT")', 'pasted into reopened document', reopened.webContents)
  await run(shell.webContents, `[...document.querySelectorAll('.tool-window-header button')].find(b => b.textContent === 'Return to panel').click()`)
  await waitFor(() => shell.isDestroyed(), 'terminal returns')
  assert.equal((await read(reopened)).generation, generation)
  console.log('[documents] tool prompt routed to reopened session')
  execFileSync('git', ['add', 'note.md'], { cwd: workspace })
  await shortcut(reopened, 'G', true)
  const box = 'document.querySelector(\'.tool-git-host:not([hidden]) [aria-label="Commit message"]\')'
  await until(box, 'Git commit message', reopened.webContents)
  console.log('[documents] Git ready')
  const typeDraft = text => `const input=${box};Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(input,${JSON.stringify(text)});input.dispatchEvent(new Event('input',{bubbles:true}))`
  // A workspace terminal stays mounted in the launcher through both switches.
  await action(win, { type: 'add', kind: 'local' })
  const shared = (await project(win)).activeId
  const sharedScreen = `document.querySelector('#tool-content-${shared} .xterm-screen')`
  await until(sharedScreen, 'shared terminal mounted')
  await ui(`window.sharedScreen = ${sharedScreen}; true`)
  await run(reopened.webContents, `(() => {${typeDraft('my unsaved draft')}})()`)
  await writeFile(join(directory, 'document.png'), (await reopened.webContents.capturePage()).toPNG())
  await mode(false)
  await waitFor(() => toolWindows().length === 0, 'all docked')
  await invoke(win, 'activateTab', first.id)
  await until(`${box}?.value === 'my unsaved draft'`, 'draft returned to launcher')
  assert.equal(await ui(`window.sharedScreen === ${sharedScreen}`), true)
  assert.equal((await read(win)).generation, generation)
  assert.equal((await state()).tabs.find(t => t.id === first.id).processId, pid)
  await mode(true)
  const again = await documentFor(first.id)
  await until(`${box}?.value === 'my unsaved draft'`, 'draft transferred to session', again.webContents)
  assert.equal(await ui(`window.sharedScreen === ${sharedScreen}`), true)
  await action(win, { type: 'close', id: shared })
  const unloading = await documentFor(secondId)
  await action(unloading, { type: 'add', kind: 'git' })
  await until(box, 'second Git tab', unloading.webContents)
  await run(unloading.webContents, `(() => {${typeDraft('saved by unload')}})()`)
  await invoke(win, 'unloadTab', secondId)
  await waitFor(() => unloading.isDestroyed(), 'unload closes document with Git')
  await invoke(win, 'restartTab', secondId)
  const other = await documentFor(secondId)
  await until(`${box}?.value === 'saved by unload'`, 'unload preserves Git draft', other.webContents)
  console.log('[documents] shared terminal stays mounted and Git survives unload')
  other.webContents.forcefullyCrashRenderer()
  await waitFor(() => other.isDestroyed(), 'crash closes the window')
  await invoke(win, 'unloadTab', secondId)
  assert.equal(toolWindows().length, 1)
  await action(again, { type: 'close', id: terminal.id })
  // A closed workspace Git tab retains its own draft. It must not overwrite an incoming session tab,
  // including when tools-changed renders before the promote IPC reply resolves.
  for (const [index, message] of ['first moved draft', 'second moved draft'].entries()) {
    const id = (await project(again)).activeId
    const holdReply = index === 1
    const originalAction = ProjectToolService.prototype.action
    let releasePromote
    let promoteReplyHeld = false
    if (holdReply) {
      const holdPromise = new Promise(resolve => { releasePromote = resolve })
      ProjectToolService.prototype.action = async function (profileId, request, actor) {
        const result = await originalAction.call(this, profileId, request, actor)
        if (request?.type === 'promote' && request.id === id) {
          promoteReplyHeld = true
          await holdPromise
        }
        return result
      }
    }
    try {
      await run(again.webContents, `(() => {
        ${typeDraft(message)}
        document.querySelector('[title="Move this tab to the shared workspace"]').click()
      })()`)
      await until(`${box}?.value === ${JSON.stringify(message)}`, 'latest edit transfers to workspace')
      assert.equal((await project(win)).activeId, id)
      assert.ok(Object.values((await invoke(win, 'gitDraftsRead', p1.id, id)).messages).includes(message))
      assert.ok(!(await project(again)).tabs.some(tab => tab.kind === 'git'))
      if (holdReply) {
        await waitFor(() => promoteReplyHeld, 'promote IPC reply held after tools-changed')
        await waitFor(async () => await run(again.webContents, `(() => {
          const hosts = [...document.querySelectorAll('.tool-git-host')]
          return hosts.length === 1 && hosts[0].hidden === true
        })()`), 'departing Git host hidden while promote reply is still pending', again.webContents)
        releasePromote()
        await waitFor(async () => (await run(again.webContents, 'document.querySelectorAll(".tool-git-host").length')) === 0, 'moved Git view removed after held reply resolves', again.webContents)
      }
      await action(again, { type: 'add', kind: 'git' })
      await until(box, 'new session Git tab', again.webContents)
      assert.equal(await run(again.webContents, box + '.value'), '', 'a moved draft belongs only to the workspace')
      await action(win, { type: 'close', id })
      await until(`!${box}`, 'workspace Git tab closed')
    } finally {
      ProjectToolService.prototype.action = originalAction
      releasePromote?.()
    }
  }
  await shortcut(again, 'W')
  await waitFor(() => again.isDestroyed(), 'close shortcut closes the window')
  assert.equal((await state()).tabs.find(t => t.id === first.id).processId, pid)
  await mode(false)
  console.log('[documents] PASS: same CLI, tool PTY and Git draft, crash, unload and mode switches', directory)
}
