import assert from 'node:assert/strict'
import test from 'node:test'
import headless from '@xterm/headless'
import { MAX_TASK_CHARS, taskPasteSequence } from './session-task.js'
import { terminalQuote } from './terminal-quote.js'

const wsl = { kind: 'wsl', terminal: { distro: 'Ubuntu' } } as const

test('terminal quotes distinguish source and pane, protect the fence and keep ordinary layout', () => {
  const raw = 'NAME      STATE\r\n\u4e2d\u6587\tok\r' + '````\n'
  const { quote, description } = terminalQuote(wsl, 'split-selection', raw)
  assert.equal(description, 'WSL · Ubuntu · Split pane selection')
  assert.ok(quote.endsWith('\n`````\nNAME      STATE\n\u4e2d\u6587\tok\n````\n`````'))
  assert.equal(taskPasteSequence(quote), '\x1b[200~' + quote + '\x1b[201~')
  assert.match(terminalQuote({ kind: 'local' }, 'recent', 'ok').quote, /Windows PowerShell · Recent output from the main pane/)
  const ssh = terminalQuote({ kind: 'ssh', terminal: { host: 'secret.example' } }, 'selection', 'ok')
  assert.equal(ssh.description, 'SSH · Main pane selection')
  assert.doesNotMatch(ssh.quote, /secret.example/)
  assert.throws(() => terminalQuote({ kind: 'wsl', terminal: { distro: 'x\x1b[201~' } }, 'selection', 'ok'), /environment/)
})

test('the plain text preview exposes concealed output and neutralizes paste controls and invisible text', async () => {
  const term = new headless.Terminal({ cols: 80, rows: 5, allowProposedApi: true })
  try {
    await new Promise<void>(resolve => term.write('ok \x1b[8mhidden\x1b[0m', resolve))
    const line = term.buffer.active.getLine(0)!
    assert.ok(line.getCell(3)!.isInvisible())
    const raw = line.translateToString(true) + '\x1b[201~\r\n\x9b201~\x85\u202e\u200b\u{e0068}\ud800\x07'
    const { quote } = terminalQuote(wsl, 'selection', raw)
    assert.match(quote, /ok hidden/)
    for (const code of ['001B', '009B', '0085', '202E', '200B', 'E0068', 'D800', '0007']) assert.ok(quote.includes('⟦U+' + code + '⟧'))
    assert.doesNotMatch(quote, /[\r\x1b\x7f-\x9f\p{Cf}\p{Cs}]/u)
    assert.equal(taskPasteSequence(quote), '\x1b[200~' + quote + '\x1b[201~')
  } finally { term.dispose() }
})

test('refuse empty, sensitive and oversized text including an oversized final quote', () => {
  const compose = (text: string) => terminalQuote(wsl, 'recent', text).quote
  assert.throws(() => compose('\r \t'), /No terminal output/)
  assert.throws(() => compose('API_KEY=example-test-value'), /secrets/)
  assert.throws(() => compose('-----BEGIN PRIVATE KEY-----\npart'), /secrets/)
  assert.throws(() => compose('x'.repeat(11001)), /too long/)
  assert.throws(() => compose('\u{e0061}'.repeat(1500)), /too long/)
  assert.throws(() => compose('`'.repeat(5000)), /too long/)
  const maximum = compose('z'.repeat(11000))
  assert.equal(taskPasteSequence(maximum), '\x1b[200~' + maximum + '\x1b[201~')
  const escaped = '\x1b'.repeat(1000)
  const exact = escaped + 'x'.repeat(MAX_TASK_CHARS - compose(escaped).length)
  assert.equal(compose(exact).length, MAX_TASK_CHARS)
  assert.throws(() => compose(exact + 'x'), /too long/)
})
