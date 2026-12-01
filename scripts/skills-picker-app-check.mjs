// The session header's Skills menu, in the real app: the real main process and renderer, with Node's REPL standing in for
// Antigravity CLI (`agy`, a CLI that recognises a `/skill` only at the start of its prompt). The REPL echoes what reaches
// its prompt and answers an Enter visibly, so the check sees exactly what was inserted, where, and that nothing was sent.
// Every CLI home is an empty one of its own, so nothing of the person's settings is read or changed.
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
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
    // The fixture opens on a trust screen, as a CLI does in a folder it has not been told to trust; Enter answers it and
    // starts the REPL. Node loads this module in place of its REPL; Electron itself starts none, so it never loads it there.
    const startup = join(directory, 'trust-then-repl.cjs')
    await writeFile(startup, [
      "process.stdout.write('Do you trust the files in this folder?\\r\\n 1. Yes, proceed\\r\\n')",
      'if (process.stdin.isTTY) process.stdin.setRawMode(true)',
      'process.stdin.resume()',
      "process.stdin.once('data', () => {",
      '  if (process.stdin.isTTY) process.stdin.setRawMode(false)',
      '  process.stdin.pause()',
      "  require('node:repl').start('> ')",
      '})',
    ].join('\n'))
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
    const project = createWorkspaceProfile(repo)
    project.defaultResumeMode = 'new'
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
    const insert = (tabId, skill) => ui(`window.copilotDesktop.insertSkill(${JSON.stringify(tabId)}, ${JSON.stringify(skill)})`)
    const results = {}

    await until('!!document.querySelector(".xterm")', 'first session', 60_000)
    process.env.NODE_REPL_EXTERNAL_MODULE = process.env.CLI_TRUST_MODULE
    // Two Antigravity (REPL fixture) tabs.
    const opened = []
    for (const title of ['Agy one', 'Agy two']) {
      await ui(`window.copilotDesktop.createTab('new', ${JSON.stringify(project.id)}, ${JSON.stringify(title)}, { cli: 'antigravity' })`)
      opened.push(await tabWhere(tab => tab.cli === 'antigravity' && tab.title === title && tab.status === 'running' && tab.processId, `${title} runs`, 60_000))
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
    assert.match(trusted.reason, /asking whether to trust this folder/)
    results.trustRefused = trusted.reason
    for (const tab of opened) await write(tab.id, '\r')
    for (const tab of opened) await waitFor(tab, text => text.trimEnd().endsWith('>'), 'No REPL prompt')
    await delay(800)

    // The menu, through the real renderer: shown, every skill listed with its example and input.
    await ui(`window.copilotDesktop.activateTab(${JSON.stringify(one.id)})`)
    await until(`[...document.querySelectorAll('.bundled-skills-toggle')].some(button => button.getClientRects().length > 0)`, 'Skills button visible')
    await ui(`[...document.querySelectorAll('.bundled-skills-toggle')].find(button => button.getClientRects().length > 0).click()`)
    await until(`document.querySelectorAll('.bundled-skills-item').length === 5`, 'five skills listed')
    const listed = await ui(`[...document.querySelectorAll('.bundled-skills-item')].map(item => item.innerText)`)
    for (const name of ['review-pr', 'fix-pr', 'review-and-fix-pr', 'review-meeting', 'deliver-pr']) {
      assert.ok(listed.some(text => text.startsWith(name) && text.includes('Example:') && text.includes('You supply:')), `${name} is listed with an example`)
    }
    await writeFile(join(out, 'menu.png'), (await main.webContents.capturePage()).toPNG())
    // Escape in the menu closes it.
    await ui(`document.querySelector('.bundled-skills-menu').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
    await until(`!document.querySelector('.bundled-skills-menu')`, 'Escape closes the menu')

    // Empty prompt: the invocation lands in tab one only, and nothing is sent.
    const beforeTwo = await snapshot(two.id)
    assert.deepEqual(await insert(one.id, 'review-pr'), { ok: true, text: '/review-pr ' })
    await delay(800)
    assert.match(await promptLine(one.id), /^\/review-pr\s*$/, 'the invocation is in tab one\'s prompt')
    assert.equal(await snapshot(two.id), beforeTwo, 'tab two is untouched')
    assert.doesNotMatch(await snapshot(one.id), /Uncaught|SyntaxError/, 'nothing was submitted')
    results.inserted = await promptLine(one.id)

    // Text in the prompt: a slash-at-start CLI refuses and keeps it.
    const refused = await insert(one.id, 'fix-pr')
    assert.equal(refused.ok, false)
    assert.match(refused.reason, /Send or clear the text in this prompt first/)
    await delay(400)
    assert.match(await promptLine(one.id), /^\/review-pr\s*$/, 'the typed text stays, nothing added')
    results.refusedWithDraft = refused.reason

    // Ctrl+C clears the REPL line and the draft; inserting works again.
    await write(one.id, '\x03')
    await delay(800)
    assert.deepEqual(await insert(one.id, 'deliver-pr'), { ok: true, text: '/deliver-pr ' })
    await delay(600)
    assert.match(await promptLine(one.id), /^\/deliver-pr\s*$/)
    await write(one.id, '\x03')
    await delay(600)

    // Past startup, output that talks about trusting a folder is ordinary text.
    await write(two.id, 'console.log("Do you trust " + "this folder?")\r')
    await delay(1000)
    assert.deepEqual(await insert(two.id, 'review-pr'), { ok: true, text: '/review-pr ' })
    await delay(600)
    assert.match(await promptLine(two.id), /^\/review-pr\s*$/)
    await write(two.id, '\x03')
    await delay(600)

    // A bare /command may have opened a panel that takes the keys: refused until Esc.
    await write(two.id, '/skills\r')
    await delay(800)
    const panel = await insert(two.id, 'fix-pr')
    assert.equal(panel.ok, false)
    assert.match(panel.reason, /may have opened a panel in Antigravity CLI\. Press Esc/)
    results.panelRefused = panel.reason
    await write(two.id, '\x03')
    await delay(600)
    await write(two.id, '\x1b')
    // Past readline's escape timeout, so the REPL does not read Esc and the next "/" as Alt+/.
    await delay(1000)
    assert.deepEqual(await insert(two.id, 'fix-pr'), { ok: true, text: '/fix-pr ' })
    await delay(600)
    assert.match(await promptLine(two.id), /\/fix-pr\s*$/)

    // A narrow window: the menu stays inside it.
    // The main window has a minimum width; zoom takes the page down to about 500 CSS px, the narrow pop-out case.
    main.setContentSize(800, 700)
    main.webContents.setZoomFactor(1.6)
    await delay(800)
    await ui(`window.copilotDesktop.activateTab(${JSON.stringify(two.id)})`)
    await delay(300)
    await ui(`[...document.querySelectorAll('.bundled-skills-toggle')].find(button => button.getClientRects().length > 0).click()`)
    await until(`document.querySelectorAll('.bundled-skills-item').length === 5`, 'menu in a narrow window')
    await delay(200)
    const bounds = await ui(`(() => { const r = document.querySelector('.bundled-skills-menu').getBoundingClientRect(); return { left: r.left, right: r.right, width: innerWidth } })()`)
    assert.ok(bounds.width <= 560, `the page is narrow: ${JSON.stringify(bounds)}`)
    assert.ok(bounds.left >= 0 && bounds.right <= bounds.width, `menu inside the window: ${JSON.stringify(bounds)}`)
    main.webContents.setZoomFactor(1)
    await writeFile(join(out, 'menu-narrow.png'), (await main.webContents.capturePage()).toPNG())
    results.narrowMenu = bounds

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
