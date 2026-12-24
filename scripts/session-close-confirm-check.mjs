// Real Electron: closing a session via the header × or sidebar ⋯ menu prompts to confirm,
// Shift+pointer click closes directly without prompting, keyboard Shift+Enter/Space still prompts,
// focus is trapped and restored cleanly, and deferred / non-closing / rejected IPC replies settle safely.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const out = resolve('test-results/session-close-confirm')
const delay = (ms) => new Promise((resolveDelay) => setTimeout(resolveDelay, ms))

if (!process.versions.electron) {
  await mkdir(out, { recursive: true })
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], {
    env,
    stdio: 'inherit',
    windowsHide: true,
  })
  const timer = setTimeout(() => child.kill(), 180_000)
  try {
    assert.equal(await new Promise((res, rej) => {
      child.once('error', rej)
      child.once('exit', res)
    }), 0)
  } finally {
    clearTimeout(timer)
  }
  console.log('PASS: session close confirmation dialog and Shift+click bypass verified in Electron')
} else {
  const { app, BrowserWindow, ipcMain } = await import('electron')
  const directory = join(out, `run-${Date.now()}`)
  app.setPath('userData', join(directory, 'userdata'))

  let closeMode = 'real'
  let deferredResolver = null
  let realGetStateHandler = null
  const closeCalls = []
  const settingsCalls = []
  let finishSummary
  const summaryToken = '11111111-1111-4111-8111-111111111111'
  const summaryText = 'Updated the fixtures and verified the build.'

  const origHandle = ipcMain.handle.bind(ipcMain)
  ipcMain.handle = (name, handler) => {
    if (name === 'desktop:get-state') realGetStateHandler = handler
    if (name === 'desktop:open-settings') return origHandle(name, async () => { settingsCalls.push(Date.now()) })
    if (name === 'desktop:prepare-close-summary') {
      return origHandle(name, async () => closeMode === 'preview'
        ? await new Promise(resolve => { finishSummary = () => resolve({ token: summaryToken, text: summaryText, source: 'local', previous: 'A saved note' }) })
        : null)
    }
    if (name === 'desktop:close-tab') {
      return origHandle(name, async (event, tabId, ...rest) => {
        closeCalls.push({ tabId, mode: closeMode, summaryToken: rest[0] })
        if (closeMode === 'deferred-stay') {
          await new Promise((resolvePending) => { deferredResolver = resolvePending })
          deferredResolver = null
          closeMode = 'real'
          return await realGetStateHandler(event)
        }
        if (closeMode === 'reject') {
          closeMode = 'real'
          throw new Error('Simulated close failure')
        }
        const state = await handler(event, tabId, ...rest)
        if (closeMode === 'reject-after-close') {
          closeMode = 'real'
          throw new Error('The session closed, but its summary could not be saved.')
        }
        return state
      })
    }
    return origHandle(name, handler)
  }

  void run().catch((error) => {
    console.error(error)
    app.exit(1)
  })

  async function run() {
    await mkdir(join(directory, 'userdata'), { recursive: true })
    await mkdir(join(directory, 'copilot-home'), { recursive: true })
    app.setPath('documents', directory)
    process.env.COPILOT_HOME = join(directory, 'copilot-home')
    process.env.COPILOT_DISABLE_KEYTAR = '1'
    const workspace = join(directory, 'workspace')
    await mkdir(workspace)
    await writeFile(join(workspace, 'readme.txt'), 'close confirm fixture\n')

    const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
    const baseProfile = createWorkspaceProfile(workspace)
    const profile = {
      ...baseProfile,
      manualSessionStart: true,
      tabs: [
        { title: 'Alpha', cli: 'codex', lastSessionId: null, withholdAutoStart: true, active: true },
        { title: 'Beta', lastSessionId: null, withholdAutoStart: true },
        { title: 'Gamma', lastSessionId: null, withholdAutoStart: true },
        { title: 'Delta', lastSessionId: null, withholdAutoStart: true },
        { title: 'Epsilon', lastSessionId: null, withholdAutoStart: true },
        { title: 'Zeta', lastSessionId: null, withholdAutoStart: true },
      ],
    }
    await writeDesktopConfig(join(directory, 'userdata', 'desktop.json'), {
      ...DEFAULT_DESKTOP_CONFIG,
      profiles: [profile],
      activeProfileId: profile.id,
      closeBehavior: 'quit',
      trayEnabled: false,
      notifications: false,
      automaticUpdateChecks: false,
    })

    await import('../dist/src/main/main.js')
    await app.whenReady()

    let win
    for (let index = 0; index < 600 && !win; index++) {
      win = BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith('index.html'))
      if (!win) await delay(100)
    }
    assert.ok(win, 'main window opened')
    win.setContentSize(1400, 900)
    win.show()
    win.focus()
    win.webContents.focus()

    const ui = (code) => win.webContents.executeJavaScript(code)
    const until = async (code, label) => {
      const end = Date.now() + 20_000
      while (Date.now() < end) {
        if (await ui(`Boolean(${code})`)) return
        await delay(30)
      }
      throw new Error(`Timed out: ${label}`)
    }
    const clickEl = async (selector, modifiers = []) => {
      const spot = await ui(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!el) return null
        el.scrollIntoView({ block: 'nearest', inline: 'nearest' })
        const r = el.getBoundingClientRect()
        return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }
      })()`)
      assert.ok(spot, `element found for click: ${selector}`)
      for (const type of ['mouseDown', 'mouseUp']) {
        win.webContents.sendInputEvent({ type, ...spot, button: 'left', clickCount: 1, modifiers })
      }
    }
    const pressKey = (keyCode, modifiers = []) => {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
      if (keyCode === 'Return' || keyCode === 'Enter') {
        win.webContents.sendInputEvent({ type: 'char', keyCode: '\r', modifiers })
      } else if (keyCode === 'Space') {
        win.webContents.sendInputEvent({ type: 'char', keyCode: ' ', modifiers })
      }
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    }
    const getTabs = () => ui('window.copilotDesktop.getState().then(s => s.tabs)')
    const shortcutMod = process.platform === 'darwin' ? 'meta' : 'control'

    await until('document.querySelectorAll(".sidebar-session").length === 6', 'all 6 seeded tabs loaded')
    await until('document.querySelector(".session-pane-visible button.session-close")', 'active pane close button')
    const initialTabs = await getTabs()
    const byTitle = (title) => initialTabs.find((tab) => tab.title === title)

    // 1. Header × normal click -> dialog opens, Cancel focused, focus trapped, shortcuts blocked, Cancel/Escape restore focus.
    const alpha = byTitle('Alpha')
    const headerCloseSel = `.session-pane-visible button[data-close-session-id="${alpha.id}"]`
    closeMode = 'preview'
    await clickEl(headerCloseSel)
    await until('document.querySelector(".close-session-dialog")', 'header × opens close confirmation')
    assert.equal(await ui('document.activeElement?.textContent'), 'Cancel', 'Cancel button has default focus')
    assert.equal(closeCalls.length, 0, 'normal click did not close session yet')
    await until('document.querySelector(".close-session-summary")?.textContent.includes("Generating")', 'summary shows loading')
    assert.equal(await ui('document.querySelector(".close-session-summary").textContent'), 'Generating a local summary.')
    assert.equal(await ui('document.querySelector(".close-session-dialog .danger-button").disabled'), false)
    for (let index = 0; index < 50 && !finishSummary; index++) await delay(30)
    assert.ok(finishSummary, 'preview request reached IPC')
    finishSummary()
    closeMode = 'real'
    await until(`document.querySelector('.close-session-summary p')?.textContent === ${JSON.stringify(summaryText)}`, 'summary is shown')
    assert.match(await ui('document.querySelector(".close-session-summary").textContent'), /Closing replaces the saved summary\.A saved note/)
    assert.equal(await ui('document.querySelector(".close-session-summary strong").textContent'), 'Local summary')
    assert.equal(await ui('document.activeElement?.textContent'), 'Cancel', 'summary does not steal focus')

    // Tab and Shift+Tab stay inside the dialog.
    pressKey('Tab')
    await until('document.activeElement?.textContent === "Close session"', 'Tab moves to confirm button')
    pressKey('Tab')
    await until('document.activeElement?.textContent === "Cancel"', 'Tab wraps back to Cancel')
    pressKey('Tab', ['shift'])
    await until('document.activeElement?.textContent === "Close session"', 'Shift+Tab wraps to confirm button')
    pressKey('Tab', ['shift'])
    await until('document.activeElement?.textContent === "Cancel"', 'Shift+Tab returns to Cancel')

    // External focus grab behind backdrop is pulled back into dialog.
    await ui('document.querySelector(".session-pane-visible .xterm-helper-textarea")?.focus()')
    await until('document.activeElement?.closest(".close-session-dialog") !== null', 'stray background focusin is pulled back into dialog')

    // Ctrl/Cmd+W, Ctrl/Cmd+T and Ctrl/Cmd+, are suppressed while confirmation is open.
    pressKey('W', [shortcutMod])
    pressKey('T', [shortcutMod])
    pressKey(',', [shortcutMod])
    await delay(200)
    assert.equal(await ui('Boolean(document.querySelector(".close-session-dialog"))'), true, 'close confirm remains open')
    assert.equal(await ui('Boolean(document.querySelector(".input-dialog:not(.close-session-dialog)"))'), false, 'Ctrl/Cmd+T did not open new-session dialog')
    assert.equal((await getTabs()).length, 6, 'Ctrl/Cmd+W did not close any session')
    assert.equal(settingsCalls.length, 0, 'Ctrl/Cmd+, did not open Settings behind the dialog')
    // The same key as the native menu accelerator (how it arrives on macOS) is handed to the page, which also waits.
    win.webContents.send('desktop:settings-shortcut-request')
    await delay(200)
    assert.equal(settingsCalls.length, 0, 'the Settings menu accelerator did not open Settings behind the dialog')

    // Cancel dismisses dialog and restores focus to header ×.
    await clickEl('.close-session-dialog .input-dialog-actions button:first-child')
    await until('!document.querySelector(".close-session-dialog")', 'Cancel closes confirmation')
    await until(`document.activeElement?.getAttribute("data-close-session-id") === ${JSON.stringify(alpha.id)}`, 'focus restored to header × after Cancel')
    assert.equal((await getTabs()).length, 6)

    // Keyboard Shift+Enter and Shift+Space on × still open confirmation (pointer-only bypass).
    pressKey('Return', ['shift'])
    await until('document.querySelector(".close-session-dialog")', 'Shift+Enter still opens confirmation')
    pressKey('Escape')
    await until('!document.querySelector(".close-session-dialog")', 'Escape closes confirmation')
    await until(`document.activeElement?.getAttribute("data-close-session-id") === ${JSON.stringify(alpha.id)}`, 'focus restored to header × after Escape')

    pressKey('Space', ['shift'])
    await until('document.querySelector(".close-session-dialog")', 'Shift+Space still opens confirmation')
    pressKey('Escape')
    await until('!document.querySelector(".close-session-dialog")', 'Escape closes after Shift+Space')

    // Behind any other main-window dialog (here New session, opened with Ctrl/Cmd+T), the same keys wait too.
    pressKey('T', [shortcutMod])
    await until('document.querySelector(".input-dialog:not(.close-session-dialog)")', 'Ctrl/Cmd+T opens the new-session dialog')
    pressKey('W', [shortcutMod])
    pressKey('T', [shortcutMod])
    pressKey(',', [shortcutMod])
    await delay(200)
    assert.equal((await getTabs()).length, 6, 'Ctrl/Cmd+W behind the new-session dialog closed nothing')
    assert.equal(await ui('document.querySelectorAll(".input-dialog").length'), 1, 'Ctrl/Cmd+T behind it opened nothing more')
    assert.equal(await ui('Boolean(document.querySelector(".close-session-dialog"))'), false, 'Ctrl/Cmd+W behind it asked to close nothing')
    assert.equal(settingsCalls.length, 0, 'Ctrl/Cmd+, behind it did not open Settings')
    pressKey('Escape')
    await until('!document.querySelector(".input-dialog")', 'Escape closes the new-session dialog')
    pressKey(',', [shortcutMod])
    for (let index = 0; index < 50 && settingsCalls.length === 0; index++) await delay(30)
    assert.equal(settingsCalls.length, 1, 'with no dialog open, Ctrl/Cmd+, opens Settings')
    win.webContents.send('desktop:settings-shortcut-request')
    for (let index = 0; index < 50 && settingsCalls.length === 1; index++) await delay(30)
    assert.equal(settingsCalls.length, 2, 'with no dialog open, the Settings menu accelerator opens Settings')

    // 2. Deferred IPC reply -> pending state traps focus; resolved reply where tab survives (beforeunload Stay) clears dialog.
    finishSummary = undefined
    closeMode = 'preview'
    await clickEl(headerCloseSel)
    await until('document.querySelector(".close-session-dialog")', 'reopen for deferred check')
    for (let index = 0; index < 50 && !finishSummary; index++) await delay(30)
    assert.ok(finishSummary, 'second preview request reached IPC')
    finishSummary()
    await until(`document.querySelector('.close-session-summary p')?.textContent === ${JSON.stringify(summaryText)}`, 'second summary is shown')
    closeMode = 'deferred-stay'
    await clickEl('.close-session-dialog button.danger-button')
    await until('document.querySelector(".close-session-dialog button.danger-button")?.textContent === "Closing…"', 'dialog enters pending state')
    assert.equal(await ui('document.activeElement?.closest(".close-session-dialog") !== null'), true, 'focus stays inside dialog while buttons are disabled')
    pressKey('Escape')
    await delay(120)
    assert.equal(await ui('Boolean(document.querySelector(".close-session-dialog"))'), true, 'Escape does not dismiss while pending')
    assert.ok(deferredResolver, 'deferred closeTab IPC is in flight')
    assert.equal(closeCalls.at(-1)?.summaryToken, summaryToken, 'confirmation sends the shown preview token')
    deferredResolver()
    await until('!document.querySelector(".close-session-dialog")', 'resolved closeTab clears dialog even when tab survives')
    assert.equal((await getTabs()).length, 6, 'surviving tab remains open after Stay')

    // 3. Rejected closeTab -> surfaces inline alert error and keeps dialog open with Cancel re-enabled.
    await clickEl(headerCloseSel)
    await until('document.querySelector(".close-session-dialog")', 'reopen for reject check')
    closeMode = 'reject'
    await clickEl('.close-session-dialog button.danger-button')
    await until('document.querySelector(".close-session-dialog [role=alert]")?.textContent.includes("Simulated close failure")', 'rejection error rendered in dialog')
    assert.equal(await ui('document.activeElement?.textContent'), 'Cancel', 'focus returns to Cancel after failure')
    pressKey('Escape')
    await until('!document.querySelector(".close-session-dialog")', 'Escape dismisses after error')

    // 4. Real Shift+click on header × closes directly without dialog and without creating stray selection.
    await ui('window.getSelection()?.removeAllRanges()')
    await clickEl(headerCloseSel, ['shift'])
    await until('document.querySelectorAll(".sidebar-session").length === 5', 'Shift+click on header × closed Alpha directly')
    assert.equal(await ui('Boolean(document.querySelector(".close-session-dialog"))'), false, 'no dialog opened for Shift+click')
    assert.equal(await ui('window.getSelection()?.toString() ?? ""'), '', 'Shift+click left no text selection')

    // 5. Sidebar ⋯ menu (expanded): normal click opens dialog, Escape restores focus to ⋯, Confirm closes tab.
    const gamma = byTitle('Gamma')
    const gammaToggleSel = `button[data-session-actions-toggle-id="${gamma.id}"]`
    await clickEl(gammaToggleSel)
    await until('document.querySelector(".sidebar-session-actions button.session-close")', 'expanded sidebar actions open')
    await clickEl('.sidebar-session-actions button.session-close')
    await until('document.querySelector(".close-session-dialog")', 'sidebar × opens confirmation')
    assert.match(await ui('document.querySelector(".close-session-message").textContent'), /Gamma/, 'dialog names the sidebar tab')
    // Ctrl/Cmd+W from inactive-tab dialog must not close the active tab either!
    pressKey('W', [shortcutMod])
    await delay(150)
    assert.equal((await getTabs()).length, 5, 'Ctrl/Cmd+W did not close active tab while confirming inactive sidebar tab')
    pressKey('Escape')
    await until('!document.querySelector(".close-session-dialog")', 'Escape dismisses sidebar confirmation')
    await until(`document.activeElement?.getAttribute("data-session-actions-toggle-id") === ${JSON.stringify(gamma.id)}`, 'focus restored to surviving sidebar ⋯ toggle')

    // SwitchAgentDialog Cancel and Escape also restore focus to the sidebar ⋯ toggle after <dialog> unmounts.
    await clickEl(gammaToggleSel)
    await until('document.querySelector(".sidebar-session-actions button.session-switch-agent")', 'open actions for Switch AI agent')
    await clickEl('.sidebar-session-actions button.session-switch-agent')
    await until('document.querySelector("dialog.switch-agent-dialog[open] [role=alert]")', 'SwitchAgentDialog opens modally and settles layout')
    await clickEl('.switch-agent-dialog .input-dialog-actions button:first-child')
    await until('!document.querySelector(".switch-agent-dialog")', 'Cancel closes SwitchAgentDialog')
    await until(`document.activeElement?.getAttribute("data-session-actions-toggle-id") === ${JSON.stringify(gamma.id)}`, 'focus restored to sidebar ⋯ toggle after SwitchAgentDialog Cancel')

    await clickEl(gammaToggleSel)
    await until('document.querySelector(".sidebar-session-actions button.session-switch-agent")', 'reopen actions for Switch AI agent Escape check')
    await clickEl('.sidebar-session-actions button.session-switch-agent')
    await until('document.querySelector("dialog.switch-agent-dialog[open] [role=alert]")', 'SwitchAgentDialog reopens modally and settles layout')
    pressKey('Escape')
    await until('!document.querySelector(".switch-agent-dialog")', 'Escape closes SwitchAgentDialog')
    await until(`document.activeElement?.getAttribute("data-session-actions-toggle-id") === ${JSON.stringify(gamma.id)}`, 'focus restored to sidebar ⋯ toggle after SwitchAgentDialog Escape')

    await clickEl(gammaToggleSel)
    await until('document.querySelector(".sidebar-session-actions button.session-close")', 'reopen expanded sidebar actions')
    await clickEl('.sidebar-session-actions button.session-close')
    await until('document.querySelector(".close-session-dialog")', 'reopen dialog for Confirm')
    closeMode = 'reject-after-close'
    await clickEl('.close-session-dialog button.danger-button')
    await until('document.querySelectorAll(".sidebar-session").length === 4', 'Confirm closed Gamma')
    await until('document.querySelector(".session-operation-error")?.textContent.includes("its summary could not be saved")', 'archive write error remains visible after tab removal')

    // 6. Sidebar ⋯ menu (expanded): real Shift+click closes directly without dialog.
    const delta = byTitle('Delta')
    await clickEl(`button[data-session-actions-toggle-id="${delta.id}"]`)
    await until('document.querySelector(".sidebar-session-actions button.session-close")', 'open actions for Delta')
    await clickEl('.sidebar-session-actions button.session-close', ['shift'])
    await until('document.querySelectorAll(".sidebar-session").length === 3', 'Shift+click in expanded sidebar closed Delta directly')
    assert.equal(await ui('Boolean(document.querySelector(".close-session-dialog"))'), false)

    // 7. Sidebar ⋯ menu (collapsed popover): normal click opens dialog & Cancel restores focus to ⋯; Shift+click closes directly.
    await clickEl('.sidebar-collapse-button')
    await until('document.querySelector(".sidebar-collapsed")', 'sidebar collapsed')
    const epsilon = byTitle('Epsilon')
    const epsilonToggleSel = `button[data-session-actions-toggle-id="${epsilon.id}"]`
    await clickEl(epsilonToggleSel)
    await until('document.querySelector(".sidebar-session-popover button.session-close")', 'collapsed popover opened')
    await clickEl('.sidebar-session-popover button.session-close')
    await until('document.querySelector(".close-session-dialog")', 'collapsed popover × opens confirmation')
    await clickEl('.close-session-dialog .input-dialog-actions button:first-child')
    await until('!document.querySelector(".close-session-dialog")', 'Cancel closes collapsed popover confirmation')
    await until(`document.activeElement?.getAttribute("data-session-actions-toggle-id") === ${JSON.stringify(epsilon.id)}`, 'focus restored to collapsed sidebar ⋯ toggle')

    await clickEl(epsilonToggleSel)
    await until('document.querySelector(".sidebar-session-popover button.session-close")', 'reopen collapsed popover')
    await clickEl('.sidebar-session-popover button.session-close', ['shift'])
    await until('document.querySelectorAll(".sidebar-session").length === 2', 'Shift+click in collapsed popover closed Epsilon directly')
    assert.equal(await ui('Boolean(document.querySelector(".close-session-dialog"))'), false)

    // 8. External tab removal while confirmation dialog is open auto-dismisses the dialog cleanly.
    const zeta = byTitle('Zeta')
    await clickEl(`button[data-session-actions-toggle-id="${zeta.id}"]`)
    await until('document.querySelector(".sidebar-session-popover button.session-close")', 'open popover for Zeta')
    await clickEl('.sidebar-session-popover button.session-close')
    await until('document.querySelector(".close-session-dialog")', 'confirmation open for Zeta')
    await ui(`window.copilotDesktop.closeTab(${JSON.stringify(zeta.id)})`)
    await until('!document.querySelector(".close-session-dialog")', 'external close auto-dismissed dialog')
    assert.equal((await getTabs()).length, 1, 'only Beta remains')

    // 9. Long unbroken 120-character session title stays within an 820px viewport and remains scrollable at 200% zoom.
    const beta = byTitle('Beta')
    const longTitle = 'W'.repeat(120)
    await ui(`window.copilotDesktop.renameTab(${JSON.stringify(beta.id)}, ${JSON.stringify(longTitle)})`)
    win.setContentSize(820, 560)
    await until(`window.innerWidth <= 820`, 'window resized to 820x560')
    await clickEl(`.session-pane-visible button[data-close-session-id="${beta.id}"]`)
    await until('document.querySelector(".close-session-dialog")', 'dialog opens for 120-char title')
    const layout = await ui(`(() => {
      const dialog = document.querySelector('.close-session-dialog').getBoundingClientRect()
      const confirmBtn = document.querySelector('.close-session-dialog button.danger-button').getBoundingClientRect()
      return {
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        dialogLeft: dialog.left,
        dialogRight: dialog.right,
        dialogTop: dialog.top,
        dialogBottom: dialog.bottom,
        confirmLeft: confirmBtn.left,
        confirmRight: confirmBtn.right,
      }
    })()`)
    assert.ok(layout.dialogLeft >= 0 && layout.dialogRight <= layout.viewportWidth, `dialog fits viewport width: ${JSON.stringify(layout)}`)
    assert.ok(layout.confirmLeft >= 0 && layout.confirmRight <= layout.viewportWidth, `confirm button fits viewport width: ${JSON.stringify(layout)}`)

    // At 200% zoom on the minimum 820x560 window, dialog height stays bounded and scrolling brings Close session into view.
    win.webContents.setZoomFactor(2)
    await until(`window.innerHeight <= 320`, '200% zoom applied')
    const zoomedLayout = await ui(`(() => {
      const dialogEl = document.querySelector('.close-session-dialog')
      const confirmBtn = dialogEl.querySelector('button.danger-button')
      confirmBtn.scrollIntoView({ block: 'end' })
      const dialog = dialogEl.getBoundingClientRect()
      const btn = confirmBtn.getBoundingClientRect()
      return {
        viewportWidth: window.innerWidth,
        viewportHeight: window.innerHeight,
        dialogTop: dialog.top,
        dialogBottom: dialog.bottom,
        btnTop: btn.top,
        btnBottom: btn.bottom,
        btnLeft: btn.left,
        btnRight: btn.right,
      }
    })()`)
    assert.ok(zoomedLayout.dialogTop >= 0 && zoomedLayout.dialogBottom <= zoomedLayout.viewportHeight + 1, `zoomed dialog bounded to viewport height: ${JSON.stringify(zoomedLayout)}`)
    assert.ok(zoomedLayout.btnTop >= 0 && zoomedLayout.btnBottom <= zoomedLayout.viewportHeight + 1, `confirm button reachable after scrolling at 200% zoom: ${JSON.stringify(zoomedLayout)}`)
    assert.ok(zoomedLayout.btnLeft >= 0 && zoomedLayout.btnRight <= zoomedLayout.viewportWidth + 1, `confirm button fits width at 200% zoom: ${JSON.stringify(zoomedLayout)}`)
    win.webContents.setZoomFactor(1)
    pressKey('Escape')
    await until('!document.querySelector(".close-session-dialog")', 'Escape dismisses long-title dialog')

    await ui('(async()=>{for(const tab of (await window.copilotDesktop.getState()).tabs) await window.copilotDesktop.closeTab(tab.id)})()').catch(() => {})
    await delay(500)
    app.exit(0)
  }
}
