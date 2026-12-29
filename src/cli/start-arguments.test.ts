import assert from 'node:assert/strict'
import test from 'node:test'
import { parseStartArguments } from './start-arguments.js'

test('parseStartArguments does not mistake the value of a flag for the workspace', () => {
  const args = ['--preset', 'full-auto', '--resume-mode', 'continue', 'D:\\work\\project', '--session-id', 'abc']
  const parsed = parseStartArguments(args)
  assert.equal(parsed.workspace, 'D:\\work\\project')
  assert.equal(parsed.preset, 'full-auto')
  assert.equal(parsed.resumeMode, 'continue')
  assert.equal(parsed.sessionId, 'abc')
  assert.deepEqual(parsed.normalizedOptionArgs, [
    '--preset', 'full-auto',
    '--resume-mode', 'continue',
    '--session-id', 'abc',
  ])
})

test('parseStartArguments supports --flag=value syntax and defaults when flags are omitted', () => {
  const parsed = parseStartArguments([
    '--preset=read-only',
    'D:\\work\\repo',
    '--resume-mode=auto-resume',
    '--session-id=session_01.ok-id',
  ])
  assert.equal(parsed.workspace, 'D:\\work\\repo')
  assert.equal(parsed.preset, 'read-only')
  assert.equal(parsed.resumeMode, 'auto-resume')
  assert.equal(parsed.sessionId, 'session_01.ok-id')

  const defaults = parseStartArguments([])
  assert.equal(defaults.workspace, undefined)
  assert.equal(defaults.preset, 'default')
  assert.equal(defaults.resumeMode, 'new')
  assert.equal(defaults.sessionId, null)
  assert.deepEqual(defaults.normalizedOptionArgs, ['--preset', 'default', '--resume-mode', 'new'])
})

test('parseStartArguments rejects unknown flags, missing values, extra positionals, and invalid values', () => {
  assert.throws(() => parseStartArguments(['--unknown']), /Unknown start option: --unknown/)
  assert.throws(() => parseStartArguments(['-x']), /Unknown start option: -x/)
  assert.throws(() => parseStartArguments(['--preset']), /--preset requires a value/)
  assert.throws(() => parseStartArguments(['--preset=']), /--preset requires a value/)
  assert.throws(() => parseStartArguments(['--resume-mode']), /--resume-mode requires a value/)
  assert.throws(() => parseStartArguments(['--session-id']), /--session-id requires a value/)
  assert.throws(() => parseStartArguments(['--preset', 'bogus']), /Invalid --preset value: bogus/)
  assert.throws(() => parseStartArguments(['--preset=bogus']), /Invalid --preset value: bogus/)
  assert.throws(() => parseStartArguments(['--resume-mode', 'bogus']), /Invalid --resume-mode value: bogus/)
  assert.throws(() => parseStartArguments(['--resume-mode=bogus']), /Invalid --resume-mode value: bogus/)
  assert.throws(() => parseStartArguments(['--session-id', '--allow-all']), /Invalid --session-id value/)
  assert.throws(() => parseStartArguments(['--session-id=-bad']), /Invalid --session-id value/)
  assert.throws(() => parseStartArguments(['dir-one', 'dir-two']), /Unexpected start argument: dir-two/)
  assert.throws(() => parseStartArguments(['extra-dir'], { allowWorkspace: false }), /Unexpected start argument: extra-dir/)
})
