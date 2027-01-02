import type { DesktopSessionTab } from './types.js'
import { AGENT_CLI_SETTINGS } from './agent-cli-settings.js'
import { OTHER_CLIS } from './session-cli.js'

export type SessionToolsPolicy = Omit<Partial<Pick<DesktopSessionTab,
  'cli' | 'otherCliConfig' | 'wslDistro' | 'sideChat' | 'remote' | 'tempReviewer' | 'reviewer' | 'sessionPermissionPreset' | 'issueDelivery' | 'userInteractive'>>, 'userInteractive'> & {
  /** Explicit positive launch provenance (default-deny). */
  userInteractive?: boolean | undefined
}

export interface SettingsPolicyInput extends SessionToolsPolicy {
  /** Actual Copilot launch mode (e.g. 'interactive', 'autopilot', 'plan', 'plan-autopilot'). */
  launchMode?: string | null
}

function isCopilotPlanLaunchMode(mode: string | null | undefined): boolean {
  return mode === 'plan' || mode === 'plan-autopilot'
}

/**
 * Default-deny eligibility for Local Desktop settings access.
 * Requires positive `userInteractive === true` launch provenance and excludes automated/delivery,
 * reviewer, remote, side-chat, read-only, and plan-mode launches (including Copilot `plan` / `plan-autopilot`).
 */
export function sessionSettingsAllowed(session: SettingsPolicyInput | undefined): boolean {
  if (!session || session.userInteractive !== true || session.issueDelivery === true) return false
  if (!sessionBrowserAllowed(session)) return false
  if (!session.cli && isCopilotPlanLaunchMode(session.launchMode)) return false
  return true
}

/**
 * Default-deny eligibility for WSL Desktop settings access.
 * Requires positive `userInteractive === true` launch provenance and excludes automated/delivery,
 * automatic WSL PR reviewers, reviewer, remote, side-chat, read-only, and plan-mode launches.
 */
export function wslSettingsAllowed(session: SettingsPolicyInput | undefined): boolean {
  if (!session || session.userInteractive !== true || session.issueDelivery === true) return false
  if (!wslBrowserAllowed(session)) return false
  if (!session.cli && isCopilotPlanLaunchMode(session.launchMode)) return false
  return true
}

/** Copilot-only capabilities, such as skill copying and desktop control. */
export function wslSessionToolsAllowed(session: SessionToolsPolicy | undefined): boolean {
  return Boolean(session?.wslDistro && !session.cli && !session.remote && !session.sideChat && !session.reviewer
    && !session.tempReviewer && !session.otherCliConfig
    && ['default', 'trusted-directory', 'full-auto', 'full-access'].includes(session.sessionPermissionPreset ?? ''))
}

export function canCopyWslSkills(tab: SessionToolsPolicy & Pick<DesktopSessionTab, 'status'>): boolean {
  return wslSessionToolsAllowed(tab) && (tab.status === 'running' || tab.status === 'approval-needed')
}

/** The private Linux relay has its own launch binding. Never enable the host HTTP helpers for WSL. */
export function wslBrowserAllowed(session: SessionToolsPolicy | undefined): boolean {
  if (!session?.cli) return wslSessionToolsAllowed(session)
  if (!session.wslDistro || session.remote || session.sideChat || session.reviewer || session.tempReviewer
    || session.sessionPermissionPreset != null || !OTHER_CLIS.includes(session.cli)) return false
  const config = session.otherCliConfig
  if (config === undefined) return true
  if (!config || typeof config !== 'object' || Array.isArray(config)
    || config.sandbox === 'read-only' || config.approval === 'plan') return false
  return ['approval', 'sandbox'].every(key => config[key] === undefined ||
    AGENT_CLI_SETTINGS[session.cli!].selectors.some(s => s.key === key && s.levels.some(level => level.value === config[key])))
}

/**
 * AI notes on the Git diff, for every CLI. They only change what Desktop stores. Codex reaches them through its session
 * tools alone, because its sandbox blocks the shell helper.
 */
export function wslGitNotesAllowed(session: SessionToolsPolicy | undefined, codexTools: boolean): boolean {
  return wslBrowserAllowed(session) && (session?.cli !== 'codex' || codexTools)
}

export function wslTerminalAllowed(session: SessionToolsPolicy | undefined): boolean {
  return wslBrowserAllowed(session) && (!session?.cli || session.otherCliConfig?.approval === 'allow-all')
}

export function sessionBrowserAllowed(session: SessionToolsPolicy | undefined): boolean {
  if (!session || session.wslDistro || session.remote || session.sideChat || session.reviewer || session.tempReviewer
    || session.sessionPermissionPreset === 'read-only') return false
  if (session.cli === 'codex') return session.otherCliConfig?.sandbox !== 'read-only'
  return session.otherCliConfig?.approval !== 'plan'
}

/** Both desktop backends require a local Copilot process with shell access. */
export function sessionDesktopAllowed(session: SessionToolsPolicy | undefined): boolean {
  return !!session && !session.cli && !session.otherCliConfig && sessionBrowserAllowed(session)
    && ['default', 'trusted-directory', 'full-auto', 'full-access'].includes(session.sessionPermissionPreset ?? '')
}

/** Terminal input is executed by a Desktop-owned shell, outside the harness's native approval flow. */
export function sessionTerminalAllowed(session: SessionToolsPolicy | undefined): boolean {
  return sessionBrowserAllowed(session) && (!session?.cli || session.otherCliConfig?.approval === 'allow-all')
}

const INSTRUCTIONS = 'COPILOT_CUSTOM_INSTRUCTIONS_DIRS'
const TOOL_VARIABLE = /^COPILOT_DESKTOP_(?:BROWSER|TERMINAL|CONTROL|GIT_NOTES|SETTINGS)_/
const GENERATED_INSTRUCTIONS = /(?:^|[\\/])browser-sessions[\\/][0-9a-f-]{36}[\\/]tab-\d+(?:[\\/]process-[^\\/]+)?[\\/]?$/i
const envKey = (key: string): string => process.platform === 'win32' ? key.toUpperCase() : key

/** A Desktop launched from a session shell must not pass that shell's tools to its children. */
export function sessionToolsSpawnEnvironment(environment: NodeJS.ProcessEnv, tools?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...environment }
  const inherited = new Set(Object.entries(process.env).filter(([key]) => envKey(key) === INSTRUCTIONS)
    .flatMap(([, value]) => value?.split(',') ?? []).filter(value => GENERATED_INSTRUCTIONS.test(value)).map(envKey))
  for (const key of Object.keys(env)) {
    if (TOOL_VARIABLE.test(envKey(key))) delete env[key]
    else if (envKey(key) === INSTRUCTIONS && inherited.size && env[key]) {
      const directories = env[key].split(',').filter(directory => !inherited.has(envKey(directory)))
      if (directories.length) env[key] = directories.join(',')
      else delete env[key]
    }
  }
  for (const [key, value] of Object.entries(tools ?? {})) {
    if (TOOL_VARIABLE.test(envKey(key))) env[envKey(key)] = value
  }
  return env
}
