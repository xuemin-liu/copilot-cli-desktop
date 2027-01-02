// Pure MCP and HTTP tool definitions, request validation, and execution for Desktop settings read + open (Phase 2).

import type { CliModelOption } from './cli-model-catalog.js'
import type { SessionCli } from './session-cli.js'
import { record, type McpContent, type McpServer, type McpTool } from './session-mcp.js'
import {
  ALL_CATALOG_ENTRIES,
  catalogEntryMatchesScope,
  findCatalogEntry,
  isSettingsCatalogScope,
  projectSettingsForCli,
  searchSettingsCatalog,
  SETTINGS_CATALOG_SCOPES,
  WORKSPACE_FIELD_CATALOG,
  type ProjectSettingsInput,
  type ProjectedSettingsSnapshot,
  type SearchableCatalogEntry,
  type SettingsCatalogScope,
} from './settings-catalog.js'
import type { WorkspaceDefaults, WorkspaceField } from './workspace-defaults.js'

export const SETTINGS_MCP_SERVER_NAME = 'copilot-desktop-settings'
export const SETTINGS_TOOL_NAMES = ['settings_get', 'settings_search', 'settings_open'] as const
export type SettingsToolName = (typeof SETTINGS_TOOL_NAMES)[number]

export const MAX_SETTINGS_SEARCH_QUERY_CHARS = 200
export const DEFAULT_SETTINGS_SEARCH_LIMIT = 15
export const MAX_SETTINGS_SEARCH_LIMIT = 50
export const MAX_SETTINGS_GET_KEYS = 50

export const SETTINGS_MCP_TOOLS: readonly McpTool[] = [
  {
    name: 'settings_get',
    description: 'Read current Copilot CLI Desktop settings (strictly allowlisted: omits raw paths, saved tabs, provider base URLs, and account/host identifiers). Narrow with scope or keys; set includeCatalog or includeModels only when needed.',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        scope: {
          type: 'string',
          enum: [...SETTINGS_CATALOG_SCOPES],
          description: 'Which slice of settings to return (default "all").',
        },
        keys: {
          type: 'array',
          maxItems: MAX_SETTINGS_GET_KEYS,
          items: { type: 'string', minLength: 1, maxLength: 120 },
          description: 'Optional canonical setting keys to inspect (e.g. ["app.closeBehavior", "workspace.launch.model"]).',
        },
        workspaceId: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'Optional workspace profile ID. Defaults to this session’s workspace.',
        },
        includeAllWorkspaces: {
          type: 'boolean',
          description: 'Include all workspaces instead of only the current workspace (default false).',
        },
        includeCatalog: {
          type: 'boolean',
          description: 'Include compact catalog metadata for the matching settings (default false).',
        },
        includeModels: {
          type: 'boolean',
          description: 'Include live CLI model catalogs on demand (default false). On WSL workspaces, only claude and codex tier catalogs are queried; copilot and antigravity are marked unverified.',
        },
      },
    },
  },
  {
    name: 'settings_search',
    description: 'Search the Copilot CLI Desktop settings catalog by keyword, phrase, or synonym (for example "close to tray", "reviewers", "checkpoints", "model"). Returns canonical keys, descriptions, schemas, write policies, and UI search queries.',
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      required: ['query'],
      additionalProperties: false,
      properties: {
        query: {
          type: 'string',
          maxLength: MAX_SETTINGS_SEARCH_QUERY_CHARS,
          description: 'Plain-language search query or canonical key.',
        },
        scope: {
          type: 'string',
          enum: [...SETTINGS_CATALOG_SCOPES],
          description: 'Optional scope filter (default "all").',
        },
        section: {
          type: 'string',
          maxLength: 80,
          description: 'Optional section name filter.',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: MAX_SETTINGS_SEARCH_LIMIT,
          description: `Maximum number of matches to return (default ${DEFAULT_SETTINGS_SEARCH_LIMIT}, max ${MAX_SETTINGS_SEARCH_LIMIT}).`,
        },
      },
    },
  },
  {
    name: 'settings_open',
    description: 'Open and focus the Copilot CLI Desktop Settings window, optionally filtered to a canonical setting key or search query.',
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        key: {
          type: 'string',
          minLength: 1,
          maxLength: 120,
          description: 'Optional canonical setting key (from settings_search) to map directly to its Settings UI section.',
        },
        query: {
          type: 'string',
          maxLength: MAX_SETTINGS_SEARCH_QUERY_CHARS,
          description: 'Optional search text (or canonical key) to pre-fill in the Settings window search bar.',
        },
      },
    },
  },
]

export type SettingsToolRequest =
  | {
      action: 'get'
      scope?: SettingsCatalogScope
      keys?: string[]
      workspaceId?: string
      includeAllWorkspaces?: boolean
      includeCatalog?: boolean
      includeModels?: boolean
    }
  | {
      action: 'search'
      query: string
      scope?: SettingsCatalogScope
      section?: string
      limit?: number
    }
  | {
      action: 'open'
      key?: string
      query?: string
    }

const CONTROL_AND_BIDI = /[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g

/** Strips ASCII/C1 control characters and Unicode bidi control characters, normalizes whitespace, and bounds length. */
export function sanitizeSettingsSearchQuery(raw: string): string {
  return raw
    .replace(CONTROL_AND_BIDI, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_SETTINGS_SEARCH_QUERY_CHARS)
}

export function resolveSettingsOpenQuery(input: { key?: string; query?: string }): { query: string; matchedKey?: string } {
  if (input.key !== undefined) {
    const trimmedKey = input.key.trim()
    const entry = findCatalogEntry(trimmedKey)
    if (!entry) throw new Error(`Unknown setting key "${trimmedKey}".`)
    return { query: entry.uiSearchQuery, matchedKey: entry.canonicalKey }
  }
  if (input.query !== undefined) {
    const sanitized = sanitizeSettingsSearchQuery(input.query)
    if (!sanitized) return { query: '' }
    const direct = findCatalogEntry(sanitized)
    if (direct) return { query: direct.uiSearchQuery, matchedKey: direct.canonicalKey }
    return { query: sanitized }
  }
  return { query: '' }
}

const GET_KEYS = new Set(['action', 'scope', 'keys', 'workspaceId', 'includeAllWorkspaces', 'includeCatalog', 'includeModels'])
const SEARCH_KEYS = new Set(['action', 'query', 'scope', 'section', 'limit'])
const OPEN_KEYS = new Set(['action', 'key', 'query'])

export function parseSettingsToolRequest(raw: unknown): SettingsToolRequest {
  if (!record(raw) || typeof raw.action !== 'string') {
    throw new Error('Invalid settings request: expected an object with action ("get", "search", or "open").')
  }
  const { action } = raw
  if (action === 'get') {
    for (const key of Object.keys(raw)) {
      if (!GET_KEYS.has(key)) throw new Error(`Unknown settings_get argument "${key}".`)
    }
    const request: Extract<SettingsToolRequest, { action: 'get' }> = { action: 'get' }
    if (raw.scope !== undefined) {
      if (!isSettingsCatalogScope(raw.scope)) {
        throw new Error(`Invalid scope "${String(raw.scope)}". Expected one of: ${SETTINGS_CATALOG_SCOPES.join(', ')}.`)
      }
      request.scope = raw.scope
    }
    if (raw.keys !== undefined) {
      if (!Array.isArray(raw.keys) || raw.keys.length > MAX_SETTINGS_GET_KEYS
        || raw.keys.some((item) => typeof item !== 'string' || item.trim().length === 0 || item.length > 120)) {
        throw new Error(`keys must be an array of at most ${MAX_SETTINGS_GET_KEYS} non-empty setting keys.`)
      }
      request.keys = raw.keys.map((item) => item.trim())
    }
    if (raw.workspaceId !== undefined) {
      if (typeof raw.workspaceId !== 'string' || raw.workspaceId.trim().length === 0 || raw.workspaceId.length > 64) {
        throw new Error('workspaceId must be a non-empty string up to 64 characters.')
      }
      request.workspaceId = raw.workspaceId.trim()
    }
    if (raw.includeAllWorkspaces !== undefined) {
      if (typeof raw.includeAllWorkspaces !== 'boolean') throw new Error('includeAllWorkspaces must be a boolean.')
      request.includeAllWorkspaces = raw.includeAllWorkspaces
    }
    if (raw.includeCatalog !== undefined) {
      if (typeof raw.includeCatalog !== 'boolean') throw new Error('includeCatalog must be a boolean.')
      request.includeCatalog = raw.includeCatalog
    }
    if (raw.includeModels !== undefined) {
      if (typeof raw.includeModels !== 'boolean') throw new Error('includeModels must be a boolean.')
      request.includeModels = raw.includeModels
    }
    return request
  }

  if (action === 'search') {
    for (const key of Object.keys(raw)) {
      if (!SEARCH_KEYS.has(key)) throw new Error(`Unknown settings_search argument "${key}".`)
    }
    if (typeof raw.query !== 'string' || raw.query.length > MAX_SETTINGS_SEARCH_QUERY_CHARS) {
      throw new Error(`query must be a string up to ${MAX_SETTINGS_SEARCH_QUERY_CHARS} characters.`)
    }
    const request: Extract<SettingsToolRequest, { action: 'search' }> = {
      action: 'search',
      query: sanitizeSettingsSearchQuery(raw.query),
    }
    if (raw.scope !== undefined) {
      if (!isSettingsCatalogScope(raw.scope)) {
        throw new Error(`Invalid scope "${String(raw.scope)}". Expected one of: ${SETTINGS_CATALOG_SCOPES.join(', ')}.`)
      }
      request.scope = raw.scope
    }
    if (raw.section !== undefined) {
      if (typeof raw.section !== 'string' || raw.section.length > 80) {
        throw new Error('section must be a string up to 80 characters.')
      }
      request.section = sanitizeSettingsSearchQuery(raw.section)
    }
    if (raw.limit !== undefined) {
      if (typeof raw.limit !== 'number' || !Number.isSafeInteger(raw.limit) || raw.limit < 1 || raw.limit > MAX_SETTINGS_SEARCH_LIMIT) {
        throw new Error(`limit must be an integer between 1 and ${MAX_SETTINGS_SEARCH_LIMIT}.`)
      }
      request.limit = raw.limit
    }
    return request
  }

  if (action === 'open') {
    for (const key of Object.keys(raw)) {
      if (!OPEN_KEYS.has(key)) throw new Error(`Unknown settings_open argument "${key}".`)
    }
    const request: Extract<SettingsToolRequest, { action: 'open' }> = { action: 'open' }
    if (raw.key !== undefined) {
      if (typeof raw.key !== 'string' || raw.key.trim().length === 0 || raw.key.length > 120) {
        throw new Error('key must be a non-empty string up to 120 characters.')
      }
      request.key = raw.key.trim()
    }
    if (raw.query !== undefined) {
      if (typeof raw.query !== 'string' || raw.query.length > MAX_SETTINGS_SEARCH_QUERY_CHARS) {
        throw new Error(`query must be a string up to ${MAX_SETTINGS_SEARCH_QUERY_CHARS} characters.`)
      }
      request.query = raw.query
    }
    return request
  }

  throw new Error(`Unknown settings action "${action}". Expected "get", "search", or "open".`)
}

export interface CliModelsReportEntry {
  models: CliModelOption[]
  unverified?: boolean
  note?: string
  error?: string
}

export type CliModelsReport = Record<SessionCli, CliModelsReportEntry>

export interface SettingsToolDeps {
  callerWorkspaceId: string | null
  readSnapshot(): ProjectSettingsInput
  openSettings(query?: string): Promise<void>
  getModels(targetWorkspaceId: string | null): Promise<CliModelsReport>
}

function compactCatalogEntry(entry: SearchableCatalogEntry) {
  return {
    canonicalKey: entry.canonicalKey,
    scope: entry.scope,
    section: entry.section,
    title: entry.title,
    description: entry.description,
    schema: entry.schema,
    risk: entry.risk,
    cliRead: entry.cliRead,
    cliWrite: entry.cliWrite,
    effectNote: entry.effectNote,
    uiSearchQuery: entry.uiSearchQuery,
  }
}

function readWorkspaceLaunchField(launchSettings: WorkspaceDefaults, field: string): unknown {
  if (field === 'permissionPreset' || field === 'defaultResumeMode') return launchSettings[field]
  if (field.startsWith('launch.')) {
    const prop = field.slice('launch.'.length)
    const value = (launchSettings.launch as unknown as Record<string, unknown>)[prop]
    return value === undefined ? null : value
  }
  if (field.startsWith('otherCli.')) {
    const [, cli, prop] = field.split('.')
    const value = (launchSettings.otherCli as Record<string, Record<string, unknown>> | undefined)?.[cli!]?.[prop!]
    return value === undefined ? null : value
  }
  return null
}

function readKeyValue(projected: ProjectedSettingsSnapshot, canonicalKey: string): unknown {
  if (canonicalKey === 'app.launchAtLogin') return projected.launchAtLogin
  if (canonicalKey === 'app.tieredReview') return projected.tieredReview
  if (canonicalKey.startsWith('app.')) {
    const field = canonicalKey.slice('app.'.length) as keyof ProjectedSettingsSnapshot['preferences']
    return Object.hasOwn(projected.preferences, field) ? projected.preferences[field] : undefined
  }
  if (canonicalKey.startsWith('provider.')) {
    const field = canonicalKey.slice('provider.'.length)
    if (field === 'baseUrl') return { configured: projected.provider.baseUrlConfigured }
    return Object.hasOwn(projected.provider, field) ? (projected.provider as Record<string, unknown>)[field] : undefined
  }
  if (canonicalKey.startsWith('workspace.')) {
    const field = canonicalKey.slice('workspace.'.length)
    if (Object.hasOwn(WORKSPACE_FIELD_CATALOG, field)) {
      return {
        desktopDefault: readWorkspaceLaunchField(projected.workspaceDefaults, field),
        workspaces: projected.workspaces.map((ws) => ({
          workspaceId: ws.id,
          workspaceName: ws.name,
          value: readWorkspaceLaunchField(ws.launchSettings, field),
          overridden: ws.overriddenFields.includes(field as WorkspaceField),
        })),
      }
    }
    return projected.workspaces.map((ws) => ({
      workspaceId: ws.id,
      workspaceName: ws.name,
      value: field === 'name'
        ? ws.name
        : field === 'reviewerOverride'
          ? ws.reviewerOverride
          : field === 'reviewerEntries'
            ? (ws.reviewerEntries ?? null)
            : field === 'prVerificationMode'
              ? (ws.prVerificationMode ?? null)
              : field === 'tieredReview'
                ? (ws.tieredReview ?? null)
                : field === 'wslHistoryModel'
                  ? (ws.wslHistoryModel ?? null)
                  : null,
    }))
  }
  return undefined
}

function sliceProjectedSnapshot(projected: ProjectedSettingsSnapshot, scope: SettingsCatalogScope): Record<string, unknown> {
  const base = {
    settingsRevision: projected.settingsRevision,
    settingsReadOnly: projected.settingsReadOnly,
    ...(projected.settingsWarning ? { settingsWarning: projected.settingsWarning } : {}),
    currentWorkspaceId: projected.currentWorkspaceId,
  }
  switch (scope) {
    case 'all':
      return { ...projected }
    case 'global':
      return {
        ...base,
        launchAtLogin: projected.launchAtLogin,
        launchAtLoginAvailable: projected.launchAtLoginAvailable,
        preferences: projected.preferences,
      }
    case 'workspaceDefaults':
      return {
        ...base,
        workspaceDefaults: projected.workspaceDefaults,
      }
    case 'workspace':
      return {
        ...base,
        workspaces: projected.workspaces,
      }
    case 'tieredReview':
      return {
        ...base,
        tieredReview: projected.tieredReview,
        workspaces: projected.workspaces.map((ws) => ({
          id: ws.id,
          name: ws.name,
          isCurrentWorkspace: ws.isCurrentWorkspace,
          isWsl: ws.isWsl,
          ...(ws.tieredReview !== undefined ? { tieredReview: ws.tieredReview } : { inheritsGlobal: true }),
        })),
      }
    case 'provider':
      return {
        ...base,
        provider: projected.provider,
      }
  }
}

export async function executeSettingsTool(request: SettingsToolRequest, deps: SettingsToolDeps): Promise<unknown> {
  if (request.action === 'search') {
    const scope = request.scope ?? 'all'
    const limit = request.limit ?? DEFAULT_SETTINGS_SEARCH_LIMIT
    const matches = searchSettingsCatalog(request.query, {
      scope,
      ...(request.section ? { section: request.section } : {}),
      limit,
    })
    return {
      query: request.query,
      scope,
      total: matches.length,
      matches: matches.map(({ entry, score }) => ({ ...compactCatalogEntry(entry), score })),
    }
  }

  if (request.action === 'open') {
    const resolved = resolveSettingsOpenQuery(request)
    await deps.openSettings(resolved.query || undefined)
    return {
      opened: true,
      ...(resolved.query ? { query: resolved.query } : {}),
      ...(resolved.matchedKey ? { matchedKey: resolved.matchedKey } : {}),
    }
  }

  const snapshot = deps.readSnapshot()
  if (request.workspaceId !== undefined && !snapshot.profiles.some((profile) => profile.id === request.workspaceId)) {
    throw new Error(`Unknown workspaceId "${request.workspaceId}".`)
  }
  const projected = projectSettingsForCli(snapshot, {
    callerWorkspaceId: deps.callerWorkspaceId,
    includeAllWorkspaces: request.includeAllWorkspaces === true,
    ...(request.workspaceId !== undefined ? { workspaceId: request.workspaceId } : {}),
  })
  const scope = request.scope ?? 'all'
  const result: Record<string, unknown> = request.keys
    ? {
        settingsRevision: projected.settingsRevision,
        settingsReadOnly: projected.settingsReadOnly,
        ...(projected.settingsWarning ? { settingsWarning: projected.settingsWarning } : {}),
        currentWorkspaceId: projected.currentWorkspaceId,
        values: Object.fromEntries(
          request.keys.map((key) => {
            if (!findCatalogEntry(key)) throw new Error(`Unknown setting key "${key}".`)
            return [key, readKeyValue(projected, key)]
          }),
        ),
      }
    : sliceProjectedSnapshot(projected, scope)

  if (request.includeCatalog === true) {
    const entries = request.keys
      ? request.keys.map((key) => findCatalogEntry(key)!).filter(Boolean)
      : ALL_CATALOG_ENTRIES.filter((entry) => catalogEntryMatchesScope(entry, scope))
    result.catalog = entries.map(compactCatalogEntry)
  }

  if (request.includeModels === true) {
    const targetWorkspaceId = request.workspaceId ?? deps.callerWorkspaceId
    result.models = await deps.getModels(targetWorkspaceId)
  }

  return result
}

const MCP_NAME_TO_ACTION: Record<SettingsToolName, SettingsToolRequest['action']> = {
  settings_get: 'get',
  settings_search: 'search',
  settings_open: 'open',
}

export function mcpToolToSettingsRequest(name: string, args: Record<string, unknown>): SettingsToolRequest | undefined {
  if (!Object.hasOwn(MCP_NAME_TO_ACTION, name)) return undefined
  const action = MCP_NAME_TO_ACTION[name as SettingsToolName]
  return parseSettingsToolRequest({ ...args, action })
}

export function settingsMcpServer(dispatch: (request: SettingsToolRequest) => Promise<unknown>): McpServer {
  return {
    name: SETTINGS_MCP_SERVER_NAME,
    tools: SETTINGS_MCP_TOOLS,
    call: (name, args) => {
      if (!Object.hasOwn(MCP_NAME_TO_ACTION, name)) return undefined
      let request: SettingsToolRequest
      try {
        request = parseSettingsToolRequest({ ...args, action: MCP_NAME_TO_ACTION[name as SettingsToolName] })
      } catch (error) {
        return Promise.reject(error)
      }
      return dispatch(request).then((output): McpContent[] => [{ type: 'text', text: JSON.stringify(output) }])
    },
  }
}
