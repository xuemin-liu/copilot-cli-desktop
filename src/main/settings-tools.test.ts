import assert from 'node:assert/strict'
import test from 'node:test'
import { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG } from './desktop-config.js'
import { mcpResponse } from './session-mcp.js'
import { ALL_CATALOG_ENTRIES, type ProjectSettingsInput } from './settings-catalog.js'
import {
  executeSettingsTool,
  parseSettingsToolRequest,
  resolveSettingsOpenQuery,
  sanitizeSettingsSearchQuery,
  SETTINGS_MCP_TOOLS,
  settingsMcpServer,
  type SettingsToolDeps,
} from './settings-tools.js'

function makeDeps(opened: Array<string | undefined> = []): SettingsToolDeps {
  const local = createWorkspaceProfile('D:\\Projects\\Alpha')
  local.name = 'Alpha'
  const wsl = createWorkspaceProfile({ guid: '{11111111-1111-1111-1111-111111111111}', name: 'Ubuntu', root: '/home/u/repo' })
  wsl.name = 'UbuntuRepo'
  const snapshot: ProjectSettingsInput = {
    settingsRevision: 7,
    settingsReadOnly: false,
    launchAtLogin: false,
    launchAtLoginAvailable: true,
    preferences: { ...DEFAULT_DESKTOP_CONFIG },
    workspaceDefaults: structuredClone(DEFAULT_DESKTOP_CONFIG.workspaceDefaults),
    tieredReview: structuredClone(DEFAULT_DESKTOP_CONFIG.tieredReview),
    provider: { type: 'openai', baseUrl: 'https://secret.example/v1', model: 'gpt-5', offline: false },
    profiles: [local, wsl],
  }
  return {
    callerWorkspaceId: local.id,
    readSnapshot: () => snapshot,
    openSettings: async (query) => { opened.push(query) },
    getModels: async () => ({
      copilot: { models: [{ id: 'gpt-5', label: 'GPT-5' }] },
      claude: { models: [] },
      codex: { models: [] },
      antigravity: { models: [] },
    }),
  }
}

test('SETTINGS_MCP_TOOLS declare explicit annotations for Codex compatibility', () => {
  assert.deepEqual(SETTINGS_MCP_TOOLS.map((t) => t.name), ['settings_get', 'settings_search', 'settings_open'])
  for (const tool of SETTINGS_MCP_TOOLS) {
    assert.ok(tool.annotations, `${tool.name} has annotations`)
    assert.equal(tool.annotations.destructiveHint, false)
    assert.equal(tool.annotations.openWorldHint, false)
  }
  assert.equal(SETTINGS_MCP_TOOLS[0]!.annotations!.readOnlyHint, true)
  assert.equal(SETTINGS_MCP_TOOLS[1]!.annotations!.readOnlyHint, true)
  assert.equal(SETTINGS_MCP_TOOLS[2]!.annotations!.readOnlyHint, false)
})

test('parseSettingsToolRequest validates scopes, keys, limits, and rejects unknown fields', () => {
  assert.deepEqual(parseSettingsToolRequest({ action: 'get', scope: 'tieredReview' }), { action: 'get', scope: 'tieredReview' })
  assert.deepEqual(parseSettingsToolRequest({ action: 'search', query: 'tray\u202e\nicon', scope: 'global', limit: 5 }), {
    action: 'search', query: 'tray icon', scope: 'global', limit: 5,
  })
  assert.throws(() => parseSettingsToolRequest({ action: 'get', scope: 'app' }), /Invalid scope/)
  assert.throws(() => parseSettingsToolRequest({ action: 'search', query: 'x', scope: 'bogus' }), /Invalid scope/)
  assert.throws(() => parseSettingsToolRequest({ action: 'get', extra: 1 }), /Unknown settings_get argument/)
  assert.throws(() => parseSettingsToolRequest({ action: 'delete' }), /Unknown settings action/)
})

test('sanitizeSettingsSearchQuery strips control and bidi chars and resolveSettingsOpenQuery maps canonical keys', () => {
  assert.equal(sanitizeSettingsSearchQuery('  hello\u0000\u202e\tworld  '), 'hello world')
  assert.deepEqual(resolveSettingsOpenQuery({ key: 'app.trayEnabled' }), {
    query: 'Window and startup',
    matchedKey: 'app.trayEnabled',
  })
  assert.deepEqual(resolveSettingsOpenQuery({ query: 'app.disabledClis' }), {
    query: 'Enabled CLIs',
    matchedKey: 'app.disabledClis',
  })
  assert.deepEqual(resolveSettingsOpenQuery({ key: 'workspace.launch.model' }), {
    query: 'Desktop defaults',
    matchedKey: 'workspace.launch.model',
  })
  assert.throws(() => resolveSettingsOpenQuery({ key: 'app.doesNotExist' }), /Unknown setting key/)

  // Every single catalog entry has a non-empty uiSearchQuery.
  for (const entry of ALL_CATALOG_ENTRIES) {
    assert.ok(entry.uiSearchQuery.trim().length > 0, `missing uiSearchQuery for ${entry.canonicalKey}`)
  }
})

test('executeSettingsTool handles scoped get, unknown workspaceId, keys, models, search, and open', async () => {
  const opened: Array<string | undefined> = []
  const deps = makeDeps(opened)

  const providerOnly = await executeSettingsTool({ action: 'get', scope: 'provider' }, deps) as Record<string, unknown>
  assert.deepEqual(providerOnly.provider, { type: 'openai', model: 'gpt-5', offline: false, baseUrlConfigured: true })
  assert.equal('preferences' in providerOnly, false)

  const byKeys = await executeSettingsTool({
    action: 'get',
    keys: ['app.notifications', 'provider.baseUrl', 'workspace.permissionPreset', 'workspace.launch.model', 'workspace.otherCli.claude.model'],
    includeCatalog: true,
  }, deps) as {
    values: Record<string, unknown>
    catalog: Array<{ canonicalKey: string }>
  }
  assert.equal(byKeys.values['app.notifications'], true)
  assert.deepEqual(byKeys.values['provider.baseUrl'], { configured: true })
  assert.deepEqual(byKeys.values['workspace.permissionPreset'], {
    desktopDefault: 'default',
    workspaces: [{ workspaceId: deps.callerWorkspaceId, workspaceName: 'Alpha', value: 'default', overridden: false }],
  })
  assert.deepEqual(byKeys.values['workspace.launch.model'], {
    desktopDefault: '',
    workspaces: [{ workspaceId: deps.callerWorkspaceId, workspaceName: 'Alpha', value: '', overridden: false }],
  })
  assert.deepEqual(byKeys.values['workspace.otherCli.claude.model'], {
    desktopDefault: null,
    workspaces: [{ workspaceId: deps.callerWorkspaceId, workspaceName: 'Alpha', value: null, overridden: false }],
  })
  assert.deepEqual(byKeys.catalog.map((c) => c.canonicalKey), [
    'app.notifications',
    'provider.baseUrl',
    'workspace.permissionPreset',
    'workspace.launch.model',
    'workspace.otherCli.claude.model',
  ])

  // Every canonical key in ALL_CATALOG_ENTRIES resolves to a JSON-present (non-undefined) value.
  for (const entry of ALL_CATALOG_ENTRIES) {
    const raw = await executeSettingsTool({ action: 'get', keys: [entry.canonicalKey] }, deps)
    const serialized = JSON.parse(JSON.stringify(raw)) as { values: Record<string, unknown> }
    assert.ok(Object.hasOwn(serialized.values, entry.canonicalKey), `missing JSON value for ${entry.canonicalKey}`)
    const val = serialized.values[entry.canonicalKey]
    assert.notEqual(val, undefined, `undefined value for ${entry.canonicalKey}`)
    if (entry.canonicalKey.startsWith('workspace.')) {
      if (Array.isArray(val)) {
        for (const row of val as Array<Record<string, unknown>>) {
          assert.ok(Object.hasOwn(row, 'value'), `missing row.value for ${entry.canonicalKey}`)
        }
      } else {
        const recordVal = val as { desktopDefault?: unknown; workspaces?: Array<Record<string, unknown>> }
        assert.ok(Object.hasOwn(recordVal, 'desktopDefault'), `missing desktopDefault for ${entry.canonicalKey}`)
        assert.ok(Array.isArray(recordVal.workspaces) && recordVal.workspaces.length > 0, `missing workspaces for ${entry.canonicalKey}`)
        for (const row of recordVal.workspaces) {
          assert.ok(Object.hasOwn(row, 'value'), `missing workspaces[].value for ${entry.canonicalKey}`)
        }
      }
    }
  }

  await assert.rejects(() => executeSettingsTool({ action: 'get', workspaceId: 'missing-id' }, deps), /Unknown workspaceId/)

  const withModels = await executeSettingsTool({ action: 'get', scope: 'global', includeModels: true }, deps) as {
    models: { copilot: { models: Array<{ id: string }> } }
  }
  assert.equal(withModels.models.copilot.models[0]?.id, 'gpt-5')

  const searchProvider = await executeSettingsTool({ action: 'search', query: 'offline', scope: 'provider' }, deps) as {
    matches: Array<{ canonicalKey: string }>
  }
  assert.ok(searchProvider.matches.some((m) => m.canonicalKey === 'provider.offline'))

  const openRes = await executeSettingsTool({ action: 'open', key: 'app.scheduleLimits' }, deps)
  assert.deepEqual(openRes, { opened: true, query: 'Advanced schedule limits', matchedKey: 'app.scheduleLimits' })
  assert.deepEqual(opened, ['Advanced schedule limits'])
})

test('settingsMcpServer integrates with mcpResponse for initialize, tools/list, and tools/call', async () => {
  const deps = makeDeps()
  const server = settingsMcpServer((req) => executeSettingsTool(req, deps))

  const list = await mcpResponse({ jsonrpc: '2.0', id: 1, method: 'tools/list' }, server) as { result: { tools: Array<{ name: string }> } }
  assert.deepEqual(list.result.tools.map((t) => t.name), ['settings_get', 'settings_search', 'settings_open'])

  const call = await mcpResponse({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'settings_search', arguments: { query: 'close to tray' } },
  }, server) as { result: { content: Array<{ text: string }> } }
  const parsed = JSON.parse(call.result.content[0]!.text) as { matches: Array<{ canonicalKey: string }> }
  assert.equal(parsed.matches[0]?.canonicalKey, 'app.closeBehavior')
})
