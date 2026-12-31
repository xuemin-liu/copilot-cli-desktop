// After npm run build, run with node --import ./dist/src/main/fixtures/fast-sqlite.js scripts/wsl-task-prompt-probe.mjs
// Characterize the existing Git path without sending a task, starting WSL or connecting a terminal.
import assert from 'node:assert/strict'
import { fixture } from '../dist/src/main/main-lifecycle.harness.suite.js'
import { configureWsl, passTime, waitFor } from '../dist/src/main/main-lifecycle.helpers.suite.js'

const question = 'Compare a b.txt'
const cases = [
  ['control', '', text => text],
  ['Enter during paste', '\r', text => text],
  ['Esc during paste', '\x1b', text => text],
  ['missing space', '', text => text.replace('a b.txt', 'ab.txt')],
  ['unsized marker', '', () => '[Pasted text #1]'],
  ['suffix alone', '', text => {
    assert.ok(text.length > 100)
    return text.slice(-100)
  }],
]

for (const [label, key, display] of cases) await fixture(async h => {
  const project = configureWsl(h, false)
  h.createTestWindow()
  h.stubWsl(() => { throw Error('No Linux process expected') }, path => path)
  const id = await h.createWslCopilot(project.id)
  h.notesRepo(id, project.wsl.root)
  const tools = await h.request('desktop:tools-action', project.id, { type: 'add', kind: 'git' })
  const report = { profileId: project.id, toolTabId: tools.projects[0].tabs.at(-1).id, repoId: 'repo-1', path: 'src/a.ts', staged: false, wholeFile: false }
  await h.request('desktop:git-diff-context', report)
  h.setQuestionDiff('@@ -1,2 +1,2 @@\n-old\n+new\n context')

  const terminal = h.spawns.at(-1)
  const rule = '─'.repeat(78)
  function draw(text) {
    const rows = text.split('\n').flatMap(line => line.match(/.{1,70}/g) ?? [''])
    const footer = ' Interactive · Manual Approval · ' + (text ? '@ files/sessions' : '/ commands')
    terminal.emitData('\x1b[2J\x1b[H' + [rule, '❯ ' + rows[0], ...rows.slice(1).map(row => '  ' + row), rule, footer].join('\r\n') + '\x1b[?25l')
  }
  terminal.emitData('\x1b[?2004h')
  draw('')
  await waitFor(async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === id)?.screenActivity,
    activity => activity === 'idle', 'idle WSL prompt')
  await passTime(2_100)

  const outcome = h.request('desktop:git-line-ask', report, id, { side: 'new', line: 1, order: 2, quote: '+new' }, question)
  await waitFor(() => terminal.written.length, count => count > 0, 'Git line question paste')
  const pasted = /^\x1b\[200~([\s\S]*)\x1b\[201~$/.exec(terminal.written[0])?.[1]
  assert.ok(pasted?.includes(question))
  if (key) await h.request('desktop:write-tab', id, key)
  draw(display(pasted))
  const { result } = await outcome
  const keys = terminal.written.slice(1).map(data => ({ '\r': 'Enter', '\x1b': 'Esc' })[data] ?? 'other')
  console.log(label, result, ['paste', ...keys].join(' → '))
})
