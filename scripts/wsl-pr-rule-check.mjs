// Opt in with a registered distribution name: node scripts/wsl-pr-rule-check.mjs Ubuntu [--trusted]
// Runs the built app against real WSL and the Linux Copilot CLI found there, with a disposable Linux home and repository,
// a pretend GitHub and a loopback model. It proves that an Automation rule on new pull requests starts one review in a
// WSL project: refused while Linux gh is not signed in, started by Start PR review, in a worktree of the default branch no CLI
// has seen before. Copilot then asks whether to trust that folder, and the prompt reaches the model after a person says
// yes. With --trusted, the project's worktrees folder is trusted beforehand, and the prompt must arrive with no key press.
// The pretend GitHub then returns a submitted review with this launch's marker. No real review is posted.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { listWslDistributions, wslLaunch } from '../dist/src/main/wsl-process.js'

const trusted = process.argv.includes('--trusted')
const [name, workdir, temporary, port] = process.argv.slice(2).filter(arg => arg !== '--trusted')
const distro = (await listWslDistributions()).find(d => d.name === name)
if (!distro) throw new Error('Pass the name of a registered WSL distribution.')

/** Runs in Linux Node. */
function fixture() {
  const fs = require('node:fs')
  const { execFileSync } = require('node:child_process')
  const [, action, path] = process.argv
  const base = action === 'create' ? fs.mkdtempSync('/tmp/desktop-wslpr-') : path
  if (!/^\/tmp\/desktop-wslpr-[a-zA-Z0-9]{6}$/.test(base) || fs.realpathSync(base) !== base) throw Error('Invalid test directory.')
  const root = base + '/repo', bin = base + '/.local/bin'
  const identity = { GIT_AUTHOR_NAME: 'Check', GIT_AUTHOR_EMAIL: 'check@example.invalid', GIT_COMMITTER_NAME: 'Check', GIT_COMMITTER_EMAIL: 'check@example.invalid' }
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: '1', ...identity } })
  const running = () => fs.readdirSync('/proc').filter(pid => /^\d+$/.test(pid)).flatMap(pid => {
    try {
      const cwd = fs.readlinkSync('/proc/' + pid + '/cwd')
      if (cwd !== base && !cwd.startsWith(base + '/')) return []
      return [{ pid, cwd, args: fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0').filter(Boolean) }]
    } catch { return [] }
  })
  if (action === 'create') try {
    fs.mkdirSync(root)
    git('init', '-q', '-b', 'main')
    fs.writeFileSync(root + '/a.txt', 'default branch\n')
    git('add', '.'); git('commit', '-q', '-m', 'init')
    const main = git('rev-parse', 'HEAD').trim()
    git('remote', 'add', 'origin', 'https://github.com/owner/repo.git')
    git('update-ref', 'refs/remotes/origin/main', main)
    // The project itself is on a pull request's code.
    git('switch', '-q', '-c', 'fork-code')
    fs.writeFileSync(root + '/a.txt', 'fork code\n')
    git('commit', '-q', '-am', 'fork')
    fs.mkdirSync(bin, { recursive: true })
    fs.symlinkSync(process.execPath, bin + '/node')
    // This executable serves the bundled Linux worker. Discovery is signed in.
    // Only the preflight account probe fails between opening the PR and retrying.
    function gh(main) {
      const fs = require('node:fs')
      const base = require('node:path').resolve(__dirname, '../..')
      const args = process.argv.slice(2)
      if (args[0] !== 'api' || args[args.indexOf('--hostname') + 1] !== 'github.com') process.exit(1)
      if (args[1] === 'user' && args.includes('--jq')) {
        if (fs.existsSync(base + '/refuse-preflight')) process.exit(1)
        return console.log('8')
      }
      const path = args[3]
      const data = {
        user: { id: 8, login: 'viewer' },
        'users/author': { id: 7, login: 'author' },
        'repos/owner/repo': { full_name: 'owner/repo', default_branch: 'main' },
        'repos/owner/repo/commits/main': { sha: main },
      }
      if (path === 'repos/owner/repo/pulls?state=open&per_page=100' && args.includes('--paginate') && args.includes('--slurp')) {
        const file = base + '/pulls.json'
        return console.log(JSON.stringify([fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : []]))
      }
      if (path === 'repos/owner/repo/pulls/1/reviews?per_page=100' && args.includes('--paginate') && args.includes('--slurp')) {
        const marker = fs.readFileSync(base + '/review', 'utf8')
        return console.log(JSON.stringify([[{ state: 'COMMENTED', user: { id: 8 }, submitted_at: new Date().toISOString(),
          pull_request_url: 'https://api.github.com/repos/owner/repo/pulls/1', commit_id: main,
          body: 'Review complete with findings\nCheck the test fixture.\n<!-- ' + marker + ' -->' }]]))
      }
      if (!Object.hasOwn(data, path)) process.exit(1)
      console.log(JSON.stringify(data[path]))
    }
    fs.writeFileSync(bin + '/gh', '#!' + process.execPath + '\n(' + gh.toString() + ')(' + JSON.stringify(main) + ')\n', { mode: 0o755 })
    fs.symlinkSync(execFileSync('sh', ['-c', 'command -v copilot'], { encoding: 'utf8' }).trim(), bin + '/copilot')
    return process.stdout.write(JSON.stringify({ base, main }))
  } catch (error) { fs.rmSync(base, { recursive: true, force: true }); throw error }
  if (action === 'trust') {
    fs.mkdirSync(base + '/copilot-home', { recursive: true })
    return fs.writeFileSync(base + '/copilot-home/config.json', JSON.stringify({ trustedFolders: [root + '.worktrees'] }))
  }
  if (action === 'open') {
    fs.writeFileSync(base + '/refuse-preflight', '')
    const pull = { id: 1, number: 1, state: 'open', title: 'A change', draft: false,
      created_at: new Date(Date.now() + 1_000).toISOString(), user: { id: 7 }, head: { repo: { id: 99 } } }
    fs.writeFileSync(base + '/next.json', JSON.stringify([pull]))
    return fs.renameSync(base + '/next.json', base + '/pulls.json')
  }
  if (action === 'gh') return fs.unlinkSync(base + '/refuse-preflight')
  if (action === 'review') {
    const prompt = running().flatMap(p => p.args).find(arg => arg.startsWith('--interactive='))
    const marker = prompt?.match(/desktop-review:[0-9a-f]{32}/)?.[0]
    if (!marker) throw Error('Missing rule review marker')
    return fs.writeFileSync(base + '/review', marker)
  }
  if (action === 'processes') return process.stdout.write(JSON.stringify(running()))
  if (action === 'worktrees') return process.stdout.write(git('worktree', 'list', '--porcelain'))
  if (action === 'cleanup') {
    for (const entry of running()) try { process.kill(Number(entry.pid), 'SIGKILL') } catch { /* already gone */ }
    return fs.rmSync(base, { recursive: true, force: true })
  }
  throw Error('Unknown action ' + action)
}
function linux(action, path) {
  const launch = wslLaunch({ ...distro, root: '/' }, 'node', ['-e', '(' + fixture.toString() + ')()', action, ...(path ? [path] : [])])
  return execFileSync(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, encoding: 'utf8', timeout: 30_000, windowsHide: true })
}
/** Runs in Linux Node. It prints its port, then each user message it is sent. The first answer asks for a shell command. */
function serve() {
  let asked = 0
  const model = createCheckModelServer({ reply(request) {
    const messages = request.messages ?? []
    const content = JSON.stringify(messages.findLast(m => m.role === 'user')?.content ?? '')
    if (!content.includes('github.com/owner/repo/pull/1')) return undefined
    console.log(JSON.stringify({ prompt: content.slice(0, 20_000), tools: (request.tools ?? []).map(t => t.function?.name) }))
    if (asked++ || !request.tools?.some(t => t.function?.name === 'bash')) return undefined
    return { role: 'assistant', content: null, tool_calls: [{ id: 'review-1', type: 'function', function: { name: 'bash',
      // Some CLI versions run a command that only reads without asking, so this one writes.
      arguments: JSON.stringify({ command: 'touch review-check.txt', description: 'Write a file' }) } }] }
  } })
  model.listen(0, '127.0.0.1', () => console.log(model.address().port))
  process.stdin.resume().once('end', () => { model.closeAllConnections(); model.close() })
}
async function until(check, label, timeout = 30_000) {
  const end = Date.now() + timeout
  do {
    const value = await check()
    if (value) return value
    await delay(200)
  } while (Date.now() < end)
  throw new Error('Timed out waiting for ' + label)
}

if (!process.versions.electron) {
  const directory = resolve('test-results/wsl-pr-rule/' + (trusted ? 'trusted-' : 'run-') + Date.now())
  await mkdir(directory, { recursive: true })
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const electron = (await import('electron')).default
  const { base, main } = JSON.parse(linux('create'))
  let model
  try {
    if (trusted) linux('trust', base)
    const source = await readFile(new URL('./check-model-server.mjs', import.meta.url), 'utf8')
    const launch = wslLaunch({ ...distro, root: '/' }, 'node', ['--input-type=module', '-e', source + '\n;(' + serve + ')()'])
    model = spawn(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, windowsHide: true })
    let heard = ''
    model.stdout.setEncoding('utf8').on('data', data => { heard += data })
    const listening = await until(() => /^(\d+)\n/.exec(heard)?.[1], 'the loopback model')
    const child = spawn(electron, [fileURLToPath(import.meta.url), name, directory, base, listening, ...(trusted ? ['--trusted'] : [])], { env: { ...env, WSL_RULE_MAIN: main }, stdio: 'inherit', windowsHide: true })
    const timer = setTimeout(() => { console.error('Timed out'); child.kill() }, 240_000)
    const code = await new Promise((done, reject) => { child.once('error', reject); child.once('exit', done) }).finally(() => clearTimeout(timer))
    const requests = heard.split('\n').slice(1).filter(Boolean).map(line => JSON.parse(line))
    await writeFile(join(directory, 'model-requests.json'), JSON.stringify(requests, null, 2))
    assert.equal(code, 0, 'the app failed. Evidence: ' + directory)
    assert.ok(requests.length, 'the review prompt reached the model')
    assert.match(requests[0].prompt, /once, at its current head\. A Desktop automation rule started this/)
    console.log('Verified: the model received the review prompt; the skill text was ' + (/Review a pull request|## /.test(requests[0].prompt) ? 'expanded with it' : 'NOT part of that message'))
    await until(() => JSON.parse(linux('processes', base)).length === 0, 'Linux sessions and helpers to stop')
    console.log('PASS: a new pull request started one review in a WSL project in ' + name + '. Evidence: ' + directory)
  } finally {
    if (model) { model.stdin.end(); await Promise.race([once(model, 'exit'), delay(5_000)]); model.kill() }
    linux('cleanup', base)
  }
} else {
  const { app, BrowserWindow, dialog } = await import('electron')
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
  assert.match(temporary, /^\/tmp\/desktop-wslpr-\w{6}$/)
  assert.match(port, /^\d{1,5}$/)
  const main = process.env.WSL_RULE_MAIN
  const { registerHooks } = await import('node:module')
  const url = file => new URL('../dist/src/main/' + file, import.meta.url).href
  // The production executable, argv and folder are kept. Only the Linux home, the model and the CLI's account are the test's.
  const isolated = {
    './wsl-process.js': `
      import * as real from ${JSON.stringify(url('wsl-process.js'))}
      export * from ${JSON.stringify(url('wsl-process.js'))}
      export function wslLaunch(...args) {
        const actual = real.wslLaunch(...args), index = actual.args.indexOf('--exec')
        if (index < 0) throw Error('Expected a native WSL launch.')
        actual.args.splice(index + 1, 0, '/usr/bin/env', ${JSON.stringify('HOME=' + temporary)}, ${JSON.stringify('COPILOT_HOME=' + temporary + '/copilot-home')}, 'COPILOT_DISABLE_KEYTAR=1',
          'COPILOT_OFFLINE=true', 'COPILOT_AUTO_UPDATE=false', 'COPILOT_PROVIDER_TYPE=openai', ${JSON.stringify('COPILOT_PROVIDER_BASE_URL=http://127.0.0.1:' + port + '/v1')}, 'OPENAI_API_KEY=local-check-only', 'COPILOT_MODEL=ui-check-model')
        return actual
      }`,
    './workflow-github.js': `
      export * from ${JSON.stringify(url('workflow-github.js'))}
      export async function githubCliApi() { throw new Error('WSL rules must use Linux GitHub discovery') }`,
  }
  registerHooks({ resolve(specifier, context, next) {
    // The replacement itself imports the real module by its full address.
    return isolated[specifier] ? { shortCircuit: true, url: 'data:text/javascript,' + encodeURIComponent(isolated[specifier]) } : next(specifier, context)
  } })
  const data = join(workdir, 'userdata')
  await mkdir(data, { recursive: true })
  app.setPath('userData', data)
  app.setPath('documents', workdir)
  process.env.COPILOT_HOME = join(workdir, 'copilot-home')
  process.env.COPILOT_DISABLE_KEYTAR = '1'
  process.env.PATH = join(process.env.SystemRoot, 'System32')
  for (const key of ['APPDATA', 'ProgramFiles', 'ProgramW6432']) process.env[key] = workdir
  await mkdir(process.env.COPILOT_HOME, { recursive: true })
  const root = temporary + '/repo'
  const { DEFAULT_DESKTOP_CONFIG, writeDesktopConfig, createWorkspaceProfile } = await import('../dist/src/main/desktop-config.js')
  const project = createWorkspaceProfile({ ...distro, root }, 'full-access')
  await writeDesktopConfig(join(data, 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG, profiles: [{ ...project, manualSessionStart: true }],
    closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false })
  dialog.showErrorBox = (title, content) => { console.error(title, content); app.exit(1) }
  dialog.showMessageBox = async (owner, options) => {
    const asked = options ?? owner
    console.error('Unexpected dialog: ' + JSON.stringify({ title: asked.title, message: asked.message, detail: asked.detail }))
    return { response: asked.cancelId ?? 0, checkboxChecked: false }
  }
  let win
  const ui = code => win.webContents.executeJavaScript(code)
  const ipc = (method, ...args) => ui('window.copilotDesktop.' + method + '(...' + JSON.stringify(args).replaceAll('null', 'undefined') + ')')
  const capture = async file => writeFile(join(workdir, file + '.png'), (await win.webContents.capturePage()).toPNG())
  const automation = async () => (await ipc('getState')).workflowAutomation
  const clis = () => JSON.parse(linux('processes', temporary)).filter(p => p.args.some(arg => arg.startsWith('--interactive=')))

  async function run() {
    await import('../dist/src/main/main.js')
    await app.whenReady()
    win = await until(() => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('index.html')), 'main window')
    win.webContents.setBackgroundThrottling(false)
    win.setContentSize(1360, 1000)
    if (!win.isVisible()) win.showInactive()
    const id = (await until(async () => (await ipc('getState')).profiles.find(p => p.wsl?.root === root), 'WSL workspace')).id
    await until(() => ui(`(() => { const s = document.querySelector('.workflow-automations summary'); s?.click(); return Boolean(s) })()`), 'the Automation panel')
    await until(() => ui(`Boolean(Array.from(document.querySelectorAll('.workflow-automations option')).find(o => /\\(WSL\\)/.test(o.textContent)))`), 'the WSL project in the panel')
    await ipc('configureAutomation', id, 'owner/repo', 'opened-pr', ['author'], null, null, { cli: 'copilot', model: '', reasoningEffort: '' })
    const [rule] = (await automation()).rules
    await ipc('automationAction', rule.id, 'automatic', rule.revision, rule.capacity.version, false)
    linux('open', temporary)

    const refused = await until(async () => (await automation()).previews.find(p => p.refusal), 'the refusal for the signed-out gh', 150_000)
    assert.match(refused.refusal, /^Sign in to GitHub CLI in this WSL distribution/)
    assert.equal(refused.needsPerson, 'start')
    assert.equal(linux('worktrees', temporary).match(/^worktree /gm).length, 1, 'nothing was created')
    await capture('1-refused')
    console.log('Verified: while Linux gh is signed out nothing is created and the panel says ' + JSON.stringify(refused.refusal))

    linux('gh', temporary)
    await until(() => ui(`(() => { const b = Array.from(document.querySelectorAll('.workflow-automations button')).find(b => b.textContent === 'Start PR review'); if (!b || b.disabled) return false; b.click(); return true })()`), 'Start PR review')
    const started = await until(async () => {
      const [preview] = (await automation()).previews
      if (preview.refusal !== refused.refusal || preview.state === 'uncertain') throw new Error('Not started: ' + JSON.stringify(preview))
      return preview.state === 'started' ? preview : null
    }, 'the review to start', 120_000)
    const folder = root + '.worktrees/' + started.worktreeName
    const tab = (await ipc('getState')).tabs.find(t => t.wslWorktree?.path === folder)
    assert.equal(tab.title, 'Review PR #1')
    const cli = await until(() => clis()[0], 'the Linux CLI')
    assert.equal(cli.cwd, folder)
    assert.equal(cli.args.some(arg => /allow-all|yolo/.test(arg)), false, 'the full-access project still starts a review without it')
    assert.match(linux('worktrees', temporary), new RegExp('HEAD ' + main + '\\nbranch refs/heads/' + started.worktreeName), 'the default branch, not the code the project is on')
    console.log('Verified: one review runs in ' + folder + ' at the default branch, with ' + JSON.stringify(cli.args.filter(arg => arg.startsWith('--') && !arg.startsWith('--interactive'))))

    // Nobody types or clicks from here on. What the terminal then shows is what a person would find.
    const text = async () => (await ipc('getTabBacklog', tab.id)).replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?>=]*[a-zA-Z]|\x1b[()][A-Z0-9]/g, '')
    const asks = /Confirm folder trust/, permission = /Do you want to run this command|Do you want to allow/i
    const first = await until(async () => { const now = await text(); return asks.test(now) || permission.test(now) ? now : null }, 'the CLI to ask something', 60_000)
    await capture('2-first')
    assert.equal(asks.test(first), !trusted, 'Copilot asks about a folder it does not trust, and only then')
    if (!trusted) {
      assert.equal((await automation()).rules[0].capacity.active, 1, 'the question keeps the slot')
      // As a person would, with the answer that is selected.
      await ipc('writeTab', tab.id, '\r')
    }
    await until(async () => permission.test(await text()), 'the permission question for the first command', 60_000)
    const screen = await text()
    await writeFile(join(workdir, 'terminal.txt'), screen)
    await ipc('activateTab', tab.id).catch(() => {})
    await delay(1_500)
    await capture('3-review')
    const live = (await ipc('getState')).tabs.find(t => t.id === tab.id)
    console.log('Folder trust question shown: ' + asks.test(first) + '; permission question shown; tab status: ' + live.status + ', activity: ' + live.activity)
    console.log('Slots in use: ' + (await automation()).rules[0].capacity.active)
    assert.equal((await automation()).rules[0].capacity.active, 1, 'a review that waits for a permission keeps its slot')
    // Make the simulated result available before the final idle transition, as a real post would be.
    linux('review', temporary)
    await ipc('writeTab', tab.id, '\r')
    await until(async () => (await automation()).rules[0].capacity.active === 0, 'the finished review to free its slot', 60_000)
    await capture('4-finished')
    console.log('Verified: the slot was held while it waited and freed when the review finished')
    win.hide()
    await until(async () => !(await ipc('getState')).tabs.some(t => t.id === tab.id), 'the verified idle review to close', 60_000)
    assert.ok(linux('worktrees', temporary).includes(folder))
    console.log('Verified: the submitted review closed its original tab and kept the worktree')
    app.quit()
  }
  void run().catch(async error => {
    console.error(error)
    if (win) {
      await capture('failure').catch(() => {})
      const tab = await ipc('getState').then(state => state.tabs.find(t => t.wslWorktree)).catch(() => null)
      if (tab) await ipc('getTabBacklog', tab.id).then(text => writeFile(join(workdir, 'terminal-raw.txt'), text)).catch(() => {})
    }
    app.exit(1)
  })
}
