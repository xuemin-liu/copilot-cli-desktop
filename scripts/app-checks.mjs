// Runs the real-app checks that need no sign-in and no paid call, one at a time, because they compete for window focus.
// The daily workflow (.github/workflows/app-checks.yml) uses the same lists.
//
//   corepack pnpm app:checks                        this computer
//   corepack pnpm app:checks --wsl <distribution>   sessions in WSL, on Windows
//   node scripts/app-checks.mjs --list              only print the lists
import { spawn } from 'node:child_process'
import { appendFileSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

// `minutes` is longer than the check's own limits together, so that a slow check ends itself and cleans up.
// Checks without `systems` run everywhere. PROJECT_HEALTH.md gives the reason for each one that does not.
export const APP_CHECKS = [
  { script: 'session-restore-check.mjs', minutes: 15 },
  { script: 'window-recovery-check.mjs', minutes: 5 },
  { script: 'renderer-recovery-check.mjs', minutes: 3 },
  { script: 'electron-side-chat-check.mjs', args: ['--popout'], minutes: 6 },
  { script: 'electron-side-chat-check.mjs', args: ['--stopped-notice'], minutes: 6 },
  { script: 'stopped-notice-check.mjs', minutes: 3 },
  { script: 'global-browser-tabs-check.mjs', minutes: 8 },
  { script: 'provider-settings-check.mjs', minutes: 3 },
  { script: 'schedule-limits-check.mjs', minutes: 3 },
  { script: 'electron-output-check.mjs', minutes: 3 },
  { script: 'git-panel-app-check.mjs', minutes: 10 },
  { script: 'terminal-paste-check.mjs', minutes: 3 },
  // It measures text, and the Linux runner has no font of the usual width.
  { script: 'sidebar-projects-check.mjs', minutes: 3, systems: ['win32'] },
  { script: 'usage-electron-check.mjs', minutes: 3 },
  // Settings offers Migration on Windows only.
  { script: 'migration-electron-check.mjs', minutes: 4, systems: ['win32'] },
  { script: 'missing-folder-recovery-check.mjs', args: ['--out', 'test-results/missing-folder'], minutes: 21 },
]
export const WSL_CHECKS = [
  { script: 'wsl-worktree-session-check.mjs', minutes: 13 },
  { script: 'wsl-side-chat-check.mjs', minutes: 11 },
]

const title = check => [check.script.replace(/\.mjs$/, ''), ...(check.args ?? [])].join(' ')

/** What to run for the given arguments. A check left out for this system is not in the result. */
export function selectChecks(argv, platform = process.platform) {
  if (argv.length === 0 || (argv.length === 1 && argv[0] === '--list')) {
    return { list: argv.length === 1, checks: APP_CHECKS.filter(check => !check.systems || check.systems.includes(platform)) }
  }
  if (argv.length === 2 && argv[0] === '--wsl' && /^[\w.-]+$/.test(argv[1]) && !argv[1].startsWith('-')) {
    if (platform !== 'win32') throw new Error('--wsl starts the app on Windows. Inside Linux, run app:checks without it.')
    return { list: false, checks: WSL_CHECKS.map(check => ({ ...check, args: [argv[1]] })) }
  }
  throw new Error('Usage: node scripts/app-checks.mjs [--list | --wsl <distribution>]')
}

/** End a check and everything it started. A check can put Electron in its own process group, so find the children first. */
async function endTree(child) {
  const { killProcessTree, ownedProcessIds } = await import('../dist/src/main/process-tree.js')
  const running = () => child.exitCode === null && child.signalCode === null
  // Windows finds the children itself.
  const owned = process.platform === 'win32' ? [] : await ownedProcessIds(child.pid)
  // Once the check has exited, its process ID can belong to something else.
  if (running()) await killProcessTree(child.pid)
  for (const id of owned) for (const target of [-id, id]) {
    try { process.kill(target, 'SIGKILL') } catch { /* already gone, or not the leader of a group */ }
  }
}

function runCheck(check, env, folder) {
  return new Promise(resolve => {
    const start = performance.now()
    let timer
    let ending
    const finish = async result => {
      clearTimeout(timer)
      // The next check must not start beside what is left of this one.
      await ending
      resolve({ title: title(check), result, seconds: Math.round((performance.now() - start) / 1000) })
    }
    const child = spawn(process.execPath, [join(folder, check.script), ...(check.args ?? [])], {
      env, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true, detached: process.platform !== 'win32',
    })
    child.once('error', () => finish('could not start'))
    child.once('exit', (code, signal) => finish(ending ? `timed out after ${check.minutes} min` : code === 0 ? 'passed' : `failed (${signal ?? 'exit ' + code})`))
    timer = setTimeout(() => {
      ending = endTree(child).catch(error => console.error(`Could not end ${title(check)}: ${error.message}`))
    }, check.minutes * 60_000)
  })
}

/** Runs every check, also after a failure. */
export async function runChecks(checks, env, folder = import.meta.dirname) {
  const results = []
  for (const check of checks) {
    console.log(`\n=== ${title(check)}`)
    results.push(await runCheck(check, env, folder))
    console.log(`=== ${title(check)}: ${results.at(-1).result}, ${results.at(-1).seconds} s`)
  }
  return results
}

export const report = results => ['| Check | Result | Seconds |', '| --- | --- | ---: |',
  ...results.map(({ title, result, seconds }) => `| ${title} | ${result} | ${seconds} |`)].join('\n')

async function main() {
  const { list, checks } = selectChecks(process.argv.slice(2))
  if (list) {
    for (const [name, group] of [['This system', checks], ['--wsl', WSL_CHECKS]]) console.log(`${name}: ${group.map(title).join(', ')}`)
    return
  }
  const { checkCli, checkEnvironment } = await import('../dist/scripts/check-conversation.js')
  const directory = await mkdtemp(join(tmpdir(), 'app-checks-'))
  try {
    // No accounts, tokens or CLI updates, and a model address where nothing listens. Checks that need a model start their own.
    const env = await checkEnvironment(directory, 'http://127.0.0.1:1/v1', 'ui-check-model')
    // A missing CLI must not look like a passing run. The WSL checks look for one inside the distribution themselves.
    if (!process.argv.includes('--wsl')) await checkCli(env)
    const results = await runChecks(checks, env)
    const table = report(results)
    console.log(`\n${table}`)
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${table}\n`)
    if (results.some(({ result }) => result !== 'passed')) process.exitCode = 1
  } finally {
    await rm(directory, { recursive: true, force: true, maxRetries: 5 }).catch(error => console.error(`Left behind: ${error.message}`))
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main().catch(error => { console.error(error.message); process.exitCode = 1 })
}
