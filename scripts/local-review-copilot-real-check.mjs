// Manual proof, with the real Copilot CLI and paid model calls: a Windows Copilot session hosts /review-and-fix-local
// through its Desktop helper, and a hidden Copilot reviewer reads the snapshot page by page through its own helper.
// The real app, built from this tree, on its own data folder, Copilot home and meeting port, in a scratch repository.
// Nothing here asserts what the model does: the script sends the person's message, answers Desktop's questions as the
// person would, and keeps the evidence (run.log, both conversations' event logs, the meeting folder) for reading.
//
//   npm run build
//   node scripts/local-review-copilot-real-check.mjs --out D:\local-review-proof [--minutes 30] [--restricted-reviewer]
//
// --restricted-reviewer switches the project to Restricted permissions once the host session runs, so the hidden reviewer
// starts with read and search tools only. It cannot page through its helper, and its round receipt must stay incomplete.
// Windows only. Needs Copilot CLI signed in. --out must be a new folder on a plain drive.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const delay = (ms) => new Promise((accept) => setTimeout(accept, ms))

function option(name, fallback) {
  const at = process.argv.indexOf(`--${name}`)
  return at === -1 ? fallback : process.argv[at + 1]
}

if (!process.versions.electron) {
  assert.equal(process.platform, 'win32', 'Windows only')
  const out = option('out', 'D:\\local-review-proof')
  assert.ok(!out.toLowerCase().includes('appdata'), '--out must be on a plain drive')
  for (const name of ['desktop', 'copilot-home', 'screens']) mkdirSync(join(out, name), { recursive: true })
  // The person has already trusted their own project in Copilot. Reviewer checkouts are trusted through Desktop's question.
  writeFileSync(join(out, 'copilot-home', 'config.json'), JSON.stringify({ trustedFolders: [join(out, 'project')] }))
  const env = {
    ...process.env,
    LIVE_DIR: out,
    LIVE_MINUTES: option('minutes', '30'),
    LIVE_RESTRICTED: process.argv.includes('--restricted-reviewer') ? '1' : '',
    COPILOT_HOME: join(out, 'copilot-home'),
    COPILOT_DESKTOP_MEETING_MCP_PORT: '0',
  }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url)], { env, stdio: 'inherit', windowsHide: true })
  const code = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', accept) })
  console.log(`Desktop exited with ${code}. Evidence: ${out}`)
  process.exit(code ?? 1)
} else {
  const { app, BrowserWindow, dialog } = await import('electron')
  const directory = process.env.LIVE_DIR
  const userData = join(directory, 'desktop')
  app.setPath('userData', userData)
  // A locked or covered screen must not pause the terminals.
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
  const say = (text) => { const line = `${new Date().toISOString().slice(11, 19)} ${text}`; console.log(line); appendFileSync(join(directory, 'run.log'), `${line}\n`) }
  // The person's answers: trust the folder once, allow the reviewers, allow this meeting's snapshot. All are button 1.
  const ANSWERED = new Set(['Copilot folder trust', 'Private local review', 'Hidden reviewers', 'Start hidden reviewers?'])
  dialog.showMessageBox = async (owner, given) => {
    const options = given ?? owner
    const known = ANSWERED.has(options.title) || /reviewer|trust|local review/i.test(`${options.title} ${options.message}`)
    say(`DIALOG "${options.title}" ${JSON.stringify(options.buttons)} -> ${known ? options.buttons?.[1] : options.buttons?.[options.cancelId ?? 0]}\n    ${String(options.message).replace(/\n/g, '\n    ')}\n    ${String(options.detail ?? '').replace(/\n/g, '\n    ')}`)
    return { response: known ? 1 : options.cancelId ?? 0, checkboxChecked: false }
  }

  void run().catch((error) => { say(`FAILED ${error?.stack ?? error}`); app.exit(1) })

  async function run() {
    writeFileSync(join(directory, 'gitconfig'), '[user]\n\tname = Local Review Check\n\temail = check@example.com\n[init]\n\tdefaultBranch = main\n[core]\n\tautocrlf = false\n')
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    process.env.GIT_CONFIG_GLOBAL = join(directory, 'gitconfig')
    const repo = join(directory, 'project')
    assert.ok(!existsSync(repo), `${repo} is left from an earlier run: use a new --out`)
    mkdirSync(join(repo, 'src'), { recursive: true })
    const git = (...args) => execFileSync('git', args, { cwd: repo, env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    const rates = (bump) => Array.from({ length: 420 }, (_, index) => `  ["region-${String(index).padStart(3, '0')}", ${(index % 17) + 1 + (bump && index % 2 ? 1 : 0)}, "tier-${index % 5}", "${bump && index % 2 ? 'revised 2026 schedule' : 'standard schedule'}"],`).join('\n')
    const pricing = (limit) => `const { RATES } = require('./rates.js')\n\n/** The price of an order. Orders of ten units or more get ten percent off. */\nfunction price(region, units) {\n  const rate = RATES.find(([name]) => name === region)\n  if (!rate) throw new Error('Unknown region ' + region)\n  const total = rate[1] * units\n  return units ${limit} 10 ? total * 0.9 : total\n}\n\nmodule.exports = { price }\n`
    writeFileSync(join(repo, 'src', 'rates.js'), `const RATES = [\n${rates(false)}\n]\n\nmodule.exports = { RATES }\n`)
    writeFileSync(join(repo, 'src', 'pricing.js'), pricing('>='))
    writeFileSync(join(repo, 'test.js'), `const assert = require('node:assert')\nconst { price } = require('./src/pricing.js')\nassert.equal(price('region-000', 1), 1)\nassert.equal(price('region-000', 10), 9, 'ten units get the discount')\nconsole.log('ok')\n`)
    git('init', '-q')
    git('add', '.')
    git('commit', '-q', '-m', 'initial')
    // The uncommitted work: a schedule update of two pages, and a discount limit that no longer matches its comment or test.
    writeFileSync(join(repo, 'src', 'rates.js'), `const RATES = [\n${rates(true)}\n]\n\nmodule.exports = { RATES }\n`)
    writeFileSync(join(repo, 'src', 'pricing.js'), pricing('>'))
    say(`Scratch repository ${repo}; uncommitted patch of ${git('diff').length} characters`)

    const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
    const project = { ...createWorkspaceProfile(repo, 'full-access', 'new'), name: 'Local review check', manualSessionStart: true }
    await writeDesktopConfig(join(userData, 'desktop.json'), {
      ...DEFAULT_DESKTOP_CONFIG, profiles: [project], activeProfileId: project.id,
      reviewerEntries: [{ id: 'copilot', cli: 'copilot' }], reviewerAllowAll: true, reviewerStartPrompt: true,
      closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false,
    })

    await import('../dist/src/main/main.js')
    await app.whenReady()
    let main
    for (let attempt = 0; attempt < 300 && !main; attempt++) {
      main = BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith('index.html'))
      if (!main) await delay(100)
    }
    assert.ok(main, 'main window loaded')
    const ui = (code) => main.webContents.executeJavaScript(code)
    for (let i = 0; i < 300; i++) { if (await ui('typeof window.copilotDesktop?.getState === "function"').catch(() => false)) break; await delay(100) }
    const getState = () => ui('window.copilotDesktop.getState()')
    let shots = 0
    const screen = async (name) => { try { writeFileSync(join(directory, 'screens', `${String(++shots).padStart(3, '0')}-${name}.png`), (await main.webContents.capturePage()).toPNG()) } catch (error) { say(`No screenshot: ${error}`) } }
    const until = async (what, probe, ms) => {
      const end = Date.now() + ms
      for (;;) {
        const value = await probe()
        if (value) return value
        if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`)
        await delay(500)
      }
    }
    await ui(`window.copilotDesktop.createTab('new', ${JSON.stringify(project.id)})`)
    const host = await until('the host session to run', async () => (await getState()).tabs.find((tab) => !tab.tempReviewer && tab.status === 'running' && tab.lastSessionId), 120_000)
    say(`Host tab ${host.id}, conversation ${host.lastSessionId}, permissions ${host.sessionPermissionPreset}`)
    const events = (sessionId) => join(process.env.COPILOT_HOME, 'session-state', sessionId, 'events.jsonl')
    // The conversation's folder appears when the CLI is up. Its event log starts with the first message.
    await until('the host conversation to start', () => existsSync(join(process.env.COPILOT_HOME, 'session-state', host.lastSessionId)), 120_000)
    await delay(12_000)
    if (process.env.LIVE_RESTRICTED) {
      // As the person would in Settings: the running host keeps its access, later sessions of the project get Restricted.
      await ui('window.copilotDesktop.openSettings()')
      const settings = await until('the Settings window', async () => BrowserWindow.getAllWindows().find((window) => window !== main && /settings/i.test(window.webContents.getURL())), 30_000)
      const sui = (code) => settings.webContents.executeJavaScript(code)
      await until('the Settings bridge', () => sui('typeof window.copilotDesktopSettings?.updateWorkspaceProfile === "function"').catch(() => false), 30_000)
      await sui('window.copilotDesktopSettings.updatePreferences({ reviewerAllowAll: false })')
      await sui(`window.copilotDesktopSettings.updateWorkspaceProfile(${JSON.stringify(project.id)}, ${JSON.stringify(project.name)}, 'read-only', 'new', ${JSON.stringify(project.launch)})`)
      settings.close()
      const after = (await getState()).tabs.find((tab) => tab.id === host.id)
      say(`Project switched to Restricted, reviewers without allow-all. Host tab now ${after?.status}, permissions ${after?.sessionPermissionPreset}`)
      await delay(3_000)
    }
    await screen('before-message')
    const message = '/review-and-fix-local Review my uncommitted changes with the configured reviewers. Include no untracked files. You may fix confirmed bugs in src/pricing.js only. The required check is: node test.js'
    await ui(`window.copilotDesktop.writeTab(${JSON.stringify(host.id)}, ${JSON.stringify(message)})`)
    await delay(1_500)
    await ui(`window.copilotDesktop.writeTab(${JSON.stringify(host.id)}, "\\r")`)
    say(`Sent as the person: ${message}`)
    await delay(10_000)
    await screen('after-message')

    const sessions = new Map([[host.lastSessionId, 'host']])
    const meetings = new Set()
    let last = '', quietSince = Date.now(), hostBytes = 0, closedAt = 0, ticks = 0
    const deadline = Date.now() + Number(process.env.LIVE_MINUTES) * 60_000
    for (;;) {
      await delay(5_000)
      const state = await getState()
      for (const tab of state.tabs) {
        if (tab.tempReviewer && tab.lastSessionId && !sessions.has(tab.lastSessionId)) {
          sessions.set(tab.lastSessionId, `reviewer-${sessions.size}`)
          say(`Hidden reviewer tab ${tab.id}, conversation ${tab.lastSessionId}, permissions ${tab.sessionPermissionPreset}, folder ${tab.sessionCwd}`)
        }
      }
      for (const meeting of state.meetings ?? []) meetings.add(meeting.id)
      const view = JSON.stringify({
        meetings: (state.meetings ?? []).map((meeting) => ({ id: meeting.id, round: meeting.round, stage: meeting.stage ?? meeting.state, host: meeting.hostDesktopTabId })),
        runs: (state.tempReviewerGroups ?? []).map((group) => ({ meeting: group.meetingId, stage: group.stage, outcome: group.outcome, seats: group.seats.map((seat) => `${seat.label}:${seat.verdict}${seat.error ? ` (${seat.error})` : ''}`) })),
        tabs: state.tabs.map((tab) => `${tab.tempReviewer ? 'reviewer' : 'host'}:${tab.status}${tab.attention ? `:${tab.attention}` : ''}`),
      })
      if (view !== last) { say(`STATE ${view}`); last = view; await screen('state') }
      else if (++ticks % 12 === 0) await screen('tick')
      const size = existsSync(events(host.lastSessionId)) ? statSync(events(host.lastSessionId)).size : 0
      if (size !== hostBytes) { hostBytes = size; quietSince = Date.now() }
      const open = (state.meetings ?? []).some((meeting) => meeting.stage !== 'closed')
      if (meetings.size && !open && !closedAt) { closedAt = Date.now(); say('No meeting is open any more.') }
      if (open) closedAt = 0
      const hostEnded = hostTurnEnded(events(host.lastSessionId))
      if (meetings.size && closedAt && hostEnded && Date.now() - quietSince > 45_000) { say('The host finished its turn after the meeting closed.'); break }
      if (!meetings.size && hostEnded && Date.now() - quietSince > 120_000) { say('The host finished its turn without opening a meeting.'); break }
      if (Date.now() > deadline) { say('Time is up: stopping with the review unfinished.'); break }
    }
    await screen('end')
    for (const [sessionId, name] of sessions) {
      if (existsSync(events(sessionId))) copyFileSync(events(sessionId), join(directory, `${name}-events.jsonl`))
    }
    say(`Conversations kept: ${[...sessions.values()].join(', ')}. Meetings: ${[...meetings].join(', ') || 'none'}`)
    app.exit(0)
  }

  /** The model's last step ended and nothing was started after it. With a quiet log, its turn is over. */
  function hostTurnEnded(path) {
    if (!existsSync(path)) return false
    const lines = readFileSync(path, 'utf8').trimEnd().split('\n')
    for (let index = lines.length - 1; index >= 0; index--) {
      let type
      try { type = JSON.parse(lines[index]).type } catch { continue }
      if (type === 'assistant.turn_end') return true
      if (type === 'assistant.turn_start' || type === 'tool.execution_start' || type === 'user.message') return false
    }
    return false
  }
}
