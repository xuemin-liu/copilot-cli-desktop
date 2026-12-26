// The session header's Skills menu, in the real app: the real main process and renderer, with Node's REPL standing in for
// Antigravity CLI (`agy`, a CLI that recognises a `/skill` only at the start of its prompt). The REPL echoes what reaches
// its prompt and answers an Enter visibly, so the check sees exactly what was inserted, where, and that nothing was sent.
// Every CLI home is an empty one of its own, so nothing of the person's settings is read or changed.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const artifacts = resolve('test-results/skills-picker')
const delay = ms => new Promise(accept => setTimeout(accept, ms))

if (!process.versions.electron) {
  await mkdir(artifacts, { recursive: true })
  await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: false }))
  const base = process.env.CHECK_TMP ?? tmpdir()
  await mkdir(base, { recursive: true })
  const directory = await mkdtemp(join(base, 'skills-picker-'))
  let timer
  try {
    const bin = join(directory, 'bin')
    await mkdir(bin)
    const agy = join(bin, process.platform === 'win32' ? 'agy.exe' : 'agy')
    const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
    const env = { ...process.env, CLI_DIR: directory, CLI_ARTIFACTS: artifacts, COPILOT_DESKTOP_MEETING_MCP_PORT: '0',
      ANTIGRAVITY_GEMINI_DIR: join(directory, 'gemini-home'), [pathKey]: [bin, process.env[pathKey]].filter(Boolean).join(delimiter) }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.SHELL
    if (process.platform === 'win32') await copyFile(process.execPath, agy)
    else await symlink(process.execPath, agy)
    // The fixture loads for a few seconds (keys pressed then go nowhere), then shows a trust screen, as a CLI does in a folder
    // it has not been told to trust; Enter answers it and starts the REPL. In the REPL, `/panel <words>` opens a panel that
    // takes every key, records them, and closes on Esc, as an interactive CLI panel does. Node loads this module in place of
    // its REPL; Electron itself starts none, so it never loads it there.
    const startup = join(directory, 'trust-then-repl.cjs')
    await writeFile(startup, String.raw`
const fs = require('node:fs')
const path = require('node:path')
const log = path.join(__dirname, 'panel-' + process.pid + '.log')
process.stdout.write('Loading the workspace...\r\n')
if (process.stdin.isTTY) process.stdin.setRawMode(true)
const ignore = () => {}
process.stdin.on('data', ignore)
process.stdin.resume()
setTimeout(() => {
  process.stdin.off('data', ignore)
  process.stdout.write('Do you trust the files in this folder?\r\n 1. Yes, proceed\r\n')
  process.stdin.once('data', () => {
    // Accepting trust is not the prompt yet: the CLI goes on loading for a moment, dropping keys.
    process.stdout.write('Initializing workspace after trust...\r\n')
    process.stdin.on('data', ignore)
    setTimeout(startRepl, 1500)
  })
}, Number(process.env.CLI_LOADING_MS || 0))
function startRepl() {
    process.stdin.off('data', ignore)
    if (process.stdin.isTTY) process.stdin.setRawMode(false)
    process.stdin.pause()
    const repl = require('node:repl').start('> ')
    const evaluate = repl.eval
    repl.eval = function (command, context, file, done) {
      if (!/^\s*\/panel\b/.test(command)) return evaluate.call(this, command, context, file, done)
      fs.writeFileSync(log, '')
      process.stdout.write('Search panel open; Esc closes it\r\n')
      const take = data => {
        fs.appendFileSync(log, String(data))
        if (!String(data).includes('\x1b')) return
        process.stdin.off('data', take)
        done(null, 'panel closed')
      }
      process.stdin.on('data', take)
    }
}
`)
    // Set for the fixture tabs only once Copilot is up: Copilot CLI's own binary refuses NODE_REPL_EXTERNAL_MODULE.
    env.CLI_TRUST_MODULE = startup
    const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url)], { env, stdio: 'inherit', windowsHide: true })
    timer = setTimeout(() => child.kill(), 240_000)
    const code = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', accept) })
    assert.equal(code, 0, 'Skills picker check failed')
    const result = JSON.parse(await readFile(join(artifacts, 'result.json'), 'utf8'))
    assert.equal(result.passed, true)
    console.log('The Skills menu inserts into the chosen session only, keeps typed text, never submits, and refuses unsafe states.')
  } finally {
    clearTimeout(timer)
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {})
  }
} else {
  const { app, BrowserWindow } = await import('electron')
  const directory = process.env.CLI_DIR
  const out = process.env.CLI_ARTIFACTS
  const userData = join(directory, 'userdata')
  app.setPath('userData', userData)
  void run().catch(async error => {
    console.error(error)
    await writeFile(join(out, 'result.json'), JSON.stringify({ passed: false, error: String(error) })).catch(() => {})
    app.exit(1)
  })

  async function run() {
    for (const name of ['copilot-home', 'claude-home', 'codex-home', 'userdata']) await mkdir(join(directory, name), { recursive: true })
    await writeFile(join(directory, 'gitconfig'), '[user]\n\tname = Check\n\temail = check@example.com\n[init]\n\tdefaultBranch = main\n')
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    process.env.GIT_CONFIG_GLOBAL = join(directory, 'gitconfig')
    process.env.COPILOT_HOME = join(directory, 'copilot-home')
    process.env.COPILOT_DISABLE_KEYTAR = '1'
    process.env.CLAUDE_CONFIG_DIR = join(directory, 'claude-home')
    process.env.CODEX_HOME = join(directory, 'codex-home')
    await writeFile(join(directory, 'copilot-home', 'config.json'), JSON.stringify({ trustedFolders: [directory] }))
    const repo = join(directory, 'project')
    await mkdir(repo, { recursive: true })
    const git = (...args) => execFileSync('git', args, { cwd: repo, env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    git('init', '-q')
    await writeFile(join(repo, 'a.txt'), 'project\n')
    git('add', '.')
    git('commit', '-q', '-m', 'init')

    const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
    const project = createWorkspaceProfile(repo, 'default', 'new')
    project.tabs = [{ title: project.name, lastSessionId: null }]
    await writeDesktopConfig(join(userData, 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG, profiles: [project], activeProfileId: project.id,
      closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false })
    await import('../dist/src/main/main.js')
    await app.whenReady()
    let main
    for (let attempt = 0; attempt < 150 && !main; attempt++) {
      main = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('index.html'))
      if (!main) await delay(100)
    }
    assert.ok(main, 'main window did not load')
    main.setContentSize(1500, 900)
    const ui = code => main.webContents.executeJavaScript(code)
    const until = async (code, label, timeout = 30_000) => {
      const end = Date.now() + timeout
      while (Date.now() < end) { if (await ui(code)) return; await delay(100) }
      throw new Error(`Timed out: ${label}\n--- page text ---\n${(await ui('document.body.innerText.slice(0, 1200)')).trim()}`)
    }
    const tabs = async () => (await ui('window.copilotDesktop.getState()')).tabs
    const tabWhere = async (predicate, label, timeout = 30_000) => {
      const end = Date.now() + timeout
      while (Date.now() < end) {
        const found = (await tabs()).find(predicate)
        if (found) return found
        await delay(150)
      }
      throw new Error(`Timed out: ${label}\n${JSON.stringify(await tabs(), null, 1)}`)
    }
    const snapshot = async tabId => String((await ui(`window.copilotDesktop.getTabSnapshot(${JSON.stringify(tabId)})`)).data)
      .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    /** What the REPL echoed on its last prompt line. */
    const promptLine = async tabId => {
      const lines = (await snapshot(tabId)).split(/\r?\n|\r/).filter(line => line.trim() !== '')
      // The REPL may echo the text after its "> " prompt or, redrawing, on a line of its own.
      return (lines.at(-1) ?? '').replace(/^> /, '')
    }
    const write = (tabId, data) => ui(`window.copilotDesktop.writeTab(${JSON.stringify(tabId)}, ${JSON.stringify(data)})`)
    const insert = (tabId, skill, promptConfirmed = false) =>
      ui(`window.copilotDesktop.insertSkill(${JSON.stringify(tabId)}, ${JSON.stringify(skill)}, ${promptConfirmed})`)
    const results = {}

    await until('!!document.querySelector(".xterm")', 'first session', 60_000)
    // Copilot CLI asks too: its startup folder-trust screen is not read, so nothing goes in until the person confirms.
    const copilotTab = await tabWhere(tab => !tab.cli && tab.status === 'running' && tab.processId, 'Copilot runs', 60_000)
    await delay(1000)
    const copilot = await insert(copilotTab.id, 'review-pr')
    assert.equal(copilot.ok, false)
    assert.equal(copilot.overridable, true, copilot.reason)
    assert.match(copilot.reason, /Check that the Copilot CLI prompt is showing/)
    results.copilotAsks = copilot.reason
    process.env.NODE_REPL_EXTERNAL_MODULE = process.env.CLI_TRUST_MODULE
    process.env.CLI_LOADING_MS = '5000'
    // Two Antigravity (REPL fixture) tabs. Tab one gets an Enter, and text with an Enter, while it is still loading: neither
    // proves a composer, so the trust screen drawn after them must still be caught.
    const opened = []
    for (const title of ['Agy one', 'Agy two']) {
      await ui(`window.copilotDesktop.createTab('new', ${JSON.stringify(project.id)}, ${JSON.stringify(title)}, { cli: 'antigravity' })`)
      opened.push(await tabWhere(tab => tab.cli === 'antigravity' && tab.title === title && tab.status === 'running' && tab.processId, `${title} runs`, 60_000))
      if (opened.length === 1) {
        for (const keys of ['\r', 'hello\r']) await write(opened[0].id, keys)
        assert.doesNotMatch(await snapshot(opened[0].id), /Do you trust/, 'the early keys went in while loading')
        // Its prompt not seen yet: an insert now would be dropped by the loading screen.
        const early = await insert(opened[0].id, 'review-pr')
        assert.equal(early.ok, false)
        assert.equal(early.overridable, true)
        assert.match(early.reason, /may still be starting/)
        results.startingRefused = early.reason
        assert.doesNotMatch(await snapshot(opened[0].id), /Do you trust/, 'refused while still loading')
      }
    }
    const [one, two] = opened
    const waitFor = async (tab, test, label) => {
      const end = Date.now() + 30_000
      while (!test(await snapshot(tab.id))) { if (Date.now() > end) throw new Error(`${label} in ${tab.title}: ${await snapshot(tab.id)}`); await delay(150) }
    }
    // A trust screen at startup: refused while it shows, allowed once an Enter brings the prompt.
    for (const tab of opened) await waitFor(tab, text => /Do you trust/.test(text), 'No trust screen')
    await delay(500)
    const trusted = await insert(one.id, 'review-pr')
    assert.equal(trusted.ok, false)
    assert.match(trusted.reason, /may be asking whether to trust this folder/)
    assert.equal(trusted.overridable, true)
    results.trustRefused = trusted.reason
    for (const tab of opened) await write(tab.id, '\r')
    // Trust accepted, the CLI still initializing: an insert would be dropped, so it is still refused.
    await waitFor(one, text => /Initializing workspace after trust/.test(text), 'No post-trust loading')
    // Past the trust screen's settle time: the trust guard has let go, so only the startup guard is left.
    await delay(400)
    const initializing = await insert(one.id, 'review-pr')
    assert.equal(initializing.ok, false)
    assert.match(initializing.reason, /may still be starting/)
    for (const tab of opened) await waitFor(tab, text => text.trimEnd().endsWith('>'), 'No REPL prompt')
    await delay(800)

    // The menu, through the real renderer: shown, every skill listed with its example and input.
    await ui(`window.copilotDesktop.activateTab(${JSON.stringify(one.id)})`)
    await until(`[...document.querySelectorAll('.bundled-skills-toggle')].some(button => button.getClientRects().length > 0)`, 'Skills button visible')
    await ui(`[...document.querySelectorAll('.bundled-skills-toggle')].find(button => button.getClientRects().length > 0).click()`)
    const skillNames = ['review-pr', 'fix-pr', 'review-and-fix-pr', 'review-meeting', 'review-and-fix-local', 'host-meeting', 'co-work', 'deliver-pr', 'work-issue', 'report-desktop-issue', 'create-desktop-skill-pack']
    const menuListed = `document.querySelectorAll('.bundled-skills-item').length === ${skillNames.length}`
    await until(menuListed, 'all bundled skills listed')
    const listed = await ui(`[...document.querySelectorAll('.bundled-skills-item')].map(item => item.innerText)`)
    for (const name of skillNames) {
      assert.ok(listed.some(text => text.startsWith(name) && text.includes('Example:') && text.includes('You supply:')), `${name} is listed with an example`)
    }
    assert.match(listed.find(text => text.startsWith('host-meeting')), /attendees can join from their own sessions/)
    assert.match(listed.find(text => text.startsWith('review-meeting')), /configured hidden reviewers/)
    const report = listed.find(text => text.startsWith('report-desktop-issue'))
    assert.match(report, /file it publicly on GitHub when you ask/)
    assert.match(report, /whether to file or draft/)
    assert.match(report, /report-desktop-issue file an issue about the Skills menu/)
    const workIssue = listed.find(text => text.startsWith('work-issue'))
    assert.match(workIssue, /Claim an open repository issue atomically/)
    assert.match(workIssue, /work-issue work on issue #42/)
    await writeFile(join(out, 'menu.png'), (await main.webContents.capturePage()).toPNG())
    // The keyboard, as a person uses it: focus moves into the menu once it shows, and real key presses go to whatever has it.
    const press = keyCode => {
      main.webContents.sendInputEvent({ type: 'keyDown', keyCode })
      // A button acts on Enter's character, as a real key press sends one.
      if (keyCode === 'Enter') main.webContents.sendInputEvent({ type: 'char', keyCode: '\r' })
      main.webContents.sendInputEvent({ type: 'keyUp', keyCode })
    }
    const focused = () => ui(`document.activeElement?.querySelector?.('.bundled-skills-name')?.textContent ?? document.activeElement?.className ?? ''`)
    await until(`document.activeElement?.getAttribute('role') === 'menuitem'`, 'focus moves into the open menu')
    assert.equal(await focused(), 'review-pr')
    main.webContents.focus()
    press('Down')
    await delay(200)
    assert.equal(await focused(), 'fix-pr', 'ArrowDown moves to the next skill')
    press('Escape')
    await until(`!document.querySelector('.bundled-skills-menu')`, 'Escape closes the menu')
    assert.match(await focused(), /bundled-skills-toggle/, 'focus returns to the Skills button')
    // Opened again from the keyboard, focus moves in again.
    press('Enter')
    await until(`document.activeElement?.getAttribute('role') === 'menuitem'`, 'focus moves into the menu opened again')
    press('Escape')
    await until(`!document.querySelector('.bundled-skills-menu')`, 'Escape closes the menu again')
    results.keyboard = 'focus in on open, ArrowDown, Escape back to the button'

    // Choosing the manual host skill inserts into tab one only and leaves submission to the person.
    const beforeTwo = await snapshot(two.id)
    await ui(`[...document.querySelectorAll('.bundled-skills-toggle')].find(button => button.getClientRects().length > 0).click()`)
    await until(menuListed, 'host skill menu opened')
    await ui(`[...document.querySelectorAll('.bundled-skills-item')].find(item => item.querySelector('.bundled-skills-name').textContent === 'host-meeting').click()`)
    await until(`!!document.querySelector('.bundled-skills-override:enabled')`, 'host skill prompts for confirmation')
    await ui(`document.querySelector('.bundled-skills-override').click()`)
    await until(`!document.querySelector('.bundled-skills-menu')`, 'host skill was inserted')
    await delay(800)
    assert.match(await promptLine(one.id), /^\/host-meeting\s*$/, 'the host invocation is in tab one\'s prompt')
    assert.equal(await snapshot(two.id), beforeTwo, 'tab two is untouched')
    assert.doesNotMatch(await snapshot(one.id), /Uncaught|SyntaxError/, 'nothing was submitted')
    results.inserted = await promptLine(one.id)

    // Text in the prompt: a slash-at-start CLI refuses and keeps it.
    const refused = await insert(one.id, 'fix-pr')
    assert.equal(refused.ok, false)
    assert.match(refused.reason, /Send or clear the text in this prompt first/)
    await delay(400)
    assert.match(await promptLine(one.id), /^\/host-meeting\s*$/, 'the typed text stays, nothing added')
    results.refusedWithDraft = refused.reason

    // Ctrl+C clears the REPL line and the draft; inserting works again.
    await write(one.id, '\x03')
    await delay(800)
    assert.deepEqual(await insert(one.id, 'deliver-pr', true), { ok: true, text: '/deliver-pr ' })
    await delay(600)
    assert.match(await promptLine(one.id), /^\/deliver-pr\s*$/)
    await write(one.id, '\x03')
    await delay(600)
    assert.deepEqual(await insert(one.id, 'report-desktop-issue', true), { ok: true, text: '/report-desktop-issue ' })
    await delay(600)
    assert.match(await promptLine(one.id), /^\/report-desktop-issue\s*$/)
    await write(one.id, '\x03')
    await delay(600)
    assert.deepEqual(await insert(one.id, 'work-issue', true), { ok: true, text: '/work-issue ' })
    await delay(600)
    assert.match(await promptLine(one.id), /^\/work-issue\s*$/)
    await write(one.id, '\x03')
    await delay(600)

    // Past startup, output that talks about trusting a folder is ordinary text.
    await write(two.id, 'console.log("Do you trust " + "this folder?")\r')
    await delay(1000)
    assert.deepEqual(await insert(two.id, 'review-pr', true), { ok: true, text: '/review-pr ' })
    await delay(600)
    assert.match(await promptLine(two.id), /^\/review-pr\s*$/)
    await write(two.id, '\x03')
    await delay(600)

    // A /command, even one with arguments, may have opened a panel that takes the keys: refused until Esc, also after an
    // Enter, or text and an Enter, inside the panel. The fixture's panel records every key it gets, so it shows none of the
    // skill reached it.
    await write(two.id, '/panel components\r')
    await waitFor(two, text => /Search panel open/.test(text), 'No panel')
    const panel = await insert(two.id, 'fix-pr')
    assert.equal(panel.ok, false)
    assert.equal(panel.overridable, true)
    assert.match(panel.reason, /may have opened a panel in Antigravity CLI\. If one is open, close it with Esc/)
    results.panelRefused = panel.reason
    await write(two.id, '\r')
    await delay(600)
    assert.match((await insert(two.id, 'fix-pr')).reason, /may have opened a panel/, 'an Enter inside the panel leaves it guarded')
    for (const key of 'widget\r') await write(two.id, key)
    await delay(600)
    assert.match((await insert(two.id, 'fix-pr')).reason, /may have opened a panel/, 'text and an Enter inside the panel leave it guarded')
    const panelLogs = (await readdir(dirname(process.env.CLI_TRUST_MODULE))).filter(name => /^panel-\d+\.log$/.test(name))
    assert.equal(panelLogs.length, 1, 'the panel kept a log')
    const panelLog = join(dirname(process.env.CLI_TRUST_MODULE), panelLogs[0])
    assert.equal(await readFile(panelLog, 'utf8'), '\rwidget\r', 'the panel got only the keys typed into it')
    await write(two.id, '\x1b')
    await waitFor(two, text => /panel closed/.test(text), 'Esc did not close the panel')
    // Past readline's escape timeout, so the REPL does not read Esc and the next "/" as Alt+/.
    await delay(1000)
    assert.deepEqual(await insert(two.id, 'fix-pr', true), { ok: true, text: '/fix-pr ' })
    await delay(600)
    assert.match(await promptLine(two.id), /\/fix-pr\s*$/)
    assert.doesNotMatch(await readFile(panelLog, 'utf8'), /fix-pr|review-pr/, 'no skill reached the panel')
    await write(two.id, '\x03')
    await delay(600)

    // A /command that opened no panel: the person sees the prompt and inserts anyway, through the menu.
    await write(two.id, '/nopanel\r')
    await delay(800)
    await ui(`window.copilotDesktop.activateTab(${JSON.stringify(two.id)})`)
    await delay(300)
    await ui(`[...document.querySelectorAll('.bundled-skills-toggle')].find(button => button.getClientRects().length > 0).click()`)
    await until(menuListed, 'menu for the override')
    await ui(`[...document.querySelectorAll('.bundled-skills-item')].find(item => item.querySelector('.bundled-skills-name').textContent === 'review-pr').click()`)
    await until(`!!document.querySelector('.bundled-skills-override')`, 'Insert anyway offered')
    results.override = await ui(`document.querySelector('.bundled-skills-override').textContent`)
    await ui(`document.querySelector('.bundled-skills-override').click()`)
    await until(`!document.querySelector('.bundled-skills-menu')`, 'the menu closes after inserting anyway')
    await delay(600)
    assert.match(await promptLine(two.id), /^\/review-pr\s*$/, 'inserted anyway')
    await write(two.id, '\x03')
    await delay(600)

    // A narrow window: the menu stays inside it.
    // The main window has a minimum width; zoom takes the page down to about 500 CSS px, the narrow pop-out case.
    main.setContentSize(800, 700)
    main.webContents.setZoomFactor(1.6)
    await delay(800)
    await ui(`window.copilotDesktop.activateTab(${JSON.stringify(two.id)})`)
    await delay(300)
    await ui(`[...document.querySelectorAll('.bundled-skills-toggle')].find(button => button.getClientRects().length > 0).click()`)
    await until(menuListed, 'menu in a narrow window')
    await delay(200)
    const bounds = await ui(`(() => { const r = document.querySelector('.bundled-skills-menu').getBoundingClientRect(); return { left: r.left, right: r.right, width: innerWidth } })()`)
    assert.ok(bounds.width <= 560, `the page is narrow: ${JSON.stringify(bounds)}`)
    assert.ok(bounds.left >= 0 && bounds.right <= bounds.width, `menu inside the window: ${JSON.stringify(bounds)}`)
    main.webContents.setZoomFactor(1)
    await writeFile(join(out, 'menu-narrow.png'), (await main.webContents.capturePage()).toPNG())
    results.narrowMenu = bounds
    // Exercise the real manager and IPC in a narrow window with isolated CLI homes. Only native dialogs are stubbed.
    const { dialog } = await import('electron')
    const source = join(directory, 'exa.skill-pack.json')
    const installed = join(process.env.ANTIGRAVITY_GEMINI_DIR, 'config', 'skills', 'exa-review', 'SKILL.md')
    const original = { schemaVersion: 1, id: 'exa', version: '1.0.0',
      skills: [{ name: 'exa-review', description: 'Review Exa.', instructions: 'Look for untested code.' }] }
    await writeFile(source, JSON.stringify(original))
    const open = dialog.showOpenDialog
    const confirm = dialog.showMessageBox
    const confirmations = []
    let answer = 0
    try {
      dialog.showOpenDialog = async window => {
        assert.equal(window, main)
        return { canceled: false, filePaths: [source] }
      }
      dialog.showMessageBox = async (window, options) => {
        assert.equal(window, main)
        assert.equal(options.defaultId, 0)
        confirmations.push(options)
        return { response: answer }
      }
      const clickPack = async text => {
        const button = `[...document.querySelectorAll('.skill-packs button:enabled')].find(b => b.textContent.startsWith(${JSON.stringify(text)}))`
        await until(`!!${button}`, text)
        await ui(button + '.click()')
      }
      await ui("document.querySelector('.manage-skill-packs').click()")
      await until("!!document.querySelector('.skill-packs[open]')", 'pack manager open')
      const modifier = process.platform === 'darwin' ? 'metaKey' : 'ctrlKey'
      for (const key of ['t', 'w']) {
        await ui(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', {
          key: '${key}', ${modifier}: true, bubbles: true, cancelable: true
        }))`)
        await delay(250)
        assert.ok(await ui("!!document.querySelector('.skill-packs[open]') && !document.querySelector('.dialog-backdrop')"),
          'session shortcuts stay blocked behind the pack manager')
        assert.ok((await tabs()).some(tab => tab.id === two.id && tab.status === 'running'))
      }
      await clickPack('Choose pack')
      await until("document.querySelector('.skill-packs pre')?.textContent.includes('Look for untested code.')", 'full preview')
      await writeFile(join(out, 'pack.png'), (await main.webContents.capturePage()).toPNG())
      await writeFile(source, '{}')
      await clickPack('Install pack')
      await until("!!document.querySelector('.skill-packs .primary-button:enabled')", 'cancelled')
      await assert.rejects(readFile(installed), { code: 'ENOENT' })
      assert.match(confirmations[0].detail, /\/exa-review/)
      assert.ok(confirmations[0].detail.includes(source))
      answer = 1
      await clickPack('Install pack')
      await until("document.querySelector('.skill-packs section code')?.textContent === '/exa-review'", 'installed pack')
      assert.match(await readFile(installed, 'utf8'), /Look for untested code/)
      await clickPack('Remove')
      await until("document.querySelector('.skill-packs')?.innerText.includes('No packs installed')", 'removed pack')
      await assert.rejects(readFile(installed), { code: 'ENOENT' })
      await clickPack('Close')
      await until("!document.querySelector('.skill-packs')", 'pack manager closed')
      results.skillPacks = 'preview, cancel, install exact preview and remove'
    } finally {
      dialog.showOpenDialog = open
      dialog.showMessageBox = confirm
    }

    // A stopped session gets nothing; its menu says why.
    await ui(`window.copilotDesktop.unloadTab(${JSON.stringify(one.id)})`)
    await tabWhere(tab => tab.id === one.id && tab.status === 'dormant', 'tab one is unloaded')
    const stopped = await insert(one.id, 'review-pr')
    assert.equal(stopped.ok, false)
    assert.match(stopped.reason, /not running/)
    results.stopped = stopped.reason

    await writeFile(join(out, 'result.json'), JSON.stringify({ passed: true, ...results }, null, 2))
    app.exit(0)
  }
}
