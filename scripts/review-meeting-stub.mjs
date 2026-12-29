import { execFileSync } from 'node:child_process'
import { copyFile, mkdir, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// The stub reviewer. `--print <prompt>` names its brief; the brief holds the seat credential.
const STUB = String.raw`
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const args = process.argv.slice(2)
if (args[0] === 'models') process.exit(0)
if (args.includes('--version')) { console.log('agy 2.0.99-e2e'); process.exit(0) }
if (args.includes('--help')) {
  console.log('Usage: agy [options]\n  --dangerously-skip-permissions\n  --add-dir <dir>\n  --prompt-interactive <prompt>\n  --print <prompt>\n  --conversation <id>\n  --mode <mode>\n  --model <model>')
  process.exit(0)
}
const pid = process.env.E2E_WRAPPER_PID || String(process.pid)
const dumpDir = process.env.E2E_STUB_DUMP_DIR
let behavior = { mode: 'review' }
try { behavior = JSON.parse(readFileSync(process.env.E2E_STUB_BEHAVIOR_FILE, 'utf8')) } catch {}
const prompt = args[args.indexOf('--print') + 1] ?? ''
// The test reads these while a reviewer is moving between stages. Publish only complete JSON.
const dump = (extra) => {
  mkdirSync(dumpDir, { recursive: true })
  const file = join(dumpDir, 'agy-' + pid + '.json')
  writeFileSync(file + '.tmp', JSON.stringify({ pid: Number(pid), cwd: process.cwd(), args, mode: behavior.mode, ...extra }, null, 2))
  renameSync(file + '.tmp', file)
}
dump({ stage: 'started' })
if (behavior.echoInput) {
  const label = args.includes('--print') ? 'REVIEWER' : 'HOST'
  process.stdin.setRawMode?.(true)
  process.stdin.on('data', data => console.log(label + '_KEY_' + data.toString('hex')))
  console.log(label + '_READY')
}
if (!args.includes('--print')) { setInterval(() => {}, 10_000) }
else if (process.env.COPILOT_DESKTOP_SEAT_RECEIPT && /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.GITEA_URL)) {
  const brief = readFileSync(/"([^"]+reviewer-brief\.md)"/.exec(prompt)[1], 'utf8')
  const tag = brief.match(/\[Antigravity CLI[^\]]*\]/)[0]
  const cfg = JSON.parse(readFileSync(process.env.COPILOT_DESKTOP_SEAT_RECEIPT, 'utf8'))
  const number = brief.includes('/pulls/13') ? 13 : 12
  const gitHead = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  if (cfg.head !== gitHead) throw Error('Wrong PR checkout')
  const tool = (file, ...args) => execFileSync(process.execPath, [join(process.env.COPILOT_DESKTOP_PR_TOOLS, file), ...args], { encoding: 'utf8' })
  if (number === 12 && readFileSync('version.txt', 'utf8') === 'one') {
    const posted = await fetch(process.env.GITEA_URL + '/api/v1/repos/org/repo/issues/12/comments', {
      method: 'POST', body: JSON.stringify({ body: 'Blocking: update version.txt\n' + tag }),
    }).then(res => res.json())
    tool('pr-seat-receipt.mjs', '--kind', 'findings', '--id', String(posted.id), '--kind-type', 'issue')
  } else {
    const note = join(dumpDir, 'approval-' + pid + '.md')
    writeFileSync(note, tag + '\nVerified the exact checkout.\n')
    const approval = JSON.parse(tool('pr-approve.mjs', process.env.GITEA_URL + '/org/repo/pulls/' + number, String(number), cfg.head, cfg.base, note))
    tool('pr-seat-receipt.mjs', '--kind', 'approved', '--id', String(approval.id), '--kind-type', approval.kind)
  }
  dump({ stage: 'done', gitHead })
}
else {
  const briefPath = /"([^"]+meeting-reviewer\.md)"/.exec(prompt)?.[1]
  const brief = briefPath ? readFileSync(briefPath, 'utf8') : ''
  if (behavior.inspectHistory === 'code' || behavior.inspectHistory === 'mismatch') {
    const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
    const commits = existsSync('.git') ? git('rev-list', '-7', 'HEAD').split(/\r?\n/) : []
    if (brief.includes('fixture-user') || (commits.length && (git('remote') || git('config', '--local', '--list').includes('fixture-user')))) {
      throw Error('Meeting reviewer received source configuration')
    }
    writeFileSync(join(dumpDir, behavior.inspectHistory + '.json'), JSON.stringify(commits))
  }
  const token = /invitation: "([0-9a-f]{64})"/.exec(brief)?.[1]
  const config = JSON.parse(readFileSync(join(process.env.ANTIGRAVITY_GEMINI_DIR, 'config', 'mcp_config.json'), 'utf8'))
  const url = config.mcpServers['copilot-meeting'].serverUrl
  let session = null
  let next = 1
  const call = async (method, params) => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', connection: 'close', ...(session ? { 'mcp-session-id': session } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: next++, method, params }) })
    session = res.headers.get('mcp-session-id') ?? session
    return res.json()
  }
  const tool = async (name, input) => (await call('tools/call', { name, arguments: input })).result.content.map((part) => part.text).join('\n')
  const run = async () => {
    if (behavior.holdMs) await new Promise((done) => setTimeout(done, behavior.holdMs))
    if (behavior.mode === 'exit-before-join') return
    if (behavior.mode === 'never-join') { await new Promise((done) => setTimeout(done, 120_000)); return }
    await call('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'antigravity', version: '2.0' } })
    const joined = await tool('meeting_join', { invitation: token })
    const seen = []
    const info = { joined, hasBriefCommit: /detached checkout of the host's project at commit [0-9a-f]{40}/.test(brief), seen }
    dump({ stage: 'joined', ...info })
    for (;;) {
      const message = await tool('meeting_next', { wait_seconds: 2 })
      if (/^Nothing yet/.test(message)) continue
      seen.push(message.slice(0, 160))
      dump({ stage: 'in-meeting', ...info })
      if (/meeting is closed|closed ·|You were taken out|This reviewer|The person (removed|stopped)/i.test(message) && !/round \d+ · from the desktop/.test(message)) return
      const vote = /Start your reply with AGREE/.test(message)
      if (vote && behavior.mode === 'exit-on-vote') return
      await tool('meeting_reply', { text: vote ? ((behavior.votes ?? []).shift() ?? 'AGREE') : (behavior.reply ?? 'Stub review: looks fine.') })
      // An agent that leaves the meeting and goes on running: its seat is gone, its process is not.
      if (behavior.mode === 'leave-after-reply') { await tool('meeting_leave', {}); dump({ stage: 'left', ...info }); await new Promise((done) => setTimeout(done, 120_000)); return }
    }
  }
  run().finally(() => { if (behavior.echoInput) process.stdin.pause() }).then(() => dump({ stage: 'done' }), (error) => { dump({ stage: 'error', error: String(error && error.stack || error) }); process.exitCode = 1 })
}
`

export async function installMeetingReviewerStub(directory) {
  const bin = join(directory, 'bin')
  await mkdir(bin, { recursive: true })
  const stubScript = join(directory, 'agy-stub.mjs')
  await writeFile(stubScript, STUB, 'utf8')
  if (process.platform === 'win32') {
    const csc = [join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'), join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe')]
    let compiler = null
    for (const candidate of csc) if (await stat(candidate).then(() => true, () => false)) { compiler = candidate; break }
    if (compiler) {
      const csFile = join(directory, 'AgyStub.cs')
      await writeFile(csFile, `using System;
using System.Diagnostics;
using System.Text;
class AgyStub {
static int Main(string[] args) {
  var psi = new ProcessStartInfo(${JSON.stringify(process.execPath)});
  var sb = new StringBuilder();
  sb.Append("\\"").Append(${JSON.stringify(stubScript)}.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"")).Append("\\"");
  foreach (var a in args) {
    sb.Append(" \\"").Append(a.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"")).Append("\\"");
  }
  psi.Arguments = sb.ToString();
  psi.UseShellExecute = false;
  psi.EnvironmentVariables["E2E_WRAPPER_PID"] = Process.GetCurrentProcess().Id.ToString();
  var p = Process.Start(psi);
  p.WaitForExit();
  return p.ExitCode;
}
}
`, 'utf8')
      execFileSync(compiler, ['/nologo', `/out:${join(bin, 'agy.exe')}`, csFile], { stdio: 'pipe', windowsHide: true })
    } else {
      await copyFile(process.execPath, join(bin, 'agy.exe'))
    }
  } else {
    await writeFile(join(bin, 'agy'), `#!/bin/sh\nexec "${process.execPath}" "${stubScript}" "$@"\n`, { mode: 0o755 })
  }
  return bin
}
