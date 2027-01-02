/**
 * IPC registrations for session transfers and unsent input.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { requireEnabledCli } from './main-cli-policy.js'
import { wslLaunchIds } from './wsl-session.js'
import { checkDistribution } from './wsl-process.js'
import {
  importTransfer,
  writeTransfer,
} from './session-transfer-file.js'
import {
  type TransferDestination,
  transferPrompt,
  validateTransfer,
} from './session-transfer-format.js'
import {
  dialog,
  ipcMain,
} from 'electron'
import type { CollectionAction } from './session-collections.js'
import type { PtySession } from './pty-session.js'
import { SESSION_CLIS } from './session-cli.js'
import { normalizeCatalogId } from './desktop-session-catalog.js'
import { newSessionOptions } from './session-name.js'
import { savedWslWorktree } from './wsl-worktree-workspace.js'
import { taskPasteSequence } from './session-task.js'
import { TrustScreenTracker } from './bundled-skills.js'
import type { SessionWorktreeInfo } from './types.js'
import { writePromptPaste } from './main-tool-windows.js'
import {
  editSessionCollection,
  previewSessionTransfer,
} from './main-session-catalog.js'
import { switchRecipients } from './main-agent-switch.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import { assertTrustedIpcSender } from './main-paths.js'
import {
  syncTabState,
  unsentInputs,
} from './main-session-windows.js'
import {
  confirmWslWorktree,
  createSessionTab,
  holdStartingWorkspace,
} from './main-session-start.js'
import {
  dialogChoices,
  withSessionChoices,
} from './main-attachments.js'
import {
  checkTransferWorktree,
  transferDigest,
  transferFilters,
  transferProfile,
  transferRecipient,
  transferWindow,
} from './main-session-transfer.js'
import {
  broadcastState,
  wsl,
} from './main.js'
import {
  mainWindow,
} from './main-variables.js'
import { wslWorktreeSession } from './main-session-spawn.js'
import { transferGrants } from './main-session-reopen.js'

export function registerSessionTransferIpc(): void {
  ipcMain.handle('desktop:start-session-transfer', async (event, profileId: unknown, cli: unknown, value: unknown, target?: TransferDestination) => {
    transferWindow(event)
    if (typeof profileId !== 'string' || !SESSION_CLIS.some(choice => choice === cli) || !target) throw new Error('Choose a workspace and CLI for the transfer.')
    const choices = newSessionOptions({ cli, worktree: false })
    const kind = choices.cli ?? 'copilot'
    const digest = transferDigest(transferPrompt(value))
    const grants = transferGrants
    const { settings, worktree: selection } = target
    const check = () => {
      requireEnabledCli(kind)
      transferWindow(event)
      if (grants !== transferGrants) throw new Error('The transfer was cancelled.')
      return transferProfile(profileId, kind, settings)
    }
    const profile = check()
    const chosen = profile.wsl ? savedWslWorktree(selection, profile.wsl.root) : null
    if (selection !== null && !chosen && !(profile.wsl && selection === 'new')) throw new Error('Choose a valid destination folder.')
    let worktree: SessionWorktreeInfo | null = null
    const checkTransfer = async (cwd: string) => {
      const current = check()
      if (!current.wsl || cwd !== (worktree?.path ?? current.wsl.root)) throw new Error('The destination folder changed.')
      await checkDistribution(current.wsl)
      if (worktree) checkTransferWorktree(worktree, await confirmWslWorktree(check(), worktree.path))
      check()
    }
    let createdId: string | undefined
    const onCreated = (id: string, session: PtySession) => {
      createdId = id
      // Like a switch, the new tab can redraw private imported text into the terminal log.
      switchRecipients.add(id)
      const launchId = wslLaunchIds.get(session)
      if (launchId) session.once('submit-input', () => grants.delete(session))
      grants.set(session, {
        digest, sessionId: session.lastSessionId, trust: choices.cli ? null : new TrustScreenTracker(),
        ...(launchId ? { linux: { profileId, settings, worktree, cli: kind, launchId } } : {}),
      })
    }
    const options = { ...dialogChoices(choices), ...(profile.wsl ? { checkTransfer } : {}) }
    if (profile.wsl && selection !== null) {
      // Check for missing tools before creating a checkout and keep that search path through launch.
      const release = holdStartingWorkspace(profileId)
      try {
        await checkDistribution(profile.wsl)
        const installed = await wsl.forProfile(check().id).call({ op: 'clis' })
        if (!installed.some(entry => entry.cli === kind && entry.error === null)) throw new Error('Install the selected CLI in this WSL distribution first.')
        await checkDistribution(profile.wsl)
        await wslWorktreeSession(check(), null, chosen ? { path: chosen.path } : { purpose: 'session' }, {
          check, derive: current => current, onCreated,
          options(confirmed) {
            if (chosen) checkTransferWorktree(chosen, confirmed)
            worktree = confirmed
            return { ...options, userInteractive: true }
          },
        })
      } finally { release() }
    } else {
      await createSessionTab(withSessionChoices(profile, choices), 'new', null, [], null, null, { ...options, userInteractive: true }, null, null, onCreated)
    }
    check()
    if (!createdId || !managedTabs.has(createdId)) throw new Error('The new session is no longer open.')
    return createdId
  })
  ipcMain.handle('desktop:unsent-input', (event, tabId: unknown): string => {
    assertTrustedIpcSender(event)
    return (typeof tabId === 'string' && unsentInputs.get(tabId)?.text) || ''
  })
  ipcMain.handle('desktop:dismiss-unsent-input', (event, tabId: unknown, revision: unknown): void => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || unsentInputs.get(tabId)?.revision !== revision) return
    unsentInputs.delete(tabId)
    syncTabState()
    broadcastState()
  })
  ipcMain.handle('desktop:dismiss-session-transfer', (event, tabId: unknown) => {
    transferWindow(event)
    const session = typeof tabId === 'string' && managedTabs.get(tabId)?.session
    if (session) transferGrants.delete(session)
  })

  ipcMain.handle('desktop:paste-session-transfer', async (event, tabId: unknown, value: unknown, promptConfirmed: unknown) => {
    transferWindow(event)
    if (typeof tabId !== 'string' || promptConfirmed !== true) throw new Error('Confirm the empty CLI prompt before pasting.')
    const prompt = transferPrompt(value)
    const digest = transferDigest(prompt)
    const { session, grant, draft, revision, id } = transferRecipient(event, tabId, digest)
    const target = grant.linux
    if (target) {
      const { profileId, cli, settings, worktree, launchId } = target
      const profile = transferProfile(profileId, cli, settings)
      if (!profile.wsl) throw new Error('The destination workspace changed.')
      await checkDistribution(profile.wsl)
      if (worktree) checkTransferWorktree(worktree, await confirmWslWorktree(profile, worktree.path))
      transferProfile(profileId, cli, settings)
      const client = wsl.forSession(profileId, worktree?.path)
      const valid = await client.call({ op: 'transfer-ready', cli, id, launchId,
        ...(worktree ? { linked: { project: profile.wsl.root, branch: worktree.branch } } : {}) })
      const current = transferRecipient(event, tabId, digest)
      if (valid !== true || current.session !== session || current.id !== id || current.grant !== grant || current.draft !== draft || current.revision !== revision) {
        throw new Error('Could not verify the empty Linux conversation. Check the destination before pasting manually.')
      }
    }
    // A validated transfer can exceed the usual task limit. Paste it intact, without Enter.
    transferGrants.delete(session)
    writePromptPaste(tabId, session, taskPasteSequence(prompt, prompt.length))
  })

  ipcMain.handle('desktop:preview-session-transfer', async (event, rawId: unknown) => {
    transferWindow(event)
    const id = normalizeCatalogId(rawId)
    if (!id) throw new Error('Invalid Desktop session request')
    const grants = transferGrants
    const data = await previewSessionTransfer(id)
    transferWindow(event)
    if (grants !== transferGrants) throw new Error('The transfer was cancelled.')
    return data
  })
  ipcMain.handle('desktop:save-session-transfer', async (event, value: unknown) => {
    const owner = transferWindow(event)
    const data = validateTransfer(value)
    const result = await dialog.showSaveDialog(owner, {
      title: 'Save session transfer as a new file', defaultPath: `session-${data.cli}-${Date.now()}.json`, filters: transferFilters,
    })
    if (result.canceled || !result.filePath) return false
    transferWindow(event)
    await writeTransfer(result.filePath, data)
    return true
  })
  ipcMain.handle('desktop:import-session-transfer', async event => {
    const result = await dialog.showOpenDialog(transferWindow(event), {
      title: 'Import session transfer', filters: transferFilters, properties: ['openFile'],
    })
    if (result.canceled || !result.filePaths[0]) return null
    transferWindow(event)
    return importTransfer(result.filePaths[0])
  })
  ipcMain.handle('desktop:edit-session-collection', (event, action: CollectionAction) => {
    assertTrustedIpcSender(event)
    if (event.sender !== mainWindow?.webContents || shuttingDown()) throw new Error('Collections belong to the main window.')
    return editSessionCollection(action)
  })
}
