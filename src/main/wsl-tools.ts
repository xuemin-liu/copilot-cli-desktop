import { OTHER_CLI_UPDATES, SESSION_CLIS, type SessionCli } from './session-cli.js'
import { validLinuxRoot } from './wsl-location.js'

export const MAX_WSL_TOOL_DIRS = 8
export const WSL_DEFAULT_PATH = '~/.local/bin:/usr/local/bin:/usr/bin:/bin'

export class WslToolDirectoryError extends Error {
  constructor(readonly directory: string) {
    super(`Linux tool directory “${directory}” is missing, inaccessible or outside Linux storage. Change or reset it in Add workspace → WSL → Linux tools.`)
  }
}

/** A PATH entry crosses wsl.exe as a single argument. Never expand shell syntax or accept another PATH separator. */
export function wslToolDirectories(input: unknown): readonly string[] {
  if (!Array.isArray(input) || input.length > MAX_WSL_TOOL_DIRS || [...input].some(path =>
    !validLinuxRoot(path) || path === '/' || /[:"\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) || /^\/mnt\/[a-z](?:\/|$)/i.test(path))
    || input.join(':').length > 4096 || new Set(input).size !== input.length) {
    throw new Error(`Enter up to ${MAX_WSL_TOOL_DIRS} different absolute Linux bin directories (4096 characters total). Omit quotes, colons, trailing slashes and Windows drives.`)
  }
  return Object.freeze([...input] as string[])
}

export interface WslToolPreferences {
  active: readonly string[]
  saved: readonly string[]
  problem?: string
}

export const WSL_TOOLS = ['node', 'git', ...SESSION_CLIS] as const
export interface WslToolInfo {
  tool: typeof WSL_TOOLS[number]
  path: string | null
  version: string | null
  notes: string[]
}

export interface WslCliCheck {
  version: string | null
  checking: boolean
}

/** Only show a version, never an arbitrary first line from a failed --version command. */
export function wslToolVersion(value: unknown): string | null {
  return typeof value === 'string' && /^v?\d{1,6}\.\d{1,6}\.\d{1,6}(?:[-+][\w.-]{1,64})?$/.test(value) ? value : null
}

export function checkWslToolReport(report: WslToolInfo[]): WslToolInfo[] {
  if (!Array.isArray(report) || report.length !== WSL_TOOLS.length) throw new Error('Invalid Linux tool response.')
  return Array.from(report, (row, i) => {
    const safe = (value: unknown) => typeof value === 'string' && value.length <= 4352 && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)
    if (row?.tool !== WSL_TOOLS[i] || (row.path !== null && (!validLinuxRoot(row.path) || !safe(row.path)))
      || (row.version !== null && !wslToolVersion(row.version))
      || !Array.isArray(row.notes) || row.notes.length > 10 || ![...row.notes].every(safe)) {
      throw new Error('Invalid Linux tool response.')
    }
    return { tool: row.tool, path: row.path, version: row.version, notes: row.notes }
  })
}

export const WSL_UPDATE_HELP: Record<SessionCli, string> = {
  copilot: 'Update the Linux Copilot installation with its package manager. For npm, run npm install -g @github/copilot@latest.',
  claude: `Run ${OTHER_CLI_UPDATES.claude.command} in Linux, or update Claude Code with the package manager you used to install it.`,
  codex: 'Update the Linux Codex installation with its package manager. For npm, run npm install -g @openai/codex@latest.',
  antigravity: `Run ${OTHER_CLI_UPDATES.antigravity.command} in Linux, or update Antigravity with its Linux installer.`,
}
