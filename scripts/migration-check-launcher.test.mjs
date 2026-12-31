import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { launchMigrationCheck } from './migration-check-launcher.mjs'

const report = JSON.stringify({ passed: true, checks: ['this run'] })

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'migration launcher-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const output = join(dir, 'results')
  const tempBase = join(dir, 'temp')
  const result = join(output, 'result.json')
  const script = join(dir, 'child.mjs')
  await mkdir(tempBase)
  await mkdir(output)
  await writeFile(script, `
    import assert from 'node:assert/strict'
    import { existsSync, writeFileSync } from 'node:fs'
    import { join } from 'node:path'
    const { MIGRATION_CHECK_ROOT: root, MIGRATION_CHECK_OUTPUT: output, SCENARIO: mode } = process.env
    for (const name of ['desktop', 'home', 'copilot']) assert.ok(existsSync(join(root, name)))
    assert.equal(process.env.COPILOT_HOME, join(root, 'copilot'))
    assert.equal(Object.keys(process.env).some(key => /^electron_run_as_node$/i.test(key)), false)
    assert.equal(existsSync(join(output, 'result.json')), false)
    if (mode !== 'missing') {
      const result = ${report}
      if (mode === 'empty') result.checks = []
      if (mode === 'failed') result.passed = false
      writeFileSync(join(root, 'result.json'), JSON.stringify(result))
    }
    if (mode === 'exit') process.exitCode = 9
    if (mode === 'handler') process.stderr.write("Error occurred in handler for 'desktop-settings:migration-import'")
    if (mode === 'wsl') process.stderr.write("Error occurred in handler for 'desktop:tools-state'")
  `)
  const run = (scenario, options = {}) => launchMigrationCheck(script, {
    executable: process.execPath, tempBase, output, stderr: { write() {} },
    environment: { SystemRoot: process.env.SystemRoot, Electron_Run_As_Node: '1', SCENARIO: scenario },
    ...options
  })
  return { output, result, run, tempBase }
}

test('migration publishes only the current report and preserves other output', async t => {
  const { output, result, run, tempBase } = await fixture(t)
  const other = join(output, 'other.txt')
  await writeFile(other, 'keep')
  await writeFile(result, '{"passed":true,"checks":["old"]}')
  await assert.rejects(run('missing'), { code: 'ENOENT' })
  assert.deepEqual(await readdir(output), ['other.txt'])
  await run('pass')
  assert.equal(await readFile(result, 'utf8'), report)
  assert.equal(await readFile(other, 'utf8'), 'keep')
  assert.deepEqual(await readdir(tempBase), [])
})

test('migration rejects failed children and invalid evidence without publishing or leaking a profile', async t => {
  const { output, run, tempBase } = await fixture(t)
  await assert.rejects(run('empty'), /missing migration checks/)
  await assert.rejects(run('failed'), { code: 'ERR_ASSERTION' })
  await assert.rejects(run('exit'), /exited with code 9/)
  await assert.rejects(run('handler'), /closing Settings/)
  await assert.rejects(run('wsl', { distribution: 'Test' }), /tools-state/)
  await assert.rejects(run('pass', { executable: join(tempBase, 'missing') }), { code: 'ENOENT' })
  assert.deepEqual(await readdir(output), [])
  assert.deepEqual(await readdir(tempBase), [])
})

test('blocked migration output leaves no fixture and never removes a directory named result.json', async t => {
  const { output, result, run, tempBase } = await fixture(t)
  await mkdir(result)
  await writeFile(join(result, 'other.txt'), 'keep')
  await assert.rejects(run('pass'))
  assert.equal(await readFile(join(result, 'other.txt'), 'utf8'), 'keep')
  const blocked = join(output, 'file')
  await writeFile(blocked, '')
  await assert.rejects(run('pass', { output: join(blocked, 'results') }))
  assert.deepEqual(await readdir(tempBase), [])
})
