import assert from 'node:assert/strict'
import test from 'node:test'
import { approvalOutsideIdleComposer, detectApprovalPrompt, extractSessionId } from './approval-heuristic.js'

test('an idle WSL composer distinguishes transcript prose from a live approval', () => {
  const controls = 'Interactive · Manual Approval · / commands'
  for (const transcript of [
    'The label says Do you want to continue in the docs,\nand opens settings.',
    'The dialog now says "Do you want to continue?" and has two buttons.',
    'Does this build allow uploads?\nYes, it does.',
    'Allow uploads?\nNo, uploads are disabled.',
    'Does the release policy allow a merge today?',
  ]) assert.equal(approvalOutsideIdleComposer(transcript, controls), false, transcript)
  for (const question of ['Allow this command?', '  ❯ Approve running a tool?', 'Do you want to proceed?',
    'Continue? [y/n]', 'Confirm (y/n)', 'Press enter to approve']) {
    assert.equal(approvalOutsideIdleComposer('Earlier message\n' + question + '\n', controls), true, question)
    assert.equal(approvalOutsideIdleComposer('Done.', question), true, question)
  }
})

test('detectApprovalPrompt matches common approval-prompt phrasings', () => {
  assert.equal(detectApprovalPrompt('Allow copilot to run `rm -rf build`?'), true)
  assert.equal(detectApprovalPrompt('Do you want to proceed with this edit?'), true)
  assert.equal(detectApprovalPrompt('Apply this change? [y/n]'), true)
  assert.equal(detectApprovalPrompt('Continue? (y/n)'), true)
  assert.equal(detectApprovalPrompt('Do you want to allow this tool call?'), true)
  assert.equal(detectApprovalPrompt('Press Enter to approve, or Esc to cancel.'), true)
})

test('detectApprovalPrompt ignores ordinary streamed output', () => {
  assert.equal(detectApprovalPrompt('The release needs your approval before publication.'), false)
  assert.equal(detectApprovalPrompt('If Desktop is waiting for approval, repeat the same command.'), false)
  assert.equal(detectApprovalPrompt('The deployment was requesting permission earlier.'), false)
  assert.equal(detectApprovalPrompt('Reading package.json...'), false)
  assert.equal(detectApprovalPrompt('Applied 3 edits to src/index.ts'), false)
  assert.equal(detectApprovalPrompt(''), false)
})

test('extractSessionId recognizes only bounded resume banners', () => {
  assert.equal(extractSessionId('Session ID: work-session-9\n'), 'work-session-9')
  assert.equal(extractSessionId('Resume this session with copilot --resume=abc123\n'), 'abc123')
  assert.equal(extractSessionId('Session ID: --allow-all-tools\n'), null)
  assert.equal(extractSessionId('Session ID: work-'), null)
  assert.equal(extractSessionId('ordinary output'), null)
})
