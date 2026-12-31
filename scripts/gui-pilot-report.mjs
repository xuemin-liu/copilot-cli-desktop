// Run even when dependency installation or the build failed. Never read the
// pilots' output directories, which can contain whole Desktop profiles.
import assert from 'node:assert/strict'
import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

const env = process.env
const os = env.RUNNER_OS
assert.ok(os === 'Windows' || os === 'Linux')
const linux = os === 'Linux'
const check = linux ? 'parallel-gui' : 'terminal-links'
const raw = linux ? env.PARALLEL_GUI_OUTCOME : env.LINKS_OUTCOME
const outcome = ['success', 'failure', 'cancelled', 'skipped'].includes(raw) ? raw : 'missing'

function reason() {
  if (outcome === 'success') return null
  if (outcome === 'failure') return 'See the step log for a setup error, check failure or timeout.'
  if (outcome === 'cancelled') return 'The pilot was cancelled.'
  if (outcome === 'missing') return 'No recognized pilot outcome was reported.'
  if (env.JOB_STATUS === 'failure') return 'An earlier step failed.'
  if (env.JOB_STATUS === 'cancelled') return 'The job was cancelled.'
  return 'The pilot step was skipped.'
}

const runId = env.GITHUB_RUN_ID
const attempt = env.GITHUB_RUN_ATTEMPT
const event = env.GITHUB_EVENT_NAME
const testedSha = env.GITHUB_SHA
const prHeadSha = event === 'pull_request' ? env.PR_HEAD_SHA : null
const requiredCliVersion = linux ? env.GUI_CLI_VERSION : null
assert.ok(/^[1-9]\d*$/.test(runId))
assert.ok(/^[1-9]\d*$/.test(attempt))
assert.ok(/^[\w.-]+\/[\w.-]+$/.test(env.GITHUB_REPOSITORY))
assert.ok(['push', 'pull_request', 'schedule', 'workflow_dispatch'].includes(event))
assert.ok(/^[a-f0-9]{40}$/.test(testedSha))
if (event === 'pull_request') assert.ok(/^[a-f0-9]{40}$/.test(prHeadSha))
if (linux) assert.ok(/^\d+\.\d+\.\d+$/.test(requiredCliVersion))

// Time the entire step (including Linux setup) up to the next step's start.
// The runner can lose the marker on cancellation. Duration cannot prove a timeout.
const now = Date.now()
const start = Number(env.PILOT_START)
const durationMs = outcome !== 'skipped' && outcome !== 'missing' &&
  Number.isSafeInteger(start) && start > 0 && start <= now ? now - start : null
const runUrl = `https://github.com/${env.GITHUB_REPOSITORY}/actions/runs/${runId}/attempts/${attempt}`
const result = {
  check, os, event, testedSha, prHeadSha, runId, attempt, runUrl, requiredCliVersion,
  outcome, reason: reason(), durationMs, timeoutMinutes: 5,
}

writeFileSync(join(env.RUNNER_TEMP, 'gui-pilot.json'), JSON.stringify(result, null, 2) + '\n', { flag: 'wx' })
appendFileSync(env.GITHUB_STEP_SUMMARY, [
  `### Advisory GUI pilot on ${os} — ${check}`,
  '',
  `**${outcome}** ${result.reason ?? ''}`,
  '',
  `[Attempt ${attempt}](${runUrl}) tested \`${testedSha}\`.`,
  prHeadSha && `PR head \`${prHeadSha}\`.`,
  linux && `Required Copilot CLI version ${requiredCliVersion}.`,
  `Approximate step duration including setup — ${durationMs === null ? 'unavailable' : durationMs + ' ms'}.`,
  '',
].filter(line => line !== null && line !== false).join('\n'))
