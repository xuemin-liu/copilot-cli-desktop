import { workspaceLabel } from '../../main/wsl-location.js'
import { ProjectSchedules } from './ProjectSchedules.js'
import { sessionStatus } from './SessionStatus.js'
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { JSX, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode, RefObject } from 'react'
import type { DesktopSessionTab, SessionLifecycleStatus, WorkspaceProfile } from '../../main/types.js'
import type { MeetingView } from '../../main/meeting.js'
import { PERMISSION_PRESET_INFO } from '../../main/permission-presets.js'
import { describeSessionPermission, SESSION_PERMISSION_MODE_INFO } from '../../main/permission-modes.js'
import { isCliVersionChanged, isCopilotVersionOutdated } from '../../main/copilot-version.js'
import { sessionCliLabel, type OtherCli, type SessionCli } from '../../main/session-cli.js'
import { CLI_QUOTA_WARN_PERCENT, applyTabQuotaDiagnostic, evaluateCliQuotaSeverity, formatQuotaReset, usesHostCliQuota, type CliQuotasState } from '../../main/cli-quota-types.js'
import { formatActivityLabel, formatElapsed } from '../../main/activity-label.js'
import { SessionQuotaDetails } from './SessionQuotaDetails.js'
import { RemoveIcon, WorkspaceChevronIcon } from './Icons.js'
import { workflowAttention } from '../../main/workflow-attention.js'
import { NeedsYou } from './NeedsYou.js'
import { WorkflowTasks } from './WorkflowTasks.js'
import { WorkflowAutomations } from './WorkflowAutomations.js'
import { DeliveryQueue } from './WorkflowDeliveries.js'
import type { WorkflowDelivery } from '../../main/workflow-deliveries.js'
import type { WorkflowTask } from '../../main/workflow-types.js'
import { sessionCloseButtonTitle, shouldSkipCloseConfirm, type SessionCloseOptions } from '../session-close-confirm.js'
import type { ItemMenuEntry } from '../../main/native-item-menu.js'
import { errorMessage } from '../errors.js'
import { isMac, isWindows } from '../platform.js'
import { matchesSessionId, sessionActions, sessionMenu, workspaceActions, workspaceMenu, type Available, type DesktopPlatform, type SessionAction, type WorkspaceAction } from '../sidebar-menus.js'

const PLATFORM: DesktopPlatform = isMac ? 'mac' : isWindows ? 'windows' : 'other'

/** Statuses of a tab with a process, which keeps the version it started with until it is restarted. */
const LIVE_STATUSES: ReadonlySet<SessionLifecycleStatus> = new Set(['starting', 'running', 'approval-needed', 'stopping'])

function readSidebarPreference(key: string): string | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage.getItem(key)
  } catch {
    return null
  }
}

function writeSidebarPreference(key: string, value: string): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(key, value)
  } catch {
    // A locked-down renderer can refuse storage; the in-memory choice still works.
  }
}

// A flyout closes on a pointer or focus outside it and its button, on Escape (focus returns
// to the button), and on resize, since its position was measured for the old window.
function useFlyoutDismiss(open: boolean, popover: RefObject<HTMLElement | null>, button: RefObject<HTMLElement | null>, close: () => void): void {
  useEffect(() => {
    if (!open) return
    const inside = (node: EventTarget | null): boolean => node instanceof Node && (popover.current?.contains(node) === true || button.current?.contains(node) === true)
    const outside = (event: PointerEvent): void => {
      if (event.target instanceof Node && !inside(event.target)) close()
    }
    const focusOutside = (event: FocusEvent): void => {
      if (inside(event.target) && !inside(event.relatedTarget)) close()
    }
    const escape = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return
      event.preventDefault()
      event.stopPropagation()
      close()
      button.current?.focus()
    }
    document.addEventListener('pointerdown', outside, true)
    document.addEventListener('focusout', focusOutside, true)
    document.addEventListener('keydown', escape, true)
    window.addEventListener('resize', close)
    return () => {
      document.removeEventListener('pointerdown', outside, true)
      document.removeEventListener('focusout', focusOutside, true)
      document.removeEventListener('keydown', escape, true)
      window.removeEventListener('resize', close)
    }
  }, [open, popover, button, close])
}

/** Copying an ID from a menu should not take the keyboard away from the terminal. */
function keepFocusOnRightClick(event: ReactMouseEvent): void {
  if (event.button === 2) event.preventDefault()
}

interface HeaderAction {
  label: string
  icon: string
  title?: string
  disabled?: boolean
  run: () => void
}

export interface SidebarProps {
  workflowAutomation?: import('../../main/types.js').DesktopState['workflowAutomation']
  workflowAutomaticPaused?:boolean
  projectSchedules?: import('../../main/types.js').DesktopState['projectSchedules']
  projectScheduleError?: string | null
  workflowPausedProjects?:string[]
  workflowAutomationError?:string|null
  workflowFollowupDefaults?: readonly import('../../main/workflow-followups.js').FollowupDefault[]
  workflowFollowups?: readonly import('../../main/workflow-followups.js').FollowupGrant[]
  workflowPrPosts?: readonly import('../../main/types.js').PrPostView[]
  workflowPrPostsError?: string | null
  /** Keep going loops and scheduled prompts that may need the person (Needs you). */
  keepGoing?: readonly import('../../main/keep-going.js').KeepGoingView[]
  schedules?: readonly import('../../main/workflow-schedules.js').ScheduleView[]
  workflowFollowupError?: string | null
  workflowDeliveries?: readonly WorkflowDelivery[]
  workflowDeliveryError?: string | null
  taskWarnings?: import('../../main/types.js').DesktopState['taskWarnings']
  workflowTasks?: readonly WorkflowTask[]
  tieredReviewDefault?: import('../../main/types.js').DesktopState['tieredReviewDefault']
  tieredReviews?: import('../../main/types.js').DesktopState['tieredReviews']
  workflowError?: string | null
  workflowNotice?: string | null
  profiles: WorkspaceProfile[]
  tabs: DesktopSessionTab[]
  /** Open meetings show a chip on each session taking part. */
  meetings?: readonly MeetingView[]
  installedCliVersion: string | null
  /** The version each other CLI would launch with now, as last checked; a CLI not checked or not found is absent. */
  installedOtherCliVersions?: Partial<Record<OtherCli, string | null>>
  activeProfileId: string | null
  activeTabId: string | null
  peekTabId?: string | null
  cliQuotas?: CliQuotasState
  onRefreshCliQuota?: (cli: SessionCli, guid?: string) => void
  canOpenTab: boolean
  canOpenWslTab?: boolean
  canFanOutWsl?: boolean
  collapsed: boolean
  sessionNavigation?: ReactNode
  onProjectsOpenChange?: (open: boolean) => void
  onToggleCollapsed: () => void
  onSelectWorkspace: () => void
  onActivateProfile: (profileId: string) => void
  onRemoveProfile: (profile: WorkspaceProfile) => void
  onActivateTab: (tabId: string) => void
  onPopOutTab?: (tabId: string) => void
  onRenameTab: (tabId: string, currentTitle: string) => void
  onCloseTab: (tabId: string, options?: SessionCloseOptions) => void
  onRestartTab: (tabId: string) => void
  onUnloadTab: (tabId: string) => void
  onSwitchAgent?: (tabId: string) => void
  onShowLog?: (tabId: string) => void
  /** A right-click menu or one of its own actions (copy, reveal) failed. */
  onMenuError?: (message: string) => void
  onCreateTab: (profileId: string) => void
  onCreateTabWithAttachments: () => void
  onFanOut: () => void
  onResumePicker: () => void
  onOpenRecent?: (opener: HTMLElement | null) => void
  onOpenHistory: () => void
  onReopenSession?: () => void
  onConnectRemote: () => void
  onOpenSettings: () => void
}

export function Sidebar({
  projectSchedules = [], projectScheduleError = null,
  workflowAutomation={rules:[],previews:[]},workflowAutomaticPaused=false,workflowPausedProjects=[],workflowAutomationError,
  workflowFollowups=[],workflowPrPosts=[],workflowPrPostsError=null,workflowFollowupDefaults=[],workflowFollowupError,keepGoing=[],schedules=[],
  workflowDeliveries = [], workflowDeliveryError,
  taskWarnings = [], workflowTasks = [], workflowError, workflowNotice,
  tieredReviewDefault, tieredReviews = [],
  profiles,
  tabs,
  meetings = [],
  installedCliVersion,
  installedOtherCliVersions = {},
  activeProfileId,
  activeTabId,
  peekTabId = null,
  cliQuotas,
  onRefreshCliQuota,
  canOpenTab,
  canOpenWslTab = canOpenTab,
  canFanOutWsl = canOpenWslTab,
  collapsed,
  sessionNavigation,
  onProjectsOpenChange,
  onToggleCollapsed,
  onSelectWorkspace,
  onActivateProfile,
  onRemoveProfile,
  onActivateTab,
  onPopOutTab,
  onRenameTab,
  onCloseTab,
  onRestartTab,
  onUnloadTab,
  onSwitchAgent,
  onShowLog,
  onMenuError,
  onCreateTab,
  onCreateTabWithAttachments,
  onFanOut,
  onResumePicker,
  onOpenRecent,
  onOpenHistory,
  onReopenSession,
  onConnectRemote,
  onOpenSettings,
}: SidebarProps): JSX.Element {
  const [searchOpen, setSearchOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [projectsOpen, setProjectsOpen] = useState(false)
  const projectsId = useId()
  const projectsPopover = useRef<HTMLDivElement>(null)
  const projectsButton = useRef<HTMLButtonElement>(null)
  const dismissProjects = useCallback(() => setProjectsOpen(false), [])
  const [moreOpen, setMoreOpen] = useState(false)
  const [moreCovers, setMoreCovers] = useState(false)
  const moreId = useId()
  const moreMenu = useRef<HTMLDivElement>(null)
  const moreButton = useRef<HTMLButtonElement>(null)
  const dismissMore = useCallback(() => setMoreOpen(false), [])
  const [openActionsTabId, setOpenActionsTabId] = useState<string | null>(null)
  const actionsPopover = useRef<HTMLDivElement>(null)
  const actionsToggleButtons = useRef(new Map<string, HTMLButtonElement | null>())
  const activeActionsButton = useRef<HTMLButtonElement | null>(null)
  const dismissActions = useCallback(() => setOpenActionsTabId(null), [])
  const [groupMode, setGroupMode] = useState<'workspace' | 'list'>(() => readSidebarPreference('sidebar-group-mode') === 'list' ? 'list' : 'workspace')
  const [orderMode, setOrderMode] = useState<'manual' | 'last-updated'>(() => readSidebarPreference('sidebar-order-mode') === 'last-updated' ? 'last-updated' : 'manual')
  const [collapsedWorkspaceIds, setCollapsedWorkspaceIds] = useState<ReadonlySet<string>>(() => new Set())
  const workspaceSessionsId = useId()
  const normalizedQuery = query.trim().toLowerCase()
  useEffect(() => {
    setCollapsedWorkspaceIds((current) => {
      if (current.size === 0) return current
      const workspacesWithTabs = new Set(tabs.map((tab) => tab.workspaceProfileId))
      const remaining = new Set(profiles.map((profile) => profile.id).filter((id) => current.has(id) && workspacesWithTabs.has(id)))
      return remaining.size === current.size ? current : remaining
    })
  }, [profiles, tabs])
  // The View menu owns these choices now; keep it checked and apply what it picks.
  useEffect(() => {
    void window.copilotDesktop.reportSidebarView({ group: groupMode, order: orderMode }).catch(() => {})
  }, [groupMode, orderMode])
  useEffect(() => window.copilotDesktop.onSidebarViewRequest((change) => {
    if (change.group) {
      setGroupMode(change.group)
      writeSidebarPreference('sidebar-group-mode', change.group)
    }
    if (change.order) {
      setOrderMode(change.order)
      writeSidebarPreference('sidebar-order-mode', change.order)
    }
  }), [])
  const activeProfile = profiles.find((profile) => profile.id === activeProfileId) ?? null
  useEffect(() => {
    if (!collapsed) setProjectsOpen(false)
    setMoreOpen(false)
    setOpenActionsTabId(null)
  }, [collapsed])
  useEffect(() => {
    if (openActionsTabId && !tabs.some((tab) => tab.id === openActionsTabId)) {
      setOpenActionsTabId(null)
    }
  }, [openActionsTabId, tabs])
  // Either flyout can cover the session pane, whose native browser view would otherwise draw over it.
  useEffect(() => {
    onProjectsOpenChange?.((collapsed && projectsOpen) || (collapsed && openActionsTabId !== null) || moreCovers)
    return () => onProjectsOpenChange?.(false)
  }, [collapsed, projectsOpen, openActionsTabId, moreCovers, onProjectsOpenChange])
  activeActionsButton.current = openActionsTabId ? actionsToggleButtons.current.get(openActionsTabId) ?? null : null
  useFlyoutDismiss(projectsOpen, projectsPopover, projectsButton, dismissProjects)
  useFlyoutDismiss(moreOpen, moreMenu, moreButton, dismissMore)
  useFlyoutDismiss(collapsed && openActionsTabId !== null, actionsPopover, activeActionsButton, dismissActions)
  const positionActionsPopover = useCallback((): void => {
    if (!collapsed || !openActionsTabId) return
    const popover = actionsPopover.current
    const button = actionsToggleButtons.current.get(openActionsTabId)
    if (!popover || !button) return
    const anchor = button.getBoundingClientRect()
    const width = Math.min(260, window.innerWidth - 24)
    const maxHeight = Math.max(120, window.innerHeight - 16)
    popover.style.maxHeight = `${maxHeight}px`
    const height = Math.min(popover.getBoundingClientRect().height, maxHeight)
    popover.style.left = `${Math.max(8, Math.min(anchor.right + 12, window.innerWidth - width - 8))}px`
    popover.style.top = `${Math.max(8, Math.min(anchor.top, window.innerHeight - height - 8))}px`
  }, [collapsed, openActionsTabId])
  useLayoutEffect(() => {
    if (!collapsed || !openActionsTabId) return
    positionActionsPopover()
    const popover = actionsPopover.current
    popover?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
    const onResize = (): void => positionActionsPopover()
    window.addEventListener('resize', onResize)
    let observer: ResizeObserver | null = null
    if (popover && typeof ResizeObserver === 'function') {
      observer = new ResizeObserver(() => positionActionsPopover())
      observer.observe(popover)
    }
    return () => {
      window.removeEventListener('resize', onResize)
      observer?.disconnect()
    }
  }, [collapsed, openActionsTabId, positionActionsPopover])
  useLayoutEffect(() => {
    if (!collapsed || !openActionsTabId) return
    positionActionsPopover()
  }, [collapsed, openActionsTabId, cliQuotas, positionActionsPopover])
  const closeProjects = (): void => {
    setProjectsOpen(false)
    projectsButton.current?.focus()
  }
  const positionProjects = (): void => {
    const popover = projectsPopover.current
    const button = projectsButton.current
    if (!popover || !button) return
    const anchor = button.getBoundingClientRect()
    const width = Math.min(340, window.innerWidth - 24)
    const height = popover.getBoundingClientRect().height
    popover.style.left = `${Math.max(8, Math.min(anchor.right + 12, window.innerWidth - width - 8))}px`
    popover.style.top = `${Math.max(8, Math.min(anchor.top, window.innerHeight - height - 8))}px`
  }
  useLayoutEffect(() => {
    if (!projectsOpen) return
    positionProjects()
    const popover = projectsPopover.current
    const selected = popover?.querySelector<HTMLButtonElement>('button[aria-current="true"]')
    const first = popover?.querySelector<HTMLButtonElement>('.sidebar-project-choice, .sidebar-project-add')
    const target = selected ?? first
    target?.focus()
  }, [projectsOpen])
  // Expanded, the menu drops below its button, right-aligned; collapsed, it opens beside the strip.
  useLayoutEffect(() => {
    const menu = moreMenu.current
    const button = moreButton.current
    if (!moreOpen || !menu || !button) {
      setMoreCovers(false)
      return
    }
    menu.style.maxHeight = ''
    const anchor = button.getBoundingClientRect()
    const { width, height } = menu.getBoundingClientRect()
    const left = collapsed ? anchor.right + 12 : anchor.right - width
    const placedLeft = Math.max(8, Math.min(left, window.innerWidth - width - 8))
    menu.style.left = `${placedLeft}px`
    if (collapsed) {
      menu.style.top = `${Math.max(8, Math.min(anchor.top, window.innerHeight - height - 8))}px`
    } else {
      // Never over its own button: below it, else above it, else below it and scrolling.
      const below = anchor.bottom + 4
      const above = anchor.top - 4 - height
      const fitsBelow = below + height <= window.innerHeight - 8
      menu.style.top = `${fitsBelow || above < 8 ? below : above}px`
      if (!fitsBelow && above < 8) menu.style.maxHeight = `${Math.max(64, window.innerHeight - below - 8)}px`
    }
    const sidebarRight = button.closest('.sidebar')?.getBoundingClientRect().right ?? 0
    setMoreCovers(placedLeft + width > sidebarRight)
    menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus()
  }, [moreOpen, collapsed])
  const moveMenuFocus = (event: ReactKeyboardEvent<HTMLDivElement>): void => {
    const items = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')]
    if (items.length === 0) return
    const current = items.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'ArrowDown' ? (current + 1) % items.length
      : event.key === 'ArrowUp' ? (current - 1 + items.length) % items.length
        : event.key === 'Home' ? 0
          : event.key === 'End' ? items.length - 1
            : null
    if (next === null) return
    event.preventDefault()
    items[next]?.focus()
  }
  const activeTab = tabs.find((tab) => tab.id === activeTabId) ?? null
  const activeTabProfile = activeTab
    ? profiles.find((profile) => profile.id === activeTab.workspaceProfileId) ?? null
    : activeProfile
  const displayedPreset = activeTab?.sessionPermissionPreset ?? null
  const displayedMode = activeTab?.sessionPermissionMode ?? null
  const configuredPreset = activeTab?.sideChat ? 'read-only' : activeTabProfile?.permissionPreset ?? null
  const pendingPreset = configuredPreset && displayedPreset && configuredPreset !== displayedPreset
    ? configuredPreset
    : null
  const configuredOnly = !activeTab && configuredPreset
  const displayedAccess = displayedPreset
    ? describeSessionPermission(displayedPreset, displayedMode)
    : null
  const orderTabs = (items: DesktopSessionTab[]): DesktopSessionTab[] => orderMode === 'last-updated'
    ? [...items].sort((left, right) => right.lastActivityAt - left.lastActivityAt)
    : items
  // The header keeps only Search, Add workspace and this menu, so new actions belong here and can never push it wider.
  const noProject = activeProfileId === null || !!activeProfile?.wsl || !canOpenTab
  const moreActions: HeaderAction[] = [
    { label: 'New session with attachments', icon: '＋⃞', disabled: activeProfile?.wsl ? !canOpenWslTab : noProject, run: onCreateTabWithAttachments },
    { label: 'Fan out into sessions', icon: '⫶', title: 'Start the same task in several sessions, each in its own worktree', disabled: activeProfile?.wsl ? !canFanOutWsl : noProject, run: onFanOut },
    { label: 'Resume a session', icon: '☰', title: 'Resume a Copilot session', disabled: noProject, run: onResumePicker },
    ...(onOpenRecent ? [{ label: 'Recent open sessions', icon: '↹', title: 'Recent open sessions (Ctrl+Tab)', run: () => onOpenRecent(moreButton.current) }] : []),
    ...(onReopenSession ? [{ label: 'Reopen last closed session', icon: '\u21b6', run: onReopenSession }] : []),
    { label: 'Session history', icon: '◷', title: 'Find a closed session by its prompts and reopen it (Ctrl+Shift+H)', run: onOpenHistory },
    { label: 'Connect to remote', icon: '⇄', title: 'Connect to a remote Copilot session', disabled: activeProfile?.wsl ? !canOpenWslTab : noProject, run: onConnectRemote },
  ]
  const actionsFor = (tab: DesktopSessionTab): Available<SessionAction> =>
    sessionActions(tab, { popOut: !!onPopOutTab, switchAgent: !!onSwitchAgent, showLog: !!onShowLog })
  const workspaceActionsFor = (profile: WorkspaceProfile): Available<WorkspaceAction> => workspaceActions(profile, {
    newSession: profile.wsl ? canOpenWslTab : canOpenTab,
    remove: !tabs.some((tab) => tab.workspaceProfileId === profile.id),
    platform: PLATFORM,
  })
  const runSessionAction = (tabId: string, action: SessionAction): void | Promise<void> => {
    const tab = tabs.find((candidate) => candidate.id === tabId)
    if (!tab || actionsFor(tab)[action] !== true) return
    setOpenActionsTabId(null)
    switch (action) {
      case 'rename': return onRenameTab(tab.id, tab.title)
      case 'copy-session-id': return window.copilotDesktop.copyText(tab.lastSessionId!)
      case 'show-log': return onShowLog?.(tab.id)
      case 'pop-out': return onPopOutTab?.(tab.id)
      case 'switch-agent': return onSwitchAgent?.(tab.id)
      case 'restart': return onRestartTab(tab.id)
      case 'unload': return onUnloadTab(tab.id)
      case 'close': return onCloseTab(tab.id, { source: 'sidebar' })
    }
  }
  const runWorkspaceAction = (profileId: string, action: WorkspaceAction): void | Promise<void> => {
    const profile = profiles.find((candidate) => candidate.id === profileId)
    if (!profile || workspaceActionsFor(profile)[action] !== true) return
    if (projectsOpen) closeProjects()
    switch (action) {
      case 'new-session': return onCreateTab(profile.id)
      case 'copy-path': return window.copilotDesktop.copyText(profile.wsl ? profile.wsl.root : profile.path)
      case 'reveal': return window.copilotDesktop.revealWorkspace(profile.id)
      case 'remove': return onRemoveProfile(profile)
    }
  }
  // The state can change while a menu is open, so a choice runs against the latest render, which checks it again.
  const runMenuAction = useRef({ session: runSessionAction, workspace: runWorkspaceAction })
  useLayoutEffect(() => { runMenuAction.current = { session: runSessionAction, workspace: runWorkspaceAction } })
  const openRowMenu = (event: ReactMouseEvent, entries: ItemMenuEntry[], run: (id: string) => void | Promise<void>): void => {
    event.preventDefault()
    // The pointer's own place is exact at any zoom. The keyboard has none, so the menu opens at the row.
    const position = event.button === 2 ? null : { x: event.clientX, y: event.clientY }
    void window.copilotDesktop.showItemMenu(entries, position)
      .then((id) => id === null ? undefined : run(id))
      .catch((error: unknown) => onMenuError?.(errorMessage(error)))
  }
  const sessionRowMenu = (tab: DesktopSessionTab) => ({
    onMouseDown: keepFocusOnRightClick,
    onContextMenu: (event: ReactMouseEvent) => openRowMenu(event, sessionMenu(tab, actionsFor(tab)),
      (id) => runMenuAction.current.session(tab.id, id as SessionAction)),
  })
  const workspaceRowMenu = (profile: WorkspaceProfile) => ({
    onMouseDown: keepFocusOnRightClick,
    onContextMenu: (event: ReactMouseEvent) => openRowMenu(event, workspaceMenu(workspaceActionsFor(profile), PLATFORM),
      (id) => runMenuAction.current.workspace(profile.id, id as WorkspaceAction)),
  })
  const workspaceName = (tab: DesktopSessionTab): string | undefined => profiles.find((profile) => profile.id === tab.workspaceProfileId)?.name
  const removeProfileButton = (profile: WorkspaceProfile, className = 'icon-button'): JSX.Element => {
    const open = tabs.filter((tab) => tab.workspaceProfileId === profile.id).length
    const title = open > 0
      ? `Close the ${open === 1 ? 'session' : `${open} sessions`} open in ${profile.name} to remove it`
      : `Remove ${profile.name} from the list (its folder is not changed)`
    return <button type="button" className={className} disabled={open > 0}
      aria-label={`Remove ${profile.name}`} title={title}
      onClick={() => { closeProjects(); onRemoveProfile(profile) }}><RemoveIcon /></button>
  }
  const workspaceRow = (profile: WorkspaceProfile, grouped: boolean, disclosure?: JSX.Element): JSX.Element => (
    <div key={profile.id} className={`workspace-heading${grouped ? ' workspace-heading-grouped' : ''}`} {...workspaceRowMenu(profile)}>
      {disclosure}
      <button type="button" className="workspace-row"
        aria-label={profile.wsl ? profile.name + ', WSL ' + profile.wsl.name : profile.general ? `${profile.name}, general workspace` : profile.name}
        title={`${profile.name}${profile.general ? ' (general workspace)' : ''} — ${workspaceLabel(profile)}`}
        aria-current={profile.id === activeProfileId ? 'true' : undefined}
        onClick={() => onActivateProfile(profile.id)}>
        {(!grouped || profile.general) && <span className={profile.general ? 'folder-icon folder-icon-general' : 'folder-icon'} aria-hidden="true">{profile.general ? '◇' : '▱'}</span>}
        <span className="workspace-name">{profile.wsl && <small className="workspace-wsl">WSL · {profile.wsl.name}</small>}{profile.name}</span>
      </button>
      <button type="button" className="icon-button workspace-new-session"
        aria-label={`New session in ${profile.name}`} title={`New session in ${profile.name}${profile.id === activeProfileId ? ' (Ctrl+T)' : ''}`}
        disabled={!(profile.wsl ? canOpenWslTab : canOpenTab)} onClick={() => onCreateTab(profile.id)}>+</button>
      {removeProfileButton(profile, 'icon-button workspace-remove')}
    </div>
  )
  const [now, setNow] = useState(() => Date.now())
  const ticking = tabs.some((tab) => tab.status === 'running' && tab.activityDetail)
  useEffect(() => {
    setNow(Date.now())
  }, [cliQuotas])
  useEffect(() => {
    if (!cliQuotas?.enabled) return undefined
    const currentMs = Date.now()
    let earliestResetMs: number | null = null
    for (const snap of [...Object.values(cliQuotas.snapshots), ...(cliQuotas.wsl?.map(q => q.snapshot) ?? [])]) {
      if (snap.provisional) continue
      for (const win of snap.windows) {
        if (!win.resetsAt || win.unlimited || win.disabled || win.usedPercent === null || win.usedPercent < CLI_QUOTA_WARN_PERCENT) continue
        const resetMs = Date.parse(win.resetsAt)
        if (!Number.isFinite(resetMs) || resetMs <= currentMs) continue
        if (earliestResetMs === null || resetMs < earliestResetMs) earliestResetMs = resetMs
      }
    }
    if (earliestResetMs === null) return undefined
    const delayMs = Math.min(2_147_483_647, Math.max(50, earliestResetMs - currentMs + 50))
    const timer = setTimeout(() => setNow(Date.now()), delayMs)
    return () => clearTimeout(timer)
  }, [cliQuotas, now])
  useEffect(() => {
    if (!ticking && openActionsTabId === null) return undefined
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), ticking ? 1_000 : 30_000)
    return () => clearInterval(timer)
  }, [ticking, openActionsTabId])
  const regularTabs = tabs.filter((tab) => !tab.tempReviewer)
  const compactTabs = groupMode === 'workspace'
    ? profiles.flatMap((profile) => orderTabs(regularTabs.filter((tab) => tab.workspaceProfileId === profile.id)))
    : orderTabs(regularTabs)
  const sessionButton = (tab: DesktopSessionTab, workspaceName?: string, compactIndex?: number): JSX.Element => {
    const { kind: statusClass, label: statusLabel, detail } = sessionStatus(tab)
    const secondary = detail ? `${formatActivityLabel(detail)} · ${formatElapsed(detail.since, now)}` : ''
    // WSL versions belong to the tab's live Linux connection. Never substitute a Windows lookup.
    const installed = tab.wslDistro ? tab.wslCliCheck?.version ?? null
      : tab.cli ? installedOtherCliVersions[tab.cli] ?? null : installedCliVersion
    const live = tab.wslDistro ? tab.status === 'running' || tab.status === 'approval-needed' : LIVE_STATUSES.has(tab.status)
    const outdatedCli = !tab.cli && (!tab.wslDistro || live) && isCopilotVersionOutdated(tab.cliVersion, installed)
    const changedCli = !outdatedCli && (tab.cli !== undefined || !!tab.wslDistro) && live && isCliVersionChanged(tab.cliVersion, installed)
    const versionLabel = outdatedCli
      ? `Old CLI ${tab.cliVersion ?? ''}; ${tab.remote ? 'close and reconnect' : 'restart this session'} to use ${installed ?? 'the installed version'}`
      : changedCli ? `${sessionCliLabel(tab.cli)} ${tab.cliVersion} runs here; restart this session to use ${installed}` : null
    // A WSL session's worktree is a Linux folder, kept apart from the worktree fields of a session on this computer.
    const worktree = tab.worktree ?? tab.wslWorktree
    const worktreeLabel = worktree ? (worktree.branch ?? worktree.name) : null
    const fanOutLabel = tab.fanOutLabel ?? null
    // A Claude Code or Codex tab takes part as an outside agent, under a seat id; main names the tab that seat runs in.
    const hosts = (candidate: MeetingView): boolean => candidate.hostTabId === tab.id || candidate.hostDesktopTabId === tab.id
    const seatOf = (candidate: MeetingView) => candidate.participants.find((participant) => participant.tabId === tab.id || participant.desktopTabId === tab.id)
    const meeting = meetings.find((candidate) => candidate.stage !== 'closed' && (hosts(candidate) || seatOf(candidate) !== undefined))
    const hosting = meeting !== undefined && hosts(meeting)
    const seat = meeting && !hosting ? seatOf(meeting) : undefined
    const meetingLabel = meeting
      ? `Meeting ${meeting.id} · ${hosting ? 'host' : seat && meeting.waitingFor.includes(seat.tabId) ? 'reviewing' : 'reviewer'}${seat?.role ? ` as ${seat.role}` : ''} · round ${meeting.round}${meeting.stage === 'paused' ? ' · paused' : ''}`
      : null
    const cliLabel = tab.remote && tab.wslDistro ? 'Remote · ' + tab.wslDistro : tab.cli ? sessionCliLabel(tab.cli) : null
    const linux = tab.wslDistro && !tab.remote && !tab.reviewer && !tab.tempReviewer
      ? cliQuotas?.wsl?.find(entry => entry.tabIds.includes(tab.id) && entry.snapshot.cli === (tab.cli ?? 'copilot') && entry.name === tab.wslDistro)
      : undefined
    const quotaEligible = Boolean(cliQuotas?.enabled && (linux || usesHostCliQuota(tab)))
    const tabCli: SessionCli = tab.cli ?? 'copilot'
    const quotaSnapshot = quotaEligible ? (tab.wslDistro ? linux?.snapshot : cliQuotas?.snapshots[tabCli]) : undefined
    const quotaNow = Math.max(now, Date.now())
    const quotaAlert = quotaEligible && tab.status !== 'crashed'
      ? evaluateCliQuotaSeverity(quotaSnapshot, quotaNow)
      : { severity: 'normal' as const, window: null }
    const quotaColorClass = quotaAlert.severity === 'critical'
      ? ' sidebar-session-quota-critical'
      : quotaAlert.severity === 'warning'
        ? ' sidebar-session-quota-warn'
        : ''
    const quotaAlertSummary = quotaAlert.severity !== 'normal' && quotaAlert.window && quotaAlert.window.usedPercent !== null
      ? `${quotaAlert.window.label} limit ${Math.round(quotaAlert.window.usedPercent)}% used${formatQuotaReset(quotaAlert.window.resetsAt, quotaNow) ? `, resets ${formatQuotaReset(quotaAlert.window.resetsAt, quotaNow)}` : ''}`
      : null
    const label = `${compactIndex !== undefined ? `${compactIndex + 1}: ` : ''}${tab.title}${cliLabel && cliLabel !== tab.title ? ` (${cliLabel})` : ''}${worktreeLabel ? ` (worktree ${worktreeLabel})` : ''}${fanOutLabel ? ` [${fanOutLabel}]` : ''}${meetingLabel ? ` [${meetingLabel}]` : ''} — ${statusLabel}${secondary ? ` · ${secondary}` : ''}${versionLabel ? ` — ${versionLabel}` : ''}${quotaAlertSummary ? ` — ${quotaAlertSummary}` : ''}${workspaceName ? ` — ${workspaceName}` : ''}`
    const available = actionsFor(tab)
    const isCurrent = tab.tempReviewer ? tab.id === peekTabId : tab.id === activeTabId
    const actionsButtons = (
      <div className="sidebar-session-actions" role="group" aria-label={`Actions for ${tab.title}`}>
        {onSwitchAgent && available['switch-agent'] !== undefined && (
          <button type="button" className="icon-button session-switch-agent" aria-haspopup="dialog"
            disabled={!available['switch-agent']}
            aria-label={`Switch AI agent for ${tab.title}`} title={`Switch AI agent for ${tab.title}`}
            onClick={() => { setOpenActionsTabId(null); onSwitchAgent(tab.id) }}>↔</button>
        )}
        {onPopOutTab && available['pop-out'] && <button type="button" className="icon-button" aria-label={`Open ${tab.title} in new window`} title="Open in new window"
          onClick={() => { setOpenActionsTabId(null); onPopOutTab(tab.id) }}>↗</button>}
        {available.restart !== undefined && <button type="button" className="icon-button session-restart" disabled={!available.restart}
          aria-label={`Restart ${tab.title}`} title="Restart session" onClick={() => { setOpenActionsTabId(null); onRestartTab(tab.id) }}>↻</button>}
        {available.unload !== undefined && <button type="button" className="icon-button session-unload" disabled={!available.unload}
          aria-label={`Unload ${tab.title}`} title="Unload session: stop it to free its memory and keep the tab to resume later"
          onClick={() => { setOpenActionsTabId(null); onUnloadTab(tab.id) }}>☾</button>}
        <button type="button" className="icon-button session-close" aria-label={`Close ${tab.sideChat ? 'side chat ' : ''}${tab.title}`}
          title={sessionCloseButtonTitle(tab, tabs)}
          onMouseDown={(event) => { if (event.shiftKey) event.preventDefault() }}
          onClick={(event) => { setOpenActionsTabId(null); onCloseTab(tab.id, { skipConfirm: shouldSkipCloseConfirm(event), source: 'sidebar' }) }}>×</button>
      </div>
    )
    const tabQuotaSnapshot = quotaSnapshot
      ? linux?.snapshot ?? applyTabQuotaDiagnostic(quotaSnapshot, cliQuotas?.tabDiagnostics?.[tab.id])
      : undefined
    const quotaRegion = tabQuotaSnapshot ? (
      <div className="sidebar-session-quota-region">
        <SessionQuotaDetails
          snapshot={tabQuotaSnapshot}
          activeBucketId={cliQuotas?.activeBucketByTab?.[tab.id]}
          refreshing={linux?.refreshing ?? cliQuotas?.refreshing[tabCli] === true}
          nowMs={now}
          compact
          linux={!!linux}
          onRefresh={onRefreshCliQuota ? () => onRefreshCliQuota(tabCli, linux?.guid) : undefined}
        />
      </div>
    ) : null
    return <div key={tab.id} className="sidebar-session-row" {...sessionRowMenu(tab)}>
    <button
      type="button"
      className={`sidebar-session${compactIndex !== undefined ? ' sidebar-session-compact' : ''}${isCurrent ? ' sidebar-session-active' : ''}`}
      aria-label={label}
      aria-current={isCurrent ? 'true' : undefined}
      title={label}
      onClick={() => onActivateTab(tab.id)}
      onDoubleClick={() => onRenameTab(tab.id, tab.title)}
    >
      <span className={`sidebar-status-dot tab-status-${statusClass}`} aria-hidden="true" />
      <span className={`sidebar-session-title${quotaColorClass}`}>{compactIndex !== undefined ? compactIndex + 1 : tab.title}</span>
      {compactIndex === undefined && <span className="sidebar-session-status">{statusLabel}</span>}
      {compactIndex === undefined && (detail || outdatedCli || changedCli || worktreeLabel || fanOutLabel || meetingLabel || cliLabel) && <span className="sidebar-session-activity">
        {(outdatedCli || changedCli) && <span className="cli-version-outdated">{outdatedCli ? 'Old CLI' : 'CLI changed'} </span>}
        {cliLabel && <span className="session-cli-chip" title={`This tab runs ${cliLabel}${tab.cliVersion ? ` ${tab.cliVersion}` : ''}`}>{cliLabel}</span>}
        {meetingLabel && <span className={`session-meeting-chip${meeting?.stage === 'paused' ? ' session-meeting-paused' : ''}`} title={meetingLabel}>⇄ {meeting!.id}{hosting ? ' host' : ''} · R{meeting!.round}</span>}
        {fanOutLabel && <span className="session-fanout-chip" title={`Started together: ${fanOutLabel}`}>{fanOutLabel}</span>}
        {worktreeLabel && <span className="session-worktree-chip" title={`Worktree ${worktree?.path ?? ''}`}>⎇ {worktreeLabel}</span>}
        {secondary && <span className="session-activity-detail">{secondary}</span>}
      </span>}
    </button>
    <button
      type="button"
      ref={(element) => {
        if (element) actionsToggleButtons.current.set(tab.id, element)
        else actionsToggleButtons.current.delete(tab.id)
      }}
      className="icon-button sidebar-session-actions-toggle"
      data-session-actions-toggle-id={tab.id}
      aria-label={`Actions for ${tab.title}`}
      title={`Actions for ${tab.title}`}
      aria-expanded={openActionsTabId === tab.id}
      aria-haspopup={collapsed ? 'dialog' : undefined}
      onClick={() => {
        setProjectsOpen(false)
        setMoreOpen(false)
        setOpenActionsTabId((current) => current === tab.id ? null : tab.id)
      }}
    >⋯</button>
    {openActionsTabId === tab.id && !collapsed && (
      <>
        {actionsButtons}
        {quotaRegion}
      </>
    )}
    {openActionsTabId === tab.id && collapsed && createPortal(
      <div
        ref={actionsPopover}
        className="sidebar-session-popover"
        role="dialog"
        aria-label={`Actions and usage for ${tab.title}`}
        tabIndex={-1}
      >
        {actionsButtons}
        {quotaRegion}
      </div>,
      document.body,
    )}
    </div>
  }
  const renderReviewerDisclosure = (reviewers: DesktopSessionTab[], key?: string): JSX.Element => (
    <details key={key} className="sidebar-temp-reviewers" open>
      <summary>Reviewers ({reviewers.length})</summary>
      <div className="sidebar-temp-reviewers-list">
        {reviewers.map((reviewer) => sessionButton(reviewer))}
      </div>
    </details>
  )
  const renderSessionWithReviewers = (tab: DesktopSessionTab, wsName?: string): JSX.Element => {
    const firstInWorkspace = regularTabs.find((candidate) => candidate.workspaceProfileId === tab.workspaceProfileId)?.id === tab.id
    const childReviewers = tabs.filter((candidate) => (
      candidate.tempReviewer?.hostTabId === tab.id
      || (candidate.tempReviewer?.hostTabId === null && candidate.workspaceProfileId === tab.workspaceProfileId && firstInWorkspace)
    ))
    if (childReviewers.length === 0) return sessionButton(tab, wsName)
    return (
      <div key={tab.id} className="sidebar-session-with-reviewers">
        {sessionButton(tab, wsName)}
        {renderReviewerDisclosure(childReviewers)}
      </div>
    )
  }

  return (
    <aside className={`sidebar${collapsed ? ' sidebar-collapsed' : ''}`} aria-label="Copilot navigation">
      <div className="sidebar-brand">
        <span className="brand-mark" aria-hidden="true">C</span>
        <span className="brand-name">copilot</span>
        <span className="brand-product">CLI</span>
        {sessionNavigation}
        <button
          type="button"
          className="sidebar-collapse-button"
          title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
          onClick={onToggleCollapsed}
        >
          {collapsed ? '›' : '‹'}
        </button>
      </div>

      <div className="sidebar-section-heading">
        <span>Workspaces</span>
        <div className="sidebar-heading-actions">
          <button
            type="button"
            className="icon-button"
            title="Search workspaces and sessions"
            aria-label="Search workspaces and sessions"
            aria-pressed={searchOpen}
            onClick={() => {
              if (collapsed) {
                onToggleCollapsed()
                setSearchOpen(true)
              } else {
                setSearchOpen((open) => !open)
                if (searchOpen) setQuery('')
              }
            }}
          >
            ⌕
          </button>
          <button
            type="button"
            className="icon-button"
            title="Add workspace"
            aria-label="Add workspace"
            onClick={onSelectWorkspace}
          >
            ＋
          </button>
          <button
            type="button"
            className="icon-button"
            ref={moreButton}
            title="More workspace actions"
            aria-label="More workspace actions"
            aria-haspopup="menu"
            aria-expanded={moreOpen}
            aria-controls={moreOpen ? moreId : undefined}
            onClick={() => {
              setOpenActionsTabId(null)
              setMoreOpen((open) => !open)
            }}
          >
            ⋯
          </button>
        </div>
      </div>
      {moreOpen && createPortal(<div id={moreId} ref={moreMenu} className="sidebar-more-menu" role="menu"
        aria-label="More workspace actions" onKeyDown={moveMenuFocus}>
        {moreActions.map((action) => (
          <button key={action.label} type="button" role="menuitem" className="sidebar-more-item"
            title={action.title} disabled={action.disabled}
            onClick={() => { setMoreOpen(false); action.run() }}>
            <span className="sidebar-more-icon" aria-hidden="true">{action.icon}</span>
            <span>{action.label}</span>
          </button>
        ))}
      </div>, document.body)}

      <div className="sidebar-workflows">
        <NeedsYou items={workflowAttention(tabs, meetings, workflowTasks,workflowFollowups,workflowDeliveries,workflowPrPosts,Date.now(),{keepGoing,schedules})} compact={collapsed} onExpand={onToggleCollapsed} onActivate={onActivateTab} />
        {!collapsed && <WorkflowTasks tasks={workflowTasks} tabs={tabs} warnings={taskWarnings} notice={workflowNotice ?? null} followups={workflowFollowups} prPosts={workflowPrPosts} defaults={workflowFollowupDefaults} error={workflowError ?? workflowFollowupError ?? workflowPrPostsError ?? null}
          automation={workflowAutomation} projectSchedules={projectSchedules} profiles={profiles} activeProfileId={activeProfileId} tieredReviewDefault={tieredReviewDefault} tieredReviews={tieredReviews} />}
        {!collapsed && <ProjectSchedules rows={projectSchedules} profiles={profiles} activeProfileId={activeProfileId}
          paused={workflowAutomaticPaused} pausedProjects={workflowPausedProjects} error={projectScheduleError} />}
        {!collapsed && <WorkflowAutomations tabs={tabs} tasks={workflowTasks} installedCliVersion={installedCliVersion} profiles={profiles.filter(p => !p.general)} rules={workflowAutomation.rules} previews={workflowAutomation.previews} polling={workflowAutomation.polling} paused={workflowAutomaticPaused} pausedProjects={workflowPausedProjects} error={workflowAutomationError??null} />}
        {!collapsed && <DeliveryQueue tabs={tabs} tasks={workflowTasks} deliveries={workflowDeliveries} error={workflowDeliveryError ?? null} />}
      </div>
      {searchOpen && (
        <input
          className="sidebar-search"
          type="search"
          autoFocus
          value={query}
          placeholder="Search"
          aria-label="Search workspaces and sessions"
          onChange={(event) => setQuery(event.target.value)}
        />
      )}


      {collapsed && <>
        <button type="button" className="sidebar-projects-button" ref={projectsButton}
          aria-label="Projects" title={`Projects${activeProfile ? ` — ${activeProfile.name}` : ''}`}
          aria-expanded={projectsOpen} aria-haspopup="dialog" aria-controls={projectsOpen ? projectsId : undefined}
          onClick={() => {
            setOpenActionsTabId(null)
            setProjectsOpen((open) => !open)
          }}>
          <svg className="folder-icon" width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
            <path d="M3 7V5.5A1.5 1.5 0 0 1 4.5 4H9l3 3h7.5A1.5 1.5 0 0 1 21 8.5v10a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 18.5V7Z" />
          </svg>
        </button>
        {projectsOpen && createPortal(<div id={projectsId} ref={projectsPopover} className="sidebar-projects-popover"
          role="dialog" aria-label="Projects" tabIndex={-1}>
          <div className="sidebar-projects-header">
            <strong>Projects</strong>
            <button type="button" className="icon-button" aria-label="Close projects" title="Close projects" onClick={closeProjects}>×</button>
          </div>
          <nav className="sidebar-projects-list" aria-label="Projects">
            {profiles.map((profile) => <div key={profile.id} className="sidebar-project-row" {...workspaceRowMenu(profile)}>
              <button type="button" className="sidebar-project-choice" aria-label={profile.name}
                title={`${profile.name} — ${workspaceLabel(profile)}`} aria-current={profile.id === activeProfileId ? 'true' : undefined}
                onClick={() => { closeProjects(); onActivateProfile(profile.id) }}>
                <span className="sidebar-project-name">{profile.name}</span>
                <span className="sidebar-project-path">{workspaceLabel(profile)}</span>
              </button>
              <button type="button" className="icon-button" disabled={!(profile.wsl ? canOpenWslTab : canOpenTab)}
                aria-label={`New session in ${profile.name}`} title={`New session in ${profile.name}`}
                onClick={() => { closeProjects(); onCreateTab(profile.id) }}>+</button>
              {removeProfileButton(profile)}
            </div>)}
            {profiles.length === 0 && <p className="sidebar-projects-empty">No projects yet.</p>}
          </nav>
          <button type="button" className="sidebar-project-add"
            onClick={() => { closeProjects(); onSelectWorkspace() }}>+ Add workspace</button>
        </div>, document.body)}
      </>}

      <div className="workspace-list">
        {!collapsed && groupMode === 'list' && (
          <nav aria-label="Workspaces">
            {profiles.map((profile) => workspaceRow(profile, false))}
          </nav>
        )}
        {collapsed && (
          <nav className="sidebar-compact-sessions" aria-label="All sessions">
            {compactTabs.map((tab, index) => sessionButton(tab, workspaceName(tab), index))}
          </nav>
        )}
        {!collapsed && profiles.length === 0 && (
          <button type="button" className="workspace-empty" onClick={onSelectWorkspace}>
            Add a workspace to begin
          </button>
        )}
        {!collapsed && groupMode === 'list' && profiles.length > 0 && (() => {
          const orphanReviewers = tabs.filter((tab) => (
            tab.tempReviewer !== undefined
            && (tab.tempReviewer.hostTabId === null
              ? !regularTabs.some((regular) => regular.workspaceProfileId === tab.workspaceProfileId)
              : !regularTabs.some((regular) => regular.id === tab.tempReviewer!.hostTabId))
          ))
          return (
            <section className="workspace-group">
              <div className="workspace-sessions workspace-sessions-flat" aria-label="All sessions">
                {orderTabs(regularTabs.filter((tab) => {
                  if (!normalizedQuery || matchesSessionId(tab, normalizedQuery)) return true
                  const profile = profiles.find((item) => item.id === tab.workspaceProfileId)
                  return `${tab.title}\n${profile?.name ?? ''}\n${profile ? workspaceLabel(profile) : ''}`.toLowerCase().includes(normalizedQuery)
                })).map((tab) => renderSessionWithReviewers(tab, workspaceName(tab)))}
                {orphanReviewers.length > 0 && renderReviewerDisclosure(orphanReviewers, 'orphan-reviewers')}
              </div>
            </section>
          )
        })()}
        {!collapsed && groupMode === 'workspace' && profiles.map((profile) => {
          const allProfileTabs = regularTabs.filter((tab) => tab.workspaceProfileId === profile.id)
          const standaloneReviewers = tabs.filter((tab) => (
            tab.tempReviewer !== undefined
            && tab.workspaceProfileId === profile.id
            && (allProfileTabs.length === 0 || (tab.tempReviewer.hostTabId !== null && !allProfileTabs.some((regular) => regular.id === tab.tempReviewer!.hostTabId)))
          ))
          const profileMatches = `${profile.name}\n${workspaceLabel(profile)}`.toLowerCase().includes(normalizedQuery)
          const filteredProfileTabs = normalizedQuery && !profileMatches
            ? allProfileTabs.filter((tab) => tab.title.toLowerCase().includes(normalizedQuery) || matchesSessionId(tab, normalizedQuery))
            : allProfileTabs
          const profileTabs = orderTabs(filteredProfileTabs)
          if (normalizedQuery && !profileMatches && profileTabs.length === 0 && standaloneReviewers.length === 0) return null
          const hasSessions = profileTabs.length > 0 || standaloneReviewers.length > 0
          const sessionsId = `${workspaceSessionsId}-${profile.id}`
          const expanded = Boolean(normalizedQuery) || !collapsedWorkspaceIds.has(profile.id)
          const toggleLabel = `${expanded ? 'Collapse' : 'Expand'} sessions in ${profile.name}`
          const disclosure = hasSessions ? (normalizedQuery
            ? <span className="workspace-disclosure" aria-hidden="true"><WorkspaceChevronIcon expanded /></span>
            : <button type="button" className="icon-button workspace-disclosure"
                aria-label={toggleLabel} title={toggleLabel} aria-expanded={expanded} aria-controls={sessionsId}
                onClick={() => {
                  if (expanded && tabs.some((tab) => tab.id === openActionsTabId && tab.workspaceProfileId === profile.id)) {
                    dismissActions()
                  }
                  setCollapsedWorkspaceIds((current) => {
                    const next = new Set(current)
                    if (!next.delete(profile.id)) next.add(profile.id)
                    return next
                  })
                }}>
                <WorkspaceChevronIcon expanded={expanded} />
              </button>) : undefined
          return (
            <section key={profile.id} className="workspace-group">
              {workspaceRow(profile, true, disclosure)}
              {hasSessions && (
                <div id={sessionsId} className="workspace-sessions" role="group" aria-label={`${profile.name} sessions`} hidden={!expanded}>
                  {profileTabs.map((tab) => renderSessionWithReviewers(tab))}
                  {standaloneReviewers.length > 0 && renderReviewerDisclosure(standaloneReviewers, `standalone-${profile.id}`)}
                </div>
              )}
            </section>
          )
        })}
      </div>

      {activeTab?.cli ? (
        <div className="sidebar-access" title={`${sessionCliLabel(activeTab.cli)} asks for its own approvals; the project's permission preset applies to Copilot sessions.`}>
          <span className="sidebar-access-dot" aria-hidden="true" />
          <span>Access set in {sessionCliLabel(activeTab.cli)}</span>
        </div>
      ) : activeTab?.remote && !displayedPreset ? (
        <div className="sidebar-access" title="The desktop cannot determine permissions configured by the remote session host.">
          <span className="sidebar-access-dot" aria-hidden="true" />
          <span>Remote session access unknown</span>
        </div>
      ) : displayedPreset ? (
        <div
          className={`sidebar-access sidebar-access-${displayedAccess?.tone}`}
          title={[
            PERMISSION_PRESET_INFO[displayedPreset].description,
            displayedMode ? `Current Copilot approval mode: ${SESSION_PERMISSION_MODE_INFO[displayedMode].label}.` : null,
            activeTab?.permissionWarning,
          ].filter(Boolean).join(' ')}
        >
          <span className="sidebar-access-dot" aria-hidden="true" />
          <span>
            {displayedAccess?.label}
            {activeTab?.permissionWarning && !activeTab.sideChat && ' · Legacy restricted mode'}
            {pendingPreset && ` · Profile default for new sessions: ${PERMISSION_PRESET_INFO[pendingPreset].label}`}
          </span>
        </div>
      ) : configuredOnly ? (
        <div className={`sidebar-access sidebar-access-${configuredOnly}`} title="No session is currently running with this setting.">
          <span className="sidebar-access-dot" aria-hidden="true" />
          <span>{PERMISSION_PRESET_INFO[configuredOnly].label} applies to newly created sessions</span>
        </div>
      ) : null}
      <button type="button" className="sidebar-settings" aria-label="Settings" title="Settings" onClick={onOpenSettings}>
        <span aria-hidden="true">⚙</span>
        <span>Settings</span>
      </button>
    </aside>
  )
}
