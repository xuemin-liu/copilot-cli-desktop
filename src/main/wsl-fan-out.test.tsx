import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { WslFanOutReport } from '../renderer/components/WslFanOutReport.js'
import { runWslFanOut } from './wsl-fan-out.js'

const base = { main: '/repo', head: 'a'.repeat(40) }
const clear = (branch: string) => ({ path: '/repo.worktrees/' + branch, branch: false, folder: false, registered: false })

test('WSL fan-out stops at the first lost checkout reply and reports leftover refs without claiming ownership', async () => {
  for (const disconnected of [false, true]) {
    let interrupted = ''
    let launches = 0
    const result = await runWslFanOut(base, 'Compare', 5, {
      check() {},
      async inspect(name) {
        if (!interrupted) return clear(name)
        assert.equal(name, interrupted)
        if (disconnected) throw new Error('Still disconnected')
        return { ...clear(name), branch: true }
      },
      async launch(index, name, start, made) {
        launches++
        assert.equal(start, base.head)
        if (index === 2) {
          interrupted = name
          throw new Error('Linux disconnected')
        }
        made('/physical/' + name)
        return 'tab-1'
      },
    })
    assert.equal(launches, 2)
    assert.deepEqual(result.tabIds, ['tab-1'])
    assert.equal(result.stopped, 'Linux disconnected')
    const [first, second] = result.wsl!.attempts
    assert.equal(first!.path, '/physical/' + first!.branch)
    assert.equal(second!.status, 'uncertain')
    assert.equal(second!.tabId, undefined)
    assert.equal(second!.path, clear(interrupted).path)
    const report = renderToStaticMarkup(<WslFanOutReport data={{
      runId: 'a', distro: 'Ubuntu', result, prompt: 'Compare', pastes: { 'tab-1': 'waiting' },
    }} />)
    assert.ok(report.includes(first!.path) && report.includes(second!.path))
    assert.match(report, /Started 1 of 5/)
    assert.match(report, /Waiting for an empty prompt/)
    assert.match(report, disconnected ? /Could not check Linux/ : /Found branch/)
    assert.match(report, /Copy task/)
  }
})

test('WSL fan-out rejects an invalid pin and stops before writing if a probe is for a different checkout', async () => {
  const steps = {
    check() {},
    async inspect(name: string) { return { ...clear(name), path: '/other/' + name } },
    async launch(): Promise<string> { assert.fail('No checkout should be made') },
  }
  await assert.rejects(runWslFanOut({ ...base, head: 'HEAD' }, 'Compare', 2, steps), /Invalid WSL/)
  const refused = await runWslFanOut(base, 'Compare', 2, steps)
  assert.match(refused.stopped!, /confirm the worktree location/)
  assert.equal(refused.wsl?.attempts[0]?.status, 'not-created')
  assert.deepEqual(refused.tabIds, [])
})
