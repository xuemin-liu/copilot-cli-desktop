// After a build on Windows: node scripts/wsl-workspace-check.mjs Ubuntu --session-history
// Or: node scripts/wsl-cli-invite-check.mjs Ubuntu <claude|codex> --session-history
// Real Electron, Linux worker and CLI. Only the provider is a stand-in in the disposable Linux home.
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { stripVTControlCharacters } from 'node:util'
import { taskPasteSequence } from '../dist/src/main/session-task.js'

export const historyPrompt = 'Repair timer scheduling'

// Serialized into Linux Node. Count requests before answering, without recording prompts.
export function historyReply() {
  if (!/^\/tmp\/desktop-wsl-[a-zA-Z0-9]{6}$/.test(process.cwd())) throw Error('Expected the disposable Linux home.')
  process.getBuiltinModule('fs').appendFileSync('model-calls', '.')
  return { role: 'assistant', content: 'The timer stops after one tick.' }
}

export async function checkCopilotHistory(options) {
  const { ipc, until, id, live, linux, temporary } = options
  const calls = () => Number(linux('model-calls', temporary))
  const conversations = () => JSON.parse(linux('conversations', temporary)).sort()
  const ids = []
  for (const immediate of [false, true]) {
    const prompt = immediate ? 'Verify alarm delivery' : historyPrompt
    const previous = immediate ? calls() : 0
    await ipc('createTab', 'new', id, 'Original label', { cli: 'copilot' })
    const tab = await until(live, 'Linux Copilot session')
    const backlog = () => ipc('getTabBacklog', tab.id)
    await until(async () => (await backlog()).includes('open sidebar'), 'Linux Copilot prompt')
    await ipc('writeTab', tab.id, taskPasteSequence(prompt))
    await until(async () => stripVTControlCharacters((await ipc('getTabSnapshot', tab.id)).data).includes(prompt), 'prompt echo')
    await delay(450)
    await ipc('writeTab', tab.id, '\r')
    await until(async () => (await backlog()).includes('The timer stops after one tick.'), 'loopback provider answer')
    // Terminal output can precede both the idle frame and the first Linux history flush.
    await until(async () => (await live())?.screenActivity === 'idle' &&
      conversations().includes(tab.lastSessionId), 'idle prompt and stored conversation')
    ids.push(tab.lastSessionId)
    assert.ok(calls() > previous, 'the provider observed this conversation')
    await checkSessionHistory({ ...options, cli: 'copilot', calls }, prompt, immediate)
    assert.deepEqual(conversations(), ids.slice().sort(), 'only the expected Linux conversations were stored')
  }
}

// Start from one idle conversation in an isolated workspace with a known prompt and a loopback reply.
export async function checkSessionHistory({ ipc, ui, until, click, id, cli, live, calls, capture }, prompt = historyPrompt, immediate = false) {
  const { wsl } = await import('../dist/src/main/main.js')
  const { closeSummaryRequests } = await import('../dist/src/main/main-close-summary.js')
  const tab = await live()
  const before = calls()
  assert.ok(before > 0, 'the provider answered at least one request')
  const expected = prompt + ' · Latest reply — The timer stops after one tick.'
  const sessions = async status => (await ipc('listDesktopSessions', { text: '', workspaceId: id, cli: null, status, offset: 0 })).rows
  const confirm = '.close-session-dialog .danger-button:enabled'
  const summary = () => ui("document.querySelector('.close-session-summary p')?.textContent")
  const closed = () => until(async () => !(await ipc('getState')).tabs.some(t => t.id === tab.id), 'session closed')

  const [record, ...others] = await sessions('open')
  assert.deepEqual([record?.cli, record?.summary, others.length], [cli, '', 0])
  const openDialog = () => click(`.session-pane-visible button[data-close-session-id="${tab.id}"]`)
  if (immediate) {
    await ipc('saveSessionSummary', record.id, 'My note')
  } else {
    assert.equal((await live()).title, 'Original label')
    await click('.session-pane-visible .session-title-button:enabled')
    await until(async () => {
      const error = await ui("document.querySelector('.session-operation-error')?.textContent")
      if (error) throw Error(error)
      return (await live())?.title === prompt
    }, 'name from the Linux history')
    assert.equal(calls(), before, 'the wand made no additional model request')
  }

  // Hold the actual answer at the worker boundary. Prove both buttons work before releasing it.
  const client = wsl.existingSession(id)
  const call = client.call
  const gate = Promise.withResolvers()
  let held
  client.call = async function (request, ...rest) {
    const value = await call.call(this, request, ...rest)
    if (request.op === 'session-summary') {
      held = { value }
      await gate.promise
    }
    return value
  }
  try {
    await openDialog()
    await until(() => held, 'Linux summary ready for delivery')
    assert.equal(held.value, expected)
    assert.equal(await ui("document.querySelector('.close-session-summary').textContent"), 'Generating a local summary.')
    assert.equal(closeSummaryRequests.size, 1)
    await click(immediate ? confirm : '.close-session-dialog .input-dialog-actions button:first-child')
    if (immediate) await closed()
    else await until(() => ui("!document.querySelector('.close-session-dialog')"), 'Cancel while reading')
    await until(() => !closeSummaryRequests.size, 'pending preview cancelled')
  } finally {
    client.call = call
    gate.resolve()
  }

  if (!immediate) {
    assert.equal((await sessions('open'))[0].summary, '')
    await openDialog()
    await until(summary, 'preview after cancelling')
    assert.equal(await ui("document.querySelector('.close-session-summary strong').textContent"), 'Local summary')
    assert.equal(await summary(), expected)
    await capture('history-preview')
    await click(confirm)
    await closed()
  }
  const archived = (await sessions('closed')).find(row => row.id === record.id)
  assert.equal(archived.summary, immediate ? 'My note' : expected)
  assert.equal(calls(), before, 'closing made no additional model request')
  console.log('Verified', immediate ? 'close before preview keeps the note' : 'wand, Cancel and confirmed preview', 'with no extra model calls')
}
