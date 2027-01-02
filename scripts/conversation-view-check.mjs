// Use the actual session toolbar, xterm, lazy Markdown bundle and CSS. The
// only simulated boundaries are the desktop bridge, CLI output and histories.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const dir = resolve('test-results/conversation-view')
const result = join(dir, 'result.json')
if (!process.versions.electron) {
  const { build } = await import('esbuild')
  await mkdir(dir, { recursive: true })
  await writeFile(result, '{"passed":false}')
  await copyFile('dist/src/renderer/viewer-text.js', join(dir, 'viewer-text.js'))
  await build({
    stdin: { contents: `
      import { createRoot } from 'react-dom/client'
      import { useState } from 'react'
      import { SessionWorkspace } from './src/renderer/components/SessionWorkspace'
      import './src/renderer/styles.css'
      import '@xterm/xterm/css/xterm.css'
      const listeners = new Set()
      let sequence = 0
      window.output = data => listeners.forEach(send => send({ tabId: 'one', data, sequence: ++sequence }))
      window.writes = []
      window.editReads = []
      window.proposal = null
      window.links = []
      window.sizes = []
      const api = {
        getTabSnapshot: async () => ({ data: '', sequence: 0 }),
        onTabOutput: callback => { listeners.add(callback); return () => listeners.delete(callback) },
        writeTab: async (_, data) => { writes.push(data); return {} },
        resizeTab: async (_, cols, rows) => { sizes.push([cols, rows]) },
        openExternalUrl: async href => { links.push(href) },
        readConversation: async () => window.historyView,
        readPendingEdit: async id => { editReads.push(id); return window.proposal },
        setConversationOnly: async (_, enabled) => change({ conversationOnly: enabled }),
      }
      window.copilotDesktop = new Proxy(api, { get: (target, key) => target[key]
        ?? (String(key).startsWith('on') ? () => () => {} : () => new Promise(() => {})) })
      function Fixture() {
        const [tab, setTab] = useState({ id: 'one', title: 'Explain a change', status: 'running', remote: false,
          processId: 42, lastSessionId: 'first', workspaceProfileId: 'test' })
        window.change = info => setTab(before => ({ ...before, ...info }))
        return <SessionWorkspace tabs={[tab]} activeTabId="one" canOpenTab poppedOutTabIds={[]}
          onActivate={() => {}} onCreate={() => {}} onFork={() => {}} onClose={() => {}} onRestart={() => {}} onShowLog={() => {}} />
      }
      createRoot(document.getElementById('root')).render(<Fixture />)
    `, loader: 'tsx', resolveDir: process.cwd() },
    bundle: true, outfile: join(dir, 'fixture.js'), platform: 'browser', jsx: 'automatic',
  })
  await writeFile(join(dir, 'index.html'), '<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="fixture.css"><div id="root" style="display:flex;height:100vh"></div><script src="fixture.js"></script>')
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url)], { env, stdio: 'inherit', windowsHide: true })
  const timeout = setTimeout(() => child.kill(), 60_000)
  try {
    const code = await new Promise((done, fail) => { child.once('error', fail); child.once('exit', done) })
    assert.equal(code, 0)
    assert.equal(JSON.parse(await readFile(result, 'utf8')).passed, true)
  } finally { clearTimeout(timeout) }
} else {
  const { app, BrowserWindow } = await import('electron')
  app.setPath('userData', join(dir, 'user-data'))
  void run().catch(error => { console.error(error); app.exit(1) })

  async function run() {
    await app.whenReady()
    const window = new BrowserWindow({ width: 1024, height: 780, show: false, webPreferences: { offscreen: true, backgroundThrottling: false } })
    const web = window.webContents
    const ui = code => web.executeJavaScript(code)
    const resources = []
    web.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (request, done) => {
      resources.push(request.url)
      done({ cancel: true })
    })
    web.on('console-message', details => { if (details.level === 'error') console.error(details.message) })
    const until = async expression => {
      for (let i = 0; i < 100; i++) {
        if (await ui('Boolean(' + expression + ')')) return
        await delay(50)
      }
      throw new Error('Timed out waiting for ' + expression)
    }
    const shot = async name => {
      web.invalidate()
      await delay(250)
      await writeFile(join(dir, name + '.png'), (await web.capturePage()).toPNG())
    }
    const toggle = () => ui("document.querySelector('.conversation-toggle').click()")
    const shown = "document.querySelector('.conversation-reader')"
    const turn = { prompts: ['Explain the change.\nInclude a code sample.'], state: 'complete', updates: [],
      answer: 'Use **one** call. See [the guide](https://example.com/guide).\n\n~~~js\n  const value = await read()\n~~~' }
    const waiting = { prompts: ['Check this too', 'Are you done?', 'What is left?'], state: 'pending', answer: null,
      updates: [{ after: 1, text: 'Starting with the **reader**.' }, { after: 2, text: 'No. CI is still running.' }, { after: 2, text: 'CI passed.' }] }
    const history = last => JSON.stringify({ kind: 'ready', turns: [turn, last] })
    const rule = '─'.repeat(72)
    const layouts = {
      copilot: [rule, '❯ draft', '  second line', rule, '◉ Working ctrl+c interrupt   ui-check-model'],
      claude: ['──── Explain a change ────', '❯ draft', '  second line', rule, '⏵⏵ auto mode on (shift+tab to cycle) · esc to interrupt'],
      codex: ['• Working (3s • esc to interrupt)', '› draft', '  second line', 'GPT-6.3-Astra medium · ~/repo', '← for agents · ? for shortcuts'],
      antigravity: [rule, '> draft', '  second line', rule, 'esc to cancel     auto · Gemini 4 Neon · high'],
    }
    const paint = async rows => {
      const top = await ui('sizes.at(-1)[1]') - rows.length
      await ui('output(' + JSON.stringify('\x1b[2J\x1b[Hcommand output\x1b[' + top + ';1H' + rows.join('\r\n')) + ')')
    }
    try {
      await window.loadFile(join(dir, 'index.html'))
      await until("document.querySelector('.xterm-screen') && sizes.length")
      await ui("window.originalTerminal = document.querySelector('.xterm'); window.initialSize = sizes.at(-1)")
      for (const [cli, layout] of Object.entries(layouts)) {
        await ui('historyView = ' + history(waiting) + '; change({ cli: ' + JSON.stringify(cli) + ', status: "running" })')
        await paint(layout)
        await toggle()
        await until("document.querySelector('.conversation-answer pre code')")
        assert.equal(await ui("document.querySelector('.conversation-answer pre code').textContent"), '  const value = await read()\n')
        assert.equal(await ui("document.querySelectorAll('.conversation-turn').length"), 2)
        assert.match(await ui(shown + '.innerText'), /Working…/)
        assert.deepEqual(await ui("[...document.querySelectorAll('.conversation-turn:last-child > *')].map(e => e.innerText.split(/\\n+/).join(' '))"),
          ['You Check this too', 'Assistant Starting with the reader.', 'You Are you done?', 'Assistant No. CI is still running. CI passed.', 'You What is left?'])
        assert.doesNotMatch(await ui(shown + '.innerText'), /command output|draft/)
        assert.equal(await ui("document.elementFromPoint(200, 150).closest('.conversation-reader') != null"), true)
        assert.deepEqual(await ui('sizes.at(-1)'), await ui('initialSize'))
        assert.ok(await ui("originalTerminal === document.querySelector('.xterm')"))
        await ui("originalTerminal.querySelector('textarea').focus(); writes.length = 0")
        web.sendInputEvent({ type: 'char', keyCode: 'x' })
        await until("writes.join('') === 'x'")
        if (cli === 'copilot') {
          await shot('working')
          await ui("document.querySelector('.conversation-answer a').click()")
          assert.deepEqual(await ui('links'), ['https://example.com/guide'])
        }
        await ui(shown + ".querySelector('button').click()")
        await until('!' + shown)
        await toggle()
        await until(shown)
        for (const dialog of [['Permission required', '1. Yes', '2. No'], ['Which one?', '❯ 1. First', '  2. Second'], ['API Error: retry']]) {
          await paint([...dialog, ...layout])
          await until('!' + shown)
          await paint(layout)
          await until(shown)
        }
        await ui("change({status: 'approval-needed'})")
        await until('!' + shown)
        await ui('historyView = ' + history({ ...waiting, state: 'interrupted' }) + '; change({status: "running"})')
        await until(shown + "?.innerText.includes('Turn interrupted.')")
        assert.equal(await ui("document.querySelectorAll('.conversation-answer').length"), 1)
        await ui('change({ lastSessionId: Math.random().toString() })')
        await until(shown + "?.innerText.includes('Turn interrupted.')")
        assert.equal(await ui("document.querySelectorAll('.conversation-turn').length"), 2)
        await paint(['A different CLI layout'])
        await until('!' + shown)
        await until("document.querySelector('.conversation-notice').textContent.includes('Full Terminal')")
        await toggle()
        await until("document.querySelector('.conversation-toggle').getAttribute('aria-pressed') === 'false'")
        assert.ok(await ui("originalTerminal === document.querySelector('.xterm')"))
        assert.deepEqual(await ui('writes'), ['x'])
        console.log('PASS ' + cli)
      }
      // Real CLI rules span the grid and the cursor stays in the draft. On
      // shrink xterm wraps those rules or loses the footer before the PTY replies.
      const output = data => ui('output(' + JSON.stringify(data) + ')')
      const resize = async (width, height) => {
        const before = await ui('JSON.stringify(sizes.at(-1))')
        window.setSize(width, height)
        await until('JSON.stringify(sizes.at(-1)) !== ' + JSON.stringify(before))
      }
      const redraw = async ({ bottom, draft = ['❯ draft', '  second line'] } = {}) => {
        const [cols, rows] = await ui('sizes.at(-1)')
        const end = bottom ?? rows
        const top = end - draft.length - 2
        const border = '─'.repeat(cols)
        await output('\x1b[2J\x1b[' + top + ';1H' + [border, ...draft, border,
          '◉ Working ctrl+c interrupt   ui-check-model'].join('\r\n') + '\x1b[' + (end - 2) + ';8H')
        await until("document.querySelector('.xterm-rows').children[" + top + "]?.textContent.includes('draft')")
      }
      await ui('change({cli: "copilot"})')
      await redraw({ bottom: 20 })
      await toggle()
      await until(shown)
      const watchReader = () => ui(`
        window.reader = document.querySelector('.conversation-reader')
        window.removals = 0
        window.covered = false
        function checkDraft() {
          for (const row of document.querySelector('.xterm-rows').children) {
            if (row.textContent.includes('draft') && reader.getBoundingClientRect().bottom > row.getBoundingClientRect().top + 1) covered = true
          }
          window.watch = requestAnimationFrame(checkDraft)
        }
        checkDraft()
        window.observer = new MutationObserver(records => {
          for (const record of records) if ([...record.removedNodes].includes(reader)) removals++
        })
        observer.observe(reader.parentElement, { childList: true })
      `)
      const stopWatching = () => ui('observer.disconnect(); cancelAnimationFrame(watch)')
      const checkReader = async () => {
        await delay(35)
        assert.equal(await ui('removals'), 0, 'reader unmounted during resize')
        assert.ok(await ui('reader === ' + shown + " && !document.querySelector('.conversation-notice').textContent"))
        assert.equal(await ui('covered'), false, 'reader covered the draft')
      }
      // A short conversation has blank space below the input. Shrinking
      // through that space must not shrink the reader out of existence.
      await watchReader()
      await resize(700, 600)
      await checkReader()
      await stopWatching()
      await resize(1024, 780)
      await output('history\r\n'.repeat(100))
      await redraw({ draft: ['❯ draft', ...Array(14).fill('  ' + 'word '.repeat(20))] })
      await until(shown + " && originalTerminal.classList.contains('terminal-has-scrollback')")
      await watchReader()
      await resize(700, 780)
      await checkReader()
      await stopWatching()
      await resize(1024, 780)
      await redraw()
      await until(shown)
      await watchReader()
      for (const [width, height] of [[600, 780], [600, 570], [1080, 820]]) {
        await resize(width, height)
        await checkReader()
        await output('\x1b[2J\x1b[H')
        await checkReader()
        await redraw()
        await checkReader()
      }
      await stopWatching()
      await ui("originalTerminal.querySelector('textarea').focus()")
      web.sendInputEvent({ type: 'keyDown', keyCode: 'PageUp', modifiers: ['shift'] })
      web.sendInputEvent({ type: 'keyUp', keyCode: 'PageUp', modifiers: ['shift'] })
      await until('!' + shown)
      await output('\x1b[3J\x1b[?1049h')
      await redraw()
      await until(shown)
      await watchReader()
      await resize(980, 620)
      await checkReader()
      await redraw()
      await checkReader()
      await stopWatching()
      await paint(['Permission required', '1. Yes', '2. No', ...layouts.copilot])
      await delay(80)
      assert.ok(await ui('!' + shown), 'permission prompt hidden by resize grace')
      await output('\x1b[?1049l')
      await ui('change({cli: "codex"})')
      await paint(layouts.codex)
      await until(shown)
      await watchReader()
      await resize(1100, 750)
      await checkReader()
      await output('\x1b[2J\x1b[3J\x1b[HError: old failure\r\n1. Yes, that is possible')
      await checkReader()
      await paint(layouts.codex)
      await checkReader()
      await stopWatching()
      await resize(1024, 780)
      const clearAt = Date.now()
      await output('\x1b[2J\x1b[H')
      await delay(80)
      assert.ok(await ui('!!' + shown))
      await until('!' + shown)
      assert.ok(Date.now() - clearAt < 2500, 'missing composer stayed held too long')
      await paint(layouts.codex)
      await until(shown)
      // Antigravity runs in alt-screen and on Windows ConPTY can take ~550-600ms after
      // a resize to finish clearing and repainting its boxed composer. Cover both an
      // active hold (>400ms) and a late clear (>400ms after fit) without unmounting.
      const redrawAntigravity = async (draft = ['> draft', '  second line']) => {
        const [cols, rows] = await ui('sizes.at(-1)')
        const top = rows - draft.length - 2
        const border = '─'.repeat(cols)
        await output('\x1b[2J\x1b[' + top + ';1H' + [border, ...draft, border,
          '? for shortcuts                                auto · Gemini Neon · high'].join('\r\n') + '\x1b[' + (rows - 2) + ';8H')
        await until("document.querySelector('.xterm-rows').children[" + top + "]?.textContent.includes('draft')")
      }
      await output('\x1b[?1049h')
      await ui('change({cli: "antigravity"})')
      await redrawAntigravity()
      await until(shown)
      await watchReader()
      await resize(720, 620)
      await output('\x1b[2J\x1b[HThought for 12s\r\nEdited 1 file\r\n')
      await delay(520)
      await checkReader()
      await output('\x1b[2J\x1b[H? for shortcuts                                auto · Gemini Neon · high')
      await delay(80)
      await checkReader()
      await redrawAntigravity()
      await checkReader()
      // Late clear after a grow where the old composer stayed valid at fit time.
      await resize(1024, 780)
      await delay(520)
      await output('\x1b[2J\x1b[H')
      await delay(80)
      await checkReader()
      await redrawAntigravity()
      await checkReader()
      await stopWatching()
      // Remounting Conversation Only after viewer-text.js is loaded must render formatted
      // Markdown on the very first frame without flashing .conversation-plain.
      const watchPlainFlash = () => ui(`
        window.plainFlashes = 0
        window.plainObserver = new MutationObserver(records => {
          for (const record of records) {
            for (const node of record.addedNodes) {
              if (node instanceof Element && (node.matches('.conversation-plain') || node.querySelector('.conversation-plain'))) {
                window.plainFlashes++
              }
            }
          }
        })
        plainObserver.observe(document.querySelector('.terminal-pane'), { childList: true, subtree: true })
      `)
      const stopPlainFlash = () => ui('plainObserver.disconnect(); plainFlashes')
      await resize(1024, 210)
      await delay(80)
      assert.ok(await ui('!' + shown), 'too little space for the reader')
      await watchPlainFlash()
      await resize(1024, 780)
      await redrawAntigravity()
      await until(shown + " && document.querySelectorAll('.conversation-markdown').length > 0")
      assert.equal(await stopPlainFlash(), 0, 'flashed raw .conversation-plain on resize remount')
      await toggle()
      await until('!' + shown)
      await watchPlainFlash()
      await toggle()
      await until(shown + " && document.querySelectorAll('.conversation-markdown').length > 0")
      assert.equal(await stopPlainFlash(), 0, 'flashed raw .conversation-plain on toggle remount')
      await output('\x1b[?1049l')
      assert.ok(await ui("originalTerminal === document.querySelector('.xterm')"))
      assert.deepEqual(await ui('writes'), ['x'])
      await toggle()
      await until('!' + shown)
      console.log('PASS resize')
      const unsafe = '![label](https://example.com/image.png) <img src=x> [file](file:///local) [bad](https://user@example.com/) [script](javascript:alert(1))'
      await ui('historyView = ' + history({ ...turn, answer: unsafe }) + '; change({cli: "copilot"})')
      await paint(layouts.copilot)
      await toggle()
      await until("document.querySelectorAll('.conversation-markdown').length === 4 && !document.querySelector('.conversation-updates')")
      assert.equal(await ui("document.querySelector('.conversation-turn:last-child').querySelectorAll('img, [src], [href], [data-url], script').length"), 0)
      assert.deepEqual(resources, [])
      await ui('historyView = {kind:"unsupported"}; change({lastSessionId: "replacement"})')
      await until("document.querySelector('.conversation-notice').textContent.includes('history format')")
      assert.ok(await ui('!' + shown))
      await shot('fallback')
      await checkPendingEdit()
      assert.deepEqual(resources, [])
      await writeFile(result, JSON.stringify({ passed: true }))
    } catch (error) {
      await shot('failure')
      console.error(await ui("document.querySelector('.conversation-notice')?.textContent"))
      throw error
    } finally { window.destroy() }
    app.exit(0)

    async function checkPendingEdit() {
      const button = "document.querySelector('.edit-toggle')"
      const panel = "document.querySelector('.pending-edit')"
      const unavailable = panel + "?.textContent.includes('Preview unavailable')"
      const changes = "document.querySelector('.edit-changes')"
      const press = keyCode => {
        web.sendInputEvent({ type: 'keyDown', keyCode })
        if (keyCode === 'Enter') web.sendInputEvent({ type: 'char', keyCode: '\r' })
        web.sendInputEvent({ type: 'keyUp', keyCode })
      }
      const open = async value => {
        await ui('proposal = ' + JSON.stringify(value) + '; ' + button + '.click()')
        await until(changes)
      }
      const close = async () => {
        await ui(panel + ".querySelector('[aria-label=\"Close proposed edit\"]').click()")
        await until('!' + panel)
        assert.ok(await ui('document.activeElement === ' + button))
      }
      const edit = { sessionId: 'edit-session', requestId: 'aaaabbbb-0000-4000-8111-1234567890ab',
        root: '/work/demo', file: '/work/demo/sample.txt', revision: 'a'.repeat(64),
        before: 'orange\nlime\napple\n', after: 'orange\n<img src="https://example.com/edit">\napple\n' }
      await ui("writes.length = 0; change({ cli: undefined, lastSessionId: 'edit-session', status: 'approval-needed' })")
      await until(button)
      await paint(['Permission required', '1. Yes', '2. No'])
      assert.deepEqual(await ui('editReads'), [])
      assert.equal(await ui(button + ".getAttribute('aria-label')"), 'Preview proposed edit')
      await ui("output('\\x1b[?1004h')")
      await delay(100)
      // An offscreen window may not receive system focus events. Exercise xterm's
      // actual blur handler with both the ordinary and preview destinations.
      const blurTo = selector => ui("originalTerminal.querySelector('textarea').dispatchEvent(new FocusEvent('blur', {relatedTarget: document.querySelector('" + selector + "')}))")
      await ui('writes.length = 0')
      await blurTo('.conversation-toggle')
      assert.deepEqual(await ui('writes'), ['\x1b[O'], 'ordinary focus changes still reach the PTY')
      await ui("originalTerminal.querySelector('textarea').focus(); writes.length = 0")
      await blurTo('.edit-toggle')
      await open(edit)
      await close()
      assert.deepEqual(await ui('writes'), [], 'opening even from a focus-reporting terminal must send no input')
      await ui("editReads.length = 0; proposal = null")
      await ui(button + '.focus()')
      press('Enter')
      await until(unavailable)
      assert.ok(await ui('document.activeElement === ' + panel))
      assert.deepEqual(await ui('editReads'), ['one'], 'a prompt on screen alone supplies no proposal')
      press('Escape')
      await until('!' + panel)
      assert.ok(await ui('document.activeElement === ' + button))
      await open(edit)
      assert.equal(await ui(button + ".getAttribute('aria-expanded')"), 'true')
      const text = await ui(panel + '.innerText')
      for (const label of ['Copilot CLI', edit.root, edit.file, edit.requestId, 'Removed 2', 'lime', 'Added 2', '<img src=']) {
        assert.ok(text.includes(label), 'missing label ' + label)
      }
      assert.equal(await ui(panel + ".querySelectorAll('img, a, [src], [href], script, input').length"), 0)
      assert.ok(await ui('!' + shown))
      assert.ok(await ui("originalTerminal === document.querySelector('.xterm')"))
      assert.ok(await ui(panel + ".getBoundingClientRect().bottom <= document.querySelector('.terminal-pane').getBoundingClientRect().top + 1"))
      assert.ok(await ui("originalTerminal.getBoundingClientRect().height > 200"))
      press('Tab')
      await until("document.activeElement.getAttribute('aria-label') === 'Close proposed edit'")
      press('Tab')
      await until("document.activeElement.tagName === 'SUMMARY'")
      press('Enter')
      await until(panel + ".querySelector('details').open")
      assert.deepEqual(await ui("[...document.querySelectorAll('.pending-edit pre')].map(e => e.textContent)"), [edit.before, edit.after])
      await shot('proposed-edit')
      press('Escape')
      await until('!' + panel)
      assert.ok(await ui('document.activeElement === ' + button))
      for (const replacement of [null, { ...edit, requestId: 'replacement' }, { ...edit, revision: 'b'.repeat(64) },
        { ...edit, sessionId: 'another' }, { ...edit, after: 'new proposal' }]) {
        await open(edit)
        await ui('proposal = ' + JSON.stringify(replacement))
        await until(unavailable)
        assert.ok(!await ui(changes))
        assert.doesNotMatch(await ui(panel + '.innerText'), /sample\.txt|lime|new proposal/)
        await close()
      }
      await open(edit)
      await ui("originalTerminal.querySelector('textarea').dispatchEvent(new KeyboardEvent('keydown', {key: 'ArrowDown'}))")
      await until(unavailable)
      await close()
      assert.deepEqual(await ui('writes'), [])
      await ui("output('\\x1b[?1004l')")
      await delay(100)
      await ui("proposal = new Promise(done => window.finishPreview = done); " + button + '.click()')
      await until(panel)
      await ui("change({ processId: 43 })")
      await until('!' + panel)
      await ui('finishPreview(' + JSON.stringify(edit) + ')')
      await delay(100)
      assert.ok(!await ui(changes))
      await open(edit)
      await ui("change({ lastSessionId: 'switched' })")
      await until('!' + panel)
      for (const info of [{ cli: 'claude' }, { cli: 'codex' }, { cli: 'antigravity' }, { cli: null, remote: true },
        { remote: false, sideChat: true }, { sideChat: false, reviewer: true }, { reviewer: false, status: 'completed' }]) {
        await ui('change(' + JSON.stringify(info) + ')')
        await until('!' + button)
      }
      assert.deepEqual(await ui('writes'), [])
      console.log('PASS proposed edit keyboard, text, invalidation and PTY isolation')
    }
  }
}
