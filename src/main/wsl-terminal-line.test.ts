import assert from 'node:assert/strict'
import { PassThrough, Readable } from 'node:stream'
import test from 'node:test'
import { terminalLineRequest } from './wsl-terminal-line.js'
import { parseSessionCommand } from './wsl-session-command.js'

const input = (value: string) => Readable.from([Buffer.from(value)])

test('send-line preserves exact UTF-8 and quotes, framing one ordinary authenticated write', async () => {
  const line = '  echo "$PWD" \'世界\' \\  '
  for (const delimiter of ['', '\n', '\r\n']) {
    const bytes = Buffer.from(line + delimiter)
    const request = await terminalLineRequest(['pane-1'], Readable.from(Array.from(bytes, byte => Buffer.from([byte]))))
    assert.deepEqual(request, { action: 'write', id: 'pane-1', text: line + '\r' })
    const tool = { kind: 'terminal', request }
    assert.deepEqual(parseSessionCommand({ tool }), tool)
  }
  const limit = 'a'.repeat(63_999)
  const request = await terminalLineRequest(['pane'], input(limit + '\r\n'))
  assert.equal(request.text, limit + '\r')
  assert.doesNotThrow(() => parseSessionCommand({ tool: { kind: 'terminal', request } }))
})

test('send-line refuses malformed or ambiguous input before any write', async () => {
  for (const args of [[], [''], ['bad id'], ['one', 'two'], ['x'.repeat(129)]]) {
    await assert.rejects(terminalLineRequest(args, input('pwd')), /send-line ID/)
  }
  await assert.rejects(terminalLineRequest(['id'], Object.assign(input('pwd'), { isTTY: true })), /standard input/)
  for (const value of ['', '  ', '\r\n', 'one\rtwo', 'one\ntwo', 'one\n\n', 'one\r', 'one\r\n\r\n',
    '\0', '\x1b[A', '\x03', '\x04', '\t', '\x7f', '\x85', 'one\u2028two']) {
    await assert.rejects(terminalLineRequest(['id'], input(value)), /non-empty line/)
  }
  await assert.rejects(terminalLineRequest(['id'], Readable.from([Buffer.from([0xc3, 0x28])])), /utf-8/i)
  await assert.rejects(terminalLineRequest(['id'], input('a'.repeat(64000))), /63999/)
  await assert.rejects(terminalLineRequest(['id'], input('界'.repeat(22000))), /63999/)
  const oversized = new PassThrough()
  oversized.write(Buffer.alloc(64002, 65))
  await assert.rejects(terminalLineRequest(['id'], oversized), /63999/)
  assert.ok(oversized.destroyed)
})

test('send-line times out on an unterminated pipe without accepting partial input', async () => {
  const stream = new PassThrough()
  stream.write('ls -A')
  await assert.rejects(terminalLineRequest(['id'], stream, 25), /Timed out.*No input sent/)
  assert.ok(stream.destroyed)
})
