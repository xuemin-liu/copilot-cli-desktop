// Real Electron IPC/preload, React and xterm mouse-click regression. Only the
// main handlers are fixtures; file resolution is covered by main-lifecycle tests.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { bundlePreload } from './preload-bundle.mjs'

const wsl = process.argv.indexOf('--wsl-pr')
const artifacts = resolve(wsl >= 0 ? 'test-results/terminal-links-wsl' : 'test-results/terminal-links')
const delay = ms => new Promise(resolveWait => setTimeout(resolveWait, ms))

if (!process.versions.electron) {
  const { build } = await import('esbuild')
  await mkdir(artifacts, { recursive: true })
  await bundlePreload('preload', join(artifacts, 'preload.cjs'))
  await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: false }))
  await build({
    plugins: [{ name: 'optional-terminal-links', setup(builder) {
      builder.onResolve({ filter: /terminal-pr-links\.js$/ }, args => ({ path: args.path, namespace: 'fixture' }))
      builder.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({
        contents: `
          import { installTerminalPullLinks as install } from './src/renderer/terminal-pr-links.ts'
          export const installTerminalPullLinks = terminal => window.noPullAdapter ? null : install(terminal)
        `, resolveDir: process.cwd(),
      }))
    } }],
    stdin: { contents: `
      import { createRoot } from 'react-dom/client';
      import { StrictMode, useState } from 'react';
      import { MessageCircle } from 'lucide-react';
      import { TerminalPane } from './src/renderer/components/TerminalPane';
      import { SessionStoppedNotice } from './src/renderer/components/SessionStoppedNotice';
      import { SessionWindow } from './src/renderer/components/SessionWindow';
      import { ManualReviewProvider } from './src/renderer/components/ManualReview';
      import { SessionWorkspace } from './src/renderer/components/SessionWorkspace';
      import { ProjectDock } from './src/renderer/components/ProjectDock';
      import '@xterm/xterm/css/xterm.css';
      import './src/renderer/styles.css';
      window.unhandled = [];
      window.addEventListener('unhandledrejection', event => window.unhandled.push(String(event.reason)));
      function Fixture() {
        const [active, setActive] = useState(true);
        const [workspace, setWorkspace] = useState(false);
        const [review, setReview] = useState({});
        const [reviewError, setReviewError] = useState(null);
        window.configureReviews = setReview;
        // The link checks show the restart notice alongside the terminal. The geometry checks toggle the real stopped state.
        const [stopped, setStopped] = useState(null);
        window.setActive = setActive;
        window.setStopped = setStopped;
        window.showWorkspace = tab => setWorkspace(tab);
        if (workspace) {
          const noop = () => {};
          const { split, focusSide, popout, stopped: isStopped, toolbarObscured, ...options } = workspace;
          const chat = <button className="icon-button session-chat-toggle" aria-label="Open session chat" title="Open session chat"><MessageCircle size={16} aria-hidden="true" /></button>;
          const tab = { ...options, id: 'tab-1', workspaceProfileId: 'fixture', lastSessionId: '11111111-1111-4111-8111-111111111111',
            status: isStopped ? 'crashed' : 'running', processId: isStopped ? null : 1, cliVersion: '1.0.129', remote: false, canFork: true, sessionPermissionPreset: 'default', sessionPermissionMode: null, permissionWarning: null, lastActivityAt: 1 };
          if (popout) {
            const profiles = [{ id: 'unrelated', name: 'Other' }, { id: 'fixture', name: 'Example', ...review.profile }];
            return <ManualReviewProvider desktop={{ profiles, tieredReviewDefault: review.defaults }} onError={setReviewError}>
              <SessionWindow active={active} focused={active} tab={tab} multipleDocuments error={reviewError}
                onReturn={noop} onClose={noop} onRestart={noop} onShowLog={noop}
                toolsControl={<button>New tab</button>} chatControl={chat} />
            </ManualReviewProvider>;
          }
          const side = { ...tab, id: 'tab-2', title: 'Side chat', sideChat: true, sideParentTabId: tab.id, processId: 2 };
          return <div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
            <ProjectDock open={!split} width={420} onWidthChange={noop} panel={() => <div>Tools panel</div>}>
              <SessionWorkspace tabs={split ? [tab, side] : [tab]} activeTabId={focusSide ? side.id : tab.id} activeProfileId="fixture" canOpenTab onActivate={noop} onFork={noop} onClose={noop} onRestart={noop} onShowLog={noop} onCreate={noop}
                onOpenBrowser={noop} onToggleGit={noop} onPopOut={noop} onManageSkillPacks={noop} desktopControlAllowed
                toolbarObscured={toolbarObscured} toolsControl={<button className="session-tools-toggle">▥ Hide tabs</button>} chatControl={chat} />
            </ProjectDock>
          </div>;
        }
        const showBar = stopped !== false;
        return <div style={{ height: '100vh', display: 'flex', flexDirection: 'column' }}>
          <header className="session-pane-header"><span id="terminal-pull-action-tab-1" className="terminal-pull-action-slot" /></header>
          <div className={showBar ? 'session-terminal session-terminal-with-bar' : 'session-terminal'}>
          <TerminalPane tabId="tab-1" active={active} stopped={stopped === true} sessionProcessId={1} />
          {showBar && <SessionStoppedNotice tab={{ status: 'crashed', remote: false }} hasText focused={false} onRestart={() => { window.restarted = true; }} onShowLog={() => {}} />}
          </div>
        </div>;
      }
      createRoot(document.getElementById('root')).render(<StrictMode><Fixture /></StrictMode>);
    `, resolveDir: process.cwd(), loader: 'tsx' },
    bundle: true, outfile: join(artifacts, 'fixture.js'), platform: 'browser', jsx: 'automatic',
  })
  await writeFile(join(artifacts, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="fixture.css"></head><body><div id="root"></div><script src="fixture.js"></script></body></html>')
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const args = wsl >= 0 ? process.argv.slice(wsl) : []
  const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url), ...args], { env, stdio: 'inherit', windowsHide: true })
  const timeout = setTimeout(() => child.kill(), wsl >= 0 ? 300_000 : 120_000)
  try {
    const code = await new Promise((resolveExit, reject) => { child.once('error', reject); child.once('exit', resolveExit) })
    assert.equal(code, 0, 'Electron link check failed')
  } finally { clearTimeout(timeout) }
} else {
  const { app, BrowserWindow, ipcMain } = await import('electron')
  // Keep xterm rendering while another desktop window covers the inactive fixture.
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.setPath('userData', join(artifacts, 'user-data'))
  void run().catch(error => { console.error(error); app.exit(1) })
  async function run() {
    await app.whenReady()
    const calls = []
    let mode = 'missing'
    let rejectPending
    // What the terminal sent to the session process. The history turns mouse reporting on, as Copilot does.
    const written = []
    const pullRequests = []
    const pullLists = []
    const cancelledPulls = []
    let finishPull
    const leftButton = data => { const report = /^\u001b\[<(\d+);\d+;\d+[Mm]$/.exec(data); return Boolean(report) && (Number(report[1]) & 99) === 0 }
    const rightButton = data => { const report = /^\u001b\[<(\d+);\d+;\d+[Mm]$/.exec(data); return Boolean(report) && (Number(report[1]) & 99) === 2 }
    const hyperlink = (label, target) => `\u001b]8;id=copilot;${target}\u001b\\${label}\u001b]8;;\u001b\\`
    ipcMain.handle('desktop:get-tab-snapshot', () => ({ sequence: 0, data: '\u001b[?1003h\u001b[?1006h' + [
      'https://example.com/', 'src/missing.txt', '`./folder with spaces/example.txt`', '`node dist/src/cli/cli.js`', 'src/app.ts:42:7 - error', String.raw`"C:\My Repo\lib\file.ts:9:3" failed`,
      'docs/my notes.md:12:4', '`docs/my guide.md`',
      hyperlink('Read the guide', 'README.md'), hyperlink('View application', 'src/app.ts#L42-L44'),
      hyperlink('Open spaced URI', 'file:///D:/repo/my%20file.md#L10'),
      hyperlink('Open website', 'https://example.com/docs'), hyperlink('Unrecognized target', 'javascript:alert(1)'),
      hyperlink('src/fallback.ts', 'file://server/share'),
    ].join('\r\n') }))
    // Every size the terminal reported to the session process. A size change makes the CLI redraw its whole screen.
    const sizes = []
    ipcMain.handle('desktop:resize-tab', (_event, _tabId, cols, rows) => { sizes.push(`${cols}x${rows}`) })
    ipcMain.handle('desktop:write-tab', (_event, _tabId, data) => { written.push(data); return { gitCursorContextAttached: false } })
    ipcMain.handle('desktop:open-external-url', (_event, url) => { calls.push({ type: 'url', text: url }) })
    ipcMain.handle('desktop:terminal-pr-list', (_event, tabId, id, page, processId) => {
      pullLists.push({ tabId, id, page, processId })
      return { kind: 'unknown', workspace: null }
    })
    ipcMain.handle('desktop:terminal-pr-preview', (_event, tabId, id, url, processId) => {
      pullRequests.push({ tabId, id, url, processId })
      return new Promise(resolve => { finishPull = resolve })
    })
    ipcMain.handle('desktop:cancel-terminal-pr-preview', (_event, tabId, id) => { cancelledPulls.push({ tabId, id }) })
    ipcMain.handle('desktop:copy-text', () => undefined)
    ipcMain.handle('desktop:open-file', async (_event, source, text, location) => {
      calls.push({ type: 'path', tabId: source.tabId, text, ...(location && Object.keys(location).length ? { location } : {}) })
      if (mode === 'missing') return { ok: false, reason: 'missing' }
      if (mode === 'outside-above' && text !== 'src/renderer/app.ts') return { ok: false, reason: text.startsWith('/usr/') ? 'outside-workspace' : 'missing' }
      if (mode === 'outside') return { ok: false, reason: 'outside-workspace' }
      if (mode === 'throw') throw new Error('Fixture reveal failure')
      // An answered error whose text happens to end the way a progress notice does.
      if (mode === 'throw-ellipsis') throw new Error('Still waiting…')
      if (mode === 'pending') await new Promise((_, reject) => { rejectPending = reject })
      return { ok: true }
    })
    const window = new BrowserWindow({ width: 900, height: 500, show: false, webPreferences: {
      backgroundThrottling: false, preload: join(artifacts, 'preload.cjs'),
    } })
    window.webContents.on('console-message', details => {
      if (details.level === 'error') console.error(details.message)
    })
    const ui = code => window.webContents.executeJavaScript(code)
    const until = async (read, label) => {
      const end = Date.now() + 5_000
      while (Date.now() < end) {
        const value = await read()
        if (value) return value
        await delay(50)
      }
      throw new Error('Timed out: ' + label)
    }
    const notice = () => ui('document.querySelector(".terminal-link-error")?.textContent ?? null')
    const preview = () => ui('document.querySelector(".terminal-link-preview")?.textContent ?? null')
    const locate = async (text, { exactRow = false } = {}) => {
      window.webContents.sendInputEvent({ type: 'mouseMove', x: 0, y: 0 })
      await delay(100)
      const point = await ui(`(() => {
        const text = ${JSON.stringify(text)};
        const normalize = value => value.replace(/\\u00a0/g, ' ');
        const row = Array.from(document.querySelectorAll('.xterm-rows > div')).find(row => {
          const rendered = normalize(row.textContent);
          return ${exactRow} ? rendered.trimEnd() === text : rendered.includes(text);
        });
        if (!row) throw new Error('Missing row: ' + text);
        let offset = normalize(row.textContent).indexOf(text) + 3;
        const walker = document.createTreeWalker(row, NodeFilter.SHOW_TEXT);
        let node;
        while ((node = walker.nextNode())) {
          if (offset < node.length) {
            const range = document.createRange();
            range.setStart(node, offset); range.setEnd(node, offset + 1);
            const box = range.getBoundingClientRect();
            return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
          }
          offset -= node.length;
        }
        throw new Error('No link coordinates');
      })()`)
      // Cross a cell boundary, like a physical pointer, after a notice resize.
      window.webContents.sendInputEvent({ type: 'mouseMove', x: point.x + 12, y: point.y })
      await delay(50)
      window.webContents.sendInputEvent({ type: 'mouseMove', ...point })
      await delay(150)
      return point
    }
    const clickLink = async (text, modifiers = [], options) => {
      const point = await locate(text, options)
      window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, modifiers, ...point })
      window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, modifiers, ...point })
      await delay(100)
    }
    try {
      window.showInactive()
      await window.loadFile(join(artifacts, 'index.html'))
      // Electron persists zoom for the fixture's origin. Link input uses its unzoomed coordinates.
      window.webContents.setZoomFactor(1)
      await until(() => ui('document.querySelector(".xterm-rows")?.textContent.includes("folder with spaces")'), 'terminal output')
      if (wsl >= 0) {
        const { checkWslPullPicker } = await import('./wsl-terminal-pr-check.mjs')
        await checkWslPullPicker({ window, ipcMain, ui }, ...process.argv.slice(wsl + 1))
        await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: true, checks: ['live WSL PR picker'] }))
        return
      }
      await delay(300)
      // From here on nothing changes the window, so nothing may change the terminal's size: not a click, not a notice.
      const size = sizes.at(-1)
      assert.ok(size, 'the terminal reported its size once it was laid out')
      const initialContentSize = window.getContentSize()
      const terminalBox = () => ui('(() => { const r = document.querySelector(".terminal-viewport").getBoundingClientRect(); return [Math.round(r.top), Math.round(r.height), Math.round(r.width)].join() })()')
      const box = await terminalBox()
      sizes.length = 0
      await clickLink('https://example.com/')
      assert.deepEqual(calls.pop(), { type: 'url', text: 'https://example.com/' })
      await clickLink('src/missing.txt')
      assert.match(await until(notice, 'missing-file notice'), /File or folder not found or inaccessible: src\/missing.txt/)
      assert.equal(await ui('document.querySelector(".terminal-link-error").getAttribute("role")'), 'status')
      assert.equal(await ui(`(() => {
        const element = document.querySelector('.terminal-link-error');
        const rect = element.getBoundingClientRect();
        const terminal = document.querySelector('.terminal-viewport').getBoundingClientRect();
        const restart = document.querySelector('.session-stopped-actions .primary-button');
        const button = restart.getBoundingClientRect();
        const dismiss = element.querySelector('button').getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && Math.abs(rect.top - terminal.top) <= 1 && rect.bottom < terminal.bottom && terminal.height > 0
          && element.contains(document.elementFromPoint(dismiss.x + dismiss.width / 2, dismiss.y + dismiss.height / 2))
          && !element.contains(document.elementFromPoint(rect.x + 5, rect.y + 5))
          && restart.contains(document.elementFromPoint(button.x + 5, button.y + 5));
      })()`), true, 'notice must lie over the top of the terminal, take the pointer only on its dismiss button, and leave restart clickable')
      assert.equal(await terminalBox(), box, 'a notice takes no space from the terminal')
      await delay(250)
      await writeFile(join(artifacts, 'missing-file-error.png'), (await window.webContents.capturePage()).toPNG())
      await ui('document.querySelector(".terminal-link-error button").click()')
      await until(async () => (await notice()) === null, 'dismissed notice')
      mode = 'outside'
      await clickLink('src/missing.txt')
      assert.match(await until(notice, 'workspace error'), /within the session workspace/)
      assert.equal(await ui('document.querySelector(".terminal-link-error").getAttribute("role")'), 'alert')
      // The notice lies over the first rows, so it leaves by itself: the link under it can be clicked again.
      await delay(6500)
      assert.match(await notice(), /within the session workspace/, 'still shown after a few seconds')
      await until(async () => (await notice()) === null, 'the notice leaves by itself')
      mode = 'throw'
      await clickLink('src/missing.txt')
      assert.equal(await until(notice, 'IPC error'), 'Could not open file: Fixture reveal failure×')
      // An answered error leaves by itself whatever its text ends with; only a pending open stays.
      mode = 'throw-ellipsis'
      await clickLink('src/missing.txt')
      assert.equal(await until(notice, 'IPC error ending in an ellipsis'), 'Could not open file: Still waiting…×')
      await delay(6500)
      await until(async () => (await notice()) === null, 'an answered error ending in an ellipsis still leaves by itself')
      mode = 'success'
      await clickLink('./folder with spaces/example.txt')
      assert.deepEqual(calls.pop(), { type: 'path', tabId: 'tab-1', text: './folder with spaces/example.txt' })
      assert.equal(await notice(), null)
      await clickLink('dist/src/cli/cli.js')
      assert.deepEqual(calls.pop(), { type: 'path', tabId: 'tab-1', text: 'dist/src/cli/cli.js' })
      // A plain click opens the file where the link points; with Ctrl it asks for the file manager instead.
      await clickLink('src/app.ts')
      assert.deepEqual(calls.pop(), { type: 'path', tabId: 'tab-1', text: 'src/app.ts', location: { line: 42, column: 7 } })
      await clickLink('My Repo')
      assert.deepEqual(calls.pop(), { type: 'path', tabId: 'tab-1', text: String.raw`C:\My Repo\lib\file.ts`, location: { line: 9, column: 3 } })
      await clickLink('docs/my notes.md:12:4')
      assert.deepEqual(calls.pop(), { type: 'path', tabId: 'tab-1', text: 'docs/my notes.md', location: { line: 12, column: 4 } })
      await clickLink('docs/my guide.md')
      assert.deepEqual(calls.pop(), { type: 'path', tabId: 'tab-1', text: 'docs/my guide.md' })
      await clickLink('src/app.ts', ['control'])
      assert.deepEqual(calls.pop(), { type: 'path', tabId: 'tab-1', text: 'src/app.ts', location: { line: 42, column: 7, reveal: true } })
      written.length = 0
      await clickLink('Read the guide')
      assert.deepEqual(calls.pop(), { type: 'path', tabId: 'tab-1', text: 'README.md' })
      // Right-clicking an embedded link belongs to CLI Copy and must not open the file.
      {
        const point = await locate('Read the guide')
        assert.equal(await until(preview, 'hover preview for embedded file'), 'README.md')
        written.length = 0
        calls.length = 0
        window.webContents.sendInputEvent({ type: 'mouseDown', button: 'right', clickCount: 1, ...point })
        window.webContents.sendInputEvent({ type: 'mouseUp', button: 'right', clickCount: 1, ...point })
        await delay(100)
        assert.equal(calls.length, 0, 'right-click on an embedded link must not open it')
        assert.equal(written.filter(rightButton).length, 2, 'right-click still reaches the CLI for Copy')
      }
      written.length = 0
      await clickLink('View application')
      assert.deepEqual(calls.pop(), { type: 'path', tabId: 'tab-1', text: 'src/app.ts', location: { line: 42 } })
      await clickLink('View application', ['control'])
      assert.deepEqual(calls.pop(), { type: 'path', tabId: 'tab-1', text: 'src/app.ts', location: { line: 42, reveal: true } })
      {
        const point = await locate('Open spaced URI')
        assert.equal(await until(preview, 'hover preview for local file:// URI with spaces'), 'D:/repo/my file.md:10')
        window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
        window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
        await delay(100)
        assert.deepEqual(calls.pop(), { type: 'path', tabId: 'tab-1', text: 'D:/repo/my file.md', location: { line: 10 } })
      }
      // Hovering a web link whose label hides the URL discloses the destination without resizing the terminal.
      {
        const point = await locate('Open website')
        assert.equal(await until(preview, 'hover preview for hidden web target'), 'https://example.com/docs')
        assert.equal(await terminalBox(), box, 'hover preview takes no space from the terminal')
        window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
        window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
        await delay(100)
        assert.deepEqual(calls.pop(), { type: 'url', text: 'https://example.com/docs' })
      }
      assert.deepEqual(written.filter(leftButton), [], 'embedded links consume the mouse click')
      calls.length = 0
      await clickLink('Unrecognized target')
      assert.equal(await preview(), null, 'unsupported protocols show no hover preview')
      assert.equal(calls.length, 0, 'unsupported protocols do not open')
      assert.equal(written.filter(leftButton).length, 2, 'unsupported targets leave the click with the CLI')
      // When OSC 8 rejects a file:// destination, the visible path label still opens via the text scanner.
      calls.length = 0
      written.length = 0
      await clickLink('src/fallback.ts')
      assert.equal(await preview(), null, 'rejected file:// OSC 8 does not show a hidden destination preview')
      assert.deepEqual(calls.pop(), { type: 'path', tabId: 'tab-1', text: 'src/fallback.ts' })
      assert.deepEqual(written.filter(leftButton), [], 'fallback text link consumes the click')
      mode = 'pending'
      await clickLink('src/app.ts', ['control'])
      assert.equal(await notice(), null, 'nothing is shown for an open that may answer at once')
      assert.equal(await until(notice, 'slow reveal notice'), 'Revealing file…×', 'a Ctrl click that takes a while says it reveals')
      rejectPending(new Error('done'))
      await delay(100)
      await ui('document.querySelector(".terminal-link-error button")?.click()')
      mode = 'pending'
      await clickLink('src/missing.txt')
      assert.equal(await until(notice, 'slow open notice'), 'Opening file…×', 'a click that takes a while says it is opening')
      assert.equal(await terminalBox(), box, 'the progress notice takes no space from the terminal either')
      await clickLink('https://example.com/')
      rejectPending(new Error('stale file error'))
      await delay(100)
      assert.equal(await notice(), null, 'older failed clicks must not replace newer successful clicks')
      await clickLink('src/missing.txt')
      await ui('window.setActive(false)')
      await until(async () => (await notice()) === null, 'deactivation clears pending notice')
      rejectPending(new Error('inactive file error'))
      await delay(100)
      await ui('window.setActive(true)')
      await delay(100)
      assert.equal(await notice(), null, 'tab activation must not resurrect an old notice')
      mode = 'missing'
      await clickLink('src/missing.txt')
      await ui('window.setActive(false)')
      await until(async () => (await notice()) === null, 'deactivation clears completed notice')
      await ui('window.setActive(true)')
      await delay(100)
      assert.equal(await notice(), null)
      // The click that opens a link is not also reported to the session process; a click beside the link is.
      mode = 'ok'; calls.length = 0; written.length = 0
      await clickLink('src/app.ts:42:7')
      assert.deepEqual(calls.pop(), { type: 'path', tabId: 'tab-1', text: 'src/app.ts', location: { line: 42, column: 7 } })
      await delay(150)
      assert.deepEqual(written.filter(leftButton), [], 'a link click reaches the session process as a mouse click too')
      await clickLink('- error')
      await delay(150)
      assert.equal(written.filter(leftButton).length, 2, 'a click away from a link is still reported: press and release')
      assert.equal(calls.length, 0)
      // Press, move and release all inside one link: a drag. It is the session's alone and does not open the link.
      {
        written.length = 0
        const point = await locate('src/app.ts:42:7')
        window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
        await delay(50)
        window.webContents.sendInputEvent({ type: 'mouseMove', button: 'left', modifiers: ['leftButtonDown'], x: point.x + 16, y: point.y })
        await delay(50)
        window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: point.x + 16, y: point.y })
        await delay(250)
        assert.equal(calls.length, 0, 'a drag inside a link does not open it')
        const reports = written.filter(data => /^\u001b\[<\d+;\d+;\d+[Mm]$/.test(data))
        const pressAt = reports.findIndex(data => /^\u001b\[<0;\d+;\d+M$/.test(data))
        assert.ok(pressAt >= 0 && /^\u001b\[<32;/.test(reports[pressAt + 1]) && /^\u001b\[<0;\d+;\d+m$/.test(reports.at(-1)), `press, drag, release reach the session in order: ${JSON.stringify(reports)}`)
      }
      // A press on a link whose release never comes (the tab is switched away) is not sent with a later hover.
      {
        const point = await locate('src/app.ts:42:7')
        written.length = 0
        window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
        await delay(50)
        await ui('window.setActive(false)'); await delay(100)
        await ui('window.setActive(true)'); await delay(100)
        window.webContents.sendInputEvent({ type: 'mouseMove', x: point.x + 200, y: point.y })
        await delay(200)
        assert.deepEqual(written.filter(leftButton), [], 'a press held across a tab switch is not sent later')
        assert.ok(written.some(data => /^\u001b\[<35;/.test(data)), 'the hover itself is reported')
        assert.equal(calls.length, 0)
        // Leave the fixture with no button down.
        window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: point.x + 200, y: point.y })
        await delay(100)
      }
      assert.deepEqual(await ui('window.unhandled'), [])
      // Through every click, notice, dismissal and tab switch above, the session process was never told a new size.
      assert.equal(await terminalBox(), box)
      assert.deepEqual([...new Set(sizes)].filter(reported => reported !== size), [], `the terminal changed size: ${sizes.join(' ')}`)
      const scrollbar = () => ui(`(() => {
        const terminal = document.querySelector('.terminal-viewport')
        const viewport = terminal.querySelector('.xterm-viewport')
        const track = terminal.querySelector('.xterm-scrollable-element > .scrollbar.vertical')
        const thumb = track.querySelector('.slider')
        const slider = thumb.getBoundingClientRect()
        const screen = terminal.querySelector('.xterm-screen').getBoundingClientRect()
        const area = track.getBoundingClientRect()
        const opening = terminal.getBoundingClientRect()
        const style = getComputedStyle(track)
        const outerStyle = getComputedStyle(terminal)
        return {
          visible: style.opacity === '1' && style.pointerEvents !== 'none',
          nativeScrollbarWidth: getComputedStyle(viewport).scrollbarWidth,
          outerScrollbarWidth: outerStyle.scrollbarWidth,
          outerScrollbarColor: outerStyle.scrollbarColor,
          outerOverflow: outerStyle.overflow,
          outerOffset: [terminal.scrollLeft, terminal.scrollTop],
          outerScrollsX: terminal.scrollWidth > terminal.clientWidth,
          outerScrollsY: terminal.scrollHeight > terminal.clientHeight,
          aligned: Math.abs(area.top - screen.top) < 1 && Math.abs(area.bottom - screen.bottom) < 1
            && area.right <= opening.right,
          clearOfText: area.left >= screen.right - 0.5,
          thumbFits: slider.left >= opening.left - 0.5 && slider.right <= opening.left + terminal.clientWidth + 0.5
            && slider.top >= opening.top - 0.5 && slider.bottom <= opening.top + terminal.clientHeight + 0.5,
          thumbEdgesReachable: [slider.left + 1, slider.right - 1].every(x =>
            thumb.contains(document.elementFromPoint(x, slider.top + slider.height / 2))),
          x: Math.round(slider.x + slider.width / 2),
          y: Math.round(slider.y + slider.height / 2),
          top: Math.ceil(area.top),
        }
      })()`)
      assert.equal((await scrollbar()).visible, false, 'a short terminal has no scrollbar thumb')
      window.webContents.send('desktop:tab-output', { tabId: 'tab-1', sequence: 1,
        data: '\r\n' + Array.from({ length: 160 }, (_, index) => 'History line ' + (index + 1)).join('\r\n'),
      })
      await until(() => ui('document.querySelector(".xterm-rows").textContent.includes("History line 160")'), 'scrollback output')
      window.webContents.sendInputEvent({ type: 'mouseMove', x: 0, y: 0 })
      await delay(1500)
      const track = await scrollbar()
      assert.equal(track.visible, true, 'the scrollback thumb is visible with the pointer away')
      assert.equal(track.nativeScrollbarWidth, 'none', 'only the xterm scrollbar is shown')
      assert.equal(track.aligned, true, 'the scrollbar spans the rendered rows inside the terminal pane')
      await writeFile(join(artifacts, 'scrollback.png'), (await window.webContents.capturePage()).toPNG())
      window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, x: track.x, y: track.y })
      window.webContents.sendInputEvent({ type: 'mouseMove', modifiers: ['leftButtonDown'], x: track.x, y: track.top + 1 })
      window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: track.x, y: track.top + 1 })
      await until(() => ui('document.querySelector(".xterm-rows").textContent.includes("https://example.com/")'), 'scrollbar drag reveals older output')
      window.webContents.send('desktop:tab-output', { tabId: 'tab-1', sequence: 2, data: '\u001b[3J' })
      await until(async () => !(await scrollbar()).visible, 'scrollbar disappears after clearing scrollback')

      await ui('window.setStopped(false)')
      window.webContents.setZoomFactor(1.25)
      window.setContentSize(640, 400)
      const liveSize = await until(() => sizes.at(-1) !== size && sizes.at(-1), 'live terminal refits at fractional zoom')
      const cols = Number(liveSize.split('x')[0])
      const colorRow = '\u001b[48;2;225;220;235m' + ' '.repeat(cols - 1) + '│\u001b[0m'
      window.webContents.send('desktop:tab-output', { tabId: 'tab-1', sequence: 3,
        // Begin with a fresh viewport after the earlier drag to the top of scrollback.
        data: '\u001bc' + Array.from({ length: 100 }, (_, index) => index % 2 ? colorRow : `Narrow history ${index}`).join('\r\n') + '\r\nNarrow history end',
      })
      await until(() => ui('document.querySelector(".xterm-rows").textContent.includes("Narrow history end")'), 'full-width rows reach scrollback')
      const liveTrack = await scrollbar()
      assert.equal(liveTrack.visible && liveTrack.clearOfText && liveTrack.thumbFits && liveTrack.thumbEdgesReachable, true, 'the live thumb has its full width beside the final cell')
      assert.equal(liveTrack.outerScrollsX || liveTrack.outerScrollsY, false, 'the live pane has one scroll surface')

      await ui('window.setStopped(true)')
      const stoppedAtLiveWidth = await until(async () => {
        const state = await scrollbar()
        return state.outerOverflow === 'auto' && state.outerScrollsY && state
      }, 'the stopped notice displaces rows from the frozen grid')
      assert.equal(stoppedAtLiveWidth.outerScrollsX, false, 'stopping at the same width does not scroll into trailing padding')
      window.setContentSize(420, 280)
      await until(async () => { const state = await scrollbar(); return state.outerScrollsX && state.outerScrollsY }, 'the stopped viewport can pan over the frozen screen')
      assert.equal(sizes.at(-1), liveSize, 'stopping and narrowing preserve the terminal grid')
      assert.equal((await scrollbar()).clearOfText, true, 'the stopped thumb does not overlap the preserved terminal cells')
      await ui(`(() => {
        const viewport = document.querySelector('.terminal-viewport');
        viewport.scrollTo(viewport.scrollWidth, viewport.scrollHeight);
      })()`)
      const stoppedTrack = await scrollbar()
      assert.equal(stoppedTrack.outerScrollbarWidth, 'thin', 'the stopped scrollbars use unobtrusive chrome')
      assert.notEqual(stoppedTrack.outerScrollbarColor, 'auto', 'the stopped scrollbars use the terminal palette')
      assert.equal(stoppedTrack.thumbFits && stoppedTrack.thumbEdgesReachable, true, 'both edges of the stopped thumb can be reached by scrolling')
      await writeFile(join(artifacts, 'stopped-scrollback.png'), (await window.webContents.capturePage()).toPNG())

      await ui('window.setStopped(false)')
      await until(() => sizes.at(-1) !== liveSize, 'resuming refits at the new size')
      const resumedTrack = await scrollbar()
      assert.equal(resumedTrack.clearOfText && resumedTrack.thumbFits, true, 'after resuming the thumb fits again')
      assert.equal(resumedTrack.outerOverflow, 'hidden', 'resuming removes the outer native scrollbars')
      assert.deepEqual(resumedTrack.outerOffset, [0, 0], 'resuming resets both scroll offsets from the frozen view')

      const wrapCols = Number(size.split('x')[0])
      window.webContents.setZoomFactor(1)
      window.setContentSize(...initialContentSize)
      await until(() => Number(sizes.at(-1).split('x')[0]) === wrapCols, 'unzoomed terminal refits for wrapped click cases')
      const widePrefix = './wideSegment/'
      const wideFirstRow = widePrefix + 'a'.repeat(wrapCols - widePrefix.length - 1)
      const wideSecondRow = '界target.ts:42:7'
      const locationPrefix = 'src/locationSegment/'
      const locationFirstRow = locationPrefix + 'b'.repeat(wrapCols - locationPrefix.length - '.ts'.length) + '.ts'
      const locationSecondRow = ':43:8'
      const oscFirstRow = 'docs/'
      const oscSecondRow = 'sub/target.ts'
      const oscPath = oscFirstRow + oscSecondRow
      window.webContents.send('desktop:tab-output', { tabId: 'tab-1', sequence: 4,
        // Clear scrollback and restore mouse reporting after the full reset above.
        data: '\u001b[3J\u001b[2J\u001b[H\u001b[?1003h\u001b[?1006h' + [
          wideFirstRow + wideSecondRow,
          locationFirstRow + locationSecondRow,
          hyperlink(`${oscFirstRow}\r\n${oscSecondRow}`, `${oscPath}:12:3`),
        ].join('\r\n'),
      })
      for (const [first, second, text, line, column] of [
        [wideFirstRow, wideSecondRow, wideFirstRow + '界target.ts', 42, 7],
        [locationFirstRow, locationSecondRow, locationFirstRow, 43, 8],
        [oscFirstRow, oscSecondRow, oscPath, 12, 3],
      ]) {
        await until(() => ui(`(() => {
          const rows = Array.from(document.querySelectorAll('.xterm-rows > div'), row => row.textContent.replace(/\\u00a0/g, ' ').trimEnd());
          const first = rows.indexOf(${JSON.stringify(first)});
          return first >= 0 && rows[first + 1] === ${JSON.stringify(second)};
        })()`), `adjacent terminal rows for ${second}`)
        for (const row of [first, second]) {
          written.length = 0
          await clickLink(row, [], { exactRow: true })
          assert.deepEqual(calls.splice(0), [{ type: 'path', tabId: 'tab-1', text, location: { line, column } }], `click on ${row}`)
          assert.deepEqual(written.filter(leftButton), [], 'wrapped link clicks are consumed')
        }
      }

      // Links the CLI itself broke over rows, each with its border: xterm sees separate lines.
      {
        const broken = (text, width) => Array.from({ length: Math.ceil(text.length / width) }, (_, index) => text.slice(index * width, (index + 1) * width))
        // As Copilot's output box ends its full rows: after the border, with six columns free.
        const width = wrapCols - 9
        const url = 'https://example.com/' + 'segment-one/'.repeat(Math.ceil(width * 1.5 / 12)) + 'page?query=1'
        const path = '/home/user/' + 'folder_one/'.repeat(Math.ceil(width * 1.5 / 11)) + 'target.ts'
        const urlRows = broken(url, width), pathRows = broken(path, width)
        assert.ok(urlRows.length >= 2 && pathRows.length >= 2)
        const show = async (rows, sequence) => {
          window.webContents.send('desktop:tab-output', { tabId: 'tab-1', sequence, data: '\u001b[3J\u001b[2J\u001b[H\u001b[?1003h\u001b[?1006h' + rows.join('\r\n') })
          const last = rows.at(-1).replace(/\u001b\]8;[^\u001b]*\u001b\\/g, '')
          await until(() => ui(`Array.from(document.querySelectorAll('.xterm-rows > div'), row => row.textContent.replace(/\\u00a0/g, ' ').trimEnd()).includes(${JSON.stringify(last)})`), 'rows broken by the CLI')
        }
        const bordered = rows => rows.map(row => ' │ ' + row)
        await show([...bordered(urlRows), '', ...bordered(pathRows)], 4.1)
        for (const row of urlRows) {
          written.length = 0
          await clickLink(row)
          assert.deepEqual(calls.splice(0), [{ type: 'url', text: url }], 'click on ' + row)
          assert.equal(await until(preview, 'preview of a joined address'), url)
          assert.deepEqual(written.filter(leftButton), [], 'joined link clicks are consumed')
        }
        for (const row of pathRows) {
          await clickLink(row)
          assert.deepEqual(calls.splice(0), [{ type: 'path', tabId: 'tab-1', text: path }], 'click on ' + row)
          assert.equal(await preview(), null, 'the preview of the address is gone')
        }
        // The border before a continuation is still the CLI's.
        {
          const point = await locate(urlRows[1])
          const cell = await ui('document.querySelector(".xterm-screen").getBoundingClientRect().width') / wrapCols
          const border = { x: Math.round(point.x - 5 * cell), y: point.y }
          window.webContents.sendInputEvent({ type: 'mouseMove', ...border })
          await delay(150)
          assert.equal(await preview(), null, 'leaving the link clears its preview')
          written.length = 0
          window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...border })
          window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...border })
          await delay(100)
          assert.deepEqual(calls.splice(0), [], 'the border opens nothing')
          assert.equal(written.filter(leftButton).length, 2, 'the border click reaches the CLI')
        }
        // A path that does not exist whole is tried as the clicked row shows it, and the notice names the whole path.
        mode = 'missing'
        await clickLink(pathRows.at(-1))
        await until(notice, 'notice for a missing joined path')
        const tried = calls.splice(0).map(call => call.text)
        assert.equal(tried[0], path)
        assert.ok(tried.length > 1 && tried.length <= 4 && tried.every(text => text.endsWith('target.ts')), 'only readings that hold the clicked row: ' + tried.join(' | '))
        assert.equal(await notice(), 'File or folder not found or inaccessible: ' + path + '×')
        await ui('document.querySelector(".terminal-link-error button").click()')
        await until(async () => (await notice()) === null, 'dismissed joined-path notice')
        // The path above lies outside the workspace: the clicked row's own path still opens.
        {
          const outside = '/usr/lib/' + 'm'.repeat(width - 14) + '.d.ts', inside = 'src/renderer/app.ts'
          await show(bordered([outside, inside]), 4.15)
          mode = 'outside-above'
          await clickLink(inside)
          assert.deepEqual(calls.splice(0).map(call => call.text), [outside + inside, inside])
          assert.equal(await notice(), null)
          // Three rows: the whole path is missing and the reading in between lies outside the workspace.
          const above = '/home/user/' + 'n'.repeat(width - 11), between = '/usr/' + 'p'.repeat(width - 5)
          await show(bordered([above, between, inside]), 4.16)
          await clickLink(inside)
          assert.deepEqual(calls.splice(0).map(call => call.text), [above + between + inside, between + inside, inside])
          assert.equal(await notice(), null)
        }
        // A whole address, linked by the CLI, is followed by another line of output.
        await show(['', '', ' │ ' + hyperlink('https://github.com/org/repo/pull/960', 'https://github.com/org/repo/pull/960'), ' │ 5bdc5cb4 Open the whole link'], 4.18)
        await clickLink('https://github.com/org/repo/pull/960')
        assert.deepEqual(calls.splice(0), [{ type: 'url', text: 'https://github.com/org/repo/pull/960' }])
        mode = 'success'
        // Copilot links each row after breaking it, so the first row's own target is cut off.
        await show(['', ' │ ' + hyperlink(urlRows[0], urlRows[0]), ...bordered(urlRows.slice(1))], 4.2)
        await clickLink(urlRows[0])
        assert.deepEqual(calls.splice(0), [{ type: 'url', text: url }], 'cut-off hyperlink')
        // The CLI prints the next row while the pointer rests on the first: the address shown is refreshed before it opens.
        // The cursor waits below, so only the next row is drawn and xterm keeps the link of the first.
        await show(['', ' │ ' + urlRows[0], '', '', 'waiting'], 4.3)
        const resting = await locate(urlRows[0])
        window.webContents.send('desktop:tab-output', { tabId: 'tab-1', sequence: 4.4, data: '\u001b[3;1H │ tail?query=2' })
        await delay(200)
        const press = async () => {
          window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...resting })
          window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...resting })
          await delay(100)
        }
        await press()
        assert.deepEqual(calls.splice(0), [], 'an address that changed since it was shown does not open')
        assert.equal(await until(preview, 'refreshed preview'), urlRows[0] + 'tail?query=2')
        await press()
        assert.deepEqual(calls.splice(0), [{ type: 'url', text: urlRows[0] + 'tail?query=2' }])
      }

      const pull = number => `https://github.com/org/repo/pull/${number}`
      window.webContents.send('desktop:tab-output', { tabId: 'tab-1', sequence: 5, data: '\u001b[3J\u001b[2J\u001b[H' + [
        ' '.repeat(wrapCols - 10) + hyperlink('Details', 'https://example.com/details'),
        pull(1), hyperlink('Review this PR', pull(2)), hyperlink(pull(3), pull(4)),
        hyperlink(pull(5), 'https://example.com/'), hyperlink(pull(6), 'file://server/share'),
      ].join('\r\n') })
      await until(() => ui(`document.querySelector('.xterm-rows').textContent.includes(${JSON.stringify(pull(6))})`), 'PR links shown')
      await clickLink('Details')
      assert.deepEqual(calls.pop(), { type: 'url', text: 'https://example.com/details' }, 'right-aligned first-row link opens below the toolbar')
      window.show()
      window.focus()
      await until(() => ui('document.hasFocus()'), 'focused Electron document')
      window.webContents.send('desktop:tab-output', { tabId: 'tab-1', sequence: 6, data: '\u001b[?1004h' })
      await ui('document.querySelector(".xterm-helper-textarea").focus()')
      await delay(100)
      written.length = 0
      sizes.length = 0
      const modifiers = [process.platform === 'darwin' ? 'meta' : 'control', 'shift']
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'P', modifiers })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'P', modifiers })
      await until(() => ui('document.querySelector(".terminal-pull-dialog[open]") !== null'), 'keyboard PR picker')
      assert.deepEqual((await ui('Array.from(document.querySelectorAll(".terminal-pull-targets button"), b => b.textContent)')).sort(), [pull(1), pull(2), pull(4)].sort())
      assert.equal(pullLists.length, 1, 'opening the picker initiates exactly one lookup')
      assert.equal(pullRequests.length, 0, 'opening the picker never requests PR details')
      await ui(`Array.from(document.querySelectorAll('.terminal-pull-targets button')).find(b => b.textContent === ${JSON.stringify(pull(2))}).click()`)
      await until(() => pullRequests.length === 1, 'explicit PR selection')
      assert.equal(pullRequests[0].url, pull(2))
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      await until(() => cancelledPulls.length, 'preview cancellation')
      finishPull({ kind: 'ready', title: 'Late PR', state: 'open', head: 'a'.repeat(40), checks: 'passed' })
      await until(() => ui('document.activeElement.classList.contains("xterm-helper-textarea")'), 'focus restored after cancellation')
      assert.equal(await ui('document.querySelector(".terminal-pull-dialog")'), null)
      assert.deepEqual(written, [], 'preview keyboard navigation sends no terminal input')
      assert.deepEqual(sizes, [], 'preview does not resize terminal')
      await ui('document.querySelector(".terminal-pull-action").click()')
      await until(() => ui('document.querySelector(".terminal-pull-targets button") !== null'), 'button PR picker')
      await ui('document.querySelector(".terminal-pull-targets button").click()')
      await until(() => pullRequests.length === 2, 'second preview')
      finishPull({ kind: 'ready', title: 'Current PR', state: 'draft', head: 'b'.repeat(40), checks: 'unknown' })
      await until(() => ui('document.querySelector(".terminal-pull-dialog").textContent.includes("Current PR")'), 'preview metadata')
      assert.match(await ui('document.querySelector(".terminal-pull-dialog").textContent'), /Current PR head.*Unknown/)
      assert.equal(await ui('document.querySelector(".terminal-pull-details code").innerText'), 'b'.repeat(40), 'head SHA renders verbatim')
      await ui('window.setActive(false)')
      await until(() => ui('document.querySelector(".terminal-pull-dialog") === null'), 'deactivation closes preview')
      await ui('window.setActive(true)')
      await until(() => ui('document.querySelector(".terminal-pull-action") !== null'), 'reactivated terminal')
      await clickLink(pull(6))
      assert.deepEqual(calls.pop(), { type: 'url', text: pull(6) }, 'rejected OSC link retains ordinary visible URL opening')

      window.webContents.send('desktop:tab-output', { tabId: 'tab-1', sequence: 7, data: '\u001b[?1004l\u001b[3J\u001b[2J\u001b[H' + [
        hyperlink(pull(123), pull(456)), hyperlink(pull(789), 'file://server/share'), pull(111),
      ].join('\r\n') })
      await until(() => ui(`document.querySelector('.xterm-rows').textContent.includes(${JSON.stringify(pull(123))})`), 'clipboard recovery PR label')
      const right = await locate(pull(123))
      window.webContents.sendInputEvent({ type: 'mouseDown', button: 'right', clickCount: 1, ...right })
      window.webContents.sendInputEvent({ type: 'mouseUp', button: 'right', clickCount: 1, ...right })
      const rowCount = await ui('document.querySelectorAll(".xterm-rows > div").length')
      window.webContents.send('desktop:tab-output', { tabId: 'tab-1', sequence: 8,
        data: '\u001b]52;c;Y29weQ==\u0007\u001b[H' + Array.from({ length: rowCount }, (_, row) => `\u001b[${row + 1};1H\u001b[2K`).join('') + '\u001b[Hcopied to clipboard' })
      await delay(350)
      await until(() => ui(`document.querySelector('.xterm-rows').textContent.includes(${JSON.stringify(pull(123))})`), 'clipboard recovery restores label')
      await ui('document.querySelector(".terminal-pull-action").click()')
      await until(() => ui('document.querySelector(".terminal-pull-dialog[open]") !== null'), 'picker after clipboard restoration')
      assert.deepEqual((await ui('Array.from(document.querySelectorAll(".terminal-pull-targets button"), b => b.textContent)')).sort(), [pull(456), pull(111)].sort(), 'clipboard restoration preserves actual PR destinations and plain links, excluding rejected labels')
      await ui('document.querySelector(".terminal-pull-dialog .input-dialog-actions button").click()')
      window.webContents.send('desktop:tab-output', { tabId: 'tab-1', sequence: 9, data: '\u001b[2J\u001b[H' + pull(777) })
      await until(() => ui(`document.querySelector('.xterm-rows').textContent.includes(${JSON.stringify(pull(777))})`), 'new plain PR after restoration')
      await ui('document.querySelector(".terminal-pull-action").click()')
      await until(() => ui('document.querySelector(".terminal-pull-targets button") !== null'), 'new plain PR is previewable')
      assert.deepEqual(await ui('Array.from(document.querySelectorAll(".terminal-pull-targets button"), b => b.textContent)'), [pull(777)])
      await ui('document.querySelector(".terminal-pull-dialog .input-dialog-actions button").click()')

      const checkWslOrder = async () => {
        assert.equal(await ui(`(() => {
          const header = document.querySelector('.session-pane-visible .session-pane-header');
          const badge = header.querySelector('.wsl-info-toggle');
          const toggle = header.querySelector('.session-tools-toggle');
          const [area, info, tabs] = [header, badge, toggle].map(el => el.getBoundingClientRect());
          return badge.popoverTargetElement?.nextElementSibling === toggle
            && info.width > 0 && tabs.width > 0 && info.left >= area.left && tabs.right <= area.right
            && info.right <= tabs.left && info.top < tabs.bottom && tabs.top < info.bottom;
        })()`), true, 'WSL badge sits immediately to the left of the tabs toggle')
      }
      window.setContentSize(900, 500)
      for (const tab of [
        { title: 'Running Copilot' },
        { title: 'Running Antigravity', cli: 'antigravity', wslDistro: 'Ubuntu' },
        { title: 'Long distro name', cli: 'antigravity', wslDistro: 'Rocky10-'.repeat(10) },
      ]) {
        await ui(`window.showWorkspace(${JSON.stringify(tab)})`)
        await until(() => ui(`document.querySelector('.session-pane-title')?.title === ${JSON.stringify(tab.title)}
          && !!document.querySelector('.session-pane-header .terminal-pull-action')`), 'preview button in ' + tab.title)
        await until(() => ui('Math.round(document.querySelector(".project-dock-main").getBoundingClientRect().width) === 480'), '480px docked session')
        if (tab.wslDistro) await checkWslOrder()
        assert.equal(await ui(`(() => {
          const pane = document.querySelector('.session-pane-visible');
          const bounds = pane.getBoundingClientRect();
          const actions = ['.session-browser-toggle', '.session-chat-toggle', '.session-fork', '.session-restart'];
          if (${!tab.cli}) actions.push('.session-desktop-toggle');
          const [browser, chat, fork, restart, desktop] = actions.map(selector => pane.querySelector(selector).getBoundingClientRect());
          if (desktop && (desktop.left < restart.right || desktop.top !== restart.top)) return false;
          if (browser.right > chat.left || chat.right > fork.left || fork.right > restart.left || fork.top !== restart.top || browser.top !== restart.top
            || chat.bottom <= browser.top || chat.top >= browser.bottom) return false;
          return ['.terminal-pull-action', ...actions, '.session-close'].every(selector => {
            const button = pane.querySelector(selector);
            const rect = button.getBoundingClientRect();
            return rect.left >= bounds.left && rect.right <= bounds.right && button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
          });
        })()`), true, 'Browser, Chat, Fork, Restart and Desktop Control stay together when present and controls remain reachable in a 480px docked session: ' + tab.title)
        if (tab.wslDistro) {
          await ui(`void (window.previewSlot = document.querySelector('.session-pane-visible .terminal-pull-action-slot'))`)
          for (const toolbarObscured of [true, false]) {
            await ui(`window.showWorkspace(${JSON.stringify({ ...tab, toolbarObscured })})`)
            await until(() => ui(`!!document.querySelector('.wsl-info-toggle') === ${!toolbarObscured}`), 'WSL disclosure visibility')
            assert.ok(await ui(`window.previewSlot.isConnected && !!window.previewSlot.querySelector('.terminal-pull-action')`),
              'PR preview remains attached when the WSL disclosure changes')
          }
        }
      }

      const press = keyCode => {
        for (const type of ['keyDown', 'keyUp']) window.webContents.sendInputEvent({ type, keyCode })
      }
      await ui('document.querySelector(".wsl-info-toggle").focus()')
      press('Space')
      await until(() => ui('!!document.querySelector(".wsl-toolbar-info:popover-open")'), 'Space opens WSL info')
      assert.equal(await ui(`(() => {
        const panel = document.querySelector('.wsl-toolbar-info:popover-open');
        const box = panel.getBoundingClientRect();
        const header = panel.parentElement.getBoundingClientRect();
        return box.left >= header.left && box.right <= header.right && box.top >= header.bottom && box.bottom <= innerHeight;
      })()`), true, 'WSL info stays within the session column')
      press('Tab')
      await until(() => ui('document.activeElement.matches(".wsl-toolbar-info")'), 'Tab enters WSL info')
      press('Escape')
      await until(() => ui('document.activeElement.matches(".wsl-info-toggle[aria-expanded=false]")'), 'Escape restores WSL badge focus')
      press('Tab')
      await until(() => ui('document.activeElement.matches(".session-tools-toggle")'), 'Tab moves from the badge to the tabs toggle')
      window.setContentSize(1200, 500)
      await until(() => ui('document.querySelector(".project-dock-main").clientWidth > 700'), 'wide docked session')
      await checkWslOrder()

      // The preview control moves with focus. A wrapped header must not resize the other pane's terminal.
      window.setContentSize(980, 500)
      const split = { title: 'Running Copilot', split: true }
      await ui(`window.showWorkspace(${JSON.stringify(split)})`)
      await until(() => ui('!!document.querySelector(".terminal-area-split #terminal-pull-action-tab-1 button")'), 'split main preview')
      const mainTerminal = () => ui(`(() => {
        const rect = document.querySelector('#terminal-pull-action-tab-1').closest('.session-pane').querySelector('.session-terminal').getBoundingClientRect();
        return [rect.top, rect.height];
      })()`)
      const beforeFocusChange = await mainTerminal()
      await ui(`window.showWorkspace(${JSON.stringify({ ...split, focusSide: true })})`)
      await until(() => ui('!!document.querySelector("#terminal-pull-action-tab-2 button")'), 'side chat preview')
      assert.deepEqual(await mainTerminal(), beforeFocusChange, 'focusing the side chat keeps the main terminal in place')

      // A change of activity must not move the pop-out controls or wrap the toolbar onto another line.
      window.setContentSize(550, 500)
      await ui('window.noPullAdapter = true; window.showWorkspace({ title: "Pop-out", popout: true, activity: "idle" })')
      await until(() => ui('!!document.querySelector(".session-window .terminal-pull-action")'), 'pop-out preview before measuring activity')
      let previousWidth = 0
      for (const fontSize of [12, 20]) {
        let baseline
        for (const [activity, label] of [['idle', 'Idle'], ['working', 'Working'], ['approval-needed', 'Needs approval'], [null, 'Unknown']]) {
          await ui(`window.showWorkspace(${JSON.stringify({ title: 'Pop-out', popout: true, activity })})`)
          await until(() => ui(`document.querySelector('.session-window-statuses [role="status"]')?.textContent === ${JSON.stringify(label)}`), label)
          const layout = await ui(`(() => {
            const header = document.querySelector('.session-window .session-pane-header');
            header.style.fontSize = '${fontSize}px';
            const status = header.querySelector('[role="status"]');
            const box = node => {
              const { x, y, width, height } = node.getBoundingClientRect();
              return [x, y, width, height];
            };
            return { status: box(status), header: box(header), buttons: Array.from(header.querySelectorAll('button'), box) };
          })()`)
          baseline ??= layout
          assert.deepEqual(layout, baseline, 'pop-out layout at ' + fontSize + 'px for ' + label)
        }
        assert.ok(baseline.status[2] > previousWidth, 'status width follows the toolbar font size')
        previousWidth = baseline.status[2]
      }

      // Keep the real React dialog, preload, modal focus handling and xterm. The pop-out has no link scanner.
      const { checkPullPicker } = await import('./terminal-pr-picker-check.mjs')
      await checkPullPicker({ window, ipcMain, ui, until, written, calls, artifacts })

      // Links the CLI broke over rows are joined without the adapter too.
      {
        const cols = Number(sizes.at(-1).split('x')[0])
        const url = 'https://example.com/' + 'segment-one/'.repeat(Math.ceil(cols / 12)) + 'page?query=1'
        const rows = [url.slice(0, cols - 9), url.slice(cols - 9)]
        window.webContents.send('desktop:tab-output', { tabId: 'tab-1', sequence: 100, data: '\u001bc' + ['', '', '', ...rows.map(row => ' │ ' + row)].join('\r\n') })
        await until(() => ui(`document.querySelector('.xterm-rows')?.textContent.includes(${JSON.stringify(rows[1])})`), 'broken link without the adapter')
        for (const row of rows) {
          calls.length = 0
          await clickLink(row)
          assert.deepEqual(calls, [{ type: 'url', text: url }], 'click without the adapter on ' + row)
        }
      }

      await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: true, checks: ['URL click', 'links a CLI broke over rows', 'neutral missing file notice', 'notice over the terminal without resizing it', 'dismiss notice', 'workspace rejection alert', 'real IPC error formatting', 'backtick path with spaces', 'path inside inline-code command', 'line and column passed on', 'Ctrl click reveals', 'OSC 8 relative file and web links', 'OSC 8 hover destination preview', 'right-click does not open embedded link', 'unsupported OSC 8 protocols ignored', 'rejected file:// OSC 8 preserves visible path fallback', 'success clears notice', 'pending feedback', 'stale rejection ignored', 'deactivation clears pending and completed notices', 'no unhandled rejections', 'React StrictMode cleanup', 'persistent aligned and draggable scrollback thumb', 'explicit keyboard PR preview and OSC 8 provenance', 'cancellation and focus restoration', 'stable pop-out toolbar across session activity and font sizes'] }, null, 2))
      console.log('PASS: Electron terminal links, feedback, and live and stopped scrollbars')
    } catch (error) {
      console.error(error)
      console.error(JSON.stringify({ mode, calls, notice: await notice() }))
      await writeFile(join(artifacts, 'failure.png'), (await window.webContents.capturePage()).toPNG())
      process.exitCode = 1
    } finally {
      window.destroy()
      app.exit(process.exitCode ?? 0)
    }
  }
}
