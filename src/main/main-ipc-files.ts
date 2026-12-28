/**
 * IPC registrations for files: WSL files, revealing and opening paths, workspace folders, reading and quoting
 * files, file assets, watching and file commands.
 *
 * Part of the main process, split out of main.ts. Three rules keep it working:
 * - It imports shared state from main.ts, so importing this file loads main.ts and starts the app. It cannot be
 *   unit-tested by itself; test through the main lifecycle suite.
 * - Nothing at the top level here may read a value from main.ts or from another main-*.ts file: this file loads before
 *   main.ts runs. Read them inside functions only.
 * - Keep it directly in src/main/: the lifecycle mocks and the WSL check hooks match "./name.js" imports literally.
 */
import type {
  FileAction,
  FileTarget,
} from './wsl-attachments.js'
import { checkDistribution } from './wsl-process.js'
import {
  localFolder,
  wslKey,
} from './wsl-location.js'
import { stat } from 'node:fs/promises'
import {
  posix,
  resolve,
} from 'node:path'
import {
  app,
  BrowserWindow,
  clipboard,
  dialog,
  ipcMain,
  shell,
} from 'electron'
import {
  isLocalFilesystemPath,
  isPathWithinRoot,
  isSessionTabId,
} from './external-targets.js'
import {
  composeFileQuote,
  readFileQuote,
} from './file-quote.js'
import type { FileQuote } from './source-selection.js'
import {
  checkedWslEmail,
  emailAttachmentFromBytes,
  fileOpenable,
  type FileViewResult,
  locateInRoots,
  type OpenFileResult,
  previewWslEmail,
  readEmailAttachment,
  readFileAsset,
  readFileView,
  readViewerAsset,
  resolveInRoot,
} from './file-view.js'
import {
  listWorkspaceFolder,
  workspaceFolderEntry,
  type WorkspaceFolderOpenResult,
} from './workspace-folder.js'
import {
  copyWorkspaceFile,
  writeFileReference,
} from './file-clipboard.js'
import {
  validCopySize,
  verifiedWslPath,
  wslCopyPath,
  wslOpenable,
} from './wsl-file-copy.js'
import { openStagedEmailAttachment } from './email-attachment-staging.js'
import { taskPasteSequence } from './session-task.js'
import {
  hostPath,
  isSameOrInside,
} from './host-path.js'
import type {
  RevealPathResult,
  WorkspaceProfile,
} from './types.js'
import {
  activateToolProject,
  requestingToolPrompts,
  writePromptPaste,
} from './main-tool-windows.js'
import {
  assertFileTabSender,
  bindFileSelection,
  connectedFileClient,
  equivalentFileLocations,
  filePosition,
  fileRoots,
  openWslFile,
  outsideLocation,
  pathExists,
  quoteDestination,
  showFileInPanel,
  trustedFile,
  workspaceFolderContext,
  workspaceFolderContextCurrent,
  wslFolderClient,
} from './main-file-tabs.js'
import { assertTrustedIpcSender } from './main-paths.js'
import { ownsSessionTerminal } from './main-session-windows.js'
import { wslSessionWorktrees } from './main-session-start.js'
import {
  filePickers,
  openAttachmentPicker,
} from './main-attachments.js'
import { wslReviewIntents } from './main-session-names.js'
import {
  documentActor,
  panelActor,
} from './main-ipc-helpers.js'
import {
  projectTools,
  rendererPath,
  toolWindows,
  wsl,
} from './main.js'
import {
  desktopConfig,
  mainWindow,
  multipleDocuments,
  tabsState,
} from './main-variables.js'

export function registerWslFileIpc(): void {
  ipcMain.handle('desktop:wsl-files', (event, target: FileTarget) => {
    assertTrustedIpcSender(event)
    if (filePickers.get(event.sender)?.busy) throw new Error('An attachment operation is already in progress.')
    const picker = openAttachmentPicker(event, target)
    filePickers.set(event.sender, picker)
    picker.current()
    return picker.view()
  })
  ipcMain.handle('desktop:wsl-file-action', (event, token: string, action: FileAction) => {
    assertTrustedIpcSender(event)
    const picker = filePickers.get(event.sender)
    if (!picker || picker.token !== token) throw new Error('Reopen Attach files.')
    return picker.act(action)
  })
}

export function registerFileIpc(): void {
  ipcMain.handle('desktop:reveal-path', async (event, tabId: unknown, candidate: unknown): Promise<RevealPathResult> => {
    assertTrustedIpcSender(event)
    if (typeof tabId !== 'string' || typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 4_096) {
      throw new Error('Invalid file path')
    }
    if (!isSessionTabId(tabId) || !isLocalFilesystemPath(candidate)) throw new Error('Only local file paths can be revealed')
    const tab = tabsState.tabs.find((item) => item.id === tabId)
    if (!tab) throw new Error('Invalid session tab')
    const owningProfile = desktopConfig.profiles.find((profile) => profile.id === tab.workspaceProfileId)
    if (!owningProfile) throw new Error('The session workspace is unavailable')
    if (owningProfile.wsl) return { ok: false, reason: 'outside-workspace' }
    const baseDirectory = owningProfile.path
    const resolved = resolve(baseDirectory, candidate)
    if (!desktopConfig.openFilesOutsideWorkspace && !isPathWithinRoot(baseDirectory, resolved)) return { ok: false, reason: 'outside-workspace' }
    // A path-shaped token is not necessarily a real file (e.g. a diff header).
    // Report ordinary misses as a result so the renderer can give quiet feedback.
    if (!(await pathExists(resolved))) return { ok: false, reason: 'missing' }
    shell.showItemInFolder(resolved)
    return { ok: true }
  })



  ipcMain.handle('desktop:workspace-folder-list', async (event, profileId: unknown, tabId: unknown, relative: unknown, refresh: unknown, expectedRoot: unknown) => {
    const context = workspaceFolderContext(event, profileId, tabId)
    if (expectedRoot !== undefined && expectedRoot !== context.root) throw new Error('The session changed. Refresh the folder.')
    try {
      const listing = context.profile.wsl
        ? await (await wslFolderClient(context, refresh === true)).call({ op: 'list', path: relative })
        : await listWorkspaceFolder(context.root, relative)
      // Reselecting the active Files tab bumps the selection revision without starting another listing.
      // Validate the current tab and checkout here. Only opening a file needs an uninterrupted selection.
      return workspaceFolderContextCurrent(event, context) ? listing : null
    } catch (error) {
      if (workspaceFolderContextCurrent(event, context)) throw error
      return null
    }
  })

  ipcMain.handle('desktop:workspace-folder-open', async (event, profileId: unknown, tabId: unknown, relative: unknown, expectedRoot: unknown): Promise<WorkspaceFolderOpenResult> => {
    const context = workspaceFolderContext(event, profileId, tabId)
    if (expectedRoot !== undefined && expectedRoot !== context.root) return { ok: false, reason: 'canceled' }
    if (context.profile.wsl) {
      const client = await wslFolderClient(context, true)
      if (!workspaceFolderContextCurrent(event, context, true)) return { ok: false, reason: 'canceled' }
      const file = await client.call({ op: 'open', path: relative })
      if (!workspaceFolderContextCurrent(event, context, true)) return { ok: false, reason: 'canceled' }
      if (!file.ok) return file
      return showFileInPanel(context.profileId, { root: context.root, path: file.path }, { ...(multipleDocuments && context.owner ? { ownerId: context.owner } : {}), dock: true, originFolderId: context.tabId })
    }
    const file = await workspaceFolderEntry(context.root, relative, 'file')
    if (!workspaceFolderContextCurrent(event, context, true)) return { ok: false, reason: 'canceled' }
    if (!file.ok) return file
    const location = { root: hostPath.resolve(context.root), path: file.canonical }
    const equivalent = await equivalentFileLocations(context.root, location, file.realRoot)
    if (!workspaceFolderContextCurrent(event, context, true)) return { ok: false, reason: 'canceled' }
    const opened = showFileInPanel(context.profileId, location, { ...(multipleDocuments && context.owner ? { ownerId: context.owner } : {}), dock: true, equivalent, originFolderId: context.tabId })
    return opened.ok ? { ok: true } : opened
  })

  /**
   * Open a clicked path in a File tab. `source` says where the click was: a session terminal (relative paths start at the
   * session's folder), a File tab (a link in a Markdown file, relative to that file) or a Git panel repository folder.
   * Folders, and clicks in a session's own window, are shown in the file manager as before.
   */
  ipcMain.handle('desktop:open-file', async (event, source: unknown, candidate: unknown, location: unknown): Promise<OpenFileResult> => {
    assertTrustedIpcSender(event)
    const from = source as { tabId?: unknown; profileId?: unknown; fileTabId?: unknown; folder?: unknown } | null
    if (!from || typeof from !== 'object' || typeof candidate !== 'string' || candidate.length === 0 || candidate.length > 4_096 || !isLocalFilesystemPath(candidate)) throw new Error('Invalid file path')
    let profile: WorkspaceProfile | undefined
    let base: string
    let roots: string[]
    if (from.tabId !== undefined) {
      if (!isSessionTabId(from.tabId)) throw new Error('Invalid session tab')
      const tab = tabsState.tabs.find(item => item.id === from.tabId)
      if (!tab || (multipleDocuments && !ownsSessionTerminal(event, tab.id))) throw new Error('Invalid session tab')
      profile = desktopConfig.profiles.find(item => item.id === tab.workspaceProfileId)
      if (!profile) throw new Error('The session workspace is unavailable')
      if (profile.wsl) {
        if (tab.remote) return { ok: false, reason: 'outside-workspace' }
        if (!ownsSessionTerminal(event, tab.id)) throw new Error('Invalid session window.')
        // Relative paths start where the session runs.
        return openWslFile(event, profile, tab.wslWorktree?.path ?? profile.wsl.root, candidate, location, [tab.wslWorktree?.path], tab.id)
      }
      roots = await fileRoots(profile, [tab.worktree?.path, tab.launchWorktreePath, tab.remote ? null : tab.sessionCwd])
      // Relative paths start where the session runs, when that is a folder a File tab may read.
      const cwd = tab.remote ? null : tab.sessionCwd ?? tab.worktree?.path ?? tab.launchWorktreePath
      base = cwd && hostPath.isAbsolute(cwd) && roots.some(root => isSameOrInside(cwd, root)) ? cwd : roots[0]!
    } else {
      // A link in a File tab's or Git tab's own window opens in its workspace's panel, as from the main window.
      const windowed = toolWindows.forSender(event.sender)
      if (typeof from.fileTabId === 'string') assertFileTabSender(event, from.profileId, from.fileTabId)
      if ((event.sender !== mainWindow?.webContents && documentActor(event.sender)?.profileId !== from.profileId && !(windowed && windowed.profileId === from.profileId && (typeof from.fileTabId !== 'string' || from.fileTabId === windowed.tabId)))
        || typeof from.profileId !== 'string') throw new Error('Invalid file request')
      profile = desktopConfig.profiles.find(item => item.id === from.profileId)
      if (!profile) throw new Error('The workspace is unavailable')
      if (typeof from.fileTabId === 'string') {
        const opener = await trustedFile(profile.id, from.fileTabId, 'explicit')
        if (opener.guest) return openWslFile(event, profile, posix.dirname(posix.join(opener.guest.root, opener.file.path)), candidate, location, [opener.guest.root])
        if (profile.wsl) return { ok: false, reason: 'outside-workspace' }
        if (!opener.trusted) return { ok: false, reason: 'outside-workspace' }
        roots = await fileRoots(profile, [opener.file.root])
        base = hostPath.dirname(hostPath.resolve(opener.file.root, opener.file.path))
      } else if (profile.wsl && typeof from.folder === 'string') {
        return openWslFile(event, profile, from.folder, candidate, location, wslSessionWorktrees(profile.id))
      } else if (typeof from.folder === 'string' && hostPath.isAbsolute(from.folder)) {
        roots = await fileRoots(profile, [from.folder])
        base = from.folder
      } else throw new Error('Invalid file request')
    }
    const target = hostPath.resolve(base, candidate)
    let located = locateInRoots(roots, target) ?? (desktopConfig.openFilesOutsideWorkspace ? await outsideLocation(target, roots) : null)
    if (!located) return { ok: false, reason: 'outside-workspace' }
    // A path inside the workspace can lead out of it through a link. With the setting on, it is read where it really is.
    if (located.path !== '' && desktopConfig.openFilesOutsideWorkspace && (await resolveInRoot(located.root, located.path)).ok === false) {
      const outside = await outsideLocation(target, roots)
      if (outside) located = outside
    }
    if (located.path === '') {
      // The workspace folder or a worktree folder itself: a folder, so it is shown in the file manager.
      if (!(await pathExists(located.root))) return { ok: false, reason: 'missing' }
      shell.showItemInFolder(located.root)
      return { ok: true, revealed: true }
    }
    const resolved = await resolveInRoot(located.root, located.path)
    if (!resolved.ok) return { ok: false, reason: resolved.reason === 'outside' ? 'outside-workspace' : 'missing' }
    const info = await Promise.race([stat(resolved.absolute).catch(() => null), new Promise<null>(done => { setTimeout(() => done(null), 3_000).unref() })])
    if (!info) return { ok: false, reason: 'missing' }
    const where = location as { line?: unknown; column?: unknown; reveal?: unknown } | null | undefined
    const file = { root: located.root, path: resolved.canonical }
    const equivalent = info.isFile() && where?.reveal !== true ? await equivalentFileLocations(localFolder(profile), file) : []
    const fromToolWindow = from.tabId === undefined ? toolWindows.forSender(event.sender) : undefined
    const ownerId = documentActor(event.sender)?.ownerId ?? (multipleDocuments && fromToolWindow ? projectTools().detachedTab(profile.id, fromToolWindow.tabId)?.ownerId : undefined)
    if (!info.isFile() || where?.reveal === true || (!ownerId && !fromToolWindow && (event.sender !== mainWindow?.webContents || profile.id !== desktopConfig.activeProfileId))) {
      shell.showItemInFolder(resolved.absolute)
      return { ok: true, revealed: true }
    }
    if (fromToolWindow) {
      // Opened in the workspace's panel: its workspace, and the session owning the tab the link was in, come forward first.
      await activateToolProject(profile.id, projectTools().detachedTab(fromToolWindow.profileId, fromToolWindow.tabId)?.ownerId)
    }
    // The tab is kept under the file system's own spelling of the path, so another spelling finds the same tab.
    const opened = showFileInPanel(profile.id, { ...file, ...filePosition(where) }, { equivalent, ...(ownerId ? { ownerId } : {}) })
    if (!opened.ok) return opened
    if (!ownerId && fromToolWindow && !opened.windowed && mainWindow && !mainWindow.isDestroyed()) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show(); mainWindow.focus()
    }
    return { ok: true }
  })

  ipcMain.handle('desktop:file-quote', async (event, profileId: string, fileId: string, quote: FileQuote): Promise<string> => {
    assertTrustedIpcSender(event)
    panelActor(event, profileId)
    if (!mainWindow || typeof profileId !== 'string' || typeof fileId !== 'string' || typeof quote?.target?.id !== 'string'
      || typeof quote.root !== 'string' || typeof quote.path !== 'string' || !quote.selection) throw new Error('Invalid file selection.')
    const window = BrowserWindow.fromWebContents(event.sender) ?? mainWindow
    if (requestingToolPrompts.has(window.id)) return 'A prompt confirmation is already open.'
    const key = window.id
    requestingToolPrompts.add(key)
    try {
      const before = quoteDestination(event, profileId, fileId, quote)
      const recheck = () => {
        const now = quoteDestination(event, profileId, fileId, quote)
        if (now.session !== before.session || now.draft !== before.draft || now.revision !== before.revision || now.output !== before.output
          || now.cwd !== before.cwd || now.project !== before.project || now.owner !== before.owner
          || now.guest?.name !== before.guest?.name || now.relay !== before.relay || now.recipient !== before.recipient
          || now.confirmRecipient !== before.confirmRecipient || now.selectionRevision !== before.selectionRevision || now.openRevision !== before.openRevision) {
          throw new Error('The session or selection changed. Select the text again.')
        }
        return now
      }
      const { response } = await dialog.showMessageBox(window, { type: 'question', title: 'Quote in prompt',
        message: 'Is the idle CLI prompt visible in “' + before.title + '”?',
        detail: (before.confirmRecipient || (before.guest && !quote.target.lastSessionId)
          ? 'Confirm this is the intended conversation. Desktop cannot verify the current conversation.\n\n' : '')
          + 'Check that no menu or approval is open. The selection will be added to the draft without sending it.',
        buttons: ['Cancel', 'Quote in prompt'], defaultId: 0, cancelId: 0, noLink: true })
      if (response !== 1) return ''
      let text: string
      if (before.guest) {
        const verifyCheckout = async () => {
          recheck()
          const { guest } = await trustedFile(profileId, fileId, 'explicit')
          recheck()
          if (!guest || guest.root !== before.cwd || wslKey(guest) !== quote.root) throw new Error('The Linux checkout changed. Reopen the file.')
        }
        await verifyCheckout()
        const source = await wsl.forSession(profileId, before.cwd).call({ op: 'quote-source', path: quote.path, revision: quote.revision })
        if (source.path !== quote.path || typeof source.text !== 'string') throw new Error('The file changed. Select the text again.')
        text = composeFileQuote(quote.path, source.text, quote)
        await verifyCheckout()
      } else text = await readFileQuote(before.project, before.cwd, quote)
      const now = recheck()
      if (before.guest) wslReviewIntents.get(now.session)?.invalidate()
      writePromptPaste(now.id, now.session, taskPasteSequence((now.draft.empty ? '' : '\n\n') + text))
      return 'Quote added. Review the draft before sending.'
    } catch (error) {
      return error instanceof Error && !('code' in error) ? error.message : 'Could not read the file. Select the text again.'
    } finally { requestingToolPrompts.delete(key) }
  })

  ipcMain.handle('desktop:file-read', async (event, profileId: unknown, toolTabId: unknown, known: unknown, reload: unknown, poll: unknown): Promise<FileViewResult> => {
    assertFileTabSender(event, profileId, toolTabId)
    const background = poll === true && reload !== true
    const { file, trusted, guest, workspace } = await trustedFile(profileId, toolTabId, reload === true ? 'explicit' : background ? 'poll' : 'passive')
    const revision = typeof known === 'string' && known.length <= 64 ? known : null
    // `guest.root` is the workspace's folder or a worktree Linux has just confirmed: the read is rooted in that folder.
    if (guest && typeof profileId === 'string' && typeof toolTabId === 'string') {
      const client = reload === true ? wsl.forSession(profileId, guest.root)
        : background ? connectedFileClient(profileId, guest.root) : await wsl.passive(profileId, guest.root)
      const raw = await client.call({ op: 'read', path: file.path, known: revision, ...(background ? { poll: true } : {}) })
      const result = raw.status === 'email-bytes' ? await previewWslEmail(file.path, raw) : raw
      assertFileTabSender(event, profileId, toolTabId)
      const current = projectTools().fileTab(profileId, toolTabId)
      if (current.root !== file.root || current.path !== file.path) return { status: 'root-missing' }
      // Use only the existing read and local name checks for the button. No share or distribution probes.
      const supported = process.platform === 'win32' && !!wslCopyPath(guest, file.path)
      if (result.status === 'ok') {
        result.copyable = supported && validCopySize(result.size)
        const kind = result.kind === 'other' && result.reason === 'too-large' ? result.viewer : result.kind
        result.openable = result.openable && supported && wslOpenable(guest, file.path, result.size, kind)
        if (!supported) result.windowsPathError = 'Windows needs compatible names and a path of up to 259 characters. Use Copy path to work in Linux.'
      }
      if (result.status === 'unchanged') {
        if (supported) delete result.copyable // The displayed revision already includes size.
        else result.copyable = false
      }
      return result
    }
    if (!trusted) return { status: 'root-missing' }
    const result = await readFileView(file.root, file.path, revision)
    // Workspace membership can change independently of the file. Keep the viewer's cached bytes and zoom.
    if (result.status === 'ok' || result.status === 'unchanged') {
      result.copyable = Boolean(workspace && (await workspaceFolderEntry(file.root, file.path, 'file')).ok)
    }
    return result
  })
}

let openingEmailAttachment = false

export function registerFileAssetIpc(): void {
  ipcMain.handle('desktop:file-open-email-attachment', async (event, profileId: unknown, toolTabId: unknown, digest: unknown, index: unknown): Promise<void> => {
    assertFileTabSender(event, profileId, toolTabId)
    if (typeof profileId !== 'string' || typeof toolTabId !== 'string' || typeof digest !== 'string' || typeof index !== 'number') throw new Error('Invalid attachment request')
    if (openingEmailAttachment) throw new Error('An email attachment is already opening')
    openingEmailAttachment = true
    try {
      const wslFile = projectTools().fileTab(profileId, toolTabId).root.startsWith('wsl:')
      const assertCurrent = wslFile ? bindFileSelection(event, profileId, toolTabId) : undefined
      const { file, trusted, guest } = await trustedFile(profileId, toolTabId, 'explicit')
      if (!trusted && !guest) throw new Error('The email is no longer available')
      let revision: string | undefined
      const readAttachment = async () => {
        if (!guest) return readEmailAttachment(file.root, file.path, digest, index)
        assertCurrent?.()
        const raw = await wsl.forSession(profileId, guest.root).call({ op: 'read', path: file.path, known: null })
        if (raw.status !== 'email-bytes') return null
        revision = raw.revision
        return emailAttachmentFromBytes(file.path, checkedWslEmail(file.path, raw), digest, index)
      }
      const attachment = await readAttachment()
      if (!attachment) throw new Error('This attachment cannot be opened. Reload the email if it changed.')
      assertCurrent?.()
      await openStagedEmailAttachment(app.getPath('userData'), attachment, async path => {
        const current = await trustedFile(profileId, toolTabId, 'explicit')
        if (current.file.root !== file.root || current.file.path !== file.path) throw new Error('The email is no longer available')
        if (guest) {
          if (!current.guest || !revision || (await wsl.forSession(profileId, guest.root).call({
            op: 'read', path: file.path, known: revision,
          })).status !== 'unchanged') throw new Error('Reload the email and try again.')
          assertCurrent?.()
        } else if (!current.trusted) throw new Error('The email is no longer available')
        assertFileTabSender(event, profileId, toolTabId)
        return shell.openPath(path)
      })
    } finally { openingEmailAttachment = false }
  })
  ipcMain.handle('desktop:file-asset', async (event, profileId: unknown, toolTabId: unknown, href: unknown): Promise<string | null> => {
    assertFileTabSender(event, profileId, toolTabId)
    if (typeof profileId !== 'string' || typeof toolTabId !== 'string' || typeof href !== 'string' || !href || href.length > 2048) return null
    const source = await trustedFile(profileId, toolTabId, 'poll').catch(() => null)
    if (!source) return null
    const { file, trusted, guest } = source
    if (!guest) return trusted ? readFileAsset(file.root, file.path, href) : null
    const data = await wsl.existingSession(profileId, guest.root)?.call({ op: 'file-asset', path: file.path, href })
    assertFileTabSender(event, profileId, toolTabId)
    const current = projectTools().fileTab(profileId, toolTabId)
    return current.root === file.root && current.path === file.path && typeof data === 'string'
      && /^data:image\/(?:png|jpeg|gif|webp|bmp|x-icon|avif);base64,[A-Za-z0-9+/]+=*$/.test(data) ? data : null
  })
  ipcMain.handle('desktop:viewer-asset', async (event, kind: unknown, filename: unknown): Promise<Uint8Array> => {
    // PDF resources, for a File tab in the main window or in its own window.
    assertTrustedIpcSender(event)
    if (toolWindows.forSender(event.sender)?.kind !== 'file') panelActor(event)
    return readViewerAsset(rendererPath('pdf'), kind, filename)
  })
  ipcMain.handle('desktop:file-watch', async (event, profileId: unknown, toolTabId: unknown, on: unknown): Promise<void> => {
    assertTrustedIpcSender(event)
    if (event.sender !== mainWindow?.webContents && !documentActor(event.sender) && !toolWindows.forSender(event.sender)) throw new Error('File tabs belong to the window that shows them')
    if (typeof profileId !== 'string' || typeof toolTabId !== 'string') throw new Error('Invalid file tab')
    // Stopping never fails: the panel stops watching as it goes away, which can be after its tab closed. Main ignores a
    // start or stop from a window that no longer shows the tab, and checks again once the file is resolved.
    if (on !== true) { projectTools().watchFile(profileId, toolTabId, null, event.sender.id); return }
    const { file, trusted } = await trustedFile(profileId, toolTabId)
    projectTools().watchFile(profileId, toolTabId, trusted ? hostPath.resolve(file.root, file.path) : null, event.sender.id)
  })
}

// The clipboard is shared by all File windows. A later copy supersedes an older one still checking the disk.
let fileCopyRequest = 0
let fileViewerRequest = 0

export function registerFileCommandIpc(): void {
  ipcMain.handle('desktop:file-command', async (event, profileId: unknown, toolTabId: unknown, command: unknown, revision: unknown): Promise<void> => {
    assertFileTabSender(event, profileId, toolTabId)
    const request = command === 'copy-file' || command === 'copy-path' ? ++fileCopyRequest : null
    const assertLatest = () => {
      if (request !== fileCopyRequest) throw new Error('A newer copy replaced this request.')
    }
    const windowsView = (command === 'open' || command === 'reveal') && typeof profileId === 'string' && typeof toolTabId === 'string'
      && projectTools().fileTab(profileId, toolTabId).root.startsWith('wsl:')
    if (command === 'copy-file' || windowsView) {
      if (typeof profileId !== 'string' || typeof toolTabId !== 'string' || typeof revision !== 'string' || revision.length !== 64) throw new Error('Reload the file and try again.')
      const viewer = windowsView ? ++fileViewerRequest : null
      const selected = bindFileSelection(event, profileId, toolTabId)
      const assertCurrent = () => {
        if (viewer === null) assertLatest()
        else if (viewer !== fileViewerRequest) throw new Error('A newer viewing request replaced this one.')
        selected()
      }
      const { file, workspace, guest } = await trustedFile(profileId, toolTabId, 'explicit')
      if (guest) {
        const target = { ...guest }
        if (!wslCopyPath(target, file.path)) throw new Error('Windows cannot use this path. Check the names and the 259-character limit, or use Copy path in Linux.')
        const path = await verifiedWslPath(target, file.path, command, async () => {
          assertCurrent()
          const current = await trustedFile(profileId, toolTabId, 'explicit')
          if (!current.guest || current.guest.name !== target.name || wslKey(current.guest) !== wslKey(target)
            || current.file.path !== file.path) throw new Error('Select the WSL file again.')
          assertCurrent()
          const client = wsl.forSession(profileId, target.root)
          return command === 'reveal'
            ? client.call({ op: 'reveal-size', path: file.path, revision })
            : client.call({ op: 'file-proof', path: file.path, revision, forOpen: command === 'open' })
        }, checkDistribution, assertCurrent)
        assertCurrent()
        if (command === 'copy-file') return writeFileReference(path)
        if (command === 'reveal') return shell.showItemInFolder(path)
        const failure = await shell.openPath(path)
        if (failure) throw new Error('Windows could not open this WSL file. Check the default app and share, or use Reveal in Explorer.')
        return
      }
      if (windowsView) throw new Error('The WSL worktree is unavailable. Reopen the file.')
      if (!workspace) throw new Error(file.root.startsWith('wsl:')
        ? 'The WSL worktree is unavailable. Reopen the file.'
        : 'Copy file is only available for local workspace files.')
      return copyWorkspaceFile(file.root, file.path, revision, async () => {
        assertCurrent()
        const current = await trustedFile(profileId, toolTabId)
        if (!current.workspace || current.file.root !== file.root || current.file.path !== file.path) throw new Error('Select the file again.')
      }, assertCurrent)
    }
    const { file, trusted, guest } = await trustedFile(profileId, toolTabId, 'explicit')
    if (guest) {
      if (command !== 'copy-path') throw new Error('Open this file from the Linux terminal.')
      assertLatest()
      await clipboard.writeText(posix.join(guest.root, file.path))
      return
    }
    const resolved = trusted ? await resolveInRoot(file.root, file.path) : null
    if (!resolved?.ok) throw new Error('The file is no longer available')
    if (command === 'reveal') shell.showItemInFolder(resolved.absolute)
    else if (command === 'copy-path') {
      assertLatest()
      await clipboard.writeText(resolved.absolute)
    } else if (command === 'open') {
      // Only files the panel can show are opened, and never programs or scripts; the panel offers Reveal in folder for the rest.
      const openable = await fileOpenable(file.root, file.path)
      if (!openable) throw new Error('This kind of file is not opened from here. Use Reveal in folder.')
      const failure = await shell.openPath(openable)
      if (failure) throw new Error(failure)
    } else throw new Error('Unknown file command')
  })
}
