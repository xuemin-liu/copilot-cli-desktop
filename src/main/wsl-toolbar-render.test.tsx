import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { WslSessionInfo } from '../renderer/components/WslSessionInfo.js'
import { SESSION_CLIS, sessionCliLabel } from './session-cli.js'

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
