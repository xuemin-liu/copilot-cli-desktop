/**
 * IPC registrations for skills and skill packs.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { randomUUID } from 'node:crypto'
import { snapshotSkills } from './wsl-personal-skills.js'
import { checkDistribution } from './wsl-process.js'
import { wslKey } from './wsl-location.js'
import {
  dialog,
  ipcMain,
} from 'electron'
import { cliSkillsLocations } from './pr-workflow-skills.js'
import { sessionCliLabel } from './session-cli.js'
import { readPackSource } from './skill-packs.js'
import { isPrWorkflowSkillName } from './bundled-skills.js'
import { canCopyWslSkills } from './session-tools-policy.js'
import { sessionWindows } from './main-tool-windows.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import { assertTrustedIpcSender } from './main-paths.js'
import { ownsSessionTerminal } from './main-session-windows.js'
import {
  isScriptedDevLaunch,
  shouldProvisionCliSkills,
} from './main-session-start.js'
import {
  insertBundledSkill,
  packContext,
  packViews,
  skillImports,
} from './main-skills.js'
import {
  wsl,
} from './main.js'
import {
  desktopConfig,
  mainWindow,
  migrationService,
  tabsState,
} from './main-variables.js'

export function registerSkillIpc(): void {
  ipcMain.handle('desktop:copy-wsl-skills', async (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || skillImports.has(tabId)) throw new Error('Choose one active WSL session.')
    const owner = sessionWindows.get(tabId) ?? mainWindow
    const session = managedTabs.get(tabId)?.session
    const profileId = tabsState.tabs.find(tab => tab.id === tabId)?.workspaceProfileId
    const target = desktopConfig.profiles.find(profile => profile.id === profileId)?.wsl
    if (!owner || !session || !profileId || !target || !shouldProvisionCliSkills('copilot')) throw new Error('Open a WSL Copilot session.')
    const check = () => {
      const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
      const current = desktopConfig.profiles.find(profile => profile.id === profileId)?.wsl
      if (!tab || !canCopyWslSkills(tab) || tab.workspaceProfileId !== profileId || tab.wslDistro !== target.name
        || !current || wslKey(current) !== wslKey(target) || current.name !== target.name
        || managedTabs.get(tabId)?.session !== session || !session.acceptsInput
        || !['running', 'approval-needed'].includes(session.status)
        || owner.isDestroyed() || !ownsSessionTerminal(event, tabId) || shuttingDown() || migrationService?.exclusive) {
        throw new Error('Copy skills from a live WSL Copilot session with shell access in this window.')
      }
    }
    check()
    const { skillsDir } = cliSkillsLocations('copilot')
    if (!/^[a-z]:\\/i.test(skillsDir) || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(skillsDir)) throw new Error('Use a local Windows Copilot home.')
    skillImports.add(tabId)
    try {
      const choice = await dialog.showOpenDialog(owner, {
        title: 'Select personal skill folders inside ' + skillsDir, defaultPath: skillsDir,
        properties: ['openDirectory', 'multiSelections', 'dontAddToRecent'],
      })
      if (choice.canceled || !choice.filePaths.length) return null
      check()
      const { skills, bytes, files, listing } = await snapshotSkills(skillsDir, choice.filePaths)
      check()
      const answer = await dialog.showMessageBox(owner, {
        title: 'Copy Windows skills to WSL', type: 'warning', buttons: ['Copy skills', 'Cancel'],
        defaultId: 1, cancelId: 1, noLink: true,
        message: `Copy ${skills.length} personal ${skills.length === 1 ? 'skill' : 'skills'} to Copilot in ${target.name}?`,
        detail: `From ${skillsDir} to the Linux Copilot skills folder in ${target.name}. All workspaces using that Linux home can use these skills.\n\n`
          + 'Only copy trusted files. They may contain private data or executable instructions. Existing skills are skipped. '
          + 'This is a one-time copy. Files stay until manually removed. Bytes and line endings are preserved. Files are non-executable (0600) and Windows commands are unchanged.\n\n'
          + `${files} files, ${bytes} bytes\n${listing}`,
      })
      if (answer.response !== 0) return null
      await checkDistribution(target)
      check()
      const results = await wsl.forProfile(profileId).call({ op: 'import-skills', skills, explicitOnly: isScriptedDevLaunch() }, check)
        .catch(() => null)
      if (!Array.isArray(results) || results.length !== skills.length || results.some(value => !['copied', 'exists', 'failed'].includes(value))) {
        return 'Could not confirm the copy. Check your Linux Copilot skills folder before retrying.'
      }
      const labels = { copied: 'Copied', exists: 'Skipped existing skill', failed: 'Copy failed, check the destination' }
      const summary = results.map((value, i) => labels[value] + ' — ' + skills[i]!.name).join('. ')
      return summary + (results.includes('copied') ? '. Restart the session and verify with copilot skill list in WSL.' : '.')
    } finally {
      skillImports.delete(tabId)
    }
  })

  ipcMain.handle('desktop:skill-packs', async (event, tabId: unknown) => {
    const { owner, scope, list } = packContext(event, tabId)
    const result = await list()
    const key = randomUUID()
    packViews.set(owner, { scope, target: result.target, key })
    return { ...result, key }
  })

  ipcMain.handle('desktop:preview-skill-pack', async (event, id: unknown, key: unknown) => {
    const { owner, view } = packContext(event, id)
    delete view(key).pending
    const { canceled, filePaths } = await dialog.showOpenDialog(owner, {
      title: 'Open a Desktop skill pack', properties: ['openFile'], filters: [{ name: 'Skill pack', extensions: ['json'] }],
    })
    const source = filePaths[0]
    if (canceled || !source) return null
    if (/[\p{Cc}\p{Cf}]/u.test(source)) throw new Error('Invalid skill pack path.')
    view(key)
    const file = await readPackSource(source)
    const preview = { ...file.pack, source, token: randomUUID() }
    view(key).pending = { preview, source: file.source }
    return preview
  })

  ipcMain.handle('desktop:change-skill-pack', async (event, tabId: unknown, action: unknown, token: unknown, key: unknown) => {
    const { owner, scope: { cli, distro }, list, view, local, changeLinux } = packContext(event, tabId)
    const current = view(key)
    const check = () => { view(key) }
    if (typeof token !== 'string' || (action !== 'install' && action !== 'remove' && action !== 'forget')) throw new Error('Invalid skill pack action.')
    const label = sessionCliLabel(cli) + (distro ? ' in ' + distro.name : '')
    const prefix = cli === 'codex' ? '$' : '/'
    const confirm = async (button: string, message: string, detail: string) => {
      check()
      const { response } = await dialog.showMessageBox(owner, {
        type: 'warning', title: 'Desktop skill packs', buttons: ['Cancel', button], defaultId: 0, cancelId: 0,
        message, detail: detail + '\n\n' + current.target,
      })
      check()
      return response === 1
    }
    if (action === 'install') {
      const pending = current.pending
      if (!pending || pending.preview.token !== token) {
        throw new Error('Preview expired. Choose the file again.')
      }
      const pack = pending.preview
      const names = pack.skills.map(skill => prefix + skill.name).join(', ')
      if (!await confirm('Trust and install', 'Install ' + pack.id + ' ' + pack.version + ' for all ' + label + ' projects?',
        'Only install instructions you trust. The agent may use them automatically, even in running sessions. They can influence commands and shadow existing skills or commands.\n\n'
        + names + '\n\nFrom ' + pack.source)) return false
      if (current.pending !== pending) throw new Error('Preview expired. Choose the file again.')
      if (local) await local.install(pack, check)
      else await changeLinux(current.target, { action, source: pending.source }, check)
      if (current.pending === pending) delete current.pending
    } else {
      const result = await list()
      const pack = result.target === current.target && result.packs.find(item => item.token === token)
      if (!pack) throw new Error('Pack changed. Reopen the skill packs list.')
      const forget = action === 'forget'
      if (!await confirm(forget ? 'Forget' : 'Remove', (forget ? 'Forget ' : 'Remove ') + pack.id + ' ' + pack.version + ' for ' + label + '?',
        (forget ? 'Keep all files. Skills will remain active and Desktop will no longer manage them.'
          : 'Remove these skills from all projects for this CLI.') + '\n\n' + pack.names.map(name => prefix + name).join(', '))) return false
      if (local) await local.remove(pack.id, token, forget, check)
      else await changeLinux(current.target, { action, id: pack.id, token }, check)
    }
    return true
  })

  ipcMain.handle('desktop:insert-skill', (event, tabId: unknown, skill: unknown, promptConfirmed: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || !isPrWorkflowSkillName(skill) || (promptConfirmed !== undefined && typeof promptConfirmed !== 'boolean')) {
      throw new Error('Invalid skill insert')
    }
    return insertBundledSkill(event, tabId, skill, { promptConfirmed: promptConfirmed === true })
  })
}
