/**
 * Session names: selecting a tab, generated and typed renames, held input, and reading names back from a CLI.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { stripVTControlCharacters } from 'node:util'
import { classifyScreen } from './terminal-activity.js'
import { wslLaunchIds } from './wsl-session.js'
import type { WslReviewIntent } from './wsl-review-intent.js'
import type { WslNameRead } from './wsl-protocol.js'
import { workspaceIdentity } from './wsl-location.js'
import { cleanTransferText } from './session-transfer-format.js'
import type { PtySession } from './pty-session.js'
import type { SessionCli } from './session-cli.js'
import {
  type CopilotSessionName,
  MAX_COPILOT_NAME_CHARS,
  nameSyncAction,
  type PromptDraft,
  readCopilotSessionName,
  renameCommand,
} from './session-name-sync.js'
import {
  dialogOnScreen,
  isPassiveTerminalInput,
} from './session-task.js'
import type { TrustScreenTracker } from './bundled-skills.js'
import type { DesktopSessionTab } from './types.js'
import { activeWorkspaceFor } from './session-tab-machine.js'
import type { DesktopState } from './types.js'
import {
  meetingJournalTurns,
  sessionDialogMayBeOpen,
} from './main-meeting-delivery.js'
import {
  sessionWindows,
  windowPeek,
  windowPeeks,
} from './main-tool-windows.js'
import {
  persistProfileTabs,
  refreshMenus,
} from './main-window-tray.js'
import { titleRequests } from './main-close-summary.js'
import {
  broadcastState,
  meetingHub,
  meetingOutbox,
  persistConfig,
  writeAppLog,
  wsl,
} from './main.js'
import {
  desktopConfig,
  multipleDocuments,
  tabsState,
} from './main-variables.js'
import {
  cancelGeneratedRename,
  cancelHeldInput,
  selectSessionInMain,
} from './main-tab-selection.js'
import { applySessionName } from './main-session-close-queue.js'
import { transferGrants } from './main-session-reopen.js'
import {
  managedTabs,
  pendingRestarts,
  shuttingDown,
  tabTransitionQueue,
} from './main-state.js'
import { automaticTurns } from './main-automation.js'
import {
  focusSessionWindow,
  openDocument,
  snapshot,
  syncTabState,
  syncWorkspaceState,
} from './main-session-windows.js'
import {
  desktopSendTurns,
  keepGoingLoops,
  sameSessionRecipient,
  wslPasteLanded,
  wslPromptReady,
} from './main-desktop-sends.js'

export function activateSessionTab(tabId: string): DesktopState {
  const tab = tabsState.tabs.find(entry => entry.id === tabId)
  if (multipleDocuments && tab && !tab.tempReviewer && !tab.reviewer) {
    // An explicit selection targets the host CLI. Merely raising its window keeps the current pane.
    const peek = windowPeek(tabId)
    if (peek?.focused) windowPeeks.set(tabId, { ...peek, focused: false })
    selectSessionInMain(tabId, false)
    openDocument(tabId)
    return snapshot()
  }
  const popout = sessionWindows.get(tabId)
  if (popout) {
    focusSessionWindow(popout)
    return snapshot()
  }
  return selectSessionInMain(tabId)
}

/** Switches the active project to the active session's project, as selecting that project would. */
export function followActiveTabWorkspace(): void {
  const next = activeWorkspaceFor(tabsState, desktopConfig.activeProfileId)
  if (next === desktopConfig.activeProfileId) return
  desktopConfig.activeProfileId = next
  syncWorkspaceState()
  void persistConfig().catch((error) => void writeAppLog(`Failed to save the active workspace: ${String(error)}`))
}

// A generated command belongs to one live conversation. Persist its label,
// never an unbound command that could be replayed by a replacement process.
export interface GeneratedRename {
  session: PtySession
  sessionId: string
  previous: CopilotSessionName | null
}
export const generatedRenames = new Map<string, GeneratedRename>()

/**
 * The size each tab's terminal pane last reported, kept while the tab has no process. A restored (dormant) or unloaded tab
 * has none when its pane first measures itself; without this its process would start at the 80x24 default and stay there,
 * since the pane reports again only when its size changes.
 */
export const terminalSizes = new Map<string, { cols: number; rows: number }>()

/** Where each tab's session keeps its name, the prompt-draft state of its terminal, and the name last read from it. */
export const sessionNameRoots = new Map<string, string>()
export const promptDrafts = new Map<string, PromptDraft>()
// Late discovery of the first conversation ID keeps its launch. A switch, even between checks, revokes it.
export const wslLocalConversations = new WeakMap<PtySession, object>()
export const wslReviewIntents = new WeakMap<PtySession, WslReviewIntent>()
/**
 * Another CLI's prompt box and startup trust screen. Kept apart from `promptDrafts` so nothing
 * that acts on Copilot drafts (the Git cursor context, tasks, renames) starts acting on these tabs.
 */
export const otherCliInput = new Map<string, { session: PtySession; draft: PromptDraft; trust: TrustScreenTracker }>()
/** CLIs whose last skills provisioning failed; a later success clears the entry. */
export const skillProvisioningFailed = new Map<SessionCli, string>()
export const copilotNames = new Map<string, { sessionId: string; mtimeMs: number; stamp?: number; value: CopilotSessionName | null }>()
// Only submitted commands can produce a late user_named acknowledgement.
interface SubmittedRename { title: string; at: number; desktop: boolean }
export const renamesSent = new Map<string, SubmittedRename[]>()
export function recordSubmittedRename(tabId: string, title: string, desktopEnter?: number): void {
  // A name may recur with other commands in between. Bound the queue in
  // case a CLI never acknowledges retries during a long-running session.
  const awaiting = renamesSent.get(tabId) ?? []
  if (awaiting.length >= 256) awaiting.shift()
  awaiting.push({ title, at: desktopEnter ?? Date.now(), desktop: desktopEnter !== undefined })
  renamesSent.set(tabId, awaiting)
}

const renameInPrompt = new WeakMap<string[], { title: string; entered: Promise<void> }>()

// Once the command text is in the prompt, preserve its guarded Enter during
// close or unload. The closing flush will wait for that exact submission.
export function cancelInputBeforeClose(tabId: string): void {
  const held = heldInput.get(tabId)
  if (!held || !renameInPrompt.has(held)) cancelHeldInput(tabId)
}
/**
 * Terminal input that arrived while the desktop was typing into that tab's session (`/rename`, a task, a command or a Git
 * context paste), waiting for its Enter. Each typist holds its own array and presses Enter only while it is still the one
 * held. Restart setup suspends it; requesting a stop or switching native recipient cancels it before any further input.
 */
export const heldInput = new Map<string, string[]>()
// A WSL delivery may lose its verified recipient during the second probe.
// Save keys for the person even if a session switch cancels the hold first.
export const wslDeliveryHolds = new WeakSet<string[]>()
type HeldInputStage={paused:boolean;dueAt:number;fire:()=>void}
export const heldInputStages=new WeakMap<string[],HeldInputStage>()

/** A suspended stage retains its deadline and original callback, including any journal-abort hook. */
export function scheduleHeldInput(held:string[],action:()=>void,delay:number,schedule?:(action:()=>void)=>void):void {
  const stage:HeldInputStage={paused:false,dueAt:performance.now()+delay,fire:()=>{
    if(heldInputStages.get(held)!==stage||stage.paused)return
    heldInputStages.delete(held)
    action()
  }}
  heldInputStages.set(held,stage)
  if(schedule)schedule(stage.fire)
  else setTimeout(stage.fire,delay)
}

export function suspendHeldInput(tabId:string):(()=>void)|undefined {
  const held=heldInput.get(tabId),session=managedTabs.get(tabId)?.session
  const stage=held&&heldInputStages.get(held),recipient=tabsState.tabs.find(t=>t.id===tabId)?.lastSessionId
  if(!held||!stage||!session||recipient===undefined)return
  stage.paused=true
  return ()=>{
    if(heldInput.get(tabId)!==held||heldInputStages.get(held)!==stage)return
    const tab=tabsState.tabs.find(t=>t.id===tabId)
    if(shuttingDown()||tab?.status!=='running'||!sameSessionRecipient(tabId,session,recipient)
      ||tab.wslDistro
      ||!(session.activity==='idle'||(session.activity===null&&session.recentOutputText.includes('open sidebar')))){
      cancelHeldInput(tabId,true);return
    }
    stage.paused=false
    setTimeout(stage.fire,Math.max(0,stage.dueAt-performance.now()))
  }
}

export function inputTransitionPending(tabId:string):boolean {return shuttingDown()||pendingRestarts.has(tabId)||tabTransitionQueue.has(tabId)}

export function forgetSessionName(tabId: string): void {
  cancelGeneratedRename(tabId)
  titleRequests.get(tabId)?.abort()
  cancelHeldInput(tabId)
  sessionNameRoots.delete(tabId)
  promptDrafts.delete(tabId)
  otherCliInput.delete(tabId)
  copilotNames.delete(tabId)
  renamesSent.delete(tabId)
}

/** Copilot's name for the tab's current session: undefined until it has been read. */
export function knownSessionName(tab: DesktopSessionTab): CopilotSessionName | null | undefined {
  const known = copilotNames.get(tab.id)
  return known && known.sessionId === tab.lastSessionId ? known.value : undefined
}

export function sessionNameAction(tab: DesktopSessionTab) {
  const sent = renamesSent.get(tab.id)
  const saved = knownSessionName(tab)
  // A sidebar choice already saved as the last submitted name needs no
  // retry, even when polling missed intermediate names. Keep the queue for
  // history clicks and still guard against a different delayed command.
  const latest = sent?.at(-1)
  const settled = !generatedRenames.has(tab.id) && saved?.userNamed && latest?.title === saved.name
    && latest.at <= copilotNames.get(tab.id)!.mtimeMs + 2_000
  const awaiting = settled ? undefined : sent?.map(entry => entry.title)
  const held = heldInput.get(tab.id)
  const typing = held && renameInPrompt.get(held)
  return nameSyncAction(tab, saved, typing ? [...(awaiting ?? []), typing.title] : awaiting)
}

/** Passive name reads must never connect to a distribution. The worker proves the Linux process and conversation. */
async function linuxName(tab: DesktopSessionTab, checkIdle: boolean, known?: number): Promise<WslNameRead | null> {
  const { id: tabId, workspaceProfileId, lastSessionId: id, wslWorktree } = tab
  const session = managedTabs.get(tabId)?.session
  const launchId = session && wslLaunchIds.get(session)
  const profile = desktopConfig.profiles.find(item => item.id === workspaceProfileId)
  if (!session || !launchId || !id || !profile?.wsl || profile.wsl.name !== tab.wslDistro || tab.cli || tab.remote
    || tab.reviewer || tab.tempReviewer || tab.issueDelivery || tab.invalidWslWorktree) return null
  const client = wsl.existingSession(profile.id, wslWorktree?.path)
  const location = workspaceIdentity(profile)
  if (!client || client.target.guid !== profile.wsl.guid || client.target.name !== profile.wsl.name
    || client.target.root !== (wslWorktree?.path ?? profile.wsl.root)) return null
  const current = () => {
    const live = tabsState.tabs.find(item => item.id === tabId)
    const project = desktopConfig.profiles.find(item => item.id === profile.id)
    return live?.status === 'running' && session.acceptsInput && !inputTransitionPending(tabId)
      && live.workspaceProfileId === workspaceProfileId && live.wslDistro === tab.wslDistro && live.wslWorktree?.path === wslWorktree?.path
      && project && workspaceIdentity(project) === location && client.started && wslLaunchIds.get(session) === launchId
      && sameSessionRecipient(tabId, session, id)
  }
  if (!current()) return null
  const read = await client.call({ op: 'session-name', id, launchId, project: profile.wsl.root, checkIdle, ...(known === undefined ? {} : { known }) }).catch(() => null)
  if (!read || !current() || !Number.isFinite(read.stamp) || !Number.isFinite(read.ageMs) || read.ageMs < 0
    || (read.value !== null && (!read.value || typeof read.value.userNamed !== 'boolean' || typeof read.value.name !== 'string'
      || !read.value.name.trim() || read.value.name.length > MAX_COPILOT_NAME_CHARS || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(read.value.name)))
    || (checkIdle && (typeof read.idle !== 'string' || !read.idle || read.idle.length > 512))) return null
  return read
}

export async function readSessionName(tabId: string): Promise<boolean> {
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  const root = sessionNameRoots.get(tabId)
  if (!tab || tab.remote || !tab.lastSessionId || (!tab.wslDistro && !root)) return false
  const sessionId = tab.lastSessionId
  const known = copilotNames.get(tabId)
  // Two writes can share an mtime. During a rename compare the actual name
  // as well, even when the timestamp cache would skip the read.
  const previous = known?.sessionId === sessionId ? known : undefined
  const tracking = titleRequests.has(tabId) || tab.renamePending || renamesSent.has(tabId)
  const started = Date.now()
  const linux = tab.wslDistro && await linuxName(tab, false, tracking ? undefined : previous?.stamp)
  // Compare file age in the guest's own clock. Preserve the host estimate for an unchanged stamp.
  const read = linux ? { value: linux.value, stamp: linux.stamp,
    mtimeMs: previous?.stamp === linux.stamp ? previous.mtimeMs : started - linux.ageMs }
    : !tab.wslDistro && root && await readCopilotSessionName(root, sessionId, tracking ? undefined : previous)
  if (!read) return false
  const current = tabsState.tabs.find(candidate => candidate.id === tabId)
  if (current?.lastSessionId !== sessionId || copilotNames.get(tabId) !== known) return false
  copilotNames.set(tabId, { sessionId, ...read })
  const generated = generatedRenames.get(tabId)
  const request = titleRequests.get(tabId)
  const sent = renamesSent.get(tabId)
  const name = read.value?.name
  const changed = previous?.value?.name !== name || previous?.value?.userNamed !== read.value?.userNamed
  // A metadata rewrite can repeat the baseline after several typed commands.
  // Only a corrective Desktop command sent for the pending title can finish
  // on a rewrite of the same name. Otherwise wait for a name change.
  const last = sent?.at(-1)
  const correction = current.renamePending && last?.desktop && last.title === name
    && renameCommand(current.title) === '/rename ' + name
    && previous?.mtimeMs !== read.mtimeMs && last.at <= read.mtimeMs
  let match = -1
  if (sent && read.value?.userNamed) {
    if (changed) {
      // An exact next name cannot discard a different pending command.
      // A file timestamp may lag Enter on Linux. Require ordering evidence
      // only to skip other names, never infer a skip from the first read.
      const hasBaseline = generated || request?.copilotName !== undefined
      match = sent.findIndex((entry, index) => entry.title === name &&
        (index === 0 || (previous && (hasBaseline || entry.at <= read.mtimeMs))))
    } else if (correction) match = sent.length - 1
  }
  if (sent && read.value && match >= 0) {
    // Polling can skip acknowledgements. Advance only through the earliest
    // match so the first Alpha in Alpha, Beta, Alpha cannot discard Beta.
    sent.splice(0, match + 1)
    if (!sent.length) renamesSent.delete(tabId)
    if (generated) generated.previous = read.value
    if (request) request.copilotName = read.value
    return true
  }
  if (generated && read.value?.userNamed && read.value.name !== current.title
    && (!generated.previous?.userNamed || generated.previous.name !== read.value.name)) {
    cancelGeneratedRename(tabId, true)
  }
  const before = request?.copilotName
  // A user name newly confirmed by Copilot takes priority. Automatic names
  // and confirmation of Desktop's own pending rename can arrive at any time.
  if (request && before !== undefined && read.value?.userNamed && (!before?.userNamed || before.name !== read.value.name)) {
    if (current.renamePending && current.title === read.value.name) request.copilotName = read.value
    else request.abort()
  }
  return true
}

/** A narrow prompt omits the sidebar shortcut. Classify only the fresh
 * redraw after the selection, excluding old menu hints in the backlog. */
function promptAfterSelection(draft: PromptDraft): boolean {
  const output = draft.sessionSelectionOutput
  if (!output) return false
  const rows = stripVTControlCharacters(output).split(/\r?\n/)
  const prompt = rows.findLastIndex(row => /^❯(?:\s|$)/.test(row.trimStart()))
  if (dialogOnScreen(rows.slice(Math.max(0, prompt)).join('\n'))) return false
  return output.includes('open sidebar') || classifyScreen('copilot', rows) === 'idle'
}

/** A retry or close can be much later than the click. Verify the original
 * recipient afresh, then recheck the queue and prompt after the async probe. */
export async function sendSessionRename(tabId: string, closing = false): Promise<boolean> {
  const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
  if (tab?.wslDistro) return !closing && sendLinuxRename(tab)
  const generated = generatedRenames.get(tabId)
  if (generated) {
    const { session, sessionId } = generated
    const draft = promptDrafts.get(tabId)
    const panelBlocksRename = () => draft?.sessionPanelOpen && (!draft.quiet() || !promptAfterSelection(draft))
    if (!draft || panelBlocksRename() || !sameSessionRecipient(tabId, session, sessionId)
      || (!closing && (!draft.empty || !draft.quiet() || inputTransitionPending(tabId)))) return false
    const ready = await session.prepareMeetingDelivery(sessionId)
    if (!ready() || panelBlocksRename() || generatedRenames.get(tabId) !== generated || promptDrafts.get(tabId) !== draft
      || !sameSessionRecipient(tabId, session, sessionId)) return false
  }
  return typeSessionRename(tabId, closing, generated)
}

/** A Linux rename needs fresh proof at both boundaries. A failed second check leaves the visible draft for the person. */
async function sendLinuxRename(tab: DesktopSessionTab): Promise<boolean> {
  const { id: tabId, lastSessionId: id } = tab
  const session = managedTabs.get(tabId)?.session
  const draft = promptDrafts.get(tabId)
  const action = sessionNameAction(tab)
  if (!session || !draft || !id || action.kind !== 'rename') return false
  const command = renameCommand(action.title)
  if (!command || cleanTransferText(command) !== command) return false
  const generated = generatedRenames.get(tabId)
  const revision = draft.revision
  const baseline = copilotNames.get(tabId)
  const valid = () => {
    const live = tabsState.tabs.find(candidate => candidate.id === tabId)
    const next = live && sessionNameAction(live)
    const sent = renamesSent.get(tabId)?.at(-1)
    return next?.kind === 'rename' && next.title === action.title && generatedRenames.get(tabId) === generated
      && (!generated || (generated.session === session && generated.sessionId === id))
      && sameSessionRecipient(tabId, session, id) && promptDrafts.get(tabId) === draft && draft.revision === revision
      && !(sent?.title === action.title && Date.now() - sent.at < 15_000) && !transferGrants.has(session)
      && !titleRequests.has(tabId) && !meetingHub.meetingOf(tabId) && !meetingOutbox.inTurn(tabId)
      && !meetingOutbox.readyTabs().includes(tabId) && !desktopSendTurns.has(tabId) && !automaticTurns.has(tabId)
      && !meetingJournalTurns.has(tabId) && !keepGoingLoops.has(tabId) && !inputTransitionPending(tabId)
  }
  const ready = () => valid() && !heldInput.has(tabId) && wslPromptReady(tabId, session, 'paste')
  if (!ready()) return false
  const proof = await linuxName(tab, true)
  if (!proof || !ready() || proof.stamp !== baseline?.stamp || proof.value?.name !== baseline.value?.name
    || proof.value?.userNamed !== baseline.value?.userNamed) return false
  const held: string[] = []
  heldInput.set(tabId, held)
  wslDeliveryHolds.add(held)
  const holding = () => heldInput.get(tabId) === held
  const landed = () => {
    const composer = session.wslPasteComposer
    return composer?.state === 'text' && composer.text === command.replace(/\s+/g, '') && wslPasteLanded(session, command)
  }
  const canEnter = () => holding() && held.every(isPassiveTerminalInput) && valid() && landed()
    && wslPromptReady(tabId, session, 'enter')
  try {
    session.write(command, 'wsl-rename')
    const until = Date.now() + 1_500
    while (holding() && !landed() && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 100))
    if (!canEnter()) return false
    const after = await linuxName(tab, true)
    if (!after || !canEnter() || proof.idle !== after.idle || proof.stamp !== after.stamp
      || proof.value?.name !== after.value?.name || proof.value?.userNamed !== after.value?.userNamed) return false
    session.write('\r', 'wsl-rename')
    draft.commandOpensNoDialog()
    recordSubmittedRename(tabId, action.title, Date.now())
    heldInput.delete(tabId)
    for (const data of held) session.write(data)
    return true
  } finally {
    if (holding()) {
      if (sameSessionRecipient(tabId, session, id) && draft.revision === revision) draft.note(command)
      cancelHeldInput(tabId)
    }
  }
}

/**
 * Types `/rename` into the session when that cannot disturb anything: it is running and not mid-turn, its prompt box
 * holds nothing the person typed (a draft would be sent to the model with the command appended), and no key was pressed
 * just now. `closing` allows clearing a draft with Ctrl+C first, since closing discards it anyway.
 */
function typeSessionRename(tabId: string, closing: boolean, generated: GeneratedRename | undefined): boolean {
  if(!closing&&inputTransitionPending(tabId))return false
  const tab = tabsState.tabs.find((candidate) => candidate.id === tabId)
  const managed = managedTabs.get(tabId)
  const draft = promptDrafts.get(tabId)
  if (!tab || tab.wslDistro || !managed || !draft || tab.status !== 'running') return false
  const action = sessionNameAction(tab)
  const command = action.kind === 'rename' ? renameCommand(action.title) : null
  if (!command || action.kind !== 'rename') return false
  const session = managed.session
  const recipientId=tab.lastSessionId
  const valid = () => !generated || (generatedRenames.get(tabId) === generated
    && session.sessionBindingReady && promptDrafts.get(tabId) === draft)
  // Idle by its event log, or (before any turn) showing the prompt's footer.
  const ready = session.activity === 'idle' || (session.activity === null
    && (session.recentOutputText.includes('open sidebar') || (generated && promptAfterSelection(draft))))
  if (!ready || (!closing && (!draft.empty || !draft.quiet() || sessionDialogMayBeOpen(tabId)))) return false
  // Ctrl+C on the resume picker would leave it, not clear a prompt.
  if (closing && draft.beforeFirstEnter) return false
  if (heldInput.has(tabId)) return false
  const sent = renamesSent.get(tabId)?.at(-1)
  if (sent?.title === action.title && Date.now() - sent.at < 15_000) return closing
  // From here until its Enter, keys the person presses are held back, then passed on in order: typed into the command
  // they would become part of the name (or of a prompt sent with it).
  const held: string[] = []
  heldInput.set(tabId, held)
  const holding = (): boolean => heldInput.get(tabId) === held
  const release = (): void => {
    if (!holding()) return
    heldInput.delete(tabId)
    if(closing||!sameSessionRecipient(tabId,session,recipientId))return
    const current = managedTabs.get(tabId)?.session
    for (const data of held) { promptDrafts.get(tabId)?.note(data); current?.write(data) }
  }
  if (!draft.empty) { session.write('\x03'); draft.note('\x03') }
  scheduleHeldInput(held,() => {
    if (!holding()) return
    if (!sameSessionRecipient(tabId, session, recipientId)) { cancelHeldInput(tabId, true); return }
    if (!valid()) { release(); return }
    let finish!: () => void
    const entered = new Promise<void>(resolve => { finish = resolve })
    renameInPrompt.set(held, { title: action.title, entered })
    session.write(command, 'rename')
    scheduleHeldInput(held,() => {
      finish() // Closing resumes after this synchronous Enter or cancellation.
      if (holding() && !sameSessionRecipient(tabId, session, recipientId)) { cancelHeldInput(tabId, true); return }
      if (holding() && !valid()) {
        session.write('\x03')
        release()
        return
      }
      if (holding()) {
        const submittedAt = Date.now()
        session.write('\r', 'rename')
        draft.commandOpensNoDialog()
        recordSubmittedRename(tabId, action.title, submittedAt)
      }
      release()
    }, 200)
  }, closing ? 300 : 0)
  return true
}

/** Reads the session's name and acts on it: an unnamed tab takes Copilot's name, and a named one renames the session. */
export async function syncSessionName(tabId: string): Promise<boolean> {
  if (!await readSessionName(tabId)) return false
  return applySessionName(tabId)
}

const pollingLinuxNames = new WeakSet<PtySession>()

export async function refreshSessionNames(): Promise<void> {
  let changed = false
  const linux: Promise<void>[] = []
  for (const tab of [...tabsState.tabs]) {
    if (tab.remote || !tab.lastSessionId) continue
    if (!tab.wslDistro) {
      changed = await syncSessionName(tab.id) || changed
      continue
    }
    const session = managedTabs.get(tab.id)?.session
    if (!session || tab.cli || tab.status !== 'running' || (!tab.autoTitle && !tab.renamePending)
      || pollingLinuxNames.has(session) || titleRequests.has(tab.id) || heldInput.has(tab.id)) continue
    pollingLinuxNames.add(session)
    linux.push(syncSessionName(tab.id).then(publishSessionNames).finally(() => pollingLinuxNames.delete(session)))
  }
  publishSessionNames(changed)
  await Promise.all(linux)
}

// The immediate sync can confirm the name before the periodic poll sees
// it. Persist that confirmation too, so a restart cannot retry an old name.
export function publishSessionNames(changed: boolean): void {
  if (!changed) return
  syncTabState()
  persistProfileTabs()
  broadcastState()
  refreshMenus()
}

/** Before a tab closes: a rename that is still waiting goes to Copilot now, so the session keeps the tab's name. Skipped
 * while Copilot is mid-turn, since only Ctrl+C would make room and that would cancel the turn. */
export async function flushSessionName(tabId: string): Promise<void> {
  if (tabsState.tabs.find(tab => tab.id === tabId)?.wslDistro) return
  const held = heldInput.get(tabId)
  if (held) await renameInPrompt.get(held)?.entered
  // The normal poll waits for quiet after a selection. Closing has no next poll.
  const generated = generatedRenames.get(tabId)
  const draft = promptDrafts.get(tabId)
  if (generated && draft?.sessionSelectionOutput !== undefined) {
    const revision = draft.revision
    let wait = draft.remainingQuietMs
    // A timer can wake just before the wall-clock quiet threshold. Allow a
    // few short retries, without extending close indefinitely if the clock
    // stalls or moves backwards. The send still requires the real prompt.
    const deadline = performance.now() + wait + 100
    for (let attempt = 0; wait > 0 && attempt < 8; attempt++) {
      await new Promise(resolve => setTimeout(resolve, wait))
      if (generatedRenames.get(tabId) !== generated || promptDrafts.get(tabId) !== draft) return
      // More input ends this wait. Esc may have dismissed the picker, so
      // let the usual fresh name and prompt checks below decide whether to send.
      if (draft.revision !== revision || draft.sessionSelectionOutput === undefined) break
      wait = draft.remainingQuietMs
      if (wait > deadline - performance.now()) break
    }
  }
  await readSessionName(tabId)
  const tab = tabsState.tabs.find(candidate => candidate.id === tabId)
  if (!tab || sessionNameAction(tab).kind !== 'rename' || !await sendSessionRename(tabId, true)) return
  const end = Date.now() + 4_000
  while (Date.now() < end) {
    await new Promise((resolve) => setTimeout(resolve, 250))
    await readSessionName(tabId)
    const current = tabsState.tabs.find(candidate => candidate.id === tabId)
    if (!current || current.lastSessionId !== tab.lastSessionId || sessionNameAction(current).kind !== 'rename') return
  }
  void writeAppLog(`Copilot did not confirm the new name for ${tabId} before it closed`).catch(() => {})
}
