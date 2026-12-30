import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { checkEnvironment, closeCheckServer, listenForCheck, seedConversation } from '../dist/scripts/check-conversation.js'
import { createCheckModelServer } from './check-model-server.mjs'

async function fixture(t) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'conversation check-'))
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }))
  const env = await checkEnvironment(root, 'http://127.0.0.1:1/v1', 'test-model', {
    ...process.env, COPILOT_PROVIDER_API_KEY: 'private', Copilot_Provider_Wire_Api: 'responses',
    COPILOT_PROVIDERS_CONFIG: 'private', gh_token: 'private', GH_CONFIG_DIR: 'private', OPENAI_BASE_URL: 'private',
    HTTP_PROXY: 'private', https_proxy: 'private', Electron_Run_As_Node: '1', NODE_OPTIONS: 'private', DISPLAY: ':99',
  })
  const session = randomUUID()
  const cli = join(root, 'fixture.mjs')
  await writeFile(cli, `
    import assert from 'node:assert/strict'
    import { spawn } from 'node:child_process'
    import { mkdirSync, writeFileSync } from 'node:fs'
    import { delimiter, join } from 'node:path'
    const { argv, env } = process
    const [mode, flag, id, ...args] = argv.slice(2)
    assert.equal(flag, '--session-id')
    assert.deepEqual(args, ['--no-auto-update', '--available-tools=desktop_no_tools', '--no-custom-instructions',
      '--no-ask-user', '--disable-builtin-mcps', '--silent', '-p', 'one argument & two'])
    assert.equal(env.PATH.split(delimiter)[0], process.cwd())
    assert.equal(env.COPILOT_OFFLINE, 'true')
    assert.equal(env.COPILOT_PROVIDER_BASE_URL, 'http://127.0.0.1:1/v1')
    assert.equal(env.COPILOT_HOME, join(process.cwd(), 'copilot'))
    console.log('PRIVATE child output')
    console.error('PRIVATE child error')
    if (mode === 'missing') process.exit(0)
    if (mode === 'hang') {
      spawn(process.execPath, ['-e', \`
        const { appendFileSync } = require('node:fs')
        setInterval(() => appendFileSync('heartbeat', '1'), 50)
        setTimeout(() => process.exit(0), 20000)
      \`], { stdio: 'ignore', windowsHide: true })
      setTimeout(() => process.exit(1), 20000)
    } else {
      const folder = join(env.COPILOT_HOME, 'session-state', id)
      mkdirSync(folder, { recursive: true })
      const events = [
        { type: 'session.start', data: { sessionId: mode === 'id' ? 'other' : id } },
        { type: 'user.message', data: { content: 'saved marker' } },
        { type: 'assistant.message', data: { content: mode === 'reply' ? 'saved marker elsewhere' : 'saved marker' } },
        { type: 'session.shutdown' },
      ]
      writeFileSync(join(folder, 'events.jsonl'), mode === 'invalid' ? 'PRIVATE malformed history' : events.map(x => JSON.stringify(x)).join('\\n'))
      if (mode === 'failure') process.exitCode = 9
    }
  `)
  const seed = (mode, timeout) => seedConversation({
    command: mode === 'absent' ? join(root, 'absent') : process.execPath, prefixArgs: [cli, mode], pathAdditions: [root],
  }, env, root, session, 'one argument & two', 'saved marker', timeout)
  return { env, root, seed }
}

test('the isolated CLI saves the exact session and the complete history', async t => {
  const { env, root, seed } = await fixture(t)
  assert.equal(Object.keys(env).some(k => /^(copilot_provider_(wire_api|api_key)|copilot_providers_config|openai_base_url|gh_token|https?_proxy|electron_run_as_node|node_options)$/i.test(k)), false)
  assert.equal(env.DISPLAY, ':99')
  assert.equal(env.GH_CONFIG_DIR, join(root, 'home', 'gh'))
  assert.equal(env.COPILOT_DISABLE_KEYTAR, '1')
  assert.equal(env.COPILOT_AUTO_UPDATE, 'false')
  assert.equal(env.NO_PROXY, '127.0.0.1,localhost')
  const history = await seed('success')
  assert.equal(JSON.parse(history.split('\n').at(-1)).type, 'session.shutdown')
})

test('Windows retains CLI discovery outside both redirected AppData folders', { skip: process.platform !== 'win32' }, async t => {
  const root = await mkdtemp(join(tmpdir(), 'check paths-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const existing = join(root, 'bin')
  const roaming = join(root, 'Roaming')
  const local = join(root, 'Local')
  const ghCli = join(local, 'GitHub CLI', 'copilot')
  const setup = source => checkEnvironment(root, 'http://127.0.0.1:1/v1', 'test-model', source)
  const both = await setup({ Path: existing, APPDATA: roaming, LOCALAPPDATA: local })
  assert.deepEqual(both.Path.split(';'), [existing, join(roaming, 'npm'), ghCli])
  assert.equal(both.PATH, undefined)
  assert.notEqual(both.APPDATA, roaming)
  assert.notEqual(both.LOCALAPPDATA, local)
  const githubOnly = await setup({ PATH: existing, LOCALAPPDATA: local })
  assert.deepEqual(githubOnly.PATH.split(';'), [existing, ghCli])
})

test('a streaming request with no tools can use the local JSON model reply', async t => {
  const server = createCheckModelServer()
  t.after(() => closeCheckServer(server))
  const base = await listenForCheck(server)
  const response = await fetch(base + '/chat/completions', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ stream: true, tools: [] }),
  })
  assert.equal(response.status, 200)
  assert.deepEqual((await response.json()).choices[0].message, { role: 'assistant', content: 'The saved marker is desktop-side-chat-42.' })
})

for (const [mode, message] of [
  ['absent', /could not start/], ['failure', /exited with code 9/], ['missing', /readable history/], ['invalid', /readable history/],
  ['id', /different session/], ['reply', /expected assistant reply/],
]) {
  test(`rejects ${mode} without exposing child output or history`, async t => {
    const { seed } = await fixture(t)
    await assert.rejects(seed(mode), error => {
      assert.match(error.message, message)
      assert.doesNotMatch(error.stack, /PRIVATE|one argument|local-check-only/)
      return true
    })
  })
}

test('a timeout stops the CLI loader and its long-running child', async t => {
  const { seed, root } = await fixture(t)
  await assert.rejects(seed('hang', 5_000), /timed out/)
  const heartbeat = () => readFile(join(root, 'heartbeat'), 'utf8')
  const last = await heartbeat()
  assert.match(last, /^\d+$/)
  await delay(350)
  assert.equal(await heartbeat(), last)
})
