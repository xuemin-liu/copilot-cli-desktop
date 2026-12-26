import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { checkWslProcesses, WslBashPrompt, wslPromptEnvironment } from './wsl-terminal-update.js'

const distro = { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555' }
const enable = '\x1b[?2004h', disable = '\x1b[?2004l'
const marker = (prompt: WslBashPrompt, pid = 71, end = '\x07') =>
  `\x1b]697;${prompt.command.match(/[0-9a-f-]{36}/)![0]};${pid}${end}`

test('WSL inherits a temporary Bash hook without replacing a configured hook or standalone interop', () => {
  const prompt = new WslBashPrompt(distro)
  assert.equal(wslPromptEnvironment({ PROMPT_COMMAND: '' }, prompt), undefined)
  assert.equal(wslPromptEnvironment({ WSLENV: 'X:PROMPT_COMMAND/u' }, prompt), undefined)
  assert.equal(wslPromptEnvironment({ WsLEnv: 'X:prompt_command/u' }, prompt), undefined)
  assert.deepEqual(wslPromptEnvironment({ WSLENV: 'BRIDGE/p', BRIDGE: 'helper' }, prompt),
    { WSLENV: 'BRIDGE/p:PROMPT_COMMAND/u', BRIDGE: 'helper', PROMPT_COMMAND: prompt.command })
  assert.match(prompt.command, /export -n PROMPT_COMMAND/)
})

test('ConPTY primary prompts tolerate screen repaints and login hooks but reject PS2, input and Readline redraws', async () => {
  const hooks = '\x1b]3008;start=other\x1b\\'
  const paint = 'hi\r\n$ \x1b[?25h'
  const frames = ['\x07', '\x1b\\'].map(end => {
    const prompt = new WslBashPrompt(distro)
    const frame = marker(prompt, 71, end) + hooks + enable + paint
    assert.equal([...frame].map(piece => prompt.output(piece)).join(''), hooks + enable + paint)
    assert.equal(prompt.idle, false)
    return prompt
  })
  const rejected = [
    () => 'text $ ', marker, () => enable, (p: WslBashPrompt) => enable + marker(p),
    (p: WslBashPrompt) => marker(p) + enable + disable + enable,
    (p: WslBashPrompt) => marker(p) + enable + '\x1b[?20',
    (p: WslBashPrompt) => marker(p) + enable + marker(p, 78) + enable,
    () => marker(new WslBashPrompt(distro)) + enable,
  ].map(frame => {
    const prompt = new WslBashPrompt(distro)
    prompt.output(frame(prompt))
    return prompt
  })
  // An OSC that was already in the output queue must not clear type-ahead input.
  for (const text of ['draft', 'cmd\rnext', '\x1b[A', '\t', '\x1b[200~test\x1b[201~', '\x1b[O!']) {
    const prompt = new WslBashPrompt(distro)
    prompt.input(text)
    prompt.output(marker(prompt) + enable)
    rejected.push(prompt)
  }
  await delay(550)
  for (const frame of frames) assert.equal(frame.idle, true)
  for (const frame of rejected) assert.equal(frame.idle, false)
  for (const prompt of frames) {
    prompt.input('read -e\r')
    prompt.output(disable + enable + '$ ')
  }
  await delay(550)
  for (const prompt of frames) {
    assert.equal(prompt.idle, false)
    prompt.input('\x03')
    prompt.output(disable + marker(prompt) + enable + paint)
  }
  await delay(550)
  for (const frame of frames) assert.equal(frame.idle, true)
})

test('WSL verification binds each Linux leader to its parent, start time and job-free foreground tty', () => {
  const a = new WslBashPrompt(distro), b = new WslBashPrompt(distro)
  a.output(marker(a, 71)); b.output(marker(b, 91))
  const root = '71 70 71 71 71 pts/3 S', split = '91 90 91 91 91 pts/5 S'
  const check = (table: string, evidence = '71 70 123\n91 90 222\n') =>
    checkWslProcesses(table + '\n' + split + '\n--\n' + evidence, [a, b])
  assert.deepEqual(check(root), [])
  assert.deepEqual(check(root, '91 90 222\n'), [a])
  assert.deepEqual(check(root, '71 70 124\n91 90 222\n'), [a])
  assert.deepEqual(check(root.replace(' 70 ', ' 72 '), '71 72 123\n91 90 222\n'), [a])
  for (const other of ['82 71 82 82 -1 ? S', '82 1 82 71 -1 ? T', '82 1 82 82 82 pts/3 S', '82 1 71 82 82 pts/4 S']) {
    assert.deepEqual(check(root + '\n' + other), [a])
  }
  assert.deepEqual(check(root.replace('71 pts', '85 pts')), [a])
  assert.deepEqual(check(root.replace(' S', ' R')), [a])
  assert.deepEqual(check(root + '\nbroken'), [a, b])
  assert.throws(() => check(root, '71 70 123\n71 70 123\n'), /identity/)
  assert.throws(() => check(root, '71 70 123\n91 90 222\n99 98 7\n'), /identity/)
  const duplicate = new WslBashPrompt(distro)
  duplicate.output(marker(duplicate, 71))
  assert.throws(() => checkWslProcesses(root + '\n--\n71 70 123\n', [a, duplicate]), /Ambiguous/)
  assert.throws(() => checkWslProcesses('no listing', [a]), /process listing/)
})
