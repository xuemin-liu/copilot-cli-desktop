// The Git panel inside the real app: the real main process, a real Copilot CLI session in a pty, the real header button,
// the real shortcut with the terminal focused, persistence across a reload, and a narrow window. Isolated data folders.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createCheckModelServer } from './check-model-server.mjs'
import { checkDiffQuestions, diffQuestionReply } from './git-questions-check.mjs'

const questions = process.argv.includes('--questions')
const artifacts = resolve(questions ? 'test-results/git-questions' : 'test-results/git-panel-app')
const delay = ms => new Promise(accept => setTimeout(accept, ms))

if (!process.versions.electron) {
  await mkdir(artifacts, { recursive: true })
  await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: false }))
  const directory = await mkdtemp(join(tmpdir(), 'git-panel-app-'))
  const env = { ...process.env, GIT_PANEL_APP_DIR: directory, GIT_PANEL_APP_ARTIFACTS: artifacts }
  delete env.ELECTRON_RUN_AS_NODE
  const model = questions && createCheckModelServer({ reply: diffQuestionReply, delayMs: 500 })
  if (model) {
    await new Promise(accept => model.listen(0, '127.0.0.1', accept))
    Object.assign(env, {
      COPILOT_OFFLINE: 'true', COPILOT_AUTO_UPDATE: 'false', COPILOT_PROVIDER_TYPE: 'openai',
      COPILOT_PROVIDER_BASE_URL: 'http://127.0.0.1:' + model.address().port + '/v1',
      COPILOT_MODEL: 'ui-check-model', OPENAI_API_KEY: 'local-check-only',
    })
  }
  const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url), ...process.argv.slice(2)], { env, stdio: 'inherit', windowsHide: true })
  const timer = setTimeout(() => child.kill(), 480_000)
  try {
    const code = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', accept) })
    assert.equal(code, 0, 'Git panel app check failed')
    assert.equal(JSON.parse(await readFile(join(artifacts, 'result.json'), 'utf8')).passed, true)
    if (questions) console.log('Git questions in the app passed.')
    else console.log('Git panel in the app: header button, Add to prompt, line comments, Ctrl+Shift+G with the terminal focused, persistence, narrow-window takeover and an untouched terminal all work.')
  } finally {
    clearTimeout(timer)
    if (model) { model.closeAllConnections(); model.close() }
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {})
  }
} else {
  const { app, BrowserWindow } = await import('electron')
  const directory = process.env.GIT_PANEL_APP_DIR
  const out = process.env.GIT_PANEL_APP_ARTIFACTS
  const workspace = join(directory, 'workspace')
  app.setPath('userData', join(directory, 'userdata'))
  void run().catch(async error => {
    console.error(error)
    await writeFile(join(out, 'result.json'), JSON.stringify({ passed: false, error: String(error) })).catch(() => {})
    app.exit(1)
  })

  async function run() {
    await mkdir(workspace, { recursive: true })
    await mkdir(join(directory, 'copilot-home'), { recursive: true })
    await mkdir(join(directory, 'userdata'), { recursive: true })
    await writeFile(join(directory, 'gitconfig'), '[user]\n\tname = Check\n\temail = check@example.com\n[init]\n\tdefaultBranch = main\n')
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    process.env.GIT_CONFIG_GLOBAL = join(directory, 'gitconfig')
    process.env.COPILOT_HOME = join(directory, 'copilot-home')
    process.env.COPILOT_DISABLE_KEYTAR = '1'
    if (questions) await writeFile(join(directory, 'copilot-home', 'config.json'), JSON.stringify({ trustedFolders: [workspace] }))
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    for (const name of ['alpha', 'beta']) {
      const repo = join(workspace, name)
      await mkdir(repo)
      git(repo, 'init', '-q')
      await writeFile(join(repo, 'a.txt'), questions ? 'Upper\nreturn counter\n' : 'one\n')
      await writeFile(join(repo, 'b.txt'), 'alpha\n')
      git(repo, 'add', '.')
      git(repo, 'commit', '-q', '-m', `init ${name}`)
    }
    await writeFile(join(workspace, 'alpha', 'a.txt'), questions ? 'Upper\nreturn counter + 42\n' : 'one\ntwo\n')
    await writeFile(join(workspace, 'alpha', 'b.txt'), 'alpha\nbeta\n')
    if (questions) await writeFile(join(workspace, 'alpha', 'logo.bin'), Buffer.from([0, 1, 2, 3]))

    const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
    const profile = createWorkspaceProfile(workspace, questions ? 'full-auto' : 'default')
    profile.tabs = [{ title: profile.name, lastSessionId: null }]
    await writeDesktopConfig(join(directory, 'userdata', 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id,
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
    const ui = code => main.webContents.executeJavaScript(code).catch(error => { throw new Error(code, { cause: error }) })
    const until = async (code, label) => {
      const end = Date.now() + 90_000
      while (Date.now() < end) { if (await ui(code)) return; await delay(50) }
      await writeFile(join(out, 'failure.png'), (await main.webContents.capturePage()).toPNG())
      throw new Error(`Timed out: ${label}\n--- panel text ---\n${await ui('document.querySelector(".workspace-tools")?.innerText')}\n--- page text ---\n${(await ui('document.body.innerText.slice(0, 800)')).trim()}`)
    }
    const click = async selector => {
      const point = await ui(`(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        if (!element) throw new Error('Missing click target: ' + ${JSON.stringify(selector)});
        element.scrollIntoView({ block: 'nearest' });
        const rect = element.getBoundingClientRect();
        return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
      })()`)
      main.webContents.sendInputEvent({ type: 'mouseMove', ...point })
      main.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
      main.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
    }
    const press = (keyCode, modifiers) => { main.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers }); main.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers }) }
    const results = {}

    // A real session starts in the workspace, and the header carries the Git toggle.
    await until('!!document.querySelector(".session-git-toggle") && !!document.querySelector(".xterm")', 'session header and terminal')
    // Opening Git while the tab is dormant would target the shared workspace instead of this session.
    await until('window.copilotDesktop.getState().then(state => state.tabs.some(tab => tab.id === state.activeTabId && tab.status === "running" && tab.gitNotesReady))', 'live Copilot session with Git notes')
    assert.equal(await ui('!!document.querySelector(".git-panel")?.getBoundingClientRect().width'), false, 'the panel starts closed')
    assert.equal(await ui('document.querySelector(".session-git-toggle").getAttribute("aria-pressed")'), 'false')
    // The same terminal element must survive every open, close and takeover below: a remounted xterm would lose the session view.
    await ui('window.__xterm = document.querySelector(".xterm"); window.__inserted = []; window.addEventListener("copilot-desktop:insert-prompt", event => window.__inserted.push(event.detail))')
    const sameTerminal = () => ui('document.querySelector(".xterm") === window.__xterm')

    // The header button opens the panel beside the terminal, with both repositories.
    await click('.session-git-toggle')
    await until('!!document.querySelector(".git-repo-selected")', 'panel opened with repositories')
    assert.deepEqual(await ui('[...document.querySelectorAll(".git-repo-name")].map(element => element.innerText)'), ['alpha', 'beta'])
    assert.equal(await ui('document.querySelector(".session-git-toggle").getAttribute("aria-pressed")'), 'true')
    const gitTab = await ui('document.querySelector(".tool-tab [role=tab][aria-selected=true]").dataset.tabId')
    assert.ok(await ui(`window.copilotDesktop.toolsState().then(state => state.projects.some(project => project.visible && project.activeId === ${JSON.stringify(gitTab)}))`))
    const widths = await ui('({ panel: document.querySelector(".git-panel").getBoundingClientRect().width, main: document.querySelector(".project-dock-main").getBoundingClientRect().width })')
    assert.ok(widths.panel >= 320 && widths.main >= 480, JSON.stringify(widths))
    assert.equal(await sameTerminal(), true)
    results.headerButton = true

    // Add to prompt reaches this session.
    await until('[...document.querySelectorAll(".git-entry-name")].some(element => element.innerText === "a.txt")', 'file list')
    await ui('[...document.querySelectorAll(".git-entry")].find(element => element.innerText.includes("a.txt")).setAttribute("data-pick", "")')
    await click('[data-pick]')
    if (questions) {
      const id = await ui('window.copilotDesktop.getState().then(state => state.activeTabId)')
      await checkDiffQuestions(main, id, {
        commitAll: () => {
          git(join(workspace, 'alpha'), 'add', '-A')
          git(join(workspace, 'alpha'), 'commit', '-qm', 'Commit of the notes check')
          return []
        },
      })
      assert.equal(await ui('window.__inserted.length'), 0, 'Ask never falls back to Add to prompt')
      await writeFile(join(out, 'result.json'), JSON.stringify({ passed: true }))
      app.quit()
      return
    }
    await until('/\\+two/.test(document.querySelector(".git-diff-lines")?.innerText || "")', 'diff shown')
    await click('.git-diff-head .git-diff-add-prompt')
    await until('window.__inserted.length === 1', 'prompt text inserted')
    const inserted = await ui('window.__inserted[0]')
    assert.match(inserted.text, /unstaged change to `a\.txt` in `alpha`/)
    assert.match(await ui('document.querySelector(".git-message-info")?.innerText || ""'), /prompt box of/)
    const tabId = await ui('document.querySelector(".session-pane-focused, .session-pane-visible")?.getAttribute("aria-label")')
    assert.match(tabId ?? '', /Main session/)
    assert.match(inserted.tabId, /^tab-\d+$/)
    results.addToPrompt = true

    // Comments on diff lines: written under the line with real clicks and keys, sent as a numbered list, never submitted.
    await ui('[...document.querySelectorAll(".git-diff-line")].find(element => element.textContent.includes("+two")).querySelector(".git-diff-gutter").setAttribute("data-gutter", "")')
    await click('[data-gutter]')
    await until('!!document.querySelector(".git-diff-comment-input")', 'comment editor')
    await ui('(() => { const input = document.querySelector(".git-diff-comment-input"); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, "needs a <test>"); input.dispatchEvent(new Event("input", { bubbles: true })) })()')
    // A new status generation replaces every entry ID, including the one being commented on.
    await ui('window.__draft = document.querySelector(".git-diff-comment-input"); window.__draft.setSelectionRange(2, 7)')
    // Trigger a scan without moving focus to the toolbar in a background CI window.
    const rescan = () => ui('document.querySelector(\'[aria-label="Rescan repositories"]\').click()')
    const other = join(workspace, 'alpha', 'other.txt')
    await writeFile(other, 'unrelated change\n')
    await rescan()
    await until('[...document.querySelectorAll(".git-entry-name")].some(e => e.innerText === "other.txt")', 'external change listed')
    await until('!!document.querySelector(".git-diff-gutter:not(:disabled)")', 'diff refreshed')
    assert.equal(await ui('document.querySelector(".git-diff-comment-input") === window.__draft'), true, 'draft editor stays mounted')
    assert.equal(await ui('document.activeElement === window.__draft'), true, 'draft keeps focus')
    assert.deepEqual(await ui('[window.__draft.value, window.__draft.selectionStart, window.__draft.selectionEnd]'), ['needs a <test>', 2, 7])
    await ui('document.querySelector(".git-diff-comment-actions button").setAttribute("data-save", "")')
    await click('[data-save]')
    await until('document.querySelector(".git-diff-comment-text")?.innerText === "needs a <test>"', 'comment shown under its line as text')
    assert.equal(await ui('document.querySelector(".git-diff-comments-count").innerText'), '1 comment')
    await writeFile(join(out, 'line-comment.png'), (await main.webContents.capturePage()).toPNG())
    assert.equal(await ui('window.__inserted.length'), 1, 'writing a comment inserts nothing')
    // Each file keeps its own comments: comment on b.txt, come back, and a.txt still has its comment.
    const pickFile = async name => {
      await ui(`[...document.querySelectorAll(".git-entry")].forEach(element => element.removeAttribute("data-pick")); [...document.querySelectorAll(".git-entry")].find(element => element.innerText.includes(${JSON.stringify(name)})).setAttribute("data-pick", "")`)
      await click('[data-pick]')
      await until(`(document.querySelector(".git-diff-path")?.innerText || "") === ${JSON.stringify(name)}`, `${name} selected`)
    }
    await pickFile('b.txt')
    await until('/\\+beta/.test(document.querySelector(".git-diff-lines")?.innerText || "")', 'b.txt diff shown')
    assert.equal(await ui('!!document.querySelector(".git-diff-comments-bar")'), false, 'another file starts without comments')
    await ui('[...document.querySelectorAll(".git-diff-line")].find(element => element.textContent.includes("+beta")).querySelector(".git-diff-gutter").setAttribute("data-gutter-b", "")')
    await click('[data-gutter-b]')
    await until('!!document.querySelector(".git-diff-comment-input")', 'second comment editor')
    await ui('(() => { const input = document.querySelector(".git-diff-comment-input"); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(input, "second file"); input.dispatchEvent(new Event("input", { bubbles: true })) })()')
    await ui('document.querySelector(".git-diff-comment-actions button").setAttribute("data-save-b", "")')
    await click('[data-save-b]')
    await until('document.querySelector(".git-diff-comment-text")?.innerText === "second file"', 'second comment shown')
    await pickFile('a.txt')
    await until('document.querySelector(".git-diff-comment-text")?.innerText === "needs a <test>"', 'the first file kept its comment')
    assert.equal(await ui('document.querySelector(".git-diff-comments-count").innerText'), '1 comment')
    await ui('[...document.querySelectorAll(".git-diff-comments-bar button")].find(element => element.innerText.includes("Add comments")).setAttribute("data-send", "")')
    await click('[data-send]')
    await until('window.__inserted.length === 2', 'comments inserted')
    const review = await ui('window.__inserted[1]')
    assert.equal(review.tabId, inserted.tabId)
    assert.match(review.text, /^Review comments on `a\.txt` \(unstaged change in `alpha`\)\. Please address each one:\n1\. Line \d+ \(`\+two`\):\n   needs a <test>\n$/)
    assert.match(await ui('document.querySelector(".git-message-info")?.innerText || ""'), /Added 1 comment to the prompt box of/)
    await ui('[...document.querySelectorAll(".git-diff-comments-bar button")].find(element => element.innerText === "Clear").setAttribute("data-clear", "")')
    await click('[data-clear]')
    await until('!document.querySelector(".git-diff-comments-bar") && !document.querySelector(".git-diff-comment-text")', 'comments cleared')
    await pickFile('b.txt')
    await until('document.querySelector(".git-diff-comment-text")?.innerText === "second file"', 'clearing one file leaves the other file its comment')
    await pickFile('a.txt')
    // A change to the selected line itself must not inherit the old editor at the same line number.
    await until('!!document.querySelector(".git-diff-gutter:not(:disabled)")', 'a.txt is ready')
    await click('.git-diff-gutter[aria-label="Comment on line 2"]')
    await until('!!document.querySelector(".git-diff-comment-input")', 'draft before the line changes')
    await writeFile(join(workspace, 'alpha', 'a.txt'), 'one\nchanged line\n')
    await rescan()
    await until('document.querySelector(".git-diff-lines")?.innerText.includes("+changed line")', 'line changed in place')
    assert.equal(await ui('!!document.querySelector(".git-diff-comment-input")'), false, 'changed line has no stale editor')
    await rm(other)
    await writeFile(join(workspace, 'alpha', 'a.txt'), 'one\ntwo\n')
    await rescan()
    await until('document.querySelector(".git-diff-lines")?.innerText.includes("+two")', 'original content restored')
    // A file that goes clean while another is selected loses its comments; changing it again starts without them.
    await writeFile(join(workspace, 'alpha', 'b.txt'), 'alpha\n')
    await click('[aria-label="Rescan repositories"]')
    await until('![...document.querySelectorAll(".git-entry-name")].some(element => element.innerText === "b.txt")', 'b.txt left the changed list')
    await writeFile(join(workspace, 'alpha', 'b.txt'), 'alpha\nbeta\n')
    await click('[aria-label="Rescan repositories"]')
    await until('[...document.querySelectorAll(".git-entry-name")].some(element => element.innerText === "b.txt")', 'b.txt changed again')
    await pickFile('b.txt')
    await until('/\\+beta/.test(document.querySelector(".git-diff-lines")?.innerText || "")', 'b.txt diff shown again')
    assert.equal(await ui('!!document.querySelector(".git-diff-comments-bar") || !!document.querySelector(".git-diff-comment-text")'), false, 'comments on a reverted change do not come back')
    await pickFile('a.txt')
    assert.equal(await sameTerminal(), true)
    results.lineComments = true

    // Switching tools/collapsing retains the actual Git panel, selection and an unsubmitted commit draft.
    await ui('window.__git = document.querySelector(".git-panel"); window.__diff = document.querySelector(".git-diff-lines")')
    await click('[aria-label="Stage a.txt"]')
    await until('!!document.querySelector(".git-commit textarea")', 'commit box after staging')
    await until('[...document.querySelectorAll(".git-repo")].every(e => !e.disabled)', 'staging finished')
    await ui('document.querySelector(".git-commit textarea").focus()')
    await ui('(() => { const e=document.querySelector(".git-commit textarea"); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(e, "keep this draft across tool switches"); e.dispatchEvent(new Event("input", { bubbles: true })) })()')
    await until('document.querySelector(".git-commit textarea").value.includes("keep this draft")', 'draft entered')
    await click('.workspace-tools-header [aria-label="New tab"]')
    await until('!!document.querySelector(".tool-launcher")', 'new tab launcher opened')
    await click('.tool-launcher button[type="submit"]')
    await until('!!document.querySelector(".browser-panel")', 'browser tab opened')
    const browserTab = await ui('document.querySelector(".tool-tab [role=tab][aria-selected=true]").dataset.tabId')
    assert.equal(await ui('document.querySelector(".git-panel") === window.__git'), true)
    assert.equal(await ui('document.querySelector(".git-panel").getBoundingClientRect().width'), 0)
    await click(`.tool-tab [data-tab-id="${gitTab}"]`)
    await until('document.querySelector(".git-panel").getBoundingClientRect().width > 0', 'Git tab restored')
    assert.equal(await ui('document.querySelector(".git-commit textarea").value'), 'keep this draft across tool switches')
    assert.equal(await sameTerminal(), true)
    results.retainedTools = true

    // A write finishing while Git is hidden must still release its busy state.
    await click('[aria-label="Stage b.txt"]')
    await click(`.tool-tab [data-tab-id="${browserTab}"]`)
    await until('[...document.querySelectorAll(".git-repo")].every(e => !e.disabled)', 'hidden staging finished')
    await click(`.tool-tab [data-tab-id="${gitTab}"]`)
    await until('document.querySelector(".git-panel").getBoundingClientRect().width > 0', 'Git after background staging')

    // Ctrl+Shift+G with the terminal focused toggles the panel and the terminal never sees ^G.
    await ui('document.querySelector(".xterm-helper-textarea").focus()')
    assert.equal(await ui('document.activeElement.classList.contains("xterm-helper-textarea")'), true, 'the terminal has focus')
    press('G', ['control', 'shift'])
    await until('!document.querySelector(".git-panel")?.getBoundingClientRect().width', 'shortcut closes the panel')
    assert.equal(await ui('document.querySelector(".session-git-toggle").getAttribute("aria-pressed")'), 'false')
    press('G', ['control', 'shift'])
    await until('document.querySelector(".git-panel").getBoundingClientRect().width > 0', 'shortcut opens the panel again')
    assert.equal(await sameTerminal(), true)
    results.shortcutWithTerminalFocused = true

    // The open state and the chosen repository survive a reload.
    await click('.git-repo-switch')
    await until('!!document.querySelector(".git-repos:popover-open")', 'repository picker opened')
    await ui('document.querySelectorAll("[data-pick]").forEach(e => e.removeAttribute("data-pick"))')
    await ui('[...document.querySelectorAll(".git-repo")].find(element => element.innerText.includes("beta")).setAttribute("data-pick", "")')
    await click('[data-pick]')
    await until('/beta/.test(document.querySelector(".git-repo-selected")?.innerText || "")', 'beta selected')
    await new Promise(accept => { main.webContents.once('did-finish-load', accept); main.webContents.reload() })
    await until('!!document.querySelector(".git-repo-selected")', 'panel restored after reload')
    assert.match(await ui('document.querySelector(".git-repo-selected").innerText'), /beta/)
    results.persistence = true
    await writeFile(join(out, 'tabbed-git.png'), (await main.webContents.capturePage()).toPNG())

    // A window too narrow for both gives the panel the whole area; the session stays mounted and comes back on close.
    await until('!!document.querySelector(".xterm")', 'terminal after reload')
    await ui('window.__xterm = document.querySelector(".xterm")')
    main.setContentSize(900, 700)
    await until('getComputedStyle(document.querySelector(".project-dock-main")).display === "none"', 'panel takes over a narrow window')
    assert.equal(await ui('document.querySelector(".git-panel").getBoundingClientRect().width > 500'), true)
    assert.equal(await sameTerminal(), true, 'the terminal stays mounted while hidden')
    await click('.workspace-tools-header button[aria-label="Hide tabs"]')
    await until('!document.querySelector(".git-panel")?.getBoundingClientRect().width && getComputedStyle(document.querySelector(".project-dock-main")).display !== "none"', 'the session returns')
    assert.equal(await sameTerminal(), true)
    results.narrowTakeover = true

    await writeFile(join(out, 'result.json'), JSON.stringify({ passed: true, ...results }, null, 2))
    app.quit()
  }
}
