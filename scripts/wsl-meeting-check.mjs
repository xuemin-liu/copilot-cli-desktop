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
    if (user < 0) return
    const latest = JSON.stringify(messages[user].content)
    const hosting = latest.includes('wsl-host-check')
    const reviewing = latest.includes('wsl-review-check')
    const variant = /wsl-review-check(-(?:code|mismatch|cancel|required|patch|repeat|denied|auto))/.exec(latest)?.[1] ?? ''
    const delivery = latest.includes('wsl-deliver-check')
    const pull = /127\.0\.0\.1:\d+\/org\/repo\/pulls\/12/.test(latest)
    const invitation = latest.includes('Copilot CLI Desktop meeting invitation ')
    if (!invitation && !hosting && !reviewing && !delivery && !pull && !/join meeting [A-Z0-9]{4} as tester/.test(latest)) return
    if (messages.slice(user + 1).some(m => m.role === 'tool')) return
    if (!request.tools?.some(t => t.function?.name === 'bash') || !JSON.stringify(messages).includes('Joining a Desktop meeting from WSL')) return
    const run = 'sh "$COPILOT_DESKTOP_MEETING_HELPER" '
    const action = run + 'pr-reviewers -Action '
    const start = run + 'start -Topic wsl-review-check' + variant + ' -Reviewers -File "$COPILOT_HOME/wsl-opening"'
      + (variant === '-required' || variant === '-code' ? ' -RequireCode' : ['-patch', '-repeat', '-denied', '-auto'].includes(variant) ? ' -Changes' : '')
      + ' 2>&1 | tee result' + variant
    // A local checkout can take longer than one helper call on a busy machine. Follow the same
    // retry instructions as the host, without retrying a refusal.
    const reviewStart = '(for attempt in 1 2 3 4; do ' + start + ' && exit 0; '
      + (variant === '-patch' ? 'if grep -Fq "Run start again now with the same post" result-patch; then touch patch-waited; sleep 4; continue; fi; ' : '')
      + 'grep -Fq "Repeat the same command to finish" result' + variant + ' || exit 1; done; exit 1)'
    const reviewNext = '(for attempt in 1 2 3; do reply=$(' + run + 'next) || exit 1; '
      + 'case "$reply" in "Nothing yet."*) continue;; *) echo "$reply"; exit 0;; esac; done; exit 1)'
    const command = delivery || pull ? [
      'set -o pipefail', 'read -r url base head fixed delivery < "$COPILOT_HOME/targets"',
      ...(delivery ? [
        run + 'start -Topic wsl-deliver-check -Reviewers -File "$COPILOT_HOME/plan"',
        reviewNext + ' | grep -F "Stub review"', run + 'propose-close -File "$COPILOT_HOME/plan"',
        reviewNext + ' | grep -i agreed',
        'git switch -c feat/task "$delivery"', action + 'before-push',
        action + 'start -Pr "$url/pulls/13" -Head "$delivery" -Base "$base"',
      ] : [
        action + 'start -Pr "$url/pulls/12" -Head "$head" -Base "$base"',
        action + 'wait -Wait 45 | tee verdict1 | grep -F findings', 'touch found',
        action + 'round -Head "$fixed" -Base "$base" -File "$COPILOT_HOME/wsl-answer"',
      ]),
      action + 'wait -Wait 45 | tee verdict2 | grep -F \'"allApprovedCurrentHead":true\'',
      action + 'finish | grep -F \'"outcome":"approved"\'', delivery ? 'touch delivered' : 'touch pr-reviewed',
    ].join(' && ') : reviewing && ['-cancel', '-required', '-denied'].includes(variant)
      ? 'set -o pipefail && ' + reviewStart + ' || touch review-failed' + variant
      : reviewing ? [
      'set -o pipefail', reviewStart,
      reviewNext + ' | grep -F "Stub review"', run + 'propose-close -File "$COPILOT_HOME/wsl-agreed"',
      reviewNext + ' | grep -i agreed', 'touch reviewed' + variant,
    ].join(' && ') : hosting ? [
      run + 'start -Topic wsl-host-check -File "$COPILOT_HOME/wsl-opening" -Changes',
      run + 'next | grep -F first-reply', run + 'round -File "$COPILOT_HOME/wsl-answer"',
      run + 'next | grep -F second-reply', run + 'propose-close -File "$COPILOT_HOME/wsl-agreed"',
      run + 'next | grep -i agreed', 'touch vote',
    ].join(' && ') : ['node "$COPILOT_DESKTOP_PR_TOOLS/pr-poll.mjs" --guide deliver-pr | grep -F "name: deliver-pr"',
      ...(invitation ? [run + 'accept'] : [run + 'join', run + 'join']), run + 'status', run + 'next | grep -F wsl-meeting-post',
      run + 'show -Name post -Round 1 | grep -F wsl-meeting-post', 'printf "%s\\n" wsl-meeting-reply | ' + run + 'reply'].join(' && ')
    // The combined reviewer waits can exceed Bash's 30s default. Keep the
    // host turn alive for the full PR/delivery check, including before-push.
    const wait = delivery || pull ? { mode: 'sync', initial_wait: 120 } : {}
    return { role: 'assistant', content: null, tool_calls: [{ id: 'wsl-' + Date.now(), type: 'function',
      function: { name: 'bash', arguments: JSON.stringify({ command, ...wait, description: 'Check the disposable WSL meeting' }) } }] }
  } })
  model.listen(0, '127.0.0.1', () => console.log(model.address().port))
  process.stdin.resume().once('end', () => { model.closeAllConnections(); model.close() })
}

export async function startMeetingModel(distro, provider = mockProvider) {
  const source = await readFile(new URL('./check-model-server.mjs', import.meta.url), 'utf8')
  const launch = wslLaunch({ ...distro, root: '/' }, 'node', ['--input-type=module', '-e', source + '\n;(' + provider.toString() + ')()'])
  const child = spawn(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, windowsHide: true })
  const exited = once(child, 'exit')
  try {
    const port = String((await once(child.stdout, 'data', { signal: AbortSignal.timeout(15_000) }))[0]).trim()
    assert.match(port, /^\d{1,5}$/)
    return { port, async close() { child.stdin.end(); await exited } }
  } catch (error) { child.kill(); throw error }
}

async function meetingClient(ipc, until) {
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
  return call
}

export async function checkHosting(ipc, tab, until) {
  const call = await meetingClient(ipc, until)
  await ipc('writeTab', tab.id, 'wsl-host-check')
  await delay(400)
  await ipc('writeTab', tab.id, '\r')
  const view = async () => (await ipc('getState')).meetings?.find(m => m.topic === 'wsl-host-check')
  const host = await until(view, 'Linux host-meeting skill to open the meeting')
  assert.equal(host.hostDesktopTabId, tab.id)
  assert.match(await call('meeting_join', { meeting: host.id }), /joined/i)
  const next = async expected => until(async () => (await call('meeting_next', { wait_seconds: 1 })).includes(expected), expected)
  await next('wsl-opening')
  await call('meeting_reply', { text: 'first-reply' })
  await next('wsl-answer')
  await call('meeting_reply', { text: 'second-reply' })
  await next('wsl-agreed')
  await call('meeting_reply', { text: 'AGREE' })
  await until(async () => (await view())?.outcome === 'agreed', 'closing vote')
  console.log('Verified WSL-hosted meeting, two replies, proposal and agreed close.')
}

export async function checkReviewHosting(ipc, tab, until, visiblePrompt, mode) {
  const topic = 'wsl-review-check' + (mode ? '-' + mode : '')
  await delay(1600)
  if (mode === 'code') {
    const inserted = await ipc('insertSkill', tab.id, 'review-meeting', true)
    assert.ok(inserted.ok, inserted.reason)
    await delay(400)
    await ipc('writeTab', tab.id, topic)
  } else await ipc('writeTab', tab.id, (mode === 'repeat' ? 'Review the next changes too ' : '/review-meeting ') + topic)
  // Cursor edits can build the visible topic without ever echoing it in one piece.
  await until(async () => (await visiblePrompt()).includes(topic), 'review request in the rendered Linux prompt')
  await delay(800)
  await ipc('writeTab', tab.id, '\r')
  const view = async () => (await ipc('getState')).meetings?.find(m => m.topic === topic)
  if (mode === 'cancel' || mode === 'required' || mode === 'denied') return
  const host = await until(view, 'WSL review-meeting skill', 90_000)
  assert.equal(host.hostDesktopTabId, tab.id)
  await until(async () => (await view())?.outcome === 'agreed', 'agreement by configured Linux reviewer', 120_000)
  console.log('Verified an isolated Linux reviewer joined and agreed to a meeting hosted in WSL.')
}

export async function checkMeeting(ipc, tab, until, workdir, coWork, invite) {
  const call = await meetingClient(ipc, until)
  const opened = await call('meeting_start', { coWork, topic: 'WSL check', post: 'wsl-meeting-post', folder: workdir })
  const id = /^(?:Co-work meeting|Meeting) ([0-9A-Z]{4}) is open/.exec(opened)?.[1]
  assert.ok(id, 'The disposable Windows host could not start a meeting.')
  const view = async () => (await ipc('getState')).meetings?.find(m => m.id === id)
  await until(async () => (await ipc('getTabBacklog', tab.id)).includes('open sidebar'), 'Linux Copilot prompt')
  await delay(1500)
  if (invite) {
    await ipc('writeTab', tab.id, 'Ready for the Linux meeting')
    await delay(350)
    await ipc('writeTab', tab.id, '\r')
    const candidate = await until(async () => (await ipc('getState')).tabs.find(t => t.id === tab.id)?.wslInvite,
      'verified idle conversation after a first turn', 60_000)
    assert.ok(candidate.label.includes(tab.lastSessionId))
    await invite(id, candidate)
  } else {
    await ipc('writeTab', tab.id, 'join meeting ' + id + ' as tester')
    await delay(350)
    await ipc('writeTab', tab.id, '\r')
  }
  const attendee = await until(async () => (await view())?.participants[0], 'WSL attendee')
  if (invite) assert.equal((await view()).wslInvitations?.[0]?.state, 'joined')
  assert.equal(attendee.desktopTabId, tab.id)
  assert.equal(attendee.role, 'tester')
  assert.match(await call('meeting_status'), coWork ? /1 attendee/ : /1 reviewer/)
  await until(async () => (await call('meeting_next', { wait_seconds: 1 })).includes('wsl-meeting-reply'), 'WSL reply on the Windows host')
  console.log('Verified a real Linux Copilot shell joined, received and answered a Windows ' + (coWork ? 'co-work' : 'review') + ' meeting.')
  if (invite) {
    await call('meeting_end')
    return
  }
  return async () => {
    await until(async () => (await view())?.participants.length === 0, 'WSL seat to leave on restart')
    await call('meeting_end')
  }
}
