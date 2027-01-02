import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  prepareCodexSettingsMcp,
  prepareSettingsShellHelper,
  SETTINGS_TOKEN_ENV_VAR,
  writeClaudeSettingsMcpConfig,
  writeCopilotSettingsMcpConfig,
} from './settings-mcp-config.js'
import { SETTINGS_MCP_SERVER_NAME } from './settings-tools.js'

test('writeClaudeSettingsMcpConfig and writeCopilotSettingsMcpConfig use fixed server name and Bearer auth', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'settings-mcp-config-'))
  try {
    const token = 'a'.repeat(64)
    const claudeArgs = await writeClaudeSettingsMcpConfig(dir, 54321, token)
    assert.equal(claudeArgs[0], '--mcp-config')
    const claudeCfg = JSON.parse(await readFile(claudeArgs[1]!, 'utf8'))
    assert.deepEqual(claudeCfg.mcpServers[SETTINGS_MCP_SERVER_NAME], {
      type: 'http',
      url: 'http://127.0.0.1:54321/settings/mcp',
      headers: { Authorization: `Bearer ${token}` },
    })

    const copilotArgs = await writeCopilotSettingsMcpConfig(dir, 54321, token)
    assert.ok(copilotArgs[0]!.startsWith('--additional-mcp-config=@'))
    const copilotFile = copilotArgs[0]!.slice('--additional-mcp-config=@'.length)
    const copilotCfg = JSON.parse(await readFile(copilotFile, 'utf8'))
    assert.deepEqual(copilotCfg.mcpServers[SETTINGS_MCP_SERVER_NAME], {
      type: 'http',
      url: 'http://127.0.0.1:54321/settings/mcp',
      headers: { Authorization: `Bearer ${token}` },
      tools: ['*'],
    })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('prepareCodexSettingsMcp prefers native HTTP with bearer_token_env_var and falls back to stdio shim', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'settings-codex-mcp-'))
  try {
    const token = 'b'.repeat(64)
    const http = await prepareCodexSettingsMcp(
      dir,
      54322,
      token,
      async (_args, server, url, envVar) => {
        assert.match(server, /^desktop-settings-[a-f0-9]{20}$/)
        assert.equal(url, 'http://127.0.0.1:54322/settings/mcp')
        assert.equal(envVar, SETTINGS_TOKEN_ENV_VAR)
        return true
      },
      async () => assert.fail('stdio fallback should not run when HTTP is accepted'),
    )
    assert.equal(http.transport, 'http')
    assert.equal(http.env[SETTINGS_TOKEN_ENV_VAR], token)
    assert.equal(http.args.length, 4)

    const stdioWin = await prepareCodexSettingsMcp(
      dir,
      54322,
      token,
      async () => false,
      async (args, server) => {
        assert.match(server, /^desktop-settings-[a-f0-9]{20}$/)
        assert.ok(args.some((a) => a.includes('settings-mcp.ps1')))
        return true
      },
      'win32',
    )
    assert.equal(stdioWin.transport, 'stdio')
    assert.deepEqual(stdioWin.env, {})

    const stdioPosix = await prepareCodexSettingsMcp(
      dir,
      54322,
      token,
      async () => false,
      async (args) => {
        assert.ok(args.some((a) => a.includes('settings-mcp.sh')))
        return true
      },
      'linux',
    )
    assert.equal(stdioPosix.transport, 'stdio')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('prepareSettingsShellHelper writes platform helper, guide, and COPILOT_DESKTOP_SETTINGS_* env vars', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'settings-helper-'))
  try {
    const win = await prepareSettingsShellHelper(dir, join(dir, 'control.json'), 'win32')
    assert.ok(win.helper.endsWith('settings.ps1'))
    assert.equal(win.env.COPILOT_DESKTOP_SETTINGS_HELPER, win.helper)
    assert.equal(win.env.COPILOT_DESKTOP_SETTINGS_STATE, join(dir, 'control.json'))
    assert.equal(win.env.COPILOT_DESKTOP_SETTINGS_GUIDE, win.guide)

    const posix = await prepareSettingsShellHelper(dir, join(dir, 'control.json'), 'darwin')
    assert.ok(posix.helper.endsWith('settings.sh'))
    assert.ok((await readFile(posix.helper, 'utf8')).includes('/settings'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
