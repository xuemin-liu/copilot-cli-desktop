// Optional end-to-end extension of wsl-workspace-check. The provider and CLI use the same Linux loopback.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { wslLaunch } from '../dist/src/main/wsl-process.js'

function mockProvider() {
  const model = createCheckModelServer({ reply(request) {
    const messages = request.messages ?? []
    const user = messages.findLastIndex(m => m.role === 'user')
    if (user < 0 || !/join meeting [A-Z0-9]{4} as tester/.test(JSON.stringify(messages[user].content))) return
    if (messages.slice(user + 1).some(m => m.role === 'tool')) return
    if (!request.tools?.some(t => t.function?.name === 'bash') || !JSON.stringify(messages).includes('Joining a Desktop meeting from WSL')) return
    const run = 'sh "$COPILOT_DESKTOP_MEETING_HELPER" '
    const command = ['node "$COPILOT_DESKTOP_PR_TOOLS/pr-poll.mjs" --guide deliver-pr | grep -F "name: deliver-pr"',
      run + 'join', run + 'join', run + 'status', run + 'next | grep -F wsl-meeting-post',
      run + 'show -Name post -Round 1 | grep -F wsl-meeting-post', 'printf "%s\\n" wsl-meeting-reply | ' + run + 'reply'].join(' && ')
    return { role: 'assistant', content: null, tool_calls: [{ id: 'wsl-' + Date.now(), type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ command, description: 'Check the disposable WSL meeting' }) } }] }
  } })
  model.listen(0, '127.0.0.1', () => console.log(model.address().port))
  process.stdin.resume().once('end', () => { model.closeAllConnections(); model.close() })
}

export async function startMeetingModel(distro) {
  const source = await readFile(new URL('./check-model-server.mjs', import.meta.url), 'utf8')
  const launch = wslLaunch({ ...distro, root: '/' }, 'node', ['--input-type=module', '-e', source + '\n;(' + mockProvider.toString() + ')()'])
  const child = spawn(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, windowsHide: true })
  const exited = once(child, 'exit')
  try {
    const port = String((await once(child.stdout, 'data', { signal: AbortSignal.timeout(15_000) }))[0]).trim()
    assert.match(port, /^\d{1,5}$/)
    return { port, async close() { child.stdin.end(); await exited } }
  } catch (error) { child.kill(); throw error }
}

export async function checkMeeting(ipc, tab, until, workdir, coWork) {
  const url = await until(async () => (await ipc('getState')).meetingToolsUrl, 'isolated Desktop meeting server')
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)
  let session, seq = 0
  const rpc = async (method, params) => {
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json',
      ...(session ? { 'mcp-session-id': session } : {}) }, body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) })
    session = response.headers.get('mcp-session-id') ?? session
    return (await response.json()).result
  }
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'WSL test host', version: '1' } })
  const call = async (name, args = {}) => (await rpc('tools/call', { name, arguments: args })).content[0].text
  const opened = await call('meeting_start', { coWork, topic: 'WSL check', post: 'wsl-meeting-post', folder: workdir })
  const id = /^(?:Co-work meeting|Meeting) ([0-9A-Z]{4}) is open/.exec(opened)?.[1]
  assert.ok(id, 'The disposable Windows host could not start a meeting.')
  const view = async () => (await ipc('getState')).meetings?.find(m => m.id === id)
  await until(async () => (await ipc('getTabBacklog', tab.id)).includes('open sidebar'), 'Linux Copilot prompt')
  await delay(1500)
  await ipc('writeTab', tab.id, 'join meeting ' + id + ' as tester')
  await delay(350)
  await ipc('writeTab', tab.id, '\r')
  const attendee = await until(async () => (await view())?.participants[0], 'WSL attendee')
  assert.equal(attendee.desktopTabId, tab.id)
  assert.equal(attendee.role, 'tester')
  assert.match(await call('meeting_status'), coWork ? /1 attendee/ : /1 reviewer/)
  await until(async () => (await call('meeting_next', { wait_seconds: 1 })).includes('wsl-meeting-reply'), 'WSL reply on the Windows host')
  console.log('Verified a real Linux Copilot shell joined, received and answered a Windows ' + (coWork ? 'co-work' : 'review') + ' meeting.')
  return async () => {
    await until(async () => (await view())?.participants.length === 0, 'WSL seat to leave on restart')
    await call('meeting_end')
  }
}
