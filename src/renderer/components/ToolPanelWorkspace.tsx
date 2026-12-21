import { useEffect, useMemo, useRef, useState } from 'react'
import { Container, FolderOpen, GitBranch, Globe, MessagesSquare, Server, SquareTerminal, type LucideIcon } from 'lucide-react'
import type { JSX, ReactNode } from 'react'
import type { DesktopState } from '../../main/types.js'
import type { ProjectTools, ToolsAction, ToolsState, ToolTab, ToolTabKind } from '../../main/tool-tabs.js'
import { dockedReorder, isTerminalKind, panelTabs } from '../../main/tool-tabs.js'
import { visibleSessionTabs } from '../../main/session-tab-machine.js'
import { resolveToolPanelPromptTarget } from '../peek-state.js'
import { sessionTaskBlocker } from '../../main/session-task.js'
import { ProjectDock } from './ProjectDock.js'
import { BrowserPanel } from './BrowserPanel.js'
import { GitPanel } from './GitPanel.js'
import { FilePanel } from './FilePanel.js'
import { WorkspaceFolderPanel } from './WorkspaceFolderPanel.js'
import { isShortcutModifier, isWindows } from '../platform.js'
import { tabShortcutOwner } from '../tab-shortcuts.js'
import { ToolTerminalPanel } from './ToolTerminalPanel.js'
import { projectTerminal, WorkspaceTabBar } from '../../../vendor/myterminal/desktop-renderer.mjs'
import { MyTerminalConnections } from './MyTerminalConnections.js'
import { canOpenToolWindow } from '../tool-window-state.js'
import { flushGitDrafts } from '../git-drafts.js'
import { flushTerminalHandoff } from '../tool-terminal-handoff.js'
import { errorMessage } from '../errors.js'
import { SESSION_CHAT_TOOL_ID } from './SessionChatPanel.js'
import { DesktopSessionsPanel } from './DesktopSessionsPanel.js'

/** Adding another tool requires an adapter here, not a permanent slot in the layout. */
export const TOOL_TYPES: readonly { kind: Exclude<ToolTabKind, 'new' | 'file'>; icon: LucideIcon; label: string; description: string }[] = [
  { kind: 'sessions', icon: MessagesSquare, label: 'Sessions', description: 'Find open and closed Desktop sessions across workspaces' },
  { kind: 'browser', icon: Globe, label: 'Browser', description: 'Open a web page in a new tab' },
  { kind: 'folder', icon: FolderOpen, label: 'Workspace Folder', description: 'Browse this workspace and open files in tabs' },
  { kind: 'git', icon: GitBranch, label: 'Git', description: 'Changes, commits, branches and worktrees' },
  { kind: 'local', icon: SquareTerminal, label: 'Local terminal', description: 'Open a shell in the session or workspace folder' },
  ...(isWindows ? [{ kind: 'wsl' as const, icon: Container, label: 'WSL terminal', description: 'Open a Linux shell in Windows Subsystem for Linux' }] : []),
  { kind: 'ssh', icon: Server, label: 'SSH', description: 'Saved connections, SFTP and tunnels, or OpenSSH' },
]
interface Props {
  children: ReactNode
  desktop: DesktopState
  tools: ToolsState
  open: boolean
  chatTab: { active: boolean; content: ReactNode; select(): void; close(): void } | null
  obscured: boolean
  act(profileId: string, action: ToolsAction, applied?: () => void): void
  /** A failure that happens before an action is sent (a Git tab's drafts could not be kept). */
  reportError?(message: string): void
  /** The dock's layout, for the meeting strip above it. */
  onDockLayout?(layout: { takeover: boolean; sessionColumn: HTMLElement | null }): void
}

export function ToolPanelWorkspace({ children, desktop, tools, open, chatTab, obscured, act, reportError, onDockLayout }: Props): JSX.Element {
  const project = tools.projects.find(project => project.profileId === desktop.activeProfileId)
  // Do not pass peekTabId here: peeking a temporary reviewer must not resize the right-side panel or force ProjectDock
  // into full-window takeover mode. SessionWorkspace handles narrow widths with its compact switcher.
  const { main, side } = visibleSessionTabs({ tabs: desktop.tabs, activeTabId: desktop.activeTabId }, null, desktop.activeProfileId)
  return <div className="tool-panel-workspace">
    <ProjectDock open={open} width={project?.width ?? 420} twoTerminals={Boolean(side && !desktop.windowSessionId)} {...(onDockLayout ? { onLayout: onDockLayout } : {})}
      onWidthChange={width => { if (project) act(project.profileId, { type: 'width', width }) }}
      panel={({ takeover }) => <>
        {tools.projects.map(entry => <ProjectToolsHost key={entry.profileId} project={entry} desktop={desktop} tools={tools}
          chatTab={entry.profileId === desktop.activeProfileId ? chatTab : null}
          visibleMain={main} shown={entry.profileId === desktop.activeProfileId && open} obscured={obscured} takeover={takeover} act={act}
          {...(reportError ? { reportError } : {})} />)}
      </>}>{children}</ProjectDock>
  </div>
}

function ProjectToolsHost({ project, desktop, tools, chatTab, visibleMain, shown, obscured, takeover, act, reportError }: Omit<Props, 'children' | 'open'> & { project: ProjectTools; visibleMain: DesktopState['tabs'][number] | null; shown: boolean; takeover: boolean }): JSX.Element {
  const action = (value: ToolsAction): void => act(project.profileId, value)
  const selected = chatTab?.active ? undefined : project.tabs.find(tab => tab.id === project.activeId)
  const profile = desktop.profiles.find(profile => profile.id === project.profileId)
  const strip = panelTabs(project)
  const sessions = desktop.tabs.filter(tab => tab.workspaceProfileId === project.profileId)
  // A Git view keeps its draft and running operation after its tab closes. Reuse
  // that view when its owner reopens Git, and carry the same view through promotion.
  const [gitViews, setGitViews] = useState<GitToolView[]>([])
  // The launcher keeps shared Git views mounted, but has no CLI of its own.
  const launcher = desktop.multipleDocuments && !desktop.windowSessionId
  const nextViews = reconcileGitViews(gitViews, project, launcher ? [] : sessions)
  if (nextViews !== gitViews) setGitViews(nextViews)
  const gitSession = launcher ? null : resolveToolPanelPromptTarget({
    projectProfileId: project.profileId,
    activeProfileId: desktop.activeProfileId,
    activeTabId: desktop.activeTabId,
    sessions,
    visibleMain,
    poppedOutTabIds: desktop.poppedOutTabIds,
    wslDistro: profile?.wsl?.name,
  })
  // Git can paste Linux diff text into the workspace's CLI. Other tools still require a host session.
  const prompt = profile?.wsl ? null : gitSession
  const promptTarget = gitSession ? { id: gitSession.id, title: gitSession.title, cwd: (profile?.wsl ? gitSession.wslWorktree?.path : gitSession.sessionCwd) ?? profile?.wsl?.root ?? profile?.path ?? null,
    manualOnly: !!profile?.wsl && !!gitSession.cli,
    taskBlocker: profile?.wsl ? 'Automatic tasks are unavailable for WSL sessions.'
      : sessionTaskBlocker({ cli: gitSession.cli, status: gitSession.status, preset: gitSession.sessionPermissionPreset, sideChat: gitSession.sideChat === true, remote: gitSession.remote }) } : null
  const terminalProject = useMemo(() => projectTerminal(project.profileId), [project.profileId])
  const [tabMenuOpen, setTabMenuOpen] = useState(false)
  useEffect(() => {
    terminalProject.store.setState({ activeTabId: project.activeId, broadcastMode: Boolean(project.broadcast) })
  }, [terminalProject, project.activeId, project.broadcast])
  // A page in its own window leaves the strip, as in Chrome; Return to panel in that window brings it back.
  const tabs = strip.filter(tab => !tab.detached).map(tab => ({ id: tab.id, label: (project.ownerId && !tab.ownerId ? 'Workspace · ' : '') + (tab.label || tab.title), color: tab.color, terminal: isTerminalKind(tab.kind),
    isLocal: tab.kind !== 'ssh', config: tab.terminal?.temporary ? tab.terminal : null, sessionId: tab.terminal?.temporary ? null : tab.terminal?.connectionId }))
  // Put the transient tab last so indexes for real tabs still match the docked strip.
  if (chatTab) tabs.push({ id: SESSION_CHAT_TOOL_ID, label: 'Chat', color: undefined, terminal: false, isLocal: true, config: null, sessionId: null })
  const closeTab = (id: string): void => {
    if (id === SESSION_CHAT_TOOL_ID) chatTab?.close()
    else action({ type: 'close', id })
  }
  const tabState = {
    tabs, activeTabId: chatTab?.active ? SESSION_CHAT_TOOL_ID : project.activeId, broadcastMode: Boolean(project.broadcast),
    setActiveTab: (id: string) => {
      if (id === SESSION_CHAT_TOOL_ID) chatTab?.select()
      else action({ type: 'select', id })
    },
    closeTab,
    updateTab: (id: string, patch: {label?: string; color?: string | null}) => { if (id !== SESSION_CHAT_TOOL_ID) action({ type: 'metadata', id, ...patch }) },
    reorderTabs: (from: number, to: number) => { const move = dockedReorder(strip, from, to); if (move) action({ type: 'reorder', ...move }) },
    toggleBroadcast: () => action({ type: 'broadcast', enabled: !project.broadcast }),
  }
  // Moving to the workspace also changes renderer in Multiple documents. Transfer the latest view before ownership changes.
  const moveTab = (tab: ToolTab, move: ToolsAction): void => {
    if (move.type === 'promote' && !project.documentPanel) { action(move); return }
    // A promoted tab has left this document. Its draft must not be reused like that of a closed tab.
    const leaving = move.type === 'promote' && tab.kind === 'git' ? nextViews.find(view => view.tabId === tab.id) : null
    const forget = leaving ? () => setGitViews(views => views.filter(view => view.key !== leaving.key)) : undefined
    void (tab.kind === 'git' ? flushGitDrafts(tab.id) : isTerminalKind(tab.kind) ? flushTerminalHandoff(tab.id) : Promise.resolve())
      .then(() => act(project.profileId, move, forget), error => reportError?.(errorMessage(error)))
  }
  const openInWindow = (tab: ToolTab, atCursor = false): void => moveTab(tab, { type: 'pop-out', id: tab.id, atCursor })
  const draggedTool = useRef<ToolTab | null>(null)
  useEffect(() => {
    const cancel = (event: KeyboardEvent): void => { if (event.key === 'Escape') draggedTool.current = null }
    window.addEventListener('keydown', cancel, true)
    return () => window.removeEventListener('keydown', cancel, true)
  }, [])
  const toolShortcut = (key: string): void => {
    if (key === 't') action({ type: 'add', kind: 'new' })
    else if (tabState.activeTabId) closeTab(tabState.activeTabId)
  }
  const root = useRef<HTMLElement>(null)
  const returnFolder = useRef<{ id: string; ownerId: string | undefined; selectionRevision: number | undefined } | null>(null)
  useEffect(() => {
    const request = returnFolder.current
    if (!request) return
    if (!shown || project.ownerId !== request.ownerId) { returnFolder.current = null; return }
    if (project.selectionRevision === request.selectionRevision) return
    returnFolder.current = null
    if (selected?.id === request.id) root.current?.querySelector<HTMLButtonElement>(`[data-tab-id="${CSS.escape(request.id)}"]`)?.focus()
  }, [shown, selected?.id, project.ownerId, project.selectionRevision])
  const backToFolder = (id: string): void => {
    returnFolder.current = { id, ownerId: project.ownerId, selectionRevision: project.selectionRevision }
    action({ type: 'select', id, expectedOwnerId: project.ownerId ?? null })
  }
  const shortcut = useRef(toolShortcut)
  shortcut.current = toolShortcut
  // The same keys as a menu accelerator: they act here only while the focus is in these tools.
  useEffect(() => window.copilotDesktop.onTabShortcutRequest((key) => {
    const focused = document.activeElement
    if (focused && root.current?.contains(focused) && tabShortcutOwner(focused) === 'tools') shortcut.current(key)
  }), [])
  return <aside ref={root} className="workspace-tools" aria-label="Workspace tools" hidden={!shown} onKeyDown={event => {
    // A text field here (the commit message, the browser's address) is still part of the tools: the key closes or opens a
    // tool tab, and must not fall through to the session shortcut on the window.
    if (tabShortcutOwner(event.target) === 'tools' && isShortcutModifier(event) && ['w', 't'].includes(event.key.toLowerCase())) {
      event.preventDefault(); event.stopPropagation()
      toolShortcut(event.key.toLowerCase())
    }
  }}>
    <div className="myterminal-embedded workspace-tabbar-host"
      onContextMenuCapture={event => {
        if (event.target instanceof Element && event.target.closest('.tool-tab')?.querySelector(`[data-tab-id="${SESSION_CHAT_TOOL_ID}"]`)) {
          event.preventDefault()
          event.stopPropagation()
        }
      }}
      onDragStartCapture={event => {
        const source = event.target instanceof Element ? event.target.closest('.tool-tab') : null
        const id = source?.querySelector<HTMLElement>('[data-tab-id]')?.dataset.tabId
        if (id === SESSION_CHAT_TOOL_ID) {
          event.preventDefault()
          event.stopPropagation()
          return
        }
        draggedTool.current = strip.find(tab => tab.id === id && !tab.detached && canOpenToolWindow(tab.kind)) ?? null
      }}
      onDropCapture={() => { draggedTool.current = null }}
      onDragEnd={event => {
        const tab = draggedTool.current
        draggedTool.current = null
        if (!tab || event.dataTransfer.dropEffect !== 'none' || (event.screenX === 0 && event.screenY === 0)) return
        const { left, right, top, bottom } = event.currentTarget.getBoundingClientRect()
        if (event.clientX >= left && event.clientX <= right && event.clientY >= top && event.clientY <= bottom) return
        openInWindow(tab, true)
      }}>
      <WorkspaceTabBar host={{ ...terminalProject, tabState, active: shown, onMenu: setTabMenuOpen,
        saveConnection: async (id: string) => { await window.copilotDesktop.toolsAction(project.profileId, { type: 'save-connection', id, expectedOwnerId: project.ownerId ?? null }); await terminalProject.load() },
        toolbar: <>{selected?.ownerId && selected.kind !== 'new' && <button type="button" title="Move this tab to the shared workspace" onClick={() => moveTab(selected, { type: 'promote', id: selected.id })}>Move to workspace</button>}
          {selected && !selected.detached && canOpenToolWindow(selected.kind) && <button type="button" aria-label={`Open ${selected.label || selected.title} in new window`} title="Open in new window" onClick={() => openInWindow(selected)}>↗</button>}
          <button type="button" aria-label="New tab" title="New tab" onClick={() => action({ type: 'add', kind: 'new' })}>+</button>
          <button type="button" aria-label="Hide tabs" title={takeover ? 'Hide tabs and return to CLI' : 'Hide tabs'} onClick={() => action({ type: 'visible', visible: false })}>▥</button></> }} />
    </div>
    {!selected && !chatTab?.active && <div className="tool-empty-panel" role="status">
      <p>No tabs</p>
      <button type="button" onClick={() => action({ type: 'add', kind: 'new' })}>New tab</button>
    </div>}
    {project.tabs.filter(tab => tab.kind === 'new').map(tab => <ToolLauncher key={tab.id} documentPanel={Boolean(project.documentPanel)} tabId={tab.id}
      profileId={project.profileId} folder={profile?.path ?? undefined} wsl={profile?.wsl?.name} general={Boolean(profile?.general)} recent={tools.recent ?? []}
      shown={shown && selected?.id === tab.id} action={action} />)}
    {selected?.kind === 'browser' && (!selected.resource || project.documentPanel) && <button type="button" onClick={() => action({ type: 'select', id: selected.id })}>Open browser page</button>}
    {project.tabs.filter(tab => tab.kind === 'browser' && tab.resource && !project.documentPanel).map(tab => <div key={tab.id} id={`tool-content-${tab.id}`} className="tool-browser-host" hidden={!shown || selected?.id !== tab.id} role="tabpanel">
      <BrowserPanel tabId={tab.resource!} sessionTitle={tab.title} independent promptTargetId={prompt?.id ?? null}
        active={shown && project.visible && selected?.id === tab.id} obscured={obscured || tabMenuOpen} dock={{
          openInWindow: () => action({ type: 'pop-out', id: tab.id }),
          settings: <details className="browser-settings"><summary>Browser settings</summary>
            <p>{tab.ownerId ? 'This browser tab belongs to its session.' : 'The active session can use this workspace tab.'}</p>
            <label>Local Overrides for this project <select aria-label="Project Local Overrides" value={project.overrides}
              onChange={event => action({ type: 'overrides', mode: event.target.value as 'shared' | 'private' })}>
              <option value="shared">Shared settings</option><option value="private">Private project settings</option>
            </select></label><p>Applies after all project browser tabs close and a browser is opened again.</p>
          </details>,
        }} />
    </div>)}
    {nextViews.map(view => {
      const owner = sessions.find(session => view.ownerId && session.browserProfileId === view.ownerId)
      const active = shown && view.tabId !== null && view.tabId === selected?.id
      return <div key={view.key} className="tool-git-host" hidden={!active} role="tabpanel" id={view.tabId ? `tool-content-${view.tabId}` : undefined}>
        <GitPanel embedded active={active} profileId={project.profileId} folder={profile?.wsl?.root ?? profile?.path ?? undefined} wsl={!!profile?.wsl} selectionKey={view.selectionKey} promptTarget={promptTarget} toolTabId={view.tabId ?? undefined}
          sessionWorktreePath={profile?.wsl ? owner?.wslWorktree?.path : owner?.worktree?.path ?? owner?.launchWorktreePath}
          worktreeSessions={sessions.flatMap(tab => {
            const path = profile?.wsl ? tab.wslWorktree?.path : tab.worktree?.path
            return path ? [{ path, title: tab.title }] : []
          })}
          onClose={() => { if (view.tabId) action({ type: 'close', id: view.tabId }) }} />
      </div>
    })}
    {project.tabs.filter(tab => tab.kind === 'file' && !tab.detached).map(tab => {
      const active = shown && selected?.id === tab.id
      const folder = active && strip.find(entry => entry.id === tab.originFolderId && entry.kind === 'folder' && !entry.detached)
      return <div key={tab.id} id={`tool-content-${tab.id}`} className="tool-file-host" hidden={!active} role="tabpanel">
        <FilePanel quoteTarget={prompt && prompt.id === desktop.activeTabId && !prompt.remote && !prompt.sideChat
          ? { id: prompt.id, processId: prompt.processId, lastSessionId: prompt.lastSessionId } : null}
          profileId={project.profileId} tab={tab} active={active} onClose={() => action({ type: 'close', id: tab.id })}
          {...(folder ? { onBackToFolder: () => backToFolder(folder.id) } : {})} />
      </div>
    })}
    {project.tabs.filter(tab => tab.kind === 'folder').map(tab => <WorkspaceFolderPanel key={`${tab.id}:${profile?.path ?? ''}`} profileId={project.profileId} tabId={tab.id}
      workspaceName={profile?.name ?? 'Workspace'} ownerId={project.ownerId} active={shown && selected?.id === tab.id} />)}
    {project.tabs.filter(tab => tab.kind === 'sessions').map(tab => <DesktopSessionsPanel key={tab.id} tabId={tab.id}
      desktop={desktop} active={shown && selected?.id === tab.id} />)}
    {project.tabs.filter(tab => isTerminalKind(tab.kind) && !tab.detached).map(tab => <div key={tab.id} id={`tool-content-${tab.id}`} className="tool-terminal-host" hidden={!shown || selected?.id !== tab.id} role="tabpanel">
      <ToolTerminalPanel profileId={project.profileId} tab={tab} active={shown && selected?.id === tab.id} promptTargetId={prompt?.id ?? null} />
    </div>)}
    {chatTab?.content}
  </aside>
}

function ToolLauncher({ documentPanel, tabId, profileId, folder, wsl, general, recent, shown, action }: {
  documentPanel: boolean; tabId: string; profileId: string; folder: string | undefined; wsl: string | undefined; general: boolean; recent: string[]; shown: boolean; action(value: ToolsAction): void
}): JSX.Element | null {
  const terminalProject = useMemo(() => projectTerminal(profileId), [profileId])
  const [distros, setDistros] = useState<string[]>([])
  const [address, setAddress] = useState('')
  const [connection, setConnection] = useState<'wsl' | 'ssh' | null>(null)
  useEffect(() => {
    if (!isWindows || !shown || connection !== 'wsl') return
    let canceled = false
    void terminalProject.api.wsl.getDistros().then((values: string[]) => { if (!canceled) setDistros(values) }).catch(() => { if (!canceled) setDistros([]) })
    return () => { canceled = true }
  }, [terminalProject, shown, connection])
  const [host, setHost] = useState(''), [username, setUsername] = useState(''), [port, setPort] = useState(''), [identityFile, setIdentityFile] = useState(''), [distro, setDistro] = useState('')
  if (!shown) return null
  const hasLocalFolder = !!wsl || Boolean(folder && (isWindows ? /^[A-Za-z]:[\\/]/.test(folder) : folder.startsWith('/')))
  return <div id={`tool-content-${tabId}`} role="tabpanel" className="tool-launcher">
    <h2>New tab</h2>
    <form onSubmit={event => { event.preventDefault(); action({ type: 'add', kind: 'browser', replaceId: tabId, ...(address.trim() ? { url: address.trim() } : {}) }); setAddress('') }}>
      <input aria-label="New browser URL" placeholder="localhost:3000 or example.com" value={address} onChange={event => setAddress(event.target.value)} />
      <button type="submit">Open browser</button>
    </form>
    <div className="tool-launcher-types">{TOOL_TYPES.filter(type => (!wsl || type.kind !== 'local') && (!documentPanel || type.kind !== 'sessions')).map(type => <button type="button" key={type.kind}
      disabled={(type.kind === 'git' && general) || (type.kind === 'folder' && !hasLocalFolder)}
      title={type.kind === 'git' && general ? 'Git requires a project folder' : type.kind === 'folder' && !hasLocalFolder ? 'Workspace Folder requires a local workspace folder' : type.description}
      onClick={() => {
        if (type.kind === 'ssh' || (type.kind === 'wsl' && !wsl)) setConnection(type.kind)
        else action({ type: 'add', kind: type.kind, replaceId: tabId })
      }}>
        <type.icon size={16} strokeWidth={1.5} aria-hidden="true" focusable="false" />
        <strong>{type.label}</strong>
        <span>{wsl && type.kind === 'wsl' ? 'Open a shell here in ' + wsl : wsl && type.kind === 'git' ? 'Linux changes, staging and commits' : type.description}</span>
      </button>)}</div>
    {connection === 'ssh' && <MyTerminalConnections profileId={profileId} connect={terminal => action({ type: 'add', kind: 'ssh', replaceId: tabId, terminal })} />}
    {connection && <form className="tool-connection-form" aria-label={connection === 'ssh' ? 'SSH connection' : 'WSL connection'} onSubmit={event => {
      event.preventDefault()
      action({ type: 'add', kind: connection, replaceId: tabId, terminal: connection === 'wsl' ? { ...(distro.trim() ? { distro: distro.trim() } : {}) }
        : { host: host.trim(), ...(username.trim() ? { username: username.trim() } : {}), ...(port ? { port: Number(port) } : {}), ...(identityFile.trim() ? { identityFile: identityFile.trim() } : {}) } })
    }}>
      <h3>{connection === 'ssh' ? 'OpenSSH (native)' : 'WSL terminal'}</h3>
      {connection === 'ssh' ? <>
        <label>Host or SSH config alias<input autoFocus required aria-label="SSH host" value={host} onChange={event => setHost(event.target.value)} placeholder="server.example.com" /></label>
        <label>User (optional)<input aria-label="SSH user" value={username} onChange={event => setUsername(event.target.value)} /></label>
        <label>Port (optional)<input aria-label="SSH port" type="number" min="1" max="65535" value={port} onChange={event => setPort(event.target.value)} /></label>
        <label>Identity file (optional)<input aria-label="SSH identity file" value={identityFile} onChange={event => setIdentityFile(event.target.value)} /></label>
        <p>Uses your SSH configuration and keys. Password and host verification prompts appear in the terminal.</p>
      </> : <label>Distribution (optional)<input autoFocus list={`wsl-distros-${profileId}`} aria-label="WSL distribution" placeholder="Default distribution" value={distro} onChange={event => setDistro(event.target.value)} /><datalist id={`wsl-distros-${profileId}`}>{distros.map(name => <option key={name} value={name} />)}</datalist></label>}
      <div><button type="submit">Connect</button><button type="button" onClick={() => setConnection(null)}>Cancel</button></div>
    </form>}
    {general && <p>Git is available in project workspaces.</p>}
    {recent.length > 0 && <div className="tool-recents"><h3>Recent pages</h3>{recent.slice(0, 8).map(url => <button key={url} type="button" title={url}
      onClick={() => action({ type: 'add', kind: 'browser', replaceId: tabId, url })}>{url}</button>)}</div>}
  </div>
}

interface GitToolView { key: string; tabId: string | null; ownerId: string | undefined; selectionKey: string }
function reconcileGitViews(previous: GitToolView[], project: ProjectTools, sessions: DesktopState['tabs']): GitToolView[] {
  // A Git tab in its own window is shown there: its view here goes entirely, and with it its subscription.
  const windowed = new Set(project.tabs.filter(tab => tab.kind === 'git' && tab.detached).map(tab => tab.id))
  const tabs = project.tabs.filter(tab => tab.kind === 'git' && !tab.detached)
  const views = previous.flatMap(view => {
    if (view.tabId !== null && windowed.has(view.tabId)) return []
    const tab = tabs.find(tab => tab.id === view.tabId)
    if (tab) return [view.ownerId === tab.ownerId ? view : { ...view, ownerId: tab.ownerId }]
    if (view.ownerId && !sessions.some(session => session.browserProfileId === view.ownerId)) return []
    return [view.tabId === null ? view : { ...view, tabId: null }]
  })
  for (const tab of tabs) {
    if (views.some(view => view.tabId === tab.id)) continue
    // A Git tab promoted from another renderer has its own selection key and saved draft.
    const closed = !tab.ownerId && tab.gitSelectionKey ? -1 : views.findIndex(view => view.tabId === null && view.ownerId === tab.ownerId)
    if (closed >= 0) views[closed] = { ...views[closed]!, tabId: tab.id, selectionKey: tab.gitSelectionKey ?? project.profileId }
    else views.push({ key: tab.id, tabId: tab.id, ownerId: tab.ownerId, selectionKey: tab.gitSelectionKey ?? project.profileId })
  }
  return views.length === previous.length && views.every((view, i) => view === previous[i]) ? previous : views
}
