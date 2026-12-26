import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertCodexMcpOff, assertSideChatFlags, codexBuiltInMcpOffArgs, codexMcpOffArgs, isSideChatOtherCli, otherCliSideChatWarning, parseCodexMcpList, sideChatProfile,
} from './side-chat.js'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import { createWorkspaceProfile } from './desktop-config.js'
import { buildPermissionArgs } from './permission-presets.js'
import { buildSessionLaunchArgs, checkedSessionLaunchArgs } from './session-launch.js'
import { createTab, closeTab, activateTab, visibleSessionTabs, EMPTY_TABS_STATE } from './session-tab-machine.js'

test('side chats never inherit full access, autopilot, custom agent or remote launch settings', () => {
  const original = createWorkspaceProfile('C:\\work\\example', 'full-access')
  original.launch = { ...original.launch, mode: 'autopilot', agent: 'writer', worktree: true, remoteControl: 'enable', remoteExport: 'enable', model: 'example' }
  const capabilities = { ...EMPTY_COPILOT_CAPABILITIES, toolAllowlist: true, supportedOptions: ['--no-remote', '--no-remote-export'] }
  const profile = sideChatProfile(original, capabilities)
  assert.equal(profile.permissionPreset, 'read-only')
  assert.equal(profile.launch.mode, 'interactive')
  assert.equal(profile.launch.agent, '')
  assert.equal(profile.launch.worktree, false)
  assert.equal(profile.launch.model, 'example')
  assert.deepEqual(buildPermissionArgs(profile.permissionPreset, profile.path, capabilities), ['--available-tools=view,glob,grep,ask_user'])
  const args = buildSessionLaunchArgs(profile.launch, false)
  assert.ok(args.includes('--no-remote') && args.includes('--no-remote-export'))
  // Newer CLIs without the switches: the workspace's own "enable" still never reaches the side chat, and the launch is accepted.
  const current = { ...EMPTY_COPILOT_CAPABILITIES, toolAllowlist: true, supportedOptions: ['--available-tools'] }
  assert.deepEqual(checkedSessionLaunchArgs(sideChatProfile(original, current).launch, null, false, current), [])
  assert.equal(original.permissionPreset, 'full-access')
  assert.equal(original.launch.mode, 'autopilot')
  assert.throws(() => sideChatProfile(original, EMPTY_COPILOT_CAPABILITIES), /requires Copilot CLI tool allowlists/)
})

test('only Claude Code and Codex can fork a side chat of another CLI, each with its own warning', () => {
  assert.equal(isSideChatOtherCli('claude'), true)
  assert.equal(isSideChatOtherCli('codex'), true)
  assert.equal(isSideChatOtherCli('antigravity'), false)
  assert.equal(isSideChatOtherCli('copilot'), false)
  assert.match(otherCliSideChatWarning('claude'), /Read, Grep and Glob only; no MCP servers/)
  assert.match(otherCliSideChatWarning('codex'), /Read-only sandbox; approval requests refused; MCP servers, plugins, apps and hooks off/)
})

test('a side chat refuses an installation whose help does not list every restriction it needs', () => {
  const claudeHelp = '  --tools <tools...>\n  --strict-mcp-config\n  -r, --resume [value]\n  --fork-session\n  --session-id <uuid>'
  assert.doesNotThrow(() => assertSideChatFlags('claude', claudeHelp))
  assert.throws(() => assertSideChatFlags('claude', claudeHelp.replace('--fork-session', '')), /Update Claude Code to use side chats: .*--fork-session/)
  // `--tools-extra` is not `--tools`.
  assert.throws(() => assertSideChatFlags('claude', claudeHelp.replace('--tools <', '--tools-extra <')), /--tools/)
  assert.throws(() => assertSideChatFlags('claude', null), /Update Claude Code/)
  const codexHelp = 'Commands:\n  mcp  Manage\n  resume  Resume\n  app-server  Run\nOptions:\n  -s, --sandbox\n  -a, --ask-for-approval\n  --disable <FEATURE>\n  --no-daemon'
  assert.doesNotThrow(() => assertSideChatFlags('codex', codexHelp))
  assert.throws(() => assertSideChatFlags('codex', codexHelp.replace('--no-daemon', '')), /Update Codex CLI to use side chats: .*--no-daemon/)
})

test('Codex MCP servers are turned off one by one, and any that stays on refuses the side chat', () => {
  assert.deepEqual(codexMcpOffArgs(['copilot-meeting', 'node_repl']), ['-c', 'mcp_servers.copilot-meeting.enabled=false', '-c', 'mcp_servers.node_repl.enabled=false'])
  assert.deepEqual(codexMcpOffArgs([]), [])
  // A name that would change the dotted path (or the argument) is refused rather than quoted.
  for (const name of ['a.b', 'a b', 'x=y', '', '"q"']) assert.throws(() => codexMcpOffArgs([name]), /cannot be turned off/)
  assert.deepEqual(parseCodexMcpList('[{"name":"a","enabled":false,"transport":{}},{"name":"b","enabled":true}]'), [{ name: 'a', enabled: false }, { name: 'b', enabled: true }])
  assert.throws(() => parseCodexMcpList('{}'), /did not list/)
  assert.throws(() => parseCodexMcpList('[{"name":"a"}]'), /did not describe/)
  assert.throws(() => parseCodexMcpList('not json'))
  const tui = { name: 'codex_tui', enabled: false }
  assert.doesNotThrow(() => assertCodexMcpOff([tui, { name: 'a', enabled: false }]))
  assert.doesNotThrow(() => assertCodexMcpOff([tui]))
  assert.throws(() => assertCodexMcpOff([tui, { name: 'a', enabled: false }, { name: 'copilot-meeting', enabled: true }]), /copilot-meeting stayed on/)
  // The terminal's own thread and worktree tools: off only when Codex lists the replacement entry, turned off.
  assert.deepEqual(codexBuiltInMcpOffArgs(), ['-c', 'mcp_servers.codex_tui.command=copilot-desktop-disabled', '-c', 'mcp_servers.codex_tui.enabled=false'])
  assert.throws(() => assertCodexMcpOff([]), /codex_tui stayed on/)
  assert.throws(() => assertCodexMcpOff([{ name: 'codex_tui', enabled: true }]), /codex_tui stayed on/)
})

function pairedTabs() {
  const fields = { workspaceProfileId: 'ws', sessionPermissionPreset: 'read-only' as const, permissionWarning: null, remote: false, cliVersion: '1.0.82' }
  let state = createTab(EMPTY_TABS_STATE, { ...fields, id: 'main', title: 'Main' })
  state = createTab(state, { ...fields, id: 'other', title: 'Other' })
  return createTab(state, { ...fields, id: 'side', title: 'Side', sideChat: true, sideParentTabId: 'main' })
}

test('focus changes keep both linked terminals visible; unrelated tabs hide the pair', () => {
  const state = pairedTabs()
  for (const id of ['main', 'side']) {
    const visible = visibleSessionTabs(activateTab(state, id))
    assert.equal(visible.main?.id, 'main')
    assert.equal(visible.side?.id, 'side')
  }
  const other = visibleSessionTabs(activateTab(state, 'other'))
  assert.equal(other.main?.id, 'other')
  assert.equal(other.side, null)
})

test('closing the side returns focus to its parent without removing other tabs', () => {
  const state = closeTab(pairedTabs(), 'side')
  assert.deepEqual(state.tabs.map((tab) => tab.id), ['main', 'other'])
  assert.equal(state.activeTabId, 'main')
  assert.equal(visibleSessionTabs(state).side, null)
})

test('closing the main keeps its side chat as an independent restricted tab', () => {
  for (const focused of ['main', 'side']) {
    const state = closeTab(activateTab(pairedTabs(), focused), 'main')
    const side = state.tabs.find((tab) => tab.id === 'side')
    assert.equal(side?.sideChat, true)
    assert.equal(side?.sideParentTabId, undefined)
    assert.equal(visibleSessionTabs(state).main?.id, 'side')
    assert.equal(visibleSessionTabs(state).side, null)
  }
})
