// Run with node scripts/automation-schedule-benchmark.mjs after pnpm build.
// No network or wall-clock sleeps. Each GitHub response fits on one page.
import assert from 'node:assert/strict'
import { WorkflowAutomations, AutomationLaunchRefused } from '../dist/src/main/workflow-automations.js'

async function measure(rules, discovery, retry, assignments) {
  let seconds = 0, calls = 0, linux = 0, attempts = 0, detected, first, second
  const start = Date.parse('2026-01-01T00:00:00Z')
  const now = () => start + seconds * 1000
  const issues = Array.from({ length: assignments }, (_, i) => ({
    number: i + 1, state: 'open', title: 'Investigate', body: 'Example',
    repository_url: 'https://api.github.com/repos/org/r0',
    updated_at: new Date(start + 1000).toISOString(), assignees: [{ id: 8 }],
  }))
  const store = new WorkflowAutomations(':memory:', {
    now, elapsed: now, changed() {}, interrupt() {}, ready: () => true, scopeKey: () => 'a'.repeat(64),
    schedule: { automationRuleLimit: rules, automationDiscoverySeconds: discovery, automationRetrySeconds: retry },
    async api(path) {
      calls++
      // The WSL worker also verifies the account around each request.
      linux += path === 'user' ? 2 : 3
      if (path === 'user') return { id: 8, login: 'viewer' }
      if (path === 'users/assigner') return { id: 7, login: 'assigner' }
      if (/^repos\/org\/r\d+$/.test(path)) return { default_branch: 'main' }
      if (path.endsWith('/commits/main')) return { sha: 'a'.repeat(40) }
      if (path.includes('/issues?')) return [seconds > 0 && path.startsWith('repos/org/r0/') ? issues : []]
      const issue = issues[Number(/\/issues\/(\d+)/.exec(path)?.[1]) - 1]
      assert.ok(issue, path)
      if (!path.includes('/events?')) return issue
      return [[{ id: issue.number, event: 'assigned', assignee: { id: 8 }, actor: { id: 7 }, created_at: issue.updated_at }]]
    },
    async launch(_rule, event) {
      attempts++
      if (event.key.endsWith('/issue/1')) {
        if (first === undefined) first = seconds
        else second ??= seconds
      }
      throw new AutomationLaunchRefused('Temporary preflight refusal')
    },
  })
  try {
    for (let i = 0; i < rules; i++) {
      await store.configure('project', 'org/r' + i, 'assigned-issue', ['assigner'])
      if (i === 0 && assignments) await store.setMode(store.rules()[0].id, 'automatic')
    }
    calls = linux = 0
    for (; seconds < 3600; seconds += 10) {
      await store.tick()
      if (assignments && detected === undefined && store.previews().length) detected = seconds
    }
    assert.equal(store.rules().every(r => r.health === r.mode), true)
    assert.equal(store.previews().length, assignments)
    assert.equal(store.failed, false)
    if (!assignments) assert.equal(calls, rules * 5 * 3600 / discovery)
    else {
      assert.equal(detected, discovery)
      assert.equal(second - first, retry)
    }
    return { rules, discovery, retry, assignments, calls, modeledWSL: linux, attempts,
      discoveryWait: detected === undefined ? '-' : detected - 1, retryWait: second === undefined ? '-' : second - first }
  } finally { store.close() }
}

const results = []
for (const [discovery, retry] of [[120, 120], [60, 30]]) {
  for (const n of [5, 20, 100]) results.push(await measure(n, discovery, retry, 0))
  for (const n of [1, 5]) results.push(await measure(20, discovery, retry, n))
}
console.table(results)
