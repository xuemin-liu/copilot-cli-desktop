// The meeting strip in real Electron with the real ProjectDock, SessionWorkspace, xterm and styles; only the desktop API
// is a stand-in. The strip replaced stacked bars whose height changed with every reply, so the terminal kept getting a
// new size and the CLI kept repainting the screen. This counts the sizes the terminal sends while a meeting runs.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const artifacts = resolve('test-results/meeting-strip-resize')
const delay = ms => new Promise(resolveWait => setTimeout(resolveWait, ms))

if (!process.versions.electron) {
  const { build } = await import('esbuild')
  await mkdir(artifacts, { recursive: true })
  await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: false }))
  await build({
    stdin: { contents: `
      import { createRoot } from 'react-dom/client';
      import { useCallback, useState } from 'react';
      import { MeetingStrip } from './src/renderer/components/MeetingStrip';
      import { ProjectDock } from './src/renderer/components/ProjectDock';
      import { SessionWorkspace } from './src/renderer/components/SessionWorkspace';
      import './src/renderer/styles.css';
      import '@xterm/xterm/css/xterm.css';
      window.sizes = [];
      window.calls = [];
      window.failActions = false;
      window.heldHides = [];
      window.heldActions = [];
      const api = {
        getTabSnapshot: async () => ({ data: '', sequence: 0 }),
        onTabOutput: () => () => {},
        resizeTab: async (tabId, cols, rows) => { window.sizes.push({ tabId, cols, rows }); },
        writeTab: async () => ({}),
        meetingAction: async (...args) => {
          window.calls.push(['meeting', ...args]);
          if (window.holdActions) await new Promise((answer, refuse) => window.heldActions.push({ answer, refuse }));
          if (window.failActions) throw new Error('The meeting is no longer listed.');
        },
        tempReviewerAction: async (...args) => { window.calls.push(['run', ...args]); },
        hideStripItems: async (request) => {
          window.calls.push(['hide', request]);
          if (window.failHide) { await new Promise(wait => setTimeout(wait, 300)); throw new Error('Only a closed meeting can be removed from the strip.'); }
          if (window.holdHide) await new Promise((answer, refuse) => window.heldHides.push({ answer, refuse }));
        },
      };
      window.copilotDesktop = new Proxy(api, { get: (target, name) => target[name]
        ?? (String(name).startsWith('on') ? () => () => {} : () => new Promise(() => {})) });
      const tab = (id, extra = {}) => ({ id, title: id, status: 'running', processId: 1, remote: false, workspaceProfileId: 'p', ...extra });
      function Fixture() {
        const [state, setState] = useState({ meetings: [], groups: [], focusedPeekTabId: null, dockOpen: false, panelWidth: 420 });
        const [dock, setDock] = useState({ takeover: false, sessionColumn: null });
        const onLayout = useCallback(layout => setDock(previous => previous.takeover === layout.takeover && previous.sessionColumn === layout.sessionColumn ? previous : layout), []);
        window.setFixture = change => setState(current => ({ ...current, ...(typeof change === 'function' ? change(current) : change) }));
        window.dockState = () => ({ takeover: dock.takeover });
        return <div className="main-content" style={{ flex: 1, height: '100vh' }}>
          <MeetingStrip meetings={state.meetings} groups={state.groups} tabs={[tab('host'), tab('rev', { tempReviewer: { groupId: 'g1', hostTabId: 'host', seatId: 'claude', cli: 'claude', prLabel: 'Meeting K7QF', prNumber: null, repository: 'r', prUrl: null, meetingId: 'K7QF' } })]}
            activeTabId="host" focusedPeekTabId={state.focusedPeekTabId} peekHostTabId="host" peekTabId={null} activeProfileId="p"
            onPeek={() => {}} dock={dock} />
          <div className="tool-panel-workspace">
            <ProjectDock open={state.dockOpen} width={state.panelWidth} onWidthChange={panelWidth => setState(current => ({ ...current, panelWidth }))} onLayout={onLayout}
              panel={() => <div className="fake-browser" style={{ height: '100%', background: '#203040' }} />}>
              <SessionWorkspace tabs={[tab('host')]} activeTabId="host" canOpenTab onActivate={() => {}} onCreate={() => {}} onFork={() => {}}
                onClose={() => {}} onRestart={() => {}} onShowLog={() => {}} />
            </ProjectDock>
          </div>
        </div>;
      }
      createRoot(document.getElementById('root')).render(<Fixture />);
    `, resolveDir: process.cwd(), loader: 'tsx' },
    bundle: true, outfile: join(artifacts, 'fixture.js'), platform: 'browser', jsx: 'automatic',
  })
  await writeFile(join(artifacts, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="fixture.css"></head><body style="margin:0"><div id="root" style="display:flex;height:100vh"></div><script src="fixture.js"></script></body></html>')
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url)], { env, stdio: 'inherit', windowsHide: true })
  const timeout = setTimeout(() => child.kill(), 120_000)
  try {
    const code = await new Promise((resolveExit, reject) => { child.once('error', reject); child.once('exit', resolveExit) })
    assert.equal(code, 0, 'Electron meeting-strip resize check failed')
    assert.equal(JSON.parse(await readFile(join(artifacts, 'result.json'), 'utf8')).passed, true, 'Every check must finish before Electron exits')
  } finally { clearTimeout(timeout) }
} else {
  const { app, BrowserWindow } = await import('electron')
  app.setPath('userData', join(artifacts, 'user-data'))
  // A locked screen or a covered window must not stop the page from laying out (xterm sizes itself on a frame).
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.commandLine.appendSwitch('disable-renderer-backgrounding')
  void run().catch(error => { console.error(error); app.exit(1) })
  async function run() {
    await app.whenReady()
    const window = new BrowserWindow({ width: 1300, height: 700, show: false, webPreferences: { backgroundThrottling: false } })
    window.webContents.on('console-message', details => { if (details.level === 'error') console.error(details.message) })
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
    const settle = () => delay(350)
    const shot = async name => { await delay(150); await writeFile(join(artifacts, `${name}.png`), (await window.webContents.capturePage()).toPNG()) }
    // How many times the terminal's size actually changed since the last call: a repeat of the same size is not a change
    // (the PTY drops those), a new column or row count is what makes the CLI repaint.
    let last = null
    const sizeChanges = async () => {
      const sizes = await ui('window.sizes.splice(0)')
      let changes = 0
      for (const size of sizes) {
        const key = `${size.cols}x${size.rows}`
        if (last !== null && key !== last) changes++
        last = key
      }
      return changes
    }
    const strip = () => ui(`(() => {
      const element = document.querySelector('.meeting-strip');
      const details = document.querySelector('.meeting-strip-details');
      const column = document.querySelector('.project-dock-main')?.getBoundingClientRect();
      const box = details?.getBoundingClientRect();
      return {
        shown: Boolean(element), height: element ? Math.round(element.getBoundingClientRect().height) : 0,
        chips: [...document.querySelectorAll('.meeting-strip-chips .meeting-strip-chip')].map(chip => chip.textContent),
        history: document.querySelector('.meeting-strip-history')?.textContent ?? null,
        announced: document.querySelector('.meeting-strip [role="status"]')?.textContent ?? '',
        details: details ? { inflow: details.classList.contains('meeting-strip-details-inflow'), position: getComputedStyle(details).position,
          left: Math.round(box.left), right: Math.round(box.right), text: details.innerText } : null,
        column: column ? { left: Math.round(column.left), right: Math.round(column.right), width: Math.round(column.width) } : null,
        browserHeight: Math.round(document.querySelector('.fake-browser')?.getBoundingClientRect().height ?? 0),
      };
    })()`)
    const meeting = (id, extra = {}) => ({
      id, hostTabId: 'host', hostTitle: 'host', topic: 'plan', stage: 'reviewing', round: 1, maxRounds: 6, vote: false, discussing: false,
      participants: [
        { tabId: 'rev', title: 'reviewer one', role: 'security reviewer', replied: false },
        { tabId: 'guest:0123456789abcdef', title: 'Claude Code (guest)', role: null, replied: false, guest: { lastSeenAt: Date.now(), waiting: true, holding: false, reviewPending: false } },
      ],
      waitingFor: ['rev', 'guest:0123456789abcdef'], pauseReason: null, outcome: null, folder: 'C:\\\\m\\\\' + id, cost: { aiCredits: 0.5, premiumRequests: 0 }, ...extra,
    })
    const run = (id, extra = {}) => ({
      id, hostTabId: 'host', profileId: 'p', repository: 'r', prLabel: 'Meeting K7QF', prNumber: null, prUrl: null, round: 0, head: 'a'.repeat(40), base: '',
      stage: 'active', outcome: null, notice: null, meetingId: 'K7QF',
      seats: [{ id: 'claude', label: 'Claude Code', cli: 'claude', tabId: 'rev', verdict: 'reviewing', checkedOut: null, needsAttention: false, error: null, keptCheckoutPath: null }],
      ...extra,
    })
    const set = async change => { await ui(`window.setFixture(${JSON.stringify(change)})`); await settle() }
    const done = []
    try {
      window.show()
      window.focus()
      await window.loadFile(join(artifacts, 'index.html'))
      await until(() => ui('document.querySelectorAll(".xterm").length === 1'), 'terminal')
      await until(() => ui('window.sizes.length > 0'), 'the terminal\'s first size')
      await settle()
      await sizeChanges()
      assert.equal((await strip()).shown, false, 'no meeting: no strip, no row taken')

      // 1. A meeting starts: the strip appears once, at its fixed height.
      await set({ meetings: [meeting('K7QF')], groups: [run('g1')] })
      const first = await strip()
      assert.equal(first.shown, true)
      assert.equal(first.height, 30)
      assert.equal(await sizeChanges(), 1, 'the strip appearing is the one resize')
      done.push('the strip appears once')

      const quiet = meeting('K7QF')
      const reviewer = quiet.participants[1]
      reviewer.title = 'W'.repeat(40) + ' (guest)'
      reviewer.guest.waiting = false
      reviewer.guest.lastSeenAt -= 10 * 60_000
      await set({ meetings: [quiet] })
      assert.match((await strip()).chips.join(' '), /W+… quiet/)
      assert.ok(await ui(`(() => {
        const chip = document.querySelector('.meeting-strip-chips .meeting-strip-chip')
        const name = chip.querySelector('.meeting-strip-chip-name')
        const reason = chip.querySelector('.meeting-strip-chip-reason')
        const range = document.createRange()
        range.setStart(name.firstChild, 0)
        range.setEnd(name.firstChild, 'Meeting K7QF'.length)
        return range.getBoundingClientRect().right <= name.getBoundingClientRect().right
          && reason.getBoundingClientRect().right <= chip.getBoundingClientRect().right
      })()`), 'the meeting ID and quiet warning both fit')
      done.push('a long quiet name leaves the meeting ID and warning visible')

      // 2. A meeting runs: replies, cost, seats and notes change; the terminal keeps its size.
      const replies = [
        { ...meeting('K7QF'), participants: meeting('K7QF').participants.map((p, i) => ({ ...p, replied: i === 0 })), waitingFor: ['guest:0123456789abcdef'], cost: { aiCredits: 3.75, premiumRequests: 2 } },
        { ...meeting('K7QF'), stage: 'host', waitingFor: [], cost: { aiCredits: 12.5, premiumRequests: 4 }, undelivered: [{ tabId: 'rev', reason: 'Its prompt box may hold text.', since: 1, hasAnswer: true }] },
        { ...meeting('K7QF'), round: 2, discussing: true, participants: [...meeting('K7QF').participants, { tabId: 'guest:fedcba9876543210', title: 'Codex (guest) with a long name for wrapping', role: 'performance reviewer', replied: false }] },
        { ...meeting('K7QF'), stage: 'paused', pauseReason: 'round-limit', round: 6 },
      ]
      const seats = [
        run('g1', { seats: [{ ...run('g1').seats[0], verdict: 'starting' }] }),
        run('g1', { seats: [{ ...run('g1').seats[0], verdict: 'failed', needsAttention: true, error: 'Codex exited unexpectedly with a long message that would wrap a line' }], notice: 'One seat failed.' }),
        run('g1'),
      ]
      for (let index = 0; index < replies.length; index++) await set({ meetings: [replies[index]], groups: [seats[index % seats.length]] })
      assert.equal(await sizeChanges(), 0, 'nothing a meeting does while it runs resizes the terminal')
      assert.match((await strip()).chips.join(' '), /paused/, 'what needs the person is on the chip')
      await shot('01-running')
      done.push('replies, seats and notes leave the terminal alone')

      // 3. Details open over the terminal, inside the session column, and close with Escape.
      await set({ meetings: [meeting('K7QF')], groups: [run('g1')], dockOpen: true, panelWidth: 420 })
      await sizeChanges() // the dock opening is its own resize
      await ui(`(chip => { chip.focus(); chip.click() })(document.querySelector('.meeting-strip-chips .meeting-strip-chip'))`)
      const open = await until(async () => (await strip()).details, 'details open')
      assert.equal(open.position, 'fixed', 'an overlay, not part of the layout')
      const opened = await strip()
      assert.ok(opened.details.right <= opened.column.right, `details stay inside the session column (${opened.details.right} <= ${opened.column.right})`)
      assert.match(opened.details.text, /Stop meeting/)
      assert.match(opened.details.text, /Stop reviewers/)
      assert.equal(await ui(`document.querySelector('.meeting-strip-details').contains(document.activeElement)`), true, 'opening moves the keyboard into the details')
      await shot('02-details')
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      await until(async () => !(await strip()).details, 'Escape closes the details')
      await settle()
      assert.equal(await sizeChanges(), 0, 'opening and closing details does not resize the terminal')
      done.push('details overlay the terminal inside the session column')

      // 4. A splitter drag with details open re-clamps them to the narrower column.
      await ui(`(chip => { chip.focus(); chip.click() })(document.querySelector('.meeting-strip-chips .meeting-strip-chip'))`)
      await until(async () => (await strip()).details, 'details open again')
      await set({ panelWidth: 700 })
      const clamped = await strip()
      assert.ok(clamped.details && clamped.details.right <= clamped.column.right, 'details follow the column after a splitter drag')
      await ui(`(chip => { chip.focus(); chip.click() })(document.querySelector('.meeting-strip-chips .meeting-strip-chip'))`)
      await until(async () => !(await strip()).details, 'chip closes its details')
      await set({ panelWidth: 420 })
      await sizeChanges()
      done.push('a splitter drag re-clamps the details')

      // 5. A failed action is told inside the details and on the chip, never as a row above the terminal.
      await ui('window.failActions = true')
      await ui(`(chip => { chip.focus(); chip.click() })(document.querySelector('.meeting-strip-chips .meeting-strip-chip'))`)
      await until(async () => (await strip()).details, 'details open for the failing action')
      await ui(`[...document.querySelectorAll('.meeting-strip-details button')].find(button => button.textContent === 'Transcript').click()`)
      await until(async () => /no longer listed/.test((await strip()).details?.text ?? ''), 'the error shows in the details')
      await settle()
      assert.match((await strip()).chips.join(' '), /action failed/)
      assert.equal(await sizeChanges(), 0, 'a failed action does not resize the terminal')
      await ui(`document.querySelector('.meeting-strip-error button').click()`)
      await until(async () => !/action failed/.test((await strip()).chips.join(' ')), 'dismissing the error clears it from the chip')
      // On a chip that already needs the person (paused), the failure is still what the chip says until it is dismissed.
      await set({ meetings: [meeting('K7QF', { stage: 'paused', pauseReason: 'round-limit', round: 6 })] })
      await ui(`[...document.querySelectorAll('.meeting-strip-details button')].find(button => button.textContent === 'Allow 3 more rounds').click()`)
      await until(async () => /no longer listed/.test((await strip()).details?.text ?? ''), 'the paused meeting\'s error shows in the details')
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      await until(async () => !(await strip()).details, 'closed')
      assert.match((await strip()).chips.join(' '), /action failed/, 'the paused chip says the action failed')
      await ui('window.failActions = false')
      await ui(`(chip => { chip.focus(); chip.click() })(document.querySelector('.meeting-strip-chips .meeting-strip-chip'))`)
      await until(async () => (await strip()).details, 'reopened')
      await ui(`document.querySelector('.meeting-strip-error button').click()`)
      await until(async () => /paused/.test((await strip()).chips.join(' ')), 'dismissed: the chip says paused again')
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      await until(async () => !(await strip()).details, 'closed')
      await set({ meetings: [meeting('K7QF')] })
      assert.equal(await sizeChanges(), 0, 'none of it resizes the terminal')
      done.push('a failed action stays inside the strip')

      // 6. A peeked reviewer gets focus, and everything expires: the strip stays, empty, at its height.
      await set({ focusedPeekTabId: 'rev' })
      await set({ focusedPeekTabId: null })
      await set({ meetings: [], groups: [] })
      const expired = await strip()
      assert.equal(expired.shown, true, 'expiry does not take the strip away while the person may be typing')
      assert.equal(expired.height, 30)
      assert.equal(await sizeChanges(), 0, 'peek focus and expiry do not resize the terminal')
      done.push('peek focus and expiry leave the terminal alone')

      // 7. Narrow window, many meetings: chips that do not fit go behind +N, which carries the attention mark.
      window.setSize(900, 700)
      await set({ dockOpen: false })
      await sizeChanges() // the window and the dock are their own resizes
      await set({ meetings: ['AAAA', 'BBBB', 'CCCC', 'DDDD', 'EEEE', 'FFFF'].map((id, index) => meeting(id, index === 5 ? { stage: 'paused', pauseReason: 'round-limit' } : {})), groups: [] })
      const narrow = await strip()
      assert.match(narrow.chips.join(' '), /paused/, 'the chip needing attention is shown first')
      assert.ok(narrow.chips.some(chip => chip.startsWith('+')), `chips that do not fit go behind +N: ${narrow.chips.join(' | ')}`)
      assert.equal(narrow.height, 30)
      assert.equal(await sizeChanges(), 0, 'more meetings than fit do not resize the terminal')
      await shot('03-narrow')
      // +N lists the rest; choosing one replaces the list under the focused button, and the keyboard stays in the details.
      await ui(`(chip => { chip.focus(); chip.click() })([...document.querySelectorAll('.meeting-strip-chips .meeting-strip-chip')].find(chip => chip.textContent.startsWith('+')))`)
      await until(async () => (await strip()).details, 'the +N list open')
      await ui(`document.querySelector('.meeting-strip-details .meeting-strip-chip').click()`)
      await until(async () => /Stop meeting/.test((await strip()).details?.text ?? ''), 'the chosen meeting\'s details')
      assert.equal(await ui(`document.querySelector('.meeting-strip-details').contains(document.activeElement)`), true, 'focus is not left on the page body')
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      await until(async () => !(await strip()).details, 'Escape closes details opened from +N')
      assert.equal(await ui(`document.activeElement?.textContent?.startsWith('+') ?? false`), true, 'focus goes back to +N')
      // An open item that moves into +N while its details are open: Esc gives focus to +N, where it now is.
      await ui(`(chip => { chip.focus(); chip.click() })([...document.querySelectorAll('.meeting-strip-chips .meeting-strip-chip')].find(chip => chip.textContent.includes('AAAA')))`)
      await until(async () => /Meeting AAAA/.test((await strip()).details?.text ?? ''), 'AAAA open')
      const paused = { stage: 'paused', pauseReason: 'round-limit' }
      await set({ meetings: ['AAAA', 'BBBB', 'CCCC', 'DDDD', 'EEEE', 'FFFF'].map(id => meeting(id, id === 'AAAA' ? {} : paused)) })
      assert.ok(!(await strip()).chips.some(chip => chip.includes('AAAA')), 'AAAA moved into +N')
      assert.match((await strip()).details?.text ?? '', /Meeting AAAA/, 'its details stay open')
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      await until(async () => !(await strip()).details, 'Escape closes them')
      assert.equal(await ui(`document.activeElement?.textContent?.startsWith('+') ?? false`), true, 'focus goes to +N, where the item now is')
      done.push('narrow window: +N, height unchanged, keyboard follows the chosen item')

      // 8. Takeover: the tools panel fills a narrow window. Details show in flow under the strip and the browser keeps a
      // non-zero viewport; flipping back to side by side closes them. Compared with the same flip with details closed.
      const flip = async withDetails => {
        // Both flips start from the same layout, so only the details can make a difference.
        window.setSize(1300, 700)
        await set({ dockOpen: false })
        await sizeChanges()
        await set({ dockOpen: true, panelWidth: 420 })
        window.setSize(780, 700)
        await settle()
        assert.equal(await ui('window.dockState().takeover'), true, 'the panel took over the narrow window')
        if (withDetails) {
          await ui(`(chip => { chip.focus(); chip.click() })(document.querySelector('.meeting-strip-chips .meeting-strip-chip'))`)
          const takeover = await until(async () => (await strip()).details, 'details in takeover')
          assert.equal(takeover.inflow, true, 'in takeover the details are in flow, not over the browser view')
          assert.ok((await strip()).browserHeight > 0, 'the browser keeps a non-zero viewport, so its bounds never become null')
          await shot('04-takeover-details')
        }
        window.setSize(1300, 700)
        await settle()
        if (withDetails) assert.equal((await strip()).details, null, 'a flip back to side by side closes the details')
        await set({ dockOpen: false })
        return sizeChanges()
      }
      const closedFlip = await flip(false)
      const openFlip = await flip(true)
      assert.equal(openFlip, closedFlip, `details add no resizes to a takeover flip (${openFlip} vs ${closedFlip})`)
      done.push('takeover: in-flow details, no extra resizes')

      // 9. A click in the docked browser lands in its own native view, not in this page: the details still close.
      await set({ dockOpen: false, meetings: [meeting('K7QF')], groups: [] })
      await ui(`(chip => { chip.focus(); chip.click() })(document.querySelector('.meeting-strip-chips .meeting-strip-chip'))`)
      await until(async () => (await strip()).details, 'details open before the browser click')
      const { WebContentsView } = await import('electron')
      const browserView = new WebContentsView()
      window.contentView.addChildView(browserView)
      browserView.setBounds({ x: 900, y: 100, width: 300, height: 300 })
      await browserView.webContents.loadURL('data:text/html,<button>page</button>')
      browserView.webContents.focus()
      await until(async () => !(await strip()).details, 'focus moving to the browser view closes the details')
      window.contentView.removeChildView(browserView)
      browserView.webContents.close()
      window.webContents.focus()
      done.push('a click in the docked browser closes the details')

      // 10. Clearing the history releases the strip at once: the one resize the person chose.
      const ended = id => meeting(id, { stage: 'closed', outcome: 'agreed' })
      await set({ meetings: [ended('ZZZZ'), ended('YYYY')], groups: [] })
      await sizeChanges()
      await ui(`(chip => { chip.focus(); chip.click() })(document.querySelector('.meeting-strip-history'))`)
      await until(async () => (await strip()).details, 'history open')
      // Removing one of two: its button goes away under the keyboard, which stays in the details.
      await ui(`(button => { button.focus(); button.click() })(document.querySelector('.meeting-strip-details [aria-label="Remove Meeting YYYY from the strip"]'))`)
      await set({ meetings: [ended('ZZZZ')] })
      assert.equal(await ui(`document.querySelector('.meeting-strip-details')?.contains(document.activeElement) ?? false`), true, 'focus stays in the details when its button goes')
      // A refused removal of the last item keeps the strip, the details and the terminal's size, and says why there.
      await sizeChanges()
      await ui('window.failHide = true')
      await ui(`document.querySelector('.meeting-strip-details [aria-label="Remove Meeting ZZZZ from the strip"]').click()`)
      await until(async () => /Only a closed meeting/.test((await strip()).details?.text ?? ''), 'the refusal shown in the details')
      assert.equal((await strip()).shown, true, 'the strip stays while the removal is refused')
      await settle()
      assert.equal(await sizeChanges(), 0, 'a refused removal does not resize the terminal')
      await ui('window.failHide = false')
      await ui(`document.querySelector('.meeting-strip-details [aria-label="Remove Meeting ZZZZ from the strip"]').click()`)
      await until(async () => !(await strip()).shown, 'the strip goes when its last item is removed')
      assert.deepEqual((await ui('window.calls.filter(call => call[0] === "hide").map(call => call[1])')), [{ meetings: ['YYYY'], groups: [] }, { meetings: ['ZZZZ'], groups: [] }, { meetings: ['ZZZZ'], groups: [] }])
      await settle()
      assert.equal(await sizeChanges(), 1, 'removing the last item is the one resize the person chose')
      done.push('clearing the last item releases the strip')

      // 11. After that clear, a later run on the same tab shows the strip once, and its expiry keeps it.
      await set({ meetings: [], groups: [run('g2', { meetingId: undefined, prLabel: 'PR #7', prNumber: 7 })] })
      assert.equal(await sizeChanges(), 1, 'the new run shows the strip: one resize')
      await set({ groups: [] })
      assert.equal((await strip()).shown, true, 'an expiry after an earlier clear keeps the strip')
      assert.equal(await sizeChanges(), 0, 'and does not resize the terminal')
      done.push('an earlier clear does not make a later expiry resize')

      // 12. A finished run keeps its seats and the reason it stopped reachable from history.
      const stopped = run('g3', { meetingId: undefined, prLabel: 'PR #9', prNumber: 9, stage: 'ended', outcome: 'stopped', endedAt: Date.now(),
        notice: 'Could not prepare the checkout: the base commit is missing.',
        seats: [{ ...run('g3').seats[0], verdict: 'failed', error: 'checkout failed' }] })
      await set({ meetings: [], groups: [stopped] })
      await ui(`(chip => { chip.focus(); chip.click() })(document.querySelector('.meeting-strip-history'))`)
      await until(async () => (await strip()).details, 'history open')
      await ui(`document.querySelector('.meeting-strip-details [aria-label="Details of PR #9"]').click()`)
      const runDetails = await until(async () => { const text = (await strip()).details?.text ?? ''; return /base commit is missing/.test(text) ? text : null }, 'the run\'s details from history')
      assert.match(runDetails, /Claude Code/, 'its seats are listed')
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      await until(async () => !(await strip()).details, 'closed')
      done.push('a finished run\'s seats and stop reason open from history')

      // 13. Two removals in a row, both answered before the list catches up: together they clear the strip.
      const ended2 = id => meeting(id, { stage: 'closed', outcome: 'agreed' })
      await set({ meetings: [ended2('XXXX'), ended2('WWWW')], groups: [] })
      await sizeChanges()
      await ui('window.holdHide = true')
      await ui(`document.querySelector('.meeting-strip-history').click()`)
      await until(async () => (await strip()).details, 'history open for two removals')
      await ui(`document.querySelector('.meeting-strip-details [aria-label="Remove Meeting XXXX from the strip"]').click()`)
      await ui(`document.querySelector('.meeting-strip-details [aria-label="Remove Meeting WWWW from the strip"]').click()`)
      await until(() => ui('window.heldHides.length === 2'), 'both removals asked for')
      await ui('window.holdHide = false; window.heldHides.splice(0).forEach(held => held.answer())')
      await settle()
      await set({ meetings: [ended2('WWWW')] })
      await set({ meetings: [] })
      assert.equal((await strip()).shown, false, 'no empty strip is left behind')
      assert.equal(await sizeChanges(), 1, 'the person\'s clear is the one resize')
      done.push('two removals in a row clear the strip')

      // 14. The same, with the first refused before the second succeeds (replies come in order): the refused item and
      // its error stay, and so does the terminal's size.
      await set({ meetings: [ended2('VVVV'), ended2('UUUU')], groups: [] })
      await ui(`(chip => { chip.focus(); chip.click() })(document.querySelector('.meeting-strip-history'))`)
      await until(async () => (await strip()).details, 'history open for a refused and a successful removal')
      await sizeChanges()
      await ui('window.holdHide = true')
      await ui(`document.querySelector('.meeting-strip-details [aria-label="Remove Meeting VVVV from the strip"]').click()`)
      await ui(`document.querySelector('.meeting-strip-details [aria-label="Remove Meeting UUUU from the strip"]').click()`)
      await until(() => ui('window.heldHides.length === 2'), 'both removals asked for')
      await ui(`window.holdHide = false; (([first, second]) => { first.refuse(new Error('Meeting VVVV is no longer listed.')); setTimeout(() => second.answer(), 50) })(window.heldHides.splice(0))`)
      await settle()
      await set({ meetings: [ended2('VVVV')] })
      const refused = await strip()
      assert.equal(refused.shown, true, 'the strip stays with the refused item in it')
      assert.match(refused.details?.text ?? '', /no longer listed/, 'the refusal is shown where the person clicked')
      assert.equal(await sizeChanges(), 0, 'and the terminal keeps its size')
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      done.push('a refused removal next to a successful one keeps the strip and the error')
      await until(async () => !(await strip()).details, 'closed')

      // 15. A failure that arrives after its details closed is still told: on the chip, and in the live region. One on a
      // finished entry opened from history shows on the history chip and flags its row.
      await set({ meetings: [meeting('K7QF', { stage: 'paused', pauseReason: 'round-limit', round: 6 })], groups: [] })
      await settle()
      await sizeChanges()
      assert.match((await strip()).announced, /K7QF: paused/)
      assert.equal((await strip()).history, null, 'the history (and the refusal kept with it in 14) is gone')
      await ui(`(chip => { chip.focus(); chip.click() })(document.querySelector('.meeting-strip-chips .meeting-strip-chip'))`)
      await until(async () => (await strip()).details, 'paused meeting open')
      await ui('window.holdActions = true')
      await ui(`[...document.querySelectorAll('.meeting-strip-details button')].find(button => button.textContent === 'Allow 3 more rounds').click()`)
      await until(() => ui('window.heldActions.length === 1'), 'the action is asked for')
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      await until(async () => !(await strip()).details, 'closed before the reply')
      await ui(`window.holdActions = false; window.heldActions.splice(0)[0].refuse(new Error('The meeting is no longer listed.'))`)
      await until(async () => /K7QF: action failed/.test((await strip()).announced), 'the late failure is announced')
      assert.match((await strip()).chips.join(' '), /action failed/)

      await set({ meetings: [meeting('TTTT', { stage: 'closed', outcome: 'agreed' }), meeting('K7QF', { stage: 'paused', pauseReason: 'round-limit', round: 6 })] })
      assert.equal((await strip()).history, '1 ended', 'an earlier refusal does not come back with a new history')
      await set({ meetings: [meeting('K7QF', { stage: 'closed', outcome: 'agreed' }), meeting('TTTT', { stage: 'closed', outcome: 'agreed' })] })
      await until(async () => /action failed/.test((await strip()).history ?? ''), 'the ended meeting\'s failure shows on the history chip')
      await ui(`(chip => { chip.focus(); chip.click() })(document.querySelector('.meeting-strip-history'))`)
      await until(async () => (await strip()).details, 'history open')
      const rows = await ui(`[...document.querySelectorAll('.meeting-strip-history-list li')].map(row => row.innerText)`)
      assert.deepEqual(rows.map(row => /action failed/.test(row)), rows.map(row => /K7QF/.test(row)), 'only the failed entry is flagged')
      await ui(`document.querySelector('.meeting-strip-details [aria-label="Details of Meeting K7QF"]').click()`)
      await until(async () => /no longer listed/.test((await strip()).details?.text ?? ''), 'its details hold the error')
      await ui(`document.querySelector('.meeting-strip-error button').click()`)
      await until(async () => !/action failed/.test((await strip()).history ?? '') && !/action failed/.test((await strip()).announced), 'dismissed everywhere')
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      await until(async () => !(await strip()).details, 'closed')

      // A row's own control (Transcript on TTTT) refused after History closed: kept with that entry, flagged on its row.
      await ui(`(chip => { chip.focus(); chip.click() })(document.querySelector('.meeting-strip-history'))`)
      await until(async () => (await strip()).details, 'history open again')
      await ui('window.holdActions = true; window.failActions = false')
      await ui(`[...document.querySelectorAll('.meeting-strip-history-list li')].find(row => /TTTT/.test(row.innerText)).querySelector('button:not([aria-label])').click()`)
      await until(() => ui('window.heldActions.length === 1'), 'the transcript is asked for')
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      await until(async () => !(await strip()).details, 'closed before the reply')
      await ui(`window.holdActions = false; window.heldActions.splice(0)[0].refuse(new Error('The transcript could not be opened.'))`)
      await until(async () => /TTTT: action failed/.test((await strip()).announced), 'the row\'s failure is announced')
      assert.match((await strip()).history ?? '', /action failed/)
      await ui(`(chip => { chip.focus(); chip.click() })(document.querySelector('.meeting-strip-history'))`)
      await until(async () => (await strip()).details, 'history reopened')
      const rowsNow = await ui(`[...document.querySelectorAll('.meeting-strip-history-list li')].map(row => row.innerText)`)
      assert.deepEqual(rowsNow.map(row => /could not be opened/.test(row)), rowsNow.map(row => /TTTT/.test(row)), 'the error is on TTTT\'s row only')
      await ui(`document.querySelector('.meeting-strip-history-list .meeting-strip-error button').click()`)
      await until(async () => !/action failed/.test((await strip()).history ?? '') && !(await strip()).announced, 'dismissed on its row')
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      await until(async () => !(await strip()).details, 'closed')

      // An entry out of view for a while (a peek that lost focus) keeps its undismissed error.
      const peeked = meeting('PPPP', { hostTabId: 'other', stage: 'paused', pauseReason: 'round-limit', round: 6,
        participants: [{ tabId: 'peeked', title: 'peeked reviewer', role: null, replied: false }], waitingFor: [] })
      await set({ meetings: [peeked], focusedPeekTabId: 'peeked' })
      await ui(`(chip => { chip.focus(); chip.click() })(document.querySelector('.meeting-strip-chips .meeting-strip-chip'))`)
      await until(async () => (await strip()).details, 'the peeked meeting open')
      await ui('window.failActions = true')
      await ui(`[...document.querySelectorAll('.meeting-strip-details button')].find(button => button.textContent === 'Allow 3 more rounds').click()`)
      await until(async () => /no longer listed/.test((await strip()).details?.text ?? ''), 'the peeked meeting\'s error')
      await ui('window.failActions = false')
      await set({ focusedPeekTabId: null })
      assert.deepEqual((await strip()).chips, [], 'out of view')
      await set({ focusedPeekTabId: 'peeked' })
      assert.match((await strip()).chips.join(' '), /action failed/, 'back in view, the error is still there')
      await ui(`(chip => { chip.focus(); chip.click() })(document.querySelector('.meeting-strip-chips .meeting-strip-chip'))`)
      await until(async () => /no longer listed/.test((await strip()).details?.text ?? ''), 'and in its details')
      await ui(`document.querySelector('.meeting-strip-error button').click()`)
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      await until(async () => !(await strip()).details, 'closed')
      await set({ meetings: [], focusedPeekTabId: null })

      // A refused "Clear all", answered after History closed, is announced; it is told only with the history it was
      // about (here a peeked session's), not on another one, and it goes with those entries, not onto a later history.
      const elsewhere = id => meeting(id, { hostTabId: 'other', stage: 'closed', outcome: 'agreed',
        participants: [{ tabId: 'peeked', title: 'peeked reviewer', role: null, replied: false }], waitingFor: [] })
      await set({ meetings: [elsewhere('CCC1'), elsewhere('CCC2')], focusedPeekTabId: 'peeked' })
      await ui(`(chip => { chip.focus(); chip.click() })(document.querySelector('.meeting-strip-history'))`)
      await until(async () => (await strip()).details, 'history open for Clear all')
      await ui('window.holdHide = true')
      await ui(`[...document.querySelectorAll('.meeting-strip-details button')].find(button => button.textContent === 'Clear all').click()`)
      await until(() => ui('window.heldHides.length === 1'), 'Clear all asked for')
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      await until(async () => !(await strip()).details, 'closed before the reply')
      await ui(`window.holdHide = false; window.heldHides.splice(0)[0].refuse(new Error('Only a closed meeting can be removed from the strip.'))`)
      await until(async () => /Clearing the finished list failed/.test((await strip()).announced), 'the late refusal is announced')
      assert.match((await strip()).history ?? '', /action failed/)
      const here = id => meeting(id, { stage: 'closed', outcome: 'agreed' })
      await set({ meetings: [elsewhere('CCC1'), elsewhere('CCC2'), here('CCC3'), here('CCC5')], focusedPeekTabId: null })
      assert.equal((await strip()).history, '2 ended', 'another history does not show it')
      assert.equal((await strip()).announced, '')
      // A Clear all on this other history, still on its way, neither clears nor replaces the first one's refusal.
      await ui(`(chip => { chip.focus(); chip.click() })(document.querySelector('.meeting-strip-history'))`)
      await until(async () => (await strip()).details, 'the other history open')
      await ui('window.holdHide = true')
      await ui(`[...document.querySelectorAll('.meeting-strip-details button')].find(button => button.textContent === 'Clear all').click()`)
      await until(() => ui('window.heldHides.length === 1'), 'the other Clear all asked for')
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
      await until(async () => !(await strip()).details, 'closed')
      await set({ focusedPeekTabId: 'peeked' })
      assert.match((await strip()).history ?? '', /action failed/, 'back with its own history, it is still there')
      assert.match((await strip()).announced, /Clearing the finished list failed/)
      await ui(`window.holdHide = false; window.heldHides.splice(0)[0].answer()`)
      await settle()
      assert.match((await strip()).history ?? '', /action failed/, 'and the other one succeeding leaves it too')
      await set({ meetings: [here('CCC3')], focusedPeekTabId: null })
      await set({ meetings: [meeting('CCC3', { stage: 'closed', outcome: 'agreed' }), elsewhere('CCC4')], focusedPeekTabId: 'peeked' })
      assert.equal((await strip()).history, '2 ended', 'once its entries are gone, it does not come back on a later history')
      await set({ meetings: [], focusedPeekTabId: null })

      // A second refusal sharing an entry with an undismissed one, answered after History closed, is announced too.
      const refuseClearAll = async (label) => {
        await ui(`(chip => { chip.focus(); chip.click() })(document.querySelector('.meeting-strip-history'))`)
        await until(async () => (await strip()).details, `history open: ${label}`)
        await ui('window.holdHide = true')
        await ui(`[...document.querySelectorAll('.meeting-strip-details button')].find(button => button.textContent === 'Clear all').click()`)
        await until(() => ui('window.heldHides.length === 1'), `Clear all asked for: ${label}`)
        window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' })
        window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
        await until(async () => !(await strip()).details, `closed: ${label}`)
        await ui(`window.holdHide = false; window.heldHides.splice(0)[0].refuse(new Error('Only a closed meeting can be removed from the strip.'))`)
      }
      await set({ meetings: [here('DDD1'), here('DDD2')] })
      await refuseClearAll('first')
      await until(async () => (await strip()).announced === 'Clearing the finished list failed.', 'the first refusal announced')
      await set({ meetings: [here('DDD1'), here('DDD3')] })
      await refuseClearAll('second, sharing DDD1')
      await until(async () => /failed 2 times/.test((await strip()).announced), 'the second refusal changes the announcement')
      assert.match(await ui(`document.querySelector('.meeting-strip-history').getAttribute('aria-label')`), /2 actions failed/)
      await set({ meetings: [] })
      assert.equal(await sizeChanges(), 0, 'none of it resizes the terminal')
      done.push('a failure after the details close is told: on its chip, its history row and the live region, kept while out of view')

      await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: true, done }, null, 2))
      console.log(`[meeting-strip] ${done.length} checks passed:\n- ${done.join('\n- ')}`)
      app.exit(0)
    } catch (error) {
      console.error(error)
      await shot('failure').catch(() => {})
      await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: false, done, error: String(error?.stack ?? error) }, null, 2))
      app.exit(1)
    }
  }
}
