import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { windowsSystemExecutable } from '../src/main/resolve-copilot.js'
import { seedSourceStore } from './usage-source-fixture.js'

const execFileAsync = promisify(execFile)
const PACKAGE_SMOKE_ENVIRONMENT = 'COPILOT_DESKTOP_PACKAGE_SMOKE'
const PACKAGE_SMOKE_READY_MARKER = '[package-smoke] renderer-ready'
const STARTUP_TIMEOUT_MS = process.platform === 'win32' ? 25_000 : 15_000

async function main(): Promise<void> {
  const defaultExecutable = process.platform === 'win32' ? 'release/win-unpacked/Copilot CLI Desktop.exe'
    : process.platform === 'darwin' ? `release/mac${process.arch === 'arm64' ? '-arm64' : ''}/Copilot CLI Desktop.app/Contents/MacOS/Copilot CLI Desktop`
    : 'release/linux-unpacked/copilot-cli-desktop'
  const executable = resolve(process.argv[2] ?? defaultExecutable)
  const isolatedUserData = await mkdtemp(join(tmpdir(), 'copilot-desktop-package-smoke-'))
  const isolatedCopilotHome = join(isolatedUserData, 'copilot')
  try {
    seedSourceStore(isolatedCopilotHome, 'package-smoke')
    const file = join(isolatedUserData, 'desktop.json')
    const legacy = JSON.stringify({
      trayEnabled: false, automaticUpdateChecks: false, notifications: false,
      profiles: [
        { name: 'Offline', path: join(isolatedUserData, 'offline'), permissionPreset: 'read-only',
          otherCli: { codex: { model: 'fixture' } }, manualSessionStart: true },
        { name: 'General', path: join(isolatedUserData, 'general'), general: true, manualSessionStart: true },
      ],
    })
    await writeFile(file, legacy)
    for (let run = 1; run <= 2; run++) {
      await checkLaunch(executable, isolatedUserData, isolatedCopilotHome)
      const saved = JSON.parse(await readFile(file, 'utf8'))
      assert.equal(saved.workspaceDefaultsVersion, 1)
      assert.equal(saved.workspaceDefaults.permissionPreset, 'default')
      assert.equal(saved.profiles[0].permissionPreset, 'read-only')
      assert.equal(saved.profiles[0].otherCli.codex.model, 'fixture')
      assert.deepEqual(saved.profiles[0].overriddenFields, ['permissionPreset', 'otherCli.codex.model'])
      assert.deepEqual(saved.profiles[1].overriddenFields, [])
      assert.equal(saved.profiles[1].general, true)
      const backups = (await readdir(isolatedUserData)).filter(name => name.startsWith('desktop.json.pre-defaults-'))
      assert.equal(backups.length, 1)
      assert.equal(await readFile(join(isolatedUserData, backups[0]!), 'utf8'), legacy)
    }
    console.log('[package-smoke] Verified the installed workspace upgrade, backup and second launch.')
  } finally {
    await rm(isolatedUserData, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 })
  }
}

async function checkLaunch(executable: string, isolatedUserData: string, isolatedCopilotHome: string): Promise<void> {
  let stopped = false
  let stderr = ''
  let signalRendererReady!: () => void
  const rendererReady = new Promise<{ kind: 'ready' }>((resolveReady) => {
    signalRendererReady = () => resolveReady({ kind: 'ready' })
  })
  const child = spawn(executable, [`--user-data-dir=${isolatedUserData}`, '--disable-gpu'], {
    env: {
      ...process.env,
      ELECTRON_ENABLE_LOGGING: '1',
      COPILOT_HOME: isolatedCopilotHome,
      [PACKAGE_SMOKE_ENVIRONMENT]: '1',
    },
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString('utf8')}`.slice(-8_000)
    if (stderr.includes(PACKAGE_SMOKE_READY_MARKER)) signalRendererReady()
  })
  const termination = new Promise<
    | { kind: 'error'; error: Error }
    | { kind: 'exit'; code: number | null; signal: NodeJS.Signals | null }
  >((resolveTermination) => {
    child.once('error', (error) => {
      stopped = true
      resolveTermination({ kind: 'error', error })
    })
    child.once('exit', (code, signal) => {
      stopped = true
      resolveTermination({ kind: 'exit', code, signal })
    })
  })

  try {
    let startupTimer: NodeJS.Timeout | undefined
    const outcome = await Promise.race([
      termination,
      rendererReady,
      new Promise<null>((resolveWait) => {
        startupTimer = setTimeout(() => resolveWait(null), STARTUP_TIMEOUT_MS)
      }),
    ])
    if (startupTimer) clearTimeout(startupTimer)
    if (!outcome) {
      throw new Error(
        `${basename(executable)} did not finish its startup check within ${STARTUP_TIMEOUT_MS}ms.${stderr ? `\n${stderr.trim()}` : ''}`,
      )
    }
    if (outcome.kind === 'error') {
      throw new Error(`Unable to launch ${basename(executable)}: ${outcome.error.message}`)
    }
    if (outcome.kind === 'ready') {
      assert.doesNotMatch(stderr, /Unhandled promise rejection:.*child_process\.fork/, 'PTY teardown attempted a prohibited fork')
      const ledger = new DatabaseSync(join(isolatedUserData, 'usage.sqlite'), { readOnly: true })
      try {
        const samples = ledger.prepare('SELECT payload FROM samples').all()
        if (samples.length !== 1 || JSON.parse(String(samples[0]!.payload)).input !== 50) throw new Error('Packaged usage worker failed to retain its fixture')
        if (!ledger.prepare("SELECT value FROM metadata WHERE key='lastBackup'").get()) throw new Error('Packaged usage backup did not complete')
      } finally { ledger.close() }
      console.log(`[package-smoke] ${basename(executable)} loaded its renderer, collected usage and verified a backup successfully.`)
      return
    }
    if (outcome.code !== 0) {
      throw new Error(
        `${basename(executable)} exited during startup (code ${String(outcome.code)}, signal ${String(outcome.signal ?? 'none')}).${stderr ? `\n${stderr.trim()}` : ''}`,
      )
    }
    throw new Error(`${basename(executable)} exited without confirming that its renderer loaded.${stderr ? `\n${stderr.trim()}` : ''}`)
  } finally {
    if (!stopped && child.pid) {
      // The smoke-only app path exits itself after reporting renderer readiness.
      await Promise.race([termination, new Promise((resolveWait) => setTimeout(resolveWait, 3_000))])
    }
    if (!stopped && child.pid && process.platform !== 'win32') {
      child.kill('SIGTERM')
      await Promise.race([termination, new Promise(resolveWait => setTimeout(resolveWait, 5_000))])
      if (!stopped) { child.kill('SIGKILL'); await termination }
    }
    if (!stopped && child.pid && process.platform === 'win32') {
      // Let Electron close its sandboxed children and release the profile before
      // falling back to forced termination. Killing the browser first can leave
      // a restricted child alive long enough to lock the temporary profile.
      await execFileAsync(windowsSystemExecutable('taskkill.exe'), ['/PID', String(child.pid), '/T'], {
        windowsHide: true,
        timeout: 10_000,
      }).catch(() => undefined)
      await Promise.race([termination, new Promise((resolveWait) => setTimeout(resolveWait, 5_000))])
      if (!stopped) {
        await execFileAsync(windowsSystemExecutable('taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], {
          windowsHide: true,
          timeout: 10_000,
        }).catch(() => undefined)
        await Promise.race([termination, new Promise((resolveWait) => setTimeout(resolveWait, 5_000))])
      }
    }
  }
}

main().catch((error: unknown) => {
  console.error('[package-smoke] failed:', error)
  process.exitCode = 1
})
