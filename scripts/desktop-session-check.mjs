// Runs in the real Desktop app booted by tool-window-check, in a disposable profile with a loopback model.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join } from 'node:path'
import { readdir, writeFile } from 'node:fs/promises'
import { BrowserWindow, dialog } from 'electron'

export async function checkDesktopSessions({ win, ui, run, until, waitFor, p1, workspace, directory }) {
  const invoke = (method, ...args) => ui('window.copilotDesktop.' + method + '(...' + JSON.stringify(args) + ')')
  const state = () => invoke('getState')
  const settings = async enabled => {
    await invoke('openSettings')
    let page
    await waitFor(() => (page = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/settings.html'))), 'settings')
    const checkbox = '[...document.querySelectorAll("h2")].find(h => h.textContent === "Desktop control")?.parentElement.querySelector("input")'
    await until(checkbox, 'Desktop control setting', page.webContents)
    assert.equal(await run(page.webContents, '(' + checkbox + ').disabled'), false)
    assert.equal(await run(page.webContents, '(' + checkbox + ').checked'), !enabled)
    await run(page.webContents, '(' + checkbox + ').click()')
    await waitFor(async () => (await state()).desktopControlAllowed === enabled, 'apply Desktop control setting')
    page.close()
  }
  const create = async () => {
    const id = (await invoke('createTab', 'new', p1.id, null, { worktree: true })).activeTabId
    await waitFor(async () => {
      const s = await state()
      return s.desktopControlReadyTabIds?.includes(id) && s.tabs.some(tab => tab.id === id && tab.launchWorktree && tab.status === 'running' && tab.processId)
    }, 'running Copilot with desktop helper')
    return id
  }
  const panel = async id => {
    await invoke('activateTab', id)
    const pane = '[...document.querySelectorAll(".session-pane")].find(p => p.getBoundingClientRect().width && p.querySelector(".session-desktop-toggle"))'
    await until(pane, 'desktop toolbar button')
    await ui('(() => {const p = ' + pane + '; if (!p.querySelector(".desktop-control-panel")) p.querySelector(".session-desktop-toggle").click()})()')
    await until(pane + '?.querySelector(".desktop-control-panel")', 'control panel')
    return pane + '.querySelector(".desktop-control-panel")'
  }
  const click = async (id, label) => {
    const section = await panel(id)
    const button = '[...' + section + '.querySelectorAll("button")].find(b => b.textContent === ' + JSON.stringify(label) + ' && !b.disabled)'
    await until(button, 'button ' + label)
    await ui('(' + button + ').click()')
  }
  const root = join(directory, 'userdata', 'browser-sessions')
  await settings(true)
  const first = await create()
  const [launch] = await readdir(root)
  assert.ok(launch)
  const folder = join(root, launch, first)
  const enabled = async id => (await state()).desktopControl[id]?.enabled
  if (process.platform === 'linux') {
    const { checkVirtualDisplays } = await import('./linux-gui-check.mjs')
    return checkVirtualDisplays({ first, click, panel, enabled, settings, create, state, invoke, waitFor, until, run, directory, win, workspace })
  }
  await click(first, 'Turn on')
  await waitFor(() => enabled(first), 'turn on from the live panel')
  assert.equal(process.platform, 'win32')
  // Answer only the test executable's app approval. No real user window is granted.
  const original = dialog.showMessageBox
  let approvals = 0
  dialog.showMessageBox = async (...args) => {
    const request = args.at(-1)
    if (request.title !== 'Desktop control') return original(...args)
    if (!request.detail.toLowerCase().includes(join(directory, 'WorktreeCheck.exe').toLowerCase())) return { response: 0 }
    approvals++
    return { response: 2 }
  }
  try {
    const env = { ...process.env, COPILOT_DESKTOP_CONTROL_STATE: join(folder, 'desktop-control.json') }
    const ok = async (...args) => {
      const result = await promisify(execFile)('powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(folder, 'desktop.ps1'), ...args],
        { env, windowsHide: true, timeout: 30000 })
      return JSON.parse(result.stdout)
    }
    const { checkOverlap } = await import('./desktop-overlap-check.mjs')
    await checkOverlap({ folder: directory, ok,
      until: async (read, label) => { let found; await waitFor(async () => (found = await read()), label); return found },
      refusedWith: (pattern, ...args) => assert.rejects(ok(...args), error => pattern.test(error.stderr)),
    })
    assert.equal(approvals, 1)
    assert.ok((await state()).desktopControl[first].log.some(e => e.command === 'click' && e.result === 'refused'))
    await writeFile(join(directory, 'windows-panel.png'), (await win.webContents.capturePage()).toPNG())
    const second = await create()
    await click(second, 'Turn on')
    await waitFor(async () => await enabled(second) && !await enabled(first), 'exclusive controller handoff')
    assert.equal((await ok('status')).enabled, false)
    await settings(false)
    await waitFor(async () => !await enabled(second), 'settings revoke control')
    console.log('[desktop-session] Windows app passed', directory)
  } finally {
    dialog.showMessageBox = original
  }
}
