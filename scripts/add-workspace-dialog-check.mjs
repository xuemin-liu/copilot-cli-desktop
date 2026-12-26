// Real Electron: the Add workspace dialog owns its keyboard input and adds workspaces without starting a CLI.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const out = resolve('test-results/add-workspace-dialog')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
if (!process.versions.electron) {
  await mkdir(out, { recursive: true })
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { env, stdio: 'inherit', windowsHide: true })
  const timer = setTimeout(() => child.kill(), 180_000)
  try { assert.equal(await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) }), 0) }
  finally { clearTimeout(timer) }
  console.log('PASS: Add workspace owns focus, both workspace types wait for Start a session and Run shows the CLI icons')
} else {
  const { app, BrowserWindow, dialog, ipcMain } = await import('electron')
  const directory = join(out, `run-${Date.now()}`)
  app.setPath('userData', join(directory, 'userdata'))
  // What is typed into the session while the dialog is open.
  const written = []
  const addedWorkspaces = []
  const handle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (name, handler) => handle(name, async (event, ...args) => {
    if (name === 'desktop:write-tab') written.push(args[1])
    if (name === 'desktop:list-session-clis' && addedWorkspaces.length === 1) return [
      { cli: 'copilot', version: '1.0.0', error: null },
      { cli: 'claude', version: '2.1.0', error: null },
      { cli: 'codex', version: '0.1.0', error: null },
      { cli: 'antigravity', version: null, error: 'Not installed' },
    ]
    const result = await handler(event, ...args)
    if (name === 'desktop:select-workspace' || name === 'desktop:create-general-workspace') addedWorkspaces.push(result)
    return result
  })
  void run().catch(error => { console.error(error); app.exit(1) })
  async function run() {
    await mkdir(join(directory, 'userdata'), { recursive: true })
    await mkdir(join(directory, 'copilot-home'), { recursive: true })
    app.setPath('documents', directory)
    process.env.COPILOT_HOME = join(directory, 'copilot-home')
    process.env.COPILOT_DISABLE_KEYTAR = '1'
    const workspace = join(directory, 'workspace'); await mkdir(workspace)
    await writeFile(join(workspace, 'a.txt'), 'dialog fixture\n')
    const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
    const profile = createWorkspaceProfile(workspace)
    profile.tabs = [{ title: profile.name, lastSessionId: null }]
    await writeDesktopConfig(join(directory, 'userdata', 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id,
      closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false })
    await import('../dist/src/main/main.js')
    await app.whenReady()
    let win
    for (let index = 0; index < 600 && !win; index++) { win = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('index.html')); if (!win) await delay(100) }
    assert.ok(win)
    win.setContentSize(1400, 900)
    win.show(); win.focus(); win.webContents.focus()
    const ui = code => win.webContents.executeJavaScript(code)
    const until = async (code, label) => {
      const end = Date.now() + 20_000
      while (Date.now() < end) { if (await ui(`Boolean(${code})`)) return; await delay(30) }
      throw new Error(`Timed out: ${label}`)
    }
    const key = keyCode => { for (const type of ['keyDown', 'keyUp']) win.webContents.sendInputEvent({ type, keyCode }) }
    const click = async selector => {
      const spot = await ui(`(() => { const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`)
      for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...spot, button: 'left', clickCount: 1 })
    }
    const open = async () => {
      // As a person does: the terminal has the keyboard, then the sidebar button is clicked.
      await ui('document.querySelector(".session-pane .xterm-helper-textarea")?.focus()')
      await click('[aria-label="Add workspace"]')
      await until('document.querySelector(".input-dialog")', 'dialog opens')
      await delay(200)
    }
    const closed = label => until('!document.querySelector(".input-dialog")', label)
    await until('document.querySelector(".session-pane .xterm-helper-textarea")', 'session terminal')
    await until('document.querySelector(\'[aria-label="Add workspace"]\')', 'Add workspace button')
    await delay(3000) // the CLI finishes drawing, so nothing it asks the terminal is mistaken for typing
    written.length = 0

    await open()
    assert.equal(await ui('document.activeElement?.closest(".input-dialog") !== null'), true, 'the focus is inside the dialog when it opens')
    assert.equal(await ui('document.activeElement?.getAttribute("name")'), 'workspace-type')
    key('Escape')
    await closed('Escape closes the dialog')

    // After a click on the backdrop the focus is on the page, not in the dialog: Escape still closes it.
    await open()
    for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, x: 8, y: 8, button: 'left', clickCount: 1 })
    await delay(150)
    assert.equal(await ui('Boolean(document.querySelector(".input-dialog"))'), true, 'a click outside does not close it')
    key('Escape')
    await closed('Escape closes the dialog after a click outside it')

    // Typing in the dialog's own field still works, and Escape from there closes it too.
    await open()
    key('Down')
    await until('document.querySelector("#input-dialog-value") === document.activeElement', 'General shows the name field, focused')
    win.webContents.insertText('Notes')
    await until('document.querySelector("#input-dialog-value").value === "Notes"', 'typing reaches the field')
    key('Escape')
    await closed('Escape closes the dialog from its text field')

    await delay(300)
    const typed = written.filter(data => !/^\u001b\[[IO]$/.test(data))
    assert.deepEqual(typed, [], 'nothing typed for the dialog reached the session')

    const checkRunPicker = async () => {
      await until('document.querySelector("#new-session-cli").options[3].innerText === "Antigravity CLI (not found)"', 'CLI detection')
      const openPicker = async () => {
        await click('#new-session-cli')
        await until('document.querySelector("#new-session-cli:open")', 'Run picker opens')
      }
      await openPicker()
      const choices = await ui(`Promise.all([...document.querySelector('#new-session-cli').options].map(async option => {
        const style = getComputedStyle(option)
        const icon = new Image()
        icon.src = style.backgroundImage.slice(5, -2)
        await icon.decode()
        return [option.value, option.innerText, icon.src.split('/').pop(), style.backgroundSize, style.fontSize, option.offsetHeight]
      }))`)
      assert.deepEqual(choices.map(row => row.slice(0, 3)), [
        ['copilot', 'Copilot CLI', 'copilot.svg'], ['claude', 'Claude Code 2.1.0', 'claude.svg'],
        ['codex', 'Codex CLI 0.1.0', 'codex.png'], ['antigravity', 'Antigravity CLI (not found)', 'antigravity.svg'],
      ])
      for (const [cli, , , size, font, height] of choices) {
        assert.ok(height > 0, cli)
        assert.equal(size, `${font} ${font}`, cli)
      }
      assert.notEqual(await ui('getComputedStyle(document.querySelector("#new-session-start-in")).appearance'), 'base-select')
      const bounds = await ui(`(() => {
        const { x, y, width, height } = document.querySelector('.input-dialog').getBoundingClientRect()
        return { x: Math.floor(x), y: Math.floor(y), width: Math.ceil(width), height: Math.ceil(height) }
      })()`)
      // Decoding the images can finish before Chromium paints the open picker.
      await ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      await writeFile(join(out, 'run-picker.png'), (await win.webContents.capturePage(bounds)).toPNG())
      key('Escape')
      await until('document.querySelector("#new-session-cli:not(:open)")', 'Escape closes only the picker')
      for (const [cli] of choices) {
        if (cli !== 'copilot') {
          await openPicker()
          if (cli === 'claude') {
            key('Down')
            key('Return')
          } else await click(`#new-session-cli option[value="${cli}"]`)
          await until(`document.querySelector("#new-session-cli:not(:open)")?.value === "${cli}"`, `selected ${cli}`)
        }
        assert.ok(await ui(`(() => {
          const run = document.querySelector('#new-session-cli')
          return getComputedStyle(run).backgroundImage === getComputedStyle(run.selectedOptions[0]).backgroundImage
        })()`), `selected icon for ${cli}`)
        assert.equal(await ui('document.querySelector(".input-dialog button[type=submit]").disabled'), cli === 'antigravity')
      }
      // Hold the import dialog open to exercise the pending state without launching another session.
      const picker = dialog.showOpenDialog
      const pending = Promise.withResolvers()
      dialog.showOpenDialog = () => pending.promise
      await click('.import-session-button')
      await until('document.querySelector("#new-session-cli:disabled")', 'Run disabled during import')
      pending.resolve({ canceled: true, filePaths: [] })
      dialog.showOpenDialog = picker
      await until('document.querySelector("#new-session-cli:enabled")', 'Run enabled after cancellation')
    }

    const checkWorkspace = async (index, verify) => {
      const deadline = Date.now() + 20_000
      while (!addedWorkspaces[index] && Date.now() < deadline) await delay(30)
      const state = addedWorkspaces[index]
      const added = state?.profiles.find(profile => profile.id === state.activeProfileId)
      assert.ok(added, 'workspace creation finished with a selected profile')
      verify(added)
      assert.equal(state.activeTabId, null)
      assert.deepEqual(state.tabs.map(tab => tab.workspaceProfileId), [profile.id], 'only the original session is open')
      await closed('Add workspace closes after creating the workspace')
      const startButton = '[...document.querySelectorAll(".terminal-area .empty-state button")].find(button => button.textContent === "Start a session")'
      await until(startButton, 'empty workspace offers Start a session')
      await ui(`${startButton}.click()`)
      await until('document.querySelector("#new-session-cli")', 'Start a session opens the CLI selector')
      assert.deepEqual(await ui('[...document.querySelector("#new-session-cli").options].map(option => option.value)'),
        ['copilot', 'claude', 'codex', 'antigravity'])
      if (index === 0) await checkRunPicker()
      key('Escape')
      await closed('CLI choice can be cancelled')
    }

    const project = join(directory, 'dialog-project')
    await mkdir(project)
    // Replace only the operating system picker. The real form and IPC add the workspace.
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [project] })
    await open()
    await ui('document.querySelector(".input-dialog").requestSubmit()')
    await checkWorkspace(0, added => assert.equal(added.path, project))

    await open()
    key('Down')
    await until('document.querySelector("#input-dialog-value") === document.activeElement', 'General name field is focused')
    win.webContents.insertText('Notes')
    await until('document.querySelector("#input-dialog-value").value === "Notes"', 'General name is entered')
    await ui('document.querySelector(".input-dialog").requestSubmit()')
    await checkWorkspace(1, added => { assert.equal(added.name, 'Notes'); assert.equal(added.general, true) })

    await ui('(async()=>{for(const tab of (await window.copilotDesktop.getState()).tabs) await window.copilotDesktop.closeTab(tab.id)})()').catch(() => {})
    await delay(1000); app.exit(0)
  }
}
