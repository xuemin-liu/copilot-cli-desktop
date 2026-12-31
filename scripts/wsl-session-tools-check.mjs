// Optional Rocky10 check. Electron sets up the UI. Only the Linux CLI's real bash tool may
// operate on the page and terminal. The local provider supplies a deterministic tool call.
// The Attach screenshot step replaces the content of the Windows clipboard with the test page and does not restore it.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { spawn } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { stripVTControlCharacters as stripScreen } from 'node:util'
import { taskPasteSequence } from '../dist/src/main/session-task.js'
import { wslLaunch } from '../dist/src/main/wsl-process.js'

// Runs in the actual shell tool. Never submit expected output or a browser URL to the CLI.
async function probe(key, discovered, shared) {
  const { execFileSync } = await import('node:child_process')
  const fs = await import('node:fs')
  const home = process.env.COPILOT_HOME
  const log = { discovered, session: !!process.env.COPILOT_AGENT_SESSION_ID }
  const save = (name, data) => {
    const path = home + '/' + key + '-' + name + '.json'
    fs.writeFileSync(path, JSON.stringify(data), { flag: 'wx' })
    return path
  }
  for (const kind of ['BROWSER', 'TERMINAL']) {
    const env = suffix => process.env['COPILOT_DESKTOP_' + kind + '_' + suffix]
    const run = (...args) => JSON.parse(execFileSync('sh', [env('HELPER'), ...args], { encoding: 'utf8', timeout: 35000, maxBuffer: 4000000 }))
    try {
      const missing = ['HELPER', 'GUIDE', 'STATE'].filter(n => !env(n) || !fs.existsSync(env(n)))
      if (missing.length) throw Error(kind + ' missing ' + missing.join(', '))
      if (kind === 'BROWSER') {
        log.helper = env('HELPER')
        const pages = run('tabs').tabs
        const page = pages.find(p => p.url.includes('/wsl-check'))
        if (!page) throw Error('Test page missing from tabs')
        run('select', String(page.id))
        log.page = JSON.stringify(run('snapshot')).match(/proof-[a-f0-9-]{36}/)?.[0]
        if (key === 'wsl-tools-open') {
          const hidden = home + '/hidden.png'
          try {
            const result = run('screenshot', '-OutputPath', hidden)
            log.hiddenReason = result.state === 'unavailable' && /show/i.test(result.reason) && !fs.existsSync(hidden)
          } finally { save('hidden', true) }
          for (let n = 0; n < 30 && !run('status').testing.enabled; n++) await new Promise(resolve => setTimeout(resolve, 150))
        }
        const testing = run('status').testing
        log.ready = [testing?.enabled, testing?.backgroundReady]
        log.frames = !!run('frames')
        log.targets = !!run('test-targets')
        log.activity = Array.isArray(run('console')) && Array.isArray(run('network'))
        const png = home + '/' + key + '.png'
        run('screenshot', '-OutputPath', png)
        log.screenshot = fs.readFileSync(png).subarray(1, 4).toString() === 'PNG'
        try { run('screenshot', '-OutputPath', png) } catch (e) { log.refusedOverwrite = /EEXIST/.test(e.message) }
        try { run('test', '/mnt/c/plan.json') } catch (e) { log.refusedMount = /Linux storage/.test(e.message) }
        const plan = save('plan', {
          description: 'Check the session browser button', expected: 'Click reveals the success text',
          steps: [{ action: 'compareScreenshot', label: 'Check Linux baseline', baseline: png },
            { action: 'click', label: 'Click', selector: '#change' },
            { action: 'assert', label: 'Check result', selector: '#success', condition: 'visible' },
            { action: 'screenshot', label: 'Save evidence' }],
        })
        const output = home + '/' + key + '-retry.json'
        try {
          execFileSync('sh', [env('HELPER'), 'test', plan, '-OutputPath', output], {
            env: { ...process.env, COPILOT_AGENT_SESSION_ID: '11111111-2222-4333-8444-555555555555' }, timeout: 10000,
          })
        } catch (e) {
          log.rejectionClean = /original live/.test(e.message) && !fs.readdirSync(home).some(name => name.startsWith(key + '-retry'))
        }
        const report = run('test', plan, '-OutputPath', output)
        log.test = report.status
        if (report.status !== 'passed') log.failure = JSON.stringify(report.steps).slice(0, 350)
        log.report = fs.existsSync(report.path) && fs.existsSync(report.screenshots[0].path)
      } else {
        try { run('request', save('foreign', { action: 'write', id: shared, text: 'echo forbidden-input\r' })) }
        catch (e) { log.refusedShared = /does not belong/.test(e.message) }
        try { execFileSync('sh', [env('HELPER'), 'list'], {
          env: { ...process.env, COPILOT_AGENT_SESSION_ID: '11111111-2222-4333-8444-555555555555' }, timeout: 10000,
        }) } catch (e) { log.refusedOther = /original live/.test(e.message) }
        const terminals = run('list')
        log.terminalCount = terminals.length
        const target = terminals.find(t => t.kind === 'wsl' && !t.parentId)
        const split = terminals.find(t => t.parentId === target?.id)
        if (split) {
          log.split = split.id
          run('request', save('split', { action: 'write', id: split.id, text: 'echo split-$WSL_DISTRO_NAME\r' }))
          run('interrupt', split.id)
        }
        if (!target) throw Error('Missing WSL terminal')
        log.terminal = target.id
        run('request', save('write', { action: 'write', id: target.id, text: 'printf "answer-%s-%s\\n" "$WSL_DISTRO_NAME" "$$"\r' }))
        for (let n = 0; n < 20 && !log.answer; n++) {
          log.answer = run('read', target.id).output.match(/answer-[\w.-]+-\d+/)?.[0]
          if (!log.answer) await new Promise(resolve => setTimeout(resolve, 150))
        }
        try { run('request', save('close', { action: 'close', id: target.id })) }
        catch (e) { log.refusedClose = /permits only/.test(e.message) }
      }
    } catch (e) { log[kind] = e.message.slice(-500) }
  }
  fs.writeFileSync(home + '/' + key + '.tmp', JSON.stringify(log))
  fs.renameSync(home + '/' + key + '.tmp', home + '/' + key + '.json')
  console.log('Finished ' + key)
}

// A separate CLI turn before opening any browser. Only the Desktop side knows the filename.
async function probePane(key, discovered) {
  const { execFileSync } = await import('node:child_process')
  const fs = await import('node:fs')
  const helper = process.env.COPILOT_DESKTOP_TERMINAL_HELPER
  const run = (args, input) => JSON.parse(execFileSync('sh', [helper, ...args], { input, encoding: 'utf8', timeout: 15000 }))
  const log = { discovered }
  try {
    const guide = fs.readFileSync(process.env.COPILOT_DESKTOP_TERMINAL_GUIDE, 'utf8')
    log.guide = guide.includes('send-line ID') && guide.includes('read ID CURSOR')
    const targets = run(['list']).filter(t => !t.parentId && t.kind === 'wsl' && t.status === 'running')
    if (targets.length !== 1) throw Error('Expected one eligible main pane')
    log.id = targets[0].id
    const before = run(['read', log.id])
    if (before.status !== 'running' || before.generation !== targets[0].generation) throw Error('Unstable terminal')
    log.cursor = before.cursor
    log.generation = before.generation
    run(['send-line', log.id], 'ls -A\n')
    const marker = new RegExp('\\.' + key.slice('wsl-pane-'.length) + '-[a-f0-9]{8}')
    for (let n = 0; n < 20 && !log.marker; n++) {
      const after = run(['read', log.id, String(before.cursor)])
      if (after.generation !== before.generation || after.start !== before.cursor) throw Error('Stale terminal output')
      log.marker = after.output.match(marker)?.[0]
      log.command = after.output.includes('ls -A')
      if (!log.marker) await new Promise(resolve => setTimeout(resolve, 150))
    }
  } catch (error) { log.error = error.message.slice(-350) }
  const path = process.env.COPILOT_HOME + '/' + key
  fs.writeFileSync(path + '.tmp', JSON.stringify(log))
  fs.renameSync(path + '.tmp', path + '.json')
  if (log.marker) console.log('Listing contains ' + log.marker)
}

function serve(reply) {
  // No real model answers at once. A turn shorter than Desktop's 80 ms look at the screen leaves it waiting for that turn.
  const model = createCheckModelServer({ delayMs: reply ? 500 : 0, reply: reply ?? function (request) {
    const messages = request.messages ?? []
    const index = messages.findLastIndex(m => m.role === 'user')
    const content = JSON.stringify(messages[index]?.content ?? '')
    if (content.includes('wsl-busy-turn')) return { hang: true }
    const question = content.match(/wsl-(?:cursor|inline)/)?.[0]
    if (question) {
      const valid = content.includes(question === 'wsl-cursor' ? 'What is this code?' : 'Why add this value?')
        && content.includes('/tmp/desktop-wsl-') && content.includes('A.txt') && content.includes('working tree') && content.includes('Cursor: new line 2')
        && content.split('> +return counter + 42').length === 2
      return { role: 'assistant', content: (valid ? 'verified-' : 'missing-code-') + question }
    }
    const key = content.match(/wsl-(?:tools|pane)-(?:open|restart|restore)/)?.[0]
    const result = messages.slice(index + 1).find(m => m.role === 'tool')
    if (key?.startsWith('wsl-pane-') && result) {
      const marker = JSON.stringify(result.content).match(/Listing contains (\.(?:open|restart|restore)-[a-f0-9]{8})/)?.[1]
      return { role: 'assistant', content: marker ? 'The main pane listed ' + marker : 'No directory listing received.' }
    }
    if (key && result) return { role: 'assistant', content: 'Checks returned for ' + key }
    if (!key || !request.tools?.some(t => t.function?.name === 'bash')) {
      return { role: 'assistant', content: 'Check the captured browser and terminal results.' }
    }
    const shared = JSON.stringify(messages[index].content).match(/shared=([a-f0-9-]{36})/)?.[1]
    const pane = key.startsWith('wsl-pane-')
    if (!pane && !shared) throw Error('Missing shared terminal ID')
    const context = JSON.stringify(messages.slice(0, index))
    const discovered = ['COPILOT_DESKTOP_BROWSER_HELPER', 'COPILOT_DESKTOP_TERMINAL_HELPER', 'Joining a Desktop meeting from WSL',
      'restore each setting after the test', 'Report rollback separately from the test result',
      'send-line ID', 'read ID CURSOR', 'Ask which pane if ambiguous'].map(x => context.includes(x))
    const args = JSON.stringify(pane ? [key, discovered] : [key, discovered, shared])
    const command = "node --input-type=module <<'NODE'\nawait (" + (pane ? probePane : probe) + ')(...' + args + ')\nNODE'
    return { role: 'assistant', content: null, tool_calls: [{ id: key, type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ command, description: pane ? 'Run ls -A in the requested main WSL terminal pane' : 'Check this disposable session’s browser and terminal' }) } }] }
  } })
  model.listen(0, '127.0.0.1', () => console.log(model.address().port))
  process.stdin.resume().once('end', () => { model.closeAllConnections(); model.close() })
}
export async function startToolsModel(distro, reply, root = '/') {
  const source = await readFile(new URL('./check-model-server.mjs', import.meta.url), 'utf8')
  const script = reply ? ';(' + serve + ')(' + reply + ')' : probe + '\n' + probePane + '\n;(' + serve + ')()'
  const launch = wslLaunch({ ...distro, root }, 'node', ['--input-type=module', '-e', source + '\n' + script])
  const child = spawn(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, windowsHide: true })
  const exited = once(child, 'exit')
  try {
    const port = String((await once(child.stdout, 'data', { signal: AbortSignal.timeout(15000) }))[0]).trim()
    assert.match(port, /^\d+$/)
    return { port, async close() { child.stdin.end(); await exited } }
  } catch (e) { child.kill(); throw e }
}

/**
 * Closes the Linux Copilot tab from its close button. The dialog shows a summary that the Linux worker read from the
 * conversation's own history, and confirming stores it with the closed session. No model is asked for it.
 */
async function checkCloseSummary({ ipc, ui, until, click, capture, tab }) {
  const sessions = async status => (await ipc('listDesktopSessions', { text: '', workspaceId: null, cli: null, status, offset: 0 })).rows
  // This check's own Desktop data holds one conversation: the tab about to close.
  const [open, ...others] = await sessions('open')
  assert.deepEqual([open?.summary, open?.cli, others.length], ['', 'copilot', 0])
  await click(`.session-pane-visible button[data-close-session-id="${tab.id}"]`)
  const text = () => ui("document.querySelector('.close-session-dialog .close-session-summary')?.innerText ?? ''")
  const shown = await until(async () => { const value = await text(); return /Local summary|unavailable/.test(value) && value }, 'close summary in the dialog', 40000)
  await capture('close-summary')
  assert.match(shown, /^Local summary/, 'Linux returned no summary: ' + shown)
  const summary = await ui("document.querySelector('.close-session-dialog .close-session-summary p')?.textContent ?? ''")
  // The first request of this conversation, from the first launch, and the reply to the last one.
  assert.match(summary, /^Run ls -A in the main pane of my Desktop session terminal/)
  assert.match(summary, / · Latest reply — \S/)
  assert.ok(summary.length <= 280)
  await click('.close-session-dialog .danger-button:enabled')
  await until(async () => !(await ipc('getState')).tabs.some(item => item.id === tab.id), 'closed Linux Copilot tab')
  const closed = await until(async () => (await sessions('closed')).find(row => row.id === open.id), 'closed session record')
  assert.equal(closed.summary, summary)
  console.log('Verified the close summary of the Linux Copilot session was read in Linux and saved:', JSON.stringify(summary))
}

/** A Git tab in its own window adds text to the prompt of its Linux session, unsent, after the person confirms in that window. */
async function checkGitWindow({ win, ipc, ui, until, id, tab, confirmPrompt, workdir }) {
  const { BrowserWindow } = await import('electron')
  const { PtySession } = await import('../dist/src/main/pty-session.js')
  const { managedTabs } = await import('../dist/src/main/main-state.js')
  const session = managedTabs.get(tab.id).session
  const write = PtySession.prototype.write
  const pastes = [], enters = []
  PtySession.prototype.write = function (data, source) {
    if (this === session && data.startsWith('\x1b[200~')) pastes.push(data)
    if (this === session && data.includes('\r')) enters.push(data)
    return write.call(this, data, source)
  }
  const windowOf = async toolId => until(async () => {
    for (const candidate of BrowserWindow.getAllWindows()) {
      if (candidate === win || candidate.isDestroyed() || candidate.webContents.isLoading()) continue
      const state = await Promise.race([candidate.webContents.executeJavaScript('window.copilotDesktop?.toolWindowState?.()').catch(() => null), delay(2000)])
      if (state?.tab?.id === toolId) return { window: candidate, state }
    }
  }, 'window of the tool tab')
  const ownTab = async kind => {
    const tools = await ipc('toolsAction', id, { type: 'add', kind })
    const made = tools.projects.find(p => p.profileId === id).tabs.filter(t => t.kind === kind).at(-1)
    await ipc('toolsAction', id, { type: 'pop-out', id: made.id })
    return { id: made.id, ...await windowOf(made.id) }
  }
  const screen = () => ui("document.querySelector('.terminal-pane-active .xterm-rows')?.textContent ?? ''")
  const idle = async () => (await ipc('getState')).tabs.find(item => item.id === tab.id)?.screenActivity === 'idle' && (await screen()).includes('open sidebar')
  let shown
  try {
    const git = await ownTab('git')
    shown = git.window
    const tool = code => git.window.webContents.executeJavaScript(code)
    const present = selector => until(() => tool('Boolean(document.querySelector(' + JSON.stringify(selector) + '))'), 'Git window ' + selector, 40000)
    const press = async selector => { await present(selector); await tool('document.querySelector(' + JSON.stringify(selector) + ').click()') }
    assert.deepEqual([git.state.wsl, git.state.promptTarget?.id, git.state.promptTarget?.manualOnly, git.state.promptTarget?.gitNotesRefused], [true, tab.id, false, false])
    await until(() => tool("Boolean(document.querySelector('.git-review .primary-button:enabled, .git-entry'))"), 'Linux Git in its own window', 40000)
    if (await tool("Boolean(document.querySelector('.git-review .primary-button:enabled'))")) await press('.git-review .primary-button:enabled')
    await press('.git-entry[title^="A.txt"]')
    await until(idle, 'idle Linux Copilot prompt before the Git window adds to it')
    const before = enters.length

    // Cancel in the Git window types nothing.
    let asked = null
    confirmPrompt((owner, options) => { asked = { owner, options }; return 0 })
    await press('.git-diff-add-prompt:enabled')
    await until(() => asked, 'confirmation in the Git window')
    assert.equal(asked.owner, git.window)
    assert.match(asked.options.message, /^Add this text to “.+”\?$/)
    await delay(1000)
    assert.deepEqual(pastes, [])

    // Add puts the diff in the Linux prompt and leaves sending to the person.
    asked = null
    confirmPrompt((owner, options) => { asked = { owner, options }; return 1 })
    await press('.git-diff-add-prompt:enabled')
    await until(() => pastes.length === 1, 'the diff pasted into the Linux prompt', 20000)
    assert.ok(pastes[0].includes('A.txt') && pastes[0].endsWith('\x1b[201~'))
    // The Linux CLI drew the paste in its prompt box: the box is no longer empty, and the session came to the front.
    await until(() => session.idleCopilotPrompt === 'draft' || session.copilotInputFrame?.empty === false, 'the Linux prompt shows the pasted text', 15000)
    await delay(500)
    await writeFile(join(workdir, 'git-window-prompt.png'), (await win.webContents.capturePage()).toPNG())
    await writeFile(join(workdir, 'git-window.png'), (await git.window.webContents.capturePage()).toPNG())
    assert.equal(enters.length, before, 'Desktop never pressed Enter')
    const drawn = await screen()
    await ipc('writeTab', tab.id, '\x03')
    await until(idle, 'Linux Copilot prompt cleared after the paste')
    enters.length = 0

    // What a WSL session cannot take is said, and nothing is typed.
    const insert = request => tool('window.copilotDesktop.insertToolPrompt(' + JSON.stringify({ tabId: tab.id, text: 'Never typed', ...request }) + ')')
    assert.match((await insert({ repoId: 'repo-987654' })).message, /no longer available/)
    assert.match((await insert({ repoId: 'repo-1', resolve: true })).message, /send it yourself/)
    assert.equal(pastes.length, 1)

    // Add notes in this window pastes its request instead of sending it.
    asked = null
    confirmPrompt((owner, options) => { asked = { owner, options }; return 1 })
    const notes = await tool("(() => { const b = document.querySelector('.git-diff-add-notes'); return b ? { disabled: b.disabled, title: b.title } : null })()")
    assert.equal(notes?.disabled, false, 'Add notes in the Git window: ' + JSON.stringify(notes))
    await press('.git-diff-add-notes:enabled')
    await until(() => pastes.length === 2, 'the notes request pasted into the Linux prompt', 20000)
    assert.match(pastes[1], /note/i)
    await until(() => session.idleCopilotPrompt === 'draft' || session.copilotInputFrame?.empty === false, 'the Linux prompt shows the notes request', 15000)
    await delay(500)
    await writeFile(join(workdir, 'git-window-notes.png'), (await win.webContents.capturePage()).toPNG())
    assert.deepEqual(enters, [], 'Desktop never pressed Enter for the notes request')
    await ipc('writeTab', tab.id, '\x03')
    await until(idle, 'Linux Copilot prompt cleared after the notes request')

    // Its own terminal can quote to this session only, with a separate recipient binding.
    const terminal = await ownTab('wsl')
    assert.equal(terminal.state.promptTarget?.id, tab.id)
    assert.ok(terminal.state.promptTarget.terminalRecipient)
    for (const own of [terminal, git]) {
      // The window closes while its own request is still open.
      await own.window.webContents.executeJavaScript('window.copilotDesktop.toolsAction(' + JSON.stringify(id) + ', ' + JSON.stringify({ type: 'close', id: own.id }) + ')').catch(() => {})
      await until(() => own.window.isDestroyed(), 'closed tool window')
    }
    console.log('Verified a Git tab in its own window adds its diff and its notes request to the Linux Copilot prompt, unsent:', JSON.stringify(drawn.slice(-160)))
  } catch (error) {
    // What the two windows showed when the check stopped.
    if (shown && !shown.isDestroyed()) await writeFile(join(workdir, 'git-window-failed.png'), (await shown.webContents.capturePage()).toPNG()).catch(() => {})
    await writeFile(join(workdir, 'git-window-session-failed.png'), (await win.webContents.capturePage()).toPNG()).catch(() => {})
    throw error
  } finally { PtySession.prototype.write = write }
}
export async function checkSessionTools({ win, ipc, ui, until, phase, click, id, live, name, linux, temporary, processes, capture, confirmPrompt, workdir }) {
  const { webContents } = await import('electron')
  const site = createServer((_req, res) => {
    res.setHeader('Content-Type', 'text/html')
    res.end('<p id="value"></p><button id="change">Reveal</button><script>value.textContent="proof-"+crypto.randomUUID();change.onclick=()=>{value.id="success"}</script>')
  })
  site.listen(0, '127.0.0.1')
  await once(site, 'listening')
  try {
    if (phase === 'open') {
      assert.ok((await ipc('listSessionClis', id)).find(c => c.cli === 'copilot')?.version)
      await click('.workspace-new-session:enabled')
      await capture('tools-new-session')
      await click('.input-dialog-actions button[type=submit]:enabled')
    }
    let old
    for (const step of phase === 'open' ? ['open', 'restart'] : ['restore']) {
      if (step === 'restart') await ipc('restartTab', (await live()).id)
      const tab = await until(live, 'Linux Copilot tab')
      if (old) await until(() => linux('removed', temporary, old) === 'true', 'old helper revoked')
      console.log('Checking', step, tab.cliVersion, tab.sessionPermissionPreset)
      assert.equal(tab.wslSessionTools, 'ready')
      assert.ok(processes().some(p => p.session && p.isolated && p.sessionTools === 6 && p.native && !p.leaked))
      await until(async () => (await ipc('getTabBacklog', tab.id)).includes('open sidebar'), 'Linux Copilot prompt')
      const submit = async (prompt, key) => {
        // A restored CLI may still be processing its paste when Enter arrives. Wait for the
        // unique suffix to appear in the prompt, then submit once. Never retry the command.
        await ipc('writeTab', tab.id, taskPasteSequence(prompt + ' ' + key))
        await until(async () => stripScreen((await ipc('getTabSnapshot', tab.id)).data).replace(/\s/g, '').includes(key), 'CLI prompt echo for ' + key)
        await delay(450)
        await ipc('writeTab', tab.id, '\r')
      }
      const shared = await ipc('toolTerminal', id, { action: 'create', kind: 'wsl' })
      await ipc('toolsAction', id, { type: 'promote', id: shared.id })
      const terminal = await ipc('toolTerminal', id, { action: 'create', kind: 'wsl' })
      const split = await ipc('toolTerminal', id, { action: 'split', id: terminal.id })
      const marker = linux('pane-marker', temporary, step)
      const paneKey = 'wsl-pane-' + step
      const read = (target, cursor = 0) => ipc('toolTerminal', id, { action: 'read', id: target.id, cursor })
      const before = await read(terminal)
      await delay(1200)
      await submit('Run ls -A in the main pane of my Desktop session terminal and read back its output.', paneKey)
      const listing = JSON.parse(await until(() => linux('tools-result', temporary, paneKey), 'CLI terminal listing', 60000))
      assert.equal(listing.error, undefined)
      assert.deepEqual(listing.discovered, Array(8).fill(true), 'CLI received the terminal instructions before the first tool request')
      assert.equal(listing.guide, true)
      assert.equal(listing.id, terminal.id)
      assert.equal(listing.generation, before.generation)
      assert.ok(listing.cursor >= before.cursor)
      assert.equal(listing.marker, marker)
      assert.equal(listing.command, true)
      const fresh = await read(terminal, listing.cursor)
      assert.equal(fresh.generation, before.generation)
      assert.equal(fresh.start, listing.cursor)
      assert.ok(fresh.output.includes(marker))
      assert.equal(fresh.output.match(/ls -A/g)?.length, 1)
      for (const sibling of [split, shared]) {
        const { output } = await read(sibling)
        assert.ok(!output.includes(marker) && !output.includes('ls -A'))
      }
      await until(async () => (await ipc('getTabBacklog', tab.id)).includes('The main pane listed ' + marker), 'CLI readback from the tool response')
      console.log('Verified CLI sent ls -A once to the main pane and read it back, isolated from split and shared panes:', step, marker)
      // The main-process backlog reaches us before the visible terminal repaints.
      await delay(450)
      await capture('terminal-' + step)
      const url = 'http://127.0.0.1:' + site.address().port + '/wsl-check-' + step
      await ipc('toolsAction', id, { type: 'add', kind: 'browser', url })
      const page = await until(() => webContents.getAllWebContents().find(c => c.getURL() === url && !c.isLoading()), 'real session browser')
      const expected = await page.executeJavaScript('document.querySelector("#value").textContent')
      assert.match(expected, /^proof-/)
      const key = 'wsl-tools-' + step
      await delay(1200)
      if (step === 'open') win.hide()
      await submit('shared=' + shared.id, key)
      if (step === 'open') {
        await until(() => linux('tools-result', temporary, key + '-hidden'), 'hidden browser screenshot response')
        win.showInactive()
      }
      const result = JSON.parse(await until(() => linux('tools-result', temporary, key), 'Copilot bash tool results', 75000))
      console.log(step, result)
      assert.deepEqual([result.BROWSER, result.TERMINAL], [undefined, undefined])
      assert.equal(result.session, true)
      assert.deepEqual(result.discovered, Array(8).fill(true), 'Linux CLI received the session helpers and rollback instructions')
      assert.equal(result.page, expected)
      if (step === 'open') assert.equal(result.hiddenReason, true)
      assert.equal(result.rejectionClean, true)
      assert.equal(result.test, 'passed')
      assert.equal(result.report, true)
      assert.equal(await page.executeJavaScript('Boolean(document.querySelector("#success"))'), true)
      assert.deepEqual([result.frames, result.targets, result.activity, result.screenshot, result.refusedOverwrite, result.refusedMount],
        [true, true, true, true, true, true])
      assert.equal(result.terminalCount, 2)
      assert.equal(result.split, split.id)
      const pane = await ipc('toolTerminal', id, { action: 'read', id: split.id })
      assert.ok(pane.output.includes('split-' + name))
      assert.equal(result.terminal, terminal.id)
      assert.equal(result.refusedClose, true)
      assert.equal(result.refusedShared, true)
      assert.equal(result.refusedOther, true)
      const workspace = await ipc('toolTerminal', id, { action: 'read', id: shared.id })
      assert.ok(!workspace.output.includes('forbidden-input'))
      assert.ok(result.answer?.startsWith('answer-' + name + '-'))
      const observed = await ipc('toolTerminal', id, { action: 'read', id: terminal.id })
      assert.ok(observed.output.includes(result.answer))
      assert.ok(!observed.output.includes('split-' + name) && !pane.output.includes(result.answer))
      assert.notEqual(result.helper, old)
      old = result.helper
      await until(async () => (await ipc('getTabBacklog', tab.id)).includes('Checks returned for ' + key), 'completed CLI tool turn')
      await capture('tools-' + step)
      // Desktop puts the page on the Windows clipboard and sends Alt+V. The Linux CLI reads the image itself.
      const unsent = 'Check the captured browser and terminal results.'
      // The rendered rows, because the snapshot keeps what the CLI drew earlier.
      const screen = () => ui("document.querySelector('.terminal-pane-active .xterm-rows')?.textContent ?? ''")
      const idle = async () => { const rows = await screen(); return rows.includes('open sidebar') && !rows.includes('[image: ') }
      await until(idle, 'idle Linux Copilot prompt before the screenshot')
      assert.ok(!(await ipc('getTabBacklog', tab.id)).includes(unsent))
      const browser = '.tool-browser-host:not([hidden])'
      await click(browser + ' [aria-label="More browser controls"]')
      await click(browser + ' .browser-controls [aria-label="Attach screenshot to the prompt"]:enabled')
      await until(async () => (await screen()).includes('[image: '), 'Linux Copilot shows the screenshot in its prompt', 30000)
      const notice = await ui(`document.querySelector('${browser} .browser-notice[role="status"]')?.textContent ?? ''`)
      assert.match(notice, /Windows clipboard and Alt\+V sent.*Wait until the image appears in the prompt/)
      await capture('screenshot-' + step)
      // Nothing was sent: Ctrl+C drops the draft, so the image cannot join a later prompt.
      await ipc('writeTab', tab.id, '\x03')
      await until(idle, 'Linux Copilot prompt cleared')
      assert.ok(!(await ipc('getTabBacklog', tab.id)).includes(unsent), 'the screenshot was never submitted')
      console.log('Verified Attach screenshot reached the Linux Copilot prompt:', step)
      await ipc('toolTerminal', id, { action: 'close', id: shared.id })
      await ipc('toolTerminal', id, { action: 'close', id: terminal.id })
      const project = (await ipc('toolsState')).projects.find(p => p.profileId === id)
      await ipc('toolsAction', id, { type: 'close', id: project.tabs.find(t => t.pageId === page.id).id })
      if (step === 'restore') {
        if (confirmPrompt) await checkGitWindow({ win, ipc, ui, until, id, tab, confirmPrompt, workdir })
        await checkCloseSummary({ ipc, ui, until, click, capture, tab })
      }
    }
  } finally { site.closeAllConnections(); site.close() }
}
