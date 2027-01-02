import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile, rm } from 'node:fs/promises'
import { createServer, type Server, type IncomingMessage, type ServerResponse } from 'node:http'
import { homedir } from 'node:os'
import { basename, isAbsolute, join } from 'node:path'
import type { BaseWindow, BrowserWindow } from 'electron'
import { BrowserDebug, type WindowRecordControl, type WindowReviewAction } from './browser-debug.js'
import type { BrowserCursor } from './browser-reader.js'
import type { BrowserBounds, BrowserRecordingState } from './browser-debug-types.js'
import { RecordingRegistry, WORKSPACE_RECORDING_OWNER } from './browser-recordings.js'
import { recordingMeta, recordingPrompt, timelineLines, type RecordingExport, type RecordingLog, type RecordingSummary } from './browser-recording.js'
import { BROWSER_READ_COMMANDS, browserReadMethod, validateBrowserReadCommand } from '../cli/browser-read-command.js'
import { browserProfilePaths, normalizeBrowserProfileId, SHARED_BROWSER_PROFILE_ID } from './browser-profile.js'
import { writeFileAtomic } from './atomic-file.js'
import { prepareProjectDevtoolsSettings, completeProjectDevtoolsSharing } from './browser-devtools-settings.js'
import { parseBrowserAddress } from './browser-url.js'
import { restorableUrl } from './browser-privacy.js'
import { constantTimeTokenEqual } from '../cli/runtime-core.js'
import { DETACHED_TAB_MESSAGE, GIT_BUSY_MESSAGE, GLOBAL_TOOLS_KEY, TERMINAL_HANDOFF_LIMIT, TOOL_OWNER_DETACHED_MESSAGE, validGitHandoff, type GitHandoff, type GlobalTools, dockedNeighbor, isTerminalKind, terminalEnvironmentLabel, removeToolTab, panelTabs, swapSelectionRevision, WORKSPACE_LAYOUT_KEY, type PanelLayout, type BrowserConnection, type ProjectTools, type ToolsAction, type ToolsState, type ToolTab, type TerminalConfig, type ToolFile } from './tool-tabs.js'
import { readToolWindowBounds, type ToolWindowBounds } from './tool-window-placement.js'
import { FILE_TAB_LIMIT, FileWatchers, fileTabKey, normalizeRelativePath } from './file-view.js'
import { checkDistribution } from './wsl-process.js'
import { wslKey, wslKeyRoot, type WslLocation } from './wsl-location.js'
import { isWorkspaceFolderRoot } from './workspace-folder.js'
import { terminalCleanupPending, terminalUpdateBlocked } from './terminal-update.js'
import { ToolTerminals, terminalLaunch, type TerminalViewHandoff } from './tool-terminal.js'
import { prepareToolTerminalEnvironment } from './browser-session.js'
import { handleGitNotesHttpRequest } from './git-notes-helper.js'
import { terminalMcpResponse } from './codex-terminal-mcp.js'
import type { WslToolsEndpoint } from './wsl-client.js'
import { parseSessionCommand } from './wsl-session-command.js'
import { sessionBrowserAllowed, sessionTerminalAllowed, sessionToolsSpawnEnvironment, wslBrowserAllowed, wslGitNotesAllowed, wslSessionToolsAllowed, wslTerminalAllowed, type SessionToolsPolicy } from './session-tools-policy.js'
import { sessionCliLabel } from './session-cli.js'
import { writeToBroadcastTargets } from '../../vendor/myterminal/channels.mjs'
import MyTerminalServices from '../../vendor/myterminal/services.cjs'
import { createBellNotifier, createReconnectController } from '../../vendor/myterminal/lifecycle.cjs'
import type { CodexTerminalAccess } from './types.js'

interface ToolActor {
  document?: boolean
  ownLocalOnly?: boolean
  ownWslDistro?: string
  ownerId: string | undefined
  sessionId?: string
  workspaceAccess?: boolean
  localCwd?: string | undefined
  /** The request comes from the window of this detached tab: it may act on that tab only, whichever session is in front. */
  windowTabId?: string
}
/** What a window of one detached tab can ask of the panel. */
export const toolWindowActor = (windowTabId: string): ToolActor => ({ ownerId: undefined, windowTabId })
/** The windows that show detached Git, File and terminal tabs; main owns them. */
export interface ToolWindowHost {
  /** Open (or bring forward) the tab's window. Throws when it cannot. */
  open(profileId: string, tab: ToolTab, atCursor?: boolean): void
  /** Close the tab's window without docking anything. */
  close(tabId: string): void
  focus(tabId: string): boolean
  window(tabId: string): BrowserWindow | null
  /** Have the tab's window save what it holds (a Git tab's drafts) before it is closed; resolves when it has, or gave up. */
  flush?(tabId: string): Promise<void>
}
interface PanelProject extends ProjectTools {
  layouts: Record<string, PanelLayout>
  /** Each owner's selection stamp while another owner has the panel. In memory only: not saved or sent to renderers. */
  revisions: Record<string, number>
}
interface Group { browser: BrowserDebug; generation: string }
/**
 * Whether a File tab in a WSL workspace may name this root: the workspace's folder, or another folder of the same
 * distribution, which is then a worktree one of its sessions ran in. This only keeps the tab. Nothing is read from
 * such a folder until Linux has confirmed, at that moment, that it is a worktree of the workspace's repository.
 */
function wslFileRoot(target: WslLocation, root: string): boolean {
  if (root === wslKey(target)) return true
  const folder = wslKeyRoot(target, root)
  return folder !== null && folder !== '/' && folder !== target.root
}

const liveSession = (status: string | undefined): boolean => status === 'running' || status === 'approval-needed'
interface Bridge {
  terminalHelperReady: boolean
  terminalMcp?: boolean
  terminalGranted?: boolean
  server: Server | null
  wsl?: { distro: string; current(): boolean; sameProcess(): boolean; desktop?: WslToolsEndpoint['desktop'] }
  token: string
  endpoint: string
  directory?: string
  profileId: string
  connected: boolean
  globalAccess: boolean
  pageId: number | null
  uiPageId: number | null
  revision: number
  globalRevision: number
  closing?: Promise<void>
}
export interface PreparedSessionBridge {
  activate(): void
  dispose(): Promise<void>
}
interface Options {
  shuttingDown?(): boolean
  userData: string
  owner(): BrowserWindow | null
  multipleDocuments?(): boolean
  documentWindow?(profileId: string, ownerId: string): BrowserWindow | null
  flushDocument?(sessionId: string): Promise<void>
  project(id: string): { name: string; path: string | null; wsl?: WslLocation } | undefined
  wslToolSelection?(target: WslLocation): import('./wsl-tool-settings.js').WslToolSelection
  /**
   * WSL only: the worktree a Linux shell owned by this session starts in, once Linux has confirmed it again, or
   * undefined for the workspace's folder. Rejects when the session runs in a worktree that cannot be confirmed: its
   * shell is then not started somewhere else instead.
   */
  wslTerminalRoot?(profileId: string, ownerId: string | undefined, started?: string): Promise<string | undefined>
  reserveWslTerminal?(profileId: string, ownerId: string | undefined, started?: string): () => void
  session(id: string): (SessionToolsPolicy & { workspaceProfileId: string; status: string; title?: string; browserProfileId?: string; sessionCwd?: string | null; launchWorktreePath?: string; wslWorktree?: { path: string } }) | undefined
  currentSession(): string | null
  currentProject?(): string | null
  activateProject?(id: string, ownerId?: string): Promise<unknown>
  defaults(): { shared: boolean; overrides: 'shared' | 'private' }
  browserOptions(): Partial<NonNullable<ConstructorParameters<typeof BrowserDebug>[2]>>
  /** Windows for detached tool tabs. Without them a tool tab cannot leave the panel. */
  windows?: ToolWindowHost
  /** Whether a Git write of the workspace is queued or running: a Git tab does not move between windows meanwhile. */
  gitBusy?(profileId: string): boolean
  /** Whether the main window can show this session's panel: false while the session is in its own window. */
  ownerPanelShown?(profileId: string, ownerId: string): boolean
  /** Put text in a session's prompt box (unsent) from a page window, after the person confirms there; `current` is asked
   * again after the confirmation and when the session accepts. Without it, a page window cannot add to a prompt. */
  deliverPrompt?(window: BaseWindow, profileId: string, sessionId: string, text: string, current: () => boolean): Promise<{ result: 'pasted' | 'cancelled' } | { result: 'refused'; message: string }>
  /** Ask where to save a recording, from a page window, and write it there; false when the person cancels. */
  saveRecording?(window: BaseWindow, name: string, json: string): Promise<boolean>
  /** The helpers of this session's process stopped, because it ends or another one takes its place. */
  bridgeStopped?(sessionId: string): void
  /** Notebook-style AI notes in the Git diff panel, shared by Host HTTP and WSL socket bridges. */
  gitNotesAction?(sessionId: string, profileId: string, ownerId: string, request: unknown): Promise<unknown>
  changed(): void
  error(error: unknown): void
}

/** Owns project tabs and browser lifetimes. Only explicit add/select restores a runtime. */
export class ProjectToolService {
  private snapshotSequence = 0
  private readonly global: GlobalTools
  private readonly projects = new Map<string, PanelProject>()
  private readonly groups = new Map<string, Group>()
  /** Originating workspace and owner of an active recording on the global browser group. */
  private activeGlobalRecording: { profileId: string; owner: string; startedWorkspaceId: string | null } | null = null
  /** Stopped workflow recordings, per project and owner. They outlive the project's browser pages. */
  private readonly recordings = new RecordingRegistry()
  /** Recordings already handed to review: a run that both a Stop and a sweep end goes to review once. */
  private readonly handedOff = new WeakSet<RecordingLog>()
  /** Stops under way, by the run they stop: a second Stop of that run waits for the first, which alone hands it to
   * review. A new run of the same owner is not that run. */
  private readonly stoppingRecordings = new WeakMap<RecordingLog, Promise<RecordingSummary>>()
  private readonly bridges = new Map<string, Bridge>()
  private readonly preparedBridges = new Set<Bridge>()
  private readonly closingBridges = new Map<string, Promise<void>>()
  private readonly terminalServices = new Map<string, MyTerminalServices>()
  private readonly removedProjects = new Set<string>()
  /** Last user-chosen browser page per owner, independent of the selected tool tab. */
  private readonly focusPages = new Map<string, number>()
  private focusPage(project: ProjectTools, pageId: number): void {
    const globalTab = this.global.tabs.find(entry => entry.pageId === pageId)
    if (globalTab) {
      this.focusGlobalPage(pageId, project.profileId, project.ownerId)
      return
    }
    const tab = project.tabs.find(entry => entry.pageId === pageId)
    if (!tab) return
    this.focusPages.set(tab.ownerId ?? project.ownerId ?? project.profileId, pageId)
    if (!tab.ownerId) this.focusPages.set(project.profileId, pageId)
  }
  private focusGlobalPage(pageId: number, profileId?: string, owner?: string): void {
    if (!this.global.tabs.some(entry => entry.pageId === pageId)) return
    const target = profileId ?? this.activeWorkspaceId()
    if (!profileId || this.shownProject === profileId) this.focusPages.set(GLOBAL_TOOLS_KEY, pageId)
    if (target) {
      const targetOwner = profileId ? owner : this.foreground(target)
      if (targetOwner) this.focusPages.set(targetOwner, pageId)
      this.focusPages.set(target, pageId)
    }
  }
  private readonly splits = new Map<string, { profileId: string; parentId: string; tab: ToolTab }>()
  /** Asks Windows whether the workspace's distribution is still installed. A member so that a test can answer in its place. */
  private distributionCheck = checkDistribution
  private readonly terminalLifecycles = new Map<string, { profileId: string; bell(data: string): void; retry: ReturnType<typeof createReconnectController> }>()
  private readonly terminals = new ToolTerminals(undefined, {
    wslToolSelection: target => this.options.wslToolSelection?.(target),
    managed: (profileId, id, config, signal) => this.myTerminal(profileId).spawn(id, config.connectionId!, signal),
    started: (profileId, id) => { this.terminalLifecycles.get(id)?.retry.connected(); void this.myTerminal(profileId).started(id)?.catch(this.options.error) },
    output: (profileId, id, data) => { this.terminalServices.get(profileId)?.output(id, data); this.terminalLifecycles.get(id)?.bell(data) },
    streamed: (profileId, state) => { const owner = this.renderWindow(profileId, state.id); if (owner && !owner.isDestroyed()) owner.webContents.send('desktop:tool-terminal-output', profileId, state) },
    closed: (profileId, id, unexpected) => {
      this.terminalServices.get(profileId)?.closed(id)
      const lifecycle = this.terminalLifecycles.get(id)
      if (unexpected && this.terminalTab(profileId, id)?.terminal?.transport === 'managed') lifecycle?.retry.schedule()
      else { lifecycle?.retry.dispose(); this.terminalLifecycles.delete(id) }
    },
  })
  private readonly terminalBridges = new Map<string, Promise<{ server: Server; directory: string; env: NodeJS.ProcessEnv }>>()
  private readonly pendingShellExits = new Set<Promise<void>>()
  private readonly closingTerminalBridges = new Set<Promise<void>>()
  private readonly releasing = new Set<string>()
  private readonly suspendingPages = new Set<string>()
  /** Tabs currently moving to the global browser group: suppresses intermediate reconcile restore/save until commit or rollback. */
  private readonly promotingTabs = new Set<string>()
  /** Live URLs awaiting initial navigation after browser.ready so reconcile never overwrites them with empty string. */
  private readonly pendingLiveUrls = new Map<string, string>()
  private readonly cancelledStarts = new Set<string>()
  private readonly terminalStarts = new Map<string, Promise<unknown>>()
  private writing = Promise.resolve()
  private boundsSave: ReturnType<typeof setTimeout> | null = null
  private readonly file: string
  private stopping = false
  /** Source of dock selection stamps: unique across projects and owners. */
  private selectionStamp = 0
  private shownProject: string | null = null
  private shownSessionLive = false
  /** A file lookup must stay canceled even if the user returns to the same visible folder. */
  private folderForeground: { profileId: string | null; sessionId: string | null } | undefined
  private folderOpenRevision = 0
  private readonly documentFolderRevisions = new Map<string, number>()
  private readonly initializedPartitions = new Set<string>()
  readonly profileRecoveryRequired: boolean = false
  constructor(private readonly options: Options) {
    this.file = join(options.userData, 'workspace-tool-tabs-v2.json')
    this.global = { browserProfileId: randomUUID(), overrides: options.defaults().overrides, tabs: [] }
    try {
      const saved = JSON.parse(readFileSync(this.file, 'utf8')) as { version?: unknown; global?: unknown; projects?: unknown }
      if ((saved.version !== 2 && saved.version !== 3 && saved.version !== 4) || !Array.isArray(saved.projects)) throw new Error('Invalid tool tabs manifest; browser profiles were preserved')
      const globalIds = new Set<string>()
      if (saved.global && typeof saved.global === 'object' && !Array.isArray(saved.global)) {
        const g = saved.global as { browserProfileId?: unknown; overrides?: unknown; tabs?: unknown }
        const globalProfileId = normalizeBrowserProfileId(g.browserProfileId)
        if (globalProfileId) this.global.browserProfileId = globalProfileId
        if (g.overrides === 'private' || g.overrides === 'shared') this.global.overrides = g.overrides
        if (Array.isArray(g.tabs)) {
          for (const entry of g.tabs) {
            if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !/^[a-f0-9-]{36}$/.test(entry.id) || globalIds.has(entry.id)) continue
            if (entry.kind !== 'browser') continue
            let url: string | null = null
            try { url = typeof entry.url === 'string' ? restorableUrl(entry.url) : null } catch { /* Invalid saved URL. */ }
            const tab: ToolTab = { id: entry.id, kind: 'browser', title: 'Browser', global: true, ...(url ? { url } : {}) }
            if (typeof entry.label === 'string') tab.label = entry.label.trim().slice(0, 128)
            if (typeof entry.color === 'string' && /^#[0-9a-f]{6}$/i.test(entry.color)) tab.color = entry.color
            const windowBounds = readToolWindowBounds(entry.windowBounds)
            if (windowBounds) tab.windowBounds = windowBounds
            globalIds.add(tab.id)
            this.global.tabs.push(tab)
          }
        }
      }
      for (const candidate of saved.projects) {
        if (!candidate || typeof candidate.profileId !== 'string' || !options.project(candidate.profileId)) continue
        const browserProfileId = normalizeBrowserProfileId(candidate.browserProfileId)
        if (!browserProfileId || !Array.isArray(candidate.tabs)) continue
        const tabs: ToolTab[] = []
        const seenIds = new Set<string>(globalIds)
        for (const entry of candidate.tabs) {
          if (!entry || typeof entry.id !== 'string' || !/^[a-f0-9-]{36}$/.test(entry.id) || seenIds.has(entry.id)) continue
          const ownerId = normalizeBrowserProfileId(entry.ownerId)
          if (entry.ownerId !== undefined && !ownerId) continue
          const target = options.project(candidate.profileId)?.wsl
          const count = tabs.length
          if (entry.kind === 'git') {
            const tab: ToolTab = { id: entry.id, kind: 'git', title: 'Git' }
            const key = normalizeBrowserProfileId(entry.gitSelectionKey)
            if (key) tab.gitSelectionKey = key
            tabs.push(tab)
          }
          if (isTerminalKind(entry.kind) && !entry.terminal?.temporary) {
            try {
              const windowsShell = target && entry.kind === 'local'
              if (windowsShell && (entry.windowsShell !== true || process.platform !== 'win32')) continue
              if (!windowsShell && entry.windowsShell !== undefined) continue
              if (target && entry.kind === 'wsl' && entry.terminal?.distro !== target.name) continue
              const config = terminalLaunch(entry.kind, entry.terminal ?? {}, undefined, entry.kind === 'wsl' ? 'win32' : process.platform).config
              tabs.push({ id: entry.id, kind: entry.kind, terminal: config, ...(windowsShell ? { windowsShell: true as const } : {}),
                title: windowsShell ? 'Windows PowerShell' : this.terminalTitle(entry.kind, config) })
            } catch { /* Ignore invalid saved terminal settings. Never restore live connections automatically. */ }
          }
          if (entry.kind === 'browser') {
            let url: string | null = null
            try { url = typeof entry.url === 'string' ? restorableUrl(entry.url) : null } catch { /* Invalid saved URL. */ }
            tabs.push({ id: entry.id, kind: 'browser', title: 'Browser', ...(url ? { url } : {}) })
          }
          if (entry.kind === 'file') {
            // Only the root and the path are saved. The root is checked against the project again before every read.
            const path = normalizeRelativePath(entry.file?.path)
            const root = entry.file?.root
            if (path && typeof root === 'string' && (target ? wslFileRoot(target, root) : root.length <= 4_096 && isAbsolute(root))
              && tabs.filter(tab => tab.kind === 'file').length < FILE_TAB_LIMIT) tabs.push({ id: entry.id, kind: 'file', title: basename(path), file: { root, path } })
          }
          if (entry.kind === 'folder' && (target || isWorkspaceFolderRoot(options.project(candidate.profileId)?.path))
            && !tabs.some(tab => tab.kind === 'folder' && tab.ownerId === (ownerId ?? undefined))) {
            tabs.push({ id: entry.id, kind: 'folder', title: 'Folder' })
          }
          if (entry.kind === 'sessions' && !ownerId && !tabs.some(tab => tab.kind === 'sessions')) {
            tabs.push({ id: entry.id, kind: 'sessions', title: 'Sessions' })
          }
          const tab = tabs[count]
          if (!tab) continue
          seenIds.add(tab.id)
          if (ownerId) tab.ownerId = ownerId
          if (tab.kind === 'local' && !target && typeof entry.localCwd === 'string' && isAbsolute(entry.localCwd)) tab.localCwd = entry.localCwd
          if (tab.kind === 'wsl' && typeof entry.wslCwd === 'string' && entry.wslCwd.startsWith('/')) tab.wslCwd = entry.wslCwd
          if (typeof entry.label === 'string') tab.label = entry.label.trim().slice(0, 128)
          if (typeof entry.color === 'string' && /^#[0-9a-f]{6}$/i.test(entry.color)) tab.color = entry.color
          const windowBounds = readToolWindowBounds(entry.windowBounds)
          if (windowBounds && tab.kind !== 'folder' && tab.kind !== 'sessions') tab.windowBounds = windowBounds
        }
        const layouts: Record<string, PanelLayout> = Object.create(null)
        for (const [key, value] of Object.entries(candidate.layouts ?? {})) {
          if (!normalizeBrowserProfileId(key) || !value || typeof value !== 'object') continue
          const layout = value as PanelLayout
          layouts[key] = { ...(typeof layout.width === 'number' ? { width: this.width(layout.width) } : {}),
            activeId: typeof layout.activeId === 'string' ? layout.activeId : null, visible: layout.visible === true }
        }
        const mergedShared = [...this.global.tabs, ...tabs.filter(tab => !tab.ownerId)]
        this.projects.set(candidate.profileId, { profileId: candidate.profileId, browserProfileId, tabs, layouts, revisions: Object.create(null),
          overrides: candidate.overrides === 'private' ? 'private' : 'shared',
          activeId: mergedShared.some(tab => tab.id === candidate.activeId) ? candidate.activeId : mergedShared[0]?.id ?? null,
          visible: candidate.visible === true && mergedShared.length > 0, width: this.width(candidate.width) })
      }
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') { this.profileRecoveryRequired = true; options.error(error) } }
  }
  private width(value: unknown): number { return typeof value === 'number' && Number.isFinite(value) ? Math.max(320, Math.min(2400, value)) : 420 }
  storageTerminalFolders(): string[] {
    return [...new Set([...this.localTerminalFolders(), ...this.terminals.activeHostFolders()])]
  }
  localTerminalFolders(): string[] {
    return [...this.projects.values()].flatMap(project => project.tabs.flatMap(tab => tab.localCwd ? [tab.localCwd] : []))
  }
  /** Workspace File tabs and moved or split shells can outlive the session that opened them. */
  wslToolFolders(profileId: string): { terminals: string[]; files: string[] } {
    const target = this.options.project(profileId)?.wsl
    const tabs = this.projects.get(profileId)?.tabs ?? []
    const splits = [...this.splits.values()].filter(split => split.profileId === profileId).map(split => split.tab)
    const terminals = [...tabs, ...splits].flatMap(tab => tab.kind === 'wsl' && tab.wslCwd ? [tab.wslCwd] : [])
    const files = tabs.flatMap(tab => {
      const root = target && tab.kind === 'file' && wslKeyRoot(target, tab.file?.root)
      return root ? [root] : []
    })
    return { terminals, files }
  }
  profileIds(): string[] { return [this.global.browserProfileId, ...[...this.projects.values()].map(project => project.browserProfileId)] }
  hasPartition(partition: string): boolean { return [...this.groups.values()].some(group => group.browser.partition === partition) }
  // Runtime tab IDs are reallocated at startup. browserProfileId is the desktop tab's
  // persisted UUID even when all pages use the shared Chromium cookie partition.
  private ownerFor(sessionId: string | null, profileId: string): string | undefined {
    if (!sessionId) return undefined
    const session = this.options.session(sessionId)
    if (!session || session.sideChat || session.remote || session.tempReviewer || session.reviewer || session.workspaceProfileId !== profileId) return undefined
    return session.browserProfileId ?? sessionId
  }
  private bridgeAllowed(session: ReturnType<Options['session']>, bridge?: Bridge): boolean {
    if (bridge?.wsl) return wslBrowserAllowed(session) && this.inBridgeDistro(session, bridge) && bridge.wsl.current()
    return sessionBrowserAllowed(session)
  }
  private inBridgeDistro(session: ReturnType<Options['session']>, bridge: Bridge): boolean {
    return session?.wslDistro === bridge.wsl!.distro && this.options.project(bridge.profileId)?.wsl?.name === bridge.wsl!.distro
  }
  /** In WSL the launched process is enough, so notes keep working in a new conversation, while `connected` ends for the other tools. */
  private gitNotesAllowed(session: ReturnType<Options['session']>, bridge?: Bridge): boolean {
    if (bridge?.wsl) return wslGitNotesAllowed(session, bridge.terminalMcp === true) && this.inBridgeDistro(session, bridge) && bridge.wsl.sameProcess()
    return this.bridgeAllowed(session, bridge)
  }
  private readonly broadcasts = new Set<string>()

  /** A document edits the same backing tab list, but reads and writes only its own layout,
   * even across async actions. The workspace panel continues using the project's own fields. */
  private panel(project: PanelProject, owner?: string): PanelProject {
    if (!owner || !this.options.multipleDocuments?.()) return project
    const layout: PanelLayout = project.layouts[owner] ??= { visible: false, activeId: null }
    layout.width ??= project.width
    const broadcasts = this.broadcasts
    const panel: PanelProject = {
      ...project, ownerId: owner, documentPanel: true,
      get visible() { return layout.visible },
      set visible(value) { layout.visible = value },
      get activeId() { return layout.activeId },
      set activeId(value) { layout.activeId = value },
      get selectionRevision() { return project.revisions[owner] ?? 0 },
      set selectionRevision(value: number) { project.revisions[owner] = value },
      get broadcast() { return broadcasts.has(owner) },
      set broadcast(value: boolean) { if (value) broadcasts.add(owner); else broadcasts.delete(owner) },
      get width() { return layout.width! },
      set width(value) { layout.width = value },
    }
    const strip = panelTabs(panel)
    if (layout.activeId && !strip.some(tab => tab.id === layout.activeId && !tab.detached)) {
      layout.activeId = dockedNeighbor(strip, 0)
      if (!layout.activeId) layout.visible = false
    }
    return panel
  }

  /** Filter before IPC so no other renderer mounts this session's terminals or file watches. */
  panelState(document?: { profileId: string; ownerId: string; sessionId: string }): ToolsState {
    if (!this.options.multipleDocuments?.()) return this.state()
    this.syncConnections()
    const projects: ProjectTools[] = []
    for (const project of this.projects.values()) {
      if (document && project.profileId !== document.profileId) continue
      this.switchPanel(project)
      const { layouts, revisions, ...view } = this.panel(project, document?.ownerId)
      view.tabs = view.tabs.filter(tab => tab.ownerId === document?.ownerId)
      projects.push(view)
    }
    const connections = [...this.bridges].flatMap(([sessionId, bridge]) => bridge.connected && sessionId === document?.sessionId
      ? [{ sessionId, profileId: bridge.profileId, pageId: bridge.pageId }] : [])
    const global: GlobalTools = document ? { browserProfileId: this.global.browserProfileId, overrides: this.global.overrides, tabs: [] } : this.global
    return this.snapshot(global, projects, connections)
  }

  showDocument(profileId: string, width?: number, ownerId?: string): void {
    const root = this.project(profileId, width)
    if (!ownerId || !this.options.multipleDocuments?.()) return
    const panel = this.panel(root, ownerId)
    const tab = panel.tabs.find(entry => entry.id === panel.activeId && entry.ownerId === ownerId)
    if (panel.visible && tab && tab.kind === 'browser' && tab.pageId === undefined && !tab.detached
      && !this.releasing.has(ownerId) && !this.promotingTabs.has(tab.id) && !this.suspendingPages.has(tab.id)) {
      try { this.ensurePage(panel, tab) } catch (error) { this.options.error(error) }
    }
  }

  isReleasing(owner: string): boolean { return this.releasing.has(owner) }

  /** Only docked, session-owned Git views move when the document mode changes. */
  documentGitBusy(owner?: string): boolean {
    for (const project of this.projects.values()) {
      if (project.tabs.some(tab => tab.kind === 'git' && tab.ownerId && (!owner || owner === tab.ownerId) && !tab.detached)
        && this.options.gitBusy?.(project.profileId)) return true
    }
    return false
  }

  resetDocument(owner?: string): void {
    if (owner) this.broadcasts.delete(owner)
    else this.broadcasts.clear()
  }

  private foreground(profileId: string): string | undefined {
    if (this.options.multipleDocuments?.()) return undefined
    return this.ownerFor(this.options.currentSession(), profileId)
  }
  private activeWorkspaceId(): string | null {
    return this.shownProject ?? this.options.currentProject?.() ?? null
  }
  private hasGlobalAccess(profileId: string, owner: string | undefined, connected = true): boolean {
    return Boolean(connected && owner && !this.options.multipleDocuments?.() && this.shownProject === profileId && this.foreground(profileId) === owner)
  }
  private findTab(project: ProjectTools, id: string | null | undefined): ToolTab | undefined {
    if (!id) return undefined
    if (!project.documentPanel) {
      const globalTab = this.global.tabs.find(tab => tab.id === id)
      if (globalTab) return globalTab
    }
    return project.tabs.find(tab => tab.id === id)
  }
  private projectPanelTabs(project: ProjectTools): ToolTab[] {
    return project.documentPanel ? panelTabs(project) : panelTabs(project, this.global.tabs)
  }
  /** Pages authorized for a panel displaying `pageId` within `groupKey` (owner-scoped in Multiple documents). */
  allowedPanelPagesFor(groupKey: string | null, pageId: number): ReadonlySet<number> {
    const key = groupKey ?? GLOBAL_TOOLS_KEY
    if (key === GLOBAL_TOOLS_KEY) {
      return new Set(this.global.tabs.flatMap(entry => entry.pageId !== undefined ? [entry.pageId] : []))
    }
    const project = this.projects.get(key)
    if (!project) return new Set()
    const tab = project.tabs.find(entry => entry.pageId === pageId)
    if (this.options.multipleDocuments?.()) {
      if (tab?.ownerId) {
        return new Set(project.tabs.flatMap(entry => entry.ownerId === tab.ownerId && entry.pageId !== undefined ? [entry.pageId] : []))
      }
      return new Set(project.tabs.flatMap(entry => !entry.ownerId && entry.pageId !== undefined ? [entry.pageId] : []))
    }
    const fg = this.foreground(project.profileId)
    return new Set(project.tabs.flatMap(entry => entry.pageId !== undefined && (!entry.ownerId || entry.ownerId === fg) ? [entry.pageId] : []))
  }

  /** Whether `tabId` is currently the active tab in the session document panel of `(profileId, ownerId)`. */
  isDocumentBrowserTabActive(profileId: string, ownerId: string, tabId: string): boolean {
    const root = this.projects.get(profileId)
    if (!root || !this.options.multipleDocuments?.()) return false
    return this.panel(root, ownerId).activeId === tabId
  }

  /** Hide non-active document-hosted browser views without detaching them so background CLI tests remain ready. */
  private syncDocumentBrowserBounds(project: PanelProject): void {
    if (!project.documentPanel || !project.ownerId) return
    const group = this.groups.get(project.profileId)
    if (!group) return
    const activeId = project.visible ? project.activeId : null
    for (const tab of project.tabs) {
      if (tab.ownerId !== project.ownerId || tab.kind !== 'browser' || tab.pageId === undefined || tab.detached) continue
      if (tab.id !== activeId) group.browser.hidePageHost(tab.pageId)
    }
  }

  /** Detach any browser pages hosted in a closing document window (parking sized views hidden for background tests). */
  detachBrowserHost(window: BrowserWindow, parkForBackground = true): void {
    for (const group of this.groups.values()) group.browser.detachHostWindow(window, parkForBackground)
  }

  /** Detach all document browser hosts and clear main bounds during Single <-> Multiple documents switches. */
  detachAllDocumentBrowserHosts(): void {
    for (const project of this.projects.values()) {
      const group = this.groups.get(project.profileId)
      if (!group) continue
      group.browser.setBounds(null)
      for (const tab of project.tabs) {
        if (tab.kind === 'browser' && tab.pageId !== undefined && tab.ownerId) group.browser.clearPageHost(tab.pageId)
      }
    }
    this.groups.get(GLOBAL_TOOLS_KEY)?.browser.setBounds(null)
  }

  private syncShownBrowserBounds(): void {
    const shown = this.shownProject ? this.projects.get(this.shownProject) : undefined
    const selected = shown ? this.findTab(shown, shown.activeId) : undefined
    for (const [key, group] of this.groups) {
      if (key === GLOBAL_TOOLS_KEY) {
        if (shown && shown.visible && selected?.global && selected.pageId !== undefined && group.browser.hasPage(selected.pageId)) {
          group.browser.selectUiPage(selected.pageId)
        } else if (group.browser.hasDockedBounds) group.browser.setBounds(null)
      } else if (shown && key === shown.profileId && shown.visible && selected && !selected.global && selected.pageId !== undefined && group.browser.hasPage(selected.pageId)) {
        group.browser.selectUiPage(selected.pageId)
      } else if (group.browser.hasDockedBounds) {
        group.browser.setBounds(null)
      }
    }
  }
  private switchPanel(project: PanelProject): boolean {
    const owner = this.foreground(project.profileId)
    if (project.ownerId === owner || this.releasing.has(owner ?? '')) return false
    const previous = { ...project.layouts[project.ownerId ?? WORKSPACE_LAYOUT_KEY], activeId: project.activeId, visible: project.visible }
    project.layouts[project.ownerId ?? WORKSPACE_LAYOUT_KEY] = previous
    project.selectionRevision = swapSelectionRevision(project.revisions, project.selectionRevision, project.ownerId ?? WORKSPACE_LAYOUT_KEY, owner ?? WORKSPACE_LAYOUT_KEY)
    project.ownerId = owner
    const shared = project.layouts.workspace
    const saved = project.layouts[owner ?? 'workspace'] ?? shared
    const tabs = this.projectPanelTabs(project)
    project.activeId = tabs.find(tab => !tab.detached && tab.id === saved?.activeId)?.id ?? dockedNeighbor(tabs, 0)
    project.visible = Boolean(saved?.visible && tabs.length)
    project.broadcast = false
    if (!project.visible || !previous.visible || previous.activeId !== project.activeId) {
      this.groups.get(project.profileId)?.browser.setBounds(null)
      if (this.shownProject === project.profileId) this.groups.get(GLOBAL_TOOLS_KEY)?.browser.setBounds(null)
    }
    return true
  }
  private canAccess(tab: ToolTab, owner: string | undefined, profileId: string): boolean {
    if (tab.global) return !owner || this.hasGlobalAccess(profileId, owner)
    return tab.ownerId ? tab.ownerId === owner : !owner || this.foreground(profileId) === owner
  }
  /** A Git, File or terminal tab shown in its own window (a browser page in its own window is the browser's own). */
  private detachedTool(tab: ToolTab | undefined): boolean {
    return Boolean(tab?.detached && tab.kind !== 'browser' && tab.kind !== 'new' && tab.kind !== 'folder' && tab.kind !== 'sessions')
  }
  /** The tab a terminal pane belongs to: a split pane is part of the tab it split. */
  rootTabId(profileId: string, id: string): string {
    const split = this.splits.get(id)
    return split?.profileId === profileId ? split.parentId : id
  }
  /** The window that renders a tab, or a split pane of one: its own window when detached, otherwise the main window. */
  renderWindow(profileId: string, id: string): BrowserWindow | null {
    const root = this.projects.get(profileId)?.tabs.find(tab => tab.id === this.rootTabId(profileId, id))
    if (root && this.detachedTool(root)) return this.options.windows?.window(root.id) ?? null
    if (root?.ownerId && this.options.multipleDocuments?.()) return this.options.documentWindow?.(profileId, root.ownerId) ?? null
    return this.options.owner()
  }
  /** Whether the renderer with this webContents id is the one that renders the tab now. */
  rendersTab(profileId: string, id: string, senderId: number): boolean {
    const window = this.renderWindow(profileId, id)
    return Boolean(window && !window.isDestroyed() && window.webContents.id === senderId)
  }
  /** The detached tool tab a tab window shows, for the window's own state. */
  detachedTab(profileId: string, id: string): ToolTab | null {
    const tab = this.projects.get(profileId)?.tabs.find(entry => entry.id === id)
    return tab && this.detachedTool(tab) ? structuredClone(tab) : null
  }

  private readonly terminalHandoffs = new Map<string, { sender: number; channels: TerminalViewHandoff[] }>()

  private currentTerminalHandoff(profileId: string, frame: TerminalViewHandoff): boolean {
    try {
      const current = this.terminals.read(profileId, frame.id)
      return frame.generation === current.generation && frame.cursor >= current.start && frame.cursor <= current.cursor
    } catch { return false }
  }

  setTerminalHandoff(profileId: string, id: string, value: unknown, sender: number): void {
    if (!this.terminalTab(profileId, id) || this.rootTabId(profileId, id) !== id || !this.rendersTab(profileId, id, sender)) throw new Error(DETACHED_TAB_MESSAGE)
    if (!Array.isArray(value) || value.length > 2) throw new Error('Invalid terminal scrollback')
    const channels: TerminalViewHandoff[] = []
    for (const frame of value as TerminalViewHandoff[]) {
      if (!frame || typeof frame.id !== 'string' || this.rootTabId(profileId, frame.id) !== id || typeof frame.generation !== 'string'
        || !Number.isSafeInteger(frame.cursor) || frame.cursor < 0 || typeof frame.content !== 'string'
        || frame.content.length > TERMINAL_HANDOFF_LIMIT || Buffer.byteLength(frame.content) > TERMINAL_HANDOFF_LIMIT) throw new Error('Invalid terminal scrollback')
      // The serializer needs cursor and style escapes, but never clipboard or terminal command strings.
      if (/\x1b[P\]X^_]|[\x90\x98\x9d\x9e\x9f]/.test(frame.content)) continue
      if (!channels.some(previous => previous.id === frame.id) && this.currentTerminalHandoff(profileId, frame)) {
        const { id, generation, cursor, content } = frame
        channels.push({ id, generation, cursor, content })
      }
    }
    if (channels.length > 0) this.terminalHandoffs.set(id, { sender, channels })
    else this.terminalHandoffs.delete(id)
  }

  takeTerminalHandoff(profileId: string, id: string, sender: number): TerminalViewHandoff[] {
    if (!this.terminalTab(profileId, id) || this.rootTabId(profileId, id) !== id || !this.rendersTab(profileId, id, sender)) return []
    const handoff = this.terminalHandoffs.get(id)
    if (!handoff || handoff.sender === sender) return []
    this.terminalHandoffs.delete(id)
    return handoff.channels.filter(frame => this.currentTerminalHandoff(profileId, frame))
  }
  private readonly gitDrafts = new Map<string, GitHandoff>()
  /** Keep the latest handoff of a Git tab (drafts, amend target, diff comments), from the renderer that shows it, so it
   * survives a move between windows however the old window closes. Kept in memory only. */
  setGitDrafts(profileId: string, id: string, drafts: unknown, senderId: number): void {
    const tab = this.projects.get(profileId)?.tabs.find(entry => entry.id === id && entry.kind === 'git')
    if (!tab) throw new Error('Git tab closed')
    if (!this.rendersTab(profileId, id, senderId)) throw new Error(DETACHED_TAB_MESSAGE)
    const valid = validGitHandoff(drafts)
    if (!valid) throw new Error('Commit message drafts and diff comments are too large to keep')
    this.gitDrafts.set(id, valid)
  }
  /** The handoff kept for a Git tab, for the renderer that shows it now. */
  gitDraftsFor(profileId: string, id: string, senderId: number): GitHandoff | null {
    if (!this.projects.get(profileId)?.tabs.some(entry => entry.id === id && entry.kind === 'git') || !this.rendersTab(profileId, id, senderId)) return null
    const drafts = this.gitDrafts.get(id)
    return drafts ? structuredClone(drafts) : null
  }
  /** Resolve a Git tab's current owner only if `senderId` is the renderer currently showing it. */
  resolveGitTab(profileId: string, id: string, senderId: number): { ownerId: string | undefined; detached: boolean } | null {
    const tab = this.projects.get(profileId)?.tabs.find(entry => entry.id === id && entry.kind === 'git')
    if (!tab || !this.rendersTab(profileId, id, senderId)) return null
    return { ownerId: tab.ownerId, detached: tab.detached === true }
  }
  /** A Git tab's owner, also while its panel is hidden or another window takes it over. Null once it is closed. */
  gitTabOwner(profileId: string, id: string): { ownerId: string | undefined } | null {
    const tab = this.projects.get(profileId)?.tabs.find(entry => entry.id === id && entry.kind === 'git')
    return tab ? { ownerId: tab.ownerId } : null
  }
  /** Whether an eligible live session may read a shared workspace Git tab of `profileId`. */
  canAccessSharedTab(sessionId: string, profileId: string): boolean {
    const owner = this.ownerFor(sessionId, profileId)
    if (!owner) return false
    const session = this.options.session(sessionId)
    const bridge = this.bridges.get(sessionId)
    if (!session || !liveSession(session.status) || !this.gitNotesAllowed(session, bridge)) return false
    if (this.options.multipleDocuments?.()) return true
    return this.options.currentSession() === sessionId
      && (this.options.currentProject ? this.options.currentProject() === profileId : true)
  }
  /** The owner id that `git-notes` requests from this session carry. */
  gitNotesOwner(sessionId: string, profileId: string): string | undefined { return this.ownerFor(sessionId, profileId) }
  /** Whether `sessionId` currently has a live, policy-allowed bridge that can call `git-notes`. Pure state check. */
  hasGitNotesBridge(sessionId: string): boolean {
    const bridge = this.bridges.get(sessionId)
    if (!bridge || this.stopping) return false
    const session = this.options.session(sessionId)
    const owner = this.ownerFor(sessionId, bridge.profileId)
    return Boolean((bridge.wsl ? owner && !this.releasing.has(owner) : bridge.connected) && owner && session && liveSession(session.status)
      && this.gitNotesAllowed(session, bridge))
  }
  setToolWindowBounds(profileId: string, id: string, value: ToolWindowBounds): void {
    if (this.stopping) return
    const tab = this.projects.get(profileId)?.tabs.find(entry => entry.id === id && this.detachedTool(entry))
    const bounds = readToolWindowBounds(value)
    if (!tab || !bounds || (tab.windowBounds?.x === bounds.x && tab.windowBounds.y === bounds.y
      && tab.windowBounds.width === bounds.width && tab.windowBounds.height === bounds.height)) return
    tab.windowBounds = bounds
    if (this.boundsSave) clearTimeout(this.boundsSave)
    this.boundsSave = setTimeout(() => this.save(false), 300)
    this.boundsSave.unref()
  }

  private popOutTool(project: PanelProject, tab: ToolTab, atCursor: boolean): void {
    if (this.detachedTool(tab)) { this.options.windows?.focus(tab.id); return }
    const windows = this.options.windows
    if (!windows) throw new Error('Tabs cannot open in their own window here')
    if (tab.kind === 'git' && this.options.gitBusy?.(project.profileId)) throw new Error(GIT_BUSY_MESSAGE)
    const strip = this.projectPanelTabs(project), index = strip.findIndex(entry => entry.id === tab.id)
    const wasActive = project.activeId === tab.id
    tab.detached = true
    // The panel stays open, as after a browser page moves out: it shows the nearest docked tab, or its empty state.
    if (wasActive) { project.activeId = dockedNeighbor(strip, index, tab.id); project.broadcast = false }
    // The window that renders the file watches it again once it shows it.
    this.fileWatchers.unwatch(tab.id)
    try { windows.open(project.profileId, tab, atCursor) } catch (error) {
      delete tab.detached
      if (wasActive) { project.activeId = tab.id; project.visible = true }
      throw error
    }
    delete tab.originFolderId
  }
  /** Put a detached tool tab back in its panel. `select` shows it there, when its panel is the one on screen. */
  private dockTool(project: PanelProject, tab: ToolTab, select: boolean): void {
    if (this.detachedTool(tab)) {
      // The window goes before anything is broadcast, so its view never runs against the panel's.
      this.options.windows?.close(tab.id)
      delete tab.detached
      this.fileWatchers.unwatch(tab.id)
    }
    if (select && this.canAccess(tab, project.ownerId, project.profileId)) this.showDockedTab(project, tab)
    else if (!project.activeId && this.projectPanelTabs(project).some(entry => entry.id === tab.id)) project.activeId = tab.id
  }

  private showDockedTab(project: PanelProject, tab: ToolTab): void {
    project.activeId = tab.id
    project.visible = true
    project.selectionRevision = ++this.selectionStamp
  }
  /** The tab's window went away by itself (closed by its frame, crashed, or failed to load): dock the tab without
   * changing which session or project is in front. A failed load also selects it, so it is not lost from view. */
  toolWindowGone(profileId: string, id: string, failure?: unknown): void {
    if (this.stopping) return
    const project = this.projects.get(profileId), tab = project?.tabs.find(entry => entry.id === id)
    if (!project || !tab || !this.detachedTool(tab)) return
    this.dockTool(this.panel(project, tab.ownerId), tab, failure !== undefined)
    if (failure !== undefined) this.options.error(failure)
    this.save()
  }
  /** Return to panel, from the tab's window: bring its workspace and session forward, then dock and show it there. */
  async returnToolToPanel(profileId: string, id: string): Promise<void> {
    const first = this.projects.get(profileId)?.tabs.find(entry => entry.id === id)
    if (!first || !this.detachedTool(first)) return
    if (first.kind === 'git' && this.options.gitBusy?.(profileId)) throw new Error(GIT_BUSY_MESSAGE)
    // A session's tab goes back to that session's panel, which only the main window shows: not while the session is out.
    const ownerOut = (tab: ToolTab): boolean => tab.ownerId !== undefined && this.options.ownerPanelShown?.(profileId, tab.ownerId) === false
    if (ownerOut(first)) throw new Error(TOOL_OWNER_DETACHED_MESSAGE)
    await this.options.activateProject?.(profileId, first.ownerId)
    // Revalidate after activation: the workspace or tab may have closed meanwhile.
    const project = this.projects.get(profileId), tab = project?.tabs.find(entry => entry.id === id)
    if (this.stopping || !project || !tab || !this.detachedTool(tab)) return
    if (tab.kind === 'git' && this.options.gitBusy?.(profileId)) throw new Error(GIT_BUSY_MESSAGE)
    if (ownerOut(tab)) throw new Error(TOOL_OWNER_DETACHED_MESSAGE)
    this.switchPanel(project)
    this.dockTool(this.panel(project, tab.ownerId), tab, true)
    if (tab.ownerId && this.options.multipleDocuments?.()) this.save()
    else this.showProject(profileId)
    const owner = this.renderWindow(profileId, id)
    if (owner && !owner.isDestroyed()) {
      if (owner.isMinimized()) owner.restore()
      owner.show(); owner.focus()
    }
  }
  /** Resolve the pages addressable by each live session without opening a page. */
  private syncConnections(): boolean {
    const current = this.options.currentSession()
    let changed = false
    for (const [id, bridge] of this.bridges) {
      const session = this.options.session(id)
      const owner = this.ownerFor(id, bridge.profileId)
      const connected = Boolean(owner && session && this.bridgeAllowed(session, bridge) && liveSession(session.status) && !this.releasing.has(owner))
      const globalAccess = this.hasGlobalAccess(bridge.profileId, owner, connected)
      const project = this.projects.get(bridge.profileId)
      const group = this.groups.get(bridge.profileId), globalGroup = this.groups.get(GLOBAL_TOOLS_KEY)
      const hasLivePage = (pageId: number): boolean => Boolean(group?.browser.hasPage(pageId) || (globalAccess && globalGroup?.browser.hasPage(pageId)))
      const focused = this.focusPages.get(owner ?? bridge.profileId) ?? this.focusPages.get(bridge.profileId)
      const globalFocused = globalAccess ? this.focusPages.get(GLOBAL_TOOLS_KEY) : undefined
      const projectPages = project?.tabs.filter(tab => tab.pageId !== undefined && this.canAccess(tab, owner, bridge.profileId)) ?? []
      const globalPages = globalAccess ? this.global.tabs.filter(tab => tab.pageId !== undefined) : []
      const pages = [...projectPages, ...globalPages]
      const selected = pages.find(tab => tab.pageId === focused && (id === current || tab.ownerId === owner))?.pageId
        ?? pages.find(tab => tab.pageId === bridge.uiPageId)?.pageId
        ?? pages.find(tab => tab.id === project?.activeId)?.pageId
        ?? pages.find(tab => tab.pageId === globalFocused && id === current)?.pageId
        ?? pages[0]?.pageId
      const pageId = connected && selected !== undefined && hasLivePage(selected) ? selected : null
      if (bridge.globalAccess !== globalAccess) {
        bridge.globalAccess = globalAccess
        bridge.globalRevision++
        changed = true
      }
      if (bridge.connected !== connected || bridge.uiPageId !== pageId ||
          (bridge.pageId !== null && !pages.some(tab => tab.pageId === bridge.pageId))) {
        // Each document is its own foreground panel. Selecting its private page also targets its agent.
        const keepPrivateCursor = connected && !this.options.multipleDocuments?.() && id !== current
          && projectPages.some(tab => tab.ownerId === owner && tab.pageId === bridge.pageId)
        const nextPage = keepPrivateCursor ? bridge.pageId : pageId
        if (bridge.connected !== connected || bridge.pageId !== nextPage) bridge.revision++
        // A WSL grant belongs to one uninterrupted connection. It never comes back by itself.
        if (!connected && bridge.wsl) {
          bridge.terminalGranted = false
          if (bridge.connected) void bridge.wsl.desktop?.close().catch(this.options.error)
        }
        bridge.connected = connected; bridge.pageId = nextPage; bridge.uiPageId = pageId
        changed = true
      }
    }
    return changed
  }
  private sweepRecordings(): void {
    // A workspace or global page belongs to whichever session is in front: a recording loses it as soon as that changes.
    // One left with no page ends and waits for its owner's review, instead of holding the browser for a session not in front.
    for (const [groupKey, group] of this.groups) {
      const ended = group.browser.sweepRecording()
      if (!ended) continue
      const origin = groupKey === GLOBAL_TOOLS_KEY ? this.activeGlobalRecording : null
      if (groupKey === GLOBAL_TOOLS_KEY) this.activeGlobalRecording = null
      const targetProfile = origin ? origin.profileId : groupKey
      const targetOwner = origin ? origin.owner : ended
      void group.browser.discardRecording(ended).then(log => { if (log) this.handOffRecording(targetProfile, targetOwner, log) }).catch(this.options.error)
    }
  }
  refreshConnections(): void {
    this.refreshFolderForeground()
    this.sweepRecordings()
    const project = this.shownProject ? this.projects.get(this.shownProject) : undefined
    const id = this.options.currentSession()
    const live = Boolean(id && liveSession(this.options.session(id)?.status))
    const resumed = !this.shownSessionLive && live
    this.shownSessionLive = live
    if (project && (this.switchPanel(project) || resumed)) {
      try { this.restoreSelected(project) } catch (error) { this.options.error(error) }
      this.syncShownBrowserBounds()
      this.syncConnections()
      this.save()
    } else if (this.syncConnections()) this.options.changed()
    // The session in front owns workspace and global pages, so what a page window's Record or Stop offers can change here.
    for (const group of this.groups.values()) group.browser.syncWindows()
  }
  private restoreSelected(project: PanelProject): void {
    const tab = this.projectPanelTabs(project).find(tab => tab.id === project.activeId)
    const session = this.options.currentSession()
    const live = session && liveSession(this.options.session(session)?.status)
    if (project.visible && tab && (!tab.ownerId || live || tab.pageId !== undefined) && !this.releasing.has(tab.ownerId ?? '') && !this.promotingTabs.has(tab.id) && !this.suspendingPages.has(tab.id)) {
      this.ensurePage(project, tab)
      if (tab.pageId !== undefined) this.groups.get(tab.global ? GLOBAL_TOOLS_KEY : project.profileId)?.browser.selectUiPage(tab.pageId)
    }
  }
  /** Raise the window of the page this session's agent uses, if that page is in its own window. Returns whether it did. */
  showSessionWindow(sessionId: string): boolean {
    this.refreshConnections()
    const bridge = this.bridges.get(sessionId)
    if (!bridge?.connected || bridge.pageId === null) return false
    const found = this.bridgeGroupForPage(bridge.profileId, bridge.pageId)
    if (!found) return false
    const tab = found.groupKey === GLOBAL_TOOLS_KEY
      ? this.global.tabs.find(entry => entry.pageId === bridge.pageId)
      : this.projects.get(bridge.profileId)?.tabs.find(entry => entry.pageId === bridge.pageId)
    if (!tab?.detached) return false
    found.group.browser.popOutPage(bridge.pageId)
    return true
  }

  /** Resolve the browser tab to reveal in a session document panel without changing the agent's target. */
  sessionBrowserTabId(profileId: string, sessionId: string, actor: ToolActor): string | null {
    this.refreshConnections()
    const root = this.projects.get(profileId)
    if (!root) return null
    const panel = this.panel(root, actor.ownerId)
    const browserTabs = this.projectPanelTabs(panel).filter(entry => entry.kind === 'browser')
    if (!browserTabs.length) return null
    const bridge = this.bridges.get(sessionId)
    const connected = bridge?.connected && bridge.pageId !== null
      ? browserTabs.find(entry => entry.pageId === bridge.pageId)
      : undefined
    if (connected) return connected.id
    const focusedPageId = actor.ownerId ? this.focusPages.get(actor.ownerId) : undefined
    const focused = focusedPageId !== undefined ? browserTabs.find(entry => entry.pageId === focusedPageId) : undefined
    if (focused) return focused.id
    const active = browserTabs.find(entry => entry.id === panel.activeId)
    if (active) return active.id
    return (browserTabs.find(entry => !entry.detached) ?? browserTabs[0])?.id ?? null
  }

  pageOwner(pageId: number): { profileId: string; ownerId: string | undefined; global?: true } | undefined {
    const globalTab = this.global.tabs.find(tab => tab.pageId === pageId)
    if (globalTab) return { profileId: GLOBAL_TOOLS_KEY, ownerId: undefined, global: true }
    for (const project of this.projects.values()) {
      const tab = project.tabs.find(tab => tab.pageId === pageId)
      if (tab) return { profileId: project.profileId, ownerId: tab.ownerId }
    }
    return undefined
  }

  private async moveSessionPage(sessionId: string, bridge: Bridge, group: Group, pageId: number, action: 'pop-out' | 'return') {
    const profileId = bridge.profileId
    const session = this.options.session(sessionId)
    const owner = this.ownerFor(sessionId, profileId)
    const project = this.projects.get(profileId)
    const tab = project?.tabs.find(entry => entry.pageId === pageId)
    const multiple = this.options.multipleDocuments?.()
    const document = multiple && owner ? this.options.documentWindow?.(profileId, owner) : null
    const ownsPanel = multiple ? document && !document.isDestroyed()
      : this.options.currentSession() === sessionId && this.shownProject === profileId && project?.ownerId === owner
    if (this.stopping || this.bridges.get(sessionId) !== bridge || !bridge.connected || !this.bridgeAllowed(session, bridge) || !liveSession(session?.status)
      || !ownsPanel || this.groups.get(profileId) !== group
      || !owner || this.releasing.has(owner) || this.options.ownerPanelShown?.(profileId, owner) === false
      || bridge.pageId !== pageId || tab?.ownerId !== owner || tab.kind !== 'browser' || !tab.resource) {
      throw new Error('Select an exclusively owned browser page in its active session before moving its window.')
    }
    if (group.browser.windowMoveBusy) throw new Error('Finish browser activity before moving the page window.')
    const before = group.browser.windowState(pageId)
    const window = action === 'pop-out'
    if (before.window === window) return { pageId, ...before, changed: false }
    await this.action(profileId, { type: action, id: tab.id, expectedOwnerId: owner },
      multiple ? { ownerId: owner, sessionId, document: true } : undefined)
    const state = group.browser.hasPage(pageId) ? group.browser.windowState(pageId) : { window, ready: false }
    return { pageId, ...state, ready: state.ready && bridge.pageId === pageId && this.bridges.get(sessionId) === bridge, changed: true }
  }
  private project(id: string, width?: number): PanelProject {
    if (this.removedProjects.has(id)) throw new Error('Workspace no longer exists')
    if (!this.options.project(id)) throw new Error('Workspace no longer exists')
    let project = this.projects.get(id)
    if (!project) {
      project = { profileId: id, browserProfileId: randomUUID(), overrides: this.options.defaults().overrides,
        tabs: [], layouts: Object.create(null), revisions: Object.create(null), activeId: null, visible: false, width: this.width(width) }
      this.projects.set(id, project)
    }
    this.switchPanel(project)
    return project
  }
  private launcherOptions() {
    return { recent: this.options.browserOptions().history?.list() ?? [], ...(process.platform === 'win32' ? { windowsHome: homedir() } : {}) }
  }
  state(): ToolsState {
    this.syncConnections()
    const connections: BrowserConnection[] = [...this.bridges].filter(([, bridge]) => bridge.connected)
      .map(([sessionId, bridge]) => ({ sessionId, profileId: bridge.profileId, pageId: bridge.pageId }))
    const projects = [...this.projects.values()].map(({ layouts: _layouts, revisions: _revisions, ...view }) => view)
    return this.snapshot(this.global, projects, connections)
  }
  private snapshot(global: GlobalTools, projects: ProjectTools[], connections: BrowserConnection[]): ToolsState {
    const state = structuredClone({ sequence: ++this.snapshotSequence, global, projects, connections, ...this.launcherOptions() })
    // Match the actual page after document filtering. Neither the tab's saved owner nor the
    // session in front identifies the caller on a shared page.
    const markTest = (key: string, tabs: ToolTab[]): void => {
      const test = this.groups.get(key)?.browser.testActivity
      if (!test) return
      const tab = tabs.find(entry => entry.kind === 'browser' && entry.pageId === test.pageId)
      if (tab) tab.browserTest = { sessionId: test.session?.id ?? null }
    }
    markTest(GLOBAL_TOOLS_KEY, state.global.tabs)
    for (const project of state.projects) markTest(project.profileId, project.tabs)
    return state
  }
  private save(notify = true): void {
    if (this.stopping) return
    if (this.boundsSave) { clearTimeout(this.boundsSave); this.boundsSave = null }
    const globalTabs = this.global.tabs.map(tab => {
      let url: string | null = null
      try { url = tab.url ? restorableUrl(tab.url) : null } catch { /* Blank or invalid URL. */ }
      return { id: tab.id, kind: tab.kind, global: true as const, label: tab.label, color: tab.color, url: url ?? undefined, windowBounds: tab.windowBounds }
    })
    const globalSavedIds = new Set(globalTabs.map(tab => tab.id))
    const projects = [...this.projects.values()].map(project => {
      const key = project.ownerId ?? WORKSPACE_LAYOUT_KEY
      const layouts = { ...project.layouts, [key]: { ...project.layouts[key], activeId: project.activeId, visible: project.visible } }
      const tabs = project.tabs.filter(tab => tab.kind !== 'new' && !tab.terminal?.temporary).map(tab => {
        let url: string | null = null
        try { url = tab.url ? restorableUrl(tab.url) : null } catch { /* Blank or invalid URL. */ }
        return { id: tab.id, kind: tab.kind, ownerId: tab.ownerId, localCwd: tab.localCwd, wslCwd: tab.wslCwd, windowsShell: tab.windowsShell, label: tab.label,
          color: tab.color, url: url ?? undefined, terminal: tab.terminal, gitSelectionKey: tab.gitSelectionKey, windowBounds: tab.windowBounds,
          file: tab.file ? { root: tab.file.root, path: tab.file.path } : undefined }
      })
      const savedIds = new Set([...tabs.map(tab => tab.id), ...globalSavedIds])
      for (const [key, layout] of Object.entries(layouts)) {
        if (layout.activeId && !savedIds.has(layout.activeId)) layouts[key] = { ...layout, activeId: null }
      }
      const { workspace = { activeId: null, visible: false }, ...sessions } = layouts
      return { profileId: project.profileId, browserProfileId: project.browserProfileId, overrides: project.overrides,
        width: project.width, ...workspace, layouts: sessions, tabs }
    })
    const text = JSON.stringify({ version: 4, global: { browserProfileId: this.global.browserProfileId, overrides: this.global.overrides, tabs: globalTabs }, projects })
    if (!this.profileRecoveryRequired) this.writing = this.writing.catch(() => {}).then(() => writeFileAtomic(this.file, text))
    void this.writing.catch(this.options.error)
    if (notify) this.options.changed()
  }
  private limit(): string | null {
    const counts = [...this.groups].map(([id, group]) => ({ name: id === GLOBAL_TOOLS_KEY ? 'All workspaces' : (this.options.project(id)?.name ?? id), count: group.browser.pageCount }))
    return counts.reduce((sum, entry) => sum + entry.count, 0) < 32 ? null
      : `32 browser pages are already open. Close a page first. ${counts.filter(entry => entry.count).map(entry => `${entry.name}: ${entry.count}`).join(', ')}`
  }
  private ensurePage(panel: ProjectTools, tab: ToolTab): void {
    // Browser callbacks outlive any one document's layout.
    if (tab.kind !== 'browser' || tab.pageId !== undefined) return
    const limit = this.limit(); if (limit) throw new Error(limit)
    const isGlobal = tab.global === true
    const project = isGlobal ? null : this.projects.get(panel.profileId)!
    const groupKey = isGlobal ? GLOBAL_TOOLS_KEY : project!.profileId
    const browserProfileId = isGlobal ? this.global.browserProfileId : project!.browserProfileId
    const overrides = isGlobal ? this.global.overrides : project!.overrides
    const tabList = isGlobal ? this.global.tabs : project!.tabs
    let group = this.groups.get(groupKey)
    if (!group) {
      const owner = this.options.owner(); if (!owner || owner.isDestroyed()) throw new Error('Main window unavailable')
      const profile = browserProfilePaths(this.options.userData, browserProfileId)
      const partitionId = this.options.defaults().shared ? SHARED_BROWSER_PROFILE_ID : browserProfileId
      const partition = browserProfilePaths(this.options.userData, partitionId).partition
      // Mark private page preferences before Chromium loads them so startup collection cannot leak them into shared settings.
      const sharedPreferences = prepareProjectDevtoolsSettings(this.options.userData, partitionId,
        partitionId !== SHARED_BROWSER_PROFILE_ID && overrides === 'private', this.initializedPartitions.has(partition))
      this.initializedPartitions.add(partition)
      const browser = new BrowserDebug(owner, profile.settings, { ...this.options.browserOptions(), partition,
        ...(overrides === 'private' ? { devtoolsPartition: profile.devtoolsPartition } : {}),
        projectMode: true, tabId: `project:${groupKey}`, canCreatePage: () => this.limit(),
        panelAllowsPage: pageId => {
          if (isGlobal) return this.shownProject !== null && this.global.tabs.some(entry => entry.pageId === pageId)
          const entry = project!.tabs.find(item => item.pageId === pageId)
          if (!entry) return false
          if (this.options.multipleDocuments?.() && entry.ownerId) return false
          return this.shownProject === project!.profileId && (!entry.ownerId || entry.ownerId === this.foreground(project!.profileId))
        },
        pageUsesMainHost: pageId => {
          if (isGlobal) return true
          const entry = project!.tabs.find(item => item.pageId === pageId)
          return !(this.options.multipleDocuments?.() && entry?.ownerId)
        },
        allowedPanelPages: pageId => this.allowedPanelPagesFor(groupKey, pageId),
        notify: (name, pageId) => {
          const targetId = pageId ?? this.groups.get(groupKey)?.browser.snapshot.activePageId
          const active = tabList.find(entry => entry.pageId === targetId)
          if (!active?.resource) return
          const targetWindow = isGlobal ? owner : this.renderWindow(project!.profileId, active.id)
          if (targetWindow && !targetWindow.isDestroyed()) targetWindow.webContents.send('desktop:browser-shortcut', active.resource, name)
        },
        onNewTab: pageId => {
          if (isGlobal) {
            const target = this.activeWorkspaceId()
            if (!target) return
            void Promise.resolve(this.options.activateProject?.(target))
              .then(() => this.action(target, { type: 'add', kind: 'new' })).catch(this.options.error)
            return
          }
          const ownerId = project!.tabs.find(entry => entry.pageId === pageId)?.ownerId
          void Promise.resolve(this.options.activateProject?.(project!.profileId, ownerId))
            .then(() => this.action(project!.profileId, { type: 'add', kind: 'new' },
              ownerId && this.options.multipleDocuments?.() ? { ownerId, document: true } : undefined)).catch(this.options.error)
        },
        onReturnToPanel: pageId => this.returnBrowserToPanel(groupKey, pageId),
        recordControl: this.windowRecordControl(groupKey),
        onPageFocus: pageId => {
          if (isGlobal) this.focusGlobalPage(pageId)
          else this.focusPage(project!, pageId)
          this.refreshConnections()
        },
        onPopup: (pageId, openerId) => {
          if (isGlobal) {
            if (this.global.tabs.some(entry => entry.pageId === openerId)) this.global.tabs.push({ id: randomUUID(), kind: 'browser', title: 'Browser', global: true, pageId })
            return
          }
          const opener = project!.tabs.find(entry => entry.pageId === openerId)
          if (opener) project!.tabs.push({ id: randomUUID(), kind: 'browser', title: 'Browser', ownerId: opener.ownerId, pageId })
        },
        testActivityChanged: () => { if (!this.stopping) this.options.changed() },
        changed: () => this.reconcile(groupKey), endpointPath: join(this.options.userData, 'unused-project-control', randomUUID()) })
      browser.setBounds(null)
      group = { browser, generation: randomUUID() }
      this.groups.set(groupKey, group)
      tab.pageId = browser.pageList()[0]!.id
      if (sharedPreferences) browser.initializePreferences(sharedPreferences,
        values => completeProjectDevtoolsSharing(this.options.userData, partitionId, values))
    } else tab.pageId = group.browser.createPage()
    tab.resource = `tool:${tab.id}`
    if (!panel.documentPanel && (!isGlobal || (this.shownProject === panel.profileId && panel.visible && panel.activeId === tab.id))) {
      group.browser.selectUiPage(tab.pageId)
    }
    // A new page creation selects already, so selectUiPage may not record it: enroll it before its first navigation.
    group.browser.followRecording(tab.pageId)
    if (tab.url) {
      const targetUrl = tab.url
      this.pendingLiveUrls.set(tab.id, targetUrl)
      void group.browser.loadUrl(tab.pageId, targetUrl).catch(this.options.error).finally(() => {
        if (this.pendingLiveUrls.get(tab.id) === targetUrl) this.pendingLiveUrls.delete(tab.id)
      })
    }
  }
  private async returnBrowserToPanel(groupKey: string, pageId: number): Promise<void> {
    if (groupKey === GLOBAL_TOOLS_KEY) {
      const target = this.activeWorkspaceId()
      if (!target) return
      const tab = this.global.tabs.find(entry => entry.pageId === pageId)
      if (this.stopping || !tab || !this.groups.get(GLOBAL_TOOLS_KEY)?.browser.hasPage(pageId)) return
      await this.action(target, { type: 'return', id: tab.id })
      this.showProject(target)
      const owner = this.options.owner()
      if (owner && !owner.isDestroyed()) {
        if (owner.isMinimized()) owner.restore()
        owner.show(); owner.focus()
      }
      return
    }
    const ownerId = this.projects.get(groupKey)?.tabs.find(tab => tab.pageId === pageId)?.ownerId
    await this.options.activateProject?.(groupKey, ownerId)
    // Revalidate after activation: the workspace or page may have closed while awaiting it.
    const project = this.projects.get(groupKey)
    const tab = project?.tabs.find(tab => tab.pageId === pageId)
    if (this.stopping || !tab || !this.groups.get(groupKey)?.browser.hasPage(pageId)) return
    // Return docks, selects and shows the tab in one step; selecting a windowed tab only raises its window.
    if (ownerId && this.options.multipleDocuments?.()) {
      await this.action(groupKey, { type: 'return', id: tab.id }, { ownerId, document: true })
      const docWin = this.options.documentWindow?.(groupKey, ownerId)
      if (docWin && !docWin.isDestroyed()) {
        if (docWin.isMinimized()) docWin.restore()
        docWin.show(); docWin.focus()
      }
      return
    }
    await this.action(groupKey, { type: 'return', id: tab.id })
    this.showProject(groupKey)
    const owner = this.options.owner()
    if (owner && !owner.isDestroyed()) {
      if (owner.isMinimized()) owner.restore()
      owner.show(); owner.focus()
    }
  }
  /** Remove a global tab and repair active selection / visibility across every workspace and session layout. */
  private removeGlobalTab(id: string): void {
    const index = this.global.tabs.findIndex(tab => tab.id === id)
    if (index < 0) return
    const oldGlobal = [...this.global.tabs]
    const [removed] = this.global.tabs.splice(index, 1)
    this.pendingLiveUrls.delete(id)
    if (removed!.pageId !== undefined) {
      for (const bridge of this.bridges.values()) if (bridge.pageId === removed!.pageId) { bridge.pageId = null; bridge.revision++ }
    }
    for (const project of this.projects.values()) {
      const oldStrip = panelTabs(project, oldGlobal)
      const visibleIndex = oldStrip.findIndex(tab => tab.id === id)
      const nextStrip = panelTabs(project, this.global.tabs)
      if (project.activeId === id) project.activeId = dockedNeighbor(nextStrip, visibleIndex)
      if (visibleIndex >= 0 && !removed!.detached && !nextStrip.some(tab => !tab.detached)) project.visible = false
      for (const [key, layout] of Object.entries(project.layouts)) {
        const layoutOwner = key === WORKSPACE_LAYOUT_KEY ? undefined : key
        const layoutView = { ...project, ownerId: layoutOwner }
        const oldLayoutStrip = panelTabs(layoutView, oldGlobal)
        const layoutIdx = oldLayoutStrip.findIndex(tab => tab.id === id)
        const nextLayoutStrip = panelTabs(layoutView, this.global.tabs)
        if (layout.activeId === id) layout.activeId = dockedNeighbor(nextLayoutStrip, layoutIdx)
        if (layoutIdx >= 0 && !removed!.detached && !nextLayoutStrip.some(tab => !tab.detached)) layout.visible = false
      }
    }
  }
  /** A global tab moved into its own window: move any workspace/session layout pointing at it to its nearest docked neighbor. */
  private detachGlobalTab(id: string): void {
    for (const project of this.projects.values()) {
      const strip = panelTabs(project, this.global.tabs)
      const index = strip.findIndex(tab => tab.id === id)
      if (index >= 0 && project.activeId === id) project.activeId = dockedNeighbor(strip, index, id)
      for (const [key, layout] of Object.entries(project.layouts)) {
        if (layout.activeId !== id) continue
        const layoutOwner = key === WORKSPACE_LAYOUT_KEY ? undefined : key
        const layoutStrip = panelTabs({ ...project, ownerId: layoutOwner }, this.global.tabs)
        const layoutIdx = layoutStrip.findIndex(tab => tab.id === id)
        if (layoutIdx >= 0) layout.activeId = dockedNeighbor(layoutStrip, layoutIdx, id)
      }
    }
  }
  private reconcile(groupKey: string): void {
    if (this.stopping) return
    const group = this.groups.get(groupKey)
    if (!group) return
    const pages = group.browser.pageList()
    if (groupKey === GLOBAL_TOOLS_KEY) {
      let removed = false, moved = false
      for (const tab of [...this.global.tabs]) {
        if (tab.pageId !== undefined && !pages.some(page => page.id === tab.pageId)) {
          if (this.suspendingPages.has(tab.id)) {
            delete tab.pageId; delete tab.resource; delete tab.detached; delete tab.error
          } else this.removeGlobalTab(tab.id)
          removed = true
        }
      }
      for (const page of pages) {
        let tab = this.global.tabs.find(entry => entry.pageId === page.id)
        if (!tab) {
          tab = { id: randomUUID(), kind: 'browser', title: page.title, global: true }
          this.global.tabs.push(tab)
        }
        const wasDetached = Boolean(tab.detached)
        const url = page.url || this.pendingLiveUrls.get(tab.id) || ''
        if (page.url) this.pendingLiveUrls.delete(tab.id)
        Object.assign(tab, { pageId: page.id, resource: `tool:${tab.id}`, title: page.title, url, detached: Boolean(page.window), error: page.error })
        if (!wasDetached && tab.detached) { this.detachGlobalTab(tab.id); moved = true }
      }
      if (!pages.length) {
        this.groups.delete(GLOBAL_TOOLS_KEY); this.focusPages.delete(GLOBAL_TOOLS_KEY)
        const recording = group.browser.activeRecording
        const origin = this.activeGlobalRecording
        this.activeGlobalRecording = null
        if (recording) this.handOffRecording(origin?.profileId ?? GLOBAL_TOOLS_KEY, origin?.owner ?? recording.owner, recording.log)
        void group.browser.dispose().catch(this.options.error)
      }
      const shown = this.shownProject ? this.projects.get(this.shownProject) : undefined
      if ((removed || moved) && shown?.visible) {
        const selected = this.findTab(shown, shown.activeId)
        if (selected && !this.releasing.has(selected.ownerId ?? '') && !this.suspendingPages.has(selected.id)) { try { this.restoreSelected(shown) } catch (error) { this.options.error(error) } }
      }
      this.syncShownBrowserBounds()
      this.save()
      return
    }
    const project = this.projects.get(groupKey)
    if (!project) return
    const promoting = project.tabs.some(tab => this.promotingTabs.has(tab.id))
    let removed = false
    for (const tab of [...project.tabs]) {
      if (tab.pageId !== undefined && !pages.some(page => page.id === tab.pageId)) {
        for (const bridge of this.bridges.values()) if (bridge.profileId === groupKey && bridge.pageId === tab.pageId) { bridge.pageId = null; bridge.revision++ }
        if (this.promotingTabs.has(tab.id)) {
          delete tab.pageId; delete tab.resource; delete tab.detached; delete tab.error
          continue
        }
        if (this.suspendingPages.has(tab.id)) {
          delete tab.pageId; delete tab.resource; delete tab.detached; delete tab.error
        } else removeToolTab(project, tab.id, this.global.tabs)
        removed = true
      }
    }
    for (const page of pages) {
      let tab = project.tabs.find(tab => tab.pageId === page.id)
      if (!tab) {
        const opener = group.browser.openerOf(page.id)
        const ownerId = project.tabs.find(entry => entry.pageId === opener)?.ownerId
        tab = { id: randomUUID(), kind: 'browser', title: page.title, ownerId }
        project.tabs.push(tab)
      }
      const url = page.url || this.pendingLiveUrls.get(tab.id) || ''
      if (page.url) this.pendingLiveUrls.delete(tab.id)
      Object.assign(tab, { pageId: page.id, resource: `tool:${tab.id}`, title: page.title, url, detached: Boolean(page.window), error: page.error })
    }
    // The panel never shows a page that lives in its own window: move to the nearest docked tab instead.
    const visible = this.projectPanelTabs(project)
    const activeIndex = visible.findIndex(tab => tab.id === project.activeId)
    const moved = activeIndex >= 0 && visible[activeIndex]!.detached === true
    if (moved) project.activeId = dockedNeighbor(visible, activeIndex, project.activeId!)
    for (const [key, layout] of Object.entries(project.layouts)) {
      if (!layout.activeId) continue
      const layoutOwner = key === WORKSPACE_LAYOUT_KEY ? undefined : key
      const layoutStrip = this.options.multipleDocuments?.() && layoutOwner
        ? project.tabs.filter(tab => tab.ownerId === layoutOwner)
        : panelTabs({ ...project, ownerId: layoutOwner }, this.global.tabs)
      const layoutIdx = layoutStrip.findIndex(tab => tab.id === layout.activeId)
      if (layoutIdx >= 0 && layoutStrip[layoutIdx]!.detached === true) {
        layout.activeId = dockedNeighbor(layoutStrip, layoutIdx, layout.activeId)
      }
    }
    if (!pages.length) {
      this.groups.delete(groupKey); this.focusPages.delete(groupKey)
      // The last page closed: what was recorded so far stays for review.
      const recording = group.browser.activeRecording
      if (recording) this.handOffRecording(groupKey, recording.owner, recording.log)
      void group.browser.dispose().catch(this.options.error)
    }
    // While promoting a tab out of this project, suppress intermediate neighbor restore/save so no lazy tab steals the freed page slot.
    if (promoting) return
    if ((removed || moved) && project.visible && this.shownProject === groupKey) {
      const selected = this.findTab(project, project.activeId)
      if (selected && !this.releasing.has(selected.ownerId ?? '') && !this.suspendingPages.has(selected.id)) { try { this.restoreSelected(project) } catch (error) { this.options.error(error) } }
    }
    this.syncShownBrowserBounds()
    this.save()
  }
  /** Switch projects without destroying live pages; restore only the selected page. */
  showProject(profileId: string | null, initialWidth?: number): void {
    const switched = this.shownProject !== profileId
    if (switched) for (const project of this.projects.values()) project.broadcast = false
    this.shownProject = profileId
    this.refreshFolderForeground()
    if (switched) this.sweepRecordings()
    if (!profileId) {
      this.syncShownBrowserBounds()
      const changed = this.syncConnections()
      if (switched) for (const group of this.groups.values()) group.browser.syncWindows()
      if (changed) this.options.changed()
      return
    }
    const project = this.project(profileId, initialWidth)
    this.restoreSelected(project)
    this.syncShownBrowserBounds()
    this.syncConnections()
    if (switched) for (const group of this.groups.values()) group.browser.syncWindows()
    this.save()
  }
  // --- Workflow recordings ------------------------------------------------------------------------------------------

  /** Who a browser tab's recording belongs to: the tab's session, or for a workspace/global tab the session in front (or,
   * with none, the workspace/global bucket itself, whose recordings can be saved but not shared). */
  private recordingOwner(id: string): { browser: BrowserDebug; pageId: number; isGlobal: boolean; profileId: string; owner: string; startedWorkspaceId: string | null; eligible: (pageId: number) => boolean } {
    const { browser, tab, project } = this.resource(id)
    const pageId = tab.pageId!
    if (!project) {
      const startedWorkspaceId = this.activeWorkspaceId()
      const owner = startedWorkspaceId ? (this.foreground(startedWorkspaceId) ?? WORKSPACE_RECORDING_OWNER) : WORKSPACE_RECORDING_OWNER
      const profileId = owner === WORKSPACE_RECORDING_OWNER ? GLOBAL_TOOLS_KEY : startedWorkspaceId!
      const eligible = (pageId: number): boolean => {
        if (!this.global.tabs.some(entry => entry.pageId === pageId)) return false
        if (owner === WORKSPACE_RECORDING_OWNER) {
          const currentWorkspace = this.activeWorkspaceId()
          return currentWorkspace !== null && currentWorkspace === startedWorkspaceId && !this.foreground(currentWorkspace)
        }
        return this.hasGlobalAccess(profileId, owner)
      }
      return { browser, pageId, isGlobal: true, profileId, owner, startedWorkspaceId, eligible }
    }
    const profileId = project.profileId
    const owner = tab.ownerId ?? this.foreground(profileId) ?? WORKSPACE_RECORDING_OWNER
    const eligible = (pageId: number): boolean => {
      const page = this.projects.get(profileId)?.tabs.find(entry => entry.pageId === pageId)
      if (!page) return false
      return owner === WORKSPACE_RECORDING_OWNER ? !page.ownerId && !this.foreground(profileId) : this.canAccess(page, owner, profileId)
    }
    return { browser, pageId, isGlobal: false, profileId, owner, startedWorkspaceId: profileId, eligible }
  }
  /** The recording state a browser tab's panel shows: only its own owner's. */
  recordingState(id: string): BrowserRecordingState {
    const { browser, isGlobal, profileId, owner } = this.recordingOwner(id)
    const now = Date.now()
    const active = browser.activeRecording
    const sameGlobal = !isGlobal || (this.activeGlobalRecording?.profileId === profileId && this.activeGlobalRecording?.owner === owner)
    const mine = Boolean(active && active.owner === owner && sameGlobal)
    return { active: mine ? active!.log.summary(now) : null, busy: Boolean(active && !mine),
      review: this.recordings.pending(profileId, owner)?.summary(now) ?? null,
      canShare: this.shareTargets(profileId, owner).length > 0 }
  }
  async startRecording(id: string, options: { includeText: boolean; labels: boolean }): Promise<RecordingSummary> {
    const { browser, pageId, isGlobal, profileId, owner, startedWorkspaceId, eligible } = this.recordingOwner(id)
    const previous = this.activeGlobalRecording
    const next = isGlobal && !browser.activeRecording ? { profileId, owner, startedWorkspaceId } : null
    if (next) this.activeGlobalRecording = next
    try {
      const log = await browser.startRecording({ owner, eligible, selectedPageId: pageId, ...options })
      return log.summary(Date.now())
    } catch (error) {
      if (next && this.activeGlobalRecording === next) this.activeGlobalRecording = previous
      throw error
    }
  }
  async pauseRecording(id: string, pause: boolean): Promise<void> {
    const { browser, isGlobal, profileId, owner } = this.recordingOwner(id)
    if (isGlobal && this.activeGlobalRecording && (this.activeGlobalRecording.profileId !== profileId || this.activeGlobalRecording.owner !== owner)) {
      throw new Error('No recording is running for this session.')
    }
    if (pause) await browser.pauseRecording(owner); else await browser.resumeRecording(owner)
  }
  async stopRecording(id: string): Promise<RecordingSummary> {
    return this.stopRun(id).work
  }
  /** The Stop of the owner's run, and whether this call made it (`initiated`) or joined one already under way. */
  private stopRun(id: string): { work: Promise<RecordingSummary>; initiated: boolean } {
    const { browser, isGlobal, profileId, owner } = this.recordingOwner(id)
    const origin = isGlobal ? this.activeGlobalRecording : null
    if (isGlobal && origin && (origin.profileId !== profileId || origin.owner !== owner)) {
      return { work: Promise.reject(new Error('No recording is running for this session.')), initiated: false }
    }
    // The owner's running recording; for anyone else BrowserDebug refuses the stop.
    const active = browser.activeRecording
    const target = active && active.owner === owner ? active.log : null
    const running = target ? this.stoppingRecordings.get(target) : undefined
    if (running) return { work: running, initiated: false }
    const work = (async () => {
      const log = await browser.stopRecording(owner)
      if (isGlobal && this.activeGlobalRecording === origin) this.activeGlobalRecording = null
      this.handOffRecording(origin?.profileId ?? profileId, origin?.owner ?? owner, log)
      return log.summary(Date.now())
    })()
    if (target) this.stoppingRecordings.set(target, work)
    return { work, initiated: true }
  }
  /**
   * A workspace page of a workspace that is not in front records for no session, and Return to panel brings one of its
   * sessions to the front, whose panel does not show that recording: such a window does not offer Record.
   */
  private reviewUnreachable(groupKey: string, owner: string): boolean {
    // The workspace in front: the desktop's active one where it says, which changes before the panel is shown again.
    const front = this.options.currentProject ? this.options.currentProject() : this.shownProject
    if (groupKey === GLOBAL_TOOLS_KEY) return owner === WORKSPACE_RECORDING_OWNER && front === null
    return owner === WORKSPACE_RECORDING_OWNER && front !== groupKey
  }
  /** Keep a run that ended for its owner's review, once: a review closed meanwhile does not come back. */
  private handOffRecording(profileId: string, owner: string, log: RecordingLog): void {
    if (this.handedOff.has(log)) return
    this.handedOff.add(log)
    this.recordings.add(profileId, owner, log)
    this.syncWindows(profileId)
  }
  /** Show every page window of the workspace and global browser again: what its recording control or review offers changed. */
  private syncWindows(profileId: string): void {
    this.groups.get(profileId)?.browser.syncWindows()
    if (profileId !== GLOBAL_TOOLS_KEY) this.groups.get(GLOBAL_TOOLS_KEY)?.browser.syncWindows()
  }
  /** The WSL process whose prompt got a recording. Only that one may then read it, not one started in its place meanwhile. */
  private readonly recordingRecipients = new WeakMap<RecordingLog, Bridge>()
  /** The owner's sessions whose CLI could read a shared recording now: live, allowed and connected to the browser. */
  private shareTargets(profileId: string, owner: string): string[] {
    if (profileId === GLOBAL_TOOLS_KEY) return []
    return [...this.bridges].filter(([id, bridge]) => bridge.connected && bridge.profileId === profileId
      && this.ownerFor(id, profileId) === owner && this.bridgeAllowed(this.options.session(id), bridge)).map(([id]) => id)
  }
  /** Record and Stop in a project or global page's own window: the same owner, pages and defaults as its Browser panel's,
   * and the review of what its own Stop ended. */
  private windowRecordControl(groupKey: string): WindowRecordControl {
    const resource = (pageId: number): string => {
      const list = groupKey === GLOBAL_TOOLS_KEY ? this.global.tabs : this.projects.get(groupKey)?.tabs
      const tab = list?.find(entry => entry.kind === 'browser' && entry.pageId === pageId)
      if (!tab) throw new Error('Browser page closed')
      return `tool:${tab.id}`
    }
    // The review `recordingId` of `owner`, while the page still records for that owner and the review still waits. A run of
    // that owner replaces the window review only once it has started (BrowserDebug.startRecording): one that fails to start
    // leaves it.
    const pending = (pageId: number, owner: string, recordingId: string): { id: string; profileId: string; log: RecordingLog } | null => {
      let id: string
      try { id = resource(pageId) } catch { return null }
      const current = this.recordingOwner(id)
      if (current.owner !== owner) return null
      const log = this.recordings.pendingById(current.profileId, owner, recordingId)
      return log ? { id, profileId: current.profileId, log } : null
    }
    const live = (pageId: number, owner: string, recordingId: string): { id: string; profileId: string; log: RecordingLog } => {
      const found = pending(pageId, owner, recordingId)
      if (!found) throw new Error('This recording review was closed.')
      return found
    }
    return {
      state: pageId => {
        const { browser, isGlobal, profileId, owner } = this.recordingOwner(resource(pageId))
        const active = browser.activeRecording
        if (!active) return this.reviewUnreachable(groupKey, owner) ? 'elsewhere' : 'idle'
        const sameGlobal = !isGlobal || (this.activeGlobalRecording?.profileId === profileId && this.activeGlobalRecording?.owner === owner)
        if (active.owner !== owner || !sameGlobal) return 'busy'
        const status = active.log.status
        if (status === 'stopped') return 'stopping'
        if (!active.enrolled(pageId)) return 'not-recording-here'
        return status
      },
      context: pageId => {
        const current = this.recordingOwner(resource(pageId))
        return `${current.profileId}\u0000${current.owner}`
      },
      start: async pageId => {
        const id = resource(pageId)
        if (this.reviewUnreachable(groupKey, this.recordingOwner(id).owner)) throw new Error("Show this page's workspace to record from its window.")
        await this.startRecording(id, { labels: true, includeText: false })
      },
      stop: async pageId => {
        const id = resource(pageId)
        const { owner } = this.recordingOwner(id)
        const { work, initiated } = this.stopRun(id)
        return { owner, reviewId: (await work).id, initiated }
      },
      review: (pageId, owner, recordingId) => {
        const found = pending(pageId, owner, recordingId)
        if (!found) return null
        const summary = found.log.summary(Date.now())
        return { id: summary.id, name: summary.name, labelsAvailable: summary.labels, canShare: this.shareTargets(found.profileId, owner).length > 0,
          meta: recordingMeta(summary),
          lines: labels => timelineLines(found.log.export(Date.now(), { labels: labels && summary.labels }), labels && summary.labels) }
      },
      rename: (pageId, owner, recordingId, name) => {
        this.renameRecording(live(pageId, owner, recordingId).id, recordingId, name)
      },
      act: (pageId, owner, recordingId, action, labels, window, still) => this.windowReviewAction(pageId, owner, recordingId, action, labels, window, still, live),
    }
  }
  /** Close, Discard, Save JSON or Add to prompt from a page window's review; resolves with what the window says after. */
  private async windowReviewAction(pageId: number, owner: string, recordingId: string, action: WindowReviewAction, labels: boolean,
    window: BaseWindow, still: () => boolean, live: (pageId: number, owner: string, recordingId: string) => { id: string; log: RecordingLog }): Promise<string | null> {
    const { id, log } = live(pageId, owner, recordingId)
    labels &&= log.options.labels
    switch (action) {
      case 'review-close': case 'review-discard':
        this.closeRecordingReview(id, recordingId, action === 'review-discard')
        return action === 'review-discard' ? 'Recording discarded.' : null
      case 'review-save': {
        if (!this.options.saveRecording) throw new Error('Save the recording from the Browser panel.')
        const { name, json } = this.recordingJson(id, recordingId, labels)
        return await this.options.saveRecording(window, name, json) ? 'Recording saved.' : null
      }
      case 'review-prompt': {
        if (!this.options.deliverPrompt) throw new Error('Add the recording to the prompt from the Browser panel.')
        if (owner === WORKSPACE_RECORDING_OWNER) throw new Error('No session owns this recording. Save it as JSON instead.')
        const targets = this.shareTargets(this.recordingOwner(id).profileId, owner)
        const front = this.options.currentSession()
        const target = targets.find(target => target === front) ?? (targets.length === 1 ? targets[0] : undefined)
        if (!target) throw new Error('Show the session to add this recording to its prompt.')
        const text = this.recordingPromptFor(id, recordingId, target, labels)
        // Until the session accepts the text: the window still shows this review, which still waits, for the same session.
        const current = (): boolean => {
          if (!still()) return false
          try {
            const now = live(pageId, owner, recordingId)
            this.checkShareTarget(this.recordingOwner(now.id).profileId, owner, target)
            return true
          } catch { return false }
        }
        const delivered = await this.options.deliverPrompt(window, this.recordingOwner(id).profileId, target, text, current)
        if (delivered.result === 'cancelled') return null
        if (delivered.result === 'refused') throw new Error(delivered.message)
        try { this.shareRecording(live(pageId, owner, recordingId).id, recordingId, target, labels) }
        catch (error) {
          throw new Error(`The recording was added to the prompt, but its session cannot read it (${error instanceof Error ? error.message : String(error)}). Delete the pasted block.`)
        }
        return 'Recording added to the prompt. Review it in the session and press Enter to send.'
      }
    }
  }
  /** The recording as the review panel shows it, with or without element labels. */
  reviewRecording(id: string, recordingId: string, labels: boolean): { recording: RecordingExport; lines: string[] } {
    const { profileId, owner } = this.recordingOwner(id)
    const recording = this.recordings.get(profileId, owner, recordingId).export(Date.now(), { labels })
    return { recording, lines: timelineLines(recording, labels) }
  }
  renameRecording(id: string, recordingId: string, name: string): void {
    const { profileId, owner } = this.recordingOwner(id)
    if (!this.recordings.pendingById(profileId, owner, recordingId)) throw new Error('This recording review was closed.')
    this.recordings.get(profileId, owner, recordingId).name = name.replace(/[\u0000-\u001f\u007f]+/g, ' ').trim().slice(0, 120) || 'Recording'
    this.syncWindows(profileId)
  }
  /** Checks that `target` is the recording owner's own live session before anything is put in its prompt box, and
   * returns the text to put there. */
  recordingPromptFor(id: string, recordingId: string, target: unknown, labels: boolean): string {
    const { profileId, owner } = this.recordingOwner(id)
    // Not for a review closed elsewhere (a page window) that this panel still shows: nothing is pasted for it.
    if (!this.recordings.pendingById(profileId, owner, recordingId)) throw new Error('This recording review was closed.')
    const bridge = this.checkShareTarget(profileId, owner, target)
    const log = this.recordings.get(profileId, owner, recordingId)
    if (bridge.wsl) this.recordingRecipients.set(log, bridge)
    return recordingPrompt(log.export(Date.now(), { labels }), labels, undefined, undefined, Boolean(bridge.wsl && bridge.terminalMcp))
  }
  /** After the prompt text was inserted into that session: its CLI may now read the recording. */
  shareRecording(id: string, recordingId: string, target: unknown, labels: boolean): void {
    const { profileId, owner } = this.recordingOwner(id)
    const bridge = this.checkShareTarget(profileId, owner, target)
    if (bridge.wsl && this.recordingRecipients.get(this.recordings.get(profileId, owner, recordingId)) !== bridge) {
      throw new Error('The session restarted before the recording was shared. Add the recording to its prompt again.')
    }
    this.recordings.share(profileId, owner, recordingId, labels)
    // A page window may show the review this ends.
    this.syncWindows(profileId)
  }
  private checkShareTarget(profileId: string, owner: string, target: unknown): Bridge {
    if (owner === WORKSPACE_RECORDING_OWNER) throw new Error('No session owns this recording. Save it as JSON instead.')
    const session = typeof target === 'string' ? this.options.session(target) : undefined
    if (!session || typeof target !== 'string' || this.ownerFor(target, profileId) !== owner
      || !(session.wslDistro ? wslBrowserAllowed(session) : sessionBrowserAllowed(session)) || !liveSession(session.status)) {
      throw new Error('The recording can only be shared with its eligible session. You can save it as JSON.')
    }
    this.refreshConnections()
    const bridge = this.bridges.get(target)
    if (!bridge?.connected) {
      throw new Error('The recording owner has no connected browser helper. Restart the session or save the recording as JSON.')
    }
    return bridge
  }
  /** The recording's JSON, for Save JSON. */
  recordingJson(id: string, recordingId: string, labels: boolean): { name: string; json: string } {
    const { profileId, owner } = this.recordingOwner(id)
    const log = this.recordings.get(profileId, owner, recordingId)
    return { name: log.name, json: JSON.stringify(log.export(Date.now(), { labels }), null, 2) }
  }
  closeRecordingReview(id: string, recordingId: string, discard: boolean): void {
    const { profileId, owner } = this.recordingOwner(id)
    if (discard) {
      // Only a review still waiting: a recording added to the prompt stays readable by its session.
      if (!this.recordings.pendingById(profileId, owner, recordingId)) throw new Error('This recording review was closed.')
      this.recordings.remove(profileId, owner, recordingId)
    } else this.recordings.reviewed(profileId, owner, recordingId)
    this.syncWindows(profileId)
  }
  /** `recordings` and `recording <id>` for a session's CLI: only that session's recordings the user added to its prompt. */
  private serveRecordings(request: IncomingMessage, response: ServerResponse, sessionId: string, profileId: string, port: number): void {
    const send = (status: number, body: unknown): void => {
      response.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      response.end(JSON.stringify(body))
    }
    const url = new URL(request.url ?? '/', `http://127.0.0.1:${port}`)
    const command = url.pathname.slice(6)
    const args = url.searchParams.getAll('arg')
    if (request.method !== 'GET') { send(405, { message: 'Incorrect browser read method' }); return }
    try { validateBrowserReadCommand(command, args) } catch (error) { send(400, { message: error instanceof Error ? error.message : 'Invalid browser read arguments' }); return }
    const owner = this.ownerFor(sessionId, profileId)
    if (!owner) { send(409, { message: 'Browser recordings belong to a live session in its owning project.' }); return }
    const now = Date.now()
    try {
      if (command === 'recordings') send(200, { recordings: this.recordings.shared(profileId, owner, now), timestamp: new Date(now).toISOString() })
      else send(200, this.recordings.sharedExport(profileId, owner, args[0]!, now))
    } catch (error) { send(404, { message: error instanceof Error ? error.message : 'Recording not found' }) }
  }

  resource(id: string): { browser: BrowserDebug; tab: ToolTab; project: ProjectTools | null } {
    if (!id.startsWith('tool:')) throw new Error('Browser page closed')
    const globalTab = this.global.tabs.find(tab => `tool:${tab.id}` === id)
    const globalGroup = this.groups.get(GLOBAL_TOOLS_KEY)
    if (globalTab && globalGroup && globalTab.pageId !== undefined && globalGroup.browser.hasPage(globalTab.pageId)) {
      return { browser: globalGroup.browser, tab: globalTab, project: null }
    }
    for (const project of this.projects.values()) {
      const tab = project.tabs.find(tab => `tool:${tab.id}` === id)
      const group = this.groups.get(project.profileId)
      if (tab && group && tab.pageId !== undefined && group.browser.hasPage(tab.pageId)) return { browser: group.browser, tab, project }
    }
    throw new Error('Browser page closed. Add a new Browser tab to open one.')
  }
  bounds(id: string, bounds: BrowserBounds | null, senderWindow?: BrowserWindow | null): void {
    let resource: ReturnType<ProjectToolService['resource']>
    try { resource = this.resource(id) } catch (error) { if (bounds === null) return; throw error }
    if (resource.tab.ownerId && this.options.multipleDocuments?.()) {
      if (!resource.project) return
      const expected = this.options.documentWindow?.(resource.project.profileId, resource.tab.ownerId) ?? null
      if (!senderWindow || !expected || senderWindow !== expected) return
      const root = this.projects.get(resource.project.profileId)
      if (!root) return
      const panel = this.panel(root, resource.tab.ownerId)
      if (bounds && (!panel.visible || panel.activeId !== resource.tab.id || resource.tab.detached)) return
      resource.browser.setPageBounds(resource.tab.pageId!, expected, bounds)
      return
    }
    const main = this.options.owner()
    if (senderWindow && main && senderWindow !== main) return
    if (resource.browser.snapshot.activePageId !== resource.tab.pageId) return
    if (!resource.project) {
      const shown = this.shownProject ? this.projects.get(this.shownProject) : undefined
      if (bounds && (!shown?.visible || shown.activeId !== resource.tab.id)) return
      resource.browser.setBounds(bounds)
      return
    }
    if (bounds && (!resource.project.visible || resource.project.activeId !== resource.tab.id || this.shownProject !== resource.project.profileId)) return
    resource.browser.setBounds(bounds)
  }
  private workspaceAction(action: ToolsAction, target?: WslLocation): ToolsAction {
    // Only the launcher's explicit action selects the host. A helper's
    // terminal config or a generic 'local' request must keep the Linux default.
    if (action.type === 'add' && action.windowsShell !== undefined) {
      if (action.windowsShell !== true || !target || action.kind !== 'local' || process.platform !== 'win32') throw new Error('Windows shells require a WSL workspace on Windows.')
      return { ...action, terminal: {} }
    }
    if (!target || action.type !== 'add' || (action.kind !== 'local' && action.kind !== 'wsl')) return action
    if (action.terminal?.distro && action.terminal.distro !== target.name) throw new Error('Use this workspace’s WSL distribution.')
    return { ...action, kind: 'wsl', terminal: { distro: target.name } }
  }

  async action(profileId: string, request: ToolsAction, actor?: ToolActor): Promise<ToolsState> {
    if (this.stopping) throw new Error('App is closing')
    const root = this.project(profileId)
    const documentOwner = actor?.windowTabId ? root.tabs.find(tab => tab.id === actor.windowTabId)?.ownerId : actor?.ownerId
    const project = this.panel(root, documentOwner)
    const target = this.options.project(profileId)?.wsl
    const action = this.workspaceAction(request, target)
    const windowTab = actor?.windowTabId !== undefined ? project.tabs.find(tab => tab.id === actor.windowTabId) : undefined
    if (actor?.document && !project.documentPanel) throw new Error('The session window closed')
    if (actor?.windowTabId !== undefined) {
      // A tab's own window acts on that tab only: it can rename, close or return it.
      if (!windowTab || !this.detachedTool(windowTab) || !['return', 'close', 'metadata'].includes(action.type) || (action as { id?: unknown }).id !== windowTab.id) throw new Error('This window can only change its own tab')
    }
    const owner = windowTab ? windowTab.ownerId : actor ? actor.ownerId : project.ownerId
    const foreground = owner === project.ownerId
    if (this.releasing.has(owner ?? '') || (!actor && this.releasing.has(this.foreground(profileId) ?? ''))) throw new Error('Session tools are closing')
    if (action.expectedOwnerId !== undefined && action.expectedOwnerId !== (project.ownerId ?? null)) throw new Error('The active session changed. Try again in its panel.')
    if (action.type === 'cancel-folder-open') {
      this.workspaceFolderSelection(profileId, action.id, 'folder', owner)
      this.cancelFolderOpen(project)
      return this.state()
    }
    if (action.type === 'add') {
      if (project.documentPanel && action.kind === 'sessions') throw new Error('Open Sessions from the main window.')
      if (action.scope === 'global') {
        if (action.kind !== 'browser') throw new Error('Only Browser tabs can be available in all workspaces.')
        if (project.documentPanel) throw new Error('Open all-workspaces browser tabs from the main window.')
      }
      if (isTerminalKind(action.kind) && this.options.shuttingDown?.()) throw new Error('Desktop is closing.')
      if (!['new', 'browser', 'git', 'folder', 'sessions'].includes(action.kind) && !isTerminalKind(action.kind)) throw new Error('Unknown tool type')
      if (action.kind === 'git' && !target && !this.options.project(profileId)?.path) throw new Error('Git requires a project folder')
      if (action.kind === 'folder' && !target && !isWorkspaceFolderRoot(this.options.project(profileId)?.path)) throw new Error('Workspace Folder requires a local workspace folder')
      const replacing = action.replaceId ? project.tabs.find(tab => tab.id === action.replaceId && tab.kind === 'new' && this.canAccess(tab, owner, profileId)) : undefined
      if (action.replaceId && !replacing) throw new Error('Launcher is no longer available')
      const currentId = actor ? actor.sessionId : this.options.currentSession()
      const session = currentId ? this.options.session(currentId) : undefined
      const workspaceOnly = !actor && session && ['dormant', 'completed', 'crashed'].includes(session.status)
      const isGlobalAdd = action.scope === 'global' && action.kind === 'browser'
      const newOwner = isGlobalAdd || action.kind === 'sessions' ? undefined : replacing ? replacing.ownerId : (workspaceOnly ? undefined : owner)
      let tab = !isGlobalAdd && (action.kind === 'git' || action.kind === 'folder' || action.kind === 'sessions')
        ? project.tabs.find(tab => tab.kind === action.kind && tab.ownerId === newOwner) : undefined
      // The Git tab is in its own window: bring that forward instead of showing an empty panel.
      const windowed = tab !== undefined && this.detachedTool(tab) && this.options.windows?.focus(tab.id) === true
      if (!tab) {
        const titles = { folder: 'Folder', new: 'New tab', git: 'Git', sessions: 'Sessions' }
        const title = Object.hasOwn(titles, action.kind) ? titles[action.kind as keyof typeof titles] : 'Browser'
        tab = { id: randomUUID(), ...(isGlobalAdd ? { global: true as const } : { ownerId: newOwner }), kind: action.kind, title }
        if (action.kind === 'git' && newOwner) tab.gitSelectionKey = tab.id
        if (isTerminalKind(action.kind)) {
          if (action.windowsShell) tab.windowsShell = true
          else if (action.kind === 'local') {
            const folder = actor?.localCwd ?? (newOwner && session?.workspaceProfileId === profileId && !session.remote ? session.sessionCwd ?? session.launchWorktreePath : undefined)
            if (folder && isAbsolute(folder)) tab.localCwd = folder
          }
          // A WSL shell opened by a session that runs in a worktree belongs there, whoever owns the tab later.
          if (action.kind === 'wsl' && target && newOwner && session?.wslWorktree && this.ownerFor(currentId ?? null, profileId) === newOwner) tab.wslCwd = session.wslWorktree.path
          tab.terminal = terminalLaunch(action.kind, action.terminal ?? {}, this.options.project(profileId)?.path ?? undefined).config
          if (tab.terminal.transport === 'managed') Object.assign(tab.terminal, this.myTerminal(profileId).connectionMetadata(tab.terminal.connectionId!))
          tab.title = tab.windowsShell ? 'Windows PowerShell' : this.terminalTitle(action.kind, tab.terminal)
        }
        if (action.url) { tab.url = parseBrowserAddress(action.url).href }
        // Listed before its page exists: a running recording decides from the tab list whether the page is its owner's.
        const targetList = isGlobalAdd ? this.global.tabs : project.tabs
        targetList.push(tab)
        try { this.ensurePage(project, tab) } catch (error) { targetList.splice(targetList.indexOf(tab), 1); throw error }
      }
      if (action.replaceId && project.tabs.find(entry => entry.id === action.replaceId)?.kind === 'new') removeToolTab(project, action.replaceId, this.global.tabs)
      if (windowed) { /* Shown in its own window. */ }
      else if (foreground) this.showDockedTab(project, tab)
      else if (owner) {
        // Shown when its session comes back, ahead of a Chat tab that session had selected.
        project.layouts[owner] = { ...project.layouts[owner], activeId: tab.id, visible: true }
        project.revisions[owner] = ++this.selectionStamp
      }
      if (isTerminalKind(tab.kind)) { this.save(); await this.startTerminal(profileId, tab.id) }
    } else if (action.type === 'visible') {
      if (!action.visible) project.broadcast = false
      const strip = this.projectPanelTabs(project)
      const visible = action.visible && strip.length > 0
      if (visible !== project.visible) this.cancelFolderOpen(project)
      project.visible = visible
      if (project.visible && (!project.activeId || !strip.some(tab => !tab.detached && tab.id === project.activeId))) {
        project.activeId = dockedNeighbor(strip, 0)
      }
      const selected = this.findTab(project, project.activeId)
      if (project.visible && selected) this.ensurePage(project, selected)
      if (!project.documentPanel && !project.visible) this.syncShownBrowserBounds()
    } else if (action.type === 'broadcast') {
      project.broadcast = action.enabled === true && project.visible && (project.documentPanel || this.shownProject === profileId)
    } else if (action.type === 'reorder') {
      const globalFrom = !project.documentPanel ? this.global.tabs.findIndex(tab => tab.id === action.id) : -1
      const globalTo = !project.documentPanel ? this.global.tabs.findIndex(tab => tab.id === action.beforeId) : -1
      if (globalFrom >= 0 || globalTo >= 0) {
        if (globalFrom < 0 || globalTo < 0) throw new Error('Reorder tabs within the same owner')
        if (this.global.tabs[globalFrom]!.detached || this.global.tabs[globalTo]!.detached) throw new Error('That page is open in its own window')
        const [tab] = this.global.tabs.splice(globalFrom, 1); this.global.tabs.splice(globalTo, 0, tab!)
      } else {
        const from = project.tabs.findIndex(tab => tab.id === action.id), to = project.tabs.findIndex(tab => tab.id === action.beforeId)
        if (from < 0 || to < 0) throw new Error('Tab already closed')
        if (project.tabs[from]!.ownerId !== project.tabs[to]!.ownerId || !this.canAccess(project.tabs[from]!, owner, profileId)) throw new Error('Reorder tabs within the same owner')
        if (project.tabs[from]!.detached || project.tabs[to]!.detached) throw new Error('That page is open in its own window')
        const [tab] = project.tabs.splice(from, 1); project.tabs.splice(to, 0, tab!)
      }
    } else if (action.type === 'width') project.width = this.width(action.width)
    else if (action.type === 'overrides') {
      if (!['private', 'shared'].includes(action.mode)) throw new Error('Invalid overrides mode')
      if (project.documentPanel) throw new Error('Change workspace overrides in the main window')
      project.overrides = action.mode
    } else if (action.type === 'global-overrides') {
      if (!['private', 'shared'].includes(action.mode)) throw new Error('Invalid overrides mode')
      if (project.documentPanel) throw new Error('Change all-workspaces browser overrides in the main window')
      this.global.overrides = action.mode
    } else {
      const tab = this.findTab(project, action.id)
      const isGlobalTab = tab?.global === true
      if (!tab || (!isGlobalTab && !this.canAccess(tab, owner, profileId))) throw new Error('Tab is unavailable in this panel')
      if (this.promotingTabs.has(tab.id)) throw new Error('This tab is moving to all workspaces.')
      if (action.type === 'promote-global') {
        if (project.documentPanel) throw new Error('Move browser tabs to all workspaces from the main window.')
        if (tab.kind !== 'browser') throw new Error('Only Browser tabs can be moved to all workspaces.')
        if (isGlobalTab) throw new Error('Tab is already available in all workspaces.')
        if (tab.detached) throw new Error('Return this page to the panel before moving it to all workspaces.')
        const sourceGroup = tab.pageId !== undefined ? this.groups.get(profileId) : undefined
        if (sourceGroup?.browser.windowMoveBusy) throw new Error('Finish browser activity before moving this tab to all workspaces.')
        if (tab.pageId !== undefined && sourceGroup?.browser.activeRecording?.enrolled(tab.pageId)) {
          throw new Error('Stop the active recording before moving this tab to all workspaces.')
        }
        const rawUrl = tab.pageId !== undefined && sourceGroup?.browser.hasPage(tab.pageId)
          ? (sourceGroup.browser.liveUrl(tab.pageId) || tab.url || '')
          : (tab.url ?? '')
        let liveUrl: string | undefined
        if (rawUrl && rawUrl !== 'about:blank') {
          try { liveUrl = parseBrowserAddress(rawUrl).href } catch { /* Blank or non-navigable URL. */ }
        }
        const meta = { label: tab.label, color: tab.color, title: tab.title || 'Browser', ownerId: tab.ownerId, hadPage: tab.pageId !== undefined }
        this.promotingTabs.add(tab.id)
        let promoted: ToolTab | null = null
        let closedSource = false
        let replacedActive = false
        try {
          if (tab.pageId !== undefined && sourceGroup) {
            const closed = await sourceGroup.browser.closePage(tab.pageId)
            if (!closed) {
              this.promotingTabs.delete(tab.id)
              this.reconcile(profileId)
              return this.state()
            }
            closedSource = true
          }
          if (this.stopping || this.releasing.has(owner ?? '') || (meta.ownerId && this.releasing.has(meta.ownerId))) {
            return this.state()
          }
          const currentRoot = this.projects.get(profileId)
          const sourceIndex = currentRoot ? currentRoot.tabs.findIndex(entry => entry.id === tab.id) : -1
          if (!currentRoot || sourceIndex < 0) return this.state()
          promoted = {
            id: randomUUID(), kind: 'browser', title: meta.title, global: true,
            ...(liveUrl ? { url: liveUrl } : {}),
            ...(meta.label ? { label: meta.label } : {}),
            ...(meta.color ? { color: meta.color } : {}),
          }
          currentRoot.tabs.splice(sourceIndex, 1)
          this.global.tabs.push(promoted)
          for (const [, layout] of Object.entries(currentRoot.layouts)) {
            if (layout.activeId === tab.id) layout.activeId = promoted.id
          }
          replacedActive = currentRoot.activeId === tab.id
          if (replacedActive) currentRoot.activeId = promoted.id
        } finally {
          this.promotingTabs.delete(tab.id)
        }
        if (closedSource && !promoted && !this.stopping && !this.releasing.has(owner ?? '') && !(meta.ownerId && this.releasing.has(meta.ownerId))) {
          this.reconcile(profileId)
          return this.state()
        }
        if (!promoted) return this.state()
        if (meta.hadPage) {
          try {
            this.ensurePage(project, promoted)
          } catch (error) {
            if (liveUrl) promoted.url = liveUrl
            this.syncShownBrowserBounds()
            this.save()
            throw error
          }
          const currentRoot = this.projects.get(profileId)
          if (promoted.pageId !== undefined && replacedActive && currentRoot?.visible && currentRoot.activeId === promoted.id && currentRoot.ownerId === owner) {
            this.focusGlobalPage(promoted.pageId, profileId, owner)
          }
          const globalGroup = this.groups.get(GLOBAL_TOOLS_KEY)
          if (globalGroup) {
            try {
              await globalGroup.browser.ready
            } catch (error) {
              const failedPageId = promoted.pageId
              if (failedPageId !== undefined) {
                for (const [key, value] of this.focusPages) if (value === failedPageId) this.focusPages.delete(key)
              }
              if (failedPageId !== undefined && globalGroup.browser.hasPage(failedPageId)) {
                this.suspendingPages.add(promoted.id)
                try { await globalGroup.browser.closePage(failedPageId).catch(() => {}) }
                finally { this.suspendingPages.delete(promoted.id) }
              }
              this.pendingLiveUrls.delete(promoted.id)
              delete promoted.pageId; delete promoted.resource; delete promoted.detached
              if (liveUrl) promoted.url = liveUrl
              this.syncShownBrowserBounds()
              this.save()
              throw error
            }
          }
        }
        this.syncShownBrowserBounds()
        this.save()
        return this.state()
      } else if (action.type === 'promote') {
        if (isGlobalTab) throw new Error('Tab is already available in all workspaces')
        if (!tab.ownerId) throw new Error('Tab already belongs to the workspace')
        if (project.documentPanel && tab.kind === 'git' && this.options.gitBusy?.(profileId)) throw new Error(GIT_BUSY_MESSAGE)
        if (tab.kind === 'folder' && project.tabs.some(entry => entry.kind === 'folder' && !entry.ownerId)) {
          throw new Error('The workspace already has a Workspace Folder tab')
        }
        if (tab.kind === 'browser' && tab.pageId !== undefined && project.documentPanel) {
          this.groups.get(profileId)?.browser.clearPageHost(tab.pageId)
        }
        delete tab.ownerId
        if (project.documentPanel) {
          if (tab.id === project.activeId) {
            project.activeId = dockedNeighbor(panelTabs(project), 0)
            project.visible = Boolean(project.activeId)
          }
          root.broadcast = false
          if (!root.activeId && !tab.detached) this.showDockedTab(root, tab)
          this.fileWatchers.unwatch(tab.id)
          delete tab.originFolderId
        }
        for (const child of this.splits.values()) if (child.parentId === tab.id) delete child.tab.ownerId
        project.broadcast = false
        if (tab.kind === 'browser') this.sweepRecordings()
      } else if (action.type === 'metadata') {
        if (action.label !== undefined) {
          if (typeof action.label !== 'string' || action.label.length > 128) throw new Error('Tab name must be at most 128 characters')
          tab.label = action.label.trim()
        }
        if (action.color !== undefined) {
          if (action.color !== null && (typeof action.color !== 'string' || !/^#[0-9a-f]{6}$/i.test(action.color))) throw new Error('Invalid tab color')
          if (action.color === null) delete tab.color
          else tab.color = action.color
        }
      } else if (action.type === 'save-connection') {
        if (!tab.terminal?.temporary || !tab.terminal.connectionId) throw new Error('This connection is already saved')
        this.myTerminal(profileId).saveTemporary(tab.terminal.connectionId)
        delete tab.terminal.temporary
      } else if (action.type === 'select') {
        // A page in its own window stays there: choosing it raises that window and leaves the panel as it is.
        if (tab.detached && tab.resource) {
          this.resource(tab.resource).browser.popOutPage(tab.pageId!)
          if (isGlobalTab) this.focusGlobalPage(tab.pageId!, profileId, owner)
          else this.focusPage(project, tab.pageId!)
          if (project.documentPanel) this.groups.get(profileId)?.browser.recordPageSelection(tab.pageId!)
        } else if (this.detachedTool(tab)) this.options.windows?.focus(tab.id)
        else { this.ensurePage(project, tab); this.showDockedTab(project, tab) }
      } else if (action.type === 'close') {
        if (isGlobalTab) {
          if (tab.pageId !== undefined) {
            const globalGroup = this.groups.get(GLOBAL_TOOLS_KEY)
            if (globalGroup && !await globalGroup.browser.closePage(tab.pageId)) return this.state()
          }
          this.removeGlobalTab(tab.id)
        } else {
          this.closeSplit(profileId, tab.id)
          this.closeTerminal(profileId, tab.id)
          this.fileWatchers.unwatch(tab.id)
          if (tab.pageId !== undefined) {
            const group = this.groups.get(profileId)
            if (group && !await group.browser.closePage(tab.pageId)) return this.state()
          }
          if (tab.terminal?.temporary && tab.terminal.connectionId) this.terminalServices.get(profileId)?.forgetTemporary(tab.terminal.connectionId)
          this.options.windows?.close(tab.id)
          this.gitDrafts.delete(tab.id)
          removeToolTab(project, tab.id, this.global.tabs)
        }
      } else if (!tab.resource && (action.type === 'pop-out' || action.type === 'return')) {
        if (tab.kind === 'new' || tab.kind === 'browser' || tab.kind === 'folder' || tab.kind === 'sessions') throw new Error('This tab cannot open in its own window')
        if (action.type === 'pop-out') this.popOutTool(project, tab, action.atCursor === true)
        else {
          if (tab.kind === 'git' && this.detachedTool(tab) && this.options.gitBusy?.(profileId)) throw new Error(GIT_BUSY_MESSAGE)
          this.dockTool(project, tab, !windowTab)
        }
      } else if (tab.resource) {
        const { browser } = this.resource(tab.resource)
        if (action.type === 'pop-out') browser.popOutPage(tab.pageId!)
        else if (action.type === 'return') {
          if (browser.windowReviewBusy(tab.pageId!)) throw new Error('Finish saving or adding the recording in its window before returning the page.')
          browser.returnPage(tab.pageId!)
        }
        else throw new Error('Unknown tab action')
        // The agent stays on the page that moved, wherever the panel goes next.
        if (isGlobalTab) this.focusGlobalPage(tab.pageId!, profileId, owner)
        else this.focusPage(project, tab.pageId!)
        // Browser change notifications are queued. Refresh now so the IPC reply
        // cannot overwrite a newer notification with the old window ownership.
        // After a pop-out this also moves the panel to the nearest docked tab.
        this.reconcile(isGlobalTab ? GLOBAL_TOOLS_KEY : profileId)
        if (action.type === 'return') this.showDockedTab(project, tab)
      }
    }
    const selected = this.findTab(project, project.activeId)
    if (!project.documentPanel) {
      if ((action.type === 'close' || action.type === 'pop-out') && project.visible && this.shownProject === profileId && selected) this.restoreSelected(project)
      this.syncShownBrowserBounds()
    } else {
      if ((action.type === 'close' || action.type === 'pop-out') && project.visible && selected) this.ensurePage(project, selected)
      this.syncDocumentBrowserBounds(project)
      if (action.type === 'promote') this.syncShownBrowserBounds()
    }
    // Choosing or adding a browser tab points the agent at it; other changes leave its page alone.
    const chosen = !foreground ? null : action.type === 'select' ? action.id : action.type === 'add' ? project.activeId : null
    if (chosen && selected?.id === chosen && selected.kind === 'browser' && selected.pageId !== undefined && !selected.detached) {
      if (selected.global) this.focusGlobalPage(selected.pageId, profileId, owner)
      else this.focusPage(project, selected.pageId)
      if (project.documentPanel) this.groups.get(profileId)?.browser.recordPageSelection(selected.pageId)
    }
    this.save()
    // Browser initialization must not block independent tools or prevent closing a failed page.
    // Keep failed browser navigation gated until its group is closed and explicitly reopened.
    if (action.type === 'add' && action.kind === 'browser') await this.groups.get(action.scope === 'global' ? GLOBAL_TOOLS_KEY : profileId)?.browser.ready
    // A promoted page now belongs to the workspace, and so does what its window's Record or Stop acts for.
    if (action.type === 'promote') this.groups.get(profileId)?.browser.syncWindows()
    return this.state()
  }
  private readonly fileWatchers = new FileWatchers(id => {
    const profileId = [...this.projects.values()].find(project => project.tabs.some(tab => tab.id === id))?.profileId
    const owner = profileId ? this.renderWindow(profileId, id) : this.options.owner()
    if (owner && !owner.isDestroyed()) owner.webContents.send('desktop:file-changed', id)
  })
  private cancelFolderOpen(project: PanelProject): void {
    if (project.documentPanel && project.ownerId) {
      const revisions = this.documentFolderRevisions
      revisions.set(project.ownerId, (revisions.get(project.ownerId) ?? 0) + 1)
    } else if (this.folderForeground?.profileId === project.profileId) this.folderOpenRevision++
  }
  private refreshFolderForeground(): void {
    const profileId = this.options.currentProject ? this.options.currentProject() : this.shownProject
    const sessionId = this.options.currentSession()
    if (this.folderForeground?.profileId !== profileId || this.folderForeground.sessionId !== sessionId) {
      this.folderForeground = { profileId, sessionId }
      this.folderOpenRevision++
    }
  }
  /** The foreground selection of a folder or file tab, checked again after disk requests. */
  workspaceFolderSelection(profileId: string, id: string, kind: 'folder' | 'file' = 'folder', documentOwner?: string): { owner: string | undefined; selectionRevision: number | undefined; openRevision: number } {
    this.refreshFolderForeground()
    const root = this.projects.get(profileId)
    if (root && !this.stopping) this.switchPanel(root)
    const project = root && this.panel(root, documentOwner)
    const owner = project?.ownerId
    const tab = project?.tabs.find(tab => tab.id === id && tab.kind === kind)
    if (this.stopping || this.releasing.has(owner ?? '') || !project?.visible || project.activeId !== id
      || !tab || tab.detached || !this.canAccess(tab, owner, profileId)) {
      throw new Error(kind === 'file' ? 'Select the file again.' : 'This workspace folder tab is no longer selected.')
    }
    const openRevision = project.documentPanel && owner ? this.documentFolderRevisions.get(owner) ?? 0 : this.folderOpenRevision
    return { owner, selectionRevision: project.selectionRevision, openRevision }
  }
  /** The file behind a File tab, for the read, watch and reveal requests of its panel. */
  fileTab(profileId: string, id: string): ToolFile {
    const file = this.projects.get(profileId)?.tabs.find(tab => tab.id === id && tab.kind === 'file')?.file
    if (!file) throw new Error('File tab closed')
    return file
  }
  /** What a File tab is watched for, or null. */
  watchedFile(id: string): string | null { return this.fileWatchers.watched(id) }
  /** Watch a File tab's file while its panel shows it; `path` null stops watching. */
  watchFile(profileId: string, id: string, path: string | null, senderId?: number): void {
    // Only the renderer that shows the tab now changes its watch: a late start or stop from the window it left is ignored.
    // A pair this workspace does not have is ignored too: the tab's own close or removal already stopped its watch.
    if (senderId !== undefined && (!this.projects.get(profileId)?.tabs.some(tab => tab.id === id) || !this.rendersTab(profileId, id, senderId))) return
    if (path === null || this.stopping) { this.fileWatchers.unwatch(id); return }
    this.fileTab(profileId, id)
    this.fileWatchers.watch(id, path)
  }
  /**
   * Show a file in the panel: its open tab when it has one, otherwise a new workspace tab. `file.root` comes from the main
   * process, never from a renderer. A new location moves an open tab to that line.
   */
  openFile(profileId: string, file: ToolFile, options: { ownerId?: string; dock?: boolean; equivalent?: readonly ToolFile[]; originFolderId?: string } = {}): ToolsState & { windowed?: boolean } {
    if (this.stopping) throw new Error('App is closing')
    const project = this.panel(this.project(profileId), options.ownerId)
    const path = normalizeRelativePath(file.path)
    const target = this.options.project(profileId)?.wsl
    if (!path || (target ? !wslFileRoot(target, file.root) : !isAbsolute(file.root))) throw new Error('Invalid file path')
    const key = fileTabKey(file.root, path)
    const find = (key: string): ToolTab | undefined => project.tabs.find(entry => entry.kind === 'file' && entry.ownerId === options.ownerId && entry.file && fileTabKey(entry.file.root, entry.file.path) === key)
    // A verified containing root can name the same file without requiring another tab.
    let tab = find(key)
    for (const equivalent of options.equivalent ?? []) {
      if (tab) break
      tab = find(fileTabKey(equivalent.root, equivalent.path))
    }
    if (!tab) {
      if (project.tabs.filter(entry => entry.kind === 'file').length >= FILE_TAB_LIMIT) throw new Error(`${FILE_TAB_LIMIT} files are already open in this workspace. Close a file tab first.`)
      tab = { id: randomUUID(), kind: 'file', ownerId: options.ownerId, title: basename(path), file: { root: file.root, path } }
      project.tabs.push(tab)
    }
    if (tab.file && (tab.file.root !== file.root || tab.file.path !== path)) {
      // The latest opener's verified root governs relative assets. Keep the tab ID and give in-flight reads a stable snapshot.
      tab.file = { ...tab.file, root: file.root, path }
      this.fileWatchers.unwatch(tab.id)
    }
    const shown = tab.file!
    if (file.line !== undefined) {
      shown.line = file.line
      if (file.column !== undefined) shown.column = file.column
      else delete shown.column
      shown.jump = (shown.jump ?? 0) + 1
    }
    if (options.originFolderId) tab.originFolderId = options.originFolderId
    else delete tab.originFolderId
    // Folder clicks keep the file in the dock, including when the existing viewer was detached.
    if (this.detachedTool(tab)) {
      if (options.dock) this.dockTool(project, tab, false)
      else if (this.options.windows?.focus(tab.id)) { this.save(); return { ...this.state(), windowed: true } }
    }
    this.showDockedTab(project, tab)
    if (!project.documentPanel) this.groups.get(profileId)?.browser.setBounds(null)
    this.save()
    return this.state()
  }
  private terminalTitle(kind: string, config: TerminalConfig): string {
    // MyTerminal's saved/temporary session label, without copying credentials into tabs.
    return kind === 'ssh' ? config.name || `${config.username ? config.username + '@' : ''}${config.host}${config.port && config.port !== 22 ? ':' + config.port : ''}` : kind === 'wsl' ? `WSL${config.distro ? `: ${config.distro}` : ''}` : 'Local terminal'
  }
  private myTerminal(profileId: string): MyTerminalServices {
    if (this.stopping || this.removedProjects.has(profileId) || !this.options.project(profileId)) throw new Error('Workspace no longer exists')
    let services = this.terminalServices.get(profileId)
    if (!services) {
      const directory = this.terminalDataDirectory(profileId)
      // Dialogs a terminal opens (host keys, SFTP, backups) appear over the window that shows it.
      services = new MyTerminalServices(directory, (id?: string) => id ? this.renderWindow(profileId, id) : this.options.owner(), {
        tunnelChanged: channelId => {
          const window = this.renderWindow(profileId, channelId)
          if (window && !window.isDestroyed()) window.webContents.send('desktop:tool-tunnels-changed', profileId, channelId)
        },
      })
      this.terminalServices.set(profileId, services)
    }
    return services
  }
  private terminalDataDirectory(profileId: string): string {
    return join(this.options.userData, 'myterminal', createHash('sha256').update(profileId).digest('hex').slice(0, 24))
  }
  private terminalTab(profileId: string, id: string): ToolTab | undefined {
    return this.projects.get(profileId)?.tabs.find(tab => tab.id === id && isTerminalKind(tab.kind))
      ?? (this.splits.get(id)?.profileId === profileId ? this.splits.get(id)?.tab : undefined)
  }
  async terminalFeature(profileId: string, method: string, args: unknown[], windowTabId?: string, parent?: BrowserWindow | null, actor?: ToolActor): Promise<unknown> {
    const windowTab = windowTabId !== undefined ? this.projects.get(profileId)?.tabs.find(tab => tab.id === windowTabId) : undefined
    if (windowTabId !== undefined && (!this.detachedTool(windowTab) || !isTerminalKind(windowTab!.kind))) throw new Error('Terminal does not belong to this window')
    if (method === 'sessions:connectTemporary') {
      if (windowTabId !== undefined) throw new Error('Open new connections from the panel')
      const service = this.myTerminal(profileId), config = service.createTemporary(args[0])
      try { return await this.action(profileId, { type: 'add', kind: 'ssh', terminal: config, ...(typeof args[1] === 'string' ? { replaceId: args[1] } : {}) }, actor) }
      catch (error) { if (!this.projects.get(profileId)?.tabs.some(tab => tab.terminal?.connectionId === config.connectionId)) service.forgetTemporary(config.connectionId!); throw error }
    }
    return this.myTerminal(profileId).invoke(method, args, id => {
      const tab = this.terminalTab(profileId, id)
      if (!tab) return false
      const root = this.rootTabId(profileId, id)
      if (windowTabId !== undefined) return root === windowTabId
      return this.canAccess(tab, actor?.ownerId ?? this.foreground(profileId), profileId) && !this.detachedTool(this.projects.get(profileId)?.tabs.find(entry => entry.id === root))
    }, parent ?? null)
  }
  terminalDrop(profileId: string, paths: string[]): void { this.myTerminal(profileId).authorizeDrop(paths) }
  private closeSplit(profileId: string, parentId: string): void {
    for (const [id, child] of this.splits) if (child.profileId === profileId && child.parentId === parentId) {
      this.splits.delete(id); this.closeTerminal(profileId, id)
    }
  }
  private closeTerminal(profileId: string, id: string): void {
    this.terminalHandoffs.delete(id)
    this.terminalLifecycles.get(id)?.retry.dispose()
    this.terminalLifecycles.delete(id)
    if (this.terminalStarts.has(id)) this.cancelledStarts.add(id)
    this.terminals.close(profileId, id)
    if (!this.terminalBridges.has(id)) return
    const closing = this.stopTerminalBridge(id)
    this.closingTerminalBridges.add(closing)
    void closing.finally(() => this.closingTerminalBridges.delete(closing)).catch(this.options.error)
  }
  private async terminalEnvironment(profileId: string, sourceId: string): Promise<NodeJS.ProcessEnv> {
    let pending = this.terminalBridges.get(sourceId)
    if (!pending) {
      pending = (async () => {
        const { directory, env } = await prepareToolTerminalEnvironment(join(this.options.userData, 'terminal-helpers'), message => this.options.error(message))
        const endpoint = env.COPILOT_DESKTOP_TERMINAL_STATE!, token = randomBytes(32).toString('hex')
        const server = createServer((request, response) => {
          const port = (server.address() as { port: number }).port
          if (request.url !== '/terminal' || request.headers.origin || request.headers.host !== `127.0.0.1:${port}` || !constantTimeTokenEqual(request.headers.authorization ?? '', `Bearer ${token}`)) {
            response.writeHead(403); response.end(); return
          }
          const origin = this.terminalTab(profileId, sourceId)
          const scope = { ownerId: origin?.ownerId, workspaceAccess: !origin?.ownerId, localCwd: origin?.localCwd }
          void this.serveTerminal(request, response, profileId, () => {
            if (this.stopping || !origin || this.terminalTab(profileId, sourceId) !== origin || origin.ownerId !== scope.ownerId ||
                this.releasing.has(origin.ownerId ?? '') || (!origin.ownerId && (this.options.currentProject?.() ?? this.shownProject) !== profileId)) throw new Error('Terminal owner is unavailable')
          }, scope)
        })
        server.requestTimeout = 15000
        try {
          await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
          await writeFileAtomic(endpoint, JSON.stringify({ pid: process.pid, port: (server.address() as { port: number }).port, token }))
        } catch (error) {
          if (server.listening) server.close()
          await rm(directory, { recursive: true, force: true })
          throw error
        }
        if (process.platform === 'win32') env.WSLENV = [env.WSLENV, 'COPILOT_DESKTOP_TERMINAL_STATE', 'COPILOT_DESKTOP_TERMINAL_WINDOWS_HELPER', 'COPILOT_DESKTOP_TERMINAL_HELPER/p'].filter(Boolean).join(':')
        return { server, directory, env }
      })()
      this.terminalBridges.set(sourceId, pending)
      void pending.catch(() => { if (this.terminalBridges.get(sourceId) === pending) this.terminalBridges.delete(sourceId) })
    }
    const env = await pending.then(bridge => bridge.env, error => {
      this.options.error(error)
      return sessionToolsSpawnEnvironment(process.env)
    })
    // A standalone shell does not load the agent's instruction directories.
    delete env.COPILOT_CUSTOM_INSTRUCTIONS_DIRS
    return env
  }
  private async stopTerminalBridge(sourceId: string): Promise<void> {
    const pending = this.terminalBridges.get(sourceId); this.terminalBridges.delete(sourceId)
    if (!pending) return
    try { const bridge = await pending; bridge.server.closeAllConnections(); bridge.server.close(); await rm(bridge.directory, { recursive: true, force: true }) }
    catch (error) { this.options.error(error) }
  }
  private terminalTransitionPending(): boolean {
    return this.terminalStarts.size > 0 || this.pendingShellExits.size > 0 || this.closingTerminalBridges.size > 0
      || [...this.terminalLifecycles.values()].some(lifecycle => lifecycle.retry.remaining !== null)
  }

  hasActiveTerminals(): boolean {
    return this.terminalTransitionPending() || this.terminals.hasActive()
  }

  terminalsForUpdate(sessionTitle?: (profileId: string, ownerId: string) => string | undefined) {
    if (this.pendingShellExits.size || this.closingTerminalBridges.size) throw new Error(terminalCleanupPending)
    const describe = (profileId: string, id: string): string => {
      const parent = this.splits.get(id)?.parentId
      const tab = this.terminalTab(profileId, parent ?? id)
      if (!tab) return 'Terminal ' + id
      const environment = terminalEnvironmentLabel(tab, process.platform === 'win32', this.terminals.distro(profileId, id))
      const owner = tab.ownerId ? sessionTitle?.(profileId, tab.ownerId) || 'Session' : 'Shared'
      const parts = [this.options.project(profileId)?.name, owner, tab.label, environment, parent ? 'split' : 'main', tab.detached && 'separate window']
      // Keep user labels on one line and distinguish otherwise identical shells.
      return parts.filter(Boolean).map(part => String(part).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').slice(0, 60)).join(' · ') + ' [' + id.slice(0, 8) + ']'
    }
    const pending: string[] = []
    for (const id of this.terminalStarts.keys()) {
      const profile = this.splits.get(id)?.profileId ?? [...this.projects.values()].find(p => p.tabs.some(t => t.id === id))?.profileId
      pending.push((profile ? describe(profile, id) : 'Terminal') + ' — Connection is starting')
    }
    for (const [id, lifecycle] of this.terminalLifecycles) {
      if (lifecycle.retry.remaining !== null) pending.push(describe(lifecycle.profileId, id) + ' — Cancel the pending reconnect or wait for it to finish')
    }
    const batch = this.terminals.updateTargets(describe, pending)
    const panes = batch.targets.map(({ profileId, id, label }) => {
      const tab = this.terminalTab(profileId, id), parent = this.splits.get(id)?.parentId
      const root = parent ? this.terminalTab(profileId, parent) : tab
      if (!tab || !root || root.ownerId !== tab.ownerId) throw new Error(terminalUpdateBlocked)
      return { profileId, id, tab, owner: tab.ownerId, parent, root, label }
    })
    const check = (): void => {
      if (this.pendingShellExits.size || this.closingTerminalBridges.size) throw new Error(terminalCleanupPending)
      if (this.stopping || this.terminalTransitionPending()) throw new Error(terminalUpdateBlocked)
      batch.check()
      for (const { profileId, id, tab, owner, parent, root, label } of panes) {
        if (this.terminalTab(profileId, id) !== tab || owner !== tab.ownerId || this.splits.get(id)?.parentId !== parent
          || this.terminalTab(profileId, parent ?? id) !== root || root.ownerId !== owner || describe(profileId, id) !== label) {
          throw new Error('Terminal ownership or location changed. Review your terminals and try the update again.')
        }
      }
    }
    check()
    return {
      count: batch.targets.length, mode: batch.mode, labels: panes.map(pane => pane.label), check, verify: batch.verify,
      close: (closed: () => void) => {
        // No event-loop turn between validating the entire set and closing it.
        check()
        try {
          for (const { profileId, id, exited } of batch.targets) {
            // PTY disconnect can swallow a signal failure. Require the exit
            // event, including on a retry after the cleanup deadline.
            this.pendingShellExits.add(exited)
            void exited.then(() => this.pendingShellExits.delete(exited))
            const parent = this.splits.get(id)?.parentId
            if (parent && !batch.targets.some(target => target.id === parent)) this.closeTerminal(profileId, parent)
            this.splits.delete(id)
            this.closeTerminal(profileId, id)
            closed()
          }
          // Exited panes were outside the active batch but still own bridges.
          for (const { profileId, id } of batch.targets) this.closeSplit(profileId, id)
        } finally { this.options.changed() }
        return Promise.all([...this.pendingShellExits, ...this.closingTerminalBridges])
      },
    }
  }

  private async startTerminal(profileId: string, id: string): Promise<unknown> {
    if (this.options.shuttingDown?.()) throw new Error('Desktop is closing.')
    if (this.releasing.has(this.terminalTab(profileId, id)?.ownerId ?? '')) throw new Error('Session tools are closing')
    const running = this.terminalStarts.get(id); if (running) return running
    const starting = this.terminalTab(profileId, id)
    const release = starting?.kind === 'wsl' && this.options.project(profileId)?.wsl
      ? this.options.reserveWslTerminal?.(profileId, starting.ownerId, starting.wslCwd) : undefined
    const pending = (async () => {
      const target = this.options.project(profileId)?.wsl
      if (target && this.terminalTab(profileId, id)?.kind === 'wsl') await this.distributionCheck(target)
      const env = target ? {} : await this.terminalEnvironment(profileId, id)
      const tab = this.terminalTab(profileId, id)
      if (this.stopping || this.cancelledStarts.has(id) || !tab || !isTerminalKind(tab.kind)) throw new Error('Terminal tab closed')
      if (tab.terminal?.transport === 'managed') {
        Object.assign(tab.terminal, this.myTerminal(profileId).connectionMetadata(tab.terminal.connectionId!))
        tab.title = this.terminalTitle(tab.kind, tab.terminal)
        this.save()
      }
      if (!this.terminalLifecycles.has(id)) {
        const retry = createReconnectController({ connect: () => {
          // Only restart a live managed connection that this lifecycle still owns.
          // Renderer/CLI commands retain their current-project authorization.
          if (this.stopping || this.terminalLifecycles.get(id)?.retry !== retry || !this.terminalTab(profileId, id)) return
          this.terminalLifecycles.delete(id)
          this.terminals.close(profileId, id)
          this.terminalLifecycles.set(id, lifecycle)
          void this.startTerminal(profileId, id).catch(this.options.error)
        } })
        const lifecycle = { profileId, retry, bell: createBellNotifier({
          focused: () => this.renderWindow(profileId, id)?.isFocused() ?? false,
          label: () => { const current = this.terminalTab(profileId, id); return current?.label || current?.title || 'Terminal' },
          notify: (title, body) => { void this.terminalServices.get(profileId)?.invoke('notify:send', [title, body], () => false).catch(this.options.error) },
        }) }
        this.terminalLifecycles.set(id, lifecycle)
      }
      if (tab.windowsShell) {
        if (!target || tab.kind !== 'local') throw new Error('Windows terminal target changed.')
        return this.terminals.start(profileId, id, 'local', {}, null, {}, target, true)
      }
      if (target) {
        if (tab.kind !== 'ssh' && (tab.kind !== 'wsl' || tab.terminal?.distro !== target.name)) throw new Error('WSL terminal target changed.')
        // A shell opened by a session that runs in a worktree starts there, as the session does, and keeps doing so:
        // its splits and restarts run in the folder its first pane runs in, also once the tab has moved to the
        // workspace. Linux confirms the folder before each launch, and a folder it no longer confirms starts nothing.
        const folder = tab.kind === 'wsl' ? await this.options.wslTerminalRoot?.(profileId, tab.ownerId, tab.wslCwd) : undefined
        if (this.stopping || this.cancelledStarts.has(id) || this.terminalTab(profileId, id) !== tab) throw new Error('Terminal tab closed')
        if (folder !== undefined && tab.wslCwd !== folder) { tab.wslCwd = folder; this.save() }
        // The terminal manager chooses the native SSH or WSL environment. Neither gets a host helper bridge.
        return this.terminals.start(profileId, id, tab.kind, tab.terminal ?? {}, null, {}, folder === undefined ? target : { ...target, root: folder })
      }
      const terminalEnv = tab.kind === 'wsl' ? { ...env, COPILOT_DESKTOP_TERMINAL_HELPER: env.COPILOT_DESKTOP_TERMINAL_WSL_HELPER } : env
      return this.terminals.start(profileId, id, tab.kind, tab.terminal ?? {}, tab.localCwd ?? this.options.project(profileId)?.path ?? null, terminalEnv)
    })()
    this.terminalStarts.set(id, pending)
    try { return await pending } finally { release?.(); this.terminalStarts.delete(id); this.cancelledStarts.delete(id) }
  }
  /** The renderer and authenticated helper share the same ownership and input checks. */
  async terminalAction(profileId: string, request: unknown, actor?: ToolActor): Promise<unknown> {
    if (this.stopping || !this.options.project(profileId)) throw new Error('Workspace no longer exists')
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('Invalid terminal request')
    const value = request as Record<string, unknown>, project = this.panel(this.project(profileId), actor?.ownerId)
    if ((actor?.ownLocalOnly || actor?.ownWslDistro) && !['list', 'read', 'write', 'interrupt'].includes(String(value.action))) {
      throw new Error('Session terminal access permits only list, read, write and interrupt.')
    }
    const windowTabId = actor?.windowTabId
    const windowTab = windowTabId !== undefined ? project.tabs.find(tab => tab.id === windowTabId) : undefined
    if (windowTabId !== undefined) {
      // A tab's own window reaches that terminal and its split pane only, whichever session is in front.
      if (!this.detachedTool(windowTab) || typeof value.id !== 'string' || this.rootTabId(profileId, value.id) !== windowTabId
        || ['list', 'create', 'broadcast'].includes(String(value.action))) throw new Error('Terminal does not belong to this window')
    } else if ((!actor || actor.document) && typeof value.id === 'string' && this.detachedTool(project.tabs.find(tab => tab.id === this.rootTabId(profileId, value.id as string)))) {
      // The main window's view of a terminal that moved to its own window: a late fit is a no-op, anything else is refused.
      if (value.action === 'resize') return { ok: true }
      throw new Error(DETACHED_TAB_MESSAGE)
    }
    const owner = windowTab ? windowTab.ownerId : actor ? actor.ownerId : project.ownerId
    // Retained terminal components keep their buffers and sizes across panel switches.
    const layoutResize = (!actor || actor.document || windowTab !== undefined) && value.action === 'resize'
    const backgroundRead = (!actor && value.action === 'read') || layoutResize
    const allowed = (tab: ToolTab): boolean => actor?.ownWslDistro
      ? Boolean(owner && tab.ownerId === owner && tab.kind === 'wsl' && tab.terminal?.distro === actor.ownWslDistro)
      : actor?.ownLocalOnly
      ? Boolean(owner && tab.ownerId === owner && tab.kind === 'local')
      : windowTab !== undefined ? true
      : this.options.multipleDocuments?.() ? tab.ownerId === owner
      : backgroundRead || (tab.ownerId ? tab.ownerId === owner
      : !actor || (actor.workspaceAccess ?? (owner !== undefined && owner === this.foreground(profileId))))
    if (this.releasing.has(owner ?? '')) throw new Error('Session tools are closing')
    if (value.action === 'list') return [...project.tabs.filter(tab => isTerminalKind(tab.kind) && allowed(tab)), ...[...this.splits.values()].filter(child => child.profileId === profileId && allowed(child.tab)).map(child => ({ ...child.tab, parentId: child.parentId }))].map(tab => {
      try { const { output: _output, ...state } = this.terminals.read(profileId, tab.id); return { ...tab, ...state } }
      catch { return { ...tab, status: 'disconnected' } }
    })
    if (value.action === 'create') {
      if (typeof value.kind !== 'string' || !isTerminalKind(value.kind)) throw new Error('Use local, wsl, or ssh')
      // Remember this operation's ID even if another request changes the selected tab during startup.
      const before = new Set(project.tabs.map(tab => tab.id))
      const operation = this.action(profileId, { type: 'add', kind: value.kind, terminal: (value.config ?? {}) as TerminalConfig }, actor)
      const created = project.tabs.find(tab => !before.has(tab.id))
      await operation
      if (!created || !project.tabs.includes(created)) throw new Error('Terminal closed during startup')
      return { ...created, ...this.terminals.read(profileId, created.id) }
    }
    if (typeof value.id !== 'string') throw new Error('A terminal ID is required')
    const tab = this.terminalTab(profileId, value.id)
    // A fit from a retained view can arrive after its terminal has already closed.
    if (!tab && layoutResize) return { ok: true }
    if (!tab || !allowed(tab)) throw new Error('Terminal does not belong to this session or workspace')
    if (value.action === 'broadcast') {
      if (!project.broadcast || !project.visible || (!project.documentPanel && this.shownProject !== profileId) || project.activeId !== tab.id) throw new Error('Broadcast is not active for this terminal')
      if (typeof value.text !== 'string' || value.text.length > 65536) throw new Error('Input must be at most 64 KiB')
      const targets = project.tabs.filter(target => {
        // A terminal in its own window is not typed into from the panel.
        if (target.ownerId !== tab.ownerId || !isTerminalKind(target.kind) || this.detachedTool(target)) return false
        // A WSL project's host shells form their own broadcast group. The
        // source stays in its group since broadcasting replaces a normal write.
        if (target.windowsShell !== tab.windowsShell) return false
        try { return this.terminals.read(profileId, target.id).status === 'running' } catch { return false }
      }).map(target => ({ channelId: target.id, isLocal: target.kind !== 'ssh' }))
      const write = (id: string, text: string): void => this.terminals.write(profileId, id, text)
      writeToBroadcastTargets(targets, value.text, { local: { write }, ssh: { write } })
      return { delivered: targets.map(target => target.channelId) }
    }
    if ((value.action === 'split' || value.action === 'restart') && this.options.shuttingDown?.()) throw new Error('Desktop is closing.')
    if (value.action === 'split') {
      if (this.splits.has(tab.id)) throw new Error('This pane is already a split')
      const existing = [...this.splits.values()].find(child => child.parentId === tab.id)
      if (existing) return { id: existing.tab.id }
      const child = { ...tab, id: randomUUID(), title: `${tab.title} (split)` }
      this.splits.set(child.id, { profileId, parentId: tab.id, tab: child })
      await this.startTerminal(profileId, child.id)
      return { id: child.id }
    }
    if (value.action === 'unsplit') { this.closeSplit(profileId, tab.id); return { closed: true } }
    if (value.action === 'start') return this.startTerminal(profileId, tab.id)
    if (value.action === 'cancel-reconnect') { this.terminalLifecycles.get(tab.id)?.retry.cancel(); return { ok: true } }
    if (value.action === 'restart') {
      if (this.terminalStarts.has(tab.id)) throw new Error('Terminal is still starting; wait before reconnecting')
      this.closeTerminal(profileId, tab.id); return this.startTerminal(profileId, tab.id)
    }
    if (value.action === 'read') {
      if (value.cursor !== undefined && (typeof value.cursor !== 'number' || !Number.isSafeInteger(value.cursor) || value.cursor < 0)) throw new Error('Invalid output cursor')
      try {
        let cursor = value.cursor as number | undefined
        if (value.generation !== undefined) {
          if (typeof value.generation !== 'string') throw new Error('Invalid terminal generation')
          const snapshot = this.terminals.read(profileId, tab.id)
          if (snapshot.generation !== value.generation) cursor = 0
        }
        const splitId = [...this.splits.values()].find(child => child.parentId === tab.id && !this.terminalStarts.has(child.tab.id))?.tab.id
        const splitDistro = splitId && tab.kind === 'wsl' ? this.terminals.distro(profileId, splitId) : undefined
        return { ...this.terminals.read(profileId, tab.id, cursor), reconnectCountdown: this.terminalLifecycles.get(tab.id)?.retry.remaining ?? null, reconnectExhausted: this.terminalLifecycles.get(tab.id)?.retry.exhausted ?? false, ...(splitId ? { splitId } : {}), ...(splitDistro ? { splitDistro } : {}) }
      }
      catch (error) {
        if (error instanceof Error && error.message === 'Terminal is not connected in this project') return { id: tab.id, generation: '', status: 'disconnected', output: '', cursor: 0, start: 0 }
        throw error
      }
    }
    if (value.action === 'close') {
      if (this.splits.has(tab.id)) { this.splits.delete(tab.id); this.closeTerminal(profileId, tab.id) }
      else await this.action(profileId, { type: 'close', id: tab.id }, actor)
      return { closed: true }
    }
    if (value.action === 'resize') this.terminals.resize(profileId, tab.id, value.cols as number, value.rows as number, layoutResize)
    else if (value.action === 'interrupt') this.terminals.write(profileId, tab.id, '\x03')
    else if (value.action === 'write') {
      if (typeof value.text !== 'string' || value.text.length > 64000) throw new Error('Input must be a string of at most 64000 characters')
      this.terminals.write(profileId, tab.id, value.text)
    } else throw new Error('Unknown terminal action')
    return { ok: true }
  }
  private async serveTerminal(request: IncomingMessage, response: ServerResponse, profileId: string, authorize: () => void, actor: ToolActor,
    notes?: (request: unknown) => Promise<unknown>): Promise<void> {
    try {
      if (request.method !== 'POST') { response.writeHead(405); response.end(); return }
      if (!notes) authorize()
      const chunks: Buffer[] = []; let size = 0
      for await (const chunk of request) { size += chunk.length; if (size > (notes ? 524288 : 131072)) throw new Error(`Request exceeds ${notes ? 512 : 128} KiB`); chunks.push(Buffer.from(chunk)) }
      const run = async (args: unknown) => {
        // Session changes while an HTTP body arrives must revoke the pending operation.
        authorize()
        const result = await this.terminalAction(profileId, args, actor)
        authorize()
        return result
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
      const result = notes ? await terminalMcpResponse(body, run, notes) : await run(body)
      if (notes && result === undefined) { response.writeHead(204); response.end(); return }
      response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); response.end(JSON.stringify(result))
    } catch (error) {
      if (!response.headersSent) response.writeHead(409, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      response.end(JSON.stringify({ message: error instanceof Error ? error.message : 'Terminal request failed' }))
    }
  }
  private async serveGitNotes(request: IncomingMessage, response: ServerResponse, sessionId: string, profileId: string, authorize: () => string): Promise<void> {
    await handleGitNotesHttpRequest(request, response, authorize, async (ownerId, body) => {
      if (!this.options.gitNotesAction) throw new Error('Git diff notes are unavailable.')
      return this.options.gitNotesAction(sessionId, profileId, ownerId, body)
    })
  }
  /** Whether this Codex has notes tools. Its shell cannot run the helper without asking, or at all. */
  codexNotesTools(id: string): boolean {
    return this.options.session(id)?.cli === 'codex' && this.bridges.get(id)?.terminalMcp === true
  }
  codexTerminalShellOnly(id: string): boolean {
    return this.bridges.get(id)?.terminalMcp === false
  }

  codexTerminalAccess(id: string): CodexTerminalAccess {
    const session = this.options.session(id)
    const wsl = Boolean(session?.wslDistro)
    if (session?.cli !== 'codex' || !(wsl ? wslBrowserAllowed(session) : sessionBrowserAllowed(session)) || !liveSession(session.status)) return 'ineligible'
    const bridge = this.bridges.get(id)
    if (!bridge?.terminalHelperReady) return 'restart'
    // A WSL connection that ended while its session runs comes back only with a new process.
    if (!bridge.connected || !this.ownerFor(id, bridge.profileId)) return bridge.wsl && !bridge.wsl.current() ? 'restart' : 'ineligible'
    if (wsl ? wslTerminalAllowed(session) : sessionTerminalAllowed(session)) return 'allow-all'
    return bridge.terminalGranted ? 'granted' : 'available'
  }

  async setCodexTerminalAccess(id: string, enabled: boolean, confirm: () => Promise<boolean>): Promise<void> {
    const bridge = this.bridges.get(id)
    if (!bridge || this.codexTerminalAccess(id) !== (enabled ? 'available' : 'granted')) {
      throw new Error('Terminal access cannot be changed for this session.')
    }
    if (enabled) {
      if (!await confirm()) return
      if (bridge.wsl) this.refreshConnections()
      if (this.bridges.get(id) !== bridge || this.codexTerminalAccess(id) !== 'available') {
        throw new Error('The terminal connection changed. Try again.')
      }
    }
    bridge.terminalGranted = enabled
  }

  private bridgeAllowsPage(sessionId: string, profileId: string, pageId: number): boolean {
    const owner = this.ownerFor(sessionId, profileId)
    if (!owner) return false
    const globalTab = this.global.tabs.find(tab => tab.pageId === pageId)
    if (globalTab) return this.canAccess(globalTab, owner, profileId)
    const tab = this.projects.get(profileId)?.tabs.find(tab => tab.pageId === pageId)
    return Boolean(tab && this.canAccess(tab, owner, profileId))
  }
  private bridgeGroupForPage(profileId: string, pageId: number): { groupKey: string; group: Group } | undefined {
    const projectGroup = this.groups.get(profileId)
    if (projectGroup?.browser.hasPage(pageId)) return { groupKey: profileId, group: projectGroup }
    const globalGroup = this.groups.get(GLOBAL_TOOLS_KEY)
    if (globalGroup?.browser.hasPage(pageId)) return { groupKey: GLOBAL_TOOLS_KEY, group: globalGroup }
    return undefined
  }
  private bridgeAccessibleGroups(profileId: string): Array<{ groupKey: string; group: Group }> {
    const groups: Array<{ groupKey: string; group: Group }> = []
    const projectGroup = this.groups.get(profileId)
    if (projectGroup) groups.push({ groupKey: profileId, group: projectGroup })
    const globalGroup = this.groups.get(GLOBAL_TOOLS_KEY)
    if (globalGroup) groups.push({ groupKey: GLOBAL_TOOLS_KEY, group: globalGroup })
    return groups
  }
  private extraStatusPages(sessionId: string, profileId: string, excludeGroupKey: string): () => Array<{ id: number; url: string; window?: true }> {
    return () => {
      const otherKey = excludeGroupKey === GLOBAL_TOOLS_KEY ? profileId : GLOBAL_TOOLS_KEY
      const other = this.groups.get(otherKey)
      if (!other) return []
      return other.browser.statusPages(id => this.bridgeAllowsPage(sessionId, profileId, id))
    }
  }
  private targetPageForRead(command: string, args: string[], bridge: Bridge): number | null {
    if (['frames', 'snapshot', 'screenshot', 'scroll', 'activate', 'responses'].includes(command) && args[0]) {
      return Number(args[0])
    }
    return bridge.pageId
  }
  private bridgeTabs(sessionId: string, bridge: Bridge): { tabs: Array<{ id: number; url: string; active: boolean; loading: boolean; openerId?: number }>; timestamp: string } {
    const groups = this.bridgeAccessibleGroups(bridge.profileId)
    const tabs: Array<{ id: number; url: string; active: boolean; loading: boolean; openerId?: number }> = []
    for (const { groupKey, group } of groups) {
      tabs.push(...group.browser.readableTabs(this.browserCursor(sessionId, bridge, groupKey, group)))
    }
    return { tabs, timestamp: new Date().toISOString() }
  }
  private bridgeSelect(sessionId: string, bridge: Bridge, arg: string): { pageId: number; state: 'selected' } {
    const current = bridge.pageId !== null ? this.bridgeGroupForPage(bridge.profileId, bridge.pageId) : undefined
    if (current?.group.browser.readerBusy) throw new Error('Another browser inspection or approval is in progress. Retry after it finishes.')
    const pageId = Number(arg)
    const found = this.bridgeGroupForPage(bridge.profileId, pageId)
    if (!found || !this.bridgeAllowsPage(sessionId, bridge.profileId, pageId)) throw new Error('Page is unavailable in this session.')
    if (found.group.browser.readerBusy) throw new Error('Another browser inspection or approval is in progress. Retry after it finishes.')
    const cursor = this.browserCursor(sessionId, bridge, found.groupKey, found.group)
    cursor.validate()
    cursor.select(pageId)
    return { pageId, state: 'selected' }
  }

  openWslBridge(sessionId: string, profileId: string, distro: string, current: () => boolean, sameProcess: () => boolean,
    desktop?: WslToolsEndpoint['desktop']): WslToolsEndpoint | undefined {
    const launched = this.options.session(sessionId)
    if (this.stopping || this.bridges.has(sessionId) || !distro || !wslBrowserAllowed(launched)) return
    const bridge: Bridge = {
      wsl: { distro, current, sameProcess, desktop }, terminalHelperReady: true, server: null, token: '', endpoint: '',
      profileId, connected: false, globalAccess: false, pageId: null, uiPageId: null, revision: 0, globalRevision: 0,
    }
    this.bridges.set(sessionId, bridge)
    const live = (): string => {
      this.syncConnections()
      const ownerId = this.ownerFor(sessionId, profileId)
      if (this.stopping || !ownerId || this.bridges.get(sessionId) !== bridge || !bridge.connected) {
        throw new Error('Use the original running WSL session. Restart it if disconnected.')
      }
      return ownerId
    }
    // Any process of the session can send a raw request, whichever helpers its launch received.
    const authorizeTerminal = (): void => {
      const session = this.options.session(sessionId)
      if (wslTerminalAllowed(session) || this.codexTerminalAccess(sessionId) === 'granted') return
      throw new Error(session?.cli === 'codex'
        ? `Ask the user to click Allow terminal in the Codex session header. It covers only this session’s own WSL terminals in ${distro}. Codex /permissions does not grant Desktop terminal access.`
        : `${sessionCliLabel(session?.cli)} can use session terminals only when Desktop launched it with Allow all.`)
    }
    const run = async (value: unknown, signal: AbortSignal, dispatch: () => void) => {
      signal.throwIfAborted()
      const tool = parseSessionCommand(value)
      if (tool.kind === 'git-notes') {
        const ownerId = this.ownerFor(sessionId, profileId)
        if (!wslGitNotesAllowed(this.options.session(sessionId), bridge.terminalMcp === true)) {
          throw new Error('This WSL session cannot use Git diff notes. Codex needs its Desktop session tools. A session that can only read files has no access.')
        }
        if (!ownerId || this.bridges.get(sessionId) !== bridge || !this.hasGitNotesBridge(sessionId)) {
          throw new Error('Use the original running WSL session. Restart it if disconnected.')
        }
        if (!this.options.gitNotesAction) throw new Error('Git diff notes are unavailable.')
        dispatch()
        return this.options.gitNotesAction(sessionId, profileId, ownerId, tool.request)
      }
      const ownerId = live()
      if (tool.kind === 'desktop') {
        if (!desktop || !wslSessionToolsAllowed(this.options.session(sessionId))) {
          throw new Error('Desktop control requires an eligible WSL Copilot session started with desktop control allowed in Settings.')
        }
        dispatch()
        const result = await desktop.handle(tool.command, tool.body, signal)
        live()
        signal.throwIfAborted()
        return result
      }
      if (tool.kind === 'terminal') {
        authorizeTerminal()
        dispatch()
        const result = await this.terminalAction(profileId, tool.request, { sessionId, ownerId, ownWslDistro: distro })
        // Access can end while the action runs. Its output then stays here.
        live()
        authorizeTerminal()
        return result
      }
      // A recording that the person added to the prompt stays readable after its pages have closed, but only to the process
      // whose prompt got it. One started in its place has the same owner and must not read it.
      const received = (log: RecordingLog): boolean => this.recordingRecipients.get(log) === bridge
      if (tool.command === 'recordings') {
        const now = Date.now()
        return { recordings: this.recordings.shared(profileId, ownerId, now, received), timestamp: new Date(now).toISOString() }
      }
      if (tool.command === 'recording') return this.recordings.sharedExport(profileId, ownerId, tool.args[0]!, Date.now(), received)
      const result = await runBrowser(tool, signal, dispatch)
      live()
      return result
    }
    const runBrowser = async (tool: { command: string; args: string[]; plan?: unknown }, signal: AbortSignal, dispatch: () => void) => {
      const groups = this.bridgeAccessibleGroups(profileId)
      if (!groups.length) throw new Error('Open a Browser tab in this session, then run tabs and select a page ID.')
      dispatch()
      if (tool.command === 'window') {
        const projectGroup = this.groups.get(profileId)
        if (!projectGroup) throw new Error('Select an exclusively owned browser page in its active session before moving its window.')
        return this.moveSessionPage(sessionId, bridge, projectGroup, Number(tool.args[0]), tool.args[1] as 'pop-out' | 'return')
      }
      if (tool.command === 'tabs') return this.bridgeTabs(sessionId, bridge)
      if (tool.command === 'select') return this.bridgeSelect(sessionId, bridge, tool.args[0]!)
      if (['status', 'console', 'network', 'request'].includes(tool.command)) {
        const found = bridge.pageId !== null && this.bridgeAllowsPage(sessionId, profileId, bridge.pageId)
          ? this.bridgeGroupForPage(profileId, bridge.pageId) : undefined
        if (!found) throw new Error('Page closed. Run tabs and select a page ID.')
        return found.group.browser.wslCommand(
          this.browserCursor(sessionId, bridge, found.groupKey, found.group),
          tool.command, tool.args, tool.plan, signal,
          this.extraStatusPages(sessionId, profileId, found.groupKey),
        )
      }
      const targetPageId = tool.command === 'test' ? bridge.pageId : this.targetPageForRead(tool.command, tool.args, bridge)
      const found = targetPageId !== null && this.bridgeAllowsPage(sessionId, profileId, targetPageId)
        ? this.bridgeGroupForPage(profileId, targetPageId) : undefined
      if (!found) {
        if (tool.command === 'test') {
          return { testFailure: { message: 'Page is unavailable in this session.' } }
        }
        throw new Error('Page is unavailable in this session.')
      }
      return found.group.browser.wslCommand(
        this.browserCursor(sessionId, bridge, found.groupKey, found.group),
        tool.command, tool.args, tool.plan, signal,
      )
    }
    return {
      request: async (value, signal) => {
        let dispatched = false
        try {
          const result = await run(value, signal, () => { dispatched = true })
          return { ok: true, message: JSON.stringify(result) }
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : 'Session tool unavailable.',
            ...(!dispatched ? { rejected: true as const } : {}) }
        }
      },
      close: () => { if (this.bridges.get(sessionId) === bridge) void this.stopBridge(sessionId).catch(this.options.error) },
      ...(desktop ? { desktop } : {}),
      // Codex can be allowed its terminals later. The others need Allow all at launch.
      terminal: launched?.cli === 'codex' || wslTerminalAllowed(launched),
      codexTools: ready => { bridge.terminalMcp = ready },
    }
  }

  private browserCursor(sessionId: string, bridge: Bridge, groupKey: string, group: Group): BrowserCursor {
    const { profileId, revision, globalRevision } = bridge
    const allowsPage = (id: number): boolean => this.bridgeAllowsPage(sessionId, profileId, id)
    return {
      testSession: { id: sessionId, title: () => this.options.session(sessionId)?.title },
      allowsPage,
      active: () => bridge.pageId ?? 0,
      select: id => {
        if (!allowsPage(id) || !this.bridgeGroupForPage(profileId, id)) throw new Error('Browser page closed')
        bridge.pageId = id
        this.options.changed()
      },
      validate: () => {
        this.syncConnections()
        const currentSession = this.options.session(sessionId)
        if (!this.bridgeAllowed(currentSession, bridge) || !liveSession(currentSession?.status) || this.bridges.get(sessionId) !== bridge || !bridge.connected || bridge.revision !== revision || (groupKey === GLOBAL_TOOLS_KEY && bridge.globalRevision !== globalRevision) || this.groups.get(groupKey) !== group) {
          throw new Error('Current session or browser page changed; retry from the active session.')
        }
      },
    }
  }

  async startBridge(sessionId: string, profileId: string, endpoint: string): Promise<void> {
    await this.stopBridge(sessionId)
    const prepared = await this.prepareBridge(sessionId, profileId, endpoint)
    try { prepared.activate() } catch (error) { await prepared.dispose(); throw error }
  }

  /** Prepare the next endpoint without changing the running process's bridge. */
  async prepareBridge(sessionId: string, profileId: string, endpoint: string, directory?: string, terminalHelperReady = false, terminalMcp?: boolean): Promise<PreparedSessionBridge> {
    const token = randomBytes(32).toString('hex')
    const bridge: Bridge = { terminalHelperReady, server: null, token, endpoint, profileId, connected: false, globalAccess: false, pageId: null, uiPageId: null, revision: 0, globalRevision: 0 }
    if (terminalMcp !== undefined) bridge.terminalMcp = terminalMcp
    if (directory) bridge.directory = directory
    const server = createServer((request, response) => {
      const fail = (status: number, message: string): void => { if (!response.headersSent) response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }); response.end(JSON.stringify({ message })) }
      const ok = (body: unknown): void => { if (!response.destroyed && !response.headersSent) { response.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' }); response.end(JSON.stringify(body)) } }
      if (this.bridges.get(sessionId) !== bridge) { fail(409, 'This session tool connection is not active.'); return }
      const port = (server.address() as { port: number }).port
      if (request.headers.origin || request.headers.host !== `127.0.0.1:${port}`) { fail(403, 'Forbidden'); return }
      if (!constantTimeTokenEqual(request.headers.authorization ?? '', `Bearer ${token}`)) { fail(401, 'Unauthorized'); return }
      this.refreshConnections()
      const mcp = bridge.terminalMcp === true && request.url === '/terminal/mcp'
      const authorizeNotes = (): string => {
        this.refreshConnections()
        const current = this.options.session(sessionId)
        const ownerId = this.ownerFor(sessionId, profileId)
        if (this.stopping || !ownerId || this.bridges.get(sessionId) !== bridge || !bridge.connected || !liveSession(current?.status) || !this.bridgeAllowed(current, bridge)) {
          throw new Error('Git diff notes require a live, eligible session in its owning project.')
        }
        return ownerId
      }
      if (request.url === '/terminal' || mcp) {
        const actor: ToolActor = { ownerId: this.ownerFor(sessionId, profileId), sessionId }
        void this.serveTerminal(request, response, profileId, () => {
          this.refreshConnections()
          const session = this.options.session(sessionId)
          actor.ownLocalOnly = !sessionTerminalAllowed(session)
          const access = actor.ownLocalOnly ? this.codexTerminalAccess(sessionId) : 'allow-all'
          if (access !== 'allow-all' && access !== 'granted') {
            throw new Error(access === 'available'
              ? 'Ask the user to click Allow terminal in the Codex session header for this session’s Local terminals only. WSL and SSH require Desktop Allow all at launch. Codex /permissions does not grant Desktop terminal access.'
              : 'Terminal control requires an eligible local session with terminal access.')
          }
          if (this.bridges.get(sessionId) !== bridge || !bridge.connected) throw new Error('Terminal control requires a live session in its owning project.')
        }, actor, mcp ? async value => {
          const ownerId = authorizeNotes()
          if (!this.options.gitNotesAction) throw new Error('Git diff notes are unavailable.')
          const result = await this.options.gitNotesAction(sessionId, profileId, ownerId, value)
          authorizeNotes()
          return result
        } : undefined); return
      }
      const session = this.options.session(sessionId)
      if (!this.bridgeAllowed(session)) { fail(403, 'Browser control is unavailable to read-only, side-chat, remote, or reviewer sessions.'); return }
      if (!liveSession(session?.status)) { fail(409, 'CLI session is not running; resume it to use the browser.'); return }
      if (!bridge.connected) { fail(409, 'Browser control requires a live session in its owning project.'); return }
      if (request.url === '/git-notes') {
        void this.serveGitNotes(request, response, sessionId, profileId, authorizeNotes)
        return
      }
      // Recordings the user added to this session's prompt stay readable after the project's last browser page closes.
      if (/^\/read\/recordings?(?:\?|$)/.test(request.url ?? '')) { this.serveRecordings(request, response, sessionId, profileId, port); return }
      const groups = this.bridgeAccessibleGroups(profileId)
      if (!groups.length) { fail(409, 'No browser pages open. Add a Browser tab, then run tabs and select a page ID.'); return }
      if (/^\/read\/window(?:\?|$)/.test(request.url ?? '')) {
        if (request.method !== 'POST') { fail(405, 'Browser window changes require POST.'); return }
        const args = new URL(request.url!, `http://127.0.0.1:${port}`).searchParams.getAll('arg')
        try { validateBrowserReadCommand('window', args) }
        catch (error) { fail(400, (error as Error).message); return }
        const projectGroup = this.groups.get(profileId)
        if (!projectGroup) { fail(409, 'Select an exclusively owned browser page in its active session before moving its window.'); return }
        void this.moveSessionPage(sessionId, bridge, projectGroup, Number(args[0]), args[1] as 'pop-out' | 'return').then(result => {
          ok(result)
        }, error => { if (!response.destroyed) fail(409, error instanceof Error ? error.message : 'Browser window unavailable.') })
        return
      }
      if (request.url === '/test/baselines') {
        const first = groups[0]!
        const cursor = this.browserCursor(sessionId, bridge, first.groupKey, first.group)
        try { first.group.browser.serveControl(request, response, { port, token, cursor }) }
        catch (error) { fail(409, error instanceof Error ? error.message : 'Browser unavailable') }
        return
      }
      if (request.url?.startsWith('/read/')) {
        const url = new URL(request.url, `http://127.0.0.1:${port}`)
        const command = url.pathname.slice(6)
        const args = url.searchParams.getAll('arg')
        if (!BROWSER_READ_COMMANDS.some(value => value === command)) { fail(404, 'Unknown browser read route'); return }
        if (request.method !== browserReadMethod(command)) { fail(405, 'Incorrect browser read method'); return }
        if (command === 'tabs' || command === 'select') {
          try { validateBrowserReadCommand(command, args) }
          catch (error) { fail(400, error instanceof Error ? error.message : 'Invalid browser read arguments'); return }
          try { ok(command === 'tabs' ? this.bridgeTabs(sessionId, bridge) : this.bridgeSelect(sessionId, bridge, args[0]!)) }
          catch (error) { fail(400, error instanceof Error ? error.message : 'Browser content unavailable') }
          return
        }
        try { validateBrowserReadCommand(command, args) }
        catch (error) { fail(400, error instanceof Error ? error.message : 'Invalid browser read arguments'); return }
        const targetPageId = this.targetPageForRead(command, args, bridge)
        const found = targetPageId !== null && this.bridgeAllowsPage(sessionId, profileId, targetPageId)
          ? this.bridgeGroupForPage(profileId, targetPageId) : undefined
        if (!found) { fail(400, 'Page is unavailable in this session.'); return }
        const cursor = this.browserCursor(sessionId, bridge, found.groupKey, found.group)
        try { found.group.browser.serveControl(request, response, { port, token, cursor }) }
        catch (error) { fail(409, error instanceof Error ? error.message : 'Browser unavailable') }
        return
      }
      if (request.url === '/test') {
        if (request.method !== 'POST') { fail(405, 'Tests require POST.'); return }
        const found = bridge.pageId !== null && this.bridgeAllowsPage(sessionId, profileId, bridge.pageId)
          ? this.bridgeGroupForPage(profileId, bridge.pageId) : undefined
        if (!found) { fail(400, 'Page is unavailable in this session.'); return }
        const cursor = this.browserCursor(sessionId, bridge, found.groupKey, found.group)
        try { found.group.browser.serveControl(request, response, { port, token, cursor }) }
        catch (error) { fail(409, error instanceof Error ? error.message : 'Browser unavailable') }
        return
      }
      const found = bridge.pageId !== null && this.bridgeAllowsPage(sessionId, profileId, bridge.pageId)
        ? this.bridgeGroupForPage(profileId, bridge.pageId) : undefined
      if (!found) { fail(409, 'Page closed; run tabs, then select a page ID.'); return }
      const cursor = this.browserCursor(sessionId, bridge, found.groupKey, found.group)
      try { found.group.browser.serveControl(request, response, { port, token, cursor, extraPages: this.extraStatusPages(sessionId, profileId, found.groupKey) }) }
      catch (error) { fail(409, error instanceof Error ? error.message : 'Browser unavailable') }
    })
    bridge.server = server
    try {
      await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
      await writeFileAtomic(endpoint, JSON.stringify({ pid: process.pid, port: (server.address() as { port: number }).port, token }))
      if (this.stopping) throw new Error('Workspace tools are shutting down')
      this.preparedBridges.add(bridge)
    } catch (error) {
      await this.closeBridge(bridge)
      throw error
    }
    return {
      activate: () => {
        if (this.stopping || this.bridges.has(sessionId) || !this.preparedBridges.delete(bridge)) {
          throw new Error('The session tool connection cannot be activated.')
        }
        this.bridges.set(sessionId, bridge)
        this.refreshConnections()
      },
      dispose: () => this.bridges.get(sessionId) === bridge ? this.stopBridge(sessionId) : this.closeBridge(bridge),
    }
  }
  hasSessionBridge(sessionId: string): boolean {
    return this.bridges.has(sessionId)
  }
  /** Whether the helpers of this WSL launch still belong to its running process and conversation. */
  wslToolsReady(sessionId: string): boolean {
    return this.bridges.get(sessionId)?.wsl?.current() === true
  }
  async stopBridge(sessionId: string): Promise<void> {
    const bridge = this.bridges.get(sessionId)
    if (!bridge) return this.closingBridges.get(sessionId)
    this.bridges.delete(sessionId)
    this.options.bridgeStopped?.(sessionId)
    const closing = this.closeBridge(bridge)
    this.closingBridges.set(sessionId, closing)
    try { await closing }
    finally { if (this.closingBridges.get(sessionId) === closing) this.closingBridges.delete(sessionId) }
    // Add to prompt in a page window's review needs a connected session.
    this.syncWindows(bridge.profileId)
    this.options.changed()
  }
  private closeBridge(bridge: Bridge): Promise<void> {
    this.preparedBridges.delete(bridge)
    bridge.closing ??= (async () => {
      bridge.revision++
      bridge.connected = false
      if (bridge.wsl?.desktop) await bridge.wsl.desktop.close()
      if (!bridge.server) return
      bridge.server.closeAllConnections()
      if (bridge.server.listening) bridge.server.close()
      if (bridge.directory) {
        await rm(bridge.directory, { recursive: true, force: true }).catch(this.options.error)
      } else {
        try { if (JSON.parse(await readFile(bridge.endpoint, 'utf8')).token === bridge.token) await rm(bridge.endpoint, { force: true }) }
        catch { /* Already removed. */ }
      }
    })()
    return bridge.closing
  }
  /** Automatic closure must never prompt to leave a page or discard session-owned tools. */
  hasSessionTools(sessionId: string): boolean {
    const profile = this.options.session(sessionId)?.workspaceProfileId
    const owner = profile && this.ownerFor(sessionId, profile)
    return !profile || !owner || this.projects.get(profile)?.tabs.some(tab => tab.ownerId === owner) === true
      || this.groups.get(profile)?.browser.activeRecording?.owner === owner
      || this.activeGlobalRecording?.owner === owner || !!this.recordings.pending(profile, owner)
  }

  /** Close guarded pages before stopping shells or allowing worktree removal. A
   * cancelled close keeps the owner and its tab records, including pages already closed. */
  async releaseSession(sessionId: string, unload: boolean): Promise<(() => void) | null> {
    const session = this.options.session(sessionId)
    if (!session) return () => {}
    const profileId = session.workspaceProfileId, owner = this.ownerFor(sessionId, profileId)
    const project = this.projects.get(profileId)
    if (!owner) return () => {}
    // The session's recordings go with it, once nothing can cancel the close: a running one ends without what its pages
    // still buffer. Before that (a page asking whether to leave), the recording keeps running and shared ids keep resolving.
    const dropRecordings = async (): Promise<void> => {
      const running = await this.groups.get(profileId)?.browser.discardRecording(owner)
      let globalRunning: RecordingLog | null | undefined
      if (this.activeGlobalRecording?.profileId === profileId && this.activeGlobalRecording.owner === owner) {
        this.activeGlobalRecording = null
        globalRunning = await this.groups.get(GLOBAL_TOOLS_KEY)?.browser.discardRecording(owner)
      }
      // An unloaded session comes back with its conversation, so what its prompt named stays readable; a closed one is gone.
      if (unload) {
        if (running) this.handOffRecording(profileId, owner, running)
        if (globalRunning) this.handOffRecording(profileId, owner, globalRunning)
      } else this.recordings.dropOwner(profileId, owner)
      this.syncWindows(profileId)
    }
    this.releasing.add(owner)
    const finish = (): void => { this.releasing.delete(owner); this.refreshConnections() }
    if (!project) { await dropRecordings(); return finish }
    try {
      // A kept Git tab comes back with what its window holds when it closes, including an edit not yet sent (the frame close
      // does the same). Not while a Git write runs: the window that clears a committed message must see the write finish.
      const keptGit = (): ToolTab[] => unload ? project.tabs.filter(tab => tab.ownerId === owner && tab.kind === 'git'
        && (this.detachedTool(tab) || (this.options.multipleDocuments?.() && this.options.documentWindow?.(profileId, owner)))) : []
      const refuseWhileWriting = (): void => { if (keptGit().length > 0 && this.options.gitBusy?.(profileId)) throw new Error(GIT_BUSY_MESSAGE) }
      refuseWhileWriting()
      const group = this.groups.get(profileId)
      // Include popups created while a beforeunload dialog is open.
      while (group) {
        this.reconcile(profileId)
        const tab = project.tabs.find(tab => tab.ownerId === owner && tab.pageId !== undefined)
        if (!tab || tab.pageId === undefined) break
        this.suspendingPages.add(tab.id)
        try {
          if (!await group.browser.closePage(tab.pageId)) { finish(); return null }
          delete tab.pageId; delete tab.resource; delete tab.detached; delete tab.error
        } finally { this.suspendingPages.delete(tab.id) }
      }
      // Saved after the session's pages close: the Git window stays editable while a page asks whether to leave.
      if (keptGit().length > 0) {
        await Promise.all(keptGit().map(tab => this.detachedTool(tab)
          ? this.options.windows?.flush?.(tab.id).catch(() => undefined)
          : this.options.flushDocument?.(sessionId)))
        // A write can start meanwhile: check again right before the windows close.
        refuseWhileWriting()
      }
      // Nothing can refuse the release from here on. The kept windows close in this same turn as the last Git check, so
      // no write can start between them; the recordings, which await the browser, go last.
      for (const tab of [...project.tabs].filter(tab => tab.ownerId === owner)) {
        // The session's tab windows close with it; a kept tab is docked again for when the session comes back.
        if (this.detachedTool(tab)) { this.options.windows?.close(tab.id); delete tab.detached }
        this.fileWatchers.unwatch(tab.id)
        this.closeSplit(profileId, tab.id)
        this.closeTerminal(profileId, tab.id)
        if (!unload || tab.kind === 'new' || tab.terminal?.temporary) {
          if (tab.terminal?.temporary && tab.terminal.connectionId) this.terminalServices.get(profileId)?.forgetTemporary(tab.terminal.connectionId)
          this.gitDrafts.delete(tab.id)
          removeToolTab(project, tab.id, this.global.tabs)
        }
      }
      if (!unload) {
        this.broadcasts.delete(owner)
        this.documentFolderRevisions.delete(owner)
        delete project.layouts[owner]
        delete project.revisions[owner]
        this.focusPages.delete(owner)
        if (project.ownerId === owner) {
          delete project.ownerId
          project.selectionRevision = project.revisions[WORKSPACE_LAYOUT_KEY] ?? 0
          const shared = project.layouts.workspace
          const sharedStrip = panelTabs(project, this.global.tabs)
          project.activeId = sharedStrip.find(tab => !tab.detached && tab.id === shared?.activeId)?.id ?? dockedNeighbor(sharedStrip, 0)
          project.visible = Boolean(project.activeId && shared?.visible)
          project.broadcast = false
        }
      }
      await dropRecordings()
      // An already-exited terminal wasn't in the consent batch. Its bridge
      // must drain before the updater checks the next session.
      if (this.options.shuttingDown?.()) await Promise.all(this.closingTerminalBridges)
      return finish
    } catch (error) {
      finish(); throw error
    } finally {
      this.save()
    }
  }
  /**
   * Projects with a tool tab open (a terminal, a browser page, a file), docked or in a session's own window. The empty
   * "new tab" page is not a tool: it is what an empty panel shows.
   */
  projectsWithTools(): string[] {
    const ids = new Set<string>()
    for (const [id, project] of this.projects) if (project.tabs.some(tab => tab.kind !== 'new' && tab.kind !== 'sessions')) ids.add(id)
    for (const child of this.splits.values()) ids.add(child.profileId)
    return [...ids]
  }

  /** A terminal tab remembers a distribution name, which could now identify another Linux home. */
  async assertClosedForRepair(profileId: string): Promise<void> {
    if (this.profileRecoveryRequired) throw new Error('Recover the saved tool tabs before repairing a workspace.')
    await this.writing
    if (this.projectsWithTools().includes(profileId)) throw new Error('Close the workspace’s tools, including detached windows, before repairing it.')
    // A terminal for another distro or file under a different root is filtered out at load. A move must not
    // make it eligible again on the next launch. Inspect the saved state too, without rewriting it on preview.
    const text = await readFile(this.file, 'utf8').catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
      return null
    })
    if (text === null) return
    const saved = JSON.parse(text) as { projects: { profileId: string; tabs: { kind: string }[] }[] }
    if (saved.projects.some(entry => entry?.profileId === profileId && Array.isArray(entry.tabs)
      && entry.tabs.some(tab => tab?.kind === 'wsl' || tab?.kind === 'file'))) {
      throw new Error('This workspace has saved terminals or files. Open and close its tools to refresh the saved state before repair.')
    }
  }

  async removeProject(id: string): Promise<void> {
    // Revoke pending starts before the first await; helper setup can complete during bridge shutdown.
    const terminalIds = [...(this.projects.get(id)?.tabs ?? []), ...[...this.splits.values()].filter(child => child.profileId === id).map(child => child.tab)].map(tab => tab.id)
    for (const tab of this.projects.get(id)?.tabs ?? []) { this.fileWatchers.unwatch(tab.id); this.options.windows?.close(tab.id); this.gitDrafts.delete(tab.id) }
    this.projects.delete(id)
    this.removedProjects.add(id)
    this.recordings.dropProject(id)
    if (this.activeGlobalRecording && (this.activeGlobalRecording.profileId === id || this.activeGlobalRecording.startedWorkspaceId === id)) {
      const stale = this.activeGlobalRecording
      this.activeGlobalRecording = null
      await this.groups.get(GLOBAL_TOOLS_KEY)?.browser.discardRecording(stale.owner).catch(this.options.error)
      this.syncWindows(GLOBAL_TOOLS_KEY)
    }
    for (const [key, child] of this.splits) if (child.profileId === id) this.splits.delete(key)
    for (const [key, lifecycle] of this.terminalLifecycles) if (lifecycle.profileId === id) {
      lifecycle.retry.dispose(); this.terminalLifecycles.delete(key)
    }
    this.terminals.closeProject(id)
    const services = this.terminalServices.get(id); this.terminalServices.delete(id)
    await services?.dispose()
    // Only the app-owned, hashed project directory is removed. Custom log destinations remain untouched.
    await rm(this.terminalDataDirectory(id), { recursive: true, force: true })
    await Promise.all(terminalIds.map(key => this.stopTerminalBridge(key)))
    const group = this.groups.get(id); this.groups.delete(id); this.focusPages.delete(id)
    for (const [sessionId, bridge] of this.bridges) if (bridge.profileId === id) await this.stopBridge(sessionId)
    if (group) await group.browser.dispose()
    // The same folder receives the same ID when added again. Block it only until
    // cleanup succeeds; removed tabs and closed bridges still revoke old work.
    this.removedProjects.delete(id)
    this.save()
  }
  async dispose(): Promise<void> {
    if (this.boundsSave) this.save(false)
    this.stopping = true
    for (const project of this.projects.values()) for (const tab of project.tabs) if (this.detachedTool(tab)) this.options.windows?.close(tab.id)
    this.fileWatchers.stop()
    for (const lifecycle of this.terminalLifecycles.values()) lifecycle.retry.dispose()
    this.terminalLifecycles.clear()
    this.terminals.dispose()
    await Promise.all([...this.terminalServices.values()].map(service => service.dispose()))
    this.terminalServices.clear(); this.splits.clear(); this.terminalHandoffs.clear()
    await Promise.all([...this.terminalBridges.keys()].map(id => this.stopTerminalBridge(id)))
    await Promise.all(this.closingTerminalBridges)
    await this.writing.catch(this.options.error)
    await Promise.all([...this.bridges.keys()].map(id => this.stopBridge(id)))
    await Promise.all(this.closingBridges.values())
    await Promise.all([...this.preparedBridges].map(bridge => this.closeBridge(bridge)))
    await Promise.all([...this.groups.values()].map(group => group.browser.dispose()))
    this.groups.clear()
  }
}
