import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

const sha = 'a'.repeat(40)
function report(t, overrides) {
  const dir = mkdtempSync(join(tmpdir(), 'gui pilot-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const env = {
    RUNNER_TEMP: dir, GITHUB_STEP_SUMMARY: join(dir, 'summary'),
    GITHUB_REPOSITORY: 'example/desktop', GITHUB_RUN_ID: '12345', GITHUB_RUN_ATTEMPT: '2',
    GITHUB_EVENT_NAME: 'push', GITHUB_SHA: sha, GUI_CLI_VERSION: '1.2.3',
    RUNNER_OS: 'Windows', JOB_STATUS: 'success', PRIVATE_DATA: 'private-fixture',
    ...overrides,
  }
  const run = () => execFileSync(process.execPath, ['scripts/gui-pilot-report.mjs'], {
    env, windowsHide: true, stdio: 'pipe',
  })
  run()
  const json = readFileSync(join(dir, 'gui-pilot.json'), 'utf8')
  const result = JSON.parse(json)
  const summary = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8')
  assert.deepEqual(readdirSync(dir).sort(), ['gui-pilot.json', 'summary'])
  assert.doesNotMatch(json + summary, /private-fixture/)
  assert.ok(summary.includes(`**${result.outcome}**`))
  assert.ok(summary.includes(result.testedSha) && summary.includes(result.runUrl))
  if (result.reason) assert.ok(summary.includes(result.reason))
  return { result, summary, run }
}

test('Windows reports the actual links outcome even when the job is green', t => {
  const { result, summary, run } = report(t, { LINKS_OUTCOME: 'failure', PARALLEL_GUI_OUTCOME: 'skipped' })
  assert.equal(result.outcome, 'failure')
  assert.match(result.reason, /timeout/)
  assert.equal(result.check, 'terminal-links')
  assert.equal(result.os, 'Windows')
  assert.equal(result.requiredCliVersion, null)
  assert.equal(result.durationMs, null)
  assert.equal(result.timeoutMinutes, 5)
  assert.equal(result.prHeadSha, null)
  assert.equal(result.runUrl, 'https://github.com/example/desktop/actions/runs/12345/attempts/2')
  assert.doesNotMatch(summary, /Copilot CLI/)
  assert.throws(run, /EEXIST/, 'a stale file cannot be reused')
})

test('Linux reports its required CLI and distinguishes the tested merge from the PR head', t => {
  const head = 'b'.repeat(40)
  const { result, summary } = report(t, {
    RUNNER_OS: 'Linux', LINKS_OUTCOME: 'skipped', PARALLEL_GUI_OUTCOME: 'success',
    PILOT_START: String(Date.now() - 1000), GITHUB_EVENT_NAME: 'pull_request', PR_HEAD_SHA: head,
  })
  assert.equal(result.outcome, 'success')
  assert.equal(result.reason, null)
  assert.equal(result.check, 'parallel-gui')
  assert.equal(result.requiredCliVersion, '1.2.3')
  assert.equal(result.testedSha, sha)
  assert.equal(result.prHeadSha, head)
  assert.equal(result.event, 'pull_request')
  assert.ok(result.durationMs >= 1000)
  assert.match(summary, /Required Copilot CLI version 1\.2\.3/)
  assert.ok(summary.includes(head))
})

test('the daily release run is reported as scheduled', t => {
  assert.equal(report(t, { GITHUB_EVENT_NAME: 'schedule', LINKS_OUTCOME: 'success' }).result.event, 'schedule')
})

test('non-execution and missing evidence never count as a pass', t => {
  for (const [raw, job, outcome, reason] of [
    ['skipped', 'failure', 'skipped', /earlier step failed/],
    ['skipped', 'cancelled', 'skipped', /job was cancelled/],
    ['skipped', 'success', 'skipped', /skipped/],
    ['cancelled', 'cancelled', 'cancelled', /pilot was cancelled/],
    ['', 'success', 'missing', /No recognized/],
    ['private-fixture', 'success', 'missing', /No recognized/],
  ]) {
    const { result } = report(t, {
      LINKS_OUTCOME: raw, PARALLEL_GUI_OUTCOME: 'success', JOB_STATUS: job, PILOT_START: 'private-fixture',
    })
    assert.equal(result.outcome, outcome)
    assert.match(result.reason, reason)
    assert.equal(result.durationMs, null)
  }
})
