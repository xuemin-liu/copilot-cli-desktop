import assert from 'node:assert/strict'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { SwitchAgentDialog } from '../renderer/components/SwitchAgentDialog.js'
import { createWorkspaceProfile } from './desktop-config.js'
import { agentSwitchChoice, agentSwitchFolder } from './session-agent-switch.js'
import { sessionCliLabel, type SessionCli } from './session-cli.js'
import { LEGACY_WORKSPACE_DEFAULTS, resolveWorkspace } from './workspace-defaults.js'

test('agent switch renders a labelled, cancellable dialog with no launch action until a preview arrives', () => {
  const html = renderToStaticMarkup(<SwitchAgentDialog tabId="tab-1" atLimit={false} onClose={() => {}} />)
  assert.match(html, /<dialog [^>]*aria-labelledby="switch-agent-heading"/)
  assert.match(html, /id="switch-agent-heading">Switch AI agent/)
  assert.match(html, /role="status"/)
  assert.match(html, />Cancel<\/button>/)
  assert.doesNotMatch(html, /<textarea|<select|Copy &amp; switch|Switch without copying/)
})

test('agent switch describes inherited permissions, workspace overrides and the destination model', () => {
  const profile = createWorkspaceProfile(tmpdir())
  Object.assign(profile, resolveWorkspace({
    ...LEGACY_WORKSPACE_DEFAULTS,
    permissionPreset: 'read-only',
    otherCli: { codex: { approval: 'on-request', sandbox: 'read-only', model: 'example', reasoningEffort: 'high' } },
  }, profile, { 'otherCli.codex.sandbox': { value: 'workspace-write' }, 'launch.mode': { value: 'plan' } }))
  const choice = (cli: SessionCli) => agentSwitchChoice(profile,
    { cli, label: sessionCliLabel(cli), version: '1.0', error: null }, 'provider-model')
  assert.match(choice('copilot').permissions, /Restricted/)
  assert.equal(choice('copilot').settings, 'provider-model · plan')
  profile.launch.model = 'custom'
  assert.equal(choice('copilot').settings, 'custom · plan')
  assert.equal(choice('codex').settings, 'example · high effort')
  assert.equal(choice('codex').permissions, 'Ask on request · Workspace write')
  assert.equal(choice('claude').permissions, 'Use CLI settings')
  assert.equal(choice('claude').settings, 'Default model')
})

test('agent switch refuses an unresolved worktree, stale registration or nested repository without falling back', async t => {
  const root = await mkdtemp(join(tmpdir(), 'switch-agent-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const nested = join(root, 'nested')
  await mkdir(join(nested, '.git'), { recursive: true })
  assert.equal((await agentSwitchFolder(root, {}, null)).cwd, root)
  await assert.rejects(agentSwitchFolder(root, { launchWorktree: true }, null), /exact folder/)
  await assert.rejects(agentSwitchFolder(root, { launchWorktree: true }, root), /exact folder/)
  await assert.rejects(agentSwitchFolder(root, {}, nested), /exact folder/)
  await assert.rejects(agentSwitchFolder(root, { sessionCwd: nested }, root), /exact folder/)
  await assert.rejects(agentSwitchFolder(root, { launchWorktreePath: nested }, null), /exact folder/)
  await writeFile(join(root, '.git'), 'gitdir: ../missing/.git/worktrees/topic\n')
  await assert.rejects(agentSwitchFolder(root, {}, root), /exact folder/)
  // Even if its target still exists, a broken linked-worktree pointer cannot be used as a submodule.
  await mkdir(join(nested, '.git', 'worktrees', 'topic'), { recursive: true })
  await writeFile(join(root, '.git'), 'gitdir: nested/.git/worktrees/topic\n')
  await assert.rejects(agentSwitchFolder(root, {}, root), /exact folder/)
  const submodule = join(nested, 'submodule')
  await mkdir(submodule)
  await mkdir(join(nested, '.git', 'modules', 'submodule'), { recursive: true })
  await writeFile(join(submodule, '.git'), 'gitdir: ../.git/modules/submodule\n')
  assert.equal((await agentSwitchFolder(submodule, {}, null)).cwd, submodule)
})
