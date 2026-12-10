import assert from 'node:assert/strict'
import test from 'node:test'
import { browserReadMethod, validateBrowserReadCommand } from './browser-read-command.js'

test('read command arguments cannot inject expressions, selectors, routes or an approval flag', () => {
  for (const [command, args] of [
    ['snapshot', ['1', 'frame', 'document.cookie']], ['snapshot', ['1', 'frame', '20001']], ['frames', ['0']], ['response', ['../cookies']],
    ['activate', ['1', 'frame', 'a'.repeat(32), 'n1', 'approved']], ['scroll', ['1', 'frame', '2001']],
    ['scroll', ['1', 'frame', '1', 'a'.repeat(32)]], ['snapshot', ['1', 'frame;document.cookie']],
  ] as [string, string[]][]) assert.throws(() => validateBrowserReadCommand(command, args), /Usage/)
  validateBrowserReadCommand('activate', ['1', 'frame', 'a'.repeat(32), 'n1'])
  validateBrowserReadCommand('snapshot', [])
  assert.equal(browserReadMethod('activate'), 'POST')
  assert.equal(browserReadMethod('scroll'), 'POST')
  assert.equal(browserReadMethod('select'), 'POST')
  assert.equal(browserReadMethod('window'), 'POST')
  assert.doesNotThrow(() => validateBrowserReadCommand('window', ['12', 'pop-out']))
  assert.doesNotThrow(() => validateBrowserReadCommand('window', ['12', 'return']))
  for (const args of [['12'], ['0', 'return'], ['12', 'close'], ['12', 'return', 'foreign']]) {
    assert.throws(() => validateBrowserReadCommand('window', args))
  }
  assert.equal(browserReadMethod('snapshot'), 'GET')
})

test('recording commands take only a recording id', () => {
  validateBrowserReadCommand('recordings', [])
  validateBrowserReadCommand('recording', ['r123456'])
  for (const [command, args] of [
    ['recordings', ['r123456']], ['recording', []], ['recording', ['123456']], ['recording', ['r0']], ['recording', ['r1234567']],
    ['recording', ['../r1']], ['recording', ['r1', 'r2']],
  ] as [string, string[]][]) assert.throws(() => validateBrowserReadCommand(command, args), /Usage/)
  assert.equal(browserReadMethod('recordings'), 'GET')
  assert.equal(browserReadMethod('recording'), 'GET')
})
