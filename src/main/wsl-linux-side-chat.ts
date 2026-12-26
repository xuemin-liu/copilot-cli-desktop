// Runs only under Linux Node inside the chosen distribution, like wsl-linux-session.ts. Nothing here may import Electron.
import { randomUUID } from 'node:crypto'
import { agentCliHelp, buildAgentCliArgs, claudeSessionCwd, codexSessionCwd, storedOtherCliConfig } from './agent-cli.js'
import {
  buildOtherCliLaunchArgs, helpListsFlag, incompatibleOtherCliFields, otherCliModelSelection, withoutUnusableSelection, type PerCliConfig,
} from './agent-cli-settings.js'
import { codexSideChatRootArgs, forkCodexThread } from './codex-side-chat.js'
import { discoverCopilotCapabilities } from './copilot-command.js'
import { isForkSessionId, supportsSessionFork } from './copilot-rpc.js'
import { buildPermissionArgs } from './permission-presets.js'
import { sessionCliLabel } from './session-cli.js'
import { copilotSessionRoot, forkSessionSnapshot, removeStaleForkStaging } from './session-fork.js'
import { checkedSessionLaunchArgs } from './session-launch.js'
import { assertSideChatFlags, CLAUDE_SIDE_CHAT_ARGS, isSideChatOtherCli, sideChatProfile, type SideChatOtherCli } from './side-chat.js'
import type { WorkspaceProfile } from './types.js'
import { copilotFolder, copilotStartedIn } from './wsl-copilot-folder.js'
import { resolveCli } from './wsl-linux-session.js'
import type { LinuxCommand, LinuxSideFork, LinuxSideForkRequest, WslSession } from './wsl-protocol.js'

/** The CLIs name their files by the ID as they spelled it, and Linux file names keep their case. */
function spellings(id: string): string[] {
  return [...new Set([id, id.toLowerCase()])]
}

function missingCli(cli: WslSession['cli']): Error {
  return new Error('Install Linux ' + sessionCliLabel(cli) + ' in this distribution and try again.')
}

/** Copilot with an explicit tool allowlist, or nothing. Never the weaker list of denied tools. */
async function sideCopilot() {
  const resolution = await resolveCli('copilot')
  if ('cli' in resolution || !resolution.version) throw missingCli('copilot')
  const caps = await discoverCopilotCapabilities(resolution)
  if (caps.probeFailed) throw new Error('Linux Copilot CLI did not list its options, so its side chat cannot be restricted. Try again.')
  if (!caps.toolAllowlist) throw new Error('Side chats need tool allowlists (--available-tools). Update Copilot CLI in this distribution.')
  return { resolution, caps }
}

/** The conversation itself, not a sub-agent's log, must have begun here. /cwd may have taken it elsewhere since. */
async function assertCopilotFolder(id: string, cwd: string, canReturn: boolean | undefined, role: string): Promise<void> {
  const root = copilotSessionRoot(process.env)
  if (!await copilotStartedIn(root, id, cwd)) {
    throw new Error(`Could not verify that ${role} ${id} is saved and began in this tab's Linux folder.`)
  }
  if (!canReturn && await copilotFolder(root, id) !== cwd) {
    throw new Error(`${role[0]!.toUpperCase()}${role.slice(1)} ${id} left this folder with /cwd. Update Copilot CLI in this distribution to a version supporting -C.`)
  }
}

/** Whether the CLI stored the conversation, under which spelling. One that ran elsewhere, or cannot be read, throws. */
async function storedHere(cli: SideChatOtherCli, id: string, cwd: string, role: string): Promise<string | null> {
  // Codex writes its own IDs, always in lower case.
  for (const spelling of cli === 'codex' ? [id.toLowerCase()] : spellings(id)) {
    const folder = cli === 'claude' ? await claudeSessionCwd(spelling, process.env, true) : await codexSessionCwd(spelling, process.env, true)
    if (folder === undefined) continue
    if (folder !== cwd) throw new Error(`Could not verify that ${role} ${id} ran in this tab's Linux folder.`)
    return spelling
  }
  return null
}

async function otherCli(cli: SideChatOtherCli) {
  const resolution = await resolveCli(cli)
  if (!('cli' in resolution) || !resolution.version) throw missingCli(cli)
  const help = await agentCliHelp(resolution)
  // Read for every start: the CLI may have changed since the fork.
  assertSideChatFlags(cli, help)
  return { resolution, help }
}

/** The model and effort, then the restrictions. An approval or sandbox setting never gets here. */
async function restrictedArgs(cli: SideChatOtherCli, { resolution, help }: Awaited<ReturnType<typeof otherCli>>, config: PerCliConfig | undefined, cwd: string) {
  const selection = otherCliModelSelection(config)
  const unsupported = incompatibleOtherCliFields(cli, selection, help)
  if (unsupported.length) throw new Error('Check the Linux ' + sessionCliLabel(cli) + ' settings for ' + unsupported.map(f => f.label).join(', ') + '.')
  const configArgs = buildOtherCliLaunchArgs(cli, selection)
  return cli === 'claude' ? [...configArgs, ...CLAUDE_SIDE_CHAT_ARGS] : codexSideChatRootArgs(resolution, configArgs, cwd, process.env)
}

/**
 * Verifies the source in exactly this folder, then copies it. Claude Code forks only as it starts, so it gets the new ID
 * and the verified source instead. The source is only ever read.
 */
export async function linuxSideFork(cwd: string, request: LinuxSideForkRequest, signal: AbortSignal): Promise<LinuxSideFork> {
  const { cli, sourceId, own, title } = request
  if ((cli !== 'copilot' && !isSideChatOtherCli(cli)) || !isForkSessionId(sourceId) || typeof title !== 'string') throw new Error('Invalid Linux side chat request.')
  if (cli === 'copilot') {
    const { resolution, caps } = await sideCopilot()
    if (!supportsSessionFork(resolution.version)) throw new Error('Side chats need Copilot CLI 1.0.82 or newer. Update Copilot CLI in this distribution.')
    const root = copilotSessionRoot(process.env)
    let source = sourceId
    for (const spelling of spellings(sourceId)) if (await copilotStartedIn(root, spelling, cwd)) { source = spelling; break }
    await assertCopilotFolder(source, cwd, caps.changeDirectory, 'conversation')
    await removeStaleForkStaging(process.env)
    const id = await forkSessionSnapshot(resolution, cwd, process.env, source, title, undefined, signal)
    try { await assertCopilotFolder(id, cwd, caps.changeDirectory, 'the copied conversation') } catch (error) {
      throw new Error(`Fork ${id} was saved, but it cannot be opened as a side chat: ${error instanceof Error ? error.message : String(error)}`)
    }
    return { id }
  }

  const label = sessionCliLabel(cli)
  const agent = await otherCli(cli)
  const source = await storedHere(cli, sourceId, cwd, 'conversation')
  if (!source && !(cli === 'claude' && own)) {
    throw new Error(`Linux ${label} has not stored conversation ${sourceId}. Check the ID, or send a prompt in it first.`)
  }
  const launchArgs = await restrictedArgs(cli, agent, request.config, cwd)
  signal.throwIfAborted()
  // Claude Code stores a conversation with its first prompt. Before that, the main tab has nothing to copy.
  if (cli === 'claude') return { id: randomUUID(), ...(source ? { forkFrom: source } : {}) }
  const id = await forkCodexThread(agent.resolution, launchArgs, cwd, process.env, source!, otherCliModelSelection(request.config)?.model)
  let stored: string | null
  try { stored = await storedHere(cli, id, cwd, 'the copied conversation') } catch { stored = null }
  if (!stored) throw new Error(`Codex reported fork ${id}, but Desktop could not verify it in this Linux folder, so no side chat was opened.`)
  return { id }
}

/**
 * The command of a side chat, built from nothing for its first start, a restart and a resume. It carries the
 * restrictions every time and only ever opens the side chat's own conversation. Anything unverified refuses.
 */
export async function linuxSideSession(cwd: string, session: WslSession): Promise<LinuxCommand> {
  const { cli, id, side } = session
  const forkFrom = side?.forkFrom
  if (!side || (cli !== 'copilot' && !isSideChatOtherCli(cli)) || !isForkSessionId(id) || session.automatic || session.imported
    || (forkFrom !== undefined && (cli !== 'claude' || !isForkSessionId(forkFrom)))) throw new Error('Invalid Linux side chat.')
  if (cli === 'copilot') {
    const { resolution, caps } = await sideCopilot()
    await assertCopilotFolder(id, cwd, caps.changeDirectory, 'this side chat\'s conversation')
    const { launch, permissionPreset } = sideChatProfile({ launch: session.launch, permissionPreset: session.preset } as WorkspaceProfile, caps)
    return {
      program: resolution.command, version: resolution.version!, sessionId: id, warning: null,
      args: [...resolution.prefixArgs, '--mouse=on', '--resume=' + id, ...(caps.changeDirectory ? ['-C', cwd] : []),
        ...checkedSessionLaunchArgs(launch, null, false, caps), ...buildPermissionArgs(permissionPreset, cwd, caps), '--mode=interactive'],
    }
  }

  const agent = await otherCli(cli)
  const stored = await storedHere(cli, id, cwd, 'this side chat\'s conversation')
  if (stored && stored !== id) throw new Error('Could not verify the saved Linux side chat.')
  if (!stored) {
    if (cli === 'codex') throw new Error('This Codex side chat is not stored in this Linux folder. Close it and fork a new one.')
    if (session.requireStored) throw new Error('This Claude Code side chat was never used. Close it and fork a new one.')
    if (forkFrom && await storedHere('claude', forkFrom, cwd, 'the source conversation') !== forkFrom) {
      throw new Error('This Claude Code side chat was never used and its source is no longer stored. Close it and fork a new one.')
    }
  }
  // Once stored, it keeps the model and effort it last used, as far as this installation still takes them.
  const selection = otherCliModelSelection(session.config)
  const config = stored ? withoutUnusableSelection(cli, await storedOtherCliConfig(cli, selection, id), agent.help) : selection
  const args = [...agent.resolution.prefixArgs, ...await restrictedArgs(cli, agent, config, cwd), ...buildAgentCliArgs(cli, {
    id, stored: stored !== null, ...(!stored && forkFrom ? { forkFrom } : {}),
    inlineCodex: cli === 'codex' && !!agent.help && helpListsFlag(agent.help, '--no-alt-screen'),
  })]
  return { program: agent.resolution.command, args, version: agent.resolution.version!, sessionId: id, warning: null }
}
