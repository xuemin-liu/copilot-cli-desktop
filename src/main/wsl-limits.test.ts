import assert from 'node:assert/strict'
import test from 'node:test'
import { emptyCliQuotaSnapshot, type CliQuotaSnapshot } from './cli-quota-types.js'
import { CliSignedOutError } from './cli-quota-rpc.js'
import type { SessionCli } from './session-cli.js'
import { WslLimits } from './wsl-limits.js'
import { linuxLimits } from './wsl-linux-quota.js'

const ubuntu = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555' }
const debian = { name: 'Debian', guid: '22222222-2222-3333-4444-555555555555' }

test('a signed-out Linux CLI is reported as such, and any other failure is not', async () => {
  const answer = await linuxLimits('codex', async () => { throw new CliSignedOutError('signed out') })
  assert.deepEqual([answer?.cli, answer?.staleReason, answer?.windows], ['codex', 'signed-out', []])
  await assert.rejects(linuxLimits('codex', async () => { throw new Error('offline') }), /offline/)
})

test('Linux limits belong to one distribution and tool selection, and are asked once at a time', async () => {
  let tools: string[] = [], calls = 0
  let answer: (value: CliQuotaSnapshot | null) => void = () => {}
  const limits = new WslLimits(() => tools, () => 1000)
  const client = () => ({ call: (_: { op: 'limits'; cli: SessionCli }) => { calls++; return new Promise<CliQuotaSnapshot | null>(resolve => { answer = resolve }) } })
  const both = Promise.all([limits.read(ubuntu, 'codex', client), limits.read(ubuntu, 'codex', client)])
  const reading = emptyCliQuotaSnapshot('codex', true)
  answer(reading)
  await both
  assert.equal(calls, 1)
  assert.equal(limits.snapshot(ubuntu, 'codex'), reading)
  assert.deepEqual(limits.asked(ubuntu, 'codex'), { at: 1000, answered: true })
  assert.equal(limits.snapshot(debian, 'codex'), null)
  assert.equal(limits.snapshot(ubuntu, 'claude'), null)
  tools = ['/opt/node/bin']
  assert.equal(limits.snapshot(ubuntu, 'codex'), null)
  tools = []
  limits.clear()
  assert.equal(limits.asked(ubuntu, 'codex'), undefined)
})

test('a failed or foreign answer keeps the last reading and is noted', async () => {
  const limits = new WslLimits(() => [], () => 5)
  const reading = emptyCliQuotaSnapshot('claude', true)
  await limits.read(ubuntu, 'claude', () => ({ call: async () => reading }))
  const failures: (() => { call: () => Promise<CliQuotaSnapshot | null> })[] = [
    () => { throw new Error('No connection') },
    () => ({ call: async () => { throw new Error('Too slow') } }),
    () => ({ call: async () => null }),
    () => ({ call: async () => emptyCliQuotaSnapshot('codex', true) }),
  ]
  for (const client of failures) {
    await limits.read(ubuntu, 'claude', client)
    assert.equal(limits.snapshot(ubuntu, 'claude'), reading)
    assert.deepEqual(limits.asked(ubuntu, 'claude'), { at: 5, answered: false })
  }
})
