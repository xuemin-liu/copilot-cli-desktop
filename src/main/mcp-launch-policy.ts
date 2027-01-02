import { otherCliModelSelection } from './agent-cli-settings.js'
import type { CopilotCapabilities } from './copilot-command.js'
import { isLocalFilesystemPath } from './external-targets.js'
import { hostPath, samePath } from './host-path.js'
import { LaunchRefusal, type LaunchRequest } from './mcp-session-launch.js'
import type { SessionCli } from './session-cli.js'
import { sideChatProfile } from './side-chat.js'
import type { WorkspaceProfile } from './types.js'

export type LocalProject = WorkspaceProfile & { path: string }

/** Match only saved projects. Never probe a caller-supplied folder or infer which duplicate name was intended. */
export function requestedProject(profiles: WorkspaceProfile[], workspace: string): LocalProject {
  const absolute = hostPath.isAbsolute(workspace)
  const matches = profiles.filter(item => absolute
    ? !item.wsl && isLocalFilesystemPath(workspace) && samePath(item.path, workspace)
    : item.name === workspace)
  const project = matches[0]
  if (matches.length !== 1 || !project || project.general || project.wsl || !hostPath.isAbsolute(project.path) || !isLocalFilesystemPath(project.path))
    throw new LaunchRefusal('Choose one uniquely named, registered local project or its absolute path. WSL and general workspaces are unsupported.')
  return project
}

export function launchProfile(project: LocalProject, cli: SessionCli, capabilities: CopilotCapabilities): LocalProject {
  if (cli === 'copilot') {
    if (!capabilities.toolAllowlist || capabilities.probeFailed || !capabilities.supportedOptions.includes('--interactive'))
      throw new LaunchRefusal('Copilot needs explicit tool allowlists and interactive prompt support.')
    return sideChatProfile(project, capabilities)
  }
  const mode = cli === 'codex' ? { approval: 'on-request', sandbox: 'read-only' } : { approval: 'plan' }
  return {
    ...project,
    otherCli: { [cli]: { ...otherCliModelSelection(project.otherCli?.[cli]), ...mode } },
  }
}

export function launchSettings(profile: WorkspaceProfile, request: LaunchRequest) {
  return JSON.stringify([profile.id, profile.path, profile.name, request.cli === 'copilot' ? profile.launch : profile.otherCli?.[request.cli]])
}
