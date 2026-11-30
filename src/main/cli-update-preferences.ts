import type { OtherCli } from './session-cli.js'

export interface CliUpdatePreferences {
  allowClaudeAutoUpdate: boolean
  allowAntigravityAutoUpdate: boolean
  autoUpdateCodex: boolean
}

const NATIVE_UPDATE_OPTOUT = {
  claude: ['DISABLE_AUTOUPDATER', '1'],
  antigravity: ['AGY_CLI_DISABLE_AUTO_UPDATE', 'true'],
} as const

type NativeUpdater = keyof typeof NATIVE_UPDATE_OPTOUT

export function withNativeCliUpdatePreference(cli: OtherCli, preferences: CliUpdatePreferences, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  if (cli === 'codex' || (cli === 'claude' ? preferences.allowClaudeAutoUpdate : preferences.allowAntigravityAutoUpdate)) return env
  const [name, value] = NATIVE_UPDATE_OPTOUT[cli]
  const next = Object.fromEntries(Object.entries(env).filter(([key]) => key.toUpperCase() !== name))
  next[name] = value
  return next
}

export function nativeCliUpdatesDisabledByEnvironment(env: NodeJS.ProcessEnv): NativeUpdater[] {
  const enabled = (name: string): boolean => Object.entries(env).some(([key, value]) => (
    (process.platform === 'win32' ? key.toUpperCase() : key) === name && /^(?:1|true|yes|on)$/i.test(value ?? '')
  ))
  return [
    ...(enabled(NATIVE_UPDATE_OPTOUT.claude[0]) || enabled('DISABLE_UPDATES') || enabled('CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC') ? ['claude' as const] : []),
    ...(enabled(NATIVE_UPDATE_OPTOUT.antigravity[0]) ? ['antigravity' as const] : []),
  ]
}
