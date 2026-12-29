// File tabs in the real app: the built main process, preload, renderer and viewer script, driven through the window.
// Pass 1 opens files the way a terminal click does and checks every view; pass 2 starts the app again on the same data
// and checks that the tabs come back showing the right worktree's file.
// With --asar=<path to app.asar> the main process, renderer and viewer script are the packaged ones, read from inside the
// archive: this proves the viewer script that is loaded on first use is found in a packaged build, with no network.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import fileSystem from 'node:fs/promises'
import { mkdir, readFile, rename, rm, symlink, truncate, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { fileViewerEnvironment, startFileViewer } from './file-viewer-startup.mjs'
import { makePdf } from './pdf-fixture.mjs'

const out = resolve('test-results/file-viewer-app')
const delay = ms => new Promise(done => setTimeout(done, ms))
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNk+M9Qz8DAwMDEAAUAGxEBgQ8XrCQAAAAASUVORK5CYII=', 'base64')

if (!process.versions.electron) {
  await mkdir(out, { recursive: true })
  const directory = join(out, `run-${Date.now()}`)
  const clipboardOnly = process.argv.includes('--clipboard-only')
  for (const pass of clipboardOnly ? ['clipboard'] : process.argv.includes('--quote-only') ? ['quote'] : ['1', '2', 'quote']) {
    const env = await fileViewerEnvironment(directory, pass)
    if (pass === 'quote') {
      env.ANTIGRAVITY_GEMINI_DIR = join(directory, 'gemini')
      // A real PTY with a predictable idle screen. Record every input byte, including any accidental Enter.
      await writeFile(join(directory, 'prompt.cjs'), String.raw`
const fs = require('node:fs')
process.stdin.setRawMode(true)
process.stdin.on('data', data => fs.appendFileSync(__dirname + '/' + process.pid + '.log', data))
process.stdout.write('\x1b[?2004h──────\r\n> \r\n──────\r\n? for shortcuts')
`)
    }
    const flags = process.argv.slice(2).filter(arg => arg.startsWith('--asar='))
    if (process.platform === 'win32' && pass === 'clipboard') {
      // Resolve Git in the launcher. The clipboard child's PATH excludes host CLI directories.
      const { resolveGitExecutable } = await import('../dist/src/main/git-runner.js')
      const git = await resolveGitExecutable()
      assert.ok(git && isAbsolute(git.path), 'Could not locate Git for the clipboard fixture')
      flags.push('--git=' + git.path)
    }
    const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url), ...flags, pass === 'quote' ? join(directory, 'quote') : directory, pass], { env, stdio: 'inherit', windowsHide: true })
    const timer = setTimeout(() => child.kill(), 240_000)
    try { assert.equal(await new Promise((done, reject) => { child.once('error', reject); child.once('exit', done) }), 0, `pass ${pass} failed`) }
    finally { clearTimeout(timer) }
  }
  if (!clipboardOnly && !process.argv.includes('--quote-only')) console.log(`PASS: File tabs in the real app, across a restart${process.argv.some(arg => arg.startsWith('--asar=')) ? ' (packaged archive)' : ''}`)
} else {
  const { app, BrowserWindow, shell, clipboard, dialog } = await import('electron')
  const [directory, pass] = process.argv.slice(-2)
  const asar = process.argv.find(arg => arg.startsWith('--asar='))?.slice('--asar='.length)
  const built = path => asar ? pathToFileURL(join(resolve(asar), 'dist', 'src', 'main', path)).href : `../dist/src/main/${path}`
  app.setPath('userData', join(directory, 'userdata'))
  void run().catch(error => { console.error(error); app.exit(1) })

  async function run() {
    const workspace = join(directory, 'workspace'), worktree = join(workspace, 'worktrees', 'linked-worktree'), outside = join(directory, 'outside')
    process.env.COPILOT_HOME = join(directory, 'copilot-home')
    process.env.COPILOT_DISABLE_KEYTAR = '1'
    const revealed = []
    shell.showItemInFolder = path => { revealed.push(path) }
    const openedWithApp = []
    shell.openPath = async path => { openedWithApp.push(path); return '' }
    const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, workspaceProfileId, writeDesktopConfig } = await import(built('desktop-config.js'))
    const profileId = workspaceProfileId(workspace)
    if (pass !== '2') {
      await mkdir(join(directory, 'userdata'), { recursive: true })
      await mkdir(join(directory, 'copilot-home'), { recursive: true })
      await mkdir(join(workspace, 'src'), { recursive: true })
      await mkdir(join(workspace, 'docs', 'img'), { recursive: true })
      await mkdir(join(workspace, 'folder with spaces'))
      await mkdir(join(workspace, 'worktrees'))
      await mkdir(outside)
      let git = 'git'
      if (process.platform === 'win32' && pass === 'clipboard') {
        git = process.argv.find(arg => arg.startsWith('--git='))?.slice('--git='.length)
        assert.ok(git && isAbsolute(git), 'Expected an absolute Git path for the clipboard fixture')
      }
      execFileSync(git, ['init', '-q'], { cwd: workspace, stdio: 'pipe' })
      await writeFile(join(workspace, 'src', 'app.ts'), ['// main version', 'export function answer(): number {', '  const value = 42', '  return value', '}', '/* a block', '', '   comment */', ''].join('\n'))
      await writeFile(join(workspace, 'folder with spaces', 'notes.txt'), '\nplain notes\n\n\nsecond line\n' + 'more text\n'.repeat(100))
      await writeFile(join(workspace, 'docs', 'img', 'dot.png'), PNG)
      await writeFile(join(workspace, 'docs', 'other.md'), '# Other page\n')
      await writeFile(join(workspace, 'docs', 'guide.md'), [
        '# Guide title', '', 'Some **bold** text and a [relative link](other.md) and a [web link](https://example.com/page).', '',
        '## Second part', '', '| Name | Count |', '| :--- | ---: |', '| apples | 3 |', '',
        '- [x] done item', '- [ ] open item', '', '```ts', 'const greeting: string = "hi"', '```', '',
        '![local dot](img/dot.png)', '', '![the same dot again](img/dot.png)', '', '![remote](https://example.com/tracker.png)', '', '![escape](../../outside/secret.png)', '',
        '<script>window.pwned = 1</script>', '<img src="x" onerror="window.pwned = 2">', '<a href="javascript:window.pwned=3">bad link</a>',
        '<iframe src="https://example.com"></iframe>', '<form action="https://example.com"><input name="q"><button>send</button></form>',
        '<div style="position:fixed;inset:0;background:red" class="app-shell file-panel-header">styled</div>', '<h2 id="root">clobber</h2>', '',
        '[jump](#second-part)', '',
      ].join('\n'))
      await writeFile(join(workspace, 'pixel.png'), PNG)
      await writeFile(join(workspace, 'tool.exe'), Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]))
      await writeFile(join(workspace, 'archive.zip'), Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x00, 0x00]))
      await writeFile(join(outside, 'secret.txt'), 'outside secret\n')
      await writeFile(join(outside, 'secret.png'), PNG)
      await symlink(outside, join(workspace, 'escape'), 'junction')
      execFileSync(git, ['add', 'src', 'docs'], { cwd: workspace, stdio: 'pipe' })
      execFileSync(git, ['-c', 'user.name=File fixture', '-c', 'user.email=file@example.invalid', 'commit', '-qm', 'Fixture'], { cwd: workspace, stdio: 'pipe' })
      execFileSync(git, ['worktree', 'add', '--detach', worktree], { cwd: workspace, stdio: 'pipe' })
      await writeFile(join(worktree, 'src', 'app.ts'), '// worktree version\nexport const where = "worktree"\n')
      const profile = createWorkspaceProfile(workspace)
      // Clipboard opens files from the workspace directly. A CLI may never start on CI.
      if (pass === 'clipboard') profile.manualSessionStart = true
      else profile.tabs = [{ title: profile.name, lastSessionId: null }]
      const alternateProfile = { ...createWorkspaceProfile(outside), manualSessionStart: true }
      await writeDesktopConfig(join(directory, 'userdata', 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG, profiles: [profile, alternateProfile], activeProfileId: profile.id,
        openFilesOutsideWorkspace: pass === 'clipboard',
        closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false })
    }
    const errors = []
    const capture = async (window, name) => writeFile(join(out, name), (await window.webContents.capturePage()).toPNG())
    const { win, activeTabId } = await startFileViewer({
      app, pass, profileId, launch: () => import(built('main.js')),
      prepare(window) {
        // These checks drive rendering while other windows may cover the test window.
        window.webContents.setBackgroundThrottling(false)
        window.setContentSize(1500, 900)
        window.webContents.on('console-message', details => { if (details.level === 'error') errors.push(details.message) })
      },
      screenshot: window => capture(window, `failure-pass${pass}.png`),
    })
    // While the sanitizer parses a file in a detached document, Chromium reports each inline handler it meets as blocked by
    // the page's policy. Nothing runs (window.pwned is checked below) and the handler is not in the output.
    // The email sandbox check also deliberately attempts one blocked script in the frame.
    const quiet = message => !/Autofill|DevTools|Executing inline event handler violates|Blocked script execution in 'about:srcdoc' because the document's frame is sandboxed/.test(message)
    const ui = code => win.webContents.executeJavaScript(code).catch(error => { throw new Error(`${error}\n${code}`) })
    const shot = name => capture(win, name)
    const until = async (code, label) => {
      const end = Date.now() + 20_000
      while (Date.now() < end) { if (await ui(`Boolean(${code})`)) return; await delay(30) }
      await shot(`failure-pass${pass}.png`)
      throw new Error(`Timed out: ${label}\n${await ui('document.body.innerText')}`)
    }
    const panel = '.tool-file-host:not([hidden])'
    const q = (selector, expression = 'element') => ui(`(() => { const element = document.querySelector(${JSON.stringify(`${panel} ${selector}`)}); return element ? ${expression} : null })()`)
    const checkSelectionCopy = async (expected, label) => {
      await clipboard.writeText('before copy')
      win.webContents.copy()
      for (let index = 0; index < 50 && await clipboard.readText() === 'before copy'; index++) await delay(20)
      assert.ok((await clipboard.readText()).replace(/\r\n?/g, '\n') === expected, `Copied source differs from ${label}`)
      const [item] = await clipboard.read()
      if (item?.types.includes('text/html')) {
        const html = await (await item.getType('text/html')).text()
        assert.ok(!/class="file-ln"[^>]*>\d+/.test(html), 'no gutter numbers in rich text')
      }
      await ui('getSelection().removeAllRanges()')
    }
    const checkSourceCopy = async path => {
      const expected = (await readFile(join(workspace, path), 'utf8')).replace(/\r\n?/g, '\n')
      await q('.file-code', `(() => {
        element.focus()
        element.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true, cancelable: true }))
      })()`)
      await checkSelectionCopy(expected, path)
    }
    const click = label => ui(`[...document.querySelectorAll(${JSON.stringify(`${panel} button`)})].find(button => button.textContent === ${JSON.stringify(label)}).click()`)
    const buttons = () => ui(`[...document.querySelectorAll(${JSON.stringify(`${panel} .file-panel-actions button, ${panel} .file-card button`)})].map(button => button.textContent)`)
    const tools = async () => (await ui('window.copilotDesktop.toolsState()')).projects.find(project => project.profileId === profileId)
    const fileTabs = async () => (await tools()).tabs.filter(tab => tab.kind === 'file')
    const action = value => ui(`window.copilotDesktop.toolsAction(${JSON.stringify(profileId)}, ${JSON.stringify(value)})`)
    const activateSession = id => ui(`window.copilotDesktop.activateTab(${JSON.stringify(id)})`)
    const activateWorkspace = id => ui(`window.copilotDesktop.activateProfile(${JSON.stringify(id)})`)
    const folderPanel = '.workspace-folder-panel:not([hidden])'
    const folderPath = folderPanel + ' .workspace-folder-path'
    const backToFolder = `[...document.querySelectorAll(${JSON.stringify(panel + ' .file-panel-actions button')})].find(button => button.textContent === 'Back to folder')`
    const folderItem = name => `[...document.querySelectorAll(${JSON.stringify(folderPanel + ' .workspace-folder-entries button')})].find(button => button.title === ${JSON.stringify(name)})`
    const chooseFolderItem = async name => { await until(folderItem(name), `folder entry ${name}`); await ui(`${folderItem(name)}.click()`) }
    const folderAction = label => `[...document.querySelectorAll(${JSON.stringify(folderPanel + ' .workspace-folder-toolbar button')})].find(button => button.textContent === ${JSON.stringify(label)})`
    const goUp = () => ui(`${folderAction('Up')}.click()`)
    const pressEnter = async target => {
      await until(target, 'control is ready for keyboard input')
      await ui(`${target}.focus()`)
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
      win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' })
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
    }
    const launchFolder = async () => {
      const launcher = '.workspace-tools:not([hidden]) .tool-launcher'
      if (!await ui(`!!document.querySelector(${JSON.stringify(launcher)})`)) {
        await ui(`(document.querySelector('.workspace-tools:not([hidden]) [aria-label="New tab"]') ?? document.querySelector('.session-tools-toggle')).click()`)
      }
      await until(`document.querySelector(${JSON.stringify(launcher)})`, 'right-sidebar New tab launcher')
      await ui(`[...document.querySelectorAll(${JSON.stringify(launcher + ' button')})].find(button => button.querySelector('strong')?.textContent === 'Workspace Folder').click()`)
      await until(`document.querySelector(${JSON.stringify(folderPanel)})`, 'Workspace Folder is selected')
      const project = await tools()
      const folderTab = project.tabs.find(tab => tab.id === project.activeId)
      assert.equal(folderTab.kind, 'folder')
      return folderTab
    }
    const locationEndsWith = suffix => `document.querySelector(${JSON.stringify(folderPath)})?.title.endsWith(${JSON.stringify(suffix)})`
    const verifyDelayedOpenCanceled = async (folder, changeSelection, label) => {
      await until(folderItem('app.ts'), 'src is ready for another open')
      const originalRealpath = fileSystem.realpath
      let beginOpen, resumeOpen
      const openStarted = new Promise(done => { beginOpen = done })
      const pauseOpen = new Promise(done => { resumeOpen = done })
      fileSystem.realpath = async (path, ...args) => {
        if (path === workspace) {
          fileSystem.realpath = originalRealpath
          syncBuiltinESMExports()
          beginOpen()
          await pauseOpen
        }
        return originalRealpath(path, ...args)
      }
      syncBuiltinESMExports()
      const staleOpen = ui(`window.copilotDesktop.openWorkspaceFolderFile(${JSON.stringify(profileId)}, ${JSON.stringify(folder.id)}, 'src/app.ts')`)
      try {
        await Promise.race([openStarted, staleOpen.then(result => { throw new Error(`Folder open completed before the fixture paused it: ${JSON.stringify(result)}`) })])
        await changeSelection()
      } finally {
        fileSystem.realpath = originalRealpath
        syncBuiltinESMExports()
        resumeOpen()
      }
      assert.deepEqual(await staleOpen, { ok: false, reason: 'canceled' }, label)
      assert.equal((await tools()).activeId, folder.id)
      await until(locationEndsWith(' / src'), 'the newer folder selection is shown')
    }
    if (pass === '2') {
      // --- After a restart: both tabs are back, each showing its own root's file. ---
      const tabs = await fileTabs()
      assert.deepEqual(tabs.map(tab => tab.file.path), ['src/app.ts', 'src/app.ts'], 'both files with the same relative path came back')
      const [main, linked] = tabs
      assert.notEqual(main.file.root, linked.file.root)
      const folder = (await tools()).tabs.find(tab => tab.kind === 'folder')
      assert.ok(folder, 'Workspace Folder comes back after restart')
      await action({ type: 'select', id: folder.id })
      await until(folderItem('src'), 'restored folder starts at the workspace root')
      assert.equal(await ui(`${folderAction('Up')}.disabled`), true)
      await action({ type: 'select', id: main.id })
      await until(`document.querySelector(${JSON.stringify(`${panel} .file-code`)})?.textContent.includes('main version')`, 'restored main file')
      await action({ type: 'select', id: linked.id })
      await until(`document.querySelector(${JSON.stringify(`${panel} .file-code`)})?.textContent.includes('worktree version')`, 'restored worktree file')
      assert.equal(await ui(`Boolean(${backToFolder})`), false, 'a restored File tab has no previous folder opener')
      assert.ok(tabs.every(tab => tab.originFolderId === undefined))
      await shot('restored-worktree-tab.png')
      // The worktree goes away: the tab stays and says so; it is not dropped, and it does not fall back to the main file.
      execFileSync('git', ['worktree', 'remove', '--force', worktree], { cwd: workspace, stdio: 'pipe' })
      await click('Reload')
      await until(`document.querySelector(${JSON.stringify(`${panel} .file-panel-status`)})?.textContent.includes('no longer')`, 'missing root state')
      assert.equal((await fileTabs()).length, 2, 'a tab whose root is gone is kept')
      assert.equal(await q('.file-code'), null)
      await click('Close tab')
      await until(`document.querySelectorAll('.tool-file-host').length === 1`, 'closed by its own button')
      assert.deepEqual(errors.filter(quiet), [])
      console.log('PASS 2: restored File tabs, missing root')
      app.exit(0)
      return
    }

    if (pass !== 'clipboard') await ui('(async()=>{for(const tab of (await window.copilotDesktop.getState()).tabs) await window.copilotDesktop.unloadTab(tab.id)})()')
    const session = pass === 'clipboard' ? activeTabId : await ui('window.copilotDesktop.getState().then(state => state.activeTabId)')
    // An unloaded terminal can leave activeTabId null on a host without a CLI. Use the workspace
    // folder as the clipboard fixture's source so it does not depend on a running session.
    const source = pass === 'clipboard' ? { profileId, folder: workspace } : { tabId: session }
    const open = (path, location, from = source) => ui(`window.copilotDesktop.openFile(${JSON.stringify(from)}, ${JSON.stringify(path)}, ${JSON.stringify(location ?? null)})`)

    if (pass === 'clipboard') {
      const button = `[...document.querySelectorAll('${panel} button')].find(b => b.textContent === 'Copy file')`
      const notice = text => `document.querySelector('${panel} .file-panel-notice')?.textContent.includes(${JSON.stringify(text)})`
      // Paste into a separate file-accepting document. Only read the File delivered by Chromium's paste event.
      const receiver = new BrowserWindow({ show: false, webPreferences: { sandbox: true, backgroundThrottling: false } })
      await receiver.loadURL('data:text/html,<div contenteditable autofocus>Paste here</div>')
      for (const [name, bytes] of [['test image.png', PNG], ['notes #100%.txt', Buffer.from('Synthetic text file\n')]]) {
        const path = join(workspace, name)
        await writeFile(path, bytes)
        await fileSystem.chmod(path, 0o444)
        try {
          await clipboard.writeText('before copy')
          assert.deepEqual(await open(name), { ok: true })
          await until(`${button}?.disabled === false && document.querySelector('${panel} .file-panel-title strong')?.textContent === ${JSON.stringify(name)}`, 'copyable file')
          assert.equal(await clipboard.readText(), 'before copy')
          if (name.endsWith('.txt')) {
            await until(`document.querySelector('${panel} .file-lc')`, 'text to select')
            await q('.file-lc', 'getSelection().selectAllChildren(element)')
          }
          const selection = await ui('getSelection().toString()')
          if (name.endsWith('.txt')) assert.match(selection, /Synthetic text/)
          const point = await ui(`(() => { const r = ${button}.getBoundingClientRect(); return { x: Math.round(r.x + r.width/2), y: Math.round(r.y + r.height/2) } })()`)
          for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 })
          await until(notice('File copied'), 'native file write')
          assert.equal(await ui('getSelection().toString()'), selection)
          assert.equal(await ui('window.copilotDesktop.getState().then(s => s.activeTabId)'), session)
          assert.equal(await clipboard.has('text/uri-list'), true)
          await receiver.webContents.executeJavaScript(`
            document.querySelector('div').focus()
            window.result = new Promise(resolve => {
              addEventListener('paste', async event => {
                event.preventDefault()
                const files = event.clipboardData.files
                if (files.length !== 1) return resolve({ count: files.length })
                const file = files[0]
                resolve({ name: file.name, size: file.size, bytes: Array.from(new Uint8Array(await file.arrayBuffer())) })
              }, { once: true })
              setTimeout(() => resolve('Paste timed out'), 5000)
            })
            true`)
          receiver.webContents.paste()
          assert.deepEqual(await receiver.webContents.executeJavaScript('window.result'), { name, size: bytes.length, bytes: [...bytes] })
          await click('Copy path')
          await until(notice('Path copied'), 'path text')
          assert.equal(await clipboard.readText(), path)
          const id = (await tools()).activeId
          await assert.rejects(ui(`window.copilotDesktop.fileCommand(${JSON.stringify(profileId)}, ${JSON.stringify(id)}, 'copy-file', '0'.repeat(64))`), /changed/)
          assert.equal(await clipboard.readText(), path)
          assert.deepEqual(await readFile(path), bytes)
        } finally { await fileSystem.chmod(path, 0o644) }
      }
      receiver.destroy()
      const pendingPath = join(workspace, 'pending.txt')
      await writeFile(pendingPath, 'initial')
      assert.deepEqual(await open('pending.txt'), { ok: true })
      await until(`document.querySelector('${panel} .file-lc')?.textContent.includes('initial')`, 'pending copy fixture')
      const tab = (await tools()).activeId
      const args = `${JSON.stringify(profileId)}, ${JSON.stringify(tab)}`
      const revision = await ui(`window.copilotDesktop.fileRead(${args}, null).then(file => file.revision)`)
      const copy = command => ui(`window.copilotDesktop.fileCommand(${args}, '${command}', '${revision}')`)
      const realWorkspace = await fileSystem.realpath(workspace)
      // Hold only the first request. The second command must finish before the first resumes.
      const whileChecking = async (command, during, expected) => {
        const operation = command === 'copy-file' ? 'lstat' : 'realpath'
        const original = fileSystem[operation]
        const paused = Promise.withResolvers()
        const resume = Promise.withResolvers()
        fileSystem[operation] = async (path, ...rest) => {
          if (path === (operation === 'lstat' ? realWorkspace : pendingPath)) {
            fileSystem[operation] = original
            syncBuiltinESMExports()
            paused.resolve()
            await resume.promise
          }
          return original(path, ...rest)
        }
        syncBuiltinESMExports()
        const first = copy(command).then(() => 'unexpected success', error => error.message)
        try {
          await Promise.race([paused.promise, first.then(result => assert.fail(result))])
          await during()
        } finally {
          fileSystem[operation] = original
          syncBuiltinESMExports()
          resume.resolve()
        }
        assert.match(await first, expected)
      }
      await whileChecking('copy-file', () => copy('copy-path'), /newer copy/)
      assert.equal(await clipboard.readText(), pendingPath)
      await whileChecking('copy-path', () => copy('copy-file'), /newer copy/)
      assert.equal(await clipboard.has('text/uri-list'), true)
      await clipboard.writeText('before edit')
      await whileChecking('copy-file', () => writeFile(pendingPath, 'changed in place'), /changed/)
      assert.equal(await clipboard.readText(), 'before edit')
      // Rechecking permission when a tab returns must not reset a cached PDF to fit width.
      const outsidePdf = join(outside, 'outside.pdf')
      await writeFile(outsidePdf, makePdf([['Outside report']]))
      assert.deepEqual(await open(outsidePdf), { ok: true })
      const pdfId = (await tools()).activeId
      const page = `document.querySelector('${panel} .file-pdf .page')`
      await until(`${page}?.querySelector('.textLayer')?.textContent.includes('Outside report')`, 'outside PDF')
      assert.equal(await ui(button + '.disabled'), true)
      const width = `${page}?.getBoundingClientRect().width`
      const fitted = await ui(width)
      await click('+')
      await until(`${width} > ${fitted + 20}`, 'outside PDF zoom')
      const zoomed = await ui(width)
      await action({ type: 'select', id: tab })
      await until(`document.querySelector('${panel} .file-lc')`, 'return to text')
      await action({ type: 'select', id: pdfId })
      await until(page, 'return to outside PDF')
      const readPdf = known => ui(`window.copilotDesktop.fileRead(${JSON.stringify(profileId)}, ${JSON.stringify(pdfId)}, ${JSON.stringify(known)})`)
      assert.deepEqual(await readPdf((await readPdf(null)).revision), { status: 'unchanged', copyable: false })
      assert.equal(await ui(width), zoomed)
      assert.equal(await ui(button + '.disabled'), true)
      console.log('PASS: File tab native paste, read-only PNG and text bytes, selection, Copy path and stale revision')
      app.exit(0)
      return
    }

    if (pass === 'quote') {
      process.env.NODE_REPL_EXTERNAL_MODULE = resolve(directory, '..', 'prompt.cjs')
      const tabs = () => ui('window.copilotDesktop.getState().then(state => state.tabs)')
      const start = async title => {
        await ui(`window.copilotDesktop.createTab('new', ${JSON.stringify(profileId)}, ${JSON.stringify(title)}, { cli: 'antigravity' })`)
        for (let count = 0; count < 150; count++) {
          const tab = (await tabs()).find(tab => tab.title === title)
          if (tab?.screenActivity === 'idle') return tab
          await delay(100)
        }
        throw new Error('No fixture prompt: ' + JSON.stringify(await tabs()))
      }
      const other = await start('Other')
      const target = await start('Quote')
      const log = tab => readFile(resolve(directory, '..', tab.processId + '.log'), 'utf8').catch(() => '')
      const quoteButton = `[...document.querySelectorAll('${panel} button')].find(b => b.textContent === 'Quote in prompt')`
      const select = async () => {
        await q('.file-code', `(() => {
          const cells = element.querySelectorAll('.file-lc')
          const range = document.createRange()
          range.setStart(cells[5].querySelector('span').firstChild, 3)
          range.setEnd(cells[7].querySelector('span').firstChild, 10)
          getSelection().removeAllRanges()
          getSelection().addRange(range)
        })()`)
        await until(`${quoteButton}?.disabled === false`, 'source selection can be quoted')
      }
      const notice = text => `document.querySelector('${panel} .file-panel-notice')?.textContent.includes(${JSON.stringify(text)})`
      const show = async path => {
        assert.deepEqual(await open(path, null, { tabId: target.id }), { ok: true })
        await until(`document.querySelector('${panel} .file-code .hljs-comment')`, 'highlighted source')
        await delay(500)
      }
      await show('src/app.ts')
      await click('Wrap')
      await ui(`window.copilotDesktop.writeTab(${JSON.stringify(target.id)}, 'Explain')`)
      let confirm = async () => ({ response: 1 })
      dialog.showMessageBox = (window, options) => options.title === 'Quote in prompt' ? confirm() : Promise.resolve({ response: 0 })
      await select()
      await click('Copy file')
      await until(notice('File copied'), 'copied source file while editing a draft')
      assert.equal(await log(target), 'Explain')
      assert.equal(await ui(quoteButton + '.disabled'), false)
      await click('Quote in prompt')
      await until(notice('Quote added'), 'quote appended to draft')
      const fence = '```'
      const expected = 'Explain\x1b[200~\n\nFrom src/app.ts:6–8\n' + fence + '\na block\n\n   comment\n' + fence + '\x1b[201~'
      await delay(150)
      assert.equal(await log(target), expected)
      await writeFile(join(workspace, 'src', 'app.ts'), (await readFile(join(workspace, 'src', 'app.ts'), 'utf8')) + '// changed\n')
      await until(notice('Select the text again'), 'refresh drops the selection')
      assert.equal(await ui(quoteButton + '.disabled'), true)
      await select()
      let switched
      const switchDone = new Promise(resolve => { switched = resolve })
      confirm = async () => { await activateSession(other.id); switched(); return { response: 1 } }
      await click('Quote in prompt')
      await switchDone
      await delay(300)
      assert.equal((await ui('window.copilotDesktop.getState()')).activeTabId, other.id)
      assert.equal(await log(target), expected)
      assert.equal(await log(other), '')
      await activateSession(target.id)
      confirm = async () => ({ response: 1 })
      await show('worktrees/linked-worktree/src/app.ts')
      await q('.file-code', "getSelection().selectAllChildren(element.querySelector('.file-source-rows'))")
      await until(quoteButton + '?.disabled === false', 'select all')
      await click('Quote in prompt')
      await until(notice('worktree'), 'a nested worktree cannot be quoted into the parent')
      assert.equal(await log(target), expected)
      assert.equal(await log(other), '')
      console.log('PASS: File quote preserves the draft, checks the file, and never submits or changes sessions')
      app.exit(0)
      return
    }

    // --- Nothing is loaded or shown before the first file. ---
    assert.equal(await ui('typeof window.copilotFileViewers'), 'undefined', 'no viewer code is loaded at start-up')
    assert.equal((await fileTabs()).length, 0)

    // --- The New tab launcher opens a folder. Clicking a file opens the existing viewer in the dock. ---
    const firstFolder = await launchFolder()
    await until(folderItem('src'), 'initial workspace contents')
    assert.equal(await ui(`Boolean(${folderItem('escape')})`), false, 'folder links are not browsable entries')
    assert.equal(await ui(`${folderItem('src')}.dataset.kind`), 'folder')
    assert.equal(await ui(`${folderItem('pixel.png')}.dataset.kind`), 'file')
    assert.equal(await ui(`${folderAction('Up')}.disabled`), true)
    await ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
    await shot('workspace-folder.png')
    const dockWidth = (await tools()).width
    await action({ type: 'width', width: 320 })
    await chooseFolderItem('docs')
    await chooseFolderItem('img')
    await until(folderItem('dot.png'), 'image shown in the nested folder')
    assert.equal(await ui(`document.querySelector(${JSON.stringify(folderPath + ' [aria-current="location"]')}).textContent`), 'img')
    await until(`(() => {
      const pane = document.querySelector(${JSON.stringify(folderPanel)}).getBoundingClientRect()
      const controls = document.querySelectorAll(${JSON.stringify(folderPanel + ' .workspace-folder-toolbar button, ' + folderPath + ' [aria-current="location"]')})
      return pane.width <= 320 && [...controls].every(control => {
        const rect = control.getBoundingClientRect()
        return rect.width > 0 && rect.left >= pane.left && rect.right <= pane.right
      })
    })()`, 'navigation controls fit at the narrow dock width')
    await shot('workspace-folder-narrow.png')
    await ui(`document.querySelector(${JSON.stringify(folderPath + ' button[title="docs"]')}).click()`)
    await until(folderItem('guide.md'), 'ancestor breadcrumb returns to docs')
    await ui(`document.querySelector(${JSON.stringify(folderPath + ' > button')}).click()`)
    await until(folderItem('src'), 'root breadcrumb returns to the workspace')
    await action({ type: 'width', width: dockWidth })
    await pressEnter(folderItem('src'))
    await until(locationEndsWith(' / src'), 'navigated to src')
    assert.equal(await ui(`document.activeElement.matches(${JSON.stringify(folderPath)})`), true, 'keyboard navigation moves focus off the removed entry')
    await chooseFolderItem('app.ts')
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-code`)})?.textContent.includes('main version')`, 'file clicked in folder appears in a new File tab')
    assert.equal((await fileTabs()).length, 1)
    const firstFileId = (await fileTabs())[0].id
    assert.notEqual(firstFileId, firstFolder.id)
    await pressEnter(backToFolder)
    await until(locationEndsWith(' / src'), 'the folder tab keeps its location while viewing a file')
    await until(`document.activeElement?.dataset.tabId === ${JSON.stringify(firstFolder.id)}`, 'Back focuses the originating tab')
    await chooseFolderItem('app.ts')
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-code`)})?.textContent.includes('main version')`, 'clicking the same file selects its existing tab')
    assert.deepEqual((await fileTabs()).map(tab => tab.id), [firstFileId])
    await click('Back to folder')
    await until(locationEndsWith(' / src'), 'returns again to src')
    await verifyDelayedOpenCanceled(firstFolder, async () => {
      await action({ type: 'select', id: firstFileId })
      await action({ type: 'select', id: firstFolder.id })
    }, 'an open from an earlier folder selection cannot take over')
    await verifyDelayedOpenCanceled(firstFolder, async () => {
      await action({ type: 'visible', visible: false })
      await until(`!document.querySelector(${JSON.stringify(folderPanel)})`, 'the dock is hidden')
      await action({ type: 'visible', visible: true })
    }, 'hiding and showing the dock cancels an earlier file open')
    const alternateProfileId = (await ui('window.copilotDesktop.getState()')).profiles.find(profile => profile.path === outside).id
    await verifyDelayedOpenCanceled(firstFolder, async () => {
      assert.equal((await activateWorkspace(alternateProfileId)).activeProfileId, alternateProfileId)
      assert.equal((await activateWorkspace(profileId)).activeProfileId, profileId)
    }, 'leaving and returning to the workspace cancels an earlier file open')
    await goUp()
    await chooseFolderItem('folder with spaces')
    await chooseFolderItem('notes.txt')
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-code`)})?.textContent.includes('plain notes')`, 'a second file opens in its own tab')
    await checkSourceCopy('folder with spaces/notes.txt')
    await q('.file-code', `(() => {
      const lines = element.querySelectorAll('.file-lc')
      getSelection().setBaseAndExtent(lines[1].firstChild, 6, lines[4].firstChild, 6)
    })()`)
    await checkSelectionCopy('notes\n\n\nsecond', 'partial selection')
    assert.deepEqual((await fileTabs()).map(tab => tab.file.path), ['src/app.ts', 'folder with spaces/notes.txt'])
    await click('Back to folder')
    await until(locationEndsWith(' / folder with spaces'), 'the second file returns to its folder')
    await action({ type: 'close', id: (await fileTabs()).find(tab => tab.file.path.endsWith('/notes.txt')).id })
    await action({ type: 'close', id: firstFolder.id })
    await action({ type: 'select', id: firstFileId })
    await until(`document.querySelector(${JSON.stringify(panel)})`, 'first File tab remains after closing its folder')
    assert.equal(await ui(`Boolean(${backToFolder})`), false, 'a closed folder has no Back action')

    // --- A bare path with a location opens in a File tab, at that line. ---
    assert.deepEqual(await open('src/app.ts', { line: 3, column: 9 }), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-line-target`)})`, 'file tab at its line')
    assert.equal(await q('.file-line-target .file-ln', 'element.dataset.line'), '3')
    assert.match(await q('.file-line-target .file-lc', 'element.textContent'), /const value = 42/)
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-code .hljs-keyword`)})`, 'syntax colors')
    assert.deepEqual(await q('.file-line-target .file-ln', '[element.textContent, getComputedStyle(element, "::before").content]'), ['', '"3"'])
    await checkSourceCopy('src/app.ts')
    assert.equal(await q('.file-code .hljs-keyword', 'getComputedStyle(element).color'), 'rgb(255, 123, 114)', 'keywords are colored')
    assert.equal(await q('.file-code .hljs-comment', 'getComputedStyle(element).color'), 'rgb(139, 148, 158)')
    assert.equal(await ui('typeof window.copilotFileViewers.text.markdown'), 'function', 'the viewer script loaded on first use')
    const viewerUrl = await ui(`document.querySelector('script[src*="viewer-text"]').src`)
    assert.match(viewerUrl, /^file:/, 'the viewer is a local file')
    if (asar) assert.ok(viewerUrl.includes('app.asar'), `the viewer came from the packaged archive: ${viewerUrl}`)
    assert.equal(await q('.file-code', 'element.querySelectorAll(".file-line").length'), 9)
    assert.equal(await q('.file-code', '[...element.querySelectorAll(".file-line")].every(line => line.querySelectorAll(":scope > span").length === 2)'), true, 'a block comment across lines keeps every line well-formed')
    assert.equal(await q('.file-code', '[...element.querySelectorAll(".file-line")][7].querySelector(".hljs-comment") !== null'), true)
    assert.ok((await ui('[...document.querySelectorAll(".tool-tab")].map(tab => tab.textContent.trim()).join("|")')).endsWith('app.ts'), 'the tab is named after the file')
    assert.equal((await tools()).visible, true)
    assert.deepEqual(revealed, [])
    await shot('code-view.png')

    // --- The same file again, at another line: one tab, moved. ---
    assert.deepEqual(await open('./src/app.ts', { line: 5 }), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-line-target .file-ln`)})?.dataset.line === '5'`, 'second click moves the line')
    assert.equal((await fileTabs()).length, 1)
    assert.deepEqual(await open(join(workspace, 'src', 'app.ts')), { ok: true }, 'an absolute path to the same file')
    assert.equal((await fileTabs()).length, 1)
    if (process.platform === 'win32') {
      // Windows does not tell names apart by case: another spelling is the same file, kept under its real name.
      assert.deepEqual(await open('SRC/APP.TS'), { ok: true })
      assert.deepEqual((await fileTabs()).map(tab => tab.file.path), ['src/app.ts'])
    }

    // --- Find in the file, across colored spans. ---
    await click('Find')
    await ui(`(() => { const input = document.querySelector(${JSON.stringify(`${panel} .file-find input`)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'const value'); input.dispatchEvent(new Event('input',{bubbles:true})) })()`)
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-find [role=status]`)})?.textContent === '1 of 1'`, 'find result')
    assert.equal(await ui('CSS.highlights.get("file-find").size'), 1)

    // --- A quoted path with spaces; a folder and Ctrl+click go to the file manager. ---
    assert.deepEqual(await open('folder with spaces/notes.txt'), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-code`)})?.textContent.includes('plain notes')`, 'path with spaces')

    // --- Find left open in two File tabs: the hidden tab must not wipe the marks of the one shown. ---
    {
      const status = text => `document.querySelector(${JSON.stringify(`${panel} .file-find [role=status]`)})?.textContent === ${JSON.stringify(text)}`
      const marks = () => ui('[CSS.highlights.get("file-find")?.size ?? 0, CSS.highlights.get("file-find-current")?.size ?? 0]')
      await click('Find')
      await ui(`(() => { const input = document.querySelector(${JSON.stringify(`${panel} .file-find input`)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'plain'); input.dispatchEvent(new Event('input',{bubbles:true})) })()`)
      await until(status('1 of 1'), 'find in the second file')
      assert.deepEqual(await marks(), [1, 1])
      const [first, second] = await fileTabs()
      for (const [tab, text] of [[first, 'const value'], [second, 'plain'], [first, 'const value']]) {
        await action({ type: 'select', id: tab.id })
        await until(`${status('1 of 1')} && document.querySelector(${JSON.stringify(`${panel} .file-find input`)}).value === ${JSON.stringify(text)}`, `find shown again for ${text}`)
        await delay(200)
        assert.deepEqual(await marks(), [1, 1], `the marks for "${text}" are drawn when its tab is shown again`)
      }
      await click('×')
      await action({ type: 'select', id: second.id })
      await until(`document.querySelector(${JSON.stringify(`${panel} .file-find`)})`, 'second find still open')
      await click('×')
    }
    assert.deepEqual(await open('folder with spaces'), { ok: true, revealed: true })
    assert.deepEqual(await open('src/app.ts', { reveal: true }), { ok: true, revealed: true })
    assert.deepEqual(await open(workspace), { ok: true, revealed: true }, 'the workspace folder itself is revealed')
    assert.deepEqual(revealed.splice(0), [join(workspace, 'folder with spaces'), join(workspace, 'src', 'app.ts'), workspace])
    assert.equal((await fileTabs()).length, 2)

    // --- Outside the workspace, through a link, or missing: refused quietly. ---
    assert.deepEqual(await open(join(outside, 'secret.txt')), { ok: false, reason: 'outside-workspace' })
    assert.deepEqual(await open('../outside/secret.txt'), { ok: false, reason: 'outside-workspace' })
    assert.deepEqual(await open('escape/secret.txt'), { ok: false, reason: 'outside-workspace' }, 'a link that leaves the workspace')
    assert.deepEqual(await open('src/missing.ts'), { ok: false, reason: 'missing' })
    assert.equal((await fileTabs()).length, 2)

    // --- Settings > File links: "Open files outside the workspace". Off by default; on, outside paths open read-only. ---
    {
      await ui('window.copilotDesktop.openSettings()')
      let settings
      for (let attempt = 0; attempt < 200 && !settings; attempt++) { settings = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('/settings.html')); if (!settings) await delay(50) }
      assert.ok(settings, 'Settings window')
      const inSettings = code => settings.webContents.executeJavaScript(code)
      for (let attempt = 0; attempt < 200 && !(await inSettings('Boolean(window.copilotDesktopSettings)').catch(() => false)); attempt++) await delay(50)
      assert.equal((await inSettings('window.copilotDesktopSettings.get()')).openFilesOutsideWorkspace, false, 'off by default')
      // The checkbox is on the page, under its own heading, unticked.
      for (let attempt = 0; attempt < 200 && !(await inSettings('[...document.querySelectorAll("h2")].some(h => h.textContent === "File links")').catch(() => false)); attempt++) await delay(50)
      const box = '[...document.querySelectorAll("label.settings-row")].find(label => label.textContent.includes("Open files outside the workspace"))?.querySelector("input")'
      assert.equal(await inSettings(`${box}?.checked`), false)
      // Ticked as a person does: the click goes through the page, which saves the preference.
      await inSettings(`${box}.click()`)
      for (let attempt = 0; attempt < 100 && !(await inSettings('window.copilotDesktopSettings.get()')).openFilesOutsideWorkspace; attempt++) await delay(50)
      assert.equal((await inSettings('window.copilotDesktopSettings.get()')).openFilesOutsideWorkspace, true, 'the click saved the setting')
      const tabsBefore = (await fileTabs()).length
      assert.deepEqual(await open(join(outside, 'secret.txt')), { ok: true }, 'an absolute path outside the workspace opens')
      await until(`document.querySelector(${JSON.stringify(`${panel} .file-code`)})?.textContent.includes('outside secret')`, 'the outside file is shown')
      assert.equal((await fileTabs()).length, tabsBefore + 1)
      assert.deepEqual(await open('../outside/secret.txt'), { ok: true }, 'a relative path to the same file finds the same tab')
      assert.equal((await fileTabs()).length, tabsBefore + 1)
      assert.deepEqual(await open('escape/secret.txt'), { ok: true }, 'a link that leaves the workspace lands on the real file, the same tab')
      assert.equal((await fileTabs()).length, tabsBefore + 1)
      assert.deepEqual(await open(join(outside, 'nothing-here.txt')), { ok: false, reason: 'missing' }, 'a missing outside file is reported as missing')
      assert.deepEqual(await open(outside), { ok: true, revealed: true }, 'an outside folder is shown in the file manager')
      assert.deepEqual(revealed.splice(0), [outside])
      const outsideTab = (await fileTabs()).find(tab => tab.file.path === 'secret.txt')
      await writeFile(join(outside, 'outside.eml'), [
        'Subject: Outside attachment', 'Content-Type: multipart/mixed; boundary=b', '', '--b', 'Content-Type: text/plain',
        'Content-Disposition: attachment; filename=notes.txt', '', 'notes', '--b--', '',
      ].join('\r\n'))
      assert.deepEqual(await open(join(outside, 'outside.eml')), { ok: true })
      const outsideEmail = (await fileTabs()).find(tab => tab.file.path === 'outside.eml')
      const emailResult = await ui(`window.copilotDesktop.fileRead(${JSON.stringify(profileId)}, ${JSON.stringify(outsideEmail.id)}, null)`)
      assert.equal(emailResult.email.attachments[0].openable, true)
      await action({ type: 'select', id: outsideTab.id })
      // Off again: new outside paths are refused, and the tab already open stops reading its file.
      await inSettings(`${box}.click()`)
      for (let attempt = 0; attempt < 100 && (await inSettings('window.copilotDesktopSettings.get()')).openFilesOutsideWorkspace; attempt++) await delay(50)
      assert.deepEqual(await open(join(outside, 'secret.txt')), { ok: false, reason: 'outside-workspace' }, 'refused again once off')
      assert.deepEqual(await ui(`window.copilotDesktop.fileRead(${JSON.stringify(profileId)}, ${JSON.stringify(outsideTab.id)}, null)`), { status: 'root-missing' }, 'an open outside tab no longer reads')
      await assert.rejects(ui(`window.copilotDesktop.fileOpenEmailAttachment(${JSON.stringify(profileId)}, ${JSON.stringify(outsideEmail.id)}, ${JSON.stringify(emailResult.digest)}, 0)`), /email is no longer available/)
      await action({ type: 'close', id: outsideEmail.id })
      // The tab was on screen when the setting went off: what it showed is gone from the page, not only from new reads.
      await until(`!document.querySelector(${JSON.stringify(`${panel} .file-code`)})?.textContent.includes('outside secret') && !document.body.innerText.includes('outside secret')`, 'the visible outside file is cleared')
      // On again with the same tab still on screen: the file comes back, and an edit on disk shows without switching tabs.
      await inSettings(`${box}.click()`)
      for (let attempt = 0; attempt < 100 && !(await inSettings('window.copilotDesktopSettings.get()')).openFilesOutsideWorkspace; attempt++) await delay(50)
      await until(`document.querySelector(${JSON.stringify(`${panel} .file-code`)})?.textContent.includes('outside secret')`, 'the outside file is shown again')
      await delay(500)
      await writeFile(join(outside, 'secret.txt'), 'outside secret, edited after it came back\n')
      await until(`document.querySelector(${JSON.stringify(`${panel} .file-code`)})?.textContent.includes('edited after it came back')`, 'an edit after the setting came back on is shown')
      // Off once more, so the rest of the check runs with the default.
      await inSettings(`${box}.click()`)
      for (let attempt = 0; attempt < 100 && (await inSettings('window.copilotDesktopSettings.get()')).openFilesOutsideWorkspace; attempt++) await delay(50)
      await writeFile(join(outside, 'secret.txt'), 'outside secret\n')
      await action({ type: 'close', id: outsideTab.id })
      assert.equal((await fileTabs()).length, tabsBefore)
      settings.close()
    }

    // --- Markdown: rendered, safe, with local pictures only. ---
    assert.deepEqual(await open('docs/guide.md'), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-markdown h1`)})`, 'rendered Markdown')
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-markdown img[src^="data:image/png"]`)})`, 'local picture')
    await until(`document.querySelectorAll(${JSON.stringify(`${panel} .file-markdown .file-image-note`)}).length === 3`, 'remote, escaping and broken pictures replaced')
    const md = expression => q('.file-markdown', expression)
    assert.equal(await md('element.querySelector("h1").textContent'), 'Guide title')
    assert.equal(await md('element.querySelector("strong").textContent'), 'bold')
    assert.equal(await md('element.querySelectorAll("table td").length'), 2)
    assert.equal(await md('getComputedStyle(element.querySelector("td.file-align-right")).textAlign'), 'right')
    assert.equal(await md('element.querySelectorAll(".file-task").length'), 2)
    assert.equal(await md('element.querySelectorAll(".file-task-done").length'), 1)
    assert.equal(await md('element.querySelector("pre code .hljs-keyword") !== null'), true)
    await until(`document.querySelectorAll(${JSON.stringify(`${panel} .file-markdown img[src^="data:image/png"]`)}).length === 2`, 'a picture shown twice')
    assert.equal(await md('element.querySelectorAll("img").length'), 2, 'only the local picture, shown twice, is an image')
    assert.match(await md('[...element.querySelectorAll(".file-image-note")].map(note => note.textContent).join("|")'), /remote \(picture on the web, not loaded\)\|escape \(picture not found\)/)
    assert.equal(await md('element.querySelectorAll("script, iframe, form, input, button, style, [onerror], [style]").length'), 0)
    assert.equal(await md('[...element.querySelectorAll("a")].some(link => /javascript:/i.test(link.getAttribute("href") ?? ""))'), false)
    assert.equal(await ui('window.pwned'), undefined, 'no script from the file ran')
    assert.equal(await md('[...element.querySelectorAll("div")].find(div => div.textContent === "styled").className'), 'file-panel-header', 'only viewer classes survive')
    assert.equal(await md('getComputedStyle([...element.querySelectorAll("div")].find(div => div.textContent === "styled")).position'), 'static')
    assert.equal(await ui('document.getElementById("root").id'), 'root')
    assert.equal(await ui('document.getElementById("root").querySelector(".app-shell") !== null'), true, 'an id in the file cannot stand in for the app root')
    const requests = []
    win.webContents.session.webRequest.onBeforeRequest((details, done) => { if (/^https?:/.test(details.url)) requests.push(details.url); done({}) })
    await shot('markdown-view.png')

    // A heading anchor scrolls; a web link goes to the system browser; a relative link opens a File tab.
    await ui(`document.querySelector(${JSON.stringify(`${panel} .file-markdown a[href="#second-part"]`)}).click()`)
    const external = []
    shell.openExternal = async url => { external.push(url) }
    await ui(`document.querySelector(${JSON.stringify(`${panel} .file-markdown a[href="https://example.com/page"]`)}).click()`)
    for (let index = 0; index < 50 && !external.length; index++) await delay(20)
    assert.deepEqual(external, ['https://example.com/page'])
    assert.ok(win.webContents.getURL().endsWith('index.html'), 'the window did not navigate')
    await ui(`document.querySelector(${JSON.stringify(`${panel} .file-markdown a[href="other.md"]`)}).click()`)
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-markdown h1`)})?.textContent === 'Other page'`, 'relative link opens its file')
    assert.equal((await fileTabs()).length, 4)
    assert.deepEqual(requests, [], 'no file content caused a network request')

    // Source view, and a click with a line shows the source at that line.
    const guide = (await fileTabs()).find(tab => tab.file.path === 'docs/guide.md')
    await action({ type: 'select', id: guide.id })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-markdown h1`)})?.textContent === 'Guide title'`, 'back on the guide')
    await click('Source')
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-code`)})?.textContent.includes('# Guide title')`, 'Markdown source')
    await click('Wrap')
    await checkSourceCopy('docs/guide.md')
    await click('Wrap')
    await click('Rendered')
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-markdown h1`)})`, 'rendered again')
    assert.deepEqual(await open('docs/guide.md', { line: 5 }), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-line-target .file-ln`)})?.dataset.line === '5'`, 'a line click shows the source')

    // --- Pictures, and files with no viewer. ---
    assert.deepEqual(await open('pixel.png'), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-image img`)})?.naturalWidth === 2`, 'picture')
    assert.ok((await buttons()).includes('Open with default app'))
    assert.deepEqual(await open('tool.exe'), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-card`)})`, 'card for a program')
    assert.deepEqual(await buttons(), ['Reload', 'Copy path', 'Copy file', 'Reveal in folder', 'Reveal in folder'], 'a program is never offered Open with default app')
    const exe = (await fileTabs()).find(tab => tab.file.path === 'tool.exe')
    await assert.rejects(ui(`window.copilotDesktop.fileCommand(${JSON.stringify(profileId)}, ${JSON.stringify(exe.id)}, 'open')`), /not opened from here/)
    assert.deepEqual(openedWithApp, [], 'the main process refuses to start a program even when asked directly')
    await click('Reveal in folder')
    for (let index = 0; index < 50 && !revealed.length; index++) await delay(20)
    assert.deepEqual(revealed.splice(0), [join(workspace, 'tool.exe')])
    await click('Copy path')
    for (let index = 0; index < 50 && await clipboard.readText() !== join(workspace, 'tool.exe'); index++) await delay(20)
    assert.equal(await clipboard.readText(), join(workspace, 'tool.exe'))
    assert.deepEqual(await open('archive.zip'), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-card`)})?.textContent.includes('archive.zip')`, 'card for an archive')
    assert.deepEqual(await buttons(), ['Reload', 'Copy path', 'Copy file', 'Reveal in folder', 'Reveal in folder'], 'a file with no viewer can be copied or revealed')
    const zip = (await fileTabs()).find(tab => tab.file.path === 'archive.zip')
    await assert.rejects(ui(`window.copilotDesktop.fileCommand(${JSON.stringify(profileId)}, ${JSON.stringify(zip.id)}, 'open')`), /not opened from here/)
    assert.deepEqual(openedWithApp, [])
    const picture = (await fileTabs()).find(tab => tab.file.path === 'pixel.png')
    await ui(`window.copilotDesktop.fileCommand(${JSON.stringify(profileId)}, ${JSON.stringify(picture.id)}, 'open')`)
    assert.deepEqual(openedWithApp.splice(0), [join(workspace, 'pixel.png')], 'a picture the panel shows can be opened with its app')
    await shot('fallback-card.png')

    // --- PDF: pages drawn, text that can be selected and found, nothing fetched. ---
    assert.equal(await ui('typeof window.copilotFileViewers.pdf'), 'undefined', 'no PDF code is loaded before the first PDF')
    const report = join(workspace, 'docs', 'report.pdf')
    await writeFile(report, makePdf([['Quarterly report alpha', 'Revenue went up'], ['Second page beta', { gbk: 'D6D0CEC4B1A8B8E6' /* 中文报告 */ }], ['Third page gamma']]))
    assert.deepEqual(await open('docs/report.pdf'), { ok: true })
    const pdfText = '[...document.querySelectorAll(' + JSON.stringify(`${panel} .file-pdf .textLayer`) + ')].map(layer => layer.textContent).join("|")'
    await until(`(${pdfText}).includes('Quarterly report alpha')`, 'PDF text layer')
    assert.equal(await ui('typeof window.copilotFileViewers.pdf.open'), 'function')
    const pdfScripts = await ui(`[...document.querySelectorAll('script[src*="viewer-pdf"], link[href*="viewer-pdf"]')].map(element => element.src || element.href)`)
    assert.equal(pdfScripts.length, 2, 'the PDF script and its stylesheet')
    if (asar) assert.ok(pdfScripts.every(url => url.includes('app.asar')), `the PDF viewer came from the packaged archive: ${pdfScripts}`)
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-panel-title span`)})?.textContent.includes('page 1 of 3')`, 'page count')
    // The page is really drawn: its canvas holds dark pixels where the text is.
    const inked = `(() => { const canvas = document.querySelector(${JSON.stringify(`${panel} .file-pdf .page canvas`)}); if (!canvas || !canvas.width) return 0;
      const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, Math.min(canvas.height, 400)).data; let dark = 0;
      for (let index = 0; index < data.length; index += 4) if (data[index + 3] > 0 && data[index] < 90 && data[index + 1] < 90 && data[index + 2] < 90) dark++; return dark })()`
    await until(`${inked} > 200`, 'PDF page drawn with its text')
    assert.equal(await q('.file-pdf .page', 'getComputedStyle(element).position !== "static" && element.getBoundingClientRect().width > 200'), true)
    assert.equal(await ui('getComputedStyle(document.querySelector(".app-shell")).display'), 'grid', 'the PDF stylesheet does not restyle the app')
    // Text can be selected and copied.
    assert.match(await ui(`(() => { const layer = document.querySelector(${JSON.stringify(`${panel} .file-pdf .textLayer`)}); getSelection().selectAllChildren(layer); const text = getSelection().toString(); getSelection().removeAllRanges(); return text })()`), /Quarterly report alpha/)
    // Find goes to the page with the match; Chinese text read through a shipped character map is found too.
    await click('Find')
    const findFor = text => ui(`(() => { const input = document.querySelector(${JSON.stringify(`${panel} .file-find input`)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,${JSON.stringify(text)}); input.dispatchEvent(new Event('input',{bubbles:true})) })()`)
    const findStatus = text => `document.querySelector(${JSON.stringify(`${panel} .file-find [role=status]`)})?.textContent === ${JSON.stringify(text)}`
    await findFor('beta')
    await until(findStatus('1 of 1'), 'PDF find result')
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-panel-title span`)})?.textContent.includes('page 2 of 3')`, 'find went to page 2')
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-pdf .textLayer .highlight`)})`, 'the match is marked')
    await findFor('no such words')
    await until(findStatus('No results'), 'no result')
    await findFor('中文')
    await until(findStatus('1 of 1'), 'Chinese text is found')
    assert.equal(await ui(`(${pdfText}).includes('中文报告')`), true, 'text stored in a non-Unicode encoding is read through a shipped character map')
    await click('×')
    // Zoom changes the page size; Fit width brings it back.
    const pageWidth = () => q('.file-pdf .page', 'Math.round(element.getBoundingClientRect().width)')
    const fitted = await pageWidth()
    await click('+')
    await until(`Math.round(document.querySelector(${JSON.stringify(`${panel} .file-pdf .page`)}).getBoundingClientRect().width) > ${fitted + 20}`, 'zoomed in')
    await click('Fit width')
    await until(`Math.abs(Math.round(document.querySelector(${JSON.stringify(`${panel} .file-pdf .page`)}).getBoundingClientRect().width) - ${fitted}) <= 2`, 'fitted again')
    assert.ok((await buttons()).includes('Open with default app'))
    await shot('pdf-view.png')
    // A fax-compressed picture is decoded by the shipped WebAssembly decoder, in the worker: a large black square.
    await writeFile(join(workspace, 'scan.pdf'), makePdf([['Scanned page', { fax: true }]]))
    assert.deepEqual(await open('scan.pdf'), { ok: true })
    await until(`(${pdfText}).includes('Scanned page')`, 'scan text layer')
    const blackArea = `(() => { const canvas = document.querySelector(${JSON.stringify(`${panel} .file-pdf .page canvas`)}); if (!canvas || !canvas.width) return 0;
      const data = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data; let dark = 0;
      for (let index = 0; index < data.length; index += 4) if (data[index + 3] > 0 && data[index] < 40 && data[index + 1] < 40 && data[index + 2] < 40) dark++; return dark / (canvas.width * canvas.height) })()`
    await until(`${blackArea} > 0.15`, 'fax image decoded and drawn')
    await action({ type: 'close', id: (await fileTabs()).find(tab => tab.file.path === 'scan.pdf').id })
    await action({ type: 'select', id: (await fileTabs()).find(tab => tab.file.path === 'docs/report.pdf').id })
    await until(`(${pdfText}).length > 0`, 'back on the report')
    // The tab follows the file, and stays on its page.
    await writeFile(report, makePdf([['Quarterly report alpha'], ['Second page delta'], ['Third page gamma'], ['Fourth page']]))
    await until(`(${pdfText}).includes('Second page delta')`, 'an edited PDF is shown again')
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-panel-title span`)})?.textContent.includes('page 2 of 4')`, 'still on page 2')
    // Reload opens what is on disk now, even when the file's size and time are what they were.
    const { utimes, stat: statFile } = await import('node:fs/promises')
    const before = await statFile(report)
    const same = makePdf([['Quarterly report alpha'], ['Second page sigma'], ['Third page gamma'], ['Fourth page']])
    assert.equal(same.length, before.size)
    await ui(`window.copilotDesktop.fileWatch(${JSON.stringify(profileId)}, ${JSON.stringify((await fileTabs()).find(tab => tab.file.path === 'docs/report.pdf').id)}, false)`)
    // A whole-second time can be set again exactly, down to the nanosecond.
    const stamp = new Date('2026-01-01T00:00:00Z')
    await utimes(report, stamp, stamp)
    const revisionOf = async () => (await ui(`window.copilotDesktop.fileRead(${JSON.stringify(profileId)}, ${JSON.stringify((await fileTabs()).find(tab => tab.file.path === 'docs/report.pdf').id)}, null).then(result => result.revision)`))
    const stamped = await revisionOf()
    await click('Reload')
    await delay(800)
    await until(`(${pdfText}).includes('Second page delta')`, 'reloaded at the stamped time')
    await writeFile(report, same)
    await utimes(report, stamp, stamp)
    assert.equal((await statFile(report)).mtimeMs, stamp.getTime())
    assert.notEqual(await revisionOf(), stamped, 'the change time distinguishes new bytes with the same size and mtime')
    // An open find is run again in the reloaded document: "delta" is gone from it.
    await click('Find')
    await findFor('delta')
    await until(findStatus('1 of 1'), 'find in the old document')
    await click('Reload')
    await until(`(${pdfText}).includes('Second page sigma')`, 'Reload opens the fresh bytes')
    await until(findStatus('No results'), 'the open find is run again in the reloaded document')
    // And a query the next version still holds is found again there, without typing it again.
    await findFor('Second page')
    await until(findStatus('1 of 1'), 'find before the second reload')
    await writeFile(report, makePdf([['Quarterly report alpha'], ['Second page omega'], ['Third page gamma'], ['Fourth page']]))
    await utimes(report, stamp, stamp)
    await click('Reload')
    await until(`(${pdfText}).includes('Second page omega')`, 'second reload')
    await delay(600)
    await until(findStatus('1 of 1'), 'the open find is run again and finds its match in the new document')
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-pdf .textLayer .highlight`)})`, 'the match is marked in the new document')
    await click('×')
    // A refresh replaces the view; it does not pile listeners and pages on top of the old one.
    for (const word of ['one', 'two', 'three']) {
      await writeFile(report, makePdf([['Quarterly report alpha'], [`Second page ${word}`], ['Third page gamma'], ['Fourth page']]))
      await click('Reload')
      await until(`(${pdfText}).includes('Second page ${word}')`, `refresh ${word}`)
    }
    assert.equal(await q('.file-pdf-pages', 'element.querySelectorAll(".pdfViewer").length'), 1)
    assert.equal(await q('.file-pdf-pages', 'element.querySelectorAll(".page").length'), 4)
    win.webContents.debugger.attach('1.3')
    const node = await win.webContents.debugger.sendCommand('Runtime.evaluate', { expression: `document.querySelector(${JSON.stringify(`${panel} .file-pdf-pages`)})` })
    const { listeners } = await win.webContents.debugger.sendCommand('DOMDebugger.getEventListeners', { objectId: node.result.objectId })
    win.webContents.debugger.detach()
    assert.equal(listeners.filter(listener => listener.type === 'scroll').length, 1, 'one scroll listener after several refreshes')
    // Hidden and shown again, it is laid out for the panel.
    await action({ type: 'visible', visible: false })
    await until(`!document.querySelector(${JSON.stringify(panel)})`, 'panel hidden')
    await action({ type: 'visible', visible: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-pdf .page`)})?.getBoundingClientRect().width > 200`, 'PDF laid out after showing')
    // Documents that cannot be shown get the card: not a PDF inside, protected, or over the size limit.
    await writeFile(join(workspace, 'broken.pdf'), '%PDF-1.7\nthis is not a document\n')
    assert.deepEqual(await open('broken.pdf'), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-card`)})?.textContent.includes('not a readable PDF')`, 'card for a broken PDF')
    assert.equal(await q('.file-pdf', 'element.hidden'), true)
    await writeFile(join(workspace, 'locked.pdf'), makePdf([['secret']], { encrypt: true }))
    assert.deepEqual(await open('locked.pdf'), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-card`)})?.textContent.includes('protected with a password')`, 'card for a protected PDF')
    assert.equal(await ui(`(${pdfText}).includes('secret')`), false)
    await writeFile(join(workspace, 'huge.pdf'), makePdf([['big']]))
    await truncate(join(workspace, 'huge.pdf'), 50 * 1024 * 1024 + 1)
    assert.deepEqual(await open('huge.pdf'), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-card`)})?.textContent.includes('too large')`, 'card for an oversized PDF')
    // A broken file that is repaired shows up; a tab closed while its document is still loading leaves nothing behind.
    await writeFile(join(workspace, 'broken.pdf'), makePdf([['Repaired document']]))
    const brokenTab = (await fileTabs()).find(tab => tab.file.path === 'broken.pdf')
    await action({ type: 'select', id: brokenTab.id })
    await until(`(${pdfText}).includes('Repaired document')`, 'a repaired PDF is shown')
    await writeFile(join(workspace, 'closing.pdf'), makePdf(Array.from({ length: 300 }, (_, index) => [`Page ${index + 1}`])))
    assert.deepEqual(await open('closing.pdf'), { ok: true })
    const closing = (await fileTabs()).find(tab => tab.file.path === 'closing.pdf')
    await action({ type: 'close', id: closing.id })
    await delay(600)
    for (const name of ['docs/report.pdf', 'broken.pdf', 'locked.pdf', 'huge.pdf']) await action({ type: 'close', id: (await fileTabs()).find(tab => tab.file.path === name).id })
    assert.deepEqual(requests, [], 'no PDF caused a network request')
    assert.deepEqual(await ui('window.copilotDesktop.viewerAsset("cMapUrl", "../../app.js").then(() => "served", () => "refused")'), 'refused')

    // --- Tables, Word documents and notebooks. ---
    const { makeDocx, makeXlsx, makeZip } = await import('../dist/src/main/fixtures/office-fixture.js')
    const closeTab = async name => action({ type: 'close', id: (await fileTabs()).find(tab => tab.file.path === name).id })
    const view = `document.querySelector(${JSON.stringify(`${panel} .file-markdown`)})`
    const cells = `[...(${view}?.querySelectorAll('tbody tr') ?? [])].map(row => [...row.querySelectorAll('td')].map(cell => cell.textContent).join('|')).join(';')`

    // Email HTML is rendered in an opaque frame, and neither parsing nor previewing it makes a request.
    const emailSource = [
      'From: Sender <sender@example.invalid>', 'To: recipient@example.invalid', 'Subject: =?UTF-8?B?Q2Fmw6k=?=',
      'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary=b', '', '--b', 'Content-Type: text/html; charset=UTF-8', '',
      '<h1>Email preview heading</h1><p><strong>Email body</strong> <a href="https://example.invalid/click">link text</a></p>',
      '<img src="https://example.invalid/image" srcset="https://example.invalid/other 2x" onerror="window.pwned=1">',
      '<script>parent.pwned=2</script><link rel="stylesheet" href="https://example.invalid/style">',
      '<style>@import "https://example.invalid/import"</style><meta http-equiv="refresh" content="0;url=https://example.invalid/refresh">',
      '<div style="background:url(https://example.invalid/bg)"><img src="cid:picture"></div>',
      '--b', 'Content-Type: text/plain', 'Content-Disposition: attachment; filename=notes.txt', 'Content-Transfer-Encoding: base64',
      '', 'aGVsbG8=', '--b', 'Content-Type: application/octet-stream', 'Content-Disposition: attachment; filename=run.exe', '', 'no', '--b--', '',
    ].join('\r\n')
    await writeFile(join(workspace, 'email.eml'), emailSource)
    assert.deepEqual(await open('email.eml'), { ok: true })
    const frameSelector = `${panel} .file-email-frame`
    await until(`document.querySelector(${JSON.stringify(frameSelector)})?.srcdoc.includes('Email preview heading')`, 'email frame')
    const html = await q('.file-email-frame', 'element.srcdoc')
    assert.match(html, /<h1>Email preview heading<\/h1>/)
    assert.match(html, /<strong>Email body<\/strong> link text/)
    assert.doesNotMatch(html, /example\.invalid|cid:|<script|<img|href=|onerror=/)
    assert.match(html, /default-src 'none'/)
    assert.equal(await q('.file-email-frame', 'element.getAttribute("sandbox")'), '')
    const frameDeadline = Date.now() + 5_000
    while (!win.webContents.mainFrame.frames.some(frame => frame.url === 'about:srcdoc') && Date.now() < frameDeadline) await delay(30)
    const emailFrame = win.webContents.mainFrame.frames.find(frame => frame.url === 'about:srcdoc')
    assert.ok(emailFrame, 'the frame loads under the launcher CSP')
    await until(`document.querySelector(${JSON.stringify(frameSelector)})?.contentDocument === null`, 'the parent cannot read the sandboxed frame')
    assert.equal(await emailFrame.executeJavaScript('true').then(() => false, () => true), true, 'the sandbox also blocks script execution in the frame')
    assert.match(await q('.file-email-headers', 'element.textContent'), /Sender <sender@example.invalid>.*Café/)
    assert.deepEqual(await q('.file-email-attachments', '[...element.querySelectorAll("li")].map(li => [li.querySelector("bdi").textContent, li.querySelector("span").textContent, Boolean(li.querySelector("button"))])'),
      [['notes.txt', '5 B', true], ['run.exe', '2 B', false]])
    assert.ok(!(await buttons()).includes('Find'))
    const openCount = openedWithApp.length
    await q('.file-email-attachments button', 'element.click()')
    const stageDeadline = Date.now() + 15_000
    while (openedWithApp.length === openCount && Date.now() < stageDeadline) await delay(30)
    assert.equal(openedWithApp.length, openCount + 1, 'only the selected decoded attachment was launched')
    assert.equal(await readFile(openedWithApp.at(-1), 'utf8'), 'hello')
    if (process.platform === 'win32') assert.match(await readFile(`${openedWithApp.at(-1)}:Zone.Identifier`, 'utf8'), /ZoneId=3/)
    assert.equal(await ui('window.pwned'), undefined)
    await shot('email-view.png')
    await click('Source')
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-code`)})?.textContent.includes('Q2Fmw6k=')`, 'raw email source')
    await checkSourceCopy('email.eml')
    assert.ok((await buttons()).includes('Find'))
    await click('Rendered')
    await until(`document.querySelector(${JSON.stringify(frameSelector)})`, 'return to preview')
    assert.deepEqual(await open('email.eml', { line: 3 }), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-line-target .file-ln`)})?.dataset.line === '3'`, 'email line target')
    await closeTab('email.eml')

    await writeFile(join(workspace, 'fallback.eml'), 'broken email source')
    assert.deepEqual(await open('fallback.eml'), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-panel-notice`)})?.textContent.includes('Showing its source')`, 'parse error exposes source')
    await writeFile(join(workspace, 'fallback.eml'), [
      'Subject: Repaired', 'Content-Type: multipart/alternative; boundary=b', '', '--b', 'Content-Type: text/plain', '', 'Readable fallback',
      '--b', 'Content-Type: text/html', '', '<img src="https://example.invalid/no-text">', '--b--', '',
    ].join('\r\n'))
    await click('Reload')
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-email-plain`)})?.textContent.includes('Readable fallback')`, 'repair reload uses text when HTML has no visible content')
    assert.equal(await q('.file-email-frame'), null)
    await closeTab('fallback.eml')
    assert.deepEqual(requests, [], 'the email preview caused no network requests')

    // CSV: a table with the first row as its head; cells are text, whatever they hold.
    await writeFile(join(workspace, 'people.csv'), 'name,note,amount\n"Smith, J","said ""hi""",12.5\n"<img src=x onerror=""window.pwned=5"">",<script>window.pwned=6</script>,-3\n')
    assert.deepEqual(await open('people.csv'), { ok: true })
    await until(`${view}?.querySelector('table.file-sheet')`, 'CSV table')
    assert.equal(await ui(`[...${view}.querySelectorAll('thead th')].map(cell => cell.textContent).join('|')`), '|name|note|amount')
    assert.equal(await ui(cells), 'Smith, J|said "hi"|12.5;<img src=x onerror="window.pwned=5">|<script>window.pwned=6</script>|-3')
    assert.equal(await ui(`${view}.querySelectorAll('img, script').length`), 0)
    assert.equal(await ui(`getComputedStyle(${view}.querySelector('td.file-cell-number')).textAlign`), 'right')
    await click('Source')
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-code`)})?.textContent.includes('"Smith, J"')`, 'CSV source')
    await checkSourceCopy('people.csv')
    await click('Table')
    await until(`${view}?.querySelector('table.file-sheet')`, 'CSV table again')
    await writeFile(join(workspace, 'people.csv'), 'name;city\nAda;London\n')
    await until(`(${cells}) === 'Ada|London'`, 'an edited CSV, now separated by semicolons')
    await writeFile(join(workspace, 'tabs.tsv'), 'a\tb,c\n1\t2\n')
    assert.deepEqual(await open('tabs.tsv'), { ok: true })
    await until(`(${cells}) === '1|2'`, 'TSV table')
    assert.equal(await ui(`[...${view}.querySelectorAll('thead th')].map(cell => cell.textContent).join('|')`), '|a|b,c')

    // Excel: every sheet, values only, dates as dates.
    await writeFile(join(workspace, 'budget.xlsx'), await makeXlsx([
      { name: 'Sales', rows: [['Region', 'Amount', 'When'], ['North <b>bold</b>', 1200.5, { date: 45292 }], ['South', { formula: 'B2*2', value: 2401 }, { number: 1.5, style: 3 }]] },
      { name: 'Notes', rows: [['Second sheet text']] }]))
    assert.deepEqual(await open('budget.xlsx'), { ok: true })
    await until(`(${cells}).includes('1200.5')`, 'Excel sheet')
    assert.equal(await ui(cells), 'Region|Amount|When;North <b>bold</b>|1200.5|2024-01-01;South|2401|36:00:00')
    assert.equal(await ui(`[...${view}.querySelectorAll('thead th')].map(cell => cell.textContent).join('|')`), '|A|B|C')
    assert.equal(await ui(`${view}.querySelectorAll('b').length`), 0)
    assert.equal(await ui(`[...document.querySelectorAll(${JSON.stringify(`${panel} .file-sheet-tabs [role=tab]`)})].map(tab => tab.textContent).join('|')`), 'Sales|Notes')
    await click('Notes')
    await until(`(${cells}) === 'Second sheet text'`, 'second sheet')
    await click('Sales')
    await click('Find')
    await findFor('north')
    await until(findStatus('1 of 1'), 'find in a sheet')
    await click('×')
    assert.ok((await buttons()).includes('Open with default app'))
    await shot('excel-view.png')
    await writeFile(join(workspace, 'broken.xlsx'), await makeZip({ 'readme.txt': 'no workbook here' }))
    assert.deepEqual(await open('broken.xlsx'), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-card`)})?.textContent.includes('could not be read')`, 'card for a ZIP that is not a workbook')

    // Word: headings, bold, a table, a picture; links are never made dangerous.
    await writeFile(join(workspace, 'letter.docx'), await makeDocx([{ heading: 'Project letter' }, { text: 'Plain and ' }, { text: 'bold words', bold: true },
      { table: [['Item', 'Cost'], ['Paper', '12']] }, { link: 'our site', to: 'https://example.com/docs' }, { link: 'bad link', to: 'javascript:window.pwned=7' }, { picture: true }]))
    assert.deepEqual(await open('letter.docx'), { ok: true })
    await until(`${view}?.querySelector('h1')?.textContent === 'Project letter'`, 'Word document')
    assert.equal(await ui(`${view}.querySelector('strong').textContent`), 'bold words')
    assert.equal(await ui(`[...${view}.querySelectorAll('table td')].map(cell => cell.textContent).join('|')`), 'Item|Cost|Paper|12')
    await until(`${view}.querySelector('img')?.naturalWidth === 2`, 'the picture inside the document')
    assert.match(await ui(`${view}.querySelector('img').getAttribute('src')`), /^data:image\/png;base64,/)
    assert.equal(await ui(`[...${view}.querySelectorAll('a')].some(link => /javascript:/i.test(link.getAttribute('href') ?? ''))`), false)
    assert.equal(await ui(`${view}.querySelectorAll('script, iframe, [style], [onclick]').length`), 0)
    external.length = 0
    await ui(`${view}.querySelector('a[href="https://example.com/docs"]').click()`)
    for (let index = 0; index < 50 && !external.length; index++) await delay(20)
    assert.deepEqual(external, ['https://example.com/docs'])
    await ui(`[...${view}.querySelectorAll('a')].find(link => link.textContent === 'bad link').click()`)
    await delay(200)
    assert.ok(win.webContents.getURL().endsWith('index.html'))
    await shot('word-view.png')
    await writeFile(join(workspace, 'letter.docx'), await makeDocx([{ heading: 'Second draft' }]))
    await until(`${view}?.querySelector('h1')?.textContent === 'Second draft'`, 'an edited Word document')
    await writeFile(join(workspace, 'notword.docx'), await makeZip({ 'xl/workbook.xml': '<workbook/>' }))
    assert.deepEqual(await open('notword.docx'), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-card`)})?.textContent.includes('could not be read')`, 'card for a ZIP that is not a Word document')
    // A document whose main part unpacks to far more than the limit is refused before the converter sees it.
    await writeFile(join(workspace, 'bomb.docx'), await makeZip({ 'word/document.xml': Buffer.alloc(120 * 1024 * 1024, 0x20) }))
    assert.deepEqual(await open('bomb.docx'), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-card`)})?.textContent.includes('too large')`, 'card for a document that unpacks too large')
    // The same holds for every part the converter reads, not only the main one: styles and pictures too.
    const small = await makeDocx([{ heading: 'Small text' }, { picture: true }])
    const { ZipReader } = await import('../dist/src/renderer/viewers/zip-reader.js')
    const parts = {}
    const reader = new ZipReader(small, { entries: 100, totalBytes: 10_000_000 })
    for (const name of reader.entries.keys()) parts[name] = Buffer.from(await reader.read(name, 1_000_000))
    await writeFile(join(workspace, 'styles-bomb.docx'), await makeZip({ ...parts, 'word/styles.xml': Buffer.alloc(120 * 1024 * 1024, 0x20) }))
    assert.deepEqual(await open('styles-bomb.docx'), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-card`)})?.textContent.includes('too large')`, 'card for a document whose styles unpack too large')
    await writeFile(join(workspace, 'picture-bomb.docx'), await makeZip({ ...parts, 'word/media/image1.png': Buffer.alloc(40 * 1024 * 1024) }))
    assert.deepEqual(await open('picture-bomb.docx'), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-card`)})?.textContent.includes('too large')`, 'card for a document whose picture unpacks too large')
    await closeTab('styles-bomb.docx'); await closeTab('picture-bomb.docx')
    // A tab closed while its document is still being read ends the work.
    await writeFile(join(workspace, 'slow.docx'), await makeDocx(Array.from({ length: 4000 }, (_, index) => ({ text: `Paragraph ${index}` }))))
    assert.deepEqual(await open('slow.docx'), { ok: true })
    await closeTab('slow.docx')

    // Notebook: cells rendered, saved outputs shown, nothing a notebook saved as HTML or script is put in the page.
    const pngBase64 = (await readFile(join(workspace, 'pixel.png'))).toString('base64')
    await writeFile(join(workspace, 'analysis.ipynb'), JSON.stringify({ nbformat: 4, nbformat_minor: 5, metadata: { language_info: { name: 'python' } }, cells: [
      { cell_type: 'markdown', source: ['# Analysis title\n', '\n', 'Some *notes*.<script>window.pwned = 8</script>'] },
      { cell_type: 'code', execution_count: 3, source: 'import math\nprint(math.pi)', outputs: [
        { output_type: 'stream', name: 'stdout', text: ['3.141592653589793\n'] },
        { output_type: 'display_data', data: { 'image/png': pngBase64, 'text/plain': ['<Figure>'] } },
        { output_type: 'execute_result', data: { 'text/html': '<script>window.pwned = 9</script><b>html table</b>', 'text/plain': 'plain form of the table' } },
        { output_type: 'display_data', data: { 'text/html': '<img src=x onerror="window.pwned = 10">' } },
        { output_type: 'error', ename: 'ZeroDivisionError', evalue: 'division by zero', traceback: ['\u001b[0;31mZeroDivisionError\u001b[0m: division by zero'] }] },
    ] }))
    assert.deepEqual(await open('analysis.ipynb'), { ok: true })
    await until(`${view}?.querySelector('h1')?.textContent === 'Analysis title'`, 'notebook rendered')
    assert.equal(await ui(`${view}.classList.contains('file-notebook')`), true)
    assert.equal(await ui(`${view}.querySelector('.file-nb-prompt').textContent`), 'In [3]:')
    assert.equal(await ui(`${view}.querySelector('.file-nb-code pre.hljs .hljs-keyword').textContent`), 'import')
    const streams = await ui(`[...${view}.querySelectorAll('.file-nb-stream')].map(node => node.textContent.trim())`)
    assert.deepEqual(streams, ['3.141592653589793', 'plain form of the table', 'ZeroDivisionError: division by zero'])
    await until(`${view}.querySelector('img.file-nb-picture')?.naturalWidth === 2`, 'saved picture output')
    assert.match(await ui(`${view}.querySelector('.file-nb-note').textContent`), /saved as HTML or a widget/)
    assert.equal(await ui(`${view}.querySelectorAll('script, b, img:not(.file-nb-picture), [onerror]').length`), 0)
    assert.equal(await ui('window.pwned'), undefined, 'nothing from a table, document or notebook ran')
    await shot('notebook-view.png')
    await click('Source')
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-code`)})?.textContent.includes('"nbformat"')`, 'notebook source')
    await checkSourceCopy('analysis.ipynb')
    await writeFile(join(workspace, 'broken.ipynb'), '{ "cells": [ this is not JSON')
    assert.deepEqual(await open('broken.ipynb'), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-panel-notice`)})?.textContent.includes('Showing its source')`, 'a notebook that is not JSON says so')
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-code`)})?.textContent.includes('this is not JSON')`, 'and shows its text')
    for (const name of ['people.csv', 'tabs.tsv', 'budget.xlsx', 'broken.xlsx', 'letter.docx', 'notword.docx', 'bomb.docx', 'analysis.ipynb', 'broken.ipynb']) await closeTab(name)
    assert.deepEqual(requests, [], 'no table, document or notebook caused a network request')

    // --- Live refresh: an edit, hide-edit-show, and a save by rename. ---
    const notes = join(workspace, 'folder with spaces', 'notes.txt')
    const notesTab = (await fileTabs()).find(tab => tab.file.path === 'folder with spaces/notes.txt')
    await action({ type: 'select', id: notesTab.id })
    const shows = text => `document.querySelector(${JSON.stringify(`${panel} .file-code`)})?.textContent.includes(${JSON.stringify(text)})`
    await until(shows('plain notes'), 'notes shown')
    await writeFile(notes, 'edited while shown\n')
    await until(shows('edited while shown'), 'an edit appears by itself')
    await action({ type: 'visible', visible: false })
    await until(`!document.querySelector(${JSON.stringify(panel)})`, 'panel hidden')
    await delay(400)
    await writeFile(notes, 'edited while hidden\n')
    await delay(600)
    await action({ type: 'visible', visible: true })
    await until(shows('edited while hidden'), 'an edit made while hidden appears when shown')
    await writeFile(`${notes}.tmp`, 'saved by rename\n')
    await rename(`${notes}.tmp`, notes)
    await until(shows('saved by rename'), 'a save that replaces the file')
    await writeFile(notes, 'edited after the rename\n')
    await until(shows('edited after the rename'), 'still watched after the file was replaced')
    await rm(notes)
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-panel-status`)})?.textContent.includes('no longer exists')`, 'a deleted file says so')
    await writeFile(notes, 'back again\n')
    await until(shows('back again'), 'a file that comes back is shown again')

    // --- The cap: the 21st file is refused, nothing is closed for it. ---
    for (let index = 0; index < 20; index++) await writeFile(join(workspace, `extra-${index}.txt`), `extra ${index}\n`)
    let limit = null
    for (let index = 0; index < 20 && !limit; index++) { const result = await open(`extra-${index}.txt`); if (!result.ok) limit = result }
    assert.equal(limit?.reason, 'limit')
    assert.match(limit.message, /20 files are already open/)
    assert.equal((await fileTabs()).length, 20)
    for (const tab of (await fileTabs()).filter(tab => tab.file.path.startsWith('extra-'))) await action({ type: 'close', id: tab.id })
    assert.equal((await fileTabs()).length, 7)

    // --- The Git panel's Open file uses the same tabs. ---
    assert.deepEqual(await open('src/app.ts', null, { profileId, folder: workspace }), { ok: true })
    assert.equal((await fileTabs()).length, 7)
    assert.deepEqual(await open('../outside/secret.txt', null, { profileId, folder: workspace }), { ok: false, reason: 'outside-workspace' })

    // --- Two worktrees hold different versions of the same relative path: two tabs. ---
    assert.deepEqual(await open('worktrees/linked-worktree/src/app.ts'), { ok: true })
    await until(shows('worktree version'), 'a main workspace terminal link can open the nested worktree file')
    const fromMainTerminal = (await tools()).activeId
    await writeFile(join(worktree, 'src', 'workspace-image.md'), '# Workspace image\n\n![Workspace picture](../../../docs/img/dot.png)\n')
    assert.deepEqual(await open('worktrees/linked-worktree/src/workspace-image.md'), { ok: true })
    await until(`document.querySelector(${JSON.stringify(`${panel} .file-markdown img`)})?.naturalWidth === 2`, 'nested Markdown opened from the workspace can still read an image in the workspace')
    await action({ type: 'close', id: (await tools()).activeId })
    const sharedFolder = await launchFolder()
    if (sharedFolder.ownerId) await action({ type: 'promote', id: sharedFolder.id })
    await chooseFolderItem('src')
    await chooseFolderItem('app.ts')
    await until(backToFolder, 'opening from the shared folder shows its return action')
    const linkedSession = await ui(`window.copilotDesktop.createTab('new',${JSON.stringify(profileId)},'Worktree session', {worktreePath:${JSON.stringify(worktree)}}).then(state => state.activeTabId)`)
    const markdownImage = `document.querySelector(${JSON.stringify(`${panel} .file-markdown img`)})?.naturalWidth === 2`
    const missingPicture = `document.querySelector(${JSON.stringify(`${panel} .file-image-note`)})?.textContent.includes('picture not found')`
    assert.deepEqual(await open('src/workspace-image.md', null, { tabId: linkedSession }), { ok: true })
    await until(missingPicture, 'a worktree-terminal open uses its narrower image root')
    const markdownTabId = (await tools()).activeId
    await click('Find')
    await ui(`(() => { const input = document.querySelector(${JSON.stringify(`${panel} .file-find input`)}); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'Workspace image'); input.dispatchEvent(new Event('input', { bubbles: true })); })()`)
    const liveMatch = `(() => { const range = CSS.highlights.get('file-find-current')?.values().next().value; return range && document.querySelector(${JSON.stringify(`${panel} .file-markdown`)})?.contains(range.startContainer); })()`
    await until(liveMatch, 'Find highlights the title before reopening the Markdown tab')
    assert.deepEqual(await open('worktrees/linked-worktree/src/workspace-image.md'), { ok: true })
    await until(markdownImage, 'reopening from the workspace loads the image in the existing Markdown tab')
    assert.equal((await tools()).activeId, markdownTabId)
    await until(liveMatch, 'Find highlights the title in the refreshed workspace preview')
    assert.deepEqual(await open('src/workspace-image.md', null, { tabId: linkedSession }), { ok: true })
    await until(missingPicture, 'reopening from the worktree drops the now-outside image from the same tab')
    assert.equal((await tools()).activeId, markdownTabId)
    await until(liveMatch, 'Find highlights the title in the refreshed worktree preview')
    await action({ type: 'close', id: markdownTabId })
    assert.deepEqual(await open('src/app.ts', { line: 2 }, { tabId: linkedSession }), { ok: true })
    await until(shows('worktree version'), 'the worktree file')
    const apps = (await fileTabs()).filter(tab => tab.file.path.endsWith('src/app.ts'))
    assert.equal(apps.length, 2, 'one tab for each file across both terminal entry points')
    assert.equal((await tools()).activeId, fromMainTerminal, 'the terminal links share the nested worktree File tab')
    assert.equal(apps.find(tab => tab.id === fromMainTerminal).file.root, worktree, 'the reused viewer takes on the linked opener’s root')
    const mainFile = apps.find(tab => tab.file.root === workspace)
    assert.equal(mainFile.originFolderId, sharedFolder.id)
    await action({ type: 'pop-out', id: mainFile.id })
    const detachedFile = (await fileTabs()).find(tab => tab.id === mainFile.id)
    assert.equal(detachedFile.detached, true)
    assert.equal(detachedFile.originFolderId, undefined, 'detaching a File tab clears the dock return target')
    const folder = await launchFolder()
    assert.ok(folder.ownerId, 'the linked session has its own folder alongside the shared one')
    assert.notEqual(folder.id, sharedFolder.id)
    await chooseFolderItem('src')
    await chooseFolderItem('app.ts')
    await until(shows('main version'), 'the main file is still its own tab')
    assert.equal((await tools()).activeId, mainFile.id, 'the folder opens the configured workspace file during a linked session')
    assert.equal((await fileTabs()).find(tab => tab.id === mainFile.id).detached, undefined, 'the existing viewer returned to the dock')
    assert.equal((await fileTabs()).find(tab => tab.id === mainFile.id).originFolderId, folder.id)
    await activateSession(session)
    await action({ type: 'select', id: mainFile.id })
    await until(`!document.querySelector('[data-tab-id="${folder.id}"]') && document.querySelector('[data-tab-id="${mainFile.id}"]')?.ariaSelected === 'true'`, 'only the shared folder is available to the other session')
    assert.equal(await ui(`Boolean(${backToFolder})`), false, 'a different owner cannot return to a private folder')
    await activateSession(linkedSession)
    await until(backToFolder, 'the original linked session can return to its folder')
    await click('Back to folder')
    await until(locationEndsWith(' / src'), 'the linked session folder still shows src')
    assert.equal((await tools()).activeId, folder.id, 'Back selects the exact source even with another folder in the strip')
    await verifyDelayedOpenCanceled(folder, async () => {
      assert.equal((await activateSession(session)).activeTabId, session)
      assert.equal((await activateSession(linkedSession)).activeTabId, linkedSession)
    }, 'leaving and returning to the owning session cancels an earlier file open')
    await goUp()
    await chooseFolderItem('worktrees')
    await chooseFolderItem('linked-worktree')
    await chooseFolderItem('src')
    await chooseFolderItem('app.ts')
    await until(shows('worktree version'), 'the folder browser also reuses the nested worktree File tab')
    assert.equal((await tools()).activeId, fromMainTerminal, 'the folder click finds the tab originally opened from the main terminal')
    assert.deepEqual((await fileTabs()).filter(tab => tab.file.path.endsWith('app.ts')).map(tab => tab.id), apps.map(tab => tab.id))
    await action({ type: 'close', id: fromMainTerminal })
    assert.deepEqual(await open('src/app.ts', { line: 2 }, { tabId: linkedSession }), { ok: true })
    await until(shows('worktree version'), 'opening from the linked terminal after close uses its worktree root')
    assert.deepEqual((await fileTabs()).filter(tab => tab.file.path === 'src/app.ts').map(tab => tab.file.root).sort(), [worktree, workspace].sort())

    // A File tab opened under a containing linked worktree can also be matched from the folder browser.
    const container = join(worktree, 'trees')
    const inner = join(container, 'inner')
    await mkdir(container)
    execFileSync('git', ['worktree', 'add', '--detach', inner], { cwd: workspace, stdio: 'pipe' })
    await writeFile(join(inner, 'src', 'app.ts'), '// innermost version\n')
    assert.deepEqual(await open('trees/inner/src/app.ts', null, { tabId: linkedSession }), { ok: true })
    await until(shows('innermost version'), 'opened from the containing worktree')
    const innerFileId = (await tools()).activeId
    assert.equal((await fileTabs()).find(tab => tab.id === innerFileId).file.root, worktree)
    await action({ type: 'select', id: folder.id })
    assert.deepEqual(await ui(`window.copilotDesktop.openWorkspaceFolderFile(${JSON.stringify(profileId)}, ${JSON.stringify(folder.id)}, 'worktrees/linked-worktree/trees/inner/src/app.ts')`), { ok: true })
    await until(shows('innermost version'), 'folder open selects the containing-root tab')
    assert.equal((await tools()).activeId, innerFileId)
    assert.equal((await fileTabs()).find(tab => tab.id === innerFileId).file.root, workspace, 'the folder click applies its configured workspace root')
    await action({ type: 'close', id: innerFileId })
    execFileSync('git', ['worktree', 'remove', '--force', inner], { cwd: workspace, stdio: 'pipe' })
    await action({ type: 'close', id: sharedFolder.id })
    await action({ type: 'select', id: folder.id })
    if (folder.ownerId) await action({ type: 'promote', id: folder.id })
    await ui(`window.copilotDesktop.unloadTab(${JSON.stringify(linkedSession)})`)

    // Leave only the two app.ts tabs for the restart pass.
    for (const tab of await fileTabs()) if (tab.file.path !== 'src/app.ts') await action({ type: 'close', id: tab.id })
    assert.equal((await fileTabs()).length, 2)
    await delay(800)
    const saved = JSON.parse(await readFile(join(directory, 'userdata', 'workspace-tool-tabs-v2.json'), 'utf8'))
    const savedFiles = saved.projects[0].tabs.filter(tab => tab.kind === 'file')
    assert.deepEqual(savedFiles.map(tab => Object.keys(tab.file).sort()), [['path', 'root'], ['path', 'root']], 'only the root and the path are saved')
    assert.ok(savedFiles.every(tab => !Object.hasOwn(tab, 'originFolderId')), 'folder navigation stays out of the saved tabs')
    assert.deepEqual(errors.filter(quiet), [])
    console.log('PASS 1: File tab views, safety, refresh, limit, worktrees')
    app.exit(0)
  }
}
