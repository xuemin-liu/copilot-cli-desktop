// Opt in with a registered distribution name. --meetings also exercises the CLI with a Linux loopback mock model.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { stripVTControlCharacters as stripScreen } from 'node:util'
import { listWslDistributions, wslLaunch } from '../dist/src/main/wsl-process.js'
import { PR_WORKFLOW_SKILL_NAMES } from '../dist/src/main/bundled-skills.js'
import { WORKFLOW_CLI_VERSION, isWorkflowCliVersion } from '../dist/src/main/workflow-capabilities.js'
import { checkHosting, checkMeeting, checkReviewHosting, startMeetingModel } from './wsl-meeting-check.mjs'
import { localReviewProvider } from './wsl-local-review-check.mjs'
import { startReviewForge } from './wsl-pr-check.mjs'
import { checkDiffQuestions, diffQuestionReply } from './git-questions-check.mjs'
import { checkSessionTools, startToolsModel } from './wsl-session-tools-check.mjs'
import { checkCopilotHistory, historyModelCheck, historyReply } from './wsl-session-history-check.mjs'

const [name, phase, workdir, temporary] = process.argv.slice(2)
const chatOnly = phase === '--meeting-chat' || process.argv[7] === '--meeting-chat'
const localReview = phase === '--local-review' || process.argv[7] === '--local-review'
const reviewOnly = localReview || chatOnly || phase === '--review-meetings' || process.argv[7] === '--review-meetings'
const gitQuestions = phase === '--git-questions' || process.argv[7] === '--git-questions'
const gitPrompts = gitQuestions || phase === '--git-prompts' || process.argv[7] === '--git-prompts'
const historyOnly = phase === '--session-history' || process.argv[7] === '--session-history'
const toolsOnly = historyOnly || gitPrompts || phase === '--tools' || process.argv[7] === '--tools'
assert.equal(process.platform, 'win32', 'This check needs Windows and a local WSL distribution.')
assert.ok(name, 'Pass the distribution name, for example Rocky10.')
const distro = (await listWslDistributions()).find(d => d.name === name)
assert.ok(distro, 'Choose an installed WSL distribution.')
const projectName = "Project $x & 'one' \"two\" 世界"
const location = folder => folder + '/' + projectName

// This function runs in Linux Node. Keep all writes, hooks and Git configuration under the private fixture.
function fixture() {
  const fs = require('node:fs')
  const { execFileSync } = require('node:child_process')
  const [, action, name, path] = process.argv
  const base = action === 'create' ? fs.mkdtempSync('/tmp/desktop-wsl-') : path
  if (!/^\/tmp\/desktop-wsl-[a-zA-Z0-9]{6}$/.test(base) || fs.realpathSync(base) !== base || name.includes('/')) throw Error('Invalid test directory.')
  const root = base + '/' + name
  const git = (...args) => execFileSync('git', args, { cwd: root, env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: '1' } })
  if (action === 'home') return process.stdout.write(fs.realpathSync(require('node:os').homedir()))
  if (action === 'cleanup') {
    fs.rmSync(base, { recursive: true })
    return
  }
  if (action === 'conversations') {
    const store = base + '/copilot-home/session-state/'
    return process.stdout.write(JSON.stringify(fs.readdirSync(store).filter(id => fs.existsSync(store + id + '/events.jsonl'))))
  }
  if (action === 'model-calls') return process.stdout.write(String(fs.statSync(base + '/model-calls').size))
  if (action === 'tools-home') {
    const bin = base + '/.local/bin'
    fs.mkdirSync(bin, { recursive: true })
    fs.symlinkSync(process.execPath, bin + '/node')
    const cli = process.argv[4] || execFileSync('sh', ['-c', 'command -v copilot'], { encoding: 'utf8' }).trim()
    if (!cli.startsWith('/')) throw Error('Pass an absolute Linux Copilot CLI path')
    fs.symlinkSync(cli, bin + '/copilot')
    return
  }
  if (action === 'personal-skill') {
    const home = base + '/copilot-home'
    const path = home + '/skills/browser-fixture'
    if (!fs.existsSync(path)) return process.stdout.write('absent')
    const list = JSON.parse(execFileSync(base + '/.local/bin/copilot', ['skill', 'list', '--json'], {
      cwd: root, env: { PATH: base + '/.local/bin:/usr/bin:/bin', HOME: base, COPILOT_HOME: home, COPILOT_AUTO_UPDATE: 'false', COPILOT_DISABLE_KEYTAR: '1' },
    }))
    return process.stdout.write(JSON.stringify({
      discovered: list.some(item => item.name === 'browser-fixture' && item.enabled && item.path === path),
      guide: fs.readFileSync(path + '/SKILL.md', 'utf8'), bytes: [...fs.readFileSync(path + '/assets/example.bin')],
    }))
  }
  if (action === 'pane-marker') {
    const step = process.argv[4]
    if (!['open', 'restart', 'restore'].includes(step)) throw Error('Unexpected terminal check')
    const marker = '.' + step + '-' + require('node:crypto').randomUUID().slice(0, 8)
    fs.writeFileSync(root + '/' + marker, '', { flag: 'wx' })
    return process.stdout.write(marker)
  }
  if (action === 'tools-result') {
    const file = base + '/copilot-home/' + process.argv[4] + '.json'
    return process.stdout.write(fs.existsSync(file) ? fs.readFileSync(file) : '')
  }
  if (action === 'commit-all') {
    git('add', '-A')
    return git('commit', '-qm', 'Commit of the notes check')
  }
  if (action === 'create') {
    try {
      fs.mkdirSync(root)
      fs.mkdirSync(root + '/Nested')
      fs.writeFileSync(root + '/A.txt', 'Upper\n')
      fs.writeFileSync(root + '/a.txt', 'lower\n')
      fs.writeFileSync(root + '/large.txt', Buffer.alloc(2 * 1024 * 1024 + 1, 'a'))
      fs.writeFileSync(base + '/private', 'outside')
      fs.symlinkSync('../private', root + '/outside.txt')
      git('init', '-q', '-b', 'main')
      git('config', 'user.name', 'Desktop check')
      git('config', 'user.email', 'check@example.invalid')
      git('config', 'commit.gpgSign', 'false')
      git('config', 'core.hooksPath', '.git/hooks')
      fs.mkdirSync(root + '/.git/hooks', { recursive: true })
      fs.writeFileSync(root + '/.git/hooks/pre-commit', '#!/bin/sh\nprintf ok > .git/ran-hook\n', { mode: 0o700 })
      process.stdout.write(base)
    } catch (error) { fs.rmSync(base, { recursive: true }); throw error }
    return
  }
  if (action === 'move') {
    // An empty tab may have no event log until the first prompt. Exercise --resume without
    // submitting one. Seed just the start event in that tab's isolated store while Desktop is closed.
    const id = process.argv[4]
    if (!/^[a-f0-9-]{36}$/.test(id)) throw Error('Invalid test session ID')
    const folder = base + '/copilot-home/session-state/' + id
    if (fs.realpathSync(folder) !== folder) throw Error('Invalid session fixture directory')
    if (!fs.existsSync(folder + '/events.jsonl')) {
      const timestamp = new Date().toISOString()
      const event = { id: require('node:crypto').randomUUID(), timestamp, parentId: null, type: 'session.start',
        data: { sessionId: id, startTime: timestamp, version: 1, copilotVersion: '1.0.104', producer: 'copilot-agent', context: { cwd: root } } }
      fs.writeFileSync(folder + '/events.jsonl', JSON.stringify(event) + '\n', { flag: 'wx' })
    }
    return fs.renameSync(root, root + '.moved')
  }
  if (action === 'recover') return fs.renameSync(root + '.moved', root)
  if (action === 'git-prompts' || action === 'git-questions') {
    if (action === 'git-questions') {
      fs.writeFileSync(root + '/A.txt', 'Upper\nreturn counter\n')
      fs.writeFileSync(root + '/other.txt', 'Another file\n')
      for (const name of ['git-note-fixture-a', 'git-note-fixture-b']) {
        const path = base + '/copilot-home/skills/' + name
        fs.mkdirSync(path, { recursive: true })
        fs.writeFileSync(path + '/SKILL.md', '---\nname: ' + name + '\ndescription: Test a Git note follow-up\n---\nReply with a short answer.')
      }
    }
    git('add', 'A.txt', ...(action === 'git-questions' ? ['other.txt'] : []))
    if (action === 'git-questions') {
      fs.writeFileSync(root + '/other.txt', 'Another file changed\n')
      fs.writeFileSync(root + '/logo.bin', Buffer.from([0, 1, 2, 3]))
    }
    return fs.writeFileSync(root + '/A.txt', 'Upper\nreturn counter + 42\n')
  }
  if (action === 'trust') {
    fs.mkdirSync(base + '/copilot-home')
    for (const text of ['wsl-opening', 'wsl-answer', 'wsl-agreed']) fs.writeFileSync(base + '/copilot-home/' + text, text)
    return fs.writeFileSync(base + '/copilot-home/config.json', JSON.stringify({ trustedFolders: [root] }), { flag: 'wx' })
  }
  if (action === 'discard-setup') {
    fs.writeFileSync(root + '/large.txt', 'unstaged over index')
    fs.writeFileSync(root + '/A.txt', 'upper edit')
    fs.unlinkSync(root + '/a.txt')
    fs.writeFileSync(root + '/keep-1', 'one')
    fs.writeFileSync(root + '/keep-2', 'two')
    return
  }
  if (action === 'stale') return fs.writeFileSync(root + '/keep-3', 'three')
  if (action === 'discard-state') {
    const recovery = base + '/.copilot-desktop-git-discarded'
    const copies = []
    for (const dir of fs.existsSync(recovery) ? fs.readdirSync(recovery) : []) {
      const path = recovery + '/' + dir
      for (const folder of [recovery, path]) {
        if (fs.realpathSync(folder) !== folder || (fs.statSync(folder).mode & 0o777) !== 0o700) throw Error('Unsafe backup')
      }
      if (JSON.parse(fs.readFileSync(path + '/manifest.json')).repository !== root) throw Error('Wrong backup repository')
      for (const file of fs.readdirSync(path + '/files')) copies.push(fs.readFileSync(path + '/files/' + file, 'utf8'))
    }
    const size = fs.statSync(root + '/large.txt').size
    return process.stdout.write(JSON.stringify({
      copies: copies.sort(), size, index: Number(git('cat-file', '-s', ':large.txt')),
      upper: fs.readFileSync(root + '/A.txt', 'utf8'), lower: fs.existsSync(root + '/a.txt') && fs.readFileSync(root + '/a.txt', 'utf8'),
      untracked: fs.readdirSync(root).filter(file => file.startsWith('keep-')).sort(),
    }))
  }
  if (action === 'review-tree') {
    git('add', 'A.txt', 'a.txt', 'large.txt')
    git('commit', '-q', '-m', 'Linux test tree')
    if (process.argv[4] === 'local') {
      fs.appendFileSync(root + '/A.txt', 'Staged 世界\n' + ('x'.repeat(96) + '\n').repeat(1000))
      git('add', 'A.txt')
      fs.writeFileSync(root + '/selected.txt', 'Selected 世界\n')
    }
    return fs.appendFileSync(root + '/A.txt', 'Patch for review\n')
  }
  if (action === 'review-setup') {
    const origin = process.argv[4]
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error('Invalid test origin')
    const url = origin + '/org/repo'
    git('remote', 'add', 'origin', url + '.git')
    git('config', '--global', 'credential.helper', 'store')
    fs.writeFileSync(base + '/.git-credentials', origin.replace('://', '://tester:fixture@') + '\n', { mode: 0o600 })
    for (let i = 1; i <= 6; i++) git('commit', '--allow-empty', '-q', '-m', 'review history ' + i)
    const start = git('rev-parse', 'HEAD').toString().trim()
    const make = (value, parent, ref) => {
      fs.writeFileSync(root + '/version.txt', value + '\n')
      git('add', 'version.txt')
      const sha = git('commit-tree', git('write-tree').toString().trim(), '-p', parent, '-m', value).toString().trim()
      if (ref) git('update-ref', 'refs/remotes/origin/' + ref, sha)
      return sha
    }
    const first = make('bug', start)
    const fixed = make('fix', first, 'feat/review')
    const delivery = make('delivery', start, 'feat/task')
    git('restore', '--staged', 'version.txt')
    fs.unlinkSync(root + '/version.txt')
    git('update-ref', 'refs/remotes/origin/main', start)
    const refs = [start, first, fixed, delivery].join(' ')
    fs.writeFileSync(base + '/refs', refs)
    fs.writeFileSync(base + '/copilot-home/targets', url + ' ' + refs + '\n')
    fs.writeFileSync(base + '/copilot-home/plan', '<!-- deliver-pr {"repository":"org/repo","base":"main","head":"feat/task"} -->\nTest plan')
    const reviewer = function () {
      const fs = require('node:fs')
      const assert = require('node:assert/strict')
      const git = (...args) => require('node:child_process').execFileSync('git', args, { encoding: 'utf8' }).trim()
      if (process.argv.includes('--version')) return console.log('codex-cli 1.0.0')
      if (process.argv.includes('--help')) return console.log('--ignore-user-config --sandbox --disable --ephemeral --json')
      assert.equal(git('remote'), '')
      assert.ok(Number(git('rev-list', '--count', 'HEAD')) >= 7)
      const input = fs.readFileSync(0, 'utf8')
      const turn = JSON.parse(input.split('\n').at(-2))
      assert.equal(turn.context.head, git('rev-parse', 'HEAD'))
      let reply = turn.kind === 'vote' ? 'AGREE' : 'Stub review'
      if (turn.mode === 'chat') {
        assert.equal(turn.changes, '')
        assert.equal(turn.snapshot, '')
        assert.match(turn.transcript, /First Linux question/)
        if (turn.round === 2) assert.match(turn.transcript, /Linux answer 1/)
        assert.ok(!fs.readFileSync('A.txt', 'utf8').includes('Patch for review'))
        reply = 'Linux answer ' + turn.round
      }
      if (turn.mode === 'pr') {
        const bug = turn.context.diff.includes('+bug')
        if (!bug) assert.match(turn.context.diff, /\+(fix|delivery)/)
        if (turn.round > 1) assert.match(turn.replies, /Blocking:/)
        reply = JSON.stringify({ verdict: bug ? 'findings' : 'approved', summary: 'Checked version.txt',
          findings: bug ? ['Blocking: version.txt:1 incorrect version'] : [], followUps: [] })
      }
      const text = reply + '\n' + input.split('Receipt: ').at(-1)
      console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }))
      console.log('{"type":"turn.completed"}')
    }
    return fs.writeFileSync(base + '/.local/bin/codex', '#!/usr/bin/env node\n(' + reviewer.toString() + ')()', { mode: 0o700 })
  }
  if (action === 'diagnostic') {
    for (const file of ['verdict1', 'verdict2']) {
      const log = root + '/' + file
      if (fs.existsSync(log)) process.stdout.write(fs.readFileSync(log, 'utf8').slice(-4000))
    }
    return
  }
  if (action === 'notes') return process.stdout.write(fs.readFileSync(base + '/notes'))
  if (action === 'hook') return process.stdout.write(String(fs.existsSync(root + '/.git/ran-hook')))
  if (action === 'voted') return process.stdout.write(String(fs.existsSync(root + '/vote')))
  if (action === 'review-result' && /^(-(?:code|mismatch|required|patch|repeat|denied|auto))?$/.test(process.argv[4] ?? '')) {
    return process.stdout.write(fs.readFileSync(root + '/result' + (process.argv[4] ?? ''), 'utf8'))
  }
  if (['reviewed', 'reviewed-code', 'reviewed-mismatch', 'reviewed-patch', 'reviewed-repeat', 'reviewed-auto', 'patch-waited', 'review-failed-denied', 'review-failed-cancel', 'review-failed-required'].includes(action)) return process.stdout.write(String(fs.existsSync(root + '/' + action)))
  if (action === 'removed') {
    const helper = process.argv[4]
    if (!/^\/tmp\/copilot-(?:meeting-\w{6}\/meeting|tools-\w{6}\/browser)\.sh$/.test(helper)) throw Error('Invalid test helper path')
    return process.stdout.write(String(!fs.existsSync(require('node:path').dirname(helper))))
  }
  if (action !== 'processes') throw Error('Unknown test operation')
  const processes = []
  for (const pid of fs.readdirSync('/proc').filter(p => /^\d+$/.test(p))) {
    try {
      const args = fs.readFileSync('/proc/' + pid + '/cmdline', 'utf8').split('\0')
      const cwd = fs.readlinkSync('/proc/' + pid + '/cwd')
      const worker = args.includes(root) && args.includes('--input-type=module')
      if (cwd !== root && !worker) continue
      const env = fs.readFileSync('/proc/' + pid + '/environ', 'utf8')
      const session = args.find(arg => /^--(session-id|resume)=[0-9a-f-]+$/.test(arg))
      const directory = session && base + '/copilot-home/session-state/' + session.split('=')[1]
      const stored = !!directory && fs.existsSync(directory + '/workspace.yaml')
      const helper = env.split('\0').find(v => v.startsWith('COPILOT_DESKTOP_MEETING_HELPER='))?.split('=')[1]
      const tools = env.split('\0').find(v => v.startsWith('COPILOT_DESKTOP_PR_TOOLS='))?.split('=')[1]
      const state = env.split('\0').find(v => v.startsWith('COPILOT_DESKTOP_PR_STATE='))?.split('=')[1]
      const workflows = base + '/copilot-home/.copilot-desktop-workflows/'
      const native = !!tools && tools.startsWith(workflows) && /^[a-f0-9]{64}$/.test(tools.slice(workflows.length))
        && state === workflows + 'state' && fs.existsSync(tools + '/pr-poll.mjs')
      const sessionTools = env.split('\0').filter(v => /^COPILOT_DESKTOP_(BROWSER|TERMINAL)_/.test(v)).length
      processes.push({ pid, worker, sessionTools, isolated: env.includes('COPILOT_HOME=' + base + '/copilot-home\0'), session, stored, helper,
        native, leaked: env.includes('DESKTOP_WSL_SMOKE_SECRET=') || (!!(tools || state) && (worker || !native)) })
    } catch { /* short-lived process */ }
  }
  process.stdout.write(JSON.stringify(processes))
}

function linux(action, path = '', id = '') {
  // Some WSL versions reject empty argv entries. Omit trailing optional arguments.
  const launch = wslLaunch({ ...distro, root: '/' }, 'node', ['-e', '(' + fixture.toString() + ')()', action, projectName, ...[path, id].filter(Boolean)])
  return execFileSync(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, encoding: 'utf8', timeout: 20_000, windowsHide: true })
}
async function until(check, label, timeout = 30_000) {
  const end = Date.now() + timeout
  do {
    const value = await check()
    if (value) return value
    await delay(150)
  } while (Date.now() < end)
  throw new Error('Timed out waiting for ' + label)
}
async function runWorkspaceCheck(afterSlash = false) {
  const directory = resolve('test-results/wsl-workspace/run-' + Date.now())
  await mkdir(directory, { recursive: true })
  const env = { ...process.env, DESKTOP_WSL_SMOKE_SECRET: 'should-never-cross', WSLENV: 'DESKTOP_WSL_SMOKE_SECRET/u' }
  delete env.ELECTRON_RUN_AS_NODE
  const electron = (await import('electron')).default
  const base = linux('create')
  let model
  try {
    linux('tools-home', base, process.env.WSL_CHECK_COPILOT ?? '')
    if (historyOnly) {
      model = await startToolsModel(distro, historyReply, base)
    } else if (toolsOnly) {
      model = await startToolsModel(distro, gitQuestions ? diffQuestionReply : undefined)
    }
    if (phase === '--meetings' || reviewOnly) {
      model = await startMeetingModel(distro, localReview ? localReviewProvider : undefined)
    }
    for (const step of historyOnly || gitPrompts || reviewOnly ? ['open'] : toolsOnly ? ['open', 'restore', 'restricted'] : ['open', 'restore', 'unavailable']) {
      if (step === 'unavailable') linux('move', base, await readFile(join(directory, 'session-id'), 'utf8'))
      const args = [fileURLToPath(import.meta.url), name, step, directory, base, model?.port ?? '', phase ?? '']
      if (afterSlash) args.push('after-slash')
      const child = spawn(electron, args, { env, stdio: 'inherit', windowsHide: true })
      // Sequential review meetings each start and tear down a private Linux reviewer.
      const timeout = step === 'open' && (reviewOnly || phase === '--meetings') ? 600_000 : model || step === 'open' ? 300_000 : 180_000
      const timer = setTimeout(() => {
        console.error('Timed out waiting for WSL check phase ' + step)
        child.kill()
      }, timeout)
      try { assert.equal(await new Promise((done, reject) => { child.once('error', reject); child.once('exit', done) }), 0) }
      finally {
        clearTimeout(timer)
        // A failing renderer check can exit while Copilot is still flushing its last log.
        if (toolsOnly && !historyOnly && !gitPrompts && step !== 'restricted') {
          const key = step === 'open' ? 'restart' : 'restore'
          const data = linux('tools-result', base, 'wsl-tools-' + key)
          if (data) {
            const { helper } = JSON.parse(data)
            await until(() => linux('removed', base, helper) === 'true', 'session tools directory cleanup')
          }
        }
        await until(() => JSON.parse(linux('processes', base)).length === 0, 'Linux session and helper shutdown', 15_000)
      }
    }
    if (historyOnly) console.log('PASS: WSL session names and close summaries in ' + name)
    else if (localReview) console.log('PASS: WSL local review with native Copilot reviewers in ' + name)
    else if (chatOnly) console.log('PASS: WSL reviewer Chat and direct invitation in ' + name)
    else if (reviewOnly) console.log('PASS: WSL review meetings in ' + name)
    else if (afterSlash) console.log('PASS: Repeated Git questions after slash completion in ' + name)
    else if (gitPrompts) console.log('PASS: Git diff prompts in ' + name)
    else console.log(toolsOnly ? 'PASS: WSL Copilot session tools in ' + name : 'PASS: WSL workspace, Git, files, terminal, Linux Copilot, restart, restoration and cleanup in ' + name)
  } finally { await model?.close(); linux('cleanup', base) }
}
if (!process.versions.electron) {
  await runWorkspaceCheck()
  // /new and /clear move away from the launched conversation. Exercise the resumed one in a fresh fixture.
  if (gitQuestions) await runWorkspaceCheck(true)
} else {
  const { app, BrowserWindow, dialog } = await import('electron')
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  // Run the real CLI with a disposable Linux home for its session state. Insert /usr/bin/env
  // after --exec in this test process only. Keep the production executable, argv, cwd and Windows env.
  assert.match(temporary, /^\/tmp\/desktop-wsl-\w{6}$/)
  const restricted = phase === 'restricted'
  const history = historyModelCheck(historyOnly, { ...distro, root: location(temporary) })
  const afterSlash = gitQuestions && process.argv[8] === 'after-slash'
  const port = process.argv[6]
  if (port) assert.match(port, /^\d{1,5}$/)
  const provider = port ? ['COPILOT_OFFLINE=true', 'COPILOT_AUTO_UPDATE=false', 'COPILOT_PROVIDER_TYPE=openai',
    'COPILOT_PROVIDER_BASE_URL=http://127.0.0.1:' + port + '/v1', 'OPENAI_API_KEY=local-check-only', 'COPILOT_MODEL=ui-check-model'] : []
  const { registerHooks } = await import('node:module')
  if (toolsOnly || localReview) provider.push('HOME=' + temporary)
  const moduleUrl = new URL('../dist/src/main/wsl-process.js', import.meta.url).href
  const isolated = `
    import * as real from ${JSON.stringify(moduleUrl)}
    export * from ${JSON.stringify(moduleUrl)}
    export const picker = {}
    export async function listWslDistributions() {
      return picker.list ? picker.list() : real.listWslDistributions()
    }
    export async function checkDistribution(target) {
      await real.checkDistribution(target)
      await picker.hold?.()
    }
    export function wslLaunch(...args) {
      const actual = real.wslLaunch(...args)
      const index = actual.args.indexOf('--exec')
      if (index < 0) throw Error('Expected a native WSL launch.')
      const isPicker = args[1] === 'worker' && args[2].includes('picker')
      if (isPicker) picker.inject?.(actual.args, index)
      const home = args[1] === 'worker' && !isPicker ? [${JSON.stringify('HOME=' + temporary)}] : []
      const extra = home.length && ${history.worker.length > 0} ? ${JSON.stringify(history.worker)} : ${JSON.stringify(provider)}
      actual.args.splice(index + 1, 0, '/usr/bin/env', ...home, 'COPILOT_DISABLE_KEYTAR=1', ${JSON.stringify('COPILOT_HOME=' + temporary + '/copilot-home')}, ...extra)
      if (${Boolean(port) && !restricted && !historyOnly && (!gitPrompts || gitQuestions)} && args[2]?.some(a => /^--(session-id|resume)=/.test(a))) actual.args.push('--allow-tool=shell', '--allow-tool=write')
      return actual
    }`
  const isolatedUrl = 'data:text/javascript,' + encodeURIComponent(isolated)
  const { picker } = await import(isolatedUrl)
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === './wsl-process.js') return { shortCircuit: true, url: isolatedUrl }
      return nextResolve(specifier, context)
    },
  })
  const data = join(workdir, restricted ? 'restricted' : 'userdata')
  await mkdir(data, { recursive: true })
  app.setPath('userData', data)
  app.setPath('documents', workdir)
  // Simulate a Windows host with no Copilot. Keep the actual distro and its native tools.
  process.env.COPILOT_HOME = join(workdir, 'copilot-home')
  process.env.COPILOT_DISABLE_KEYTAR = '1'
  process.env.PATH = join(process.env.SystemRoot, 'System32')
  if (port) {
    process.env.COPILOT_DESKTOP_MEETING_MCP_PORT = '0'
  }
  for (const key of ['APPDATA', 'ProgramFiles', 'ProgramW6432']) process.env[key] = workdir
  await mkdir(process.env.COPILOT_HOME, { recursive: true })
  const { DEFAULT_DESKTOP_CONFIG, writeDesktopConfig, createWorkspaceProfile } = await import('../dist/src/main/desktop-config.js')
  const forge = !toolsOnly && !localReview && port && phase === 'open' ? await startReviewForge(distro, linux, temporary, location(temporary)) : null
  const reviewerEntries = localReview
    ? [{ id: 'one', cli: 'copilot' }, { id: 'two', cli: 'copilot', model: 'ui-check-model' }]
    : [{ id: 'fixture', cli: 'codex' }]
  if (phase === 'open' || restricted) await writeDesktopConfig(join(data, 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG,
    ...(toolsOnly ? { profiles: [{ ...createWorkspaceProfile({ ...distro, root: location(temporary) }, restricted || historyOnly ? 'read-only' : 'default'), manualSessionStart: true }] }
      : port ? { reviewerEntries, reviewerStartPrompt: true } : {}),
    closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false, openFilesOutsideWorkspace: true })
  dialog.showErrorBox = (title, content) => { console.error(title, content); app.exit(1) }
  const question = dialog.showMessageBox.bind(dialog)
  const approvals = []
  const source = join(process.env.COPILOT_HOME, 'skills', 'browser-fixture')
  const guide = '---\r\nname: browser-fixture\r\ndescription: Disposable browser test rule\r\n---\r\nRestore and verify settings.'
  let skillAnswer
  const pickerDialog = dialog.showOpenDialog.bind(dialog)
  dialog.showOpenDialog = async (owner, options) => {
    if (!options?.title?.startsWith('Select personal skill folders')) return pickerDialog(owner, options)
    assert.equal(owner, skillAnswer.owner)
    assert.equal(options.defaultPath, dirname(source))
    return { canceled: false, filePaths: [source] }
  }
  let discardAnswer
  let promptAnswer
  dialog.showMessageBox = async (owner, options) => {
    if (options?.title === 'Add to session prompt') {
      assert.deepEqual(options.buttons, ['Cancel', 'Add to prompt'])
      assert.equal(options.defaultId, 0)
      assert.equal(options.cancelId, 0)
      assert.ok(promptAnswer, 'Unexpected prompt confirmation')
      const answer = promptAnswer
      promptAnswer = null
      return { response: answer(owner, options), checkboxChecked: false }
    }
    if (options?.title === 'Copy Windows skills to WSL') {
      assert.equal(owner, skillAnswer.owner)
      assert.equal(options.defaultId, 1)
      assert.equal(options.cancelId, 1)
      assert.ok(options.message.includes(name))
      assert.ok(options.detail.includes('browser-fixture/assets/example.bin'))
      if (!skillAnswer.cancel) await writeFile(join(source, 'SKILL.md'), guide + ' changed after preview')
      const response = skillAnswer.cancel ? 1 : 0
      skillAnswer = undefined
      return { response, checkboxChecked: false }
    }
    if (options?.title === 'Discard WSL changes') {
      assert.equal(owner, win)
      assert.deepEqual(options.buttons, ['Discard', 'Cancel'])
      assert.equal(options.defaultId, 1)
      assert.equal(options.cancelId, 1)
      assert.ok(options.detail.includes(root) && options.detail.includes('~/.copilot-desktop-git-discarded'))
      assert.ok(discardAnswer, 'Unexpected discard dialog')
      const answer = discardAnswer
      discardAnswer = null
      return { response: answer(options), checkboxChecked: false }
    }
    if (port && options?.title === 'WSL meeting' && options.detail.includes(temporary)) {
      if (localReview) {
        console.error(options.message, options.detail)
        return { response: 0, checkboxChecked: false }
      }
      approvals.push(options.message)
      return { response: 1, checkboxChecked: false }
    }
    return question(owner, options)
  }
  let win
  const ui = code => win.webContents.executeJavaScript(code)
  const visiblePrompt = () => ui("document.querySelector('.terminal-pane-active .xterm-rows')?.textContent ?? ''")
  const ipc = (method, ...args) => ui('window.copilotDesktop.' + method + '(...' + JSON.stringify(args) + ')')
  const select = selector => 'document.querySelector(' + JSON.stringify(selector) + ')'
  const element = selector => until(() => ui('Boolean(' + select(selector) + ')'), selector)
  const click = async selector => { await element(selector); await ui(select(selector) + '.click()') }
  const set = (selector, value) => ui(`(() => {
    const e = ${select(selector)}
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(e), 'value').set.call(e, ${JSON.stringify(value)})
    e.dispatchEvent(new Event(e.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
  })()`)
  const processes = () => JSON.parse(linux('processes', temporary))
  const root = location(temporary)
  const capture = async file => writeFile(join(workdir, file + '.png'), (await win.webContents.capturePage()).toPNG())
  async function checkPicker() {
    const retry = '.wsl-failure button:enabled'
    const submit = '.input-dialog-actions button[type=submit]:enabled'
    const failure = async pattern => {
      await element(retry)
      const message = await ui('document.querySelector("#wsl-error").textContent')
      assert.match(message, pattern)
      assert.doesNotMatch(message, /invoking remote method|reopen the tab/i)
    }
    picker.list = () => { throw Error('Listing failed') }
    await click('[aria-label="Add workspace"]')
    await ui('document.querySelectorAll("input[name=workspace-type]")[2].click()')
    await failure(/^Listing failed$/)
    picker.list = () => []
    await click(retry)
    await failure(/No registered WSL distributions/)
    delete picker.list
    await click(retry)
    await element('#wsl-distro option[value="' + distro.guid + '"]')

    // A slow failure must not put back a selection the user has cleared.
    const held = Promise.withResolvers()
    let started = false
    picker.hold = () => { started = true; return held.promise }
    await set('#wsl-distro', distro.guid)
    await until(() => started, 'pending WSL folder request')
    await set('#wsl-distro', '')
    delete picker.hold

    // Simulate the version of the Node executable on the original report's non-interactive PATH.
    picker.inject = args => {
      const index = args.indexOf('-e') + 1
      args[index] = "Object.defineProperty(process.versions, 'node', { value: '22.18.0' });" + args[index]
    }
    await set('#wsl-distro', distro.guid)
    await failure(/Node\.js 22\.18\.0.*24 or later/)
    assert.equal(await ui('document.querySelector("#wsl-folder").value'), '')
    await capture('picker-node')
    delete picker.inject
    await click(retry)
    await element('.wsl-folders')
    held.reject(Error('Obsolete browse'))
    await ipc('getState')
    await ui('new Promise(done => requestAnimationFrame(() => requestAnimationFrame(() => done(true))))')
    assert.equal(await ui('Boolean(document.querySelector(".wsl-failure"))'), false)
    assert.equal(await ui('document.querySelector("#wsl-distro").value'), distro.guid)
    assert.equal(await ui('document.querySelector("#wsl-folder").value'), linux('home', temporary))

    const disconnect = (args, index) => args.splice(index + 1, args.length, '/bin/sh', '-c', 'exit 7')
    picker.inject = disconnect
    await set('#wsl-folder', temporary)
    await click('.wsl-path button:last-child')
    await failure(/exit code 7/)
    assert.equal(await ui('document.querySelector("#wsl-folder").value'), temporary)
    await set('#wsl-folder', temporary + '/other')
    assert.equal(await ui('document.querySelector(".wsl-failure")'), null)
    await set('#wsl-folder', temporary)
    await click('.wsl-path button:last-child')
    await failure(/exit code 7/)
    delete picker.inject
    await click(retry)
    await element('.wsl-folders button')
    assert.equal(await ui('document.querySelector("#wsl-folder").value'), temporary)
    await capture('picker')
    await ui(`Array.from(document.querySelectorAll('.wsl-folders button')).find(button => button.textContent.includes(${JSON.stringify(projectName)})).click()`)
    await element('#wsl-folder:enabled')
    assert.equal(await ui('document.querySelector("#wsl-folder").value'), root)

    picker.inject = disconnect
    await click('.wsl-path button:last-child')
    await failure(/exit code 7/)
    await click(submit)
    await until(() => ui(select(submit) + '?.textContent === "Retry opening WSL folder"'), 'retry opening the folder')
    assert.equal(await ui('document.querySelectorAll(".input-dialog [role=alert]").length'), 1)
    assert.doesNotMatch(await ui('document.querySelector(".input-dialog [role=alert]").textContent'), /invoking remote method/i)
    delete picker.inject
    await click(submit)
    console.log('Verified WSL distribution, home, path and open retries.')
  }
  async function run() {
    await import('../dist/src/main/main.js')
    await app.whenReady()
    win = await until(() => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('index.html')), 'main window')
    win.webContents.setBackgroundThrottling(false)
    win.setContentSize(1360, 900)
    await element('[aria-label="Add workspace"]')
    if (phase === 'open') {
      if (reviewOnly) await ipc('openWsl', distro, root)
      else if (!toolsOnly) await checkPicker()
      if (port) linux('trust', temporary)
    }
    const profile = await until(async () => (await ipc('getState')).profiles.find(p => p.wsl?.root === root), 'WSL profile')
    const id = profile.id
    assert.deepEqual(profile.wsl, { ...distro, root })
    assert.equal(profile.path, null)
    const live = async () => (await ipc('getState')).tabs.find(tab => tab.workspaceProfileId === id && tab.status === 'running')
    if (phase === 'restore' || phase === 'unavailable') {
      const saved = await until(async () => (await ipc('getState')).tabs.find(tab => tab.workspaceProfileId === id), 'saved WSL tab')
      assert.equal(saved.status, 'dormant')
      assert.ok(!processes().some(p => p.worker || p.session))
      if (phase === 'unavailable') await assert.rejects(ipc('restartTab', saved.id), /folder is missing or changed/)
      else await ipc('restartTab', saved.id)
    }
    if (toolsOnly) {
      if (restricted) {
        await click('.workspace-new-session:enabled')
        await click('.input-dialog-actions button[type=submit]:enabled')
        const tab = await until(live, 'read-only WSL session')
        assert.equal(tab.wslSessionTools, 'restricted')
        await assert.rejects(ipc('copyWslSkills', tab.id), /shell access/)
        const proc = await until(() => processes().find(p => p.session), 'read-only CLI process')
        assert.equal(proc.sessionTools, 0)
        await click('.wsl-info-toggle')
        await element('.wsl-toolbar-info:popover-open')
        assert.match(await ui("document.querySelector('.wsl-toolbar-info:popover-open').innerText"), /restricted.*shell access/)
        await capture('tools-restricted')
        console.log('Read-only session received no terminal or browser helpers')
        app.quit()
        return
      }
      if (win.isMinimized()) win.restore()
      if (!win.isVisible()) win.showInactive()
      console.log('Desktop visible', win.isVisible(), 'minimized', win.isMinimized())
      if (historyOnly) await checkCopilotHistory({ ipc, ui, until, click, id, live, linux, temporary, capture,
        BrowserWindow, selection: history.profile.wslHistoryModel })
      else if (gitPrompts) await checkGitPrompts(live)
      else await checkSessionTools({ win, ipc, ui, until, phase, click, id, live, name, linux, temporary, processes, capture,
        confirmPrompt: answer => { promptAnswer = answer }, workdir })
      app.quit()
      return
    }
    if (phase === 'open') {
      assert.equal((await ipc('getState')).tabs.length, 0)
      if (!reviewOnly) await assert.rejects(ipc('pauseAutomatic', true, id), /Invalid pause control/)
      const clis = await ipc('listSessionClis', id)
      assert.ok(clis.find(row => row.cli === 'copilot')?.version)
      if (chatOnly) assert.equal(clis.find(row => row.cli === 'copilot').version, WORKFLOW_CLI_VERSION,
        'Set WSL_CHECK_COPILOT to the Linux executable for Copilot CLI ' + WORKFLOW_CLI_VERSION + ' to test guarded invitations.')
      assert.ok(processes().some(p => p.worker && p.isolated), 'The guest store must be isolated before starting Copilot.')
      console.log(reviewOnly ? 'Linux Copilot found. Preparing WSL meeting fixtures.' : 'Linux Copilot found. Checking files and Git.')
      if (reviewOnly) {
        const repo = (await ipc('gitOpen', id)).repos[0]
        assert.equal((await ipc('gitTrust', id, repo.id, repo.configHash)).repos[0].state, 'ready')
        await ipc('gitClose', id)
        linux('review-tree', temporary, localReview ? 'local' : '')
      } else {
        await checkFiles(id)
        await checkGit(id)
      }
      if (forge) await forge.prepare()
      if (!reviewOnly) await checkTerminal(id)
      await click('.workspace-new-session:enabled')
      await element('.input-dialog-actions button[type=submit]:enabled')
      await capture('new-session')
      await click('.input-dialog-actions button[type=submit]')
    }
    if (phase === 'unavailable') {
      await element('.session-stopped-notice')
      const failure = await until(async () => (await ipc('getState')).tabs.find(t => t.wslLaunchProblem), 'specific WSL restore error')
      assert.match(failure.wslLaunchProblem, /folder is missing or changed/)
      assert.equal(failure.status, 'crashed')
      assert.ok(!processes().some(p => p.session))
      await element('.session-stopped-notice .primary-button')
      await capture('missing')
      linux('recover', temporary)
      await click('.session-stopped-notice .primary-button')
    }
    const tab = await until(live, 'running WSL session')
    assert.equal(tab.wslLaunchProblem, undefined)
    assert.equal(tab.wslDistro, name)
    assert.ok(tab.lastSessionId)
    const proc = await until(() => processes().find(p => p.session), 'Linux CLI in project')
    assert.ok(proc.isolated)
    assert.deepEqual(tab.wslSkills, PR_WORKFLOW_SKILL_NAMES)
    assert.ok(proc.native)
    assert.match(proc.helper ?? '', /^\/tmp\/copilot-meeting-\w{6}\/meeting\.sh$/)
    assert.ok(processes().every(p => !p.leaked))
    if (phase === 'open') {
      assert.equal(proc.session, '--session-id=' + tab.lastSessionId)
      // The CLI can defer writing its event log until shutdown. Wait for its workspace record first.
      await until(() => processes().some(p => p.session === proc.session && p.stored), 'Linux CLI workspace record')
      await writeFile(join(workdir, 'session-id'), tab.lastSessionId)
      if (reviewOnly) {
        await until(async () => (await ipc('getTabBacklog', tab.id)).includes('open sidebar'), 'Linux Copilot prompt')
        await delay(1500)
        if (localReview) {
          const topic = 'wsl-local-review-check'
          const view = async () => (await ipc('getState')).meetings?.find(m => m.topic === topic)
          await ipc('writeTab', tab.id, '/review-and-fix-local ' + topic)
          await until(async () => (await visiblePrompt()).includes(topic), 'local review request in the rendered Linux prompt')
          await delay(800)
          await ipc('writeTab', tab.id, '\r')
          const host = await until(view, 'WSL review-and-fix-local meeting', 90_000)
          assert.equal(host.hostDesktopTabId, tab.id)
          await until(async () => {
            const state = await ipc('getState')
            const group = state.tempReviewerGroups?.find(g => g.meetingId === host.id)
            const failed = group?.seats.find(s => s.needsAttention)
            if (failed) assert.fail(failed.error ?? 'Linux reviewer failed')
            return state.meetings?.find(m => m.id === host.id)?.outcome === 'agreed'
          }, 'agreement by both Linux Copilot reviewers', 120_000)
          const result = await until(() => linux('tools-result', temporary, 'wsl-local'), 'host verification of delivery and vote')
          console.log('Verified local review:', JSON.parse(result))
          await until(async () => (await visiblePrompt()).includes('changes are intact.'), 'host answer')
          await capture('local-review')
          app.quit()
          return
        }
        if (chatOnly) {
          await checkReviewerChat(tab)
          await checkMeeting(ipc, tab, until, workdir, false, async (meeting, candidate) => {
            await click('.meeting-strip-chips button:has(.meeting-strip-chip-name):not(.meeting-strip-history)')
            const section = '.meeting-strip-section[aria-label="Meeting ' + meeting + '"]'
            const menu = section + ' .meeting-bar-add'
            const option = menu + ' option[value="' + candidate.target + '"]'
            await element(option)
            assert.equal(await ui(select(option) + '.textContent'), candidate.label)
            assert.ok(await ui(select(section) + '.scrollWidth <= ' + select(section) + '.clientWidth'))
            await set(section + ' .meeting-bar-role', 'tester')
            await capture('add-session')
            await set(menu, candidate.target)
          })
          assert.deepEqual(approvals, ['Send a meeting invitation to this WSL session?'])
          app.quit()
          return
        }
        await ipc('writeTab', tab.id, '/host-meeting ')
        await checkHostedMeetings(tab)
        await capture('review-meetings')
        app.quit()
        return
      }
      await checkToolbar(tab)
      const verifyLeft = port && await checkMeeting(ipc, tab, until, workdir, true)
      await ipc('restartTab', tab.id)
      if (verifyLeft) await verifyLeft()
      await until(() => linux('removed', temporary, proc.helper) === 'true', 'old Linux meeting socket directory cleanup')
      const replacement = await until(live, 'restarted WSL session')
      assert.equal(replacement.lastSessionId, tab.lastSessionId)
      const next = await until(() => {
        const list = processes()
        if (!list.some(p => p.pid === proc.pid)) return list.find(p => p.session && p.stored && p.pid !== proc.pid)
      }, 'replacement Linux CLI with the same conversation')
      assert.ok(['--resume=', '--session-id='].some(flag => next.session === flag + tab.lastSessionId))
      assert.ok(next.helper && next.helper !== proc.helper)
      assert.deepEqual(JSON.parse(linux('personal-skill', temporary)), { discovered: true, guide, bytes: [0, 255, 13, 10] })
      console.log('Linux Copilot discovered the personal skill after restart with the confirmed guide and binary resource.')
      if (port) {
        assert.equal(next.session, '--resume=' + tab.lastSessionId)
        const verifyResume = await checkMeeting(ipc, replacement, until, workdir, false)
        await ipc('restartTab', tab.id)
        await verifyResume()
      }
    } else {
      assert.equal(tab.lastSessionId, await readFile(join(workdir, 'session-id'), 'utf8'))
      if (phase === 'unavailable') assert.equal(proc.session, '--resume=' + tab.lastSessionId)
      else assert.ok(['--resume=', '--session-id='].some(flag => proc.session === flag + tab.lastSessionId))
      const view = await ipc('gitOpen', id)
      assert.equal(view.repos[0]?.state, 'ready', 'Trust survives reopening this exact distribution and folder')
      await ipc('gitClose', id)
    }
    await until(async () => {
      const screen = stripScreen((await ipc('getTabSnapshot', tab.id)).data)
      assert.ok(await live(), 'The Linux CLI stopped unexpectedly. ' + screen.trim().slice(-320))
      // Long resumed conversations can push the version banner out of recent output.
      const prompt = screen.includes('open sidebar') && screen.includes('Interactive')
      return prompt || screen.includes('Confirm folder trust') || /Copilot v?\d+\.\d+/.test(screen)
    }, 'interactive Linux CLI')
    console.log('Verified WSL session ' + phase)
    app.quit()
  }
  async function checkReviewerChat(tab) {
    const toggle = '.session-pane-visible .session-chat-toggle'
    await click(toggle)
    for (const [index, text] of ['First Linux question', 'Follow up'].entries()) {
      await element('#session-chat-message')
      await set('#session-chat-message', text)
      await click('.session-chat-composer button[type=submit]:enabled')
      await until(async () => {
        const chat = (await ipc('getState')).sessionChats?.find(c => c.ownerTabId === tab.id)
        if (chat?.stage === 'closed') assert.fail(chat.closeReason ?? 'Chat closed')
        return chat?.stage === 'ready' && chat.messages.some(m => m.text === 'Linux answer ' + (index + 1))
      }, 'isolated Linux reviewer response', 60_000)
    }
    await capture('reviewer-chat')
    await click('.session-chat-stop')
    await until(async () => (await ipc('getState')).sessionChats?.[0]?.stage === 'closed', 'stop reviewer Chat')
    await click(toggle)
    assert.deepEqual(approvals, [])
    console.log('Verified two private Chat rounds with committed Linux source.')
  }
  async function checkHostedMeetings(tab) {
    const review = mode => checkReviewHosting(ipc, tab, until, visiblePrompt, mode)
    const checkRepeat = async () => {
      const before = approvals.length
      await review('patch')
      await until(() => linux('reviewed-patch', temporary) === 'true', 'Linux patch review vote')
      assert.deepEqual(approvals.slice(before), [])
      await review('repeat')
      await until(() => linux('reviewed-repeat', temporary) === 'true', 'Linux follow-up review vote')
      assert.match(linux('review-result', temporary, '-repeat'), /Reviewing Linux commit [0-9a-f]{40}/)
      assert.deepEqual(approvals.slice(before), [])
      console.log('Verified zero dialogs for changes and a follow-up.')
    }
    await checkHosting(ipc, tab, until)
    assert.deepEqual(approvals, ['Host a review meeting from WSL?', 'Share uncommitted Linux changes with this meeting?'])
    await until(() => linux('voted', temporary) === 'true', 'Linux CLI received positive close')
    await review()
    await until(() => linux('reviewed', temporary) === 'true', 'Linux CLI received hidden reviewer vote')
    assert.deepEqual(approvals.slice(2), [])
    assert.match(linux('review-result', temporary), /Reviewing Linux commit [0-9a-f]{40}/)
    await checkRepeat()
    await review('code')
    await until(() => linux('reviewed-code', temporary) === 'true', 'Linux -RequireCode review')
    assert.match(linux('review-result', temporary, '-code'), /Reviewing Linux commit [0-9a-f]{40}/)
    await forge.check(ipc, tab, until, visiblePrompt)
    assert.deepEqual(approvals.slice(2), [])
    if (reviewOnly) {
      const setup = approvals.length
      await review('auto')
      await until(() => linux('reviewed-auto', temporary) === 'true', 'unattended review vote')
      assert.match(linux('review-result', temporary, '-auto'), /Reviewing Linux commit [0-9a-f]{40}/)
      assert.deepEqual(approvals.slice(setup), [])
      console.log('Verified zero dialogs from the first unattended start with changes through the closing vote.')
    }
  }
  async function checkToolbar(tab) {
    const header = '.session-pane-visible .session-pane-header'
    const trigger = header + ' .wsl-info-toggle'
    const open = '.wsl-toolbar-info:popover-open'
    const tabs = header + ' .session-tools-toggle'
    const key = (code, modifiers = []) => {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: code, modifiers })
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: code, modifiers })
    }
    const bounds = async (target, selector) => {
      const result = await target.webContents.executeJavaScript(`(() => {
        const header = document.querySelector(${JSON.stringify(selector)})
        const area = header.getBoundingClientRect()
        const panel = header.querySelector('.wsl-toolbar-info:popover-open')?.getBoundingClientRect()
        return {
          inside: !!panel && panel.width > 0 && panel.height > 0 && panel.left >= area.left && panel.right <= area.right
            && panel.top >= area.bottom && panel.bottom <= innerHeight,
          clipped: [...header.querySelectorAll('button')].filter(b => {
            const rect = b.getBoundingClientRect()
            return !rect.width || rect.left < area.left || rect.right > area.right
          }).map(b => b.className || b.innerText),
        }
      })()`)
      assert.deepEqual(result.clipped, [])
      assert.ok(result.inside, 'WSL details should stay inside the session column')
    }
    const expectButtons = async () => {
      await element(trigger)
      for (const name of ['.bundled-skills-toggle', '.session-git-toggle', '.session-browser-toggle', '[title="Open in new window"]', '.session-restart', '.session-close']) {
        assert.ok(await ui(`${select(header + ' ' + name)}?.getClientRects().length`), name)
      }
      assert.equal(await ui(`${select(header)}.querySelectorAll('.session-keep-going-toggle').length`), 1)
      assert.equal(await ui(`${select(header)}.querySelectorAll('.session-desktop-toggle').length`), 0)
      assert.equal(await ui(`${select(header)}.querySelectorAll('.session-fork').length`), 1)
      const enabled = (await ipc('getState')).tabs.find(t => t.id === tab.id)?.wslChat?.target
      assert.equal(await ui(`${select(header)}.querySelectorAll('.session-chat-toggle').length`), enabled ? 1 : 0)
    }
    await expectButtons()
    assert.equal((await ipc('skillPacks', tab.id)).target, temporary + '/copilot-home/skills')
    await click(header + ' .bundled-skills-toggle')
    await element(header + ' .bundled-skills-menu')
    assert.deepEqual(await ui("[...document.querySelectorAll('.bundled-skills-item:enabled .bundled-skills-name')].map(n => n.textContent)"), PR_WORKFLOW_SKILL_NAMES)
    assert.ok(await ui("!!document.querySelector('.manage-skill-packs')"))
    await capture('skills')
    const copy = '.copy-wsl-skills:enabled'
    await mkdir(join(source, 'assets'), { recursive: true })
    await writeFile(join(source, 'SKILL.md'), guide)
    await writeFile(join(source, 'assets', 'example.bin'), Buffer.from([0, 255, 13, 10]))
    assert.equal(linux('personal-skill', temporary), 'absent')
    skillAnswer = { owner: win, cancel: true }
    await click(copy)
    await until(() => !skillAnswer, 'copy cancelled')
    await element(copy)
    assert.equal(linux('personal-skill', temporary), 'absent')
    skillAnswer = { owner: win }
    await click(copy)
    await until(() => !skillAnswer, 'copy confirmed')
    await element(copy)
    const result = await ui('document.querySelector(".bundled-skills-notice")?.textContent')
    assert.match(result, /Copied — browser-fixture/)
    assert.deepEqual(JSON.parse(linux('personal-skill', temporary)), { discovered: true, guide, bytes: [0, 255, 13, 10] })
    await capture('personal-skills')
    console.log('Verified personal skills are opt-in, Cancel has no effect and approved bytes survive later edits.')
    key('Escape')
    await until(() => ui("!document.querySelector('.bundled-skills-menu')"), 'close WSL skills')
    assert.ok((await ui(`${select(trigger)}.getAttribute('aria-label')`)).includes(name))
    await ui(`${select(trigger)}.focus()`)
    key('Space')
    await element(open)
    await element(trigger + '[aria-expanded=true]')
    await capture('toolbar')
    await bounds(win, header)
    key('Tab')
    await until(() => ui(`document.activeElement === ${select(open)}`), 'keyboard access to the scrollable panel')
    key('Escape')
    await until(() => ui(`!${select(open)} && document.activeElement === ${select(trigger)}`), 'Escape returns to WSL details button')
    key('Space')
    await element(open)
    key('T', ['control'])
    await element('form.input-dialog')
    assert.ok(await ui(`!${select(open)}`), 'New Session dismisses WSL details')
    key('Escape')
    await until(() => ui(`!${select('.input-dialog')} && !!${select(trigger)} && !${select(open)}`), 'Escape dismisses New Session without restoring WSL details')
    await click(trigger)
    await element(open)
    win.webContents.send('desktop:session-history-request')
    await element('.session-history')
    assert.ok(await ui(`!${select(open)}`), 'Session History dismisses WSL details')
    key('Escape')
    await until(() => ui(`!${select('.session-history')} && !!${select(trigger)} && !${select(open)}`), 'Escape dismisses Session History without restoring WSL details')
    await click(header + ' .session-git-toggle')
    await element(tabs + '[aria-expanded=true]')
    await element('.workspace-tools .git-tabs')
    const last = '[aria-label="Discard keep-3"]:enabled'
    await element(last)
    const { projectActivity } = await import('../dist/src/main/git-branch.js')
    const busy = async () => projectActivity((await ipc('getState')).tabs, tab.workspaceProfileId, Date.now()).busy
    if (await busy()) {
      await click(last)
      await until(() => ui('document.body.textContent.includes("A WSL session may be working")'), 'busy-session refusal')
      assert.deepEqual(JSON.parse(linux('discard-state', temporary)).untracked, ['keep-3'])
      console.log('Verified busy WSL session refused Discard.')
      // Copilot 1.0.125 can emit startup output for over a minute before the 60-second quiet period begins.
      await until(async () => !await busy(), 'idle Linux CLI', 210_000)
    }
    discardAnswer = options => { assert.match(options.detail, /keep-3/); return 0 }
    await click(last)
    await until(() => ui('!' + select('[aria-label="Discard keep-3"]')), 'live session discard')
    assert.ok(!discardAnswer)
    const after = JSON.parse(linux('discard-state', temporary))
    assert.deepEqual(after.untracked, [])
    assert.ok(after.copies.includes('three'))
    console.log('Verified single untracked Discard in the live Linux CLI session Git tab.')
    await expectButtons()
    await click(trigger)
    await element(open)
    await capture('toolbar-tools')
    await bounds(win, header)
    win.setContentSize(860, 580)
    await until(() => ui(`!${select(open)} && !${select(header)}.getClientRects().length`), 'tools takeover closes WSL details')
    await click('.workspace-tools:not([hidden]) [aria-label="Hide tabs"]')
    await element(tabs + '[aria-expanded=false]')
    await expectButtons()
    // Stress the label at a narrow width without requiring a second registered distribution.
    await ui(`${select(trigger + ' span')}.textContent = ' · ' + 'Long-Distro-'.repeat(15)`)
    await click(trigger)
    await element(open)
    await capture('toolbar-narrow')
    await bounds(win, header)
    const point = await ui(`(() => {
      const rect = ${select(header)}.getBoundingClientRect()
      return { x: Math.floor(rect.left + 3), y: Math.floor(rect.top + 3) }
    })()`)
    for (const type of ['mouseDown', 'mouseUp']) win.webContents.sendInputEvent({ type, ...point, button: 'left', clickCount: 1 })
    await until(() => ui(`!${select(open)}`), 'outside click closes WSL details')
    win.setContentSize(1360, 900)
    await click(trigger)
    await element(open)
    await ipc('popOutTab', tab.id)
    const detached = await until(() => BrowserWindow.getAllWindows().find(w => w !== win && w.webContents.getURL().endsWith('index.html')), 'WSL session window')
    const popup = code => detached.webContents.executeJavaScript(code)
    await until(() => popup('!!document.querySelector(".session-window .wsl-info-toggle")'), 'detached WSL button')
    assert.ok(await ui(`!${select(open)}`))
    detached.setContentSize(500, 360)
    await popup('document.querySelector(".wsl-info-toggle").click()')
    await until(() => popup(`Boolean(${select(open)})`), 'detached WSL details')
    await writeFile(join(workdir, 'toolbar-detached.png'), (await detached.webContents.capturePage()).toPNG())
    await bounds(detached, '.session-window .session-pane-header')
    await popup('document.querySelector(".wsl-info-toggle").click(); document.querySelector(".bundled-skills-toggle").click()')
    await until(() => popup(`document.querySelectorAll(".bundled-skills-item:enabled").length === ${PR_WORKFLOW_SKILL_NAMES.length} && !!document.querySelector(".manage-skill-packs")`), 'detached WSL skills')
    await assert.rejects(ipc('copyWslSkills', tab.id), /in this window/)
    skillAnswer = { owner: detached }
    await popup('document.querySelector(".copy-wsl-skills").click()')
    await until(() => popup('document.querySelector(".bundled-skills-notice")?.textContent.includes("Skipped existing skill")'), 'detached copy skips Linux skill')
    assert.equal(JSON.parse(linux('personal-skill', temporary)).guide, guide)
    console.log('Verified detached window ownership and no replacement of existing personal skills.')
    await writeFile(join(workdir, 'skills-detached.png'), (await detached.webContents.capturePage()).toPNG())
    await ipc('dockTab', tab.id)
    await expectButtons()
    if (port) {
      await until(async () => (await ipc('getTabBacklog', tab.id)).includes('open sidebar'), 'Linux Copilot prompt')
      await click(header + ' .bundled-skills-toggle')
      await element('.bundled-skills-item')
      await ui("[...document.querySelectorAll('.bundled-skills-item')].find(b => b.querySelector('.bundled-skills-name').textContent === 'host-meeting').click()")
      await element('.bundled-skills-override')
      await until(() => ui("document.querySelector('.bundled-skills-override').getBoundingClientRect().bottom <= innerHeight"), 'visible skill confirmation')
      await click('.bundled-skills-override')
      await until(async () => stripScreen((await ipc('getTabSnapshot', tab.id)).data).includes('/host-meeting'), 'invocation in the Linux prompt')
      await capture('skill-inserted')
      assert.deepEqual(approvals, [], 'Inserting a skill never submits it')
      await checkHostedMeetings(tab)
    }
    const project = (await ipc('toolsState')).projects.find(p => p.profileId === tab.workspaceProfileId)
    const git = project.tabs.find(t => t.kind === 'git')
    await ipc('toolsAction', project.profileId, { type: 'close', id: git.id })
    console.log('Verified WSL toolbar, keyboard, tools takeover and detached window.')
  }
  async function checkFiles(id) {
    const tools = action => ipc('toolsAction', id, action)
    const project = state => state.projects.find(p => p.profileId === id)
    const folder = project(await tools({ type: 'add', kind: 'folder' })).tabs.find(t => t.kind === 'folder')
    const visibleFolder = () => element('.workspace-folder-panel:not([hidden]) .workspace-folder-entries')
    await visibleFolder()
    const listing = await ipc('listWorkspaceFolder', id, folder.id, '')
    assert.ok(listing.entries.some(e => e.name === 'Nested' && e.kind === 'folder'))
    assert.ok(!listing.entries.some(e => e.name === 'outside.txt'))
    const open = path => ipc('openWorkspaceFolderFile', id, folder.id, path)
    assert.equal((await open('outside.txt')).reason, 'outside-workspace')
    assert.equal((await open('../private')).reason, 'outside-workspace')
    const tabs = new Set()
    for (const [path, text] of [['A.txt', 'Upper\n'], ['a.txt', 'lower\n'], ['large.txt', null]]) {
      await tools({ type: 'select', id: folder.id })
      await visibleFolder()
      assert.equal((await open(path)).ok, true)
      const tab = project(await ipc('toolsState')).tabs.find(t => t.file?.path === path)
      tabs.add(tab.id)
      const view = await ipc('fileRead', id, tab.id)
      assert.equal(view.status, 'ok')
      assert.equal(view.openable, true, 'supported text can open in Windows even above the WSL preview limit')
      if (text === null) assert.equal(view.kind, 'other')
      else assert.equal(view.text, text)
    }
    assert.equal(tabs.size, 3)
    for (const tab of [folder.id, ...tabs]) await tools({ type: 'close', id: tab })
  }
  async function checkGitPrompts(live) {
    linux(gitQuestions ? 'git-questions' : 'git-prompts', temporary)
    // Count writes, since a terminal repaint can echo the same transcript more than once.
    const { PtySession } = await import('../dist/src/main/pty-session.js')
    const write = PtySession.prototype.write
    const excerpts = []
    const followUpWrites = []
    let followUp
    PtySession.prototype.write = function (data, source) {
      if (data.includes('Git panel cursor context')) excerpts.push(data)
      if (this === followUp) {
        if (data === '\r') followUpWrites.push('enter')
        if (data.startsWith('\x1b[200~')) followUpWrites.push('paste')
      }
      return write.call(this, data, source)
    }
    await click('.workspace-new-session:enabled')
    await click('.input-dialog-actions button[type=submit]:enabled')
    const tab = await until(live, 'Linux Copilot tab', 90_000)
    const output = async () => stripScreen(await ipc('getTabBacklog', tab.id))
    const { managedTabs } = await import('../dist/src/main/main-state.js')
    // The CLI can draw one line in pieces, with other parts of the screen between them.
    const shows = async text => (await output()).includes(text) || !!managedTabs.get(tab.id)?.session?.currentScreenRows?.join('\n').includes(text)
    if (afterSlash) {
      assert.ok(tab.cliVersion && !isWorkflowCliVersion(tab.cliVersion), 'Use a CLI without background workflow polling for this check')
      await until(async () => (await live())?.screenActivity === 'idle', 'first idle Copilot prompt')
      await ipc('writeTab', tab.id, 'Prepare the fixture conversation')
      await until(() => shows('Prepare the fixture conversation'), 'warmup prompt')
      await ipc('writeTab', tab.id, '\r')
      await until(() => shows('Fixture prepared.'), 'warmup answer')
      await ipc('restartTab', tab.id)
      await until(() => processes().some(p => p.session === '--resume=' + tab.lastSessionId && p.isolated), 'resumed CLI')
      assert.equal((await until(live, 'resumed tab')).id, tab.id)
      console.log('Resumed Linux Copilot', tab.cliVersion, 'for Git questions')
    }
    await click('.session-git-toggle')
    await click('.git-review .primary-button:enabled')
    await click('.git-group[aria-label="Changes"] .git-entry[title^="A.txt"]')
    if (afterSlash) {
      const beforeFollowUp = async (session, read) => {
        const writeKey = key => ipc('writeTab', tab.id, key)
        // The terminal keeps a rolling backlog. A resize after Add notes can push older output off the front.
        assert.ok(!/git-note-fixture-b|desktop-side-chat-42/.test(await output()), 'slash markers must be new')
        await writeKey('/git-note-fixt')
        await until(() => shows('git-note-fixture-b'), 'fixture slash choices')
        await writeKey('\x1b[B')
        await delay(250)
        await writeKey('\r')
        await until(() => shows('desktop-side-chat-42'), 'completed slash command')
        await until(() => session.idleCopilotPrompt === 'empty', 'empty composer after the slash turn')
        await writeKey('\x1b')
        // The transient rewind hint can disappear just as the editor opens, starting a new terminal redraw.
        await until(() => {
          const frame = session.copilotInputFrame
          return frame?.empty && !frame.controls.includes('esc again to rewind') && read().draftQuiet
        }, 'settled composer after Esc')
        assert.ok(read().awaitingConversation, 'a Down-selected slash command still needs conversation verification after Esc')
        followUp = session
      }
      await checkDiffQuestions(win, tab.id, { beforeFollowUp })
      assert.deepEqual(followUpWrites, ['paste', 'enter', 'paste', 'enter'])
      return
    }
    if (gitQuestions) {
      return checkDiffQuestions(win, tab.id, {
        commitAll: () => {
          linux('commit-all', temporary)
          // Uncommitted, a link is not followed. In a commit it is a line of text.
          return ['outside.txt']
        },
        commands: [{ command: '/new', conversation: true }, { command: '/clear', conversation: true }, { command: '/cwd Nested' }],
        conversations: () => JSON.parse(linux('conversations', temporary)),
      })
    }
    await click('.git-diff-add')
    await element('.git-diff-cursor')
    await until(async () => (await live())?.screenActivity === 'idle', 'idle Linux CLI prompt')
    const enter = () => {
      win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
      win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
    }
    const submit = async key => {
      // Copilot can collapse a multiline paste to a numbered chip until the person presses Enter.
      await until(async () => {
        const screen = await output()
        return screen.replace(/\s/g, '').includes(key) || (key === 'wsl-inline' && /\[Paste #\d+/.test(screen))
      }, 'prompt echo ' + key)
      await delay(450)
      assert.ok(!(await output()).includes('verified-' + key), 'insertion must not submit')
      assert.ok(await ui('document.activeElement.matches(".terminal-pane-active .xterm-helper-textarea")'))
      enter()
      const result = await until(async () => (await output()).match(new RegExp('(verified|missing-code)-' + key)), 'model response for ' + key)
      assert.equal(result[1], 'verified', 'model received question and code once for ' + key)
    }
    await ui('document.querySelector(".terminal-pane-active .xterm-helper-textarea").focus()')
    win.webContents.insertText('What is this code? wsl-cursor')
    await submit('wsl-cursor')
    assert.ok(await ui('!document.querySelector(".git-diff-cursor")'))
    await click('.git-diff-add .git-diff-gutter')
    await element('.git-diff-comment-input')
    await set('.git-diff-comment-input', 'Why add this value? wsl-inline')
    await click('.git-diff-comment-actions button[title*="CLI prompt"]:enabled')
    await element('.git-diff-comment-text')
    await submit('wsl-inline')
    await delay(500)
    await ipc('writeTab', tab.id, 'wsl-busy-turn')
    await delay(300)
    await ipc('writeTab', tab.id, '\r')
    await until(async () => (await live())?.screenActivity === 'working', 'busy Linux CLI')
    await click('.git-diff-add')
    await element('.git-diff-cursor')
    await ui('document.querySelector(".terminal-pane-active .xterm-helper-textarea").focus()')
    win.webContents.insertText('A question during the running turn')
    await delay(300)
    enter()
    await until(() => ui('document.querySelector(".git-cursor-status")?.innerText.includes("Not added")'), 'busy Enter declined')
    assert.equal(excerpts.length, 2, 'no extra excerpt while busy')
    console.log('Verified selected code, inline question and busy-turn refusal in Linux Copilot.')
  }
  async function checkDiscard() {
    const state = () => JSON.parse(linux('discard-state', temporary))
    const row = '[aria-label="Discard large.txt"]:enabled'
    const act = async (selector, filename, mode) => {
      discardAnswer = options => {
        assert.ok(options.detail.includes(filename), options.detail)
        if (mode === 'stale') linux('stale', temporary)
        return mode === 'cancel' ? 1 : 0
      }
      await click(selector)
      await until(() => !discardAnswer, filename + ' confirmation')
      await until(() => ui('!document.querySelector(".git-entry-danger:disabled")'), 'discard settled')
    }
    await element(row)
    await capture('discard')
    assert.equal(await ui('document.querySelector(\'.git-group[aria-label="Staged"] .git-entry-danger\')'), null)
    const before = state()
    await act(row, 'large.txt', 'cancel')
    assert.deepEqual(state(), before)
    await act(row, 'large.txt', 'stale')
    await element('[aria-label="Discard keep-3"]')
    assert.deepEqual(state(), { ...before, untracked: ['keep-1', 'keep-2', 'keep-3'] })
    await act(row, 'large.txt')
    assert.equal(state().size, before.index)
    assert.equal(state().index, before.index)
    assert.deepEqual(state().copies, ['unstaged over index'])
    await act('.git-group[aria-label="Changes"] .git-group-action.git-entry-danger:enabled', 'A.txt')
    assert.equal(state().upper, 'Upper\n')
    assert.equal(state().lower, 'lower\n')
    for (const file of ['keep-1', 'keep-2']) {
      const entry = '.git-entry[title^="' + file + '"]'
      await ui(select(entry) + '.dispatchEvent(new MouseEvent("click", { bubbles: true, ctrlKey: true }))')
    }
    await act('.git-marked .git-entry-danger:enabled', 'keep-2')
    assert.deepEqual(state().untracked, ['keep-3'])
    assert.deepEqual(state().copies, ['one', 'two', 'unstaged over index', 'upper edit'])
    console.log('Verified rendered WSL Discard, default cancel, stale refusal, staged preservation, group restore, selected moves and private recovery copies.')
  }
  async function checkGit(id) {
    const view = await ipc('gitOpen', id)
    assert.equal(view.repos.length, 1, JSON.stringify(view.git))
    const repo = view.repos[0]
    assert.equal(repo.folder, root)
    assert.equal(repo.state, 'needs-review')
    const call = (method, ...args) => ipc(method, id, repo.id, ...args)
    const trusted = await call('gitTrust', repo.configHash)
    assert.equal(trusted.repos[0].state, 'ready', trusted.repos[0].error)
    let status = await call('gitStatus')
    const stage = async () => {
      const file = status.untracked.find(e => e.path === 'A.txt')
      const result = await call('gitStage', [file.id], status.generation)
      assert.ok(result.ok, result.message)
      status = result.status
      assert.equal(status.staged[0].path, 'A.txt')
    }
    await stage()
    assert.ok(await call('gitDiff', status.staged[0].id, true))
    const unstaged = await call('gitUnstage', [status.staged[0].id], status.generation)
    assert.ok(unstaged.ok, unstaged.message)
    status = unstaged.status
    await stage()
    const commit = hash => call('gitCommit', 'Check WSL', status.generation, hash,
      ...(hash ? [{ branch: status.summary.branch, headOid: status.summary.headOid }] : []))
    const prompt = await commit(null)
    assert.equal(prompt.reason, 'hooks-need-approval', prompt.message)
    assert.equal(linux('hook', temporary), 'false')
    status = prompt.status ?? status
    const committed = await commit(prompt.hooksHash)
    assert.ok(committed.ok, committed.message)
    assert.equal(linux('hook', temporary), 'true')
    assert.ok(await call('gitCommitDetails', committed.status.summary.headOid))
    status = committed.status
    const files = status.untracked.filter(e => ['a.txt', 'large.txt'].includes(e.path))
    assert.equal(files.length, 2)
    const both = await call('gitStage', files.map(e => e.id), status.generation)
    assert.ok(both.ok, both.message)
    status = both.status
    const selected = status.staged.find(e => e.path === 'a.txt')
    const next = await call('gitCommitSelected', [selected.id], 'Only the selected file', status.generation, null,
      { branch: status.summary.branch, headOid: status.summary.headOid })
    assert.ok(next.ok, next.message)
    assert.deepEqual(next.status.staged.map(e => e.path), ['large.txt'])
    assert.equal((await call('gitSync', 'fetch', null, null)).reason, 'no-remote')
    await ipc('gitClose', id)
    linux('discard-setup', temporary)
    const tools = await ipc('toolsAction', id, { type: 'add', kind: 'git' })
    await element('.git-tabs')
    assert.equal(await ui('document.querySelector(".git-tabs").textContent.includes("Turns")'), true)
    await element('.git-sync')
    await capture('git')
    await checkDiscard()
    const tool = tools.projects.find(p => p.profileId === id).tabs.find(t => t.kind === 'git')
    await ipc('toolsAction', id, { type: 'close', id: tool.id })
    console.log('Verified Linux Git config and hook approvals, diff, stage, unstage and commit.')
  }
  async function checkTerminal(id) {
    const term = request => ipc('toolTerminal', id, request)
    const tab = await term({ action: 'create', kind: 'wsl' })
    assert.equal(tab.kind, 'wsl')
    await term({ action: 'write', id: tab.id, text: 'printf "WSL-%s %s %s\\n" "$$" "$PWD" "$WSL_DISTRO_NAME"\r' })
    const pid = await until(async () => {
      const { output } = await term({ action: 'read', id: tab.id })
      if (output.includes(root + ' ' + name)) return output.match(/WSL-(\d+)/)?.[1]
    }, 'native shell and working folder')
    assert.ok(processes().some(p => p.pid === pid && !p.leaked))
    await term({ action: 'write', id: tab.id, text: 'exit\r' })
    await until(async () => (await term({ action: 'read', id: tab.id })).status === 'exited', 'shell exit notification')
    await until(() => processes().every(p => p.pid !== pid), 'Linux shell exit')
    await until(() => ui('document.querySelector(".tool-terminal-footer")?.textContent.includes("Exited")'), 'rendered exit')
    await term({ action: 'close', id: tab.id })
    console.log('Verified Linux terminal, working folder and cleanup.')
  }
  void run().catch(async error => {
    console.error(error)
    if (forge) {
      try { console.error(linux('diagnostic', temporary)) } catch { /* preserve original error */ }
    }
    if (win) await capture('failure').catch(() => {})
    app.exit(1)
  })
}
