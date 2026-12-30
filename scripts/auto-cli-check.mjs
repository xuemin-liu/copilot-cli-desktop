// Real app, real CLIs and their real limits: node scripts/auto-cli-check.mjs [WSL distribution] [--start]
// Chooses Auto in the new session dialog of a disposable project, here or in the distribution, and checks that it settles
// on an installed CLI. `--start` also starts that session, without a prompt, and an Auto schedule, whose short prompt
// counts toward your limits if the CLI does not first ask about the folder.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const args = process.argv.slice(2).filter(arg => !/^--(?!start$)/.test(arg) && !arg.endsWith('auto-cli-check.mjs'))
const start = args.includes('--start'), name = args.find(arg => arg !== '--start')
const out = resolve('test-results/auto-cli')

if (!process.versions.electron) {
  await mkdir(out, { recursive: true })
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE
  // A locked screen would otherwise stop the window from drawing.
  const child = spawn((await import('electron')).default, ['--disable-features=CalculateNativeWinOcclusion', fileURLToPath(import.meta.url), ...args], { env, stdio: 'inherit', windowsHide: true })
  const timer = setTimeout(() => child.kill(), 240_000)
  try { assert.equal(await new Promise((done, reject) => { child.once('error', reject); child.once('exit', done) }), 0) }
  finally { clearTimeout(timer) }
  console.log('PASS: Auto settles on an installed CLI' + (start ? ', and starts it from the dialog and from a schedule' : '') + (name ? ` in ${name}` : ''))
} else {
  const { app, BrowserWindow } = await import('electron')
  const directory = join(out, `run-${Date.now()}`)
  app.setPath('userData', join(directory, 'userdata'))
  let cleanup = () => {}
  run().then(() => finish(0), error => { console.error(error); finish(1) })
  function finish(code) { try { cleanup() } finally { app.exit(code) } }

  async function run() {
    await mkdir(join(directory, 'userdata'), { recursive: true })
    const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
    let folder
    if (name) {
      const { listWslDistributions } = await import('../dist/src/main/wsl-process.js')
      const distro = (await listWslDistributions()).find(one => one.name === name)
      if (!distro) throw new Error('Pass the name of a registered WSL distribution.')
      const linux = (...command) => execFileSync('wsl.exe', ['-d', name, '-e', ...command], { encoding: 'utf8', windowsHide: true }).trim()
      const root = linux('mktemp', '-d', '/tmp/desktop-auto-XXXXXX')
      assert.match(root, /^\/tmp\/desktop-auto-\w{6}$/)
      cleanup = () => { linux('rm', '-rf', '--', root) }
      linux('git', '-C', root, 'init', '-q', '-b', 'main')
      linux('git', '-C', root, '-c', 'user.name=Check', '-c', 'user.email=check@example.invalid', 'commit', '-q', '--allow-empty', '-m', 'init')
      folder = { ...distro, root }
    } else {
      folder = join(directory, 'project'); await mkdir(folder)
      await writeFile(join(folder, 'a.txt'), 'auto fixture\n')
    }
    const profile = createWorkspaceProfile(folder)
    await writeDesktopConfig(join(directory, 'userdata', 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG, showCliUsage: true, profiles: [profile], activeProfileId: profile.id,
      closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false })
    await import('../dist/src/main/main.js')
    await app.whenReady()
    let win
    for (let i = 0; i < 600 && !win; i++) { win = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('index.html')); if (!win) await delay(100) }
    assert.ok(win)
    win.setContentSize(1400, 900)
    win.show()
    const ui = code => win.webContents.executeJavaScript(code)
    const until = async (code, label, ms = 60_000) => {
      const end = Date.now() + ms
      while (Date.now() < end) { const value = await ui(code); if (value) return value; await delay(100) }
      await writeFile(join(directory, 'failure.png'), (await win.webContents.capturePage()).toPNG())
      throw new Error(`Timed out: ${label}`)
    }
    const shot = async file => writeFile(join(directory, file + '.png'), (await win.webContents.capturePage()).toPNG())
    const api = async code => JSON.parse(await ui('window.copilotDesktop.' + code + '.then(value => JSON.stringify(value ?? null))'))

    await until('Boolean(document.querySelector(".workspace-new-session"))', 'new session button', 150_000)
    await until('(() => { if (!document.querySelector("#new-session-cli")) document.querySelector(".workspace-new-session").click(); return Boolean(document.querySelector("#new-session-cli")) })()', 'dialog')
    assert.equal(await ui('document.querySelector("#new-session-cli").value'), 'copilot', 'Copilot stays the default')
    const began = Date.now()
    await ui(`(() => { const select = document.querySelector('#new-session-cli'); select.value = 'auto'; select.dispatchEvent(new Event('change', { bubbles: true })) })()`)
    await until('Boolean(document.querySelector(".input-dialog [role=status]"))', 'status')
    const submit = 'document.querySelector(".input-dialog button[type=submit]")'
    if (!/^Auto/.test(await ui('document.querySelector(".input-dialog [role=status]").textContent')))
      assert.equal(await ui(submit + '.disabled'), true, 'Start waits for the limits')
    await shot('checking')
    const text = await until('(() => { const text = document.querySelector(".input-dialog [role=status]").textContent; return text.startsWith("Auto →") && text })()', 'Auto settles')
    console.log(`${text} (after ${Date.now() - began} ms)`)
    await shot('settled')
    const chosen = await api(`autoCli(${JSON.stringify(profile.id)}, false)`)
    assert.equal(chosen.settled, true, 'fresh limits decide without asking again')
    const installed = (await api(`listSessionClis(${JSON.stringify(profile.id)})`)).filter(one => !one.error).map(one => one.cli)
    assert.ok(installed.includes(chosen.cli), 'Auto took an installed CLI')
    assert.equal(await ui(submit + '.disabled'), false, 'Start is offered')
    if (!start) {
      // Toggle an actual setting while New session is open. This fixture never starts a paid turn.
      await api('openSettings()')
      let settings
      for (let i = 0; i < 150 && !settings; i++) {
        settings = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('settings.html'))
        if (!settings) await delay(100)
      }
      assert.ok(settings)
      const read = code => settings.webContents.executeJavaScript(code)
      const boxes = "[...document.querySelectorAll('section')].find(s => s.querySelector('h2')?.textContent === 'Enabled CLIs')?.querySelectorAll('input')"
      for (let i = 0; i < 150 && !await read('Boolean(' + boxes + ')'); i++) await delay(100)
      assert.deepEqual(await read('Array.from(' + boxes + ', b => b.checked)'), [true, true, true, true])
      await read(boxes + '[0].click()')
      await until('document.querySelector("#new-session-cli option[value=copilot]").disabled', 'disabled Copilot option')
      assert.match(await ui('document.querySelector("#new-session-cli option[value=copilot]").textContent'), /disabled/)
      assert.equal(await ui('document.querySelector("#new-session-cli").value'), 'auto')
      const save = list => read('window.copilotDesktopSettings.updatePreferences({disabledClis:' + JSON.stringify(list) + '}).then(() => true)')
      await save(['copilot', 'claude', 'codex', 'antigravity'])
      await until('Array.from(document.querySelectorAll("#new-session-cli option")).every(o => o.disabled) && ' + submit + '.disabled', 'all disabled')
      assert.match(await ui('document.querySelector(".input-dialog").textContent'), /Enabled CLIs/)
      await save([])
      await until('!document.querySelector("#new-session-cli option[value=copilot]").disabled && !' + submit + '.disabled', 're-enabled')
      return
    }

    await ui(submit + '.click()')
    const tabs = async () => (await api('getState()')).tabs
    const tabOf = async (accept, label) => {
      for (const end = Date.now() + 90_000; Date.now() < end; await delay(200)) { const tab = (await tabs()).find(accept); if (tab) return tab }
      throw new Error('Timed out: ' + label)
    }
    const opened = await tabOf(tab => tab.status !== 'starting', 'the session')
    assert.equal(opened.cli ?? 'copilot', chosen.cli)
    await delay(3000)
    await shot('session')
    await ui(`document.querySelector('[aria-label="Schedules"], [title="Schedules"]')?.click()`)
    await delay(1500)
    await shot('schedules')
    const at = Date.now() + 5_000
    await api(`createProjectSchedule(${JSON.stringify({ projectId: profile.id, cli: 'auto', text: 'Reply with OK only.', timing: { kind: 'once', at } })})`)
    const scheduled = await tabOf(tab => tab.title.startsWith('Scheduled · Auto'), 'the scheduled session')
    const schedules = (await api('getState()')).projectSchedules
    console.log('Schedule:', scheduled.cli ?? 'copilot', JSON.stringify(schedules?.map(row => [row.cli, row.status, row.history.map(run => [run.result, run.choice])])))
    await delay(3000)
    await shot('scheduled')
  }
}
