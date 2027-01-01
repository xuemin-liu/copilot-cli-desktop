/**
 * Close summaries and history titles: what a closing session is asked to save, how its answer is verified, and
 * renaming a session from its history.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import { randomUUID } from 'node:crypto'
import { wslLaunchIds } from './wsl-session.js'
import { wslKey } from './wsl-location.js'
import {
  askHistoryModel,
  effectiveHistoryModel,
} from './main-wsl-history-model.js'
import type {
  WslHistoryModel,
  HistoryTitleNotice,
} from './wsl-history-model.js'
import { AutomaticSessionTitle } from './session-auto-title.js'
import {
  validSavedTitle,
  validSessionTitle,
} from './session-title.js'
import {
  type CloseSummaryPreview,
  type CloseSummaryResult,
  generateCloseSummary,
  generateSessionTitle,
} from './session-close-summary.js'
import { ownsDiscoveredCloseSummary } from './session-close-summary-owner.js'
import type { IpcMainInvokeEvent } from 'electron'
import type { PtySession } from './pty-session.js'
import { isForkSessionId } from './copilot-rpc.js'
import {
  catalogNativeKey,
  isCatalogTab,
  normalizeSessionSummary,
} from './desktop-session-catalog.js'
import type { SessionCatalogCache } from './session-catalog.js'
import {
  type CopilotSessionName,
  MAX_COPILOT_NAME_CHARS,
} from './session-name-sync.js'
import {
  setTabSessionId as updateTabSessionId,
  type TabsState,
} from './session-tab-machine.js'
import type { RestoredTab } from './types.js'
import {
  ALLOWED_CLOSE_SUMMARY_OWNERSHIP_DETAILS,
  writeAppLog,
  wsl,
} from './main.js'
import {
  configWritesBlocked,
  desktopConfig,
  setTabsState,
  tabsState,
} from './main-variables.js'
import { renameSessionTab } from './main-tab-selection.js'
import {
  managedTabs,
  shuttingDown,
} from './main-state.js'
import { knownReviewerSessionIds } from './main-reviewer-tasks.js'
import {
  forgetChatOwner,
  ownsSessionTerminal,
} from './main-session-windows.js'
import { wslSessionClient } from './main-session-start.js'
import {
  copilotNames,
  inputTransitionPending,
  knownSessionName,
  otherCliInput,
  promptDrafts,
  publishSessionNames,
  readSessionName,
  renamesSent,
} from './main-session-names.js'
import { persistProfileTabs } from './main-window-tray.js'
import {
  ambiguousCloseSummarySessions,
  discoveredCloseSummarySessions,
  unverifiedSwitchSources,
  verifiedCloseSummaryIds,
} from './main-other-cli.js'
import {
  closedNativeKey,
  desktopSessionArchive,
} from './main-session-catalog.js'

export const sessionCatalogCache: SessionCatalogCache = new Map()

// A tab can switch conversations in place. Keep its identity on first binding, but never
// carry its collection membership or overwrite its archived conversation on a later switch.
export function setTabSessionId(state: TabsState, tabId: string, lastSessionId: string | null): TabsState {
  const before = state.tabs.find(tab => tab.id === tabId)
  const next = updateTabSessionId(state, tabId, lastSessionId)
  const after = next.tabs.find(tab => tab.id === tabId)
  if (before?.lastSessionId && before.lastSessionId !== lastSessionId) {
    const session = managedTabs.get(tabId)?.session
    if (session) forgetChatOwner(session)
  }
  if (before?.catalogId && before.lastSessionId && after && catalogNativeKey(before) !== catalogNativeKey(after)) {
    after.catalogId = randomUUID()
  }
  return next
}

export function desktopCatalogId(tab: Pick<RestoredTab, 'catalogId'>): string {
  return tab.catalogId ??= randomUUID()
}

/** What a WSL summary was read for. Linux proved the owner while the CLI ran; afterwards only this is compared. */
interface WslSummaryTarget {
  profileId: string
  location: string
  worktree: string | undefined
  launchId: string
  cli: RestoredTab['cli']
}

interface CloseSummaryTarget {
  tabId: string
  catalogId: string
  nativeKey: string
  sessionId: string
  session: PtySession
  noteRevision: number | undefined
  catalogNoteRevision: number | undefined
  wsl?: WslSummaryTarget
}

export const CLOSE_SUMMARY_SAVE_FAILED = 'The session closed, but its summary could not be saved.'

export type CloseSummarySender = IpcMainInvokeEvent['sender']
export type CloseSummaryReady = CloseSummaryTarget & { preview: CloseSummaryPreview }

interface CloseSummaryRequest {
  sender: CloseSummarySender
  tabId: string
  requestId: string
  controller: AbortController
  ready?: CloseSummaryReady
  refine?: { selection: WslHistoryModel; deadline: number }
  refined?: CloseSummaryReady
}

export const closeSummaryRequests = new Map<CloseSummarySender, CloseSummaryRequest>()
export const summaryNoteRevisions = new Map<string, number>()

export function cancelCloseSummary(request: CloseSummaryRequest | undefined): void {
  if (!request || closeSummaryRequests.get(request.sender) !== request) return
  closeSummaryRequests.delete(request.sender)
  request.controller.abort()
}

export function cancelCloseSummaryForSender(sender: CloseSummarySender | undefined): void {
  if (sender) cancelCloseSummary(closeSummaryRequests.get(sender))
}

export function cancelCloseSummariesForTab(tabId: string): void {
  for (const request of [...closeSummaryRequests.values()]) {
    if (request.tabId === tabId) cancelCloseSummary(request)
  }
}

export function cancelAllCloseSummaries(): void {
  for (const request of [...closeSummaryRequests.values()]) cancelCloseSummary(request)
}

export function takeCloseSummary(tabId: string, token: string | undefined, sender?: CloseSummarySender): CloseSummaryReady | undefined {
  if (!sender) return undefined
  const request = closeSummaryRequests.get(sender)
  if (request?.tabId !== tabId) return undefined
  cancelCloseSummary(request)
  if (token && request.refined?.preview.token === token) return request.refined
  return request.ready?.preview.token === token ? request.ready : undefined
}

function safeCloseSummaryOwnershipDetail(detail: string | undefined): string {
  return detail && ALLOWED_CLOSE_SUMMARY_OWNERSHIP_DETAILS.has(detail) ? detail : 'unverified'
}

export async function verifyDiscoveredCloseSummary(
  session: PtySession,
  cli: 'codex' | 'antigravity',
  sessionId: string,
  signal?: AbortSignal,
  onDetail?: (detail: string) => void,
): Promise<boolean> {
  const launch = session.closeSummaryLaunch
  if (signal?.aborted) return false
  if (!launch || session.lastSessionId !== sessionId) { onDetail?.('session-changed'); return false }
  if (ambiguousCloseSummarySessions.has(session)) { onDetail?.('ambiguous'); return false }
  const pid = session.processId
  // After /exit the process can no longer supply evidence. Use only an ID this very PTY proved while it was running.
  if (!session.acceptsInput) {
    const verified = pid === null && verifiedCloseSummaryIds.get(session) === sessionId
    if (!verified) onDetail?.('exited-unverified')
    return verified
  }
  let probeDetail: string | undefined
  const owns = await ownsDiscoveredCloseSummary(cli, sessionId, pid, launch.env, signal, reason => { probeDetail ??= reason })
  if (signal?.aborted) return false
  if (!session.acceptsInput) { onDetail?.('exited-unverified'); return false }
  if (session.processId !== pid || session.lastSessionId !== sessionId) { onDetail?.('session-changed'); return false }
  if (ambiguousCloseSummarySessions.has(session)) { onDetail?.('ambiguous'); return false }
  if (owns) {
    verifiedCloseSummaryIds.set(session, sessionId)
    for (const [tabId, tab] of managedTabs) {
      if (tab.session === session && unverifiedSwitchSources.delete(tabId)) persistProfileTabs()
    }
  } else {
    verifiedCloseSummaryIds.delete(session)
    onDetail?.(safeCloseSummaryOwnershipDetail(probeDetail))
  }
  return owns
}

/**
 * The WSL form of the check below. It is local: it never asks Linux again and does not need a running CLI, so a
 * session that exits while the close dialog is open keeps the summary that was read from it.
 */
function matchesWslCloseSummary(request: Omit<CloseSummaryTarget, 'noteRevision' | 'catalogNoteRevision'>): boolean {
  const { session, sessionId, wsl: target } = request
  const tab = tabsState.tabs.find(tab => tab.id === request.tabId)
  const location = tab && desktopConfig.profiles.find(profile => profile.id === tab.workspaceProfileId)?.wsl
  return !!tab && !!target && !!location && managedTabs.get(tab.id)?.session === session && tab.catalogId === request.catalogId
    && isCatalogTab(tab, knownReviewerSessionIds) && !tab.invalidWslWorktree
    && session.lastSessionId === sessionId && tab.lastSessionId === sessionId && tab.cli === target.cli
    && wslLaunchIds.get(session) === target.launchId
    && tab.workspaceProfileId === target.profileId && location.name === tab.wslDistro && wslKey(location) === target.location
    && tab.wslWorktree?.path === target.worktree
    && catalogNativeKey({ ...tab, lastSessionId: sessionId }, location) === request.nativeKey
}

export async function matchesCloseSummarySession(
  request: Omit<CloseSummaryTarget, 'noteRevision' | 'catalogNoteRevision'>,
  signal?: AbortSignal,
  onReason?: (reason: string) => void,
): Promise<boolean> {
  const { session, sessionId } = request
  const tab = tabsState.tabs.find(tab => tab.id === request.tabId)
  if (request.wsl) {
    const matches = matchesWslCloseSummary(request)
    if (!matches) onReason?.('session-changed')
    return matches
  }
  if (!tab || managedTabs.get(tab.id)?.session !== session || tab.catalogId !== request.catalogId) {
    onReason?.('session-changed')
    return false
  }
  if (ambiguousCloseSummarySessions.has(session)) {
    onReason?.('ownership-unverified:ambiguous')
    return false
  }
  if (!tab.cli && session.acceptsInput) {
    await session.refreshSessionRecords()
    if (!session.sessionBindingReady || session.sessionBindingPending) {
      onReason?.('session-changed')
      return false
    }
  }
  if (discoveredCloseSummarySessions.has(session)) {
    if (tab.cli !== 'codex' && tab.cli !== 'antigravity') {
      onReason?.('session-changed')
      return false
    }
    let detail: string | undefined
    if (!await verifyDiscoveredCloseSummary(session, tab.cli, sessionId, signal, value => { detail ??= value })) {
      if (!signal?.aborted) onReason?.(`ownership-unverified:${safeCloseSummaryOwnershipDetail(detail)}`)
      return false
    }
  }
  const matches = session.lastSessionId === sessionId && catalogNativeKey({ ...tab, lastSessionId: sessionId }) === request.nativeKey
    && managedTabs.get(tab.id)?.session === session && !knownReviewerSessionIds.has(sessionId)
  if (!matches) onReason?.('session-changed')
  return matches
}

// A request's controller is also its revision. Even renaming to the same text invalidates it.
type TitleRequest = AbortController & { automatic?: true; copilotName?: CopilotSessionName | null }
export const titleRequests = new Map<string, TitleRequest>()

// A user-named file can be rewritten without changing its name. Even a
// previously observed name may hide several saves between polls. The
// timestamp alone cannot distinguish those from a metadata-only update.
function readyForHistoryTitle(tabId: string): boolean {
  const saved = copilotNames.get(tabId)
  const pending = renamesSent.get(tabId)
  if (!pending?.length || !saved?.value?.userNamed) return true

  // Keep genuinely delayed submissions when the file clearly predates
  // them. Around Enter, allow for coarse clocks and wait for a fresh
  // baseline even when the file still has its original name.
  const latest = pending.findLastIndex(entry => entry.at <= saved.mtimeMs + 2_000)
  if (latest < 0) return true
  if (Date.now() - pending[latest]!.at < 2_000) return false
  pending.splice(0, latest + 1)
  if (!pending.length) renamesSent.delete(tabId)
  return true
}

const titleErrors = {
  unavailable: 'Could not verify this chat. Wait until the session is idle and try again.',
  empty: 'No usable chat history yet. Send a request first.',
  pending: 'Wait for the last command to finish, then try again.',
  timeout: 'Naming the session timed out. Try again.',
}
type TitleResult = keyof typeof titleErrors | 'named' | HistoryTitleNotice | null

const automaticTitles = new WeakMap<PtySession, AutomaticSessionTitle>()

export function cancelAutomaticTitle(tabId: string): void {
  const session = managedTabs.get(tabId)?.session
  if (session) automaticTitles.get(session)?.stop()
  // A manual wand click must be able to claim the slot immediately, before the old promise settles.
  const pending = titleRequests.get(tabId)
  if (pending?.automatic) {
    pending.abort()
    titleRequests.delete(tabId)
  }
}

export function startAutomaticTitle(tabId: string, session: PtySession): AutomaticSessionTitle {
  const naming = new AutomaticSessionTitle(async controller => {
    const tab = tabsState.tabs.find(item => item.id === tabId)
    if (managedTabs.get(tabId)?.session !== session || ambiguousCloseSummarySessions.has(session)
      || !tab || !isCatalogTab(tab, knownReviewerSessionIds) || tab.issueDelivery || tab.renamePending) return 'done'
    const result = await requestHistoryTitle(tabId, { controller })
    if (result === 'named') return 'done'
    return result === null || result === 'timeout' ? 'later' : 'retry'
  }, () => {
    // Backspace after a caret move can hide a command. Wait through the existing rename guard
    // even when the reply arrives sooner, then verify the conversation and native name again.
    const draft = otherCliInput.get(tabId)?.draft ?? promptDrafts.get(tabId)
    return draft?.historyTitleDelayMs() ?? 0
  })
  automaticTitles.set(session, naming)
  return naming
}

export async function renameFromHistory(event: IpcMainInvokeEvent, tabId: string): Promise<string | HistoryTitleNotice | null> {
  cancelAutomaticTitle(tabId)
  const result = await requestHistoryTitle(tabId, { event })
  if (result && typeof result === 'object') return result
  return result && result !== 'named' ? titleErrors[result] : null
}

async function requestHistoryTitle(tabId: string, source: { event: IpcMainInvokeEvent } | { controller: AbortController }): Promise<TitleResult> {
  const event = 'event' in source ? source.event : undefined
  const sender = event?.sender
  const automatic = !event
  const deadline = performance.now() + 30_000
  const tab = tabsState.tabs.find(item => item.id === tabId)
  const session = managedTabs.get(tabId)?.session
  if (!tab || !session || !isCatalogTab(tab, knownReviewerSessionIds) || configWritesBlocked
    || inputTransitionPending(tabId) || ambiguousCloseSummarySessions.has(session)) return 'unavailable'
  if (titleRequests.has(tabId)) return null
  const selection = !automatic && tab.wslDistro ? effectiveHistoryModel(tab.workspaceProfileId) : undefined
  if (!tab.cli && promptDrafts.get(tabId)?.canNameFromHistory() === false) {
    return 'pending'
  }

  const controller: TitleRequest = 'controller' in source ? source.controller : new AbortController()
  if (automatic) controller.automatic = true
  titleRequests.set(tabId, controller)
  const cancel = () => controller.abort()
  const timeout = AbortSignal.timeout(30_000)
  const signal = AbortSignal.any([controller.signal, timeout])
  const idle = () => {
    const draft = otherCliInput.get(tabId)?.draft ?? promptDrafts.get(tabId)
    return session.acceptsInput && session.status === 'running'
      && (tab.cli || tab.wslDistro ? session.screenActivity : session.activity) === 'idle'
      && !draft?.explicitResumePending && !draft?.sessionPanelOpen && draft?.canNameFromHistory() !== false
      && !renamesSent.has(tabId)
  }
  const current = () => !signal.aborted && titleRequests.get(tabId) === controller
    && (event ? !event.sender.isDestroyed() && ownsSessionTerminal(event, tabId) : idle())
    && !inputTransitionPending(tabId) && !configWritesBlocked
    && managedTabs.get(tabId)?.session === session && !ambiguousCloseSummarySessions.has(session)
  const run = async (): Promise<TitleResult> => {
    if (!automatic && !session.lastSessionId && (tab.cli === 'codex' || tab.cli === 'antigravity')) {
      await session.refreshDiscoveredSessionId(signal)
    }
    if (!current()) return null
    const sessionId = session.lastSessionId
    if (!isForkSessionId(sessionId)) return 'empty'
    const live = tabsState.tabs.find(item => item.id === tabId)
    if (!live || !isCatalogTab(live, knownReviewerSessionIds) || live.lastSessionId !== sessionId) return 'unavailable'
    const catalogId = desktopCatalogId(live)
    const cli = live.cli ?? 'copilot'
    const matches = () => {
      const next = tabsState.tabs.find(item => item.id === tabId)
      return current() && session.lastSessionId === sessionId && next?.lastSessionId === sessionId
        && next.catalogId === catalogId && next.cli === live.cli && next.workspaceProfileId === live.workspaceProfileId
        && next.wslDistro === live.wslDistro && next.wslWorktree?.path === live.wslWorktree?.path
        && isCatalogTab(next, knownReviewerSessionIds)
    }
    // Auto names are Desktop labels only. Never queue /rename or set a native user name.
    const applyAutomatic = (title: string): TitleResult => {
      const next = tabsState.tabs.find(item => item.id === tabId)
      if (!next || next.renamePending || (!next.cli && !next.autoTitle) || !matches()) return null
      if (title === next.title) return 'named'
      setTabsState({ ...tabsState, tabs: tabsState.tabs.map(item => item === next ? { ...item, title } : item) })
      publishSessionNames(true)
      return 'named'
    }
    const nativeName = () => automatic && cli === 'copilot' ? knownSessionName(live)?.name.slice(0, MAX_COPILOT_NAME_CHARS) : undefined
    let title: string | null
    let notice: HistoryTitleNotice | undefined
    if (live.wslDistro) {
      const profile = desktopConfig.profiles.find(item => item.id === live.workspaceProfileId)
      const launchId = wslLaunchIds.get(session)
      if (!launchId || !profile?.wsl || profile.wsl.name !== live.wslDistro || !session.acceptsInput) return 'unavailable'
      const location = wslKey(profile.wsl)
      const linuxCurrent = () => {
        const target = desktopConfig.profiles.find(item => item.id === profile.id)?.wsl
        return matches() && session.acceptsInput && wslLaunchIds.get(session) === launchId
          && target && target.name === live.wslDistro && wslKey(target) === location
      }
      const root = live.wslWorktree?.path
      const client = automatic ? wsl.existingSession(profile.id, root) : await wslSessionClient(profile, root, tabId)
      if (!client || (automatic && (!client.started || client.target.guid !== profile.wsl.guid
        || client.target.name !== profile.wsl.name || client.target.root !== (root ?? profile.wsl.root)))) return 'unavailable'
      if (!linuxCurrent()) return null
      if (cli === 'copilot') {
        // Unlike background name polling, this explicit request may reopen the Linux worker.
        if (!automatic) await client.open()
        if (!linuxCurrent()) return null
        if (!await readSessionName(tabId)) return 'unavailable'
        if (!linuxCurrent()) return null
        const existing = nativeName()
        if (existing) return applyAutomatic(existing)
        if (!readyForHistoryTitle(tabId)) return 'pending'
        controller.copilotName = knownSessionName(live) ?? null
      }
      const linuxSource = { cli, id: sessionId, launchId } as const
      title = await client.call({ op: 'session-title', source: linuxSource,
        ...(automatic ? { automaticProject: profile.wsl.root } : {}) })
      if (!linuxCurrent()) return null
      const result = selection?.title ? await askHistoryModel({
        tabId, profileId: profile.id, source: linuxSource, selection, action: 'title', worktree: root,
        deadline, signal, current: () => !!linuxCurrent(),
      }) : undefined
      if (!linuxCurrent()) return null
      if (cli === 'copilot' && !await readSessionName(tabId)) return 'unavailable'
      if (!linuxCurrent() || (automatic && (!client.started || wsl.existingSession(profile.id, root) !== client))) return null
      if (result && selection) {
        if ('text' in result && effectiveHistoryModel(profile.id) === selection) {
          title = result.text
          notice = { source: 'model' }
        } else notice = { source: 'local', reason: 'reason' in result ? result.reason : 'changed' }
      }
    } else {
      const launch = session.closeSummaryLaunch
      const nativeKey = catalogNativeKey(live)
      if (!launch || !nativeKey) return 'unavailable'
      const target = { tabId, catalogId, session, sessionId, nativeKey }
      if (!await matchesCloseSummarySession(target, signal)) return 'unavailable'
      if (!matches()) return null
      if (cli === 'copilot') {
        const confirmed = await readSessionName(tabId)
        if (automatic && !confirmed) return 'unavailable'
        if (!matches()) return null
        const existing = nativeName()
        if (existing) return applyAutomatic(existing)
        if (!readyForHistoryTitle(tabId)) return 'pending'
        controller.copilotName = knownSessionName(live) ?? null
      }
      title = await generateSessionTitle(cli, sessionId, launch, signal, automatic)
      if (!matches()) return null
      if (!await matchesCloseSummarySession(target, signal)) return 'unavailable'
      if (cli === 'copilot' && matches()) {
        const confirmed = await readSessionName(tabId)
        if (automatic && !confirmed) return 'unavailable'
      }
    }
    if (!matches()) return null
    const existing = nativeName()
    if (existing) return applyAutomatic(existing)
    // Only Claude's automatic name can be one the CLI saved itself, which may be longer than Desktop's three words.
    if (!title || !(automatic && cli === 'claude' ? validSavedTitle(title) : validSessionTitle(title))) return 'empty'
    if (automatic) return applyAutomatic(title)
    titleRequests.delete(tabId)
    renameSessionTab(tabId, title, cli === 'copilot'
      ? { session, sessionId, previous: controller.copilotName ?? null } : undefined)
    return notice ?? 'named'
  }
  sender?.on('did-navigate', cancel)
  sender?.on('destroyed', cancel)
  sender?.on('render-process-gone', cancel)
  try {
    // An ownership probe may still be awaiting filesystem IO after cancellation.
    const stopped = new Promise<null>(resolve => signal.addEventListener('abort', () => resolve(null), { once: true }))
    const result = await Promise.race([run().catch(() => 'unavailable' as const), stopped])
    return timeout.aborted ? 'timeout' : controller.signal.aborted ? null : result
  } finally {
    sender?.removeListener('did-navigate', cancel)
    sender?.removeListener('destroyed', cancel)
    sender?.removeListener('render-process-gone', cancel)
    if (titleRequests.get(tabId) === controller) titleRequests.delete(tabId)
  }
}

/** Upgrade only an issued local preview. The original token still saves exactly what was shown if Confirm raced the upgrade. */
export async function refineCloseSummary(sender: CloseSummarySender, tabId: string, requestId: string, token: string): Promise<CloseSummaryPreview | null> {
  const request = closeSummaryRequests.get(sender)
  const local = request?.ready
  if (!request?.refine || !local?.wsl || request.requestId !== requestId || request.tabId !== tabId || local.preview.token !== token) return null
  const { selection, deadline } = request.refine
  delete request.refine
  const { cli, launchId, profileId, worktree } = local.wsl
  const current = () => closeSummaryRequests.get(sender) === request && !sender.isDestroyed() && !shuttingDown()
    && !ambiguousCloseSummarySessions.has(local.session) && matchesWslCloseSummary(local)
  if (!current()) return null
  const result = await askHistoryModel({
    tabId, profileId, worktree, selection, action: 'summary', deadline, signal: request.controller.signal,
    source: { cli: cli ?? 'copilot', id: local.sessionId, launchId },
    current: () => current() && local.session.acceptsInput,
  })
  if (!current()) return null
  if ('reason' in result || !local.session.acceptsInput || effectiveHistoryModel(profileId) !== selection) {
    return { ...local.preview, historyModel: 'reason' in result ? result.reason : 'changed' }
  }
  const preview: CloseSummaryPreview = { text: result.text, source: 'model', token: randomUUID(),
    ...(local.preview.previous ? { previous: local.preview.previous } : {}) }
  request.refined = { ...local, preview }
  return preview
}

/** Settles with `work` or drops a late offline read as soon as the signal aborts. */
function untilAborted<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  work.catch(() => {})
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new Error('Cancelled'))
    if (signal.aborted) return stop()
    signal.addEventListener('abort', stop, { once: true })
    void work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop))
  })
}

/**
 * The offline summary of a WSL session, read by its own Linux worker. Closing never connects to Linux or starts a
 * distribution: without a live connection there is no summary.
 */
async function linuxCloseSummary(target: CloseSummaryTarget & { wsl: WslSummaryTarget }, signal: AbortSignal): Promise<CloseSummaryResult | null> {
  const { profileId, worktree, launchId, cli } = target.wsl
  const location = desktopConfig.profiles.find(profile => profile.id === profileId)?.wsl
  const client = wsl.existingSession(profileId, worktree)
  const connected = () => !!location && !!client && client.started && wsl.existingSession(profileId, worktree) === client
    && client.target.guid === location.guid && client.target.name === location.name && client.target.root === (worktree ?? location.root)
  if (!location || !client || !connected()) return null
  const text = await untilAborted(client.call({ op: 'session-summary',
    source: { cli: cli ?? 'copilot', id: target.sessionId, launchId }, project: location.root }), signal)
  if (!connected() || typeof text !== 'string') return null
  // The worker is not trusted with what Desktop stores: the same limits as a summary the person types.
  let summary: string
  try { summary = normalizeSessionSummary(text) } catch { return null }
  return summary ? { text: summary, source: 'local' } : null
}

export async function prepareCloseSummary(sender: CloseSummarySender, tabId: string, requestId: string): Promise<CloseSummaryPreview | null> {
  cancelCloseSummaryForSender(sender)
  if (sender.isDestroyed() || shuttingDown()) return null
  const tab = tabsState.tabs.find(tab => tab.id === tabId)
  if (!tab) return null
  const session = managedTabs.get(tabId)?.session
  const launch = session?.closeSummaryLaunch
  const cli = tab.cli ?? 'copilot'
  // A WSL session has no host launch. Its summary is read in Linux, for the launch that is running there.
  const location = tab.wslDistro ? desktopConfig.profiles.find(profile => profile.id === tab.workspaceProfileId)?.wsl : undefined
  const launchId = session && wslLaunchIds.get(session)
  const linux: WslSummaryTarget | undefined = location && location.name === tab.wslDistro && launchId && session?.acceptsInput && !tab.invalidWslWorktree
    ? { profileId: tab.workspaceProfileId, location: wslKey(location), worktree: tab.wslWorktree?.path, launchId, cli: tab.cli } : undefined
  if (!session || (tab.wslDistro ? !linux : !launch) || !isCatalogTab(tab, knownReviewerSessionIds) || ambiguousCloseSummarySessions.has(session)
    || configWritesBlocked) {
    const reason = session && ambiguousCloseSummarySessions.has(session) ? 'ownership-unverified:ambiguous' : 'not-eligible'
    void writeAppLog(`Close summary unavailable (${cli}): ${reason}`).catch(() => {})
    return null
  }
  const selection = linux ? effectiveHistoryModel(linux.profileId) : undefined
  const deadline = performance.now() + 30_000
  const request: CloseSummaryRequest = { sender, tabId, requestId, controller: new AbortController() }
  closeSummaryRequests.set(sender, request)
  const timeout = AbortSignal.timeout(30_000)
  const signal = AbortSignal.any([request.controller.signal, timeout])
  const isSuppressed = () =>
    request.controller.signal.aborted || closeSummaryRequests.get(sender) !== request || sender.isDestroyed() || shuttingDown()
  const reportUnavailable = (reason: string) => {
    if (isSuppressed()) return
    void writeAppLog(`Close summary unavailable (${cli}): ${reason}`).catch(() => {})
  }
  try {
    if (session.lastSessionId === null && (tab.cli === 'codex' || tab.cli === 'antigravity')) {
      // In WSL this asks the Linux worker, which can take longer to give up than the dialog waits.
      await untilAborted(session.refreshDiscoveredSessionId(signal), signal)
    }
    if (timeout.aborted && !request.controller.signal.aborted) { reportUnavailable('timeout'); return null }
    if (isSuppressed()) return null
    const sessionId = session.lastSessionId
    if (managedTabs.get(tabId)?.session !== session) { reportUnavailable('session-changed'); return null }
    if (!isForkSessionId(sessionId)) { reportUnavailable('no-session-id'); return null }
    const nativeKey = catalogNativeKey({ ...tab, lastSessionId: sessionId }, linux && location)
    if (!nativeKey) { reportUnavailable('not-eligible'); return null }
    const catalogId = desktopCatalogId(tab)
    // The note revisions are read before the first await, so a summary the person saves meanwhile wins.
    const target: CloseSummaryTarget = {
      tabId, catalogId, nativeKey, sessionId, session,
      noteRevision: summaryNoteRevisions.get(nativeKey), catalogNoteRevision: summaryNoteRevisions.get(catalogId),
      ...(linux ? { wsl: linux } : {}),
    }
    const archive = desktopSessionArchive()
    const inherited = archive.closed.find(row => closedNativeKey(row) === nativeKey)
    const previous = archive.summaries[catalogId] ?? (inherited ? archive.summaries[inherited.id] : undefined)
    let matchReason: string | undefined
    if (!await matchesCloseSummarySession(target, signal, reason => { matchReason ??= reason })) {
      reportUnavailable(timeout.aborted ? 'timeout' : (matchReason ?? 'session-changed'))
      return null
    }
    signal.throwIfAborted()
    const summary = target.wsl ? await linuxCloseSummary({ ...target, wsl: target.wsl }, signal)
      : await generateCloseSummary(cli, sessionId, launch!, signal)
    if (timeout.aborted && !request.controller.signal.aborted) { reportUnavailable('timeout'); return null }
    if (isSuppressed()) return null
    if (!summary) { reportUnavailable('empty-or-unsupported'); return null }
    matchReason = undefined
    if (!await matchesCloseSummarySession(target, signal, reason => { matchReason ??= reason })) {
      reportUnavailable(timeout.aborted ? 'timeout' : (matchReason ?? 'session-changed'))
      return null
    }
    if (timeout.aborted && !request.controller.signal.aborted) { reportUnavailable('timeout'); return null }
    if (isSuppressed() || signal.aborted) return null
    const preview: CloseSummaryPreview = { ...summary, token: randomUUID(), ...(previous ? { previous } : {}) }
    if (selection?.summary && summary.source === 'local' && effectiveHistoryModel(tab.workspaceProfileId) === selection) {
      request.refine = { selection, deadline }
      preview.historyModel = 'pending'
    }
    request.ready = { ...target, preview }
    return preview
  } catch {
    reportUnavailable(timeout.aborted ? 'timeout' : 'error')
    return null
  } finally {
    if (!request.ready) cancelCloseSummary(request)
  }
}
