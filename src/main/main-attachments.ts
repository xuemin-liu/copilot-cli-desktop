/**
 * Attachments for a new session: the file pickers and the prompt that lists the chosen files.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { requireEnabledCli } from './main-cli-policy.js'
import { randomUUID } from 'node:crypto'
import {
  AttachmentBatch,
  attachmentDraft,
  type FileAction,
  type FileChoice,
  type FileTarget,
  SessionAttachments,
  sessionAttachments,
  WindowsChoices,
} from './wsl-attachments.js'
import { wslKey } from './wsl-location.js'
import {
  app,
  BrowserWindow,
  dialog,
  type IpcMainInvokeEvent,
} from 'electron'
import { activeWorkspaceProfile } from './desktop-config.js'
import type { PtySession } from './pty-session.js'
import type { OtherCli } from './session-cli.js'
import {
  type NewSessionOptions,
  newSessionOptions,
  newSessionTitle,
} from './session-name.js'
import type { SessionWorktreeInfo } from './types.js'
import type {
  DesktopState,
  WorkspaceProfile,
} from './types.js'
import {
  meetingJournalTurns,
  sessionDialogMayBeOpen,
  sessionLastOutputAt,
} from './main-meeting-delivery.js'
import { writePromptPaste } from './main-tool-windows.js'
import {
  assertMainWindowSender,
  quoteTrust,
} from './main-file-tabs.js'
import {
  broadcastState,
} from './main.js'
import {
  desktopConfig,
  mainWindow,
  tabsState,
} from './main-variables.js'
import {
  managedTabs,
  sessionOutputSequences,
  shuttingDown,
} from './main-state.js'
import { assertTrustedIpcSender } from './main-paths.js'
import { automaticTurns } from './main-automation.js'
import {
  sessionIsFocused,
  snapshot,
  terminalPullContext,
} from './main-session-windows.js'
import {
  confirmWslWorktree,
  createSessionTab,
  NOT_A_PROJECT_WORKTREE,
  startWslWorktreeSession,
  wslSessionClient,
} from './main-session-start.js'
import {
  heldInput,
  inputTransitionPending,
  otherCliInput,
  promptDrafts,
} from './main-session-names.js'
import {
  desktopSendTurns,
  promptRelay,
  sameSessionRecipient,
} from './main-desktop-sends.js'
import { hasActiveReservedTurn } from './main-git-notes.js'
import { linuxPromptReady } from './linux-prompt-ready.js'
import { wslPromptRelays } from './wsl-desktop-send.js'

/**
 * Whether the prompt of a Linux session can take an unsent paste that comes from another window. The person is not looking
 * at the terminal then, so everything Desktop knows about the prompt has to agree. Unlike `attachmentPrompt` it asks for no
 * keyboard focus and no quiet screen: the tool's own window has the focus, and bringing the session forward redraws it.
 */
export function linuxPromptAvailable(tabId: string, session: PtySession): boolean {
  const tab = tabsState.tabs.find(item => item.id === tabId)
  if (!tab?.wslDistro) return false
  const other = tab.cli ? otherCliInput.get(tabId) : undefined
  const draft = tab.cli ? other?.draft : promptDrafts.get(tabId)
  const relay = wslPromptRelays.get(session)
  return linuxPromptReady({
    tabRunning: tab.status === 'running',
    sessionRunning: session.status === 'running',
    acceptsInput: session.acceptsInput,
    bracketedPaste: session.bracketedPaste,
    transition: inputTransitionPending(tabId) || shuttingDown(),
    heldInput: heldInput.has(tabId),
    desktopTurn: automaticTurns.has(tabId) || desktopSendTurns.has(tabId) || meetingJournalTurns.has(tabId) || hasActiveReservedTurn(tabId),
    screenIdle: session.idleScreenVisible,
    copilot: tab.cli ? null : {
      bound: !!tab.lastSessionId, idlePrompt: !!session.idleCopilotPrompt, dialogOpen: sessionDialogMayBeOpen(tabId),
      trustClear: quoteTrust.get(session)?.blocked() === false, approvalOutsidePrompt: session.copilotApprovalOutsidePrompt,
    },
    other: tab.cli ? { sameProcess: other?.session === session, trustBlocked: other?.trust.blocked() !== false } : null,
    draft: draft ? { beforeFirstEnter: draft.beforeFirstEnter, approvalPending: draft.approvalPending,
      explicitResumePending: draft.explicitResumePending, panelMayBeOpen: draft.panelMayBeOpen } : null,
    relay: relay ? { own: promptRelay(tab) === relay, connected: relay.connected, idle: relay.status?.idle } : null,
  })
}

export interface WslLaunchFiles { attachments: SessionAttachments; check(worktree?: SessionWorktreeInfo): Promise<void> }

export function attachmentPrompt(tabId: string, session: PtySession) {
  const tab = tabsState.tabs.find(item => item.id === tabId)
  const other = tab?.cli ? otherCliInput.get(tabId) : undefined
  const draft = tab?.cli ? other?.draft : promptDrafts.get(tabId)
  const ready = tab?.cli ? other?.session === session && !other.trust.blocked() && session.screenActivity === 'idle'
    : tab?.lastSessionId && session.idleCopilotPrompt && !sessionDialogMayBeOpen(tabId) && quoteTrust.get(session)?.blocked() === false
  if (!ready || !draft || !session.acceptsInput || !session.bracketedPaste
    || session.status !== 'running' || tab?.status !== 'running' || inputTransitionPending(tabId) || heldInput.has(tabId)
    || automaticTurns.has(tabId) || desktopSendTurns.has(tabId) || meetingJournalTurns.has(tabId)
    || !sessionIsFocused(tabId) || Date.now() - (sessionLastOutputAt.get(tabId) ?? 0) < 300) {
    throw new Error('Wait for an idle prompt with bracketed paste enabled. Close menus and put the cursor at the end of your draft.')
  }
  return attachmentDraft(draft, sessionOutputSequences.get(tabId))
}

export const filePickers = new WeakMap<Electron.WebContents, ReturnType<typeof openAttachmentPicker>>()

export function openAttachmentPicker(event: IpcMainInvokeEvent, target: FileTarget) {
  const token = randomUUID()
  const sender = event.sender
  const run = 'tabId' in target ? target : null
  const created = 'profileId' in target && !run ? { id: target.profileId, title: newSessionTitle(target.title), options: newSessionOptions(target.options) } : null
  if (created) requireEnabledCli(created.options.cli)
  const tab = run && terminalPullContext(event, run.tabId)?.tab
  const session = tab ? managedTabs.get(tab.id)?.session : undefined
  const profile = desktopConfig.profiles.find(p => p.id === (created?.id ?? tab?.workspaceProfileId))
  const location = profile?.wsl
  if (!profile || !location || (!created && (!tab?.wslDistro || !session || tab.tempReviewer || tab.reviewer || tab.remote || tab.sideChat))) {
    throw new Error('Choose a WSL workspace or running session.')
  }
  const root = created?.options.worktreePath ?? tab?.wslWorktree?.path
  const source = { ...location, root: root ?? location.root }
  const attachments = session && sessionAttachments.get(session) || new SessionAttachments()
  if (session) sessionAttachments.set(session, attachments)
  const windows = new WindowsChoices()
  let busy = false
  const current = () => {
    if (created) requireEnabledCli(created.options.cli)
    assertTrustedIpcSender(event)
    const now = desktopConfig.profiles.find(item => item.id === profile.id)?.wsl
    if (shuttingDown() || !now || now.name !== location.name || wslKey(now) !== wslKey(location)
      || sender.isDestroyed() || filePickers.get(sender)?.token !== token) throw new Error('The WSL selection changed. Reopen Attach files.')
    if (created) {
      assertMainWindowSender(event)
      if (desktopConfig.activeProfileId !== profile.id) throw new Error('Return to the selected workspace.')
    } else if (!run || !session || run.processId === null || run.processId !== session.processId
      || !sameSessionRecipient(run.tabId, session, run.sessionId) || !session.acceptsInput
      || terminalPullContext(event, run.tabId)?.tab.id !== run.tabId) {
      throw new Error('The session changed. Reopen Attach files at its prompt.')
    }
  }
  const verify = async () => {
    current()
    const client = await wslSessionClient(profile, root, tab?.id)
    current()
    return client
  }
  const stage = async (files: FileChoice[]) => {
    attachments.checkCapacity()
    const input = await windows.resolve(files)
    const client = await verify()
    const batch = new AttachmentBatch(source, () => {
      if (attachments.disconnected(batch) && !shuttingDown()) broadcastState()
    }, client.toolSelection)
    try {
      await batch.stage(input, current)
      await verify()
      attachments.begin(batch)
      if (!created) return
      const wslFiles: WslLaunchFiles = { attachments, check: async worktree => {
        await verify()
        if (worktree && !root && !await confirmWslWorktree(profile, worktree.path)) throw new Error(NOT_A_PROJECT_WORKTREE)
        await batch.verify()
        current()
      } }
      // Only a completely validated batch may create a branch. Its source remains the original workspace.
      if (created.options.worktree || root) {
        await startWslWorktreeSession(event, profile, created.title, created.options, wslFiles)
      } else {
        await createSessionTab(profile, 'new', null, [], null, created.title, { ...dialogChoices(created.options), nameFromHistory: !created.title, wslFiles, userInteractive: true })
      }
    } catch (error) {
      if (attachments.pending === batch) attachments.discard()
      else batch.close()
      throw error
    }
  }
  const view = () => ({
    token, folder: source.name + ' · ' + source.root,
    pending: attachments.pending?.pending ?? [], error: attachments.error,
  })
  const act = async (action: FileAction) => {
    if (busy) throw new Error('Wait for the current attachment operation.')
    busy = true
    try {
      current()
      if (action.kind === 'cancel') {
        filePickers.delete(sender)
        return
      }
      if (action.kind === 'list') {
        const listing = await (await verify()).call({ op: 'list', path: action.path }, current)
        current()
        return listing
      }
      const owner = BrowserWindow.fromWebContents(sender)
      if (!owner) throw new Error('The session window closed.')
      if (action.kind === 'windows') {
        const picked = await dialog.showOpenDialog(owner, {
          title: 'Select Windows files for ' + source.name, properties: ['openFile', 'multiSelections', 'noResolveAliases'],
        })
        current()
        return picked.canceled ? [] : windows.choose(picked.filePaths)
      }
      if (action.kind === 'stage') {
        await stage(action.files)
        if (created) filePickers.delete(sender)
      } else {
        const batch = attachments.pending
        if (!run || !session || !batch) throw new Error('Select the files again.')
        if (action.kind === 'remove') {
          await batch.remove(action.path)
          if (!batch.pending.length) attachments.discard()
        } else if (action.kind === 'insert') {
          const inserted = await attachments.confirmInsert(batch, () => {
            current()
            return attachmentPrompt(run.tabId, session)
          }, async (selected, confirmRecipient) => {
            const answer = await dialog.showMessageBox(owner, {
              type: 'question', title: 'Insert files', message: confirmRecipient
                ? 'The conversation may have changed. Is the visible idle prompt in “' + tab!.title + '” the intended recipient?'
                : 'Is the idle CLI prompt visible in “' + tab!.title + '”?',
              detail: 'Check that no menu or approval is open. Desktop will append these paths without sending the prompt.\n\n'
                + selected.map(file => file.label + ' → ' + file.path).join('\n'),
              buttons: ['Cancel', 'Insert paths'], cancelId: 0, defaultId: 0, noLink: true,
            })
            return answer.response === 1
          }, verify, paste => writePromptPaste(run.tabId, session, paste))
          if (!inserted) return view()
          filePickers.delete(sender)
        } else throw new Error('Invalid attachment request.')
      }
      broadcastState()
      return view()
    } finally { busy = false }
  }
  return { token, current, view, act, get busy() { return busy } }
}

export async function createSessionWithAttachments(title: string | null = null, options: NewSessionOptions = {}): Promise<DesktopState> {
  if (!mainWindow) return snapshot()
  if (activeWorkspaceProfile(desktopConfig)?.wsl) throw new Error('Windows attachments are unavailable in WSL workspaces.')
  requireEnabledCli()
  if (options.cli) throw new Error('Attachments can only start a Copilot session')
  const selection = await dialog.showOpenDialog(mainWindow, {
    title: 'Attach files to a new Copilot session',
    properties: ['openFile', 'multiSelections'],
    defaultPath: activeWorkspaceProfile(desktopConfig)?.path ?? app.getPath('home'),
  })
  if (selection.canceled || selection.filePaths.length === 0) return snapshot()
  return createSessionTab(withSessionChoices(activeWorkspaceProfile(desktopConfig), options), 'new', null, selection.filePaths.slice(0, 20), null, title, {
    ...dialogChoices(options), nameFromHistory: !title, userInteractive: true,
  })
}

/** The new-session dialog's per-tab choices, as createSessionTab takes them. */
export function dialogChoices(options: NewSessionOptions): { privateOverrides?: boolean; worktreePath?: string; cli?: OtherCli; newWorktree?: true } {
  return {
    ...(options.cli === undefined ? {} : { cli: options.cli }),
    ...(options.cli && options.worktree ? { newWorktree: true } : {}),
    ...(options.sharedOverrides === undefined ? {} : { privateOverrides: !options.sharedOverrides }),
    ...(options.worktreePath === undefined ? {} : { worktreePath: options.worktreePath }),
  }
}

/** The project with the choices made for one new session in the new-session dialog; the saved project is unchanged. */
export function withSessionChoices(profile: WorkspaceProfile | null, options: NewSessionOptions): WorkspaceProfile | null {
  // A WSL worktree session is started by startWslWorktreeSession, which has Linux confirm the folder. Anything else that
  // reaches here asking for one would otherwise start in the project folder without saying so.
  if (profile?.wsl && (options.worktree || options.worktreePath)) throw new Error('WSL workspaces do not support worktree sessions.')
  const worktree = options.worktreePath !== undefined ? false : options.worktree
  if (!profile || worktree === undefined) return profile
  return { ...profile, launch: { ...profile.launch, worktree } }
}
