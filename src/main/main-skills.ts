/**
 * Bundled skills, skill packs and Linux plugins.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { wslKey } from './wsl-location.js'
import type {
  BrowserWindow,
  IpcMainInvokeEvent,
} from 'electron'
import { activeWorkspaceProfile } from './desktop-config.js'
import { claudeProjectTrusted } from './agent-cli.js'
import { taskPasteSequence } from './session-task.js'
import { skillPacks } from './skill-packs.js'
import {
  type PackScope,
  samePackScope,
} from './pack-scope.js'
import type { PackChange } from './wsl-protocol.js'
import type { SkillPackPreview } from './skill-pack-format.js'
import {
  bundledSkillProblem,
  bundledSkillsPickerShown,
  type PrWorkflowSkillName,
  type SkillInsertDecision,
  skillInsertDecision,
  type SkillInsertOptions,
} from './bundled-skills.js'
import { sessionDialogMayBeOpen } from './main-meeting-delivery.js'
import {
  sessionWindows,
  writePromptPaste,
} from './main-tool-windows.js'
import {
  automationCloses,
  wsl,
} from './main.js'
import {
  desktopConfig,
  mainWindow,
  migrationService,
  tabsState,
} from './main-variables.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import {
  assertTrustedIpcSender,
  assertTrustedSettingsSender,
} from './main-paths.js'
import { ownsSessionTerminal } from './main-session-windows.js'
import { isScriptedDevLaunch } from './main-session-start.js'
import {
  heldInput,
  inputTransitionPending,
  otherCliInput,
  promptDrafts,
  skillProvisioningFailed,
} from './main-session-names.js'

/**
 * Put a bundled skill's invocation in one session's prompt box, never submitting it. Everything is checked again here, after
 * the only asynchronous read, right before the bytes go to that session's own process.
 */
export async function insertBundledSkill(event: IpcMainInvokeEvent, tabId: string, skill: PrWorkflowSkillName, options: SkillInsertOptions): Promise<SkillInsertDecision> {
  const before = tabsState.tabs.find(candidate => candidate.id === tabId)
  const beforeSession = managedTabs.get(tabId)?.session
  if (!before || !beforeSession) return { ok: false, reason: 'This session is not running. Start or resume it to insert a skill.' }
  // Claude records the folders it trusts: a trusted one shows no trust screen, so the screen check is skipped. A folder not
  // found there may still be trusted (a parent of it, say), so this never refuses by itself.
  let claudeTrusted = false
  if (before.cli === 'claude' && !before.wslDistro) {
    const profilePath = desktopConfig.profiles.find(profile => profile.id === before.workspaceProfileId)?.path
    claudeTrusted = await claudeProjectTrusted([before.sessionCwd, before.launchWorktreePath, profilePath]).catch(() => false)
  }
  const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
  const session = managedTabs.get(tabId)?.session
  if (!tab || !session || session !== beforeSession || tab.lastSessionId !== before.lastSessionId || session.lastSessionId !== tab.lastSessionId) {
    return { ok: false, reason: 'This session changed. Try again.' }
  }
  if (!ownsSessionTerminal(event, tabId)) return { ok: false, reason: 'This session’s terminal is not in this window.' }
  const otherInput = tab.cli ? otherCliInput.get(tabId) : undefined
  if (tab.cli && otherInput?.session !== session) return { ok: false, reason: 'This session is starting. Wait for its prompt.' }
  const draft = tab.cli ? otherInput?.draft : promptDrafts.get(tabId)
  const problem = bundledSkillProblem(tab, skill, process.platform === 'win32')
  if (problem && tab.sessionPermissionPreset !== 'read-only') return { ok: false, reason: problem }
  const decision = skillInsertDecision({
    cli: tab.cli,
    remote: tab.remote,
    sideChat: tab.sideChat === true,
    reviewer: Boolean(tab.tempReviewer || tab.reviewer),
    status: tab.status,
    preset: tab.sessionPermissionPreset,
    provisioningFailed: !tab.wslDistro && skillProvisioningFailed.has(tab.cli ?? 'copilot'),
    transitionPending: inputTransitionPending(tabId),
    typing: heldInput.has(tabId),
    dialog: !tab.cli && sessionDialogMayBeOpen(tabId),
    picker: !tab.cli && draft?.beforeFirstEnter === true,
    trustScreen: Boolean(tab.cli && !claudeTrusted && otherInput?.trust.blocked()),
    // Its prompt not confirmed by the person: it may still be loading, where the keys are dropped. Asked once per process.
    startupUnconfirmed: Boolean(tab.cli && !otherInput?.trust.startupConfirmed),
    // Another CLI's panels (`/skills`, `/codesearch x`) take typed keys; its screens are not read, so a command counts until Esc.
    panel: Boolean(tab.cli && draft?.panelMayBeOpen),
    // No record of the prompt box (it was never set up) is treated as possibly holding text.
    draft: !draft || !draft.empty,
  }, skill, options)
  if (!decision.ok) return decision
  // The person saw the prompt showing: the guesses that it might not be are dropped.
  if (options.promptConfirmed && otherInput) {
    otherInput.trust.promptConfirmed()
    otherInput.draft.promptConfirmed()
  }
  const data = session.bracketedPaste ? taskPasteSequence(decision.text) : decision.text
  if (tab.wslDistro && !tab.cli) writePromptPaste(tabId, session, data)
  else {
    automationCloses.input(tabId)
    draft?.note(data, Date.now(), false)
    session.write(data)
  }
  return decision
}

// Only a native picker and confirmation can authorize copying Windows files to a distribution.
export const skillImports = new Set<string>()

// Keep one exact preview per window. A renderer can request a picker, never supply a path or file contents.
export const packViews = new WeakMap<BrowserWindow, {
  scope: PackScope; target: string; key: string
  pending?: { preview: SkillPackPreview; source: string }
}>()

export function packContext(event: IpcMainInvokeEvent, tabId: unknown) {
  assertTrustedIpcSender(event)
  if (typeof tabId !== 'string') throw new Error('Invalid session.')
  const owner = sessionWindows.get(tabId) ?? mainWindow
  function readScope(): PackScope {
    const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
    if (!tab || !bundledSkillsPickerShown(tab)) throw new Error('Open skill packs from a project session.')
    const profileId = tab.workspaceProfileId
    const distro = desktopConfig.profiles.find(profile => profile.id === profileId)?.wsl
    const session = managedTabs.get(tab.id)?.session
    if (distro?.name !== tab.wslDistro || (distro && !session)) throw new Error('Reopen the Linux session.')
    return { tabId: tab.id, cli: tab.cli ?? 'copilot', profileId, distro: distro && { ...distro }, session }
  }
  const scope = readScope()
  const { cli, distro, profileId } = scope
  const check = () => {
    if (shuttingDown() || !owner || owner.isDestroyed() || !ownsSessionTerminal(event, tabId)
      || migrationService?.exclusive || !samePackScope(scope, readScope())) {
      throw new Error('Session changed. Reopen skill packs in this window.')
    }
  }
  check()
  if (!owner) throw new Error('Session window closed.')
  const local = distro ? null : skillPacks(cli)
  const list = async () => {
    const result = local ? await local.list()
      : await wsl.forProfile(profileId).call({ op: 'packs', cli, explicitOnly: isScriptedDevLaunch() }, check)
    check()
    if (typeof result.target !== 'string' || !result.target || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(result.target)) throw new Error('Invalid skills directory.')
    return result
  }
  const view = (key: unknown) => {
    check()
    const current = packViews.get(owner)
    if (!current || current.key !== key || !samePackScope(scope, current.scope) || (local && local.target !== current.target)) {
      throw new Error('Installation changed. Reopen skill packs.')
    }
    return current
  }
  const changeLinux = (target: string, change: PackChange, beforeSend: () => void) =>
    wsl.forProfile(profileId).call({ op: 'change-pack', cli, explicitOnly: isScriptedDevLaunch(), target, change }, beforeSend)
  return { owner, scope, list, view, local, changeLinux }
}

export function linuxPluginContext(event: IpcMainInvokeEvent, id: unknown, key: unknown) {
  assertTrustedSettingsSender(event)
  const profile = activeWorkspaceProfile(desktopConfig)
  if (!profile?.wsl || profile.id !== id || wslKey(profile.wsl) !== key) throw new Error('Reopen Settings for the active WSL workspace.')
  const name = profile.wsl.name
  const check = () => {
    assertTrustedSettingsSender(event)
    const current = activeWorkspaceProfile(desktopConfig)
    if (shuttingDown() || !current?.wsl || current.id !== id || current.wsl.name !== name || wslKey(current.wsl) !== key) {
      throw new Error('Workspace changed. Reopen Settings.')
    }
  }
  check()
  return { check, name, client: () => wsl.forProfile(profile.id), explicitOnly: isScriptedDevLaunch() }
}
