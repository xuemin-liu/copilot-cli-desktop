// Real Electron: Tasks accepts all Copilot versions while automatic investigations and desktop sends stay pinned.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
const out = resolve('test-results/workflow-version-notice')
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
if (!process.versions.electron) {
  await mkdir(out, { recursive: true })
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { env, stdio: 'inherit', windowsHide: true })
  const timer = setTimeout(() => child.kill(), 180_000)
  try { assert.equal(await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', resolve) }), 0) }
  finally { clearTimeout(timer) }
} else {
  const { app, BrowserWindow } = await import('electron')
  const directory = join(out, `run-${Date.now()}`)
  app.setPath('userData', join(directory, 'userdata'))
  void run().catch(error => { console.error(error); app.exit(1) })
  async function run() {
    await mkdir(join(directory, 'userdata'), { recursive: true })
    await mkdir(join(directory, 'copilot-home'), { recursive: true })
    process.env.COPILOT_HOME = join(directory, 'copilot-home')
    process.env.COPILOT_DISABLE_KEYTAR = '1'
    const workspace = join(directory, 'workspace'); await mkdir(workspace)
    await writeFile(join(workspace, 'a.txt'), 'version notice fixture\n')
    const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
    const { WORKFLOW_CLI_VERSION, isWorkflowCliVersion } = await import('../dist/src/main/workflow-capabilities.js')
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
    const ui = code => win.webContents.executeJavaScript(code)
    const state = () => ui('window.copilotDesktop.getState()')
    // The panel lists a session once the CLI has given it an id.
    let current
    for (const end = Date.now() + 60_000; Date.now() < end; await delay(200)) {
      current = await state()
      if (current.resolution?.version && current.tabs.some(tab => tab.lastSessionId) && await ui('Boolean(document.querySelector(".workflow-tasks"))')) break
    }
    const installed = current.resolution?.version
    assert.ok(installed, 'the installed CLI version is known')
    assert.ok(await ui('Boolean(document.querySelector(".workflow-tasks"))'), 'the Tasks panel is shown')
    assert.match(await ui('document.querySelector(".workflow-tasks summary").textContent'), /^Tasks · \d+$/)
    const note = await ui('document.querySelector(".workflow-automations [role=note]")?.textContent ?? null')
    await writeFile(join(out, 'panel.png'), (await win.webContents.capturePage()).toPNG())
    if (isWorkflowCliVersion(installed)) {
      assert.equal(note, null)
    } else {
      assert.ok(note?.includes('require CLI ' + WORKFLOW_CLI_VERSION))
      console.log('PASS: Only Automation shows the version restriction')
      const tab = current.tabs.find(tab => tab.id === current.activeTabId)
      assert.equal(tab?.cliVersion, installed, 'The session runs the unverified version')
      const checkKeepGoing = `(() => {
        document.querySelector('.session-keep-going-toggle').click()
        return true
      })()`
      await ui(checkKeepGoing)
      const controls = await ui(`(() => {
        const bar = document.querySelector('.keep-going-bar')
        const button = label => Array.from(bar.querySelectorAll('button')).find(candidate => candidate.textContent === label)
        return { text: bar.textContent, startDisabled: button('Start').disabled, scheduleDisabled: button('Schedule a prompt…').disabled }
      })()`)
      assert.ok(controls.text.includes(`This session runs Copilot CLI ${tab.cliVersion}.`) || controls.text.includes(`The launch check found ${tab.cliVersion},`))
      assert.deepEqual([controls.startDisabled, controls.scheduleDisabled], [true, true])
      console.log('PASS: Keep going names the session version and disables Start and Schedule before either action is attempted')
    }
    await ui('(async()=>{for(const tab of (await window.copilotDesktop.getState()).tabs) await window.copilotDesktop.closeTab(tab.id)})()').catch(() => {})
    await delay(1000); app.exit(0)
  }
}
