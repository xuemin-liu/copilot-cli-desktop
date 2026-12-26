import { otherCliReasoningEfforts } from './agent-cli-settings.js'
import { isForkSessionId } from './copilot-rpc.js'
import { CLAUDE_SIDE_CHAT_ARGS, CODEX_BUILT_IN_MCP_SERVERS, CODEX_SIDE_CHAT_ARGS, codexBuiltInMcpOffArgs, isSideChatOtherCli } from './side-chat.js'
import type { LinuxCommand, WslSession } from './wsl-protocol.js'

const COPILOT_TOOLS = '--available-tools=view,glob,grep,ask_user'

/** Reads a command from its start. Whatever is left over at the end was not expected. */
class Args {
  private at = 0
  constructor(private readonly args: readonly string[]) {}

  take(...expected: readonly string[]): boolean {
    if (!expected.every((arg, i) => this.args[this.at + i] === arg)) return false
    this.at += expected.length
    return true
  }

  /** `flag` with a value that passes `valid`. */
  takeValue(flag: string, valid: (value: string) => boolean): boolean {
    const value = this.args[this.at + 1]
    if (this.args[this.at] !== flag || value === undefined || !valid(value)) return false
    this.at += 2
    return true
  }

  takeMatch(pattern: RegExp): string | null {
    const match = pattern.exec(this.args[this.at] ?? '')
    if (match) this.at++
    return match ? match[1] ?? match[0] : null
  }

  get done(): boolean { return this.at === this.args.length }
}

const model = (value: string): boolean => value.length > 0 && value.length <= 200 && !value.startsWith('-')

function copilot(args: Args, program: string, id: string, root: string): boolean {
  // Copilot run through GitHub CLI: `gh copilot -- …`. Only then do these two words come first.
  if (/\/gh$/.test(program) && !args.take('copilot', '--')) return false
  const seen = new Set<string>()
  // An option already seen is not read again, so a repeated one is left over and refuses the command.
  const once = (name: string, read: () => boolean): boolean => !seen.has(name) && read() && !!seen.add(name)
  while (!args.done) {
    if (once('mouse', () => args.take('--mouse=on')) || once('resume', () => args.take('--resume=' + id)) || once('folder', () => args.take('-C', root))
      || once('tools', () => args.take(COPILOT_TOOLS)) || once('mode', () => args.take('--mode=interactive'))
      || once('remote', () => args.take('--no-remote')) || once('export', () => args.take('--no-remote-export'))
      || once('context', () => args.take('--context', 'long_context'))
      || once('credits', () => args.takeValue('--max-ai-credits', value => /^[1-9]\d{0,5}$/.test(value)))
      || once('reader', () => args.take('--screen-reader'))) continue
    return false
  }
  return seen.has('resume') && seen.has('tools') && seen.has('mode')
}

function codex(args: Args, id: string): boolean {
  args.takeValue('--model', model)
  args.takeValue('--config', value => otherCliReasoningEfforts('codex').some(level => value === `model_reasoning_effort="${level}"`))
  if (!args.take(...CODEX_SIDE_CHAT_ARGS, ...codexBuiltInMcpOffArgs())) return false
  const servers = new Set<string>(CODEX_BUILT_IN_MCP_SERVERS)
  while (args.take('-c')) {
    const server = args.takeMatch(/^mcp_servers\.([A-Za-z0-9_-]{1,128})\.enabled=false$/)
    if (!server || servers.has(server)) return false
    servers.add(server)
  }
  args.take('--no-alt-screen')
  return args.take('resume', id)
}

function claude(args: Args, id: string, forkFrom: string | undefined, mustBeStored: boolean): boolean {
  args.takeValue('--model', model)
  args.takeValue('--effort', value => otherCliReasoningEfforts('claude').includes(value))
  if (!args.take(...CLAUDE_SIDE_CHAT_ARGS)) return false
  // The fork form starts with `--resume` too, so it is read first.
  if (!mustBeStored && forkFrom !== undefined && args.take('--resume', forkFrom, '--fork-session', '--session-id', id)) return true
  if (args.take('--resume', id)) return true
  return !mustBeStored && forkFrom === undefined && args.take('--session-id', id)
}

/**
 * Desktop's own check of a side chat's command, before any process starts. Every word must be one a restricted side chat
 * of this CLI uses, and it must open this side chat's conversation and no other. Linux built the command: a mistake there,
 * or a newer option nobody considered here, refuses instead of starting with more access.
 */
export function assertWslSideChatCommand(session: WslSession, command: Pick<LinuxCommand, 'program' | 'args' | 'sessionId'>, root: string): void {
  const { cli, id, side } = session
  const args = new Args(command.args)
  const ok = !!side && isForkSessionId(id) && command.sessionId === id && (cli === 'copilot' ? copilot(args, command.program, id, root)
    : cli === 'codex' ? codex(args, id)
    : isSideChatOtherCli(cli) && claude(args, id, side.forkFrom, session.requireStored === true)) && args.done
  if (!ok) throw new Error('Desktop could not verify the read-only restrictions of this Linux side chat, so it was not started.')
}
