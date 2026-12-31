// After building, run in Linux: node scripts/wsl-session-model-probe.mjs <cli> <signed-out|rate>
// This is a measurement, not a pass/fail assertion about any particular CLI version.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { reviewArgs } from '../dist/src/main/wsl-review-command.js'

const [cli, mode] = process.argv.slice(2)
assert.equal(process.platform, 'linux')
assert.ok(['copilot', 'claude', 'codex', 'antigravity'].includes(cli))
assert.ok(['signed-out', 'rate'].includes(mode), 'Choose signed-out or rate')

// Keep cleanup in the parent. Even an escaped process group cannot outlive the private PID namespace.
const base = mkdtempSync('/tmp/desktop-wsl-model-')
const home = base + '/home'
const cwd = base + '/work'
const tmp = base + '/temp'
try {
  for (const dir of [home, cwd, tmp, home + '/.copilot', home + '/.claude', home + '/.codex']) mkdirSync(dir, { mode: 0o700 })
  const env = {
    HOME: home, PATH: homedir() + '/.local/bin:/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', TMPDIR: tmp, NO_COLOR: '1',
    XDG_CONFIG_HOME: home + '/.config', XDG_CACHE_HOME: home + '/.cache', XDG_DATA_HOME: home + '/.local/share',
    COPILOT_HOME: home + '/.copilot', COPILOT_DISABLE_KEYTAR: '1', COPILOT_AUTO_UPDATE: 'false', COPILOT_TELEMETRY_DISABLED: 'true',
    COPILOT_PLUGIN_DIR_ONLY: 'true', GH_CONFIG_DIR: home + '/.config/gh', CLAUDE_CONFIG_DIR: home + '/.claude',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', CODEX_HOME: home + '/.codex',
  }
  const args = reviewArgs({ cli }, true)
  if (cli === 'copilot') {
    writeFileSync(env.COPILOT_HOME + '/settings.json', '{"disableAllHooks":true}', { mode: 0o600 })
    const tools = args.findIndex(arg => arg.startsWith('--available-tools='))
    assert.ok(tools >= 0, 'Check the Copilot tool flags')
    args[tools] = '--available-tools=desktop_no_tools'
    args.push('--no-ask-user', '--trust-folder')
  }
  if (cli === 'antigravity') {
    const timeout = args.indexOf('--print-timeout')
    assert.ok(timeout >= 0, 'Check the Antigravity timeout flags')
    args[timeout + 1] = '6s'
  }
  const script = 'await (' + probe + ')(...' + JSON.stringify([cli, mode, args, base]) + ')'
  execFileSync('/usr/bin/unshare', ['--map-current-user', '--net', '--keep-caps', '--fork', '--pid', '--mount-proc', '--kill-child',
    '/bin/sh', '-ec', 'PATH=/usr/sbin:/usr/bin:/bin ip link set lo up; exec "$@"', 'probe', process.execPath, '--input-type=module', '-e', script],
  { cwd, env, timeout: 40_000, killSignal: 'SIGKILL', stdio: ['ignore', 'inherit', 'inherit'] })
} finally {
  assert.match(base, /^\/tmp\/desktop-wsl-model-[a-zA-Z0-9]{6}$/)
  assert.equal(realpathSync(base), base)
  rmSync(base, { recursive: true, maxRetries: 3 })
}

// Serialized into the namespace. Only a synthetic conversation goes on stdin. Never print a request or CLI output.
async function probe(cli, mode, args, base) {
  const { default: assert } = await import('node:assert/strict')
  const { spawn } = await import('node:child_process')
  const { randomUUID } = await import('node:crypto')
  const { once } = await import('node:events')
  const { readdirSync, readFileSync, realpathSync, statSync } = await import('node:fs')
  const { createServer } = await import('node:http')
  const { networkInterfaces } = await import('node:os')
  assert.equal(process.pid, 1)
  assert.deepEqual(Object.keys(networkInterfaces()), ['lo'])
  const marker = 'Synthetic-' + randomUUID()
  const prompt = 'Write a short summary. Do not call tools. User: Fix the timer ' + marker + '. Assistant: I fixed the timer.'
  const input = cli === 'antigravity' ? JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n' : prompt
  const tools = new Set()
  let requests = 0
  const server = createServer(async (request, response) => {
    const data = []
    for await (const chunk of request) data.push(chunk)
    const raw = Buffer.concat(data)
    response.setHeader('Content-Type', 'application/json')
    if (!raw.includes(marker)) return response.end(JSON.stringify({ object: 'list', data: [{ id: 'test-model', object: 'model' }], models: [] }))
    requests++
    for (const tool of JSON.parse(raw).tools ?? []) {
      const declarations = tool.functionDeclarations ?? tool.function_declarations
      if (declarations) for (const item of declarations) tools.add(item.name)
      else tools.add(tool.function?.name ?? tool.name ?? tool.type)
    }
    response.statusCode = 429
    response.end(JSON.stringify({ type: 'error', error: { type: 'rate_limit_error', message: 'synthetic quota limit', code: 'rate_limit_exceeded' } }))
  })
  if (mode === 'rate') {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = 'http://127.0.0.1:' + server.address().port
    if (cli === 'copilot') {
      Object.assign(process.env, { COPILOT_PROVIDER_BASE_URL: url + '/v1', COPILOT_PROVIDER_TYPE: 'openai',
        COPILOT_OFFLINE: 'true', OPENAI_API_KEY: 'local-check-only', COPILOT_MODEL: 'test-model' })
      args.push('--model', 'test-model')
    } else if (cli === 'claude') {
      Object.assign(process.env, { ANTHROPIC_BASE_URL: url, ANTHROPIC_API_KEY: 'local-check-only-0123456789abcdef' })
      args.push('--model', 'claude-opus-5-5')
    } else if (cli === 'antigravity') {
      const folder = process.env.HOME + '/.gemini/antigravity-cli'
      const { mkdirSync, writeFileSync } = await import('node:fs')
      mkdirSync(folder, { recursive: true, mode: 0o700 })
      writeFileSync(folder + '/settings.json', '{"modelProvider":"gemini"}', { mode: 0o600 })
      Object.assign(process.env, { GOOGLE_GEMINI_BASE_URL: url, GEMINI_API_KEY: 'local-check-only' })
    } else {
      process.env.OPENAI_API_KEY = 'local-check-only'
      const config = ['model_provider="check"', 'model_providers.check.name="Check"', 'model_providers.check.base_url="' + url + '/v1"',
        'model_providers.check.env_key="OPENAI_API_KEY"', 'model_providers.check.wire_api="responses"']
      args.splice(-1, 0, '--model', 'gpt-5-codex', ...config.flatMap(value => ['-c', value]))
    }
  }

  const start = performance.now()
  const child = spawn(cli === 'antigravity' ? 'agy' : cli, args, { detached: true, stdio: 'pipe' })
  const stop = () => {
    if (!child.pid) return
    try { process.kill(-child.pid, 'SIGKILL') } catch (error) { if (error.code !== 'ESRCH') throw error }
  }
  const output = []
  let bytes = 0
  let cutoff = false
  const timer = setTimeout(() => { cutoff = true; stop() }, mode === 'rate' ? 20_000 : 12_000)
  child.once('exit', stop)
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => {
    bytes += chunk.length
    if (bytes > 2_000_000) stop()
    else if (mode === 'signed-out') output.push(chunk)
  })
  child.stdin.on('error', () => {})
  const done = once(child, 'close')
  child.stdin.end(input)
  const [exit, signal] = await done
  const elapsedMs = Math.round(performance.now() - start)
  clearTimeout(timer)
  server.closeAllConnections()
  server.close()
  const markerFiles = [], stateFiles = []
  for (const entry of readdirSync(base, { withFileTypes: true, recursive: true })) {
    if (!entry.isFile()) continue
    const path = entry.parentPath + '/' + entry.name
    assert.equal(realpathSync(path), path)
    const file = path.slice(base.length + 1)
    if (/\.sqlite$|\.db$|\.claude\.json$|config\.json$/.test(file)) stateFiles.push(file)
    if (statSync(path).size < 25_000_000 && readFileSync(path).includes(marker)) markerFiles.push(file)
  }
  console.log({ cli, mode, exit, signal, cutoff, elapsedMs, requests, tools: [...tools], markerFiles, stateFiles })
  assert.ok(bytes <= 2_000_000, 'CLI output exceeded the probe limit')
  if (mode === 'rate') assert.ok(requests > 0, 'No synthetic request reached the loopback provider')
  else {
    assert.equal(exit, 1, 'Expected the signed-out CLI to fail')
    const reason = { copilot: /\/login/, claude: /no_credential/, codex: /Not logged in/, antigravity: /authentication required/i }
    assert.ok(reason[cli].test(Buffer.concat(output).toString()), 'Unrecognized error. Check this CLI version before interpreting the result.')
  }
}
