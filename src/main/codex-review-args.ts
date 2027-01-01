import { helpListsFlag } from './agent-cli-settings.js'

/** Both review runners probe exec itself. Older CLIs need the equivalent config and feature switches. */
export function codexReadOnlyReviewArgs(help: string): string[] {
  return [
    '--ignore-user-config', '--sandbox', 'read-only', '-c', 'approval_policy="never"',
    ...(helpListsFlag(help, '--web-search') ? ['--web-search', 'disabled'] : ['-c', 'web_search="disabled"']),
    '-c', 'mcp_servers={}', '--disable', 'shell_tool', '--disable', 'plugins',
    ...(helpListsFlag(help, '--no-subagents') ? ['--no-subagents'] : ['--disable', 'multi_agent']),
  ]
}
