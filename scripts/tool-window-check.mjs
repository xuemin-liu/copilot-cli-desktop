// Actual-app check: Git, File and terminal tabs of the workspace panel open in a window of their own and come back.
// Covers the handoffs in both directions: terminal output, input and its split pane follow the window that shows it
// (also after the main window switches project); a File tab's watch survives moving; a Git tab gets repository
// changes in its window and its typed commit message survives a frame close, Return and pop-out without any wait.
import assert from 'node:assert/strict'
import net from 'node:net'
import { spawn, execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const out = resolve('test-results/tool-window')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
if (!process.versions.electron) {
  await mkdir(out, { recursive: true })
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const desktopRun = process.argv.includes('--desktop-control') ? await mkdtemp(join(out, 'desktop-')) : null
  if (desktopRun) env.DESKTOP_CHECK_DIRECTORY = desktopRun
  const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { env, stdio: 'inherit', windowsHide: true })
  const timer = setTimeout(() => child.kill(), 240_000)
  try { assert.equal(await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) }), 0) }
  finally { clearTimeout(timer) }
  if (desktopRun) {
    const result = JSON.parse(await readFile(join(desktopRun, 'result.json'), 'utf8'))
    assert.equal(result.passed, true)
    if (process.platform === 'linux') {
      assert.ok(result.cleanup?.length)
      for (let i = 0; i < 100 && result.cleanup.some(path => existsSync(path)); i++) await delay(50)
      assert.deepEqual(result.cleanup.filter(path => existsSync(path)), [], 'Quit left a running display or app')
      console.log('[linux-gui] quitting Desktop removed the last display, app and runtime')
    }
  }
} else {
  const { app, BrowserWindow, dialog, ipcMain, screen } = await import('electron')
  // If the launcher is gone (a timeout killed it), its pipes are broken: stop the run rather than raise an error dialog for each write.
  for (const stream of [process.stdout, process.stderr]) stream.on('error', error => { if (error?.code === 'EPIPE') app.exit(1) })
  const directory = process.argv.includes('--desktop-control') && process.env.DESKTOP_CHECK_DIRECTORY || join(out, `run-${Date.now()}`)
  delete process.env.DESKTOP_CHECK_DIRECTORY
  app.setPath('userData', join(directory, 'userdata'))
  void run().catch(error => { console.error(error); app.exit(1) })
  async function run() {
    await mkdir(join(directory, 'userdata'), { recursive: true })
    await mkdir(join(directory, 'copilot-home'), { recursive: true })
    process.env.COPILOT_HOME = join(directory, 'copilot-home')
    process.env.COPILOT_DISABLE_KEYTAR = '1'
    const workspace = join(directory, 'workspace'); await mkdir(workspace)
    await writeFile(join(directory, 'copilot-home', 'config.json'), JSON.stringify({ trustedFolders: [workspace, directory] }))
    const { createCheckModelServer } = await import('./check-model-server.mjs')
    let promptsSubmitted = 0
    const model = createCheckModelServer({ reply: request => {
      if (JSON.stringify(request.messages ?? []).includes('TOOL_CONTEXT')) promptsSubmitted++
    } })
    await new Promise(resolve => model.listen(0, '127.0.0.1', resolve))
    Object.assign(process.env, { COPILOT_OFFLINE: 'true', COPILOT_PROVIDER_TYPE: 'openai', COPILOT_MODEL: 'ui-check-model',
      COPILOT_PROVIDER_BASE_URL: `http://127.0.0.1:${model.address().port}/v1`, OPENAI_API_KEY: 'tool-window-fixture-only' })
    const originalDialog = dialog.showMessageBox
    let confirmPrompt = async () => ({ response: 1 })
    dialog.showMessageBox = (...args) => {
      const title = args.at(-1)?.title
      if (title === 'Add to session prompt') return confirmPrompt()
      if (title === 'Trust SSH host?') return Promise.resolve({ response: 1 })
      return originalDialog(...args)
    }
    execFileSync('git', ['init', '-q'], { cwd: workspace, stdio: 'pipe' })
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '--allow-empty', '-m', 'start'], { cwd: workspace, stdio: 'pipe' })
    await writeFile(join(workspace, 'note.md'), 'first version\n')
    const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
    const p1 = createWorkspaceProfile(workspace), p2 = createWorkspaceProfile(directory)
    p1.tabs = [{ title: p1.name, lastSessionId: null }]
    await writeDesktopConfig(join(directory, 'userdata', 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG, profiles: [p1, p2], activeProfileId: p1.id,
      closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false })
    await import('../dist/src/main/main.js')
    await app.whenReady()
    let win
    for (let index = 0; index < 150 && !win; index++) { win = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('index.html')); if (!win) await delay(100) }
    assert.ok(win)
    win.setContentSize(1500, 900)
    const run = (contents, code) => contents.executeJavaScript(code).catch(error => { throw new Error(`${error}\n${code}`) })
    const ui = code => run(win.webContents, code)
    const waitFor = async (test, label, contents = win.webContents) => {
      const end = Date.now() + 45_000 // generous: reviewers run this while other Electron checks load the machine
      while (Date.now() < end) { if (await test()) return; await delay(40) }
      if (!contents.isDestroyed()) await writeFile(join(directory, 'failure.png'), (await contents.capturePage()).toPNG())
      throw new Error(`Timed out: ${label}${contents.isDestroyed() ? '' : `\n${await run(contents, 'document.body.innerText').catch(() => '')}`}`)
    }
    const until = (code, label, contents = win.webContents) => waitFor(async () => Boolean(await run(contents, `Boolean(${code})`)), label, contents)
    const P = JSON.stringify(p1.id)
    const project = async () => (await ui('window.copilotDesktop.toolsState()')).projects.find(entry => entry.profileId === p1.id)
    const tabOf = async id => (await project()).tabs.find(tab => tab.id === id)
    const toolWindows = () => BrowserWindow.getAllWindows().filter(window => window !== win && !window.isDestroyed() && window.webContents.getURL().endsWith('index.html'))
    const popOut = async (id, label, drag = false) => {
      await until(`document.querySelector('.workspace-tools:not([hidden]) [title="Open in new window"]')`, `${label}: open-in-window button`)
      const before = new Set(toolWindows())
      if (drag) {
        await ui(`(() => {
          const item = document.querySelector('[data-tab-id="${id}"]').closest('.tool-tab')
          const dataTransfer = new DataTransfer()
          item.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer }))
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
          item.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer, clientX: -10, clientY: -10, screenX: 50, screenY: 50 }))
        })()`)
        assert.equal((await tabOf(id)).detached, undefined, 'Escape cancels the tool drag')
        await ui(`(() => {
          const item = document.querySelector('[data-tab-id="${id}"]').closest('.tool-tab')
          const dataTransfer = new DataTransfer()
          item.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer }))
          item.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer, clientX: -10, clientY: -10, screenX: 50, screenY: 50 }))
        })()`)
      } else await ui(`document.querySelector('.workspace-tools:not([hidden]) [title="Open in new window"]').click()`)
      let window
      await waitFor(() => (window = toolWindows().find(entry => !before.has(entry))), `${label}: its window opens`)
      await waitFor(() => !window.webContents.isLoading(), `${label}: window loads`, window.webContents)
      await until('document.querySelector(".tool-window")', `${label}: tool window renders`, window.webContents)
      assert.equal((await tabOf(id)).detached, true, `${label}: tab is detached`)
      await until(`!document.querySelector('#tool-content-${id}')`, `${label}: panel no longer renders the tab`)
      return window
    }
    const closed = window => waitFor(() => window.isDestroyed(), 'window closes')
    const result = {}
    await until('document.querySelector(".session-pane")', 'initial CLI tab')
    if (process.argv.includes('--desktop-control')) {
      try {
        const { checkDesktopSessions } = await import('./desktop-session-check.mjs')
        const cleanup = await checkDesktopSessions({ win, ui, run, until, waitFor, p1, workspace, directory })
        await writeFile(join(directory, 'result.json'), JSON.stringify({ passed: true, platform: process.platform, cleanup }))
      } finally {
        model.closeAllConnections()
        model.close()
        app.quit()
      }
      return
    }
    if (process.argv.includes('--documents')) {
      try {
        const { checkDocuments } = await import('./document-windows-check.mjs')
        await checkDocuments({ win, ui, run, until, waitFor, toolWindows, p1, p2, workspace, directory })
      } finally {
        model.closeAllConnections()
        model.close()
        app.quit()
      }
      return
    }
    await ui('(async()=>{for(const tab of (await window.copilotDesktop.getState()).tabs) await window.copilotDesktop.unloadTab(tab.id)})()')
    try {
      if (process.argv.includes('--git-navigation')) {
        // Open the real Git tool window with two different diffs for the same path.
        const git = (...args) => execFileSync('git', args, { cwd: workspace, stdio: 'pipe' })
        const path = join(workspace, 'navigation.txt')
        const lines = Array.from({ length: 360 }, (_, i) => `line ${i + 1}\n`)
        await writeFile(path, lines.join(''))
        git('add', 'navigation.txt')
        git('-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-qm', 'baseline')
        lines[1] = 'staged start\n'
        lines[359] = 'staged end\n'
        await writeFile(path, lines.join(''))
        git('add', 'navigation.txt')
        lines[120] = ''
        lines[269] = 'working tree edit\n'
        await writeFile(path, lines.join(''))
        await ui(`window.copilotDesktop.toolsAction(${P}, {type:'add',kind:'git'})`)
        const tab = (await project()).tabs.find(item => item.kind === 'git')
        const { webContents: contents } = await popOut(tab.id, 'Git navigation')
        const entries = `[...document.querySelectorAll('.git-entry')].filter(button => button.innerText.includes('navigation.txt'))`
        await until(`${entries}.length === 2`, 'staged and working tree entries in the detached panel', contents)
        const count = 'document.querySelector(".git-change-count")?.innerText'
        const next = 'document.querySelector(\'[aria-label="Next change"]\')'
        const visible = text => `(() => {
          const row = [...document.querySelectorAll('.git-diff-code')].find(line => line.textContent === ${JSON.stringify(text)})
          const view = document.querySelector('.git-diff-lines').getBoundingClientRect()
          return row && row.getBoundingClientRect().top >= view.top && row.getBoundingClientRect().bottom <= view.bottom
        })()`
        await run(contents, `${entries}[0].click()`)
        await until('document.querySelector(".git-diff-side")?.innerText === "staged" && document.querySelector(".git-diff-lines")', 'staged changes only', contents)
        assert.equal(await run(contents, `!!${next}`), false)
        await run(contents, 'document.querySelector(".git-diff-whole-file").click()')
        await until(`${count} === '2 changes' && document.querySelectorAll('.git-change-marker').length === 2`, 'staged whole file', contents)
        await run(contents, 'document.querySelectorAll(".git-change-marker")[1].click()')
        await until(`${count} === '2 of 2' && ${visible('+staged end')}`, 'staged marker at the end', contents)
        await run(contents, `${next}.click()`)
        await until(`${count} === '1 of 2' && ${visible('+staged start')}`, 'wrap to first staged edit', contents)
        await run(contents, `${entries}[1].click()`)
        await until(`${count} === '2 changes' && document.querySelector('.git-change-deletion')`, 'new working tree destinations', contents)
        await run(contents, `${next}.click()`)
        await until(`${count} === '1 of 2' && ${visible('-line 121')}`, 'deleted line in the working tree', contents)
        await run(contents, 'document.querySelectorAll(".git-change-marker")[1].click()')
        await until(`${count} === '2 of 2' && ${visible('+working tree edit')}`, 'working tree replacement', contents)
        assert.equal(await run(contents, '!!document.querySelector(".git-diff-cursor")'), false)
        console.log('Detached Git window passed staged and working tree change navigation.')
        return
      }
      // ---- Terminal with a split pane -------------------------------------------------------------------
      await ui(`window.copilotDesktop.toolsAction(${P}, {type:'add',kind:'local'})`)
      const terminal = (await project()).tabs.find(tab => tab.kind === 'local')
      const T = JSON.stringify(terminal.id)
      const read = (contents, id = terminal.id) => run(contents, `window.copilotDesktop.toolTerminal(${P}, {action:'read', id:${JSON.stringify(id)}})`)
      await waitFor(async () => (await read(win.webContents)).status === 'running', 'terminal runs')
      const split = (await ui(`window.copilotDesktop.toolTerminal(${P}, {action:'split', id:${T}})`)).id
      await waitFor(async () => (await read(win.webContents, split)).status === 'running', 'split pane runs')
      const generation = (await read(win.webContents)).generation
      let tw = await popOut(terminal.id, 'terminal', true)
      const area = screen.getDisplayMatching(tw.getBounds()).workArea
      tw.setBounds({ x: area.x + 20, y: area.y + 20, width: 680, height: 510 })
      const savedBounds = tw.getNormalBounds()
      await waitFor(async () => {
        const data = await readFile(join(directory, 'userdata', 'workspace-tool-tabs-v2.json'), 'utf8').catch(() => '')
        if (!data) return false
        const saved = JSON.parse(data).projects.find(project => project.profileId === p1.id)?.tabs.find(tab => tab.id === terminal.id)?.windowBounds
        return saved && Object.entries(savedBounds).every(([key, value]) => Math.abs(saved[key] - value) <= 1)
      }, 'normal bounds are saved to the workspace manifest')
      await until('document.querySelector(".tool-window .tool-terminal-panel .xterm")', 'terminal shows in its window', tw.webContents)
      // The main window's view of it is refused; a late fit from it is a harmless no-op.
      await assert.rejects(read(win.webContents), /own window/)
      assert.deepEqual(await ui(`window.copilotDesktop.toolTerminal(${P}, {action:'resize', id:${T}, cols:80, rows:24})`), { ok: true })
      await assert.rejects(ui(`window.copilotDesktop.toolTerminal(${P}, {action:'write', id:${JSON.stringify(split)}, text:'x'})`), /own window/)
      // The main window moves to another project; the window keeps its terminal.
      await ui(`window.copilotDesktop.activateProfile(${JSON.stringify(p2.id)})`)
      await run(tw.webContents, `window.copilotDesktop.toolTerminal(${P}, {action:'write', id:${T}, text:'echo TOOLWIN_MAIN\\r'})`)
      await run(tw.webContents, `window.copilotDesktop.toolTerminal(${P}, {action:'write', id:${JSON.stringify(split)}, text:'echo TOOLWIN_SPLIT\\r'})`)
      await waitFor(async () => (await read(tw.webContents)).output.includes('TOOLWIN_MAIN'), 'window types into its terminal', tw.webContents)
      await waitFor(async () => (await read(tw.webContents, split)).output.includes('TOOLWIN_SPLIT'), 'window types into the split pane', tw.webContents)
      await until('document.querySelector(".tool-window .xterm-rows")?.innerText.includes("TOOLWIN_MAIN")', 'pushed output reaches the window', tw.webContents)
      // Ctrl+W belongs to the shell in a terminal window (delete word): the window stays and the tab stays out.
      tw.focus(); tw.webContents.focus()
      await run(tw.webContents, `document.querySelector('.tool-window .xterm-helper-textarea').focus()`)
      for (const type of ['keyDown', 'keyUp']) tw.webContents.sendInputEvent({ type, keyCode: 'W', modifiers: ['control'] })
      await delay(600)
      assert.equal(tw.isDestroyed(), false, 'Ctrl+W in a terminal window does not return the tab')
      assert.equal((await tabOf(terminal.id)).detached, true)
      const addToPrompt = await run(tw.webContents, `document.querySelector('.tool-window button[title="Open a session in this workspace first"]')?.disabled`)
      assert.equal(addToPrompt, true, 'Add to prompt is off while the workspace has no eligible session')
      await assert.rejects(ui(`window.copilotDesktop.insertToolPrompt({tabId:'tab-1',text:'Wrong sender'})`), /Invalid tool prompt request/)
      // Another window may not reach this terminal.
      await assert.rejects(run(tw.webContents, `window.copilotDesktop.toolsAction(${JSON.stringify(p2.id)}, {type:'add',kind:'local'})`), /own tab|Invalid tools request/)
      await ui(`window.copilotDesktop.activateProfile(${P})`)
      const created = await ui(`window.copilotDesktop.createTab('new', ${P})`)
      const target = JSON.stringify(created.activeTabId)
      await until('document.body.innerText.includes("open sidebar")', 'target CLI prompt ready')
      await waitFor(async () => (await run(tw.webContents, 'window.copilotDesktop.toolWindowState()')).promptTarget?.id === created.activeTabId, 'detached tool sees the new target', tw.webContents)
      confirmPrompt = async () => ({ response: 0 })
      assert.deepEqual(await run(tw.webContents, `window.copilotDesktop.insertToolPrompt({tabId:${target},text:'CANCELLED_TOOL_CONTEXT'})`), { result: 'cancelled' })
      confirmPrompt = async () => ({ response: 1 })
      assert.deepEqual(await run(tw.webContents, `window.copilotDesktop.insertToolPrompt({tabId:${target},text:'DOCKED_TOOL_CONTEXT'})`), { result: 'pasted' })
      await until('document.body.innerText.includes("DOCKED_TOOL_CONTEXT")', 'confirmed text reaches the docked prompt')
      await ui(`window.copilotDesktop.popOutTab(${target})`)
      let sessionWindow
      await waitFor(() => (sessionWindow = toolWindows().find(window => window !== tw)), 'session opens in its own window')
      await until('document.body.innerText.includes("DOCKED_TOOL_CONTEXT")', 'detached session prompt ready', sessionWindow.webContents)
      assert.deepEqual(await run(tw.webContents, `window.copilotDesktop.insertToolPrompt({tabId:${target},text:'POPPED_TOOL_CONTEXT'})`), { result: 'pasted' })
      await until('document.body.innerText.includes("POPPED_TOOL_CONTEXT")', 'confirmed text reaches the popped-out prompt', sessionWindow.webContents)
      confirmPrompt = async () => {
        await ui(`window.copilotDesktop.unloadTab(${target})`)
        return { response: 1 }
      }
      assert.equal((await run(tw.webContents, `window.copilotDesktop.insertToolPrompt({tabId:${target},text:'STALE_TOOL_CONTEXT'})`)).result, 'refused')
      assert.equal(promptsSubmitted, 0, 'pasting the confirmed text does not submit a prompt')
      confirmPrompt = async () => ({ response: 1 })
      result.promptHandoff = true
      // Return to panel: the window goes, the tab is docked and shown, the same process keeps running.
      await run(tw.webContents, `[...document.querySelectorAll('.tool-window-header button')].find(b => b.textContent === 'Return to panel').click()`)
      await closed(tw)
      await waitFor(async () => !(await tabOf(terminal.id)).detached && (await project()).activeId === terminal.id, 'terminal docked and selected')
      await until(`document.querySelector('#tool-content-${terminal.id}:not([hidden]) .xterm')`, 'panel shows the terminal again')
      assert.equal((await read(win.webContents)).generation, generation, 'the shell was never restarted')
      assert.ok((await read(win.webContents)).output.includes('TOOLWIN_MAIN'))
      // A frame close docks it too.
      tw = await popOut(terminal.id, 'terminal again')
      await waitFor(() => Object.entries(savedBounds).every(([key, value]) => Math.abs(tw.getNormalBounds()[key] - value) <= 1), 'terminal window reopens at its normal bounds', tw.webContents)
      tw.close(); await closed(tw)
      await waitFor(async () => !(await tabOf(terminal.id)).detached, 'frame close docks the terminal')
      assert.equal((await read(win.webContents)).generation, generation)
      result.terminal = true

      // ---- File tab: its watch follows the window that shows it ---------------------------------------
      await ui(`window.copilotDesktop.openFile({profileId:${P}, folder:${JSON.stringify(workspace)}}, 'note.md')`)
      const file = (await project()).tabs.find(tab => tab.kind === 'file')
      await until(`document.querySelector('#tool-content-${file.id}:not([hidden])')?.innerText.includes('first version')`, 'file shows in the panel')
      let fw = await popOut(file.id, 'file')
      await until('document.querySelector(".tool-window .file-panel")?.innerText.includes("first version")', 'file shows in its window', fw.webContents)
      await assert.rejects(ui(`window.copilotDesktop.fileRead(${P}, ${JSON.stringify(file.id)})`), /another window/)
      // A late stop from the main window does not stop the window's watch.
      await ui(`window.copilotDesktop.fileWatch(${P}, ${JSON.stringify(file.id)}, false)`)
      await delay(300)
      await writeFile(join(workspace, 'note.md'), 'second version\n')
      await until('document.querySelector(".tool-window .file-panel")?.innerText.includes("second version")', 'the window sees the file change', fw.webContents)
      fw.close(); await closed(fw)
      await waitFor(async () => !(await tabOf(file.id)).detached, 'frame close docks the file')
      await ui(`window.copilotDesktop.toolsAction(${P}, {type:'select', id:${JSON.stringify(file.id)}})`)
      await until(`document.querySelector('#tool-content-${file.id}:not([hidden])')?.innerText.includes('second version')`, 'file shows in the panel again')
      await delay(300)
      await writeFile(join(workspace, 'note.md'), 'third version\n')
      await until(`document.querySelector('#tool-content-${file.id}:not([hidden])')?.innerText.includes('third version')`, 'the panel watches it again')
      result.file = true

      // ---- Git tab: repository changes reach its window; drafts survive every way of moving ---------------
      // A staged file, so the commit box (and Draft with Copilot) shows.
      execFileSync('git', ['add', 'note.md'], { cwd: workspace, stdio: 'pipe' })
      await ui(`window.copilotDesktop.toolsAction(${P}, {type:'add',kind:'git'})`)
      const git = (await project()).tabs.find(tab => tab.kind === 'git')
      const box = '[aria-label="Commit message"]'
      const type = (contents, text) => run(contents, `(() => { const box = document.querySelector('${box}'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(box, ${JSON.stringify(text)}); box.dispatchEvent(new Event('input', { bubbles: true })); })()`)
      const message = contents => run(contents, `document.querySelector('${box}')?.value`)
      await until(`document.querySelector('.tool-git-host:not([hidden]) ${box}')`, 'Git panel ready')
      await type(win.webContents, 'typed in the panel')
      let gw = await popOut(git.id, 'git')
      await until(`document.querySelector('${box}')`, 'Git panel ready in its window', gw.webContents)
      await waitFor(async () => await message(gw.webContents) === 'typed in the panel', 'pop-out carries the draft', gw.webContents)
      await writeFile(join(workspace, 'fresh.txt'), 'new file\n')
      gw.focus()
      await until('document.querySelector(".tool-window .git-panel")?.innerText.includes("fresh.txt")', 'repository change reaches the window', gw.webContents)
      assert.equal(await run(gw.webContents, `[...document.querySelectorAll('button')].find(b => b.textContent === 'Draft with Copilot')?.title`), 'Open a session in this workspace first', 'Draft with Copilot says why it is off')
      assert.equal(await run(gw.webContents, `[...document.querySelectorAll('button')].find(b => b.textContent === 'Draft with Copilot')?.disabled`), true)
      // The last keystroke, then the frame closes at once: no debounce wait.
      await type(gw.webContents, 'typed in the window, then closed')
      gw.close(); await closed(gw)
      await waitFor(async () => !(await tabOf(git.id)).detached, 'frame close docks Git')
      await ui(`window.copilotDesktop.toolsAction(${P}, {type:'select', id:${JSON.stringify(git.id)}})`)
      await waitFor(async () => await message(win.webContents) === 'typed in the window, then closed', 'frame close keeps the last edit')
      // Return to panel keeps the last edit too.
      gw = await popOut(git.id, 'git again')
      await until(`document.querySelector('${box}')`, 'Git panel ready again', gw.webContents)
      await type(gw.webContents, 'typed, then returned')
      await run(gw.webContents, `[...document.querySelectorAll('.tool-window-header button')].find(b => b.textContent === 'Return to panel').click()`)
      await closed(gw)
      await waitFor(async () => await message(win.webContents) === 'typed, then returned', 'Return keeps the last edit')
      // And a pop-out right after typing in the panel.
      await type(win.webContents, 'typed, then popped out')
      gw = await popOut(git.id, 'git third')
      await waitFor(async () => await message(gw.webContents) === 'typed, then popped out', 'pop-out right after typing keeps it', gw.webContents)
      // Amend and a saved diff comment move with the tab: the destination amends (not a new commit) and shows the comment.
      const buttonText = (contents, prefix) => run(contents, `[...document.querySelectorAll('button')].find(b => b.textContent.startsWith(${JSON.stringify(prefix)}))?.textContent ?? null`)
      const openNote = contents => run(contents, `[...document.querySelectorAll('.git-entry')].find(b => b.innerText.includes('note.md')).click()`)
      await run(gw.webContents, `document.querySelector('.git-amend-toggle input').click()`)
      await waitFor(async () => (await buttonText(gw.webContents, 'Amend commit')) !== null, 'amend turned on in the window', gw.webContents)
      await openNote(gw.webContents)
      await until('document.querySelector(".git-diff-gutter")', 'diff shown in the window', gw.webContents)
      await run(gw.webContents, `document.querySelector('.git-diff-gutter').click()`)
      await until('document.querySelector(".git-diff-comment-input")', 'comment editor', gw.webContents)
      await run(gw.webContents, `(() => { const box = document.querySelector('.git-diff-comment-input'); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, 'carried comment'); box.dispatchEvent(new Event('input', { bubbles: true })); })()`)
      await run(gw.webContents, `[...document.querySelectorAll('.git-diff-comment-actions button')].find(b => b.textContent === 'Save').click()`)
      await until('document.querySelector(".git-diff-comment-text")?.textContent === "carried comment"', 'comment saved in the window', gw.webContents)
      // The saved state reaches the panel after its repositories are listed: it is still placed.
      const handlers = ipcMain._invokeHandlers
      assert.ok(handlers?.get('desktop:git-drafts-read'), 'the drafts read handler can be delayed for this step')
      const readDrafts = handlers.get('desktop:git-drafts-read')
      let delayedReads = 0
      handlers.set('desktop:git-drafts-read', async (...args) => {
        delayedReads++
        await until(`document.querySelector('.tool-git-host:not([hidden]) .git-entry')`, 'repositories listed before the saved state arrives')
        await delay(300)
        return readDrafts(...args)
      })
      try {
        await run(gw.webContents, `[...document.querySelectorAll('.tool-window-header button')].find(b => b.textContent === 'Return to panel').click()`)
        await closed(gw)
        await waitFor(async () => (await buttonText(win.webContents, 'Amend commit')) !== null && (await buttonText(win.webContents, 'Commit ')) === null, 'Return keeps Amend on')
      } finally { handlers.set('desktop:git-drafts-read', readDrafts) }
      assert.ok(delayedReads > 0, 'the panel read its saved state after listing repositories')
      assert.equal(await ui(`document.querySelector('.tool-git-host:not([hidden]) .git-amend-toggle input').checked`), true)
      await openNote(win.webContents)
      await until('document.querySelector(".tool-git-host:not([hidden]) .git-diff-comment-text")?.textContent === "carried comment"', 'Return keeps the diff comment')
      gw = await popOut(git.id, 'git fourth')
      await waitFor(async () => (await buttonText(gw.webContents, 'Amend commit')) !== null, 'pop-out keeps Amend on', gw.webContents)
      result.amendAndComments = true
      // HEAD moves after the panel lists its repositories and before the saved state is applied: Amend turns off, never amending the new commit.
      let movedHead = false
      handlers.set('desktop:git-drafts-read', async (...args) => {
        await until(`document.querySelector('.tool-git-host:not([hidden]) .git-entry')`, 'repositories listed before HEAD moves')
        if (!movedHead) {
          movedHead = true
          execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.test', 'commit', '-q', '--allow-empty', '-m', 'moved on'], { cwd: workspace, stdio: 'pipe' })
        }
        return readDrafts(...args)
      })
      try {
        await run(gw.webContents, `[...document.querySelectorAll('.tool-window-header button')].find(b => b.textContent === 'Return to panel').click()`)
        await closed(gw)
        await waitFor(async () => (await ui(`[...document.querySelectorAll('.tool-git-host:not([hidden]) .git-feedback')].some(f => f.innerText.includes('Amend was turned off: the last commit changed'))`)) === true, 'a HEAD change after listing turns the restored Amend off')
        await waitFor(async () => (await buttonText(win.webContents, 'Amend commit')) === null, 'no Amend commit button once HEAD moved')
      } finally { handlers.set('desktop:git-drafts-read', readDrafts) }
      assert.equal(movedHead, true)
      assert.equal(await ui(`document.querySelector('.tool-git-host:not([hidden]) .git-amend-toggle input')?.checked ?? false`), false)
      gw = await popOut(git.id, 'git fifth')
      result.amendHeadMoved = true
      // A switch to another branch at the same commit, also after listing and before the saved state is applied: Amend turns off too.
      await until(`document.querySelector('.git-amend-toggle input')?.checked === false`, 'Amend can be turned on again in the window', gw.webContents)
      await run(gw.webContents, `document.querySelector('.git-amend-toggle input').click()`)
      await waitFor(async () => (await buttonText(gw.webContents, 'Amend commit')) !== null, 'amend turned on again in the window', gw.webContents)
      let switched = false
      handlers.set('desktop:git-drafts-read', async (...args) => {
        await until(`document.querySelector('.tool-git-host:not([hidden]) .git-entry')`, 'repositories listed before the branch changes')
        if (!switched) {
          switched = true
          execFileSync('git', ['switch', '-q', '-c', 'side'], { cwd: workspace, stdio: 'pipe' })
        }
        return readDrafts(...args)
      })
      try {
        await run(gw.webContents, `[...document.querySelectorAll('.tool-window-header button')].find(b => b.textContent === 'Return to panel').click()`)
        await closed(gw)
        await waitFor(async () => (await ui(`[...document.querySelectorAll('.tool-git-host:not([hidden]) .git-feedback')].some(f => f.innerText.includes('Amend was turned off: the branch changed'))`)) === true, 'a branch switch at the same commit turns the restored Amend off')
        await waitFor(async () => (await buttonText(win.webContents, 'Amend commit')) === null, 'no Amend commit button once the branch changed')
      } finally { handlers.set('desktop:git-drafts-read', readDrafts) }
      assert.equal(switched, true)
      gw = await popOut(git.id, 'git sixth')
      result.amendBranchMoved = true
      const gitWork = (...args) => execFileSync('git', args, { cwd: workspace, encoding: 'utf8', stdio: 'pipe' }).trim()
      gitWork('config', 'user.name', 'Tool fixture')
      gitWork('config', 'user.email', 'tool-fixture@example.test')
      await writeFile(join(workspace, 'note.md'), 'new staged note\n')
      gitWork('add', 'note.md', 'fresh.txt')
      await writeFile(join(workspace, 'note.md'), 'later note edit\n')
      await writeFile(join(workspace, 'fresh.txt'), 'later working edit\n')
      await writeFile(join(workspace, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 })
      const stagedNote = "[...document.querySelectorAll('.git-entry')].find(b => b.innerText.includes('note.md'))"
      const selectedAction = "[...document.querySelectorAll('button')].find(b => b.textContent === 'Commit selected staged files…')"
      const selectedDialog = "document.querySelector('.git-selected-confirm')"
      const selectedHead = gitWork('rev-parse', 'HEAD')
      await until(stagedNote, 'staged note in the Git window', gw.webContents)
      await until("[...document.querySelectorAll('.git-entry')].filter(b => b.innerText.includes('fresh.txt')).length === 2", 'excluded staged and working edits are visible', gw.webContents)
      await run(gw.webContents, stagedNote + '.click()')
      await type(gw.webContents, 'Commit only the selected note')
      await until(selectedAction + '?.disabled === false', 'selected Commit action is enabled', gw.webContents)
      await run(gw.webContents, selectedAction + '.click()')
      await until(selectedDialog + '?.innerText.includes("note.md")', 'confirmation names the selected path', gw.webContents)
      assert.equal(await run(gw.webContents, selectedDialog + '.innerText.includes("fresh.txt")'), false)
      await run(gw.webContents, selectedDialog + '.querySelector("button:last-child").click()')
      assert.equal(await message(gw.webContents), 'Commit only the selected note')
      assert.equal(gitWork('rev-parse', 'HEAD'), selectedHead)
      const requestSelectedCommit = async () => {
        await run(gw.webContents, selectedAction + '.click()')
        await until(selectedDialog, 'selected commit confirmation', gw.webContents)
        await run(gw.webContents, selectedDialog + '.querySelector("button:first-child").click()')
        await until('document.querySelector(".git-hooks-actions button")', 'the selected commit asks to approve hooks', gw.webContents)
      }
      await requestSelectedCommit()
      await run(gw.webContents, 'document.querySelector(".git-hooks-actions button:last-child").click()')
      assert.equal(gitWork('rev-parse', 'HEAD'), selectedHead, 'declining hooks created no commit')
      assert.equal(await message(gw.webContents), 'Commit only the selected note')
      await requestSelectedCommit()
      await run(gw.webContents, 'document.querySelector(".git-hooks-actions button:first-child").click()')
      await until('document.querySelector(\'.git-feedback[data-area="commit"]\')?.innerText.includes("Commit only the selected note")', 'selected commit succeeds in the window', gw.webContents)
      assert.equal(gitWork('show', '--format=', '--name-only', 'HEAD'), 'note.md')
      assert.equal(gitWork('show', 'HEAD:note.md'), 'new staged note')
      assert.equal((await readFile(join(workspace, 'note.md'), 'utf8')).trim(), 'later note edit')
      assert.equal(gitWork('show', ':fresh.txt'), 'new file')
      assert.equal((await readFile(join(workspace, 'fresh.txt'), 'utf8')).trim(), 'later working edit')
      assert.equal(await message(gw.webContents), '')
      result.selectedCommit = true
      // Closing the tab from the main window closes its window.
      await ui(`window.copilotDesktop.toolsAction(${P}, {type:'close', id:${JSON.stringify(git.id)}})`)
      await closed(gw)
      result.git = true

      // The terminal's display history extends beyond the main process's replay buffer, including for its split.
      const { fixture, listen } = await import('./myterminal-ssh-fixture.mjs')
      const ssh = await fixture()
      const terminalFeatures = handlers.get('desktop:myterminal')
      handlers.set('desktop:myterminal', async (event, profile, method, args) => {
        if (method === 'settings:get' && event.sender !== win.webContents) await delay(650)
        return terminalFeatures(event, profile, method, args)
      })
      try {
        const feature = (contents, method, ...args) => run(contents, `window.copilotDesktop.myTerminal(${P}, ${JSON.stringify(method)}, ${JSON.stringify(args)})`)
        const settingsId = 'window-ssh'
        await feature(win.webContents, 'sessions:save', { id: settingsId, name: 'Window fixture', host: '127.0.0.1', port: ssh.port, username: 'tester', password: 'secret', authType: 'password' })
        await feature(win.webContents, 'settings:set', { defaultScrollback: 25_000, osc52ClipboardEnabled: true })
        const root = await ui(`window.copilotDesktop.toolTerminal(${P}, {action:'create',kind:'ssh',config:{transport:'managed',connectionId:'${settingsId}',host:'127.0.0.1'}})`)
        const half = await ui(`window.copilotDesktop.toolTerminal(${P}, {action:'split',id:${JSON.stringify(root.id)}})`)
        const panel = `#tool-content-${root.id}:not([hidden])`
        const count = (contents, selector, channel, marker) => run(contents, `(() => {
          const child = document.querySelector(${JSON.stringify(`${selector} .terminal-toolbar`)});
          if (!child) return 0;
          let fiber = child[Object.keys(child).find(key => key.startsWith('__reactFiber'))];
          for (; fiber; fiber = fiber.return) {
            const terminal = fiber.memoizedProps?.host?.getTerminal?.(${JSON.stringify(channel)});
            if (!terminal) continue;
            const buffer = terminal.buffer.active;
            let count = 0;
            for (let i = 0; i < buffer.length; i++) if (buffer.getLine(i)?.translateToString(true).includes(${JSON.stringify(marker)})) count++;
            return count;
          }
          return 0;
        })()`)
        const assertHistory = async (contents, selector, mark) => {
          for (const channel of [root.id, half.id]) {
            await waitFor(async () => (await count(contents, selector, channel, mark)) > 0, `both channels show ${mark}`, contents)
            assert.equal(await count(contents, selector, channel, mark), 1, 'stream data appears exactly once')
          }
        }
        await waitFor(() => ssh.shells === 2, 'both managed SSH streams are open')
        await assertHistory(win.webContents, panel, 'SSH_READY')
        const progress = Array.from({ length: 12_000 }, (_, index) => '\x1b[0m'.repeat(11) + `WINDOW_ROW_${index}\r\n`).join('')
        ssh.broadcast('WINDOW_SCROLL_START\r\n' + progress + 'WINDOW_SCROLL_END\r\n')
        await assertHistory(win.webContents, panel, 'WINDOW_SCROLL_END')
        for (const channel of [root.id, half.id]) {
          assert.equal((await read(win.webContents, channel)).output.includes('WINDOW_SCROLL_START'), false, 'the main replay already discarded the early marker')
        }
        await assertHistory(win.webContents, panel, 'WINDOW_SCROLL_START')
        const portProbe = net.createServer()
        const localPort = await listen(portProbe)
        await new Promise(resolve => portProbe.close(resolve))
        const config = { type: 'dynamic', localPort }
        await feature(win.webContents, 'tunnelConfigs:set', settingsId, [{ id: 'check-tunnel', type: 'dynamic', config }])
        await feature(win.webContents, 'tunnel:start', root.id, `${root.id}-check-tunnel`, config)
        const sshWindow = await popOut(root.id, 'SSH terminal')
        await assertHistory(sshWindow.webContents, '.tool-window', 'WINDOW_SCROLL_START')
        ssh.broadcast('WINDOW_SCROLL_DELTA\r\n')
        await assertHistory(sshWindow.webContents, '.tool-window', 'WINDOW_SCROLL_DELTA')
        await until('document.querySelector(\'button[title="Port forwarding"]\')', 'SSH window tunnel controls', sshWindow.webContents)
        await run(sshWindow.webContents, `document.querySelector('button[title="Port forwarding"]').click()`)
        await until('document.querySelector(".tunnel-item.running")', 'running tunnel is visible in the detached panel', sshWindow.webContents)
        await feature(sshWindow.webContents, 'tunnel:stop', `${root.id}-check-tunnel`)
        await until('document.querySelector(".tunnel-item") && !document.querySelector(".tunnel-item.running")', 'status updates in the detached window', sshWindow.webContents)
        sshWindow.close(); await closed(sshWindow)
        await ui(`window.copilotDesktop.toolsAction(${P}, {type:'select',id:${JSON.stringify(root.id)}})`)
        await assertHistory(win.webContents, panel, 'WINDOW_SCROLL_START')
        await assertHistory(win.webContents, panel, 'WINDOW_SCROLL_DELTA')
        result.scrollback = true
        result.tunnelStatus = true
      } finally { handlers.set('desktop:myterminal', terminalFeatures); await ssh.close() }
      await writeFile(join(directory, 'result.json'), JSON.stringify({ passed: true, ...result }, null, 2))
      console.log('Tool window actual-app check passed:', directory)
    } finally {
      for (const tab of (await project())?.tabs ?? []) await ui(`window.copilotDesktop.toolsAction(${P},{type:'close',id:${JSON.stringify(tab.id)}})`).catch(() => {})
      dialog.showMessageBox = originalDialog
      model.closeAllConnections()
      await new Promise(resolve => model.close(resolve))
      app.quit()
    }
  }
}
