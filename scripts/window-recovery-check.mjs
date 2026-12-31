// Real Electron: the main window's page process is killed, and the window comes back with its sessions.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { ui as runInWindow } from './check-helpers.mjs'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
if (!process.versions.electron) {
  const directory = await mkdtemp(join(tmpdir(), 'window-recovery-'))
  try {
    // Offline Copilot exits immediately without a provider. This check sends no prompts.
    const { checkEnvironment } = await import('../dist/scripts/check-conversation.js')
    const env = await checkEnvironment(directory, 'http://127.0.0.1:1/v1', 'ui-check-model')
    env.DESKTOP_WINDOW_CHECK_DIRECTORY = directory
    const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url), ...process.argv.slice(2)],
      { env, stdio: 'inherit', windowsHide: true, timeout: 180_000 })
    const code = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', resolve) })
    assert.equal(code, 0, 'Electron window recovery check failed')
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 8, retryDelay: 200 })
  }
  console.log('PASS: the main window reloads after its page process dies, and asks when it keeps dying')
} else {
  const { app, BrowserWindow, dialog } = await import('electron')
  const directory = process.env.DESKTOP_WINDOW_CHECK_DIRECTORY
  assert.ok(directory, 'Start this check with node scripts/window-recovery-check.mjs')
  app.setPath('userData', join(directory, 'userdata'))
  void run().catch(error => { console.error(error); app.exit(1) })
  async function run() {
    await mkdir(join(directory, 'userdata'), { recursive: true })
    const workspace = join(directory, 'workspace'); await mkdir(workspace)
    await writeFile(join(workspace, 'a.txt'), 'window recovery fixture\n')
    const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
    const profile = createWorkspaceProfile(workspace)
    profile.tabs = [{ title: profile.name, lastSessionId: null }]
    await writeDesktopConfig(join(directory, 'userdata', 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id,
      closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false })
    const asked = []
    let answer = 1
    dialog.showMessageBox = async (_window, options) => { asked.push(options); return { response: answer } }
    await import('../dist/src/main/main.js')
    await app.whenReady()
    let win
    for (let index = 0; index < 600 && !win; index++) { win = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('index.html')); if (!win) await delay(100) }
    assert.ok(win)
    const ui = code => runInWindow(win, code)
    const shown = async label => {
      const end = Date.now() + 30_000
      while (Date.now() < end) {
        if (!win.webContents.isCrashed() && await ui('Boolean(document.querySelector(".session-pane .xterm"))').catch(() => false)) return
        await delay(50)
      }
      throw new Error(`Timed out: ${label}`)
    }
    const session = async () => {
      const { tabs } = await ui('window.copilotDesktop.getState()')
      assert.equal(tabs.length, 1, 'expected exactly one session')
      return tabs[0]
    }
    const log = () => readFile(join(directory, 'userdata', 'logs', 'app.log'), 'utf8').catch(() => '')
    const kill = async () => {
      const gone = new Promise(resolve => win.webContents.once('render-process-gone', resolve))
      win.webContents.forcefullyCrashRenderer()
      await gone
    }
    await shown('first session')
    // The terminal can mount while the restored tab is still dormant.
    let current = await session()
    const id = current.id
    assert.ok(typeof id === 'string' && id.length, 'session has no ID')
    const deadline = performance.now() + 30_000
    while (current.status !== 'running' || !Number.isSafeInteger(current.processId) || current.processId <= 0) {
      if (['crashed', 'completed', 'stopping'].includes(current.status) || performance.now() >= deadline) {
        throw new Error(`Expected a running Copilot CLI with a process ID before recovery (status=${current.status})`)
      }
      await delay(50)
      current = await session()
      assert.equal(current.id, id, 'session replaced during startup')
    }
    const pid = current.processId
    const alive = () => assert.doesNotThrow(() => process.kill(pid, 0), 'the original CLI process exited')
    const checkSession = async () => {
      const tab = await session()
      assert.equal(tab.id, id, 'session replaced after recovery')
      assert.equal(tab.processId, pid, 'CLI process replaced after recovery')
      assert.ok(tab.status === 'running' || tab.status === 'approval-needed', 'session stopped during recovery')
      alive()
    }
    alive()
    // A new page won't have this marker.
    await ui('window.__beforeCrash = true')

    for (let death = 1; death <= 3; death++) {
      await kill()
      await shown(`page back after death ${death}`)
      assert.equal(await ui('window.__beforeCrash === undefined'), true, 'a new page was loaded')
      await checkSession()
      await ui('window.__beforeCrash = true')
    }
    assert.equal(asked.length, 0)

    // The fourth death in a minute: no reload, a question instead. "Not Now" leaves the window as it is.
    await kill()
    await delay(1500)
    assert.equal(asked.length, 1)
    assert.match(asked[0].detail, /sessions are still running/)
    assert.equal(win.webContents.isCrashed(), true, 'not reloaded without being asked')
    assert.equal(win.isDestroyed(), false)
    alive() // No renderer can answer a state query until the manual reload.

    // Reload brings it back. The dead page cannot be killed again, so the next death is asked about by loading it by hand.
    answer = 0
    await win.loadFile(fileURLToPath(new URL('../dist/src/renderer/index.html', import.meta.url)))
    await shown('page loaded by hand')
    await checkSession()
    await kill()
    await shown('page back after choosing Reload')
    assert.equal(asked.length, 2)
    await checkSession()

    const text = await log()
    assert.equal(text.match(/Main window page process ended \(reason=[\w-]+ exitCode=-?\d+\); loading the page again/g)?.length, 3, 'expected three automatic reloads')
    assert.equal(text.match(/it keeps ending, so asking before another reload/g)?.length, 2, 'expected two recovery prompts')
    await ui('(async()=>{for(const tab of (await window.copilotDesktop.getState()).tabs) await window.copilotDesktop.closeTab(tab.id)})()').catch(() => {})
    await delay(1000); app.exit(0)
  }
}
