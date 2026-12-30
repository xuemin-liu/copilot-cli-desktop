import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import test from 'node:test'
import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises'
import { codexUpdateEnvironment, matchesNpmPrefix, recoverInterruptedCodexSwap, replaceCodexPackage, retirePreviousCodexPackages, runCodexNpmCommand, verifyStagedCodex } from './codex-npm-update.js'

test('Codex npm updates keep npm and network configuration but exclude workspace paths and credentials', async () => {
  const workspace = process.cwd()
  const nodeBin = dirname(process.execPath)
  const input = {
    PATH: [workspace, '.', nodeBin].join(delimiter), NODE_OPTIONS: '--require=./workspace.js',
    GH_TOKEN: 'fixture-token', COPILOT_DESKTOP_PR_STATE: 'fixture-review-state',
    npm_config_prefix: 'fixture-prefix', npm_config_registry: 'https://registry.example.invalid/',
    HTTPS_PROXY: 'http://proxy.example.invalid', NODE_EXTRA_CA_CERTS: 'fixture-ca',
  }
  const found = await codexUpdateEnvironment(input, [workspace])
  assert.equal(found.workspaceOnPath, true)
  assert.deepEqual(found.env, {
    PATH: nodeBin, npm_config_prefix: input.npm_config_prefix, npm_config_registry: input.npm_config_registry,
    HTTPS_PROXY: input.HTTPS_PROXY, NODE_EXTRA_CA_CERTS: input.NODE_EXTRA_CA_CERTS,
  })
  assert.ok(input.GH_TOKEN, 'does not mutate the caller environment')
})

test('Codex npm update targets only the resolved launcher and package in the effective global prefix', async () => {
  const prefix = await realpath(await mkdtemp(join(tmpdir(), 'codex-npm-prefix-test-')))
  try {
    const windows = process.platform === 'win32'
    const packageDir = join(prefix, ...(windows ? [] : ['lib']), 'node_modules', '@openai', 'codex')
    const entry = join(packageDir, 'bin', 'codex.js')
    const launcher = windows ? join(prefix, 'codex.cmd') : join(prefix, 'bin', 'codex')
    await mkdir(dirname(entry), { recursive: true })
    await mkdir(dirname(launcher), { recursive: true })
    await writeFile(entry, '')
    if (windows) await writeFile(launcher, '')
    else await symlink(entry, launcher)
    await writeFile(join(packageDir, 'package.json'), JSON.stringify({ name: '@openai/codex', version: '0.171.0' }))
    const resolved = {
      cli: 'codex' as const, command: windows ? process.execPath : launcher, prefixArgs: windows ? [entry] : [],
      resolvedPath: launcher, version: '0.171.0', error: null,
    }
    assert.equal(await matchesNpmPrefix(resolved, prefix, []), true)
    assert.equal(await matchesNpmPrefix(resolved, prefix, [prefix]), false)
    assert.equal(await matchesNpmPrefix(resolved, dirname(prefix), []), false)
    assert.equal(await matchesNpmPrefix({ ...resolved, version: '0.172.0' }, prefix, []), false)
  } finally {
    await rm(prefix, { recursive: true, force: true })
  }
})

test('timing out npm terminates its child before opening the update gate', { timeout: 12_000 }, async t => {
  const cwd = await mkdtemp(join(tmpdir(), 'codex-npm-tree-test-'))
  const controller = new AbortController()
  const cancel = (): void => {
    t.mock.timers.reset() // The Windows tree cleanup fallback uses real timeouts.
    controller.abort()
  }
  t.signal.addEventListener('abort', cancel, { once: true })
  let command: Promise<string> | undefined
  try {
    t.signal.throwIfAborted()
    const marker = join(cwd, 'heartbeat')
    // Both processes must outlive the test limit if tree termination breaks, but eventually release the pipes.
    const expiry = 'setTimeout(() => process.exit(1), 20_000);'
    const descendant = `const fs = require('node:fs'); setInterval(() => fs.appendFileSync('heartbeat', 'x'), 30); ${expiry}`
    const parent = `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}], { stdio: 'inherit' }); ${expiry}`

    // Start the real process tree before advancing the command clock, even on a busy runner.
    t.mock.timers.enable({ apis: ['setTimeout'] })
    command = runCodexNpmCommand({ command: process.execPath, prefixArgs: [] }, ['-e', parent], {
      cwd, env: process.env, timeout: 1_500, signal: controller.signal,
    })
    let settled = false
    const markSettled = (): void => { settled = true }
    void command.then(markSettled, markSettled)
    const waitForHeartbeat = async (previous: number): Promise<void> => {
      await t.waitFor(async () => {
        if (!settled && !t.signal.aborted) assert.ok((await readFile(marker)).length > previous, 'waiting for a heartbeat')
      }, { interval: 20, timeout: 8_000 })
      t.signal.throwIfAborted()
      if (settled) {
        await command
        assert.fail('npm exited before its deadline')
      }
    }

    await waitForHeartbeat(0)
    t.mock.timers.tick(1_499)
    await turn()
    // An unsettled command can already be stopping. Require a fresh write just before the deadline.
    await waitForHeartbeat((await readFile(marker)).length)
    t.mock.timers.tick(1)
    t.mock.timers.reset()
    await assert.rejects(command, /timed out/)
    const after = await readFile(marker, 'utf8')
    assert.ok(after.length > 0, 'descendant was running')
    await delay(150)
    assert.equal(await readFile(marker, 'utf8'), after, 'descendant cannot keep writing after timeout')
  } finally {
    t.signal.removeEventListener('abort', cancel)
    cancel()
    await command?.catch(() => {})
    await rm(cwd, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 })
  }
})

test('a broken staged platform dependency leaves the existing Codex package in place', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-npm-stage-test-'))
  try {
    const stage = join(root, 'stage')
    const current = join(root, 'codex')
    const staged = join(stage, 'codex')
    await mkdir(current)
    await mkdir(staged, { recursive: true })
    await writeFile(join(current, 'version'), 'working')
    await writeFile(join(staged, 'version'), 'broken')
    await assert.rejects(replaceCodexPackage(current, staged, stage, {
      staged: () => verifyStagedCodex(staged, 'codex-test-platform', '1.2.3', async () => assert.fail('missing platform package')),
      installed: async () => assert.fail('a broken staged package must not be published'),
    }), /staged Codex CLI could not be verified/)
    assert.equal(await readFile(join(current, 'version'), 'utf8'), 'working')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the original Codex package is restored if verification fails after the swap', async () => {
  const root = await mkdtemp(join(tmpdir(), 'codex-npm-rollback-test-'))
  try {
    const stage = join(root, 'stage')
    const current = join(root, 'codex')
    const staged = join(stage, 'codex')
    await mkdir(current)
    await mkdir(staged, { recursive: true })
    await writeFile(join(current, 'version'), 'working')
    await writeFile(join(staged, 'version'), 'candidate')
    await assert.rejects(replaceCodexPackage(current, staged, stage, {
      async staged() { assert.equal(await readFile(join(current, 'version'), 'utf8'), 'working') },
      async installed() {
        assert.equal(await readFile(join(current, 'version'), 'utf8'), 'candidate')
        throw new Error('fixture verification failed')
      },
    }), /fixture verification failed/)
    assert.equal(await readFile(join(current, 'version'), 'utf8'), 'working')
    assert.equal(await readFile(join(staged, 'version'), 'utf8'), 'candidate')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an interrupted Codex package swap restores the verified backup before the CLI can be probed', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-npm-recovery-test-')))
  try {
    const current = join(root, 'codex')
    const stage = await mkdtemp(join(root, '.desktop-codex-update-'))
    const backup = join(stage, 'previous-package')
    await mkdir(current)
    const manifest = JSON.stringify({ name: '@openai/codex', version: '0.171.0' })
    await writeFile(join(current, 'package.json'), manifest)
    await recoverInterruptedCodexSwap(current, async () => assert.fail('a live package needs no recovery'))
    await rename(current, backup)
    await assert.rejects(recoverInterruptedCodexSwap(current, async () => 'codex-cli 0.172.0'), /files are retained/)
    assert.equal(await readFile(join(backup, 'package.json'), 'utf8'), manifest)
    await recoverInterruptedCodexSwap(current, async (folder) => {
      assert.equal(folder, backup)
      return 'codex-cli 0.171.0'
    })
    assert.equal(await readFile(join(current, 'package.json'), 'utf8'), manifest)
    await assert.rejects(readFile(join(backup, 'package.json'), 'utf8'), { code: 'ENOENT' })
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an obsolete Codex backup cannot make the next interrupted swap ambiguous', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'codex-npm-sequential-swaps-')))
  try {
    const current = join(root, 'codex')
    const previousStage = await mkdtemp(join(root, '.desktop-codex-update-'))
    const previousBackup = join(previousStage, 'previous-package')
    const manifest = (version: string) => JSON.stringify({ name: '@openai/codex', version })
    await mkdir(current)
    await mkdir(previousBackup)
    await writeFile(join(current, 'package.json'), manifest('0.172.0'))
    await writeFile(join(previousBackup, 'package.json'), manifest('0.171.0'))
    assert.equal(await retirePreviousCodexPackages(current), true)
    await assert.rejects(readFile(join(previousBackup, 'package.json'), 'utf8'), { code: 'ENOENT' })

    const laterStage = await mkdtemp(join(root, '.desktop-codex-update-'))
    await rename(current, join(laterStage, 'previous-package'))
    await recoverInterruptedCodexSwap(current, async (folder) => {
      const saved = JSON.parse(await readFile(join(folder, 'package.json'), 'utf8')) as { version: string }
      return `codex-cli ${saved.version}`
    })
    assert.equal(await readFile(join(current, 'package.json'), 'utf8'), manifest('0.172.0'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
