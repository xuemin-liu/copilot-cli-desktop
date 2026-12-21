// Opt in only. Uses the signed-in CLIs, consumes model quota and creates synthetic native sessions.
// Run with node scripts/switch-recall-check.mjs --live on the host and again inside WSL.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { resolveAgentCli } from '../dist/src/main/agent-cli.js'
import { resolveCopilotBinary } from '../dist/src/main/resolve-copilot.js'
import { codexSideChatRootArgs } from '../dist/src/main/codex-side-chat.js'
import { switchContext, switchHistory } from '../dist/src/main/switch-history.js'
import { createContinuation, verifyContinuation } from '../dist/src/main/switch-destination.js'

assert.equal(process.argv[2], '--live', 'This check sends synthetic prompts and saves native chats. Pass --live to run.')
const clis = ['copilot', 'codex', 'claude', 'antigravity']
const programs = new Map()
for (const cli of clis) {
  const result = await (cli === 'copilot' ? resolveCopilotBinary(process.env) : resolveAgentCli(cli))
  assert.ok(result.version, cli + ' unavailable')
  programs.set(cli, { command: result.command, prefixArgs: result.prefixArgs, cwd: tmpdir(), env: process.env })
}

async function recall(cli, id) {
  const p = programs.get(cli)
  const question = 'What is the synthetic project codename from the earlier conversation? Reply with only the codename. No tools.'
  const run = (args, input = '') => new Promise((resolve, reject) => {
    const child = execFile(p.command, [...p.prefixArgs, ...args], {
      cwd: p.cwd, windowsHide: true, timeout: 90000, maxBuffer: 8388608,
    }, (error, stdout) => error ? reject(new Error(cli + ' resume failed')) : resolve(stdout.trim()))
    child.stdin.on('error', reject)
    child.stdin.end(input)
  })
  if (cli === 'copilot') return run(['--resume=' + id, '--available-tools=desktop_no_tools', '--no-custom-instructions',
    '--disable-builtin-mcps', '--sync-session=off', '-p', question])
  if (cli === 'claude') return JSON.parse(await run(['-p', '--resume', id, '--restricted', '--tools', '',
    '--strict-mcp-config', '--settings', '{"disableAllHooks":true}', '--output-format', 'json', question])).result
  if (cli === 'codex') {
    const args = await codexSideChatRootArgs(p, [], p.cwd, p.env)
    const json = await run([...args, 'exec', 'resume', '--skip-git-repo-check', '--json', id, question])
    return json.split(/\r?\n/).map(JSON.parse).findLast(e => e.type === 'item.completed' && e.item.type === 'agent_message')?.item.text
  }
  const json = await run(['--no-server', '--conversation', id, '--settings', '{"toolPermission":"strict"}',
    '--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands'],
  JSON.stringify({ event: 'user', message: { content: question } }) + '\n')
  return JSON.parse(json.split(/\r?\n/).at(-1)).result.response
}

async function create(cli, history, check = async () => {}) {
  const destination = { cli, operation: randomUUID(), title: 'Synthetic switch recall check' }
  const program = programs.get(cli)
  const id = await createContinuation(program, history, destination, check, () => {})
  await verifyContinuation(program, history, destination, id)
  return id
}

async function test(from) {
  const fact = 'Bluebird-' + randomUUID().slice(0, 8)
  const id = await create(from, { revision: 'synthetic', ...switchContext(from === 'codex' ? 'claude' : 'codex', [
    { role: 'user', text: 'Remember the synthetic project codename ' + fact + '.' },
    { role: 'assistant', text: 'Understood.' },
  ]) })
  const read = () => switchHistory({ cli: from, id, pid: null }, programs.get(from))
  const source = await read()
  assert.ok(source.transfer.text.includes(fact))
  for (const to of clis.filter(cli => cli !== from)) {
    const label = [process.platform, from, to].join(' ')
    try {
      const target = await create(to, source, async () => assert.equal((await read()).revision, source.revision))
      const answer = await recall(to, target)
      assert.ok(answer?.includes(fact), 'Missing fact')
      console.log(label, 'passed')
    } catch (error) {
      console.error(label, error.stack.split('\n').slice(0, 3).join('\n'))
      process.exitCode = 1
    }
  }
}

for (const group of [clis.slice(0, 2), clis.slice(2)]) {
  await Promise.all(group.map(from => test(from).catch(error => {
    console.error(from, error.message)
    process.exitCode = 1
  })))
}
