import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { WslSessionInfo } from '../renderer/components/WslSessionInfo.js'
import { AttachFiles } from '../renderer/components/WslFiles.js'
import type { DesktopSessionTab } from './types.js'
import { SESSION_CLIS, sessionCliLabel } from './session-cli.js'

test('the WSL paperclip shows pending files only in compatible sessions', () => {
  const render = (changes: Partial<DesktopSessionTab>) => renderToStaticMarkup(
    <AttachFiles tab={{ status: 'running', wslDistro: 'Ubuntu', ...changes } as DesktopSessionTab} />)
  for (const cli of SESSION_CLIS) {
    const tab = cli === 'copilot' ? {} : { cli }
    assert.match(render(tab), /Attach files/)
    assert.match(render({ ...tab, wslAttachmentCount: 2 }), /Insert 2 pending files/)
  }
  assert.equal(render({ remote: true }), '')
  assert.equal(render({ sideChat: true }), '')
  assert.match(render({ status: 'starting' }), /disabled/)
})

test('WSL helper guidance distinguishes a missing bridge, a restricted session and a disconnected pane', () => {
  for (const detached of [false, true]) {
    const render = (tools: 'ready' | 'restricted' | 'restart', cli: 'copilot' | 'codex' = 'copilot') =>
      renderToStaticMarkup(<WslSessionInfo distro="Rocky10" cli={cli} tools={tools} detached={detached} />)
        .replace(/<[^>]*>/g, '')
    const ready = render('ready')
    assert.match(ready, /WSL terminal.*Connect.*Reconnect.*ls -A.*session terminal/)
    assert.match(ready, /tab or split.*Shared workspace and SSH/)
    assert.match(render('restricted'), /restricted.*shell access/)
    assert.match(render('restart'), /Restart this Copilot session.*launch log/)
    assert.match(render('ready', 'codex'), /require Copilot CLI with shell access/)
    for (const unavailable of [render('restart'), render('restricted'), render('ready', 'codex')]) {
      assert.doesNotMatch(unavailable, /ls -A/)
    }
  }
})

test('WSL toolbar help describes the controls for this CLI and window without offering unavailable actions', () => {
  for (const cli of SESSION_CLIS) {
    for (const detached of [false, true]) {
      const distro = 'Rocky10-' + 'long-name-'.repeat(8)
      const html = renderToStaticMarkup(<WslSessionInfo distro={distro} cli={cli} detached={detached} />)
      const label = sessionCliLabel(cli) + (detached ? ' detached' : ' docked')
      assert.ok(html.includes(`aria-label="WSL · ${distro} toolbar features"`), label)
      assert.match(html, /popover="auto"/)
      assert.equal(html.match(/<button\b/g)?.length, 1, label)
      const text = html.replace(/<[^>]*>/g, '')
      assert.match(text, /Skills.*Unavailable in WSL.*Manage skill packs/)
      assert.match(text, /host-meeting.*review-meeting.*co-work.*To join.*K7QF.*Unavailable in WSL/)
      assert.equal(text.includes('COPILOT_DESKTOP_MEETING_HELPER'), cli !== 'copilot', label)
      if (cli === 'copilot') assert.match(text, /Keep going and scheduled prompts.*connected helper.*Unavailable in WSL/)
      assert.doesNotMatch(text.split('Unavailable in WSL')[1]!, /Skills menu/)
      for (const term of ['Chat', 'Skills', 'Restart', sessionCliLabel(cli)]) assert.ok(text.includes(term), label)
      for (const term of ['Show tabs', 'Hide tabs', 'Git']) assert.equal(text.includes(term), !detached, label)
      assert.equal(text.includes('Fork into side chat'), !detached && cli !== 'antigravity', label)
      for (const term of ['Desktop control', 'Keep going', 'scheduled prompts', 'join meeting']) {
        assert.equal(text.includes(term), cli === 'copilot', label)
      }
      assert.equal(text.includes('Terminal off'), cli === 'codex', label)
    }
  }
})
