/**
 * Session transfers between tabs: grants, digests, recipients and the trust shortcuts a transfer needs.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It takes the shared variables from main-variables.ts and does not import main.ts itself, but the main-*.ts files
 *   it imports do, so importing this file still loads main.ts and starts the app. It cannot be unit-tested by itself;
 *   test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { createHash } from 'node:crypto'
import { wslPromptRelays } from './wsl-desktop-send.js'
import { wslLaunchIds } from './wsl-session.js'
import { transferSettings } from './session-transfer-format.js'
import type {
  BrowserWindow,
  IpcMainInvokeEvent,
} from 'electron'
import type { PtySession } from './pty-session.js'
import type { SessionCli } from './session-cli.js'
import type {
  DesktopSessionTab,
  SessionWorktreeInfo,
} from './types.js'
import type { WorkspaceProfile } from './types.js'
import { sessionDialogMayBeOpen } from './main-meeting-delivery.js'
import { activeWorkspaceRegularTabId } from './main-tool-windows.js'
import {
  desktopConfig,
  mainWindow,
  tabsState,
} from './main-variables.js'
import { activeFocusedPeekTabId } from './main-document-mode.js'
import { transferGrants } from './main-session-reopen.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import { assertTrustedIpcSender } from './main-paths.js'
import { ownsSessionTerminal } from './main-session-windows.js'
import {
  heldInput,
  inputTransitionPending,
  otherCliInput,
  promptDrafts,
} from './main-session-names.js'
import {
  sameSessionRecipient,
  wslPromptReady,
  wslPromptRecovery,
} from './main-desktop-sends.js'

export function transferWindow(event: IpcMainInvokeEvent): BrowserWindow {
  assertTrustedIpcSender(event)
  if (!mainWindow || event.sender !== mainWindow.webContents || shuttingDown()) throw new Error('Transfers require the main window.')
  return mainWindow
}

export const transferFilters = [{ name: 'Session transfer', extensions: ['json'] }]
// Bound to the original process, never serialized with a tab. Only the main window
// keeps the preview text. Other CLIs already have their own startup trust tracker.
export interface LinuxTransferTarget {
  profileId: string
  cli: SessionCli
  settings: string
  worktree: SessionWorktreeInfo | null
  launchId: string
}

export function transferDigest(prompt: string): string {
  return createHash('sha256').update(prompt).digest('hex')
}

export function transferProfile(profileId: string, cli: SessionCli, settings: string): WorkspaceProfile {
  const profile = desktopConfig.profiles.find(item => item.id === profileId)
  if (!profile || transferSettings(profile, cli) !== settings) throw new Error('The destination or its settings changed. Review the transfer again.')
  return profile
}

export function checkTransferWorktree(expected: SessionWorktreeInfo, actual: SessionWorktreeInfo | null): void {
  if (actual?.path !== expected.path || actual.branch !== expected.branch) {
    throw new Error('The selected Linux worktree or branch changed. Review the transfer again.')
  }
}

export function transferRecipient(event: IpcMainInvokeEvent, tabId: string, digest: string) {
  transferWindow(event)
  if (!ownsSessionTerminal(event, tabId) || activeWorkspaceRegularTabId() !== tabId || activeFocusedPeekTabId()) {
    throw new Error('Return to the imported session in the main window to paste.')
  }
  const tab = tabsState.tabs.find(item => item.id === tabId)
  const session = managedTabs.get(tabId)?.session
  const grant = session && transferGrants.get(session)
  const linux = grant?.linux
  if (!tab || !session || !grant || grant.digest !== digest || !sameSessionRecipient(tabId, session, grant.sessionId)
    || !!tab.wslDistro !== !!linux || (linux && (linux.profileId !== tab.workspaceProfileId || linux.cli !== (tab.cli ?? 'copilot')
      || linux.launchId !== wslLaunchIds.get(session) || linux.worktree?.path !== tab.wslWorktree?.path
      || linux.worktree?.branch !== tab.wslWorktree?.branch || transferProfile(linux.profileId, linux.cli, linux.settings).wsl?.name !== tab.wslDistro))) {
    throw new Error('The session or its context changed. Check the destination before pasting manually.')
  }
  const other = tab.cli ? otherCliInput.get(tabId) : undefined
  const draft = tab.cli ? other?.draft : promptDrafts.get(tabId)
  const screen = session.screenActivity
  if (tab.remote || tab.sideChat || tab.reviewer || tab.tempReviewer
    || tab.status !== 'running' || !session.acceptsInput || !session.bracketedPaste || session.activity === 'working'
    || screen === 'working' || screen === 'approval-needed'
    || inputTransitionPending(tabId) || heldInput.has(tabId) || !draft?.empty || draft.beforeFirstEnter
    || (tab.cli ? other?.session !== session || other.trust.blocked() || draft.panelMayBeOpen || draft.approvalPending
      : sessionDialogMayBeOpen(tabId) || grant.trust?.blocked() || (linux && !wslPromptReady(tabId, session, 'paste')))) {
    throw new Error('Wait for an empty CLI prompt and close any dialogs first. You can also copy the context and paste manually.')
  }
  return { session, grant, draft, revision: draft.revision, id: grant.sessionId }
}

/** Only the live Codex trust menu owns these printable keys. 1/y select trust and j/k move the highlight. */
function codexTrustShortcut(session: PtySession, data: string): boolean {
  if (!/^[1yjk]$/.test(data)) return false
  const rows = session.currentScreenRows?.map(row => row.trim()).filter(Boolean)
  return !!rows?.some(row => row.startsWith('Trust this folder?'))
    && /^[›❯]?\s*1\. Trust and continue$/.test(rows.at(-3) ?? '')
    && /^[›❯]?\s*2\. (?:Quit|Back to Agent Command Center)$/.test(rows.at(-2) ?? '')
    && /^enter continue · esc (?:quit|back)(?: · \^c quit)?$/i.test(rows.at(-1) ?? '')
}

/** Copilot also accepts a numbered Yes without Enter. A transcript above a composer is not a menu. */
function copilotTransferTrustMenu(session: PtySession): boolean {
  if (session.copilotInputFrame) return false
  const rows = session.currentScreenRows?.map(row => row.trim().replace(/^│\s*|\s*│$/g, '')).filter(Boolean)
  return !!rows?.some((row, i) => row === 'Do you trust the files in this folder?'
    && /^❯?\s*1\. Yes$/.test(rows[i + 1] ?? '') && /^❯?\s*2\. Yes, and remember\b/.test(rows[i + 2] ?? ''))
}

/** Classify the person's keys before the draft and startup trackers consume them. */
export function wslInputKind(tab: DesktopSessionTab | undefined, session: PtySession, data: string) {
  if (!tab?.wslDistro || tab.remote || tab.sideChat || tab.reviewer || tab.tempReviewer) return
  const tabId = tab.id
  const grant = transferGrants.get(session)
  const relay = wslPromptRelays.get(session)
  // Read-only Copilot and launches without the helper have no prompt relay to retire an empty Enter.
  if (!grant?.linux && (tab.cli || relay || data !== '\r')) return
  const other = otherCliInput.get(tabId)
  if (other && other.session !== session) return
  const trust = other?.trust ?? grant?.trust
  if (trust?.awaitingChoice && (/^(?:\x1b(?:\[|O)[AB]|\t|\x1b\[Z)+$/.test(data)
    || (tab.cli === 'codex' && codexTrustShortcut(session, data)))) return 'trust-navigation'
  const numbered = !tab.cli && trust?.awaitingChoice && (data === '1' || data === '2')
  if (data !== '\r' && !numbered) return
  const draft = other?.draft ?? promptDrafts.get(tabId)
  if (!draft?.empty || draft.mayHaveRecalled || draft.beforeFirstEnter || draft.panelMayBeOpen || draft.awaitingConversation) return
  // An optional Enter immediately after the number can still belong to the visible menu.
  if (!tab.cli && trust?.blocked() && copilotTransferTrustMenu(session)) return 'folder-trust'
  if (data !== '\r') return
  if (other) return 'empty-enter'
  if (draft.approvalPending || session.copilotApprovalVisible || session.copilotQuestionStep) return
  if (session.emptyCopilotInput || (session.idleCopilotPrompt === 'empty' && session.wslPasteComposer?.state === 'empty'
    && session.copilotInputFrame?.empty !== false)) return relay ? 'empty-enter' : 'empty-enter-no-relay'
  if (session.copilotInputFrame) return
  // A second Enter can arrive mid-repaint while the earlier trust answer is still settling.
  // Keep it with the pending draft so the next idle check sees the updated revision.
  const pending = wslPromptRecovery.get(draft)
  if (pending && pending.relay === relay && pending.revision === draft.revision && !pending.deliveryId
    && pending.requiredMessages === 0) return 'empty-enter'
  // A static loading line can outlast the trust timer without showing a composer.
  const last = session.currentScreenRows?.findLast(row => row.trim())?.trim()
  if (trust?.blocked() || (grant?.linux && /^(?:loading|connecting|starting|reconnecting)(?:\.{1,3}|…)?$/i.test(last ?? ''))) return 'folder-trust'
}
