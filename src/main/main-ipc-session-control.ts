/**
 * IPC registrations that act on a session: continuing a WSL session, opening a desktop session, summaries,
 * unloading and restarting a tab, folders, side chats and writing to a tab.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import {
  BrowserWindow,
  ipcMain,
} from 'electron'
import { isForkSessionId } from './copilot-rpc.js'
import { normalizeCatalogId } from './desktop-session-catalog.js'
import {
  isPassiveTerminalInput,
  taskPasteSequence,
} from './session-task.js'
import {
  supportsVoiceRetry,
  VOICE_RETRY_DELAYS,
  VOICE_START_TIMEOUT,
} from './codex-voice.js'
import { sessionDialogMayBeOpen } from './main-meeting-delivery.js'
import {
  listDesktopSessions,
  openDesktopCatalogSession,
  openSessionFromHistory,
  requireCollectionMember,
  saveDesktopSessionSummary,
  setSessionTriage,
} from './main-session-catalog.js'
import { quoteTrust } from './main-file-tabs.js'
import {
  managedTabs,
  sessionOutputSequences,
  shuttingDown,
} from './main-state.js'
import { assertTrustedIpcSender } from './main-paths.js'
import {
  assertSessionCommandSender,
  ownsSessionTerminal,
  sessionIsFocused,
} from './main-session-windows.js'
import { wslFanOutPastes } from './main-session-launch.js'
import {
  forkAntigravityTab,
  forkSideChat,
} from './main-side-chats.js'
import {
  heldInput,
  inputTransitionPending,
  otherCliInput,
  promptDrafts,
  scheduleHeldInput,
  wslReviewIntents,
} from './main-session-names.js'
import {
  desktopSendTurns,
  keepGoingLoops,
  noteDesktopSendInput,
  sameSessionRecipient,
} from './main-desktop-sends.js'
import { restartFromWindow } from './main-session-restart.js'
import { wslInputKind } from './main-session-transfer.js'
import {
  gitCursorDraft,
  noteOtherCliInput,
  notePromptInput,
  voiceStarts,
} from './main-prompt-input.js'
import {
  automationCloses,
} from './main.js'
import {
  mainWindow,
  tabsState,
} from './main-variables.js'
import { cancelHeldInput } from './main-tab-selection.js'
import { unloadSessionTab } from './main-session-close-queue.js'
import {
  chooseTabFolder,
  useCliSettingsForTab,
} from './main-dormant-tabs.js'
import { transferGrants } from './main-session-reopen.js'

export function registerSessionControlIpc(): void {
  ipcMain.handle('desktop:continue-wsl-session', (event, filter: unknown) => {
    assertTrustedIpcSender(event)
    if (event.sender !== mainWindow?.webContents) throw new Error('Sessions belong to the main window')
    const page = listDesktopSessions(filter)
    if (page.archiveError) throw new Error(page.archiveError)
    if (!page.latestWslId) throw new Error('No matching saved WSL conversation. Select a WSL workspace and retry.')
    return openDesktopCatalogSession(page.latestWslId)
  })
  ipcMain.handle('desktop:open-desktop-session', (event, rawId: unknown, collectionId?: unknown) => {
    assertTrustedIpcSender(event)
    const id = normalizeCatalogId(rawId)
    if (event.sender !== mainWindow?.webContents || !id) throw new Error('Invalid Desktop session request')
    if (collectionId != null) {
      const collection = normalizeCatalogId(collectionId)
      if (!collection) throw new Error('Invalid collection.')
      requireCollectionMember(collection, id)
    }
    return openDesktopCatalogSession(id)
  })
  ipcMain.handle('desktop:save-session-summary', (event, rawId: unknown, summary: unknown) => {
    assertTrustedIpcSender(event)
    const id = normalizeCatalogId(rawId)
    if (event.sender !== mainWindow?.webContents || !id) throw new Error('Invalid Desktop session request')
    return saveDesktopSessionSummary(id, summary)
  })
  ipcMain.handle('desktop:set-session-triage', (event, rawId: unknown, action: unknown) => {
    assertTrustedIpcSender(event)
    const id = normalizeCatalogId(rawId)
    if (event.sender !== mainWindow?.webContents || !id || shuttingDown()) throw new Error('Invalid Desktop session request')
    return setSessionTriage(id, action)
  })
  ipcMain.handle('desktop:open-session-history', (event, sessionId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof sessionId !== 'string' || (!isForkSessionId(sessionId) && !/^wsl:[a-f0-9]{64}$/.test(sessionId))) throw new Error('Invalid session id')
    return openSessionFromHistory(sessionId)
  })
  ipcMain.handle('desktop:unload-tab', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string') throw new Error('Invalid session tab')
    assertSessionCommandSender(event, tabId)
    return unloadSessionTab(tabId)
  })
  ipcMain.handle('desktop:restart-tab', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string') throw new Error('Invalid session tab')
    assertSessionCommandSender(event, tabId)
    return restartFromWindow(tabId)
  })
  ipcMain.handle('desktop:choose-tab-folder', (event, tabId: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string') throw new Error('Invalid session tab')
    return chooseTabFolder(tabId, BrowserWindow.fromWebContents(event.sender))
  })
  ipcMain.handle('desktop:use-cli-settings', (event, tabId: unknown, keys: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || !Array.isArray(keys) || keys.length === 0 || keys.length > 16 || keys.some((key) => typeof key !== 'string')) {
      throw new Error('Invalid session tab settings')
    }
    return useCliSettingsForTab(tabId, keys as string[])
  })
  ipcMain.handle('desktop:fork-antigravity-tab', (event, tabId: unknown, sourceId: unknown, title: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || !isForkSessionId(sourceId) || typeof title !== 'string' || title.length > 120) {
      throw new Error('Invalid Antigravity fork request')
    }
    return forkAntigravityTab(tabId, sourceId, title)
  })
  ipcMain.handle('desktop:fork-side-chat', (event, tabId: unknown, sourceSessionId: unknown, title: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || typeof sourceSessionId !== 'string' || typeof title !== 'string' || title.length > 120) {
      throw new Error('Invalid side-chat request')
    }
    return forkSideChat(tabId, sourceSessionId, title)
  })

  ipcMain.handle('desktop:retry-codex-voice', (event, tabId: unknown, processId: unknown, sequence: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || typeof processId !== 'number' || typeof sequence !== 'number'
      || !ownsSessionTerminal(event, tabId) || !sessionIsFocused(tabId)) return false
    const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
    const session = managedTabs.get(tabId)?.session
    const input = otherCliInput.get(tabId)
    if (!tab || !supportsVoiceRetry(tab, process.platform === 'win32') || !session?.acceptsInput
      || session.processId !== processId || session.status !== 'running' || !session.bracketedPaste
      || session.screenActivity === 'working' || session.screenActivity === 'approval-needed'
      || input?.session !== session || !input.draft.empty || !input.draft.lastCommandWas('/voice') || input.trust.blocked()
      || inputTransitionPending(tabId) || heldInput.has(tabId)) return false
    const start = voiceStarts.get(session)
    if (!start || start.revision !== input.draft.revision || start.expires < Date.now()
      || sequence !== sessionOutputSequences.get(tabId) || sequence <= start.sequence) return false
    const frame = session.codexVoiceFrame
    if (!frame?.failed || frame.failures <= start.baseline.failures || frame.stops !== start.baseline.stops) return false
    // Track the paste and its Enter separately to keep PromptDraft exact, then
    // write them together so no later user keystroke can be submitted by us.
    const paste = taskPasteSequence('/voice')
    noteOtherCliInput(tabId, paste)
    noteOtherCliInput(tabId, '\r')
    start.baseline.dispose()
    if (++start.retries >= VOICE_RETRY_DELAYS.length) voiceStarts.delete(session)
    else {
      start.sequence = sequence
      start.revision = input.draft.revision
      start.baseline = frame.mark()
      start.expires = Date.now() + VOICE_START_TIMEOUT
    }
    session.write(paste + '\r')
    return true
  })

  ipcMain.handle('desktop:write-tab', (event, tabId: unknown, data: unknown, gitCursorContext?: unknown, cursorReport?: unknown) => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || typeof data !== 'string') throw new Error('Invalid pty input')
    if (!ownsSessionTerminal(event, tabId)) return { gitCursorContextAttached: false }
    // Drop the window's copy before held input can lose the distinction between a cursor report and modified F3.
    if (cursorReport === true && managedTabs.get(tabId)?.session?.answeredByConsole(data, true)) {
      return { gitCursorContextAttached: false }
    }
    if (keepGoingLoops.has(tabId) || desktopSendTurns.has(tabId)) noteDesktopSendInput(tabId, data)
    const held = heldInput.get(tabId)
    if (held) {
      if (!isPassiveTerminalInput(data)) automationCloses.input(tabId)
      held.push(data)
      return { gitCursorContextAttached: false }
    }
    const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
    const session = managedTabs.get(tabId)?.session
    const intent = session && wslReviewIntents.get(session)
    const noteInput = (input: string) => notePromptInput(tabId, input, false)
    const transferKey = session && wslInputKind(tab, session, data)
    if (session) {
      const transferTrust = transferGrants.get(session)?.trust
      const trust = quoteTrust.get(session)
      // Check before noteInput: a selection restarts the tracker's settle period. A trust-menu key
      // belongs to neither the prompt draft nor the Linux message log. A real composer wins
      // even if text above it happens to mention folder trust.
      const selectingTrust = transferKey === 'folder-trust' || (wslFanOutPastes.has(session) && trust?.blocked() && !session.copilotInputFrame
        && /^(?:[1-9yYnN]|\r|\x1b(?:\[|O)[AB])+$/.test(data))
      // Copilot accepts either Yes option by number alone, without a following Enter.
      if (selectingTrust && (data === '1' || data === '2')) {
        transferTrust?.noteSelection()
        trust?.noteSelection()
      } else {
        transferTrust?.noteInput(data)
        trust?.noteInput(data)
      }
      if (selectingTrust) {
        if (transferKey === 'folder-trust') promptDrafts.get(tabId)?.noteDialogKey()
        session.write(data, 'folder-trust')
        return { gitCursorContextAttached: false }
      }
    }
    const draft = data === '\r' && tab && session && typeof gitCursorContext === 'string' && gitCursorContext.trim() && gitCursorContext.length <= 8_000
      ? gitCursorDraft(tab, session) : undefined
    if (tab && session && draft?.canAttachContext) {
      // This Enter belongs to the person. Append one bracketed excerpt to their existing draft, then submit once it has
      // landed, holding subsequent input just as sendSessionTask does. No cursor movement or draft replacement is needed.
      const paste = taskPasteSequence(`\n\n${gitCursorContext}`)
      const queued: string[] = []
      const recipientId=tab.lastSessionId
      // This Enter supersedes the previous request even during the delay before the paste lands.
      intent?.invalidate()
      heldInput.set(tabId, queued)
      noteInput(paste)
      session.write(paste)
      scheduleHeldInput(queued,() => {
        if (heldInput.get(tabId) !== queued) return
        if(!sameSessionRecipient(tabId,session,recipientId)){cancelHeldInput(tabId,true);return}
        heldInput.delete(tabId)
        noteInput('\r')
        session.write('\r')
        for (const input of queued) { noteInput(input); session.write(input) }
      }, 300)
      return { gitCursorContextAttached: true }
    }
    if (transferKey === 'trust-navigation') {
      // Selecting a trust option does not recall history or edit the underlying draft.
      const prompt = otherCliInput.get(tabId)?.draft ?? promptDrafts.get(tabId)
      prompt?.noteDialogKey()
    } else {
      // Even an empty Copilot Enter needs the redraw and idle checks before the next paste.
      notePromptInput(tabId, data, sessionDialogMayBeOpen(tabId), true)
      noteOtherCliInput(tabId, data, session?.screenActivity === 'approval-needed')
    }
    let voiceArmed = false
    if (session && tab?.cli === 'codex' && !isPassiveTerminalInput(data)) {
      voiceStarts.get(session)?.baseline.dispose()
      voiceStarts.delete(session)
      const input = otherCliInput.get(tabId)
      if (data === '\r' && supportsVoiceRetry(tab, process.platform === 'win32') && sessionIsFocused(tabId)
        && input?.session === session && input.draft.lastCommandWas('/voice')) {
        const frame = session.codexVoiceFrame
        if (frame?.command) {
          voiceStarts.set(session, {
            revision: input.draft.revision, sequence: sessionOutputSequences.get(tabId) ?? 0,
            baseline: frame.mark(), retries: 0, expires: Date.now() + VOICE_START_TIMEOUT,
          })
          voiceArmed = true
        }
      }
    }
    session?.write(data, transferKey === 'empty-enter' || transferKey === 'empty-enter-no-relay' ? transferKey : undefined)
    return voiceArmed ? { gitCursorContextAttached: false, voiceArmed } : { gitCursorContextAttached: false }
  })
}
