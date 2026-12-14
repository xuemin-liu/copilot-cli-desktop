import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import type { AgentCliResolution } from './agent-cli.js'
import { readCopilotModelCatalog, readJsonLines, readOtherCliModelCatalog } from './cli-model-catalog.js'
import type { OtherCli } from './session-cli.js'
import type { CopilotResolution } from './types.js'

function cliFixture(cli: OtherCli, script: string): AgentCliResolution {
  return { cli, command: process.execPath, prefixArgs: ['-e', script, '--'], resolvedPath: process.execPath, version: '1.0.0', error: null }
}

test('Copilot lists enabled models and Auto, while a custom provider can supply its model without spawning', async () => {
  const resolution: CopilotResolution = {
    kind: 'direct', command: process.execPath, resolvedPath: process.execPath, version: '1.0.0', error: null,
    prefixArgs: ['-e', String.raw`
      let input = ''
      process.stdin.on('data', (chunk) => {
        input += chunk
        const [header, body] = input.split('\r\n\r\n')
        if (!body || Buffer.byteLength(body) < Number(header.slice('Content-Length: '.length))) return
        const request = JSON.parse(body)
        if (request.method !== 'models.list') process.exit(1)
        const result = {
          auto: { tiers: [{type: 'auto', status: {enabled: true}}] },
          models: [
            {id: 'allowed', name: 'Allowed model', supportedReasoningEfforts: ['high', 'unknown']},
            {id: 'blocked', policy: {state: 'disabled'}},
            {id: '--flag'},
            {id: 'line\nbreak'},
          ],
        }
        const response = JSON.stringify({jsonrpc:'2.0', id:request.id, result})
        process.stdout.write('Content-Length: ' + Buffer.byteLength(response) + '\r\n\r\n' + response)
      })
    `, '--'],
  }
  assert.deepEqual(await readCopilotModelCatalog(resolution, {}), [
    { id: 'auto', label: 'Auto', efforts: [] },
    { id: 'allowed', label: 'Allowed model', efforts: ['high'] },
  ])
  assert.deepEqual(await readCopilotModelCatalog({ ...resolution, command: 'unused-copilot' }, {
    COPILOT_PROVIDER_TYPE: 'azure', COPILOT_MODEL: 'our-deployment',
  }), [{ id: 'our-deployment', label: 'our-deployment' }])
})

test('Claude returns model effort choices with user hooks disabled for the probe', async () => {
  const resolution = cliFixture('claude', String.raw`
    const settings = process.argv.indexOf('--settings')
    if (settings < 0 || JSON.parse(process.argv[settings + 1]).disableAllHooks !== true) process.exit(1)
    require('node:readline').createInterface({input: process.stdin}).on('line', (line) => {
      const request = JSON.parse(line)
      if (request.request?.subtype !== 'initialize') process.exit(1)
      console.log(JSON.stringify({type: 'system', subtype: 'init'}))
      console.log(JSON.stringify({ type: 'control_response', response: {
        request_id: request.request_id, subtype: 'success', response: { models: [
          {value: 'default', displayName: 'Default'},
          {value: 'sonnet', displayName: 'Sonnet', supportedEffortLevels: ['medium', 'max']},
          {value: 'haiku', displayName: 'Haiku', supportedEffortLevels: []},
          {value: 'unadvertised', displayName: 'Unadvertised effort'},
        ] },
      } }))
    })
  `)
  assert.deepEqual(await readOtherCliModelCatalog(resolution), [
    { id: 'sonnet', label: 'Sonnet', efforts: ['medium', 'max'] },
    { id: 'haiku', label: 'Haiku', efforts: [] },
    { id: 'unadvertised', label: 'Unadvertised effort' },
  ])
})

test('Codex follows the model cursor and stops on a repeated cursor', async () => {
  const resolution = cliFixture('codex', String.raw`
    let initialized = false
    let pages = 0
    require('node:readline').createInterface({input: process.stdin}).on('line', (line) => {
      const request = JSON.parse(line)
      if (request.method === 'initialize') return console.log(JSON.stringify({id:request.id,result:{}}))
      if (request.method === 'initialized') { initialized = true; return }
      if (!initialized || request.method !== 'model/list' || ++pages > 2) process.exit(1)
      if ((pages === 1 && request.params.cursor !== undefined) || (pages === 2 && request.params.cursor !== 'page-two')) process.exit(1)
      const model = 'model-' + pages
      console.log(JSON.stringify({id:request.id,result:{
        nextCursor:'page-two',data:[
          {id:'internal-' + pages, model, displayName:model, supportedReasoningEfforts:[{reasoningEffort:'high'}, {reasoningEffort:pages === 1 ? 'persistent' : 'unknown'}]},
          {id:'hidden', hidden:true},
        ],
      }}))
    })
  `)
  assert.deepEqual(await readOtherCliModelCatalog(resolution), [
    { id: 'model-1', label: 'model-1', efforts: ['high', 'persistent'] },
    { id: 'model-2', label: 'model-2', efforts: ['high'] },
  ])
})

test('Antigravity accepts model rows with thinking variants and ignores command status text', async () => {
  const resolution = cliFixture('antigravity', String.raw`
    if (process.argv[1] !== 'models') process.exit(1)
    console.log('Fetching available models...')
    console.log('gemini-high\tGemini (High)')
    console.log('gemini-low  Gemini (Low)')
    console.log('--flag\tInvalid option')
  `)
  assert.deepEqual(await readOtherCliModelCatalog(resolution), [
    { id: 'gemini-high', label: 'Gemini (High)', efforts: [] },
    { id: 'gemini-low', label: 'Gemini (Low)', efforts: [] },
  ])
})

test('a JSON-line catalog probe rejects EOF and oversized output', async () => {
  await assert.rejects(readOtherCliModelCatalog(cliFixture('claude', 'process.exit(0)')), /catalog response ended/)
  await assert.rejects(readOtherCliModelCatalog(cliFixture('codex', 'process.stdout.write("x".repeat(8 * 1024 * 1024 + 1))')), /catalog response ended/)
})

test('a JSON-line exchange with a caller deadline can continue beyond the catalog timeout', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const resolution = cliFixture('claude', String.raw`
    console.log(JSON.stringify({ ready: true }))
    require('node:readline').createInterface({ input: process.stdin }).on('line', () => {
      console.log(JSON.stringify({ summary: 'Completed.' }))
    })
  `)
  const signal = AbortSignal.timeout(30_000)
  const answer = await readJsonLines(resolution, [], process.cwd(), process.env, async (send, receive) => {
    assert.deepEqual(await receive(), { ready: true })
    t.mock.timers.tick(16_000)
    send({ type: 'user' })
    return receive()
  }, signal)
  assert.deepEqual(answer, { summary: 'Completed.' })
})

test('a completed JSON-line exchange drains trailing output and waits for a delayed save on stdin EOF', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'catalog-graceful-exit-'))
  const marker = join(dir, 'saved.json')
  try {
    const resolution = cliFixture('claude', String.raw`
      const fs = require('node:fs')
      const rl = require('node:readline').createInterface({ input: process.stdin })
      rl.on('line', () => {
        console.log(JSON.stringify({ ok: true }))
      })
      rl.on('close', () => {
        process.stdout.write('x'.repeat(1024 * 1024), () => setTimeout(() => {
          fs.writeFileSync(process.env.TEST_MARKER_FILE, JSON.stringify({ flushed: true }))
          process.exit(0)
        }, 120))
      })
    `)
    const answer = await readJsonLines(resolution, [], dir, { ...process.env, TEST_MARKER_FILE: marker }, async (send, receive) => {
      send({ ping: 1 })
      return receive()
    })
    assert.deepEqual(answer, { ok: true })
    assert.deepEqual(JSON.parse(await readFile(marker, 'utf8')), { flushed: true })
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

for (const mode of ['grace expiry', 'abort during grace', 'exchange error', 'catalog timeout']) {
  test(`a JSON-line child ignoring EOF is killed on ${mode}`, async t => {
    const resolution = cliFixture('claude', String.raw`
      setInterval(() => {}, 60_000)
      console.log(JSON.stringify({ pid: process.pid }))
      process.stdin.resume()
    `)
    const controller = new AbortController()
    const timeout = mode === 'catalog timeout'
    if (timeout) t.mock.timers.enable({ apis: ['setTimeout'] })
    let pid = 0
    let started = 0
    const exchange = readJsonLines(resolution, [], process.cwd(), process.env, async (_, receive) => {
      pid = Number((await receive()).pid)
      started = Date.now()
      if (mode === 'abort during grace') setImmediate(() => controller.abort())
      if (mode === 'exchange error') throw new Error('exchange failed')
      if (timeout) {
        t.mock.timers.tick(16_000)
        t.mock.timers.reset()
        return receive()
      }
      return pid
    }, timeout ? undefined : controller.signal, mode === 'grace expiry' ? 150 : 15_000)
    if (timeout) await assert.rejects(exchange, /catalog response ended/)
    else if (mode === 'exchange error') await assert.rejects(exchange, /exchange failed/)
    else assert.equal(await exchange, pid)
    assert.ok(Number.isSafeInteger(pid) && pid > 1)
    const elapsed = Date.now() - started
    if (mode === 'grace expiry') assert.ok(elapsed >= 125)
    assert.ok(elapsed < 10_000, 'cleanup should not wait for the long grace period')
    // Tree termination can return before the OS reaps the child.
    for (let i = 0; i < 80; i++) {
      try { process.kill(pid, 0) } catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH')
        return
      }
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.fail('child that ignored stdin EOF should have been killed')
  })
}
