import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { checkProcess, SandboxUnavailable, SmokeFailure } from './package-process.js'
import { seedSourceStore } from './usage-source-fixture.js'

async function main(): Promise<void> {
  const defaultExecutable = process.platform === 'win32' ? 'release/win-unpacked/Copilot CLI Desktop.exe'
    : process.platform === 'darwin' ? `release/mac${process.arch === 'arm64' ? '-arm64' : ''}/Copilot CLI Desktop.app/Contents/MacOS/Copilot CLI Desktop`
    : 'release/linux-unpacked/copilot-cli-desktop'
  const legacyPackage = process.argv[3] === '--legacy'
  if (process.argv.length > 4 || (process.argv[3] && !legacyPackage) || process.argv[2]?.startsWith('--')) {
    throw new SmokeFailure('Expected [executable [--legacy]]')
  }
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
      await checkLaunch(executable, isolatedUserData, isolatedCopilotHome, !legacyPackage)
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

async function checkLaunch(executable: string, isolatedUserData: string, isolatedCopilotHome: string, requirePty: boolean): Promise<void> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ELECTRON_ENABLE_LOGGING: '1',
    COPILOT_HOME: isolatedCopilotHome,
    COPILOT_DESKTOP_PACKAGE_SMOKE: '1',
    COPILOT_DESKTOP_MEETING_MCP_PORT: '0',
  }
  if (process.platform !== 'win32') {
    delete env.SHELL
    env.HOME = isolatedUserData
    env.XDG_CONFIG_HOME = join(isolatedUserData, 'config')
    env.XDG_CACHE_HOME = join(isolatedUserData, 'cache')
    env.XDG_DATA_HOME = join(isolatedUserData, 'data')
    env.XDG_STATE_HOME = join(isolatedUserData, 'state')
  }
  const start = Date.now()
  await checkProcess(executable, [`--user-data-dir=${isolatedUserData}`, '--disable-gpu'], env, requirePty)
  const ledger = new DatabaseSync(join(isolatedUserData, 'usage.sqlite'), { readOnly: true })
  try {
    const samples = ledger.prepare('SELECT payload FROM samples').all()
    if (samples.length !== 1 || JSON.parse(String(samples[0]!.payload)).input !== 50) throw new SmokeFailure('Packaged usage worker failed to retain its fixture')
    if (!ledger.prepare("SELECT value FROM metadata WHERE key='lastBackup'").get()) throw new SmokeFailure('Packaged usage backup did not complete')
  } finally { ledger.close() }
  console.log(`[package-smoke] Verified renderer, ${requirePty ? 'PTY' : 'legacy mode (PTY unverified)'}, usage, backup and smoke exit in ${Date.now() - start} ms.`)
}

main().catch((error: unknown) => {
  console.error('[package-smoke] failed:', error instanceof SmokeFailure ? error.message : 'Profile, migration or backup check failed')
  // Reserved for the disposable Linux pilot. Never retry a general crash.
  process.exitCode = error instanceof SandboxUnavailable ? 78 : 1
})
