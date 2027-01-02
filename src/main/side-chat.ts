import type { CopilotCapabilities } from './copilot-command.js'
import { helpListsFlag } from './agent-cli-settings.js'
import { sessionCliLabel, type OtherCli } from './session-cli.js'
import type { WorkspaceProfile } from './types.js'

/** A side discussion must never inherit an autopilot or full-access profile,
 * including on restart and app relaunch. This is a model-tool restriction,
 * not an OS sandbox: both processes still share the workspace filesystem.
 */
export function sideChatProfile<T extends WorkspaceProfile>(profile: T, capabilities: CopilotCapabilities): T {
  if (!capabilities.toolAllowlist) throw new Error('Side chat requires Copilot CLI tool allowlists. Update Copilot CLI from Settings.')
  return {
    ...profile,
    permissionPreset: 'read-only',
    launch: {
      ...profile.launch,
      mode: 'interactive',
      agent: '',
      worktree: false,
      maxAutopilotContinues: null,
      // Current Copilot CLIs dropped these switches: remote control is `/remote` in the session, and export the person's own
      // setting. Passing them there stops the launch. The tool allowlist, which does the restricting, never depends on them.
      remoteControl: capabilities.supportedOptions.includes('--no-remote') ? 'disable' : 'inherit',
      remoteExport: capabilities.supportedOptions.includes('--no-remote-export') ? 'disable' : 'inherit',
    },
  }
}

export const SIDE_CHAT_PERMISSION_WARNING = 'Read/search tools only; shared workspace, not an OS sandbox. Local CLI hooks and manually entered commands are not isolated.'

/**
 * The other CLIs a side chat can fork. Each has a fork that copies a stored conversation and launch flags that keep the
 * fork from changing anything. Antigravity forks into an ordinary tab because its CLI lacks these restrictions.
 */
export const SIDE_CHAT_OTHER_CLIS = ['claude', 'codex'] as const
export type SideChatOtherCli = typeof SIDE_CHAT_OTHER_CLIS[number]

export function isSideChatOtherCli(cli: unknown): cli is SideChatOtherCli {
  return SIDE_CHAT_OTHER_CLIS.some((candidate) => candidate === cli)
}

/** What a side chat of another CLI is limited to, and what it is not. Shown on its badge and in the fork dialog. */
export function otherCliSideChatWarning(cli: SideChatOtherCli): string {
  return cli === 'claude'
    ? 'Read, Grep and Glob only; no MCP servers. Hooks and commands you type are not limited.'
    : 'Read-only sandbox; approval requests refused; MCP servers, plugins, apps and hooks off. Commands you type are not limited.'
}

/** The short name of what a side chat may do: Codex runs commands, in a sandbox that cannot write. */
export function sideChatBadge(tab: { cli?: OtherCli | undefined }): string {
  return tab.cli === 'codex' ? 'Read-only sandbox' : 'Read/search only'
}

/**
 * Claude Code: only the built-in tools that read and search, and no MCP server at all (no `--mcp-config` is given, so
 * `--strict-mcp-config` leaves none, the desktop's meeting tools included).
 */
export const CLAUDE_SIDE_CHAT_ARGS: readonly string[] = ['--tools', 'Read,Grep,Glob', '--strict-mcp-config']

/**
 * Codex, before its MCP servers are turned off one by one: the read-only sandbox, approval requests refused rather than
 * asked, plugins and apps (which bring their own MCP servers) off, and lifecycle hooks off, since a hook command runs
 * outside the sandbox. `--no-daemon` keeps those switches to this process: through the shared background server Codex
 * would first ask to restart it with them, for every client.
 */
export const CODEX_EXTENSIONS_OFF = ['--disable', 'plugins', '--disable', 'apps', '--disable', 'hooks'] as const
export const CODEX_SIDE_CHAT_ARGS: readonly string[] = [
  '--no-daemon', '--sandbox', 'read-only', '--ask-for-approval', 'never', ...CODEX_EXTENSIONS_OFF,
]

/**
 * MCP servers the Codex terminal adds by itself, which `codex mcp list` does not show unless configured: `codex_tui`
 * gives the model tools that start other threads and create worktrees, outside the read-only sandbox. An entry of the
 * same name, turned off, replaces it; written as two dotted overrides so no quote has to survive a command line.
 */
export const CODEX_BUILT_IN_MCP_SERVERS: readonly string[] = ['codex_tui']

export function codexBuiltInMcpOffArgs(): string[] {
  return CODEX_BUILT_IN_MCP_SERVERS.flatMap((name) => ['-c', `mcp_servers.${name}.command=copilot-desktop-disabled`, '-c', `mcp_servers.${name}.enabled=false`])
}

/** The flags each CLI's `--help` must list for its side chat: the restrictions above and the fork or resume. */
const REQUIRED_FLAGS: Record<SideChatOtherCli, readonly string[]> = {
  claude: ['--tools', '--strict-mcp-config', '--resume', '--fork-session', '--session-id'],
  codex: ['--no-daemon', '--sandbox', '--ask-for-approval', '--disable', 'app-server', 'resume', 'mcp'],
}

/** Refuses when the installed CLI's help does not list every flag its side chat needs. */
export function assertSideChatFlags(cli: SideChatOtherCli, help: string | null): void {
  const missing = help === null ? REQUIRED_FLAGS[cli] : REQUIRED_FLAGS[cli].filter((flag) => !helpListsFlag(help, flag))
  if (missing.length > 0) {
    throw new Error(`Update ${sessionCliLabel(cli)} to use side chats: this installation does not list ${missing.join(', ')}.`)
  }
}

const MCP_SERVER_NAME = /^[A-Za-z0-9_-]{1,128}$/

/** The `-c` overrides that turn off each named Codex MCP server. A name that cannot be written in a dotted path refuses. */
export function codexMcpOffArgs(names: readonly string[]): string[] {
  return names.flatMap((name) => {
    if (!MCP_SERVER_NAME.test(name)) throw new Error(`Codex MCP server "${name.slice(0, 80)}" cannot be turned off for a side chat, so it was not opened.`)
    return ['-c', `mcp_servers.${name}.enabled=false`]
  })
}

/** The servers in `codex mcp list --json` output, with whether each is on. Anything unreadable throws. */
export function parseCodexMcpList(output: string): Array<{ name: string; enabled: boolean }> {
  const parsed: unknown = JSON.parse(output)
  if (!Array.isArray(parsed)) throw new Error('Codex did not list its MCP servers')
  return parsed.map((entry) => {
    const server = entry as { name?: unknown; enabled?: unknown }
    if (typeof server?.name !== 'string' || typeof server.enabled !== 'boolean') throw new Error('Codex listed an MCP server it did not describe')
    return { name: server.name, enabled: server.enabled }
  })
}

/**
 * Refuses unless every listed server is off, and each built-in one is listed (so its replacement took): the side chat
 * must have no MCP server it can call.
 */
export function assertCodexMcpOff(servers: ReadonlyArray<{ name: string; enabled: boolean }>): void {
  const on = [
    ...servers.filter((server) => server.enabled).map((server) => server.name.slice(0, 80)),
    ...CODEX_BUILT_IN_MCP_SERVERS.filter((name) => !servers.some((server) => server.name === name)),
  ]
  if (on.length > 0) throw new Error(`Codex MCP server${on.length === 1 ? '' : 's'} ${on.join(', ')} stayed on, so the side chat was not opened.`)
}
