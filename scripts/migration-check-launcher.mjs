import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export async function launchMigrationCheck(script, {
  distribution = '', output = resolve('test-results/migration'), tempBase = tmpdir(),
  executable, environment = process.env, stderr = process.stderr
} = {}) {
  const result = join(output, 'result.json')
  await mkdir(output, { recursive: true })
  await rm(result, { force: true })

  const root = await mkdtemp(join(tempBase, 'migration-electron-'))
  let report
  try {
    // Electron needs these paths before it becomes ready, including on a clean Windows profile.
    for (const name of ['desktop', 'home', 'copilot']) await mkdir(join(root, name))
    const env = { ...environment }
    for (const key of Object.keys(env)) {
      if (/^(ELECTRON_RUN_AS_NODE|MIGRATION_CHECK_.*|COPILOT_HOME|COPILOT_DESKTOP_CLI_HOME|COPILOT_OFFLINE)$/i.test(key)) delete env[key]
    }
    const child = spawn(executable ?? (await import('electron')).default, [script, '--disable-gpu'], {
      env: {
        ...env, MIGRATION_CHECK_ROOT: root, MIGRATION_CHECK_OUTPUT: output, MIGRATION_CHECK_WSL: distribution,
        COPILOT_HOME: join(root, 'copilot'), COPILOT_DESKTOP_CLI_HOME: join(root, 'controller'), COPILOT_OFFLINE: 'true'
      },
      stdio: ['ignore', 'inherit', 'pipe'], windowsHide: true
    })
    let errors = ''
    child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; stderr.write(chunk) })
    // Wait for the error pipe to drain, even when the process has already exited.
    const [code, signal] = await once(child, 'close')
    assert.equal(code, 0, signal ? `Migration check stopped by ${signal}` : `Migration check exited with code ${code}`)
    if (distribution) assert.doesNotMatch(errors, /Error occurred in handler for 'desktop:(sidebar-view-changed|tools-state)'/)
    assert.ok(!errors.includes("Error occurred in handler for 'desktop-settings:migration-"), 'closing Settings must not log an expected migration handler error')

    report = await readFile(join(root, 'result.json'), 'utf8')
    const { passed, checks } = JSON.parse(report)
    assert.equal(passed, true)
    assert.ok(Array.isArray(checks) && checks.length > 0, 'missing migration checks')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
  // Publish last. The fixture and the checkout can be on different drives.
  await writeFile(result, report, { flag: 'wx' })
}
