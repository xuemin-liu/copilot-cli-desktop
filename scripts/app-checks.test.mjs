import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { load } from 'js-yaml'
import { APP_CHECKS, WSL_CHECKS, report, runChecks, selectChecks } from './app-checks.mjs'

test('selects the checks of a system and refuses anything unclear', () => {
  assert.deepEqual(selectChecks([], 'win32').checks, APP_CHECKS.filter(check => !check.systems || check.systems.includes('win32')))
  assert.equal(selectChecks(['--list'], 'linux').list, true)
  assert.deepEqual(selectChecks(['--wsl', 'Ubuntu-24.04'], 'win32').checks.map(check => check.args), WSL_CHECKS.map(() => ['Ubuntu-24.04']))
  assert.throws(() => selectChecks(['--wsl', 'Ubuntu'], 'linux'), /on Windows/)
  for (const args of [['--wsl'], ['--wsl', '--list'], ['--wsl', 'a b'], ['--fast'], ['--list', 'x']]) {
    assert.throws(() => selectChecks(args, 'win32'), /Usage/, args.join(' '))
  }
})

test('every listed check exists and has a limit', () => {
  for (const { script, minutes } of [...APP_CHECKS, ...WSL_CHECKS]) {
    assert.ok(existsSync(join(import.meta.dirname, script)), script)
    assert.ok(minutes > 0, script)
  }
})

test('goes on after a failure and ends a stuck check with the process groups below it', async t => {
  const folder = await mkdtemp(join(tmpdir(), 'app checks test-'))
  t.after(() => rm(folder, { recursive: true, force: true, maxRetries: 5 }))
  await writeFile(join(folder, 'pass.mjs'), "if (process.argv[2] !== '--mode' || process.env.MARK !== 'yes') process.exit(9)")
  await writeFile(join(folder, 'fail.mjs'), 'process.exit(3)')
  // The grandchild leads its own group, like Electron under session-restore-check on Linux.
  await writeFile(join(folder, 'stuck.mjs'), `
    import { spawn } from 'node:child_process'
    import { writeFileSync } from 'node:fs'
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: process.platform !== 'win32', stdio: 'ignore', windowsHide: true })
    writeFileSync(${JSON.stringify(join(folder, 'pids'))}, process.pid + ' ' + child.pid)
    setInterval(() => {}, 1000)
  `)
  await writeFile(join(folder, 'look.mjs'), `
    import { readFileSync, writeFileSync } from 'node:fs'
    const alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
    const left = () => readFileSync(${JSON.stringify(join(folder, 'pids'))}, 'utf8').split(' ').filter(pid => alive(Number(pid)))
    // Outside Windows a killed process stays listed until the system has collected it.
    for (let wait = 0; process.platform !== 'win32' && wait < 50 && left().length; wait++) await new Promise(done => setTimeout(done, 100))
    writeFileSync(${JSON.stringify(join(folder, 'left'))}, left().join(' '))
  `)
  const results = await runChecks([
    { script: 'fail.mjs', minutes: 1 },
    { script: 'stuck.mjs', minutes: 0.1 },
    { script: 'look.mjs', minutes: 1 },
    { script: 'missing.mjs', minutes: 1 },
    { script: 'pass.mjs', args: ['--mode'], minutes: 1 },
  ], { ...process.env, MARK: 'yes' }, folder)
  assert.deepEqual(results.map(({ title, result }) => [title, result]), [
    ['fail', 'failed (exit 3)'], ['stuck', 'timed out after 0.1 min'], ['look', 'passed'], ['missing', 'failed (exit 1)'], ['pass --mode', 'passed'],
  ])
  assert.match(report(results), /\| fail \| failed \(exit 3\) \| \d+ \|/)
  const pids = (await readFile(join(folder, 'pids'), 'utf8')).split(' ').map(Number)
  assert.equal(await readFile(join(folder, 'left'), 'utf8'), '', 'nothing of the stuck check is left when the next one starts')
  assert.equal(pids.length, 2)
})

test('the daily workflow only reads, pins its actions and cannot hide a failure', async () => {
  const text = await readFile(join(import.meta.dirname, '../.github/workflows/app-checks.yml'), 'utf8')
  const ci = await readFile(join(import.meta.dirname, '../.github/workflows/ci.yml'), 'utf8')
  const workflow = load(text)
  assert.deepEqual(Object.keys(workflow.on).sort(), ['push', 'schedule', 'workflow_dispatch'])
  assert.deepEqual(workflow.permissions, { contents: 'read' })
  assert.doesNotMatch(text, /continue-on-error|secrets\.|github\.token|pull_request/)
  // A change to what the workflow runs is tested by its own push.
  for (const path of ['.github/workflows/app-checks.yml', 'scripts/app-checks.mjs']) assert.ok(workflow.on.push.paths.includes(path), path)
  for (const [name, job] of Object.entries(workflow.jobs)) {
    assert.ok(job['timeout-minutes'] > 0, name)
    assert.equal(job.permissions, undefined, name)
    for (const step of job.steps) if (step.uses) assert.match(step.uses, /^actions\/[\w-]+@[a-f0-9]{40}$/)
  }
  const pin = /GUI_CLI_VERSION: '([\d.]+)'/
  assert.equal(pin.exec(text)?.[1], pin.exec(ci)?.[1], 'both workflows use the same Copilot CLI')
})
