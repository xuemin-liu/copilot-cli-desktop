import { DisabledClis } from '../renderer/disabled-clis.js'
import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import type { SessionLifecycleStatus } from './types.js'
import { SessionStoppedNotice, sessionStopped, stoppedNoticeContent } from '../renderer/components/SessionStoppedNotice.js'

function render(status: SessionLifecycleStatus, options: { remote?: boolean; hasText?: boolean } = {}): string {
  return renderToStaticMarkup(<SessionStoppedNotice tab={{ status, remote: options.remote ?? false }}
    hasText={options.hasText ?? false} focused onRestart={() => undefined} onShowLog={() => undefined} />)
}

test('a session without a process says why its terminal is empty and how to start it', () => {
  const dormant = render('dormant')
  assert.match(dormant, /This session is not running/)
  assert.match(dormant, />Resume session</)
  assert.doesNotMatch(dormant, /Show log/)

  const crashed = render('crashed')
  assert.match(crashed, /This session stopped unexpectedly/)
  assert.match(crashed, />Restart session</)
  assert.match(crashed, />Show log</)

  const completed = render('completed')
  assert.match(completed, /This session has ended/)
  assert.match(completed, />Restart session</)
  assert.doesNotMatch(completed, /Show log/)

  // A restart starts a new conversation when the CLI no longer stores the old one, so nothing is promised.
  for (const markup of [dormant, crashed, completed]) assert.doesNotMatch(markup, /saved|conversation|continue/i)
})

test('a dormant tab distinguishes a fresh start from an unverified restricted side chat', () => {
  const fresh = { status: 'dormant' as const, remote: false, lastSessionId: null }
  assert.equal(stoppedNoticeContent(fresh)?.action, 'Start session')
  assert.match(stoppedNoticeContent(fresh)!.text!, /new conversation/)
  const side = stoppedNoticeContent({ ...fresh, sideChat: true, withholdAutoStart: true })!
  assert.match(side.text!, /fork a new side chat/)
  assert.doesNotMatch(side.text!, /start a new conversation/i)
  assert.equal(stoppedNoticeContent({ ...fresh, lastSessionId: 'saved' })?.action, 'Resume session')
})

test('a session that runs or needs approval has no notice, local or remote', () => {
  for (const status of ['running', 'approval-needed', 'stopping'] as const) {
    for (const remote of [false, true]) {
      assert.equal(render(status, { remote }), '')
      assert.equal(stoppedNoticeContent({ status, remote }), null)
      assert.equal(sessionStopped({ status, remote }), false)
    }
  }
})

test('a starting session says so over an empty terminal only, and offers nothing to press', () => {
  for (const remote of [false, true]) {
    const starting = render('starting', { remote })
    assert.match(starting, /Starting…/)
    assert.doesNotMatch(starting, /<button/)
    assert.doesNotMatch(starting, /connection/)
    assert.equal(render('starting', { remote, hasText: true }), '')
    assert.equal(sessionStopped({ status: 'starting', remote }), false)
  }
})

test('a stopped remote session speaks of its connection and has no button', () => {
  for (const status of ['crashed', 'completed', 'dormant'] as const) {
    const markup = render(status, { remote: true })
    assert.match(markup, /The connection to this remote session ended/)
    assert.match(markup, /Close this tab and connect again/)
    assert.doesNotMatch(markup, /<button/)
  }
})

test('the notice is a card over an empty terminal and a bar under one that still has text', () => {
  assert.match(render('dormant'), /session-stopped-overlay/)
  assert.doesNotMatch(render('dormant'), /session-stopped-bar/)
  const bar = render('crashed', { hasText: true })
  assert.match(bar, /session-stopped-bar/)
  assert.doesNotMatch(bar, /session-stopped-overlay/)
  assert.match(bar, />Restart session</)
})

test('a session whose folder is missing offers Check again and a replacement, and says what a replacement changes', () => {
  const tab = (folderMissing: NonNullable<Parameters<typeof stoppedNoticeContent>[0]['folderMissing']>, status: SessionLifecycleStatus = 'dormant') =>
    ({ status, remote: false, folderMissing })
  const workspace = stoppedNoticeContent(tab({ kind: 'workspace', path: '/gone/project', reason: 'missing', sessions: 3 }))!
  assert.equal(workspace.heading, 'This session\'s workspace folder is missing')
  assert.match(workspace.text!, /\/gone\/project no longer exists/)
  assert.match(workspace.text!, /all 3 of its saved sessions/)
  assert.match(workspace.text!, /Worktrees are not changed/)
  assert.equal(workspace.action, 'Check again')
  assert.equal(workspace.chooseFolder, 'Choose replacement folder…')
  assert.equal(workspace.showLog, false)

  const worktree = stoppedNoticeContent(tab({ kind: 'worktree', path: '/work/wt', reason: 'missing', sessions: 1 }, 'crashed'))!
  assert.equal(worktree.heading, 'This session\'s worktree folder is missing')
  assert.match(worktree.text!, /git worktree repair/)
  assert.match(worktree.text!, /changes only this session/)

  const unusable = stoppedNoticeContent(tab({ kind: 'worktree', path: '/work/wt', reason: 'unusable', issue: 'The .git file does not name a git directory', sessions: 1 }))!
  assert.match(unusable.heading, /cannot be used as a worktree of this project/)
  assert.match(unusable.text!, /\(The \.git file does not name a git directory\)/)
  assert.match(unusable.text!, /git worktree repair.*Check again/)

  // A folder not known to be a worktree gets no git advice.
  const folder = stoppedNoticeContent(tab({ kind: 'folder', path: '/work/project/sub', reason: 'missing', sessions: 1 }))!
  assert.equal(folder.heading, 'The folder this session last ran in is missing')
  assert.doesNotMatch(folder.text!, /git/)

  // Only a stopped tab shows it; a running one keeps running.
  assert.equal(stoppedNoticeContent(tab({ kind: 'workspace', path: '/gone', reason: 'missing', sessions: 1 }, 'running')), null)
})

test('the replacement button shows only where the window can pick a folder', () => {
  const tab = { status: 'dormant' as const, remote: false, folderMissing: { kind: 'workspace' as const, path: '/gone', reason: 'missing' as const, sessions: 1 } }
  const withPicker = renderToStaticMarkup(<SessionStoppedNotice tab={tab} hasText={false} focused onRestart={() => undefined} onShowLog={() => undefined} onChooseFolder={() => undefined} />)
  assert.match(withPicker, />Check again</)
  assert.match(withPicker, />Choose replacement folder…</)
  const without = renderToStaticMarkup(<SessionStoppedNotice tab={tab} hasText={false} focused onRestart={() => undefined} onShowLog={() => undefined} />)
  assert.match(without, />Check again</)
  assert.doesNotMatch(without, /Choose replacement folder/)
})

test('disabling a CLI blocks restart but keeps logs and non-restartable notices', () => {
  const notice = (remote: boolean, reviewer?: true) => renderToStaticMarkup(
    <DisabledClis.Provider value={['copilot']}>
      <SessionStoppedNotice tab={{ status: 'crashed', remote, ...(reviewer ? { reviewer } : {}) }}
        hasText={false} focused onRestart={() => undefined} onShowLog={() => undefined} />
    </DisabledClis.Provider>)
  assert.match(notice(false), /Copilot CLI is disabled/)
  assert.match(notice(false), /Show log/)
  assert.doesNotMatch(notice(false), /Restart session/)
  assert.match(notice(true), /connection to this remote session ended/)
  assert.match(notice(false, true), /review session stopped unexpectedly/)
})
