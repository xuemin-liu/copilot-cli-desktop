import { useEffect, useMemo, useRef, useState } from 'react'
import { Bot, Container, FolderOpen, GitBranch, Globe, MessagesSquare, Server, SquareTerminal, type LucideIcon } from 'lucide-react'
import type { JSX, ReactNode } from 'react'
import type { DesktopState } from '../../main/types.js'
import { browserTestLabel } from '../../main/browser-test-activity.js'
import type { ProjectTools, ToolsAction, ToolsState, ToolTab, ToolTabKind } from '../../main/tool-tabs.js'
import { dockedReorder, isTerminalKind, panelTabs } from '../../main/tool-tabs.js'
import { visibleSessionTabs } from '../../main/session-tab-machine.js'
import { resolveToolPanelPromptTarget } from '../peek-state.js'
import { fixBlocker, sessionTaskBlocker } from '../../main/session-task.js'
import { ProjectDock } from './ProjectDock.js'
import { BrowserPanel } from './BrowserPanel.js'
import { GitPanel } from './GitPanel.js'
import { FilePanel } from './FilePanel.js'
import { wslKey } from '../../main/wsl-location.js'
import { WorkspaceFolderPanel } from './WorkspaceFolderPanel.js'
import { isShortcutModifier, isWindows } from '../platform.js'
import { isNewTabKey, tabShortcutOwner } from '../tab-shortcuts.js'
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

function workspaceToolTypes(wsl: string | undefined, windowsHome: string | undefined): typeof TOOL_TYPES {
  if (!wsl) return TOOL_TYPES
  return TOOL_TYPES.flatMap(type => {
    if (type.kind === 'local') return []
    if (type.kind === 'git') return [{ ...type, description: 'Linux changes, commits, sync and branches' }]
    if (type.kind !== 'wsl') return [type]
    const choices = [{ ...type, description: `Default shell in ${wsl} · Uses the Linux workspace or worktree` }]
    if (windowsHome) choices.push({ kind: 'local', icon: SquareTerminal, label: 'Windows PowerShell',
      description: `Starts in ${windowsHome}. The Linux folder stays in WSL. Broadcast goes only to Windows shells.` })
    return choices
  })
}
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
  const project = tools.projects.find(entry => entry.profileId === desktop.activeProfileId)
  // Do not pass peekTabId here: peeking a temporary reviewer must not resize the right-side panel or force ProjectDock
  // into full-window takeover mode. SessionWorkspace handles narrow widths with its compact switcher.
  const { main, side } = visibleSessionTabs({ tabs: desktop.tabs, activeTabId: desktop.activeTabId }, null, desktop.activeProfileId)
  return <div className="tool-panel-workspace">
    <ProjectDock open={open} width={project?.width ?? 420} twoTerminals={Boolean(side && !desktop.windowSessionId)} {...(onDockLayout ? { onLayout: onDockLayout } : {})}
      onWidthChange={width => { if (project) act(project.profileId, { type: 'width', width }) }}
      panel={({ takeover }) => <ToolsPanelShell activeProject={project} desktop={desktop} tools={tools} open={open}
        chatTab={chatTab} visibleMain={main} obscured={obscured} takeover={takeover} act={act}
        {...(reportError ? { reportError } : {})} />}>{children}</ProjectDock>
  </div>
}

function resolveProjectPrompt(project: ProjectTools, desktop: DesktopState, visibleMain: DesktopState['tabs'][number] | null) {
  const profile = desktop.profiles.find(entry => entry.id === project.profileId)
  const sessions = desktop.tabs.filter(tab => tab.workspaceProfileId === project.profileId)
  const launcher = desktop.multipleDocuments && !desktop.windowSessionId
  const gitSession = launcher ? null : resolveToolPanelPromptTarget({
    projectProfileId: project.profileId,
    activeProfileId: desktop.activeProfileId,
    activeTabId: desktop.activeTabId,
    sessions,
    visibleMain,
    poppedOutTabIds: desktop.poppedOutTabIds,
    wslDistro: profile?.wsl?.name,
  })
  // Terminals still require a host session. Files can quote into the active Linux session.
  const prompt = profile?.wsl ? null : gitSession
  const browserPrompt = { promptTargetId: gitSession?.id ?? null, promptWsl: !!profile?.wsl, promptAntigravity: gitSession?.cli === 'antigravity' }
  const promptTarget = gitSession ? { id: gitSession.id, title: gitSession.title, cwd: (profile?.wsl ? gitSession.wslWorktree?.path : gitSession.sessionCwd) ?? profile?.wsl?.root ?? profile?.path ?? null,
    manualOnly: !!profile?.wsl && !!gitSession.cli,
    canSendLine: !gitSession.sideChat && !gitSession.remote && gitSession.status === 'running',
    gitNotesReady: Boolean(gitSession.gitNotesReady),
    gitNotesPaste: !!gitSession.cli,
    gitNotesRefused: !!profile?.wsl && gitSession.terminalShellOnly === true,
    questionUnavailable: gitSession.remote || gitSession.sideChat ? 'Switch to a session on this computer or in WSL to ask inline.' : undefined,
    fixUnavailable: fixBlocker(gitSession),
    taskBlocker: sessionTaskBlocker({ cli: gitSession.cli, status: gitSession.status, preset: gitSession.sessionPermissionPreset, sideChat: gitSession.sideChat === true, remote: gitSession.remote }) } : null
  return { profile, sessions, launcher, prompt, filePrompt: gitSession, browserPrompt, promptTarget }
}

function ToolsPanelShell({ activeProject, desktop, tools, open, chatTab, visibleMain, obscured, takeover, act, reportError }: Omit<Props, 'children'> & {
  activeProject: ProjectTools | undefined; visibleMain: DesktopState['tabs'][number] | null; takeover: boolean
}): JSX.Element {
  const root = useRef<HTMLElement>(null)
  const [tabMenuOpen, setTabMenuOpen] = useState(false)
  const [promoteConfirm, setPromoteConfirm] = useState<{ profileId: string; tabId: string; label: string } | null>(null)
  const forgetGitViews = useRef(new Map<string, (tabId: string) => (() => void) | undefined>())
  const allowGlobal = Boolean(activeProject && !desktop.windowSessionId && !activeProject.documentPanel)
  const globalTabs = allowGlobal ? tools.global.tabs : []
  const strip = activeProject ? panelTabs(activeProject, globalTabs) : []
  const selected = !activeProject || chatTab?.active ? undefined : strip.find(tab => tab.id === activeProject.activeId)
  const shown = Boolean(activeProject && open)
  const activePrompt = activeProject ? resolveProjectPrompt(activeProject, desktop, visibleMain).browserPrompt : { promptTargetId: null }
  const terminalProject = useMemo(() => projectTerminal(activeProject?.profileId ?? ''), [activeProject?.profileId])
  useEffect(() => {
    if (!activeProject) return
    terminalProject.store.setState({ activeTabId: activeProject.activeId, broadcastMode: Boolean(activeProject.broadcast) })
  }, [terminalProject, activeProject?.activeId, activeProject?.broadcast])
  useEffect(() => { setTabMenuOpen(false); setPromoteConfirm(null) }, [desktop.activeProfileId, open])
  useEffect(() => {
    if (promoteConfirm && (promoteConfirm.profileId !== activeProject?.profileId || promoteConfirm.tabId !== selected?.id)) {
      setPromoteConfirm(null)
    }
  }, [promoteConfirm, activeProject?.profileId, selected?.id])

  const action = (value: ToolsAction): void => { if (activeProject) act(activeProject.profileId, value) }
  // A page in its own window leaves the strip, as in Chrome; Return to panel in that window brings it back.
  const tabs = strip.filter(tab => !tab.detached).map(tab => {
    const label = (tab.global ? 'All · ' : activeProject?.ownerId && !tab.ownerId ? 'Workspace · ' : '') + (tab.label || tab.title)
    // Keep the same space for the Browser icon so starting a test never adds a scrollbar.
    // Resolve renames by the verified caller's ID even when another session is in front.
    const test = tab.browserTest
    const badge = tab.kind === 'browser' ? {
      title: test ? `${label} — ${browserTestLabel(desktop.tabs.find(session => session.id === test.sessionId)?.title)}` : undefined,
      icon: test ? <Bot className="browser-tab-icon browser-test-badge" size={16} aria-hidden="true" />
        : <Globe className="browser-tab-icon" size={16} aria-hidden="true" />,
    } : undefined
    return {
      id: tab.id, label, badge, color: tab.color, terminal: isTerminalKind(tab.kind),
      isLocal: tab.kind !== 'ssh', config: tab.terminal?.temporary ? tab.terminal : null, sessionId: tab.terminal?.temporary ? null : tab.terminal?.connectionId,
    }
  })
  // Put the transient tab last so indexes for real tabs still match the docked strip.
  if (chatTab) tabs.push({ id: SESSION_CHAT_TOOL_ID, label: 'Chat', badge: undefined, color: undefined, terminal: false, isLocal: true, config: null, sessionId: null })
  const closeTab = (id: string): void => {
    if (id === SESSION_CHAT_TOOL_ID) chatTab?.close()
    else action({ type: 'close', id })
  }
  const tabState = {
    tabs, activeTabId: chatTab?.active ? SESSION_CHAT_TOOL_ID : (activeProject?.activeId ?? null), broadcastMode: Boolean(activeProject?.broadcast),
    setActiveTab: (id: string) => {
      if (id === SESSION_CHAT_TOOL_ID) chatTab?.select()
      else action({ type: 'select', id })
    },
    closeTab,
    updateTab: (id: string, patch: {label?: string; color?: string | null}) => { if (id !== SESSION_CHAT_TOOL_ID) action({ type: 'metadata', id, ...patch }) },
    reorderTabs: (from: number, to: number) => { const move = dockedReorder(strip, from, to); if (move) action({ type: 'reorder', ...move }) },
    toggleBroadcast: () => action({ type: 'broadcast', enabled: !activeProject?.broadcast }),
  }
  // Moving to the workspace also changes renderer in Multiple documents. Transfer the latest view before ownership changes.
  const moveTab = (tab: ToolTab, move: ToolsAction): void => {
    if (!activeProject) return
    if (move.type === 'promote' && !activeProject.documentPanel) { action(move); return }
    const forget = move.type === 'promote' && tab.kind === 'git' ? forgetGitViews.current.get(activeProject.profileId)?.(tab.id) : undefined
    void (tab.kind === 'git' ? flushGitDrafts(tab.id) : isTerminalKind(tab.kind) ? flushTerminalHandoff(tab.id) : Promise.resolve())
      .then(() => act(activeProject.profileId, move, forget), error => reportError?.(errorMessage(error)))
  }
  const openInWindow = (tab: ToolTab, atCursor = false): void => moveTab(tab, { type: 'pop-out', id: tab.id, atCursor })
  const requestPromoteGlobal = (tab: ToolTab): void => {
    if (!activeProject) return
    const liveLoaded = Boolean(tab.resource && tab.url && tab.url !== 'about:blank')
    if (!liveLoaded) {
      action({ type: 'promote-global', id: tab.id })
      return
    }
    setPromoteConfirm({ profileId: activeProject.profileId, tabId: tab.id, label: tab.label || tab.title })
  }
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
  const shortcut = useRef(toolShortcut)
  shortcut.current = toolShortcut
  // The same keys as a menu accelerator: they act here only while the focus is in these tools.
  useEffect(() => window.copilotDesktop.onTabShortcutRequest((key) => {
    const focused = document.activeElement
    if (focused && root.current?.contains(focused) && tabShortcutOwner(focused) === 'tools') shortcut.current(key)
  }), [])

  const browserObscured = obscured || tabMenuOpen || Boolean(promoteConfirm)
  return <aside ref={root} className="workspace-tools" aria-label="Workspace tools" hidden={!shown} onKeyDown={event => {
    // A text field here (the commit message, the browser's address) is still part of the tools: the key closes or opens a
    // tool tab, and must not fall through to the session shortcut on the window.
    if (tabShortcutOwner(event.target) === 'tools' && isShortcutModifier(event) && (event.key.toLowerCase() === 'w' || isNewTabKey(event))) {
      event.preventDefault(); event.stopPropagation()
      toolShortcut(event.key.toLowerCase())
    }
  }}>
    {activeProject && <div className="myterminal-embedded workspace-tabbar-host"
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
      <WorkspaceTabBar key={activeProject.profileId} host={{ ...terminalProject, tabState, active: shown, onMenu: setTabMenuOpen,
        saveConnection: async (id: string) => { await window.copilotDesktop.toolsAction(activeProject.profileId, { type: 'save-connection', id, expectedOwnerId: activeProject.ownerId ?? null }); await terminalProject.load() },
        toolbar: <>{selected?.ownerId && selected.kind !== 'new' && <button type="button" title="Move this tab to the shared workspace" onClick={() => moveTab(selected, { type: 'promote', id: selected.id })}>Move to workspace</button>}
          {allowGlobal && selected?.kind === 'browser' && !selected.global && !selected.detached && <button type="button" aria-label="Move to all workspaces" title="Make this browser tab available in all workspaces" onClick={() => requestPromoteGlobal(selected)}>All workspaces</button>}
          {selected && !selected.detached && canOpenToolWindow(selected.kind) && <button type="button" aria-label={`Open ${selected.label || selected.title} in new window`} title="Open in new window" onClick={() => openInWindow(selected)}>↗</button>}
          <button type="button" aria-label="New tab" title="New tab" onClick={() => action({ type: 'add', kind: 'new' })}>+</button>
          <button type="button" aria-label="Hide tabs" title={takeover ? 'Hide tabs and return to CLI' : 'Hide tabs'} onClick={() => action({ type: 'visible', visible: false })}>▥</button></> }} />
    </div>}
    {promoteConfirm && <div className="browser-dialog" role="alertdialog" aria-label="Move browser tab to all workspaces">
      <p><strong>Move “{promoteConfirm.label}” to all workspaces?</strong> This page will reload in the all-workspaces browser profile. Unsaved page state and console/network history will reset, separate-profile sites may require signing in once, and the active CLI session in any workspace can access it while in front.</p>
      <div>
        <button type="button" autoFocus onClick={() => {
          const target = promoteConfirm
          setPromoteConfirm(null)
          act(target.profileId, { type: 'promote-global', id: target.tabId })
        }}>Move and reload</button>
        <button type="button" onClick={() => setPromoteConfirm(null)}>Cancel</button>
      </div>
    </div>}
    {activeProject && !selected && !chatTab?.active && <div className="tool-empty-panel" role="status">
      <p>No tabs</p>
      <button type="button" onClick={() => action({ type: 'add', kind: 'new' })}>New tab</button>
    </div>}
    {activeProject && selected?.global && selected.kind === 'browser' && !selected.resource && <button type="button" onClick={() => action({ type: 'select', id: selected.id })}>Open browser page</button>}
    {!desktop.windowSessionId && !activeProject?.documentPanel && tools.global.tabs.filter(tab => tab.kind === 'browser' && tab.resource).map(tab => <div key={tab.id} id={`tool-content-${tab.id}`} className="tool-browser-host" hidden={!shown || Boolean(chatTab?.active) || selected?.id !== tab.id} role="tabpanel">
      <BrowserPanel tabId={tab.resource!} sessionTitle={tab.title} independent {...activePrompt}
        active={shown && Boolean(activeProject?.visible) && !chatTab?.active && selected?.id === tab.id} obscured={browserObscured} dock={{
          openInWindow: () => action({ type: 'pop-out', id: tab.id }),
          settings: <details className="browser-settings"><summary>Browser settings</summary>
            <p>This browser tab is available in all workspaces. The active foreground session in any workspace can use it.</p>
            <label>Local Overrides for all-workspaces browser <select aria-label="All-workspaces Local Overrides" value={tools.global.overrides}
              onChange={event => action({ type: 'global-overrides', mode: event.target.value as 'shared' | 'private' })}>
              <option value="shared">Shared settings</option><option value="private">Private all-workspaces settings</option>
            </select></label><p>Applies after all-workspaces browser tabs close and a browser is opened again.</p>
          </details>,
        }} />
    </div>)}
    {tools.projects.map(entry => <ProjectToolsContent key={entry.profileId} project={entry} desktop={desktop} tools={tools}
      chatActive={entry.profileId === desktop.activeProfileId && Boolean(chatTab?.active)}
      visibleMain={visibleMain} shown={entry.profileId === desktop.activeProfileId && open} obscured={browserObscured}
      rootRef={root} registerForgetGitView={forget => {
        if (forget) forgetGitViews.current.set(entry.profileId, forget)
        else forgetGitViews.current.delete(entry.profileId)
      }} act={act} />)}
    {chatTab?.content}
  </aside>
}

function ProjectToolsContent({ project, desktop, tools, chatActive, visibleMain, shown, obscured, rootRef, registerForgetGitView, act }: {
  project: ProjectTools; desktop: DesktopState; tools: ToolsState; chatActive: boolean
  visibleMain: DesktopState['tabs'][number] | null; shown: boolean; obscured: boolean
  rootRef: React.RefObject<HTMLElement | null>; registerForgetGitView(forget: ((tabId: string) => (() => void) | undefined) | null): void
  act(profileId: string, action: ToolsAction, applied?: () => void): void
}): JSX.Element {
  const action = (value: ToolsAction): void => act(project.profileId, value)
  const selected = chatActive ? undefined : project.tabs.find(tab => tab.id === project.activeId)
  const strip = panelTabs(project, project.documentPanel || desktop.windowSessionId ? [] : tools.global.tabs)
  const { profile, sessions, launcher, prompt, filePrompt, browserPrompt, promptTarget } = resolveProjectPrompt(project, desktop, visibleMain)
  const folderOwner = sessions.find(session => (session.browserProfileId ?? session.id) === project.ownerId)
  const worktree = profile?.wsl && folderOwner?.wslWorktree
  const folderRoot = profile?.wsl && wslKey({ ...profile.wsl, root: worktree?.path ?? profile.wsl.root })
  // A Git view keeps its draft and running operation after its tab closes. Reuse
  // that view when its owner reopens Git, and carry the same view through promotion.
  const [gitViews, setGitViews] = useState<GitToolView[]>([])
  const nextViews = reconcileGitViews(gitViews, project, launcher ? [] : sessions)
  if (nextViews !== gitViews) setGitViews(nextViews)
  registerForgetGitView((tabId: string) => {
    const leaving = nextViews.find(view => view.tabId === tabId)
    return leaving ? () => setGitViews(views => views.filter(view => view.key !== leaving.key)) : undefined
  })
  useEffect(() => () => registerForgetGitView(null), [])
  const returnFolder = useRef<{ id: string; ownerId: string | undefined; selectionRevision: number | undefined } | null>(null)
  useEffect(() => {
    const request = returnFolder.current
    if (!request) return
    if (!shown || project.ownerId !== request.ownerId) { returnFolder.current = null; return }
    if (project.selectionRevision === request.selectionRevision) return
    returnFolder.current = null
    if (selected?.id === request.id) rootRef.current?.querySelector<HTMLButtonElement>(`[data-tab-id="${CSS.escape(request.id)}"]`)?.focus()
  }, [shown, selected?.id, project.ownerId, project.selectionRevision, rootRef])
  const backToFolder = (id: string): void => {
    returnFolder.current = { id, ownerId: project.ownerId, selectionRevision: project.selectionRevision }
    action({ type: 'select', id, expectedOwnerId: project.ownerId ?? null })
  }
  return <div className="project-tools-content" hidden={!shown}>
    {project.tabs.filter(tab => tab.kind === 'new').map(tab => <ToolLauncher key={tab.id} documentPanel={Boolean(project.documentPanel)} tabId={tab.id}
      profileId={project.profileId} folder={profile?.path ?? undefined} wsl={profile?.wsl?.name} windowsHome={tools.windowsHome} general={Boolean(profile?.general)} recent={tools.recent ?? []}
      shown={shown && selected?.id === tab.id} action={action} />)}
    {shown && selected?.kind === 'browser' && !selected.resource && <button type="button" onClick={() => action({ type: 'select', id: selected.id })}>Open browser page</button>}
    {project.tabs.filter(tab => tab.kind === 'browser' && tab.resource).map(tab => <div key={tab.id} id={`tool-content-${tab.id}`} className="tool-browser-host" hidden={!shown || selected?.id !== tab.id} role="tabpanel">
      <BrowserPanel tabId={tab.resource!} sessionTitle={tab.title} independent {...browserPrompt}
        active={shown && project.visible && selected?.id === tab.id} obscured={obscured} dock={{
          openInWindow: () => action({ type: 'pop-out', id: tab.id }),
          settings: <details className="browser-settings"><summary>Browser settings</summary>
            <p>{tab.ownerId ? 'This browser tab belongs to its session.' : 'The active session can use this workspace tab.'}</p>
            {project.documentPanel
              ? <p>Change project Local Overrides from the main window.</p>
              : <><label>Local Overrides for this project <select aria-label="Project Local Overrides" value={project.overrides}
                onChange={event => action({ type: 'overrides', mode: event.target.value as 'shared' | 'private' })}>
                <option value="shared">Shared settings</option><option value="private">Private project settings</option>
              </select></label><p>Applies after all project browser tabs close and a browser is opened again.</p></>}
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
        <FilePanel quoteTarget={filePrompt && filePrompt.id === desktop.activeTabId && !filePrompt.remote && !filePrompt.sideChat
          && (!profile?.wsl || tab.file?.root === folderRoot)
          ? { id: filePrompt.id, processId: filePrompt.processId, lastSessionId: filePrompt.lastSessionId } : null}
          profileId={project.profileId} tab={tab} active={active} onClose={() => action({ type: 'close', id: tab.id })}
          {...(folder ? { onBackToFolder: () => backToFolder(folder.id) } : {})} />
      </div>
    })}
    {project.tabs.filter(tab => tab.kind === 'folder').map(tab => <WorkspaceFolderPanel key={`${tab.id}:${folderRoot ?? profile?.path ?? ''}`} profileId={project.profileId} tabId={tab.id}
      expectedRoot={folderRoot} workspaceName={worktree?.path ?? profile?.wsl?.root ?? profile?.name ?? 'Workspace'}
      ownerId={project.ownerId} active={shown && selected?.id === tab.id} />)}
    {project.tabs.filter(tab => tab.kind === 'sessions').map(tab => <DesktopSessionsPanel key={tab.id} tabId={tab.id}
      desktop={desktop} active={shown && selected?.id === tab.id} />)}
    {project.tabs.filter(tab => isTerminalKind(tab.kind) && !tab.detached).map(tab => <div key={tab.id} id={`tool-content-${tab.id}`} className="tool-terminal-host" hidden={!shown || selected?.id !== tab.id} role="tabpanel">
      <ToolTerminalPanel profileId={project.profileId} tab={tab} active={shown && selected?.id === tab.id} promptTargetId={prompt?.id ?? null} />
    </div>)}
  </div>
}

function ToolLauncher({ documentPanel, tabId, profileId, folder, wsl, windowsHome, general, recent, shown, action }: {
  documentPanel: boolean; tabId: string; profileId: string; folder: string | undefined; wsl: string | undefined; windowsHome: string | undefined
  general: boolean; recent: string[]; shown: boolean; action(value: ToolsAction): void
}): JSX.Element | null {
  const terminalProject = useMemo(() => projectTerminal(profileId), [profileId])
  const [distros, setDistros] = useState<string[]>([])
  const [address, setAddress] = useState('')
  const [globalBrowser, setGlobalBrowser] = useState(false)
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
  const browserScope = !documentPanel && globalBrowser ? { scope: 'global' as const } : {}
  return <div id={`tool-content-${tabId}`} role="tabpanel" className="tool-launcher">
    <h2>New tab</h2>
    <form onSubmit={event => { event.preventDefault(); action({ type: 'add', kind: 'browser', replaceId: tabId, ...browserScope, ...(address.trim() ? { url: address.trim() } : {}) }); setAddress('') }}>
      <input aria-label="New browser URL" placeholder="localhost:3000 or example.com" value={address} onChange={event => setAddress(event.target.value)} />
      <button type="submit">Open browser</button>
    </form>
    {!documentPanel && <label className="tool-launcher-global">
      <input type="checkbox" checked={globalBrowser} onChange={event => setGlobalBrowser(event.target.checked)} />
      Available in all workspaces
    </label>}
    <div className="tool-launcher-types">{workspaceToolTypes(wsl, windowsHome).filter(type => !documentPanel || type.kind !== 'sessions').map(type => <button type="button" key={type.kind}
      disabled={(type.kind === 'git' && general) || (type.kind === 'folder' && !hasLocalFolder)}
      title={type.kind === 'git' && general ? 'Git requires a project folder' : type.kind === 'folder' && !hasLocalFolder ? 'Workspace Folder requires a local workspace folder' : type.description}
      onClick={() => {
        if (type.kind === 'ssh' || (type.kind === 'wsl' && !wsl)) setConnection(type.kind)
        else if (type.kind === 'local' && wsl) action({ type: 'add', kind: 'local', replaceId: tabId, windowsShell: true })
        else action({ type: 'add', kind: type.kind, replaceId: tabId, ...(type.kind === 'browser' ? browserScope : {}) })
      }}>
        <type.icon size={16} strokeWidth={1.5} aria-hidden="true" focusable="false" />
        <strong>{type.label}</strong>
        <span>{type.description}</span>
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
      onClick={() => action({ type: 'add', kind: 'browser', replaceId: tabId, ...browserScope, url })}>{url}</button>)}</div>}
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
