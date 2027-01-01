// Shared with the creation dialog so it describes the very settings used at dispatch.
import { AUTO_CLI, SESSION_CLIS, sessionCliLabel, type CliChoice, type SessionCli } from './session-cli.js'
import type { WorkspaceProfile } from './types.js'

export function scheduledProfile(profile: WorkspaceProfile, cli: SessionCli): WorkspaceProfile {
  if (cli === 'copilot') {
    const { permissionPreset, launch } = profile
    return {
      ...profile,
      permissionPreset: permissionPreset === 'full-access' || permissionPreset === 'full-auto' ? 'default' : permissionPreset,
      launch: {
        ...launch, worktree: false,
        remoteControl: launch.remoteControl === 'disable' ? 'disable' : 'inherit',
        remoteExport: launch.remoteExport === 'disable' ? 'disable' : 'inherit',
        mode: launch.mode === 'plan' || launch.mode === 'plan-autopilot' ? 'plan' : 'interactive' },
    }
  }
  const config = { ...profile.otherCli?.[cli] }
  if (cli === 'codex') {
    config.approval = 'on-request'
    if (config.sandbox === 'danger-full-access') config.sandbox = 'workspace-write'
  } else if (config.approval !== 'plan' && !(cli === 'claude' && (config.approval === 'manual' || config.approval === 'dontAsk'))) {
    // Claude Code's own default can be Auto, so these two stay: without them it would allow more than the person chose.
    delete config.approval
  }
  return { ...profile, otherCli: { [cli]: config } }
}

/** For Auto, those of every CLI: it can start any of them. */
export function schedulePermissions(profile: WorkspaceProfile, cli: CliChoice): string {
  if (cli === AUTO_CLI) return SESSION_CLIS.map(one => sessionCliLabel(one) + ': ' + schedulePermissions(profile, one)).join('; ')
  const effective = scheduledProfile(profile, cli)
  if (cli === 'copilot') return effective.permissionPreset + ' · ' + effective.launch.mode
  const config = effective.otherCli?.[cli]
  return cli === 'codex' ? 'on-request · ' + (config?.sandbox ?? 'CLI sandbox default') : config?.approval ?? 'CLI default'
}
