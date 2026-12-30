import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { WslSessionInfo } from '../renderer/components/WslSessionInfo.js'
import { WslToolReport } from '../renderer/components/WslTools.js'
import { DesktopControlPanel, showDesktopControl } from '../renderer/components/DesktopControlPanel.js'
import { AttachFiles } from '../renderer/components/WslFiles.js'
import { SessionTransferPanel } from '../renderer/components/SessionTransferPanel.js'
import { DEFAULT_SESSION_LAUNCH_CONFIG } from './session-launch.js'
import type { DesktopSessionTab, DesktopState, WorkspaceProfile } from './types.js'
import { SESSION_CLIS, sessionCliLabel, type SessionCli } from './session-cli.js'

test('transfer preview identifies the Linux target and access before starting, with a manual fallback for missing history', () => {
  const linux: WorkspaceProfile = { id: 'linux', name: 'Project', path: null, defaultResumeMode: 'new', tabs: [],
    permissionPreset: 'read-only', launch: DEFAULT_SESSION_LAUNCH_CONFIG,
    wsl: { name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/sam/Project' } }
  const desktop = { profiles: [linux], activeProfileId: linux.id } as DesktopState
  const render = (mode: 'import' | 'export', text: string) => renderToStaticMarkup(<SessionTransferPanel
    preview={{ mode, data: { version: 1, cli: 'copilot', text, partial: false } }} desktop={desktop} close={() => {}} />)
  const preview = render('import', 'Edited notes')
  assert.match(preview, /WSL · Ubuntu · \/home\/sam\/Project/)
  assert.match(preview, /New Git worktree/)
  assert.match(preview, /Permissions · Restricted \(explicit read\/search allowlist\)/)
  assert.match(preview, /<textarea[^>]*>Edited notes<\/textarea>/)
  assert.match(preview, /disabled="">Copy &amp; start new session/)
  assert.match(preview, /Copy only/)
  assert.match(render('export', ''), /No verified text is available/)
})

test('Linux tools show resolved versions, paths, missing capabilities and distribution-specific update guidance', () => {
  const report = renderToStaticMarkup(<WslToolReport tools={[
    { tool: 'node', version: '24.1.0', path: '/nvm/bin/node', notes: [] },
    { tool: 'copilot', version: '1.2.3', path: '/bin/gh', notes: ['Missing required session options: --name'] },
    { tool: 'git', version: null, path: null, notes: ['Not found'] },
  ]} />)
  assert.match(report, /Node\.js.*24\.1\.0.*\/nvm\/bin\/node/)
  assert.match(report, /\/bin\/gh.*--name.*How to update in Linux.*@github\/copilot/)
  assert.match(report, /Git.*Unavailable.*Not found/)
  for (const detached of [true, false]) {
    const tab = { id: 'tab', status: 'running', cliVersion: '0.8.1' } as const
    const live = { ...tab, wslCliCheck: { version: '0.9.1', checking: false } }
    const render = (current: typeof tab) => renderToStaticMarkup(
      <WslSessionInfo tab={current} distro="Ubuntu" cli="codex" detached={detached} />)
    assert.match(render(live), /Running 0\.8\.1.*Installed 0\.9\.1.*Recheck Linux CLI.*@openai\/codex.*restart this tab/)
    assert.match(render(tab), /Installed version unknown/)
    assert.match(render(tab), /Restart this tab to reconnect/)
    assert.doesNotMatch(render(tab), /Recheck Linux CLI/)
    const side = { ...live, sideChat: true } as const
    const sideInfo = render(side)
    assert.match(sideInfo, /Ubuntu CLI version.*Recheck Linux CLI.*@openai\/codex/)
    assert.doesNotMatch(sideInfo, /toolbar features|Fork into side chat|Manage skill packs|Allow terminal|Chat and invitations/)
    const asleep = renderToStaticMarkup(<WslSessionInfo tab={{ ...side, status: 'dormant' }} distro="Ubuntu" cli="codex" detached={detached} />)
    assert.match(asleep, /WSL · Ubuntu/)
    assert.doesNotMatch(asleep, /button|Installed|Recheck/)
  }
})

test('eligible WSL sessions share the monitor and revocation panel without a whole-display grant', () => {
  const tab = { id: 'tab-1', wslDistro: 'Ubuntu', wslSessionTools: 'ready' } as DesktopSessionTab
  const view = { enabled: true, paused: false, fullScreen: false, promptsBlocked: false, approvedApps: [{ name: 'Notes', key: 'k' }], log: [] }
  assert.ok(showDesktopControl(tab, true, true))
  assert.ok(!showDesktopControl(tab, true, false))
  assert.ok(!showDesktopControl(tab, false, true))
  for (const extra of [{ cli: 'codex' }, { remote: true }, { reviewer: true }, { tempReviewer: true }, { sideChat: true },
    { wslSessionTools: 'restricted' }, { wslSessionTools: 'restart' }]) {
    assert.ok(!showDesktopControl(Object.assign({}, tab, extra), true, true))
  }
  const panel = renderToStaticMarkup(<DesktopControlPanel tab={tab} allowed ready view={view} />)
  assert.match(panel, /WSL · Ubuntu/)
  assert.match(panel, /Turn off/)
  assert.match(panel, /Stop allowing Notes/)
  assert.doesNotMatch(panel, /full-screen/)
  assert.match(renderToStaticMarkup(<DesktopControlPanel tab={{ id: tab.id } as DesktopSessionTab} allowed ready view={view} />), /full-screen/)
})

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
    const render = (tools: 'ready' | 'restricted' | 'restart', cli: SessionCli = 'copilot', more: { allowAll?: boolean; shellOnly?: boolean } = {}) =>
      renderToStaticMarkup(<WslSessionInfo distro="Rocky10" cli={cli} tools={tools} detached={detached} {...more} />)
        .replace(/<[^>]*>/g, '')
    const ready = render('ready')
    assert.match(ready, /WSL terminal.*Connect.*Reconnect.*ls -A.*session terminal/)
    assert.match(ready, /tab or split.*Shared workspace and SSH/)
    assert.match(render('restricted'), /restricted.*shell access/)
    assert.match(render('restart'), /Restart this Copilot session.*launch log/)
    for (const cli of SESSION_CLIS) {
      for (const unavailable of [render('restart', cli), render('restricted', cli)]) assert.doesNotMatch(unavailable, /ls -A|Browser,/)
      assert.match(render('ready', cli), /inspect the page.*UI test.*Add to prompt.*recordings/)
      assert.match(render('ready', cli), /Attach screenshot puts the page on the Windows clipboard and sends Alt\+V\. Wait for the image/)
      assert.doesNotMatch(render('ready', cli), /Screenshots can.t be attached/)
      assert.equal(/Antigravity asks for wl-clipboard in Rocky10/.test(render('ready', cli)), cli === 'antigravity')
      assert.match(render('ready', cli, { allowAll: true }), /ls -A/)
      assert.equal(/In Git, choose Add notes/.test(render('ready', cli)), !detached)
    }
    assert.match(render('restricted', 'codex'), /writable sandbox/)
    assert.match(render('restricted', 'claude'), /plan mode/)
    assert.match(render('ready', 'codex'), /Allow terminal.*Rocky10.*outside its sandbox.*\/clear.*Revoke terminal/)
    assert.doesNotMatch(render('ready', 'codex', { allowAll: true }), /Revoke terminal/)
    assert.doesNotMatch(render('ready', 'codex'), /did not accept/)
    assert.match(render('ready', 'codex', { shellOnly: true }), /did not accept the session tools/)
    assert.doesNotMatch(render('ready', 'codex', { shellOnly: true }), /Add notes/)
    for (const cli of ['claude', 'antigravity'] as const) {
      assert.doesNotMatch(render('ready', cli), /ls -A/)
      assert.match(render('ready', cli), /launched with Desktop Allow all.*sandbox/)
    }
  }
})

test('WSL toolbar explains Chat prerequisites and how to receive invitations', () => {
  const render = (chat: DesktopSessionTab['wslChat']) => renderToStaticMarkup(
    <WslSessionInfo distro="Ubuntu" cli="copilot" chat={chat} />)
  const available = render({ target: 'live' })
  assert.match(available, /configured reviewers in Ubuntu.*trusted Linux Git root or worktree.*committed files only/)
  assert.match(available, /Add session.*Copilot CLI \d+\.\d+\.\d+.*verified conversation.*join meeting K7QF/)
  assert.doesNotMatch(available.split('Unavailable in WSL')[1]!, /\bChat\b/)
  assert.match(render({ problem: 'Choose reviewers first.' }), /Choose reviewers first\./)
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
      // Only Copilot still lacks something here.
      const [offered = '', unavailable] = text.split('Unavailable in WSL')
      assert.equal(unavailable !== undefined, cli === 'copilot', label)
      assert.match(offered, /Skills.*Manage skill packs/)
      assert.match(offered, /host-meeting.*review-meeting.*co-work.*To join.*K7QF/)
      // Every Linux CLI can be invited directly.
      assert.match(offered, /so a host can use Add session…/, label)
      assert.equal(text.includes('COPILOT_DESKTOP_MEETING_HELPER'), cli !== 'copilot', label)
      if (cli === 'copilot') assert.match(text, /Keep going and scheduled prompts.*connected helper.*Unavailable in WSL/)
      assert.doesNotMatch(unavailable ?? '', /Skills menu|Desktop control|side chat|AI notes/)
      for (const term of ['Chat', 'Skills', 'Restart', sessionCliLabel(cli)]) assert.ok(text.includes(term), label)
      for (const term of ['Show tabs', 'Hide tabs', ' Git<']) assert.equal((term.endsWith('<') ? html : text).includes(term), !detached, label)
      assert.equal(offered.includes('Fork into side chat'), !detached && cli !== 'antigravity', label)
      assert.equal(offered.includes('Fork into new tab'), !detached && cli === 'antigravity', label)
      for (const term of ['Desktop control', 'Keep going', 'scheduled prompts', 'join meeting']) {
        assert.equal(text.includes(term), cli === 'copilot', label)
      }
    }
  }
})
