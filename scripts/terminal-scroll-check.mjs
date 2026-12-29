// The place in a scrolled-up session terminal, in the real app: the real main process, PTY and TerminalPane. The CLI is a
// stand-in that, like Codex, answers every resize by clearing the screen and the history (CSI 2 J, CSI 3 J) and printing
// the conversation again. The scroll bar is dragged with native mouse events and the window is really resized. What is
// checked is the first line on screen: the browser build of xterm can put the view 15 lines off while the scroll bar
// looks right, and headless xterm (terminal-scroll-anchor.test.ts) does not show that.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const artifacts = resolve('test-results/terminal-scroll')
const delay = ms => new Promise(accept => setTimeout(accept, ms))
const BLOCKS = 150

// Node runs this in place of its prompt when it is started as `agy` without arguments (NODE_OPTIONS below).
const standIn = `
const blocks = (from, count) => Array.from({ length: count }, (_, i) => [
  'LINE ' + String(from + i).padStart(4, '0') + ' some output of a long conversation', '  Called tool({"wait_seconds":45})', '    {"done": false}', ''].join('\\r\\n')).join('\\r\\n')
const clear = '\\x1b[2J\\x1b[3J\\x1b[H'
let reprint = false, stream = false, timer, printed = ${BLOCKS}
const write = text => process.stdout.write(text)
process.stdin.setRawMode(true)
process.stdin.on('data', data => {
  const key = String(data)
  if (key.includes('r')) reprint = true
  if (key.includes('p')) reprint = false
  if (key.includes('s')) stream = true
  if (key.includes('c')) write(clear + '$ ')
  if (key.includes('n')) write('\\r\\n' + blocks(5000, 60) + 'THE END')
})
process.stdout.on('resize', () => {
  if (!reprint) return
  clearTimeout(timer)
  timer = setTimeout(() => {
    write(clear + blocks(0, printed))
    if (!stream) return
    stream = false
    let left = 20
    const next = setInterval(() => { write('\\r\\n' + blocks(printed, 1)); printed += 1; if (--left === 0) clearInterval(next) }, 40)
  }, 75)
})
write(blocks(0, printed))
`

if (!process.versions.electron) {
  await mkdir(artifacts, { recursive: true })
  await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: false }))
  const directory = await mkdtemp(join(process.env.CHECK_TMP ?? tmpdir(), 'terminal-scroll-'))
  let timer
  try {
    const bin = join(directory, 'bin')
    await mkdir(bin)
    // Node answers --version for both. The Copilot one only keeps the app from looking for the real CLI.
    for (const name of ['agy', 'copilot']) {
      if (process.platform === 'win32') await copyFile(process.execPath, join(bin, `${name}.exe`))
      else await symlink(process.execPath, join(bin, name))
    }
    const program = join(directory, 'stand-in.cjs')
    await writeFile(program, standIn)
    const preload = join(directory, 'preload.cjs')
    await writeFile(preload, `if (process.stdout.isTTY && process.argv.length === 1 && !process.versions.electron) {
      const env = { ...process.env }; delete env.NODE_OPTIONS
      process.exit(require('node:child_process').spawnSync(process.execPath, [${JSON.stringify(program)}], { stdio: 'inherit', env }).status ?? 1)
    }`)
    const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
    const env = { ...process.env, SCROLL_DIR: directory, SCROLL_ARTIFACTS: artifacts, SCROLL_PRELOAD: preload, COPILOT_DESKTOP_MEETING_MCP_PORT: '0',
      ANTIGRAVITY_GEMINI_DIR: join(directory, 'gemini-home'), [pathKey]: [bin, process.env[pathKey]].filter(Boolean).join(delimiter) }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.SHELL // Keep the stand-ins first when Electron constructs its POSIX PATH.
    const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url)], { env, stdio: 'inherit', windowsHide: true })
    timer = setTimeout(() => child.kill(), 300_000)
    const code = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', accept) })
    const result = JSON.parse(await readFile(join(artifacts, 'result.json'), 'utf8'))
    for (const step of result.steps ?? []) console.log(JSON.stringify(step))
    assert.equal(code, 0, `Terminal scroll check failed: ${result.error ?? 'no result'}`)
    assert.equal(result.passed, true)
    console.log('A scrolled-up session terminal keeps its place across resizes and reprints, and follows again after a clear.')
  } finally {
    clearTimeout(timer)
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {})
  }
} else {
  const { app, BrowserWindow } = await import('electron')
  const { SCROLL_DIR: directory, SCROLL_ARTIFACTS: out } = process.env
  // A covered or locked screen would stop the frames xterm draws in.
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.commandLine.appendSwitch('disable-renderer-backgrounding')
  const userData = join(directory, 'userdata')
  app.setPath('userData', userData)
  const steps = []
  run().then(() => writeFile(join(out, 'result.json'), JSON.stringify({ passed: true, steps }, null, 2))).then(() => app.exit(0), async error => {
    console.error(error)
    await writeFile(join(out, 'result.json'), JSON.stringify({ passed: false, error: String(error), steps }, null, 2)).catch(() => {})
    app.exit(1)
  })

  async function run() {
    for (const name of ['copilot-home', 'claude-home', 'codex-home', 'userdata', 'project']) await mkdir(join(directory, name), { recursive: true })
    process.env.COPILOT_HOME = join(directory, 'copilot-home')
    process.env.COPILOT_DISABLE_KEYTAR = '1'
    process.env.CLAUDE_CONFIG_DIR = join(directory, 'claude-home')
    process.env.CODEX_HOME = join(directory, 'codex-home')
    process.env.NODE_OPTIONS = `--require ${JSON.stringify(process.env.SCROLL_PRELOAD.replaceAll('\\', '/'))}`
    const repo = join(directory, 'project')
    execFileSync('git', ['init', '-q'], { cwd: repo })
    const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
    const project = createWorkspaceProfile(repo, 'default', 'new')
    project.tabs = [{ title: 'Scroll check', lastSessionId: null, cli: 'antigravity' }]
    await writeDesktopConfig(join(userData, 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG, profiles: [project], activeProfileId: project.id,
      closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false })
    await import('../dist/src/main/main.js')
    await app.whenReady()
    const until = async (read, label, timeout) => {
      const end = Date.now() + timeout
      for (;;) {
        const value = await read()
        if (value) return value
        if (Date.now() > end) throw new Error(`Timed out: ${label}`)
        await delay(100)
      }
    }
    const main = await until(() => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('index.html')), 'the main window', 60_000)
    main.setContentSize(1300, 850)
    const ui = code => main.webContents.executeJavaScript(code)
    const tab = await until(async () => (await ui('window.copilotDesktop.getState()').catch(() => null))?.tabs?.[0], 'the session tab', 60_000)
    await ui('window.lastOutput = 0; window.copilotDesktop.onTabOutput(() => { window.lastOutput = Date.now() }); 0')
    if (tab.status === 'dormant') await ui(`window.copilotDesktop.restartTab(${JSON.stringify(tab.id)}).then(() => 0)`)
    const send = keys => ui(`window.copilotDesktop.writeTab(${JSON.stringify(tab.id)}, ${JSON.stringify(keys)}).then(() => 0)`)
    /** What the person sees: the first numbered line and its row, whether the last line shows, and the scroll bar. */
    const read = () => ui(`(() => {
      const pane = document.querySelector('.terminal-pane-active .xterm')
      const rows = [...pane?.querySelectorAll('.xterm-rows > div') ?? []].map(row => row.textContent)
      const bar = pane?.querySelector('.xterm-scrollable-element > .scrollbar.vertical')?.getBoundingClientRect()
      const slider = pane?.querySelector('.xterm-scrollable-element > .scrollbar.vertical > .slider')?.getBoundingClientRect()
      const row = rows.findIndex(text => /LINE \\d+/.test(text)), room = bar && slider ? bar.height - slider.height : 0
      return { line: /LINE \\d+/.exec(rows[row] ?? '')?.[0] ?? null, row, end: rows.some(text => text.includes('THE END')), height: rows.length,
        at: room > 1 ? Math.round((slider.top - bar.top) / room * 100) / 100 : null,
        mouse: room > 1 ? { x: slider.left + slider.width / 2, y: slider.top + slider.height / 2, top: bar.top + slider.height / 2, room } : null }
    })()`)
    const seen = ({ line, row, at }) => ({ line, row, at })
    const quiet = () => until(async () => Date.now() - await ui('window.lastOutput') > 1200, 'the output rests', 30_000)
    await until(async () => (await read()).at === 1, 'a history with a scroll bar', 90_000)
    await quiet()

    const drag = async to => {
      const { mouse } = await read()
      const event = (type, y, extra) => main.webContents.sendInputEvent({ type, x: Math.round(mouse.x), y: Math.round(y), ...extra })
      const target = mouse.top + mouse.room * to + (to === 1 ? 60 : 0)
      event('mouseMove', mouse.y)
      await delay(50)
      event('mouseDown', mouse.y, { button: 'left', clickCount: 1 })
      for (let i = 1; i <= 6; i++) { event('mouseMove', mouse.y + (target - mouse.y) * i / 6, { button: 'left', modifiers: ['leftButtonDown'] }); await delay(25) }
      event('mouseUp', target, { button: 'left', clickCount: 1 })
      await delay(300)
    }
    const resize = async (name, to, size) => {
      await drag(to)
      const before = await read()
      main.setContentSize(...size)
      await delay(1300)
      await quiet()
      const after = await read()
      steps.push({ name, before: seen(before), after: seen(after) })
      await writeFile(join(out, `${name.replaceAll(' ', '-')}.png`), (await main.webContents.capturePage()).toPNG())
      return { before, after }
    }
    const failures = []
    const same = async (name, size) => {
      const { before, after } = await resize(name, 0.5, size)
      if (!before.line || before.at < 0.4 || before.at > 0.6) throw new Error(`${name}: the scroll bar was not dragged to the middle: ${JSON.stringify(before)}`)
      if (before.line !== after.line || before.row !== after.row) failures.push(`${name}: ${before.line} in row ${before.row} became ${after.line} in row ${after.row}`)
    }
    for (const [kind, key] of [['resize only', 'p'], ['reprint', 'r']]) {
      await send(key)
      await same(`${kind} narrower`, [1050, 850])
      await same(`${kind} wider`, [1300, 850])
      await same(`${kind} shorter`, [1300, 600])
      await same(`${kind} taller`, [1300, 850])
    }
    const bottom = await resize('reprint at the end', 1, [1100, 800])
    if (bottom.after.at !== 1) failures.push(`the end: the scroll bar moved to ${bottom.after.at}`)
    await send('s')
    await same('reprint then more output', [1300, 850])

    await drag(0.5)
    await send('c')
    await until(async () => (await read()).at === null, 'the history is cleared', 10_000)
    await delay(5500)
    await send('n')
    await until(async () => (await read()).at !== null, 'a new history', 10_000)
    await quiet()
    const cleared = await read()
    steps.push({ name: 'new output after a clear', after: { ...seen(cleared), end: cleared.end } })
    if (!cleared.end) failures.push(`after a clear the view did not follow: ${JSON.stringify(seen(cleared))}`)
    assert.deepEqual(failures, [])
  }
}
