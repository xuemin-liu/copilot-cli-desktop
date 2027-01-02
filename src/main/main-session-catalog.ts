/**
 * The catalog of saved sessions: archives of closed sessions, opening, reopening and resuming them, previews of
 * a transfer, and the session history list.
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
import { wslLaunchIds } from './wsl-session.js'
import { checkDistribution } from './wsl-process.js'
import {
  localFolder,
  wslKey,
} from './wsl-location.js'
import { readTransfer } from './session-transfer.js'
import {
  type SessionTransfer,
  validateTransfer,
} from './session-transfer-format.js'
import { stat } from 'node:fs/promises'
import {
  isAbsolute,
  join,
} from 'node:path'
import { dialog } from 'electron'
import {
  type CollectionAction,
  collectionAliases,
  editCollections,
  resolveMembers,
} from './session-collections.js'
import {
  antigravityConversationInFolder,
  claudeSessionCwd,
  codexSessionCwd,
} from './agent-cli.js'
import {
  type SessionCli,
  sessionCliLabel,
} from './session-cli.js'
import { isForkSessionId } from './copilot-rpc.js'
import {
  catalogNativeKey,
  closeBinding,
  type ClosedDesktopSession,
  type CloseIntent,
  type DesktopSessionArchive,
  type DesktopSessionRow,
  type DesktopSessionsPage,
  isCatalogTab,
  normalizeSessionSummary,
  pageDesktopSessions,
  readDesktopSessionArchive,
  readDesktopSessionQuery,
  type RecentClose,
  recordDesktopSessionClose,
  sessionTriageForAction,
  snoozeExpired,
} from './desktop-session-catalog.js'
import { readRestoredTabs } from './desktop-config.js'
import { copilotSessionRoot } from './session-fork.js'
import { readSessionStart } from './session-store-discovery.js'
import {
  listStoredSessions,
  readStoredSession,
  type StoredSession,
  storedSessionCwd,
} from './session-catalog.js'
import { MAX_MAX_SESSION_TABS } from './session-tab-limit.js'
import {
  listLinkedWorktrees,
  resolveLinkedWorktree,
  sameFolderOnDisk,
} from './git-discovery.js'
import type { DesktopSessionTab } from './types.js'
import { realPathNative } from './real-path.js'
import {
  isSameOrInside,
  samePath,
} from './host-path.js'
import { regularTabCount } from './session-tab-machine.js'
import type {
  DesktopState,
  RestoredTab,
  SessionHistoryEntry,
  WorkspaceProfile,
} from './types.js'
import {
  otherCliLaunchResolution,
  persistConfig,
  sameOrInside,
  sessionFolderChecks,
  writeProfileTabsIntoConfig,
  wsl,
} from './main.js'
import {
  configWritesBlocked,
  desktopConfig,
  mainWindow,
  tabsState,
} from './main-variables.js'
import { restartSessionTab } from './main-session-restart-run.js'
import {
  addDormantSessionTab,
  startDormantTab,
} from './main-dormant-tabs.js'
import {
  restoreClosePosition,
  resumeWslCatalogSession,
} from './main-session-reopen.js'
import {
  managedTabs,
  pendingProfileRestores,
  profilesWithSessionTabs,
  shuttingDown,
  unrestoredProfileTabs,
} from './main-state.js'
import {
  isAmbiguousUnboundReviewerTabForProfile,
  knownReviewerSessionIds,
} from './main-reviewer-tasks.js'
import {
  snapshot,
  syncWorkspaceState,
} from './main-session-windows.js'
import {
  activateWorkspace,
  assertSavedTabCapacity,
  confirmWslWorktree,
  SessionCapacityError,
} from './main-session-start.js'
import {
  activateSessionTab,
  generatedRenames,
  inputTransitionPending,
} from './main-session-names.js'
import {
  recipientTabs,
  sameSessionRecipient,
} from './main-desktop-sends.js'
import {
  closeSessionTab,
  provisionalCatalogTabs,
  withSessionWorktree,
} from './main-session-close.js'
import { checkCatalogTarget } from './main-session-restart.js'
import {
  isCopilotResolved,
  persistProfileTabs,
} from './main-window-tray.js'
import {
  ambiguousCloseSummarySessions,
  unverifiedSwitchSources,
} from './main-other-cli.js'
import { restoreTabsForProfile } from './main-workspaces.js'
import {
  desktopCatalogId,
  matchesCloseSummarySession,
  sessionCatalogCache,
  summaryNoteRevisions,
} from './main-close-summary.js'
import {
  protectHistoryRedraws,
  switchRecipients,
} from './main-agent-switch.js'

let cachedSessionArchive: { source: unknown; archive: DesktopSessionArchive } | null = null

export function desktopSessionArchive(): DesktopSessionArchive {
  const source = desktopConfig.sessionArchive
  if (cachedSessionArchive && cachedSessionArchive.source === source) return cachedSessionArchive.archive
  const archive = readDesktopSessionArchive(source, readRestoredTabs)
  cachedSessionArchive = { source, archive }
  return archive
}

export function editDesktopSessionArchive(): DesktopSessionArchive {
  const archive = desktopSessionArchive()
  return { ...archive, summaries: { ...archive.summaries }, ...(archive.triage ? { triage: { ...archive.triage } } : {}) }
}

export function archiveSessionClose(row: ClosedDesktopSession, tabId: string, intent?: CloseIntent): DesktopSessionArchive {
  const archive = editDesktopSessionArchive()
  const native = closedNativeKey(row)
  // A final scan can change the catalog ID. Only the live tab ID identifies the closing tab.
  const others = new Set<string>()
  if (native && archive.triage) {
    for (const entry of openCatalogSessions()) {
      if (entry.kind === 'live' && entry.tab.id === tabId) continue
      if (openNativeKey(entry) === native) others.add(entry.id)
    }
  }
  recordDesktopSessionClose(archive, row, intent, others)
  return archive
}

export async function closedCatalogSession(tab: DesktopSessionTab, sessionId: string | null, processCwd: string | null | undefined,
  copilotRoot: string): Promise<ClosedDesktopSession | null> {
  const profile = desktopConfig.profiles.find(entry => entry.id === tab.workspaceProfileId)
  if (!profile || !!profile.wsl !== !!tab.wslDistro) return null
  if (profile.wsl) {
    if (tab.invalidWslWorktree || !isForkSessionId(sessionId)) return null
    return {
      id: tab.lastSessionId && tab.lastSessionId !== sessionId ? randomUUID() : desktopCatalogId(tab),
      workspaceId: profile.id, workspaceName: profile.name.slice(0, 200), workspacePath: null, wsl: { ...profile.wsl },
      cwd: tab.wslWorktree?.path ?? profile.wsl.root, closedAt: Date.now(),
      tab: {
        title: tab.title.slice(0, 200), lastSessionId: sessionId, lastActivityAt: tab.lastActivityAt,
        ...(tab.wslWorktree ? { wslWorktree: tab.wslWorktree } : {}),
        ...(switchRecipients.has(tab.id) ? { switched: true as const } : {}),
        ...(unverifiedSwitchSources.get(tab.id) === sessionId ? { unverifiedDiscovery: true as const } : {}),
        ...(tab.renamePending && !generatedRenames.has(tab.id) && tab.lastSessionId === sessionId ? { renamePending: true as const } : {}),
        ...(tab.cli ? { cli: tab.cli } : {}),
        ...(tab.otherCliConfig ? { otherCliConfig: tab.otherCliConfig } : {}),
        ...(tab.sessionPermissionPreset ? { sessionPermissionPreset: tab.sessionPermissionPreset } : {}),
        ...(tab.sessionPermissionMode ? { sessionPermissionMode: tab.sessionPermissionMode } : {}),
        ...(tab.privateOverrides ? { privateOverrides: true } : {}),
        ...(tab.userInteractive === true && !tab.sideChat && tab.issueDelivery !== true ? { userInteractive: true as const } : {}),
        ...(tab.autoTitle !== undefined ? { autoTitle: tab.autoTitle } : {}),
      },
    }
  }
  if (sessionId && knownReviewerSessionIds.has(sessionId)) return null
  const workspacePath = profile.path
  let worktree = [tab.launchWorktreePath, tab.worktree?.path].find(path => path && isAbsolute(path))
  // Copilot can update the saved cwd after its initial session.start record. Resume reads the same value.
  let storedCwd = !tab.cli && isForkSessionId(sessionId)
    ? await storedSessionCwd(copilotRoot, sessionId).catch(() => null) : null
  if (storedCwd && !isAbsolute(storedCwd)) storedCwd = null
  if (storedCwd && worktree && !isSameOrInside(storedCwd, worktree)) {
    const [realCwd, realWorktree] = await Promise.all([realPathNative(storedCwd).catch(() => null), realPathNative(worktree).catch(() => null)])
    if (!realCwd || !realWorktree || !isSameOrInside(realCwd, realWorktree)) storedCwd = null
  }
  const reportedCwd = storedCwd ?? [processCwd, tab.sessionCwd].find(path =>
    path && isAbsolute(path) && (!worktree || isSameOrInside(path, worktree)))
  if (tab.launchWorktree && !worktree && reportedCwd && !samePath(reportedCwd, workspacePath)) {
    // The final ID scan can win before the PTY has reported the folder or attached a worktree to the tab.
    const realCwd = await realPathNative(reportedCwd).catch(() => null)
    if (realCwd) {
      const linked = await resolveLinkedWorktree(workspacePath, realCwd).catch(() => null)
      const containing = linked ? [] : await listLinkedWorktrees(workspacePath, { max: Number.POSITIVE_INFINITY }).catch(() => [])
      worktree = linked?.root ?? containing.filter(entry => isSameOrInside(realCwd, entry.root))
        .sort((a, b) => b.root.length - a.root.length)[0]?.root
    }
  }
  const cwd = tab.launchWorktree && !worktree ? null : reportedCwd ?? worktree ?? workspacePath
  return {
    // A final store scan during stop may discover a different conversation before its event arrives.
    id: tab.lastSessionId && catalogNativeKey(tab) !== catalogNativeKey({ ...tab, lastSessionId: sessionId })
      ? randomUUID() : desktopCatalogId(tab),
    workspaceId: profile.id, workspaceName: profile.name.slice(0, 200), workspacePath, cwd,
    closedAt: Date.now(),
    tab: {
      title: tab.title.slice(0, 200), lastSessionId: sessionId, lastActivityAt: tab.lastActivityAt,
      ...(switchRecipients.has(tab.id) ? { switched: true as const } : {}),
      ...(unverifiedSwitchSources.get(tab.id) === sessionId ? { unverifiedDiscovery: true as const } : {}),
      ...(tab.cli ? { cli: tab.cli } : {}),
      ...(tab.otherCliConfig ? { otherCliConfig: tab.otherCliConfig } : {}),
      ...(tab.sessionPermissionPreset ? { sessionPermissionPreset: tab.sessionPermissionPreset } : {}),
      ...(tab.sessionPermissionMode ? { sessionPermissionMode: tab.sessionPermissionMode } : {}),
      ...(worktree ? { launchWorktreePath: worktree } : {}),
      launchWorktree: false,
      ...(tab.privateOverrides ? { privateOverrides: true } : {}),
      ...(tab.userInteractive === true && !tab.sideChat && tab.issueDelivery !== true ? { userInteractive: true as const } : {}),
      ...(tab.autoTitle !== undefined ? { autoTitle: tab.autoTitle } : {}),
    },
  }
}

type OpenCatalogSession = { id: string; profile: WorkspaceProfile } & (
  { kind: 'live'; tab: DesktopSessionTab } | { kind: 'saved'; tab: RestoredTab }
)

export function coldCatalogTabs(profile: WorkspaceProfile): RestoredTab[] {
  return unrestoredProfileTabs.get(profile.id) ?? (profilesWithSessionTabs.has(profile.id) ? [] : profile.tabs)
}

export function openCatalogSessions(): OpenCatalogSession[] {
  const rows: OpenCatalogSession[] = []
  for (const profile of desktopConfig.profiles) {
    for (const tab of tabsState.tabs) {
      if (tab.workspaceProfileId === profile.id && !!profile.wsl === !!tab.wslDistro && isCatalogTab(tab, knownReviewerSessionIds)) {
        rows.push({ id: desktopCatalogId(tab), kind: 'live', profile, tab })
      }
    }
    for (const tab of coldCatalogTabs(profile)) {
      if (!tab.sideChat && (profile.wsl || !tab.lastSessionId || !knownReviewerSessionIds.has(tab.lastSessionId))) {
        rows.push({ id: desktopCatalogId(tab), kind: 'saved', profile, tab })
      }
    }
  }
  return rows
}

export function catalogWorkspace(row: ClosedDesktopSession): WorkspaceProfile | undefined {
  return desktopConfig.profiles.find(profile => profile.id === row.workspaceId && (row.wsl
    ? !!profile.wsl && wslKey(profile.wsl) === wslKey(row.wsl)
    : !profile.wsl && samePath(profile.path, row.workspacePath)))
}

/** An explicit export may start the original distribution, never a worker for a removed or substituted workspace. */
async function previewWslTransfer(id: string, entry?: OpenCatalogSession, closed?: ClosedDesktopSession): Promise<SessionTransfer> {
  const profile = entry?.profile ?? (closed && catalogWorkspace(closed))
  const tab = entry?.tab ?? closed?.tab
  const live = entry?.kind === 'live' ? entry.tab : undefined
  const stale = 'The WSL conversation or its workspace changed. Reopen Sessions and try again.'
  if (!tab || !profile?.wsl || tab.sideChat || tab.invalidWslWorktree || (closed && closed.wsl?.name !== profile.wsl.name)
    || (live && (!isCatalogTab(live, knownReviewerSessionIds) || live.wslDistro !== profile.wsl.name || inputTransitionPending(live.id)))) throw new Error(stale)
  const cli = tab.cli ?? 'copilot'
  const manual: SessionTransfer = { version: 1, cli, partial: true, text: '' }
  const sessionId = tab.lastSessionId
  const native = catalogNativeKey(tab, profile.wsl)
  const session = live && managedTabs.get(live.id)?.session
  const launchId = session?.acceptsInput ? wslLaunchIds.get(session) : null
  const worktree = tab.wslWorktree
  const location = { ...profile.wsl }
  const cwd = worktree?.path ?? location.root
  if (!native || !isForkSessionId(sessionId) || ('unverifiedDiscovery' in tab && tab.unverifiedDiscovery)
    || (live && unverifiedSwitchSources.get(live.id) === sessionId)
    || (session && ambiguousCloseSummarySessions.has(session))) return manual
  if (live && ['running', 'approval-needed'].includes(live.status) && !launchId) throw new Error(stale)
  if (launchId === undefined || (closed && closed.cwd !== cwd)) throw new Error(stale)
  const check = () => {
    const matches = openCatalogSessions().filter(row => row.id === id || openNativeKey(row) === native)
    const archived = desktopSessionArchive().closed.filter(row => row.id === id || closedNativeKey(row) === native)
    const current = entry ? matches[0] : archived[0]
    if (shuttingDown() || !current || current.id !== id || (entry
      ? matches.length !== 1 || matches[0]?.kind !== entry.kind || matches[0].profile !== profile
      : matches.length || archived.length !== 1 || !closed || closeBinding(archived[0]!) !== closeBinding(closed))
      || (live && (matches[0]?.kind !== 'live' || matches[0].tab.id !== live.id || inputTransitionPending(live.id)
        || matches[0].tab.status !== live.status || managedTabs.get(live.id)?.session !== session
        || (session && (!sameSessionRecipient(live.id, session, sessionId) || (session.acceptsInput ? wslLaunchIds.get(session) : null) !== launchId))))) {
      throw new Error(stale)
    }
    checkCatalogTarget(current.tab, profile, { profile, native, location, cwd })
  }
  const verify = async () => {
    check()
    await checkDistribution(location)
    check()
    if (worktree) {
      const linked = await confirmWslWorktree(profile, cwd, live?.id)
      if (!linked || linked.branch !== worktree.branch) throw new Error('The original WSL worktree is unavailable or has changed.')
      check()
    }
  }
  await verify()
  const data = await wsl.forSession(profile.id, worktree?.path).call({ op: 'session-export', source: { cli, id: sessionId, launchId } })
  await verify()
  if (!data) return manual
  if (data.cli !== cli) throw new Error(stale)
  return data.text === '' ? manual : validateTransfer(data)
}

// Resolve a catalog entry again here. The renderer never supplies a native ID, store path or working directory.
export async function previewSessionTransfer(id: string, verifiedFolder?: string): Promise<SessionTransfer> {
  const entry = openCatalogSessions().find(item => item.id === id)
  const closed = entry ? undefined : desktopSessionArchive().closed.find(item => item.id === id)
  const tab = entry?.tab ?? closed?.tab
  if (entry?.profile.wsl || closed?.wsl) return previewWslTransfer(id, entry, closed)
  const workspace = entry?.profile.path ?? closed?.workspacePath
  const saved = entry?.kind === 'saved' ? entry.tab : closed?.tab
  if (!tab || !workspace || !isCatalogTab(tab, knownReviewerSessionIds)
    || (saved && isAmbiguousUnboundReviewerTabForProfile(workspace, saved, copilotSessionRoot(process.env)))) {
    throw new Error('This session is unavailable for transfer.')
  }
  const cli = tab.cli ?? 'copilot'
  const manual: SessionTransfer = { version: 1, cli, partial: true, text: '' }
  const live = entry?.kind === 'live' ? entry.tab : null
  const session = live && managedTabs.get(live.id)?.session
  const sessionId = tab.lastSessionId
  const cwd = closed ? closed.cwd : verifiedFolder ?? live?.sessionCwd ?? live?.worktree?.path ?? tab.launchWorktreePath
    ?? (tab.launchWorktree ? null : session?.closeSummaryLaunch?.cwd ?? workspace)
  const nativeKey = catalogNativeKey(tab)
  if (!isForkSessionId(sessionId) || !cwd || !nativeKey || (live && !session && live.status !== 'dormant')) return manual
  const verified = async (): Promise<boolean> => {
    if (shuttingDown() || knownReviewerSessionIds.has(sessionId)) return false
    if (live && session) {
      return matchesCloseSummarySession({ tabId: live.id, catalogId: id, nativeKey, sessionId, session })
    }
    const current = openCatalogSessions().find(item => item.id === id)
    if (closed) return !current && desktopSessionArchive().closed.some(item => item.id === id && closedNativeKey(item) === nativeKey)
    return !!current && current.kind === entry?.kind && openNativeKey(current) === nativeKey
      && (current.kind === 'saved' || current.tab.status === 'dormant')
  }
  try {
    if (!await verified()) return manual
    const preview = await readTransfer(cli, sessionId, cwd, session?.closeSummaryLaunch?.env ?? process.env)
    return preview && await verified() ? preview : manual
  } catch {
    // A missing, stale or unsupported store may still be handed off with user-written notes.
    return manual
  }
}

export function listDesktopSessions(filter: unknown): DesktopSessionsPage {
  const query = readDesktopSessionQuery(filter)
  let archiveError: string | null = null
  let archive = readDesktopSessionArchive(undefined, readRestoredTabs)
  try { archive = desktopSessionArchive() }
  catch (error) { archiveError = error instanceof Error ? error.message : String(error) }
  const { rows, aliases } = catalogRows(archive)
  const now = Date.now()
  void retireElapsedSnoozes(archive, now)
  return pageDesktopSessions(rows, query, archiveError, archive, aliases, now)
}

export function openNativeKey(entry: OpenCatalogSession) {
  return catalogNativeKey(entry.tab, entry.profile.wsl)
}

export function closedNativeKey(row: ClosedDesktopSession) {
  return catalogNativeKey(row.tab, row.wsl)
}

function catalogRows(archive: DesktopSessionArchive) {
  const allOpen = openCatalogSessions()
  const aliases = collectionAliases(new Map(allOpen.map(row => [row.id, openNativeKey(row)])),
    new Map(archive.closed.map(row => [row.id, closedNativeKey(row)])))
  const openIds = new Set(allOpen.map(row => row.id))
  const openNative = new Set(allOpen.map(openNativeKey).filter(key => key !== null))
  const closedByNative = new Map(archive.closed.map(row => [closedNativeKey(row), row.id]))
  const rows: DesktopSessionRow[] = allOpen.map(({ id, profile, tab, kind }) => {
    const native = catalogNativeKey(tab, profile.wsl)
    const archivedId = native ? closedByNative.get(native) : undefined
    const openBlocked = !profile.wsl ? null : tab.invalidWslWorktree ? 'The saved Linux worktree is invalid.'
      : !isForkSessionId(tab.lastSessionId) ? 'Desktop has no saved Linux conversation ID.'
        : kind === 'live' && tab.status === 'stopping' ? 'Wait for the session to stop.' : null
    return { id, title: tab.title, workspaceId: profile.id, workspaceName: profile.name, cli: tab.cli ?? 'copilot',
      ...(profile.wsl ? { wsl: { distro: profile.wsl.name, cwd: tab.wslWorktree?.path ?? profile.wsl.root } } : {}),
      ...(kind === 'live' ? { tabId: tab.id, status: tab.status } : { status: 'dormant' as const }), lastActivityAt: tab.lastActivityAt ?? null, closedAt: null,
      summary: archive.summaries[id] ?? (archivedId ? archive.summaries[archivedId] : undefined) ?? '', openBlocked }
  })
  for (const row of archive.closed) {
    const native = closedNativeKey(row)
    if (openIds.has(row.id) || (native && openNative.has(native))
      || (!row.wsl && row.tab.lastSessionId && knownReviewerSessionIds.has(row.tab.lastSessionId))) continue
    const profile = catalogWorkspace(row)
    rows.push({ id: row.id, title: row.tab.title, workspaceId: row.workspaceId, workspaceName: profile?.name ?? row.workspaceName,
      ...(row.wsl ? { wsl: { distro: profile?.wsl?.name ?? row.wsl.name, cwd: row.cwd ?? row.wsl.root } } : {}),
      cli: row.tab.cli ?? 'copilot', status: 'closed', lastActivityAt: row.tab.lastActivityAt ?? null, closedAt: row.closedAt,
      summary: archive.summaries[row.id] ?? '', openBlocked: !profile ? 'Original workspace is unavailable.'
        : !isForkSessionId(row.tab.lastSessionId) ? 'Desktop has no saved conversation ID.'
          : !row.cwd ? 'The original working folder is unknown.' : null })
  }
  return { rows, aliases, allOpen }
}

function saveCatalogIdentity(entry: OpenCatalogSession): void {
  if (entry.kind === 'saved' && !entry.profile.wsl && isAmbiguousUnboundReviewerTabForProfile(localFolder(entry.profile), entry.tab, copilotSessionRoot(process.env))) {
    throw new Error('This saved tab may be a legacy reviewer session.')
  }
  // A legacy tab may have received its first catalog UUID when the list was read.
  // Include that UUID in this same write, including partially restored profiles.
  writeProfileTabsIntoConfig()
  if (!entry.profile.tabs.some(tab => tab.catalogId === entry.id)) throw new Error('Wait for this session to finish loading.')
}

async function persistCatalogEdit(edit: (archive: DesktopSessionArchive) => void): Promise<void> {
  let previous: unknown
  let updated: DesktopSessionArchive | undefined
  await persistConfig(() => {
    const archive = editDesktopSessionArchive()
    edit(archive)
    previous = desktopConfig.sessionArchive
    desktopConfig.sessionArchive = updated = archive
  }, () => {
    if (updated && desktopConfig.sessionArchive === updated) desktopConfig.sessionArchive = previous
  })
}

export async function editSessionCollection(action: CollectionAction): Promise<void> {
  await persistCatalogEdit(archive => {
    const { rows, aliases, allOpen } = catalogRows(archive)
    const eligible = new Set(rows.map(row => row.id))
    archive.collections = editCollections(archive.collections, action, eligible, aliases)
    if (action.type === 'add') {
      const entry = allOpen.find(row => row.id === action.sessionId)
      if (entry) saveCatalogIdentity(entry)
    }
  })
}

export async function setSessionTriage(id: string, action: unknown): Promise<void> {
  await persistCatalogEdit(archive => {
    if (shuttingDown()) throw new Error('Desktop is closing.')
    const value = sessionTriageForAction(action, Date.now())
    const { rows, allOpen } = catalogRows(archive)
    if (rows.filter(row => row.id === id).length !== 1) throw new Error('That session is no longer available.')
    const open = allOpen.find(row => row.id === id)
    if (open) saveCatalogIdentity(open)
    const native = open && openNativeKey(open)
    const triage = archive.triage ??= {}
    // Clear stale aliases even when a second open tab currently prevents inheritance.
    // Its own catalog entry must never be changed by this edit.
    const openIds = new Set(allOpen.map(row => row.id))
    const retained = new Set(archive.closed.map(row => row.id))
    for (const row of archive.closed) {
      if (native && closedNativeKey(row) === native && !openIds.has(row.id)) delete triage[row.id]
    }
    for (const tab of tabsState.tabs) if (tab.catalogId) retained.add(tab.catalogId)
    for (const profile of desktopConfig.profiles) {
      for (const tab of profile.tabs) if (tab.catalogId) retained.add(tab.catalogId)
    }
    for (const tabs of unrestoredProfileTabs.values()) {
      for (const tab of tabs) if (tab.catalogId) retained.add(tab.catalogId)
    }
    for (const key of Object.keys(triage)) if (!retained.has(key)) delete triage[key]
    if (value) triage[id] = value
    else delete triage[id]
  })
  scheduleSessionWake()
}

let retiringSnoozes = false
async function retireElapsedSnoozes(archive: DesktopSessionArchive, now: number): Promise<void> {
  if (!archive.triage || retiringSnoozes || configWritesBlocked || shuttingDown()
    || !Object.values(archive.triage).some(entry => snoozeExpired(entry, now))) return
  retiringSnoozes = true
  // Reads already project elapsed entries as Active, even during recovery or after a disk failure.
  // Throwing inside the queued change skips the write if another edit won the race.
  const nothingDue = new Error('No elapsed snoozes to retire.')
  try {
    await persistCatalogEdit(current => {
      if (!current.triage || shuttingDown()) throw nothingDue
      const at = Date.now()
      let changed = false
      for (const [id, entry] of Object.entries(current.triage)) {
        if (!snoozeExpired(entry, at)) continue
        delete current.triage[id]
        changed = true
      }
      if (!changed) throw nothingDue
    })
  } catch (error) {
    if (error !== nothingDue) return // A later catalog read can retry a failed write.
  } finally {
    retiringSnoozes = false
  }
  // Another deadline may have passed while the preceding write was in flight.
  scheduleSessionWake()
}

let wakeTimer: NodeJS.Timeout | undefined
/** Keep the stored archive current even when Sessions is closed. Never start or resume a CLI. */
export function scheduleSessionWake(): void {
  clearTimeout(wakeTimer)
  if (configWritesBlocked || shuttingDown()) return
  let archive: DesktopSessionArchive
  try { archive = desktopSessionArchive() } catch { return }
  if (!archive.triage) return
  const now = Date.now()
  void retireElapsedSnoozes(archive, now)
  let next = Infinity
  for (const entry of Object.values(archive.triage)) {
    if (entry.state === 'snoozed' && entry.wakeAt > now) next = Math.min(next, entry.wakeAt)
  }
  if (next < Infinity) wakeTimer = setTimeout(scheduleSessionWake, Math.min(next - now, 2_147_483_647)).unref()
}

export function requireCollectionMember(collectionId: string, id: string): void {
  const archive = desktopSessionArchive()
  const item = archive.collections.find(collection => collection.id === collectionId)
  const { rows, aliases } = catalogRows(archive)
  const row = rows.find(candidate => candidate.id === id)
  if (!item || !row || !resolveMembers(item, aliases).has(id)) throw new Error('This session is no longer in the collection.')
  if (row.openBlocked) throw new Error(row.openBlocked)
  if (row.status === 'closed') {
    const closed = archive.closed.find(candidate => candidate.id === id)!
    const key = closedNativeKey(closed)
    if (!key || archive.closed.filter(candidate => closedNativeKey(candidate) === key).length !== 1) {
      throw new Error('The saved conversation is ambiguous.')
    }
  }
}

export async function saveDesktopSessionSummary(id: string, input: unknown): Promise<void> {
  const summary = normalizeSessionSummary(input)
  let previous: unknown
  let updated: ReturnType<typeof desktopSessionArchive> | undefined
  const revisions: Array<[string, number | undefined]> = []
  await persistConfig(() => {
    if (configWritesBlocked) throw new Error('Desktop settings are read-only until configuration recovery is complete.')
    const archive = editDesktopSessionArchive()
    const open = openCatalogSessions().find(row => row.id === id)
    const closed = archive.closed.find(row => row.id === id)
    if (!open && !closed) {
      throw new Error('That session is no longer in the list.')
    }
    const native = open ? openNativeKey(open) : closedNativeKey(closed!)
    for (const key of native ? [id, native] : [id]) {
      const revision = summaryNoteRevisions.get(key)
      revisions.push([key, revision])
      summaryNoteRevisions.set(key, (revision ?? 0) + 1)
    }
    previous = desktopConfig.sessionArchive
    // An empty value also overrides a summary from a previous Desktop tab of the same native conversation.
    archive.summaries[id] = summary
    desktopConfig.sessionArchive = updated = archive
  }, () => {
    if (desktopConfig.sessionArchive === updated) desktopConfig.sessionArchive = previous
    for (const [key, revision] of revisions) {
      if (revision === undefined) summaryNoteRevisions.delete(key)
      else summaryNoteRevisions.set(key, revision)
    }
  })
}

async function openExistingCatalogSession(entry: OpenCatalogSession, recent?: RecentClose): Promise<DesktopState> {
  if (entry.kind === 'live') return activateSessionTab(entry.tab.id)
  await pendingProfileRestores.get(entry.profile.id)
  const current = recent ? recentTarget(recent).open : openCatalogSessions().find(row => row.id === entry.id)
  if (!current) throw new Error('That session is no longer in the list.')
  if (current.kind === 'live') return activateSessionTab(current.tab.id)
  if (isAmbiguousUnboundReviewerTabForProfile(localFolder(current.profile), current.tab, copilotSessionRoot(process.env))) {
    throw new Error('This saved tab may be a legacy reviewer session.')
  }
  if (regularTabCount(tabsState) >= MAX_MAX_SESSION_TABS) throw new SessionCapacityError('Close a session tab to open this saved session.')
  const remaining = coldCatalogTabs(current.profile).filter(tab => tab !== current.tab)
  requireEnabledCli(current.tab.cli)
  const tabId = addDormantSessionTab(current.profile, current.tab, false)
  if (remaining.length) unrestoredProfileTabs.set(current.profile.id, remaining)
  else unrestoredProfileTabs.delete(current.profile.id)
  persistProfileTabs()
  return activateSessionTab(tabId)
}

export async function requireCatalogConversation(cli: SessionCli, id: string, cwd: string, env = process.env): Promise<void> {
  if (!isForkSessionId(id)) throw new Error('Desktop has no saved conversation ID.')
  if (cli === 'antigravity') {
    if (await antigravityConversationInFolder(id, cwd, env)) return
  } else {
    let recorded: string | null | undefined
    if (cli === 'claude') recorded = await claudeSessionCwd(id, env)
    else if (cli === 'codex') recorded = await codexSessionCwd(id, env)
    else {
      const root = copilotSessionRoot(env)
      const firstRecord = await readSessionStart(join(root, id, 'events.jsonl'))
      if (firstRecord) recorded = await storedSessionCwd(root, id)
    }
    if (recorded && isAbsolute(recorded) && (samePath(recorded, cwd) || await sameFolderOnDisk(recorded, cwd))) return
  }
  throw new Error(`${sessionCliLabel(cli)} has no readable copy of this conversation in its original folder.`)
}

export const pendingCatalogOpens = new Map<string, Promise<DesktopState>>()

export async function requireCatalogFolder(profile: WorkspaceProfile, workspacePath: string, cwd: string, worktreePath?: string): Promise<void> {
  if (profile.wsl || !desktopConfig.profiles.includes(profile) || !samePath(profile.path, workspacePath)) throw new Error('The original workspace is unavailable.')
  const linked = worktreePath ? await resolveLinkedWorktree(workspacePath, worktreePath).catch(() => null) : null
  if (worktreePath && !linked) throw new Error('The original Git worktree is unavailable.')
  const root = linked?.root ?? workspacePath
  const [realRoot, realCwd] = await Promise.all([realPathNative(root).catch(() => null), realPathNative(cwd).catch(() => null)])
  if (!realRoot || !realCwd || !await sessionFolderChecks.isDirectory(realCwd)) throw new Error('The original working folder is unavailable.')
  if (!isSameOrInside(realCwd, realRoot)) throw new Error('The original working folder is outside this workspace.')
}

export function recentTarget(recent: RecentClose) {
  const archive = desktopSessionArchive()
  const row = archive.closed.find(item => item.id === recent.id)
  if (!row || closeBinding(row) !== recent.binding || !archive.recentCloses?.some(item =>
    item.id === recent.id && item.sequence === recent.sequence && item.binding === recent.binding)) {
    throw new Error('The closed session changed or is no longer saved.')
  }
  const profile = catalogWorkspace(row)
  if (!profile || (row.wsl && profile.wsl?.name !== row.wsl.name)) throw new Error('The original workspace is unavailable.')
  const native = closedNativeKey(row)
  if (!native || !isForkSessionId(row.tab.lastSessionId) || row.tab.unverifiedDiscovery ||
    archive.closed.some(other => other !== row && closedNativeKey(other) === native)) {
    throw new Error('The saved conversation cannot be verified.')
  }
  const matches = openCatalogSessions().filter(entry => entry.id === row.id || openNativeKey(entry) === native)
  const open = matches[0]
  if (matches.length > 1 || (open && (openNativeKey(open) !== native || open.profile !== profile))) {
    throw new Error('The conversation is ambiguous or already open in another workspace.')
  }
  if (open) {
    const worktree = open.tab.launchWorktreePath ?? (open.kind === 'live' ? open.tab.worktree?.path : undefined)
    const original = row.tab.launchWorktreePath
    if (open.tab.invalidWslWorktree || open.tab.wslWorktree?.path !== row.tab.wslWorktree?.path ||
      (worktree && original ? !samePath(worktree, original) : worktree !== original) ||
      (open.tab.launchWorktree && !worktree)) throw new Error('The open session uses a different worktree.')
  }
  return { row, native, open, profile }
}

async function reopenRecent(recent: RecentClose): Promise<boolean> {
  const { row, open, native, profile } = recentTarget(recent)
  // A Sessions launch may have published its tab while the PTY is still starting.
  // Let that operation finish or roll back before treating the tab as open.
  const pendingOpen = () => pendingCatalogOpens.get(native) ?? pendingCatalogOpens.get(row.id)
  if (row.wsl && open?.kind !== 'live' && !pendingOpen()) {
    requireEnabledCli(row.tab.cli)
    const owner = mainWindow
    if (!owner || owner.isDestroyed()) return false
    const answer = await dialog.showMessageBox(owner, {
      type: 'question', title: 'Reopen last closed session', message: row.tab.title,
      detail: [sessionCliLabel(row.tab.cli ?? 'copilot'), profile.name, row.wsl.name, row.cwd,
        '', 'Resume will connect to WSL and verify the original conversation.'].join('\n'),
      buttons: ['Resume', 'Cancel'], defaultId: 1, cancelId: 1, noLink: true,
    })
    if (answer.response !== 0 || owner.isDestroyed() || owner !== mainWindow || shuttingDown()) return false
  }
  const pending = pendingOpen()
  if (pending) await pending
  const current = recentTarget(recent)
  if (current.open?.kind === 'live') activateSessionTab(current.open.tab.id)
  else if (pending) throw new Error('The requested session did not finish opening.')
  else await openDesktopCatalogSession(row.id, recent)
  return true
}

export async function reopenThrough(cutoff: number): Promise<void> {
  if (shuttingDown()) throw new Error('Desktop is closing.')
  const recent = desktopSessionArchive().recentCloses?.find(item => item.sequence <= cutoff)
  if (!recent) throw new Error('No recently closed CLI session to reopen. Find earlier conversations in Sessions.')
  let consume = true
  try {
    consume = await reopenRecent(recent)
  } catch (error) {
    if (error instanceof SessionCapacityError || shuttingDown()) consume = false
    throw new Error((error instanceof Error ? error.message : String(error)) + ' Check the original workspace and retry from Sessions.')
  } finally {
    // Another close may have replaced this same identity while the launch was pending.
    if (consume) await persistConfig(() => {
      const archive = editDesktopSessionArchive()
      archive.recentCloses = (archive.recentCloses ?? []).filter(item => item.sequence !== recent.sequence || item.id !== recent.id)
      desktopConfig.sessionArchive = archive
    }, undefined, 'memory')
  }
}

export function openDesktopCatalogSession(id: string, recent?: RecentClose): Promise<DesktopState> {
  const current = openCatalogSessions().find(row => row.id === id)
  const closed = current ? undefined : desktopSessionArchive().closed.find(row => row.id === id)
  if (!current && !closed) throw new Error('That session is no longer in the list.')
  if (current?.profile.wsl || closed?.wsl) {
    const profile = current?.profile ?? catalogWorkspace(closed!)
    if (!profile?.wsl) throw new Error('Open the original WSL workspace and distribution to reconnect.')
    const tab = current?.tab ?? closed!.tab
    const native = catalogNativeKey(tab, profile.wsl)
    if (!native || !isForkSessionId(tab.lastSessionId) || tab.invalidWslWorktree) throw new Error('No valid saved Linux conversation or worktree.')
    const pending = pendingCatalogOpens.get(native) ?? pendingCatalogOpens.get(id)
    if (pending) return pending
    const operation = resumeWslCatalogSession(id, profile, tab, native, profile.wsl, recent)
      .finally(() => { pendingCatalogOpens.delete(native); pendingCatalogOpens.delete(id) })
    pendingCatalogOpens.set(native, operation)
    pendingCatalogOpens.set(id, operation)
    return operation
  }
  // Focus the exact live tab even if another tab with the same native ID has a pending open.
  if (current?.kind === 'live') return openExistingCatalogSession(current)
  const key = current ? current.id : catalogNativeKey(closed!.tab) ?? id
  const pending = pendingCatalogOpens.get(key)
  if (pending) return pending
  const launch = () => current ? openExistingCatalogSession(current, recent) : resumeClosedCatalogSession(closed!, recent)
  const folder = closed?.tab.launchWorktreePath
  const operation = (recent && folder ? withSessionWorktree(folder, launch) : launch())
    .finally(() => pendingCatalogOpens.delete(key))
  pendingCatalogOpens.set(key, operation)
  return operation
}

async function resumeClosedCatalogSession(row: ClosedDesktopSession, recent?: RecentClose): Promise<DesktopState> {
  if (shuttingDown()) throw new Error('Desktop is closing.')
  const id = row.tab.lastSessionId
  if (!isForkSessionId(id) || knownReviewerSessionIds.has(id)) throw new Error('Desktop has no saved conversation ID.')
  const native = closedNativeKey(row)
  const opened = () => {
    if (recent) return recentTarget(recent).open
    const matches = openCatalogSessions().filter(entry => entry.id === row.id || openNativeKey(entry) === native)
    if (matches.length > 1 || (matches[0] && openNativeKey(matches[0]) !== native)) {
      throw new Error('The saved conversation is ambiguous.')
    }
    return matches[0]
  }
  const existing = opened()
  if (existing) return openExistingCatalogSession(existing, recent)
  requireEnabledCli(row.tab.cli)
  const profile = catalogWorkspace(row)
  if (!profile || row.wsl) throw new Error('The original workspace is unavailable.')
  const cwd = row.cwd
  if (!cwd) throw new Error('The original working folder is unknown.')
  await requireCatalogFolder(profile, row.workspacePath, cwd, row.tab.launchWorktreePath)
  const cli = row.tab.cli ?? 'copilot'
  if (cli === 'copilot') {
    if (!isCopilotResolved()) throw new Error('Copilot CLI is unavailable.')
  } else {
    const resolution = await otherCliLaunchResolution(cli)
    if (resolution.version === null) throw new Error(resolution.error ?? `${sessionCliLabel(cli)} is unavailable.`)
  }
  await requireCatalogConversation(cli, id, cwd)
  await pendingProfileRestores.get(profile.id)
  const nowOpen = opened()
  if (nowOpen) return openExistingCatalogSession(nowOpen, recent)
  if (shuttingDown() || catalogWorkspace(row) !== profile) throw new Error('The original workspace is unavailable.')
  if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) {
    throw new SessionCapacityError(`Close a session tab first: no more than ${desktopConfig.maxSessionTabs} can be open.`)
  }
  assertSavedTabCapacity(profile.id)
  const remaining = coldCatalogTabs(profile)
  requireEnabledCli(row.tab.cli)
  const tabId = addDormantSessionTab(profile, { ...row.tab, catalogId: row.id }, false)
  restoreClosePosition(tabId, recent)
  provisionalCatalogTabs.add(tabId)
  if (remaining.length) unrestoredProfileTabs.set(profile.id, remaining)
  try { await restartSessionTab(tabId, { id, cwd, workspacePath: row.workspacePath }) }
  catch (error) {
    await closeSessionTab(tabId, { failedCatalogResume: true })
    throw error
  } finally { provisionalCatalogTabs.delete(tabId) }
  return activateSessionTab(tabId)
}

/** The open project a stored session belongs to: one whose folder holds where it ran, or whose repository it ran in a
 * linked worktree of (then it resumes in that worktree). */
async function projectForSession(session: StoredSession): Promise<{ profile: WorkspaceProfile; worktreePath?: string } | null> {
  if (!session.cwd) return null
  const holding = desktopConfig.profiles.filter(p => !p.wsl).filter((profile) => sameOrInside(session.cwd!, profile.path))
  // The innermost project wins when projects are nested.
  const inside = holding.sort((left, right) => right.path.length - left.path.length)[0]
  if (inside) return { profile: inside }
  for (const profile of desktopConfig.profiles) {
    if (profile.wsl) continue
    const worktree = await resolveLinkedWorktree(profile.path, session.cwd).catch(() => null)
    if (worktree) return { profile, worktreePath: worktree.root }
  }
  return null
}

export async function listSessionHistory(): Promise<SessionHistoryEntry[]> {
  const sessions = await listStoredSessions(copilotSessionRoot(process.env), { cache: sessionCatalogCache })
  return Promise.all(sessions.map(async (session) => ({
    ...session,
    openTabId: tabsState.tabs.find((tab) => !tab.remote && !tab.wslDistro && !tab.cli && tab.lastSessionId === session.sessionId)?.id ?? null,
    projectName: (await projectForSession(session))?.profile.name ?? null,
  })))
}

/** Shows a stored session: its tab when it is open, else a new tab that resumes it in its project, adding that project
 * (its repository's folder, or where it ran) when it is not open yet. */
export async function openSessionFromHistory(sessionId: string): Promise<DesktopState> {
  if (sessionId.startsWith('wsl:')) {
    const tabs = recipientTabs(sessionId)
    if (tabs.length !== 1) throw new Error('Reopen the original WSL conversation in exactly one tab.')
    return activateSessionTab(tabs[0]!.id)
  }
  if (!isForkSessionId(sessionId)) throw new Error('Invalid session id')
  const open = tabsState.tabs.find((tab) => !tab.remote && !tab.wslDistro && !tab.cli && tab.lastSessionId === sessionId)
  if (open) return activateSessionTab(open.id)
  requireEnabledCli()
  if (!isCopilotResolved()) throw new Error('Copilot CLI is not available yet')
  if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new Error(`Close or unload a session tab first: no more than ${desktopConfig.maxSessionTabs} can be open`)
  const session = await readStoredSession(copilotSessionRoot(process.env), sessionId)
  if (!session?.cwd) throw new Error('That session is no longer stored')
  let target = await projectForSession(session)
  requireEnabledCli()
  if (!target) {
    const folder = session.gitRoot && sameOrInside(session.cwd, session.gitRoot) ? session.gitRoot : session.cwd
    if (!await stat(folder).then((info) => info.isDirectory(), () => false)) throw new Error(`The folder that session ran in no longer exists: ${folder}`)
    target = { profile: activateWorkspace(folder) }
    syncWorkspaceState()
    await persistConfig()
  }
  // Its project's saved tabs come first. Startup may not have listed them yet, and adding a tab before they are listed
  // would save the project with only this one; listing them starts none of them.
  if (target.profile.tabs.length > 0) await restoreTabsForProfile(target.profile, false)
  // Opened meanwhile, or one of those saved tabs: show that tab instead of a second one.
  const opened = tabsState.tabs.find((tab) => !tab.remote && !tab.wslDistro && !tab.cli && tab.lastSessionId === sessionId)
  if (opened) return activateSessionTab(opened.id)
  // Listing the project's saved tabs may have used up the room checked above; this tab is new, so the setting applies.
  if (regularTabCount(tabsState) >= desktopConfig.maxSessionTabs) throw new Error(`Close or unload a session tab first: no more than ${desktopConfig.maxSessionTabs} can be open`)
  assertSavedTabCapacity(target.profile.id)
  requireEnabledCli()
  let historyUserInteractive = true
  try {
    const archive = readDesktopSessionArchive(desktopConfig.sessionArchive, readRestoredTabs)
    const archivedRecord = archive.closed.find(
      (row) => !row.wsl && !row.tab.cli && row.tab.lastSessionId === sessionId,
    )
    if (archivedRecord) historyUserInteractive = archivedRecord.tab.userInteractive === true
  } catch {
    historyUserInteractive = false
  }
  const tabId = addDormantSessionTab(target.profile, {
    title: session.name ?? session.firstPrompt ?? target.profile.name,
    ...(protectHistoryRedraws(sessionId) ? { switched: true as const } : {}),
    lastSessionId: sessionId,
    autoTitle: !session.userNamed,
    ...(historyUserInteractive ? { userInteractive: true as const } : {}),
    // It resumes in the folder it ran in, never in a new worktree.
    launchWorktree: false,
    ...(target.worktreePath ? { launchWorktreePath: target.worktreePath } : {}),
  })
  persistProfileTabs()
  activateSessionTab(tabId)
  await startDormantTab(tabId)
  return snapshot()
}
