import assert from 'node:assert/strict'
import test from 'node:test'
import { automaticWorkVersionRefusal, desktopSendVersionRefusal, isWorkflowCliVersion, supportsTaskReporting, WORKFLOW_CLI_VERSION } from './workflow-capabilities.js'

test('unattended work remains pinned to the verified CLI', () => {
  assert.equal(isWorkflowCliVersion(WORKFLOW_CLI_VERSION), true)
  for (const other of ['1.0.105', '1.0.128', '1.0.130', '1.0.130-23', '1.1.0', '2.0.0', `${WORKFLOW_CLI_VERSION}-beta`, '', null, undefined]) {
    assert.equal(isWorkflowCliVersion(other), false, String(other))
  }
})

test('Tasks accept all detected versions in local shell-capable sessions', () => {
  const session = { version: WORKFLOW_CLI_VERSION, sideChat: false, preset: 'default' as const }
  assert.equal(supportsTaskReporting(session), true)
  for (const version of ['1.0.82', '1.0.129', '1.0.130-23', '2.1.0-beta.3', 'future format']) {
    assert.equal(supportsTaskReporting({ ...session, version }), true)
  }
  for (const version of [null, '', '   ']) assert.equal(supportsTaskReporting({ ...session, version }), false)
  assert.equal(supportsTaskReporting({ ...session, tempReviewer: true }), false)
  assert.equal(supportsTaskReporting({ ...session, sideChat: true }), false)
  assert.equal(supportsTaskReporting({ ...session, remote: true }), false)
  assert.equal(supportsTaskReporting({ ...session, preset: 'read-only' }), false)
  assert.equal(supportsTaskReporting({ ...session, preset: null }), false)
  assert.equal(supportsTaskReporting(undefined), false)
})

test('automatic launch still explains its version restriction', () => {
  assert.equal(automaticWorkVersionRefusal(WORKFLOW_CLI_VERSION), null)
  assert.equal(automaticWorkVersionRefusal(null), null)
  assert.equal(automaticWorkVersionRefusal('1.0.128'), `Automatic work is verified with Copilot CLI ${WORKFLOW_CLI_VERSION} only, and version 1.0.128 is installed`)
  assert.equal(automaticWorkVersionRefusal('1.0.130'), `Automatic work is verified with Copilot CLI ${WORKFLOW_CLI_VERSION} only, and version 1.0.130 is installed`)
})

test('desktop sends explain missing, unsupported and conflicting session versions', () => {
  assert.equal(desktopSendVersionRefusal(WORKFLOW_CLI_VERSION), null)
  assert.equal(desktopSendVersionRefusal(WORKFLOW_CLI_VERSION, WORKFLOW_CLI_VERSION), null)
  assert.match(desktopSendVersionRefusal(null)!, /version is unknown/)
  assert.match(desktopSendVersionRefusal('1.0.128')!, /runs Copilot CLI 1\.0\.128/)
  const conflict = desktopSendVersionRefusal(WORKFLOW_CLI_VERSION, '1.0.128')!
  assert.match(conflict, /reports Copilot CLI 1\.0\.128/)
  assert.ok(conflict.includes(`launch check found ${WORKFLOW_CLI_VERSION}`))
})
