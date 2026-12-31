// The Git panel in real Electron: the real React panel, the real preload bridge and IPC, a real GitService and real git.
// Drives it with native mouse input against three throwaway repositories and saves a screenshot.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const storageOnly = process.argv.includes('--worktree-storage')
const cursorOnly = process.argv.includes('--cursor-context')
const navigationOnly = process.argv.includes('--change-navigation')
const refreshNotes = process.argv.includes('--refresh-notes')
const activeSession = process.argv.includes('--active-session')
const wslResubscribe = process.argv.includes('--wsl-resubscribe')
const subscriptionOnly = process.argv.includes('--subscription-recovery')
const artifacts = resolve(refreshNotes ? 'test-results/git-refresh-notes' : navigationOnly ? 'test-results/git-change-navigation' : storageOnly ? 'test-results/git-worktree-storage' : activeSession ? 'test-results/git-active-session' : cursorOnly ? 'test-results/git-cursor-context'
  : wslResubscribe ? 'test-results/git-wsl-resubscribe' : subscriptionOnly ? 'test-results/git-subscription-recovery' : 'test-results/git-panel')
const delay = ms => new Promise(accept => setTimeout(accept, ms))
const PROFILE = '0123456789abcdef'
const GIT_TAB = '11111111-1111-4111-8111-111111111111'

if (!process.versions.electron) {
  const { build } = await import('esbuild')
  await mkdir(artifacts, { recursive: true })
  await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: false }))
  await build({ stdin: { contents: `
    import { createRoot } from 'react-dom/client';
    import { useState } from 'react';
    import { GitPanel } from './src/renderer/components/GitPanel';
    import { ToolPanelWorkspace } from './src/renderer/components/ToolPanelWorkspace';
    import { TerminalPane } from './src/renderer/components/TerminalPane';
    import { UnsentInput } from './src/renderer/components/UnsentInput';
    import { readGitCursorContext, requestGitCursorContext } from './src/renderer/git-cursor-context';
    import './src/renderer/styles.css';
    window.__inserted = [];
    window.__cursorContext = tabId => readGitCursorContext(tabId);
    window.__cursorRequest = tabId => requestGitCursorContext(tabId);
    window.addEventListener('copilot-desktop:insert-prompt', event => {
      if (window.__refuseInsert) { event.stopImmediatePropagation(); return; }
      event.preventDefault(); window.__inserted.push(event.detail);
    });
    function Harness() {
      const [open, setOpen] = useState(true);
      const [target, setTarget] = useState('tab-1');
      const [terminal, setTerminal] = useState(false);
      const [availability, setAvailability] = useState('running');
      const [linux, setLinux] = useState(null);
      window.__setLinux = setLinux;
      const [host, setHost] = useState('single');
      window.__setHost = setHost;
      const [sessionWorktree, setSessionWorktree] = useState(null);
      const [tool, setTool] = useState('git');
      const [profile, setProfile] = useState('${PROFILE}');
      window.__setProfile = setProfile;
      const [unsent, setUnsent] = useState();
      window.__setUnsent = setUnsent;
      window.__setTarget = setTarget;
      window.__setAvailability = setAvailability;
      window.__setWorktree = setSessionWorktree;
      window.__setTool = setTool;
      window.__showTerminal = () => setTerminal(true);
      if (${activeSession}) return <ToolPanelWorkspace open chatTab={null}
        desktop={{activeProfileId:profile, activeTabId:target, profiles:[{id:'${PROFILE}',name:'Project',path:linux ? null : '/tmp/project',wsl:linux && {name:'Ubuntu',root:'/tmp/project'}}],
          tabs:['tab-1','tab-2','other-project'].map(id=>({id,title:id,...linux,status:id===target && availability!=='popped'?availability:'running',workspaceProfileId:id==='other-project'?'other':'${PROFILE}'})),
          multipleDocuments:host!=='single', windowSessionId:host==='document'?target:undefined,
          poppedOutTabIds:availability==='popped'?[target]:[]}}
        tools={{global:{tabs:[]},projects:[{profileId:'${PROFILE}',browserProfileId:'profile',overrides:'shared',visible:true,width:600,activeId:tool,
          tabs:[{id:'git',kind:'git',title:'Git'},{id:'browser',kind:'browser',title:'Browser',resource:'tool:browser',pageId:1}]}],connections:[]}}
        obscured={false} act={()=>{}}><div data-active-session={target ?? ''} data-active-profile={profile}>CLI</div></ToolPanelWorkspace>;
      return open
        ? <><div style={{ width: '100%', minWidth: 0, display: ${navigationOnly || wslResubscribe} && tool !== 'git' ? 'none' : 'flex' }}><GitPanel active={tool === 'git'} wsl={${wslResubscribe}} toolTabId={${wslResubscribe || cursorOnly || refreshNotes} ? "${GIT_TAB}" : undefined}
          profileId="${PROFILE}" promptTarget={{ id: target, title: 'Main session', canSendLine: availability === 'running' || availability === 'cli-only', gitNotesReady: ${wslResubscribe || refreshNotes} && availability === 'running' }}
          onClose={() => setOpen(false)} sessionWorktreePath={sessionWorktree} /></div>
            <UnsentInput tab={{ id: 'tab-1', unsentInput: unsent }} />
            {terminal && <div style={{ width: 480, flexShrink: 0, position: 'relative' }}><TerminalPane tabId={target} active sessionProcessId={1} /></div>}</>
        : <p id="closed">closed</p>;
    }
    createRoot(document.getElementById('root')).render(<Harness />);
  `, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, platform: 'browser', jsx: 'automatic', outfile: join(artifacts, 'fixture.js') })
  await writeFile(join(artifacts, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="fixture.css"></head><body><div id="root" style="display:flex;height:100vh;width:100vw"></div><script src="fixture.js"></script></body></html>')
  const directory = await mkdtemp(join(tmpdir(), 'git-panel-check-'))
  const env = { ...process.env, GIT_PANEL_CHECK_DIR: directory, GIT_PANEL_CHECK_ARTIFACTS: artifacts }
  delete env.ELECTRON_RUN_AS_NODE
  const flags = process.argv.slice(2).filter(flag => ['--change-navigation', '--worktree-storage', '--cursor-context', '--active-session', '--subscription-recovery', '--wsl-resubscribe', '--refresh-notes'].includes(flag))
  // Fractional display scaling can round the exact content sizes these checks request.
  const scale = !flags.length || refreshNotes || navigationOnly ? ['--force-device-scale-factor=1'] : []
  // In a hidden Linux window, Page Down (default) and Home (WSL resubscription) can start a scroll animation that never advances.
  const scroll = (!flags.length || wslResubscribe) && process.platform === 'linux' ? ['--disable-smooth-scrolling'] : []
  const child = spawn((await import('electron')).default, [...scale, ...scroll, fileURLToPath(import.meta.url), ...flags], { env, stdio: 'inherit', windowsHide: true })
  const timer = setTimeout(() => child.kill(), subscriptionOnly ? 120_000 : 360_000)
  try {
    const code = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', accept) })
    assert.equal(code, 0, 'Git panel check failed')
    assert.equal(JSON.parse(await readFile(join(artifacts, 'result.json'), 'utf8')).passed, true)
    console.log(navigationOnly ? 'Git Whole file change navigation passed.' : storageOnly ? 'Git panel: on-demand worktree storage, cancellation and recovery safeguards passed.' : activeSession ? 'Project tools: current-session prompt delivery, session switching, no destination UI and unavailable-session guards passed.' : cursorOnly ? 'Git cursor context: native pointer, terminal Enter, preload IPC, target isolation and invalidation passed.'
      : refreshNotes ? 'Git panel: bounded notes, location jumps, reattachment, scoped refresh and history passed.'
      : wslResubscribe ? 'Git panel: WSL diff scroll, comments and failed write feedback survive resubscription.'
      : subscriptionOnly ? 'Git panel: navigation lifecycle and subscription recovery work in Electron.'
        : 'Git panel: repositories, changes, diffs, history, trust review, add-to-prompt, live refresh, subscription recovery and teardown all work in Electron.')
  } finally {
    clearTimeout(timer)
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {})
  }
} else {
  const { app, BrowserWindow, Menu, ipcMain } = await import('electron')
  const directory = process.env.GIT_PANEL_CHECK_DIR
  const out = process.env.GIT_PANEL_CHECK_ARTIFACTS
  const workspace = join(directory, 'workspace')
  app.setPath('userData', join(directory, 'userdata'))
  void run().catch(async error => {
    console.error(error)
    await writeFile(join(out, 'result.json'), JSON.stringify({ passed: false, error: String(error) })).catch(() => {})
    app.exit(1)
  })

  async function run() {
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    process.env.GIT_CONFIG_GLOBAL = join(directory, 'gitconfig')
    await mkdir(workspace, { recursive: true })
    await writeFile(join(directory, 'gitconfig'), '[user]\n\tname = Check\n\temail = check@example.com\n[init]\n\tdefaultBranch = main\n')
    const git = (cwd, ...args) => execFileSync('git', args, { cwd, env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    const stopOnConflict = async repo => {
      git(repo, 'branch', 'recovery-conflict')
      await writeFile(join(repo, 'a.txt'), 'ours\n')
      git(repo, 'commit', '-qam', 'Our version')
      git(repo, 'switch', '-q', 'recovery-conflict')
      await writeFile(join(repo, 'a.txt'), 'theirs\n')
      git(repo, 'commit', '-qam', 'Their version')
      git(repo, 'switch', '-q', '-')
      assert.throws(() => git(repo, 'merge', 'recovery-conflict'), { status: 1 })
    }
    // These focused checks only use alpha. Skip the unrelated history and trust fixtures.
    const singleRepo = storageOnly || navigationOnly || refreshNotes
    for (const name of singleRepo ? ['alpha'] : ['alpha', 'beta', 'gamma']) {
      const repo = join(workspace, name)
      await mkdir(repo)
      git(repo, 'init', '-q')
      await writeFile(join(repo, 'a.txt'), 'one\n')
      // Enough lines that a change at the end leaves the first line out of the usual diff's context.
      const prefix = wslResubscribe && name === 'alpha' ? ('x'.repeat(550) + '\n').repeat(1000) : ''
      await writeFile(join(repo, 'b.txt'), `bee\n${prefix}${Array.from({ length: 8 }, (_, index) => `filler ${index + 1}\n`).join('')}`)
      git(repo, 'add', '.')
      git(repo, 'commit', '-q', '-m', `init ${name}`)
    }
    const beta = join(workspace, 'beta')
    const alpha = join(workspace, 'alpha')
    git(alpha, 'config', 'core.filemode', 'false')
    await writeFile(join(alpha, 'a.txt'), 'one\ntwo\npreview A\npreview B\n') // multiple changed lines for the short-window check
    const additions = refreshNotes ? Array.from({ length: 40 }, (_, i) => 'addition ' + i + '\n').join('') : ''
    await writeFile(join(alpha, 'b.txt'), `${await readFile(join(alpha, 'b.txt'), 'utf8')}buzz\n${additions}`); git(alpha, 'add', 'b.txt') // staged change
    if (wslResubscribe) {
      await writeFile(join(alpha, 'reading.txt'), Array.from({ length: 260 }, (_, i) => `row ${i + 1} ${'wide '.repeat(30)}\n`).join(''))
      await writeFile(join(alpha, 'new2.txt'), 'another match')
      await writeFile(join(alpha, 'other.txt'), 'not a match')
    }
    await writeFile(join(alpha, 'new.txt'), 'hello\n')               // untracked
    const delta = join(workspace, 'delta')
    if (navigationOnly) {
      const lines = Array.from({ length: 900 }, (_, index) => `line ${index + 1}\n`)
      lines[24] = 'wide '.repeat(100) + '\n'
      await writeFile(join(alpha, 'navigation.txt'), lines.join(''))
      await writeFile(join(alpha, 'gaps.txt'), lines.join(''))
      await writeFile(join(alpha, 'limited.txt'), 'same\n'.repeat(4010))
      git(alpha, 'add', 'navigation.txt', 'gaps.txt', 'limited.txt')
      git(alpha, 'commit', '-qm', 'navigation baseline', '--', 'navigation.txt', 'gaps.txt', 'limited.txt')
      const gaps = lines.slice()
      gaps[299] = 'gap A\n'
      gaps[599] = 'gap B\n'
      gaps[799] = 'gap C\n'
      await writeFile(join(alpha, 'gaps.txt'), gaps.join(''))
      lines[0] = 'first edit\n'
      lines[1] += 'nearby addition\n'
      lines[449] = lines[450] = ''
      lines[674] += 'later addition\n'
      lines[897] = 'near the end\n'
      lines[899] = ''
      await writeFile(join(alpha, 'navigation.txt'), lines.join(''))
      await writeFile(join(alpha, 'limited.txt'), 'first\n' + 'same\n'.repeat(4010) + 'past the limit\n')
      await writeFile(join(alpha, 'empty.txt'), '')
      await writeFile(join(alpha, 'added.txt'), Array.from({ length: 600 }, (_, i) => `added ${i + 1}\n`).join(''))
    } else if (!singleRepo) {
      git(beta, 'checkout', '-qb', 'other-tip')
      git(beta, 'commit', '--allow-empty', '-qm', 'Other branch message')
      git(join(workspace, 'gamma'), 'config', 'core.sshCommand', 'ssh -i check') // needs review
      // A second setting hides a command behind 220 spaces: the review card must show all of it.
      git(join(workspace, 'gamma'), 'config', 'filter.review.clean', `cat${' '.repeat(220)}; echo HIDDEN-COMMAND > review-marker.txt`)

      // delta: 120 commits for history paging, and 31 staged files for the commit-message prompt.
      await mkdir(delta)
      git(delta, 'init', '-q')
      let stream = ''
      for (let index = 1; index <= 120; index++) {
        const message = `commit ${index}`
        stream += `commit refs/heads/main\ncommitter Check <check@example.com> ${1_700_000_000 + index} +0000\ndata ${message.length}\n${message}\n${index === 1 ? 'M 100644 inline base.txt\ndata 5\nbase\n' : ''}\n`
      }
      execFileSync('git', ['fast-import', '--quiet'], { cwd: delta, env: process.env, input: stream, stdio: 'pipe' })
      git(delta, 'reset', '-q', '--hard', 'main')
      for (let index = 0; index < 31; index++) await writeFile(join(delta, `extra-${index}.txt`), `extra ${index}\n`)
      git(delta, 'add', '.')
    }

    const { GitService } = await import('../dist/src/main/git-service.js')
    const { GitRunner, resolveGitExecutable } = await import('../dist/src/main/git-runner.js')
    const { discoverRepos } = await import('../dist/src/main/git-discovery.js')
    const { GitTrustStore } = await import('../dist/src/main/git-trust.js')
    const { registerGitIpc } = await import('../dist/src/main/git-ipc.js')
    await app.whenReady()
    Menu.setApplicationMenu(null)
    const executable = await resolveGitExecutable()
    assert.ok(executable, 'git is required')
    let window
    // A branch switch rewrites files: the check plays the session-activity gate and the native confirmation.
    let agentBusy = false
    const reportedWorktrees = []
    let storageTools
    let duringRecovery
    let confirmAnswer = true
    const confirmations = []
    // Discard saves copies here and "trashes" into a folder (the check never touches the real Recycle Bin).
    const copies = join(directory, 'discard-copies')
    const bin = join(directory, 'bin')
    await mkdir(copies, { recursive: true }); await mkdir(bin, { recursive: true })
    const { rename } = await import('node:fs/promises')
    let beforeDiscovery
    let alphaOnly = false
    const service = new GitService({
      discover: (folder, options) => {
        const before = beforeDiscovery
        beforeDiscovery = undefined
        before?.()
        // The WSL reading and editing checks repeatedly release the last subscription. Run Git only
        // in alpha during those checks, then restore the other repositories before opening Overview.
        return discoverRepos(folder, alphaOnly ? { ...options, skipNames: new Set(['beta', 'delta', 'gamma']) } : options)
      },
      sessionActivity: () => agentBusy ? { busy: true, detail: '"Main session" is working' } : { busy: false, detail: '' },
      sessionWorktrees: () => reportedWorktrees,
      liveSessionFolders: () => reportedWorktrees,
      storageTerminalFolders: () => storageTools?.storageTerminalFolders() ?? [],
      withStorageWorktree: async (_folder, run) => { await duringRecovery?.(); return run() },
      confirm: async (_profileId, request) => { confirmations.push(request); return confirmAnswer },
      snapshotDirectory: copies,
      trash: async absolute => { await rename(absolute, join(bin, `${Date.now()}-${absolute.split(/[\\\\/]/).pop()}`)) },
      getRuntime: async () => ({ executable, runner: new GitRunner({ gitPath: executable.path, gitVersion: executable.version, hooksDirectory: join(directory, 'no-hooks') }) }),
      trustStore: new GitTrustStore(join(directory, 'git-trust.json')),
      resolveProject: id => id === PROFILE ? workspace : null,
      onChanged: (_subscriber, profileId, view) => { if (window && !window.isDestroyed()) window.webContents.send('desktop:git-changed', { profileId, view }) },
      onProgress: (_subscriber, profileId, event) => { if (window && !window.isDestroyed()) window.webContents.send('desktop:git-progress', { profileId, event }) },
      debounceMs: 20, fallbackMs: 120_000,
    })
    const terminalWrites = []
    let resolveRequests = 0
    ipcMain.handle('desktop:git-resolve', (event, profileId, repoId) => {
      service.repoFolder(event.sender.id, profileId, repoId)
      resolveRequests++
      return { result: 'sent' }
    })
    let releaseContext, contextWaiting = false, contextGate = null
    const holdContext = () => {
      contextWaiting = false
      contextGate = new Promise(resolve => { releaseContext = () => { contextGate = null; resolve() } })
    }
    const waitContext = async () => { if (contextGate) { contextWaiting = true; await contextGate } }
    const originalDiff = service.getDiff.bind(service)
    let diffReads = 0
    service.getDiff = async (...args) => { diffReads++; const result = await originalDiff(...args); await waitContext(); return result }
    let acceptCursorContext = true
    ipcMain.handle('desktop:get-tab-snapshot', () => ({ sequence: 0, data: '\x1b[?2004h> ' }))
    ipcMain.handle('desktop:resize-tab', () => undefined)
    ipcMain.handle('desktop:write-tab', (_event, tabId, data, context) => {
      terminalWrites.push({ tabId, data, context })
      return { gitCursorContextAttached: acceptCursorContext && data === '\r' && context !== undefined }
    })
    if (activeSession) {
      const browser = { activePageId:1, pages:[{id:1,title:'Browser',url:'http://localhost/'}],url:'http://localhost/',view:'page',zoomFactor:1,
        loading:false,canGoBack:false,canGoForward:false,devtools:false,error:null,history:[],sitePermissions:[],network:[],
        console:[{id:1,pageId:1,timestamp:'now',level:'error',message:'fixture error',source:'fixture',line:1}],
        recordingConsole:true,recordingNetwork:true,preserveConsole:true,preserveNetwork:true }
      ipcMain.handle('desktop:browser-state', () => browser)
      ipcMain.handle('desktop:browser-open', () => browser)
      ipcMain.handle('desktop:browser-bounds', () => undefined)
      ipcMain.handle('desktop:browser-action', () => browser)
      ipcMain.handle('desktop:browser-screenshot', async () => { await waitContext(); return { redacted: false } })
      ipcMain.handle('desktop:browser-pick', async () => { await waitContext(); return 'Selected element' })
    }
    window = new BrowserWindow({ width: activeSession ? 1200 : cursorOnly ? 1_000 : 460, height: 900, show: false, webPreferences: {
      preload: join(process.cwd(), 'dist', 'src', 'preload', 'preload.cjs'), contextIsolation: true, sandbox: true, nodeIntegration: false } })
    let drafts, holdStatus, prepared, removeNote
    let sends = 0, preparing = false, notesRequest, refuseQuestion = false
    let stagedNotesReads = 0, readingNotes
    let noteAbove = true
    let unsentText = '', dismissedUnsent
    const lineRequests = []
    const noteAttempts = []
    let refuseNote = false
    let navigationNoteLine = 120, navigationNoteSize = 8
    if (navigationOnly) {
      window.webContents.setBackgroundThrottling(false)
      ipcMain.handle('desktop:git-notes-get', (_event, _profile, _repo, path, _staged, whole) => ({
        notes: path === 'navigation.txt' && whole ? [{
          id: 'navigation', side: 'new', startLine: navigationNoteLine, endLine: navigationNoteLine,
          body: 'Inline note\n'.repeat(navigationNoteSize), thread: [],
        }] : [],
      }))
    }
    if (wslResubscribe || activeSession || cursorOnly || refreshNotes) {
      window.webContents.setBackgroundThrottling(false)
      ipcMain.handle('desktop:git-line-ask', (_event, report, tabId, anchor, question) => {
        const request = { report, tabId, anchor, question, ...Promise.withResolvers() }
        lineRequests.push(request)
        return request.promise
      })
      if (!refreshNotes) ipcMain.handle('desktop:git-diff-context', () => null)
      ipcMain.handle('desktop:git-drafts-read', () => null)
      ipcMain.handle('desktop:git-drafts', (_event, _profile, _tab, data) => { drafts = data })
    }
    let notesReadError, notesReads = 0
    if (!navigationOnly && !refreshNotes && !wslResubscribe) {
      ipcMain.handle('desktop:git-notes-get', () => {
        notesReads++
        if (notesReadError) throw new Error(notesReadError)
        return { notes: [], withheldReason: null }
      })
    }
    if (!refreshNotes) ipcMain.handle('desktop:git-notes-overview', () => ({ repoFolder: '', files: [], moreFiles: 0, summary: null }))
    let checkRefresh
    if (refreshNotes) {
      const { registerRefreshCheck } = await import('./git-panel-notes-check.mjs')
      checkRefresh = await registerRefreshCheck({ ipcMain, service, directory, window, profileId: PROFILE })
    }
    if (wslResubscribe) {
      const { GitDiffNotesService } = await import('../dist/src/main/git-diff-notes.js')
      const notes = new GitDiffNotesService({
        userData: directory,
        resolveTab: () => ({ ownerId: 'tab-1', detached: false }),
        canAccessSharedTab: () => true,
        sessionExists: () => true,
        tabOwner: () => ({ ownerId: 'tab-1' }),
        openReads: (profile, reader) => service.subscribe(reader, profile),
        closeReads: (profile, reader) => service.unsubscribe(reader, profile),
        resolveRepoFolder: async (profile, sender, repo) => ({ folder: service.repoFolder(sender, profile, repo), name: 'alpha' }),
        readRepoStatus: async (profile, sender, repo) => {
          const status = await service.getStatus(sender, profile, repo)
          if (holdStatus) { preparing = true; await holdStatus.promise }
          return status
        },
        readRepoDiff: (profile, sender, repo, ...args) => service.getNotesDiff(sender, profile, repo, ...args),
        onChanged: payload => { if (seeded) window.webContents.send('desktop:git-notes-changed', payload) },
      })
      let seeded = false
      ipcMain.handle('desktop:git-notes-get', async (event, profileId, repoId, path, staged, wholeFile, threadDiffHash) => {
        if (path === 'reading.txt') {
          if (readingNotes) { readingNotes.waiting = true; await readingNotes.promise }
          // The lower note tells us when the response has rendered even if the upper one was removed.
          const notes = [{ id: 'below', side: 'new', startLine: 200, endLine: 200, body: 'Later in the file', thread: [] }]
          if (noteAbove) notes.unshift({ id: 'reading', side: 'new', startLine: 10, endLine: 10, body: 'Explanation\n'.repeat(25), thread: [] })
          return { notes }
        }
        if (path === 'b.txt' && staged) {
          if (++stagedNotesReads === 1) return { notes: [], withheldReason: 'unavailable' }
          return notes.getFileNotes(profileId, event.sender.id, repoId, path, staged, wholeFile, threadDiffHash)
        }
        if (path !== 'a.txt' || staged) return { notes: [] }
        if (!seeded) {
          notes.reportDiffContext(event.sender.id, { profileId, toolTabId: GIT_TAB, repoId, path, staged, wholeFile })
          const { contextId } = await notes.handleCliRequest('session', profileId, 'tab-1', { action: 'current' })
          const result = await notes.handleCliRequest('session', profileId, 'tab-1', { action: 'add', contextId,
            notes: [{ side: 'new', startLine: 2, endLine: 2, body: 'A note about the change' }] })
          assert.equal(result.added.length, 1)
          seeded = true
        }
        return notes.getFileNotes(profileId, event.sender.id, repoId, path, staged, wholeFile, threadDiffHash)
      })
      removeNote = notes.deleteNoteFromUi.bind(notes)
      ipcMain.handle('desktop:unsent-input', () => unsentText)
      ipcMain.handle('desktop:dismiss-unsent-input', (_event, _id, revision) => { dismissedUnsent = revision; return window.webContents.executeJavaScript('window.__setUnsent(undefined)') })
      ipcMain.handle('desktop:git-notes-request', (_event, report, tabId) => {
        notesRequest = { report, tabId, ...Promise.withResolvers() }
        return notesRequest.promise
      })
      ipcMain.handle('desktop:git-notes-ask', async (event, request) => {
        noteAttempts.push(request.question)
        if (refuseNote) return { result: 'refused', message: 'Note question refused.' }
        if (refuseQuestion) return { result: 'refused', message: 'Copilot is busy. Retry when it is idle.' }
        sends++
        prepared = await notes.createQuestionFromUi({ ...request, senderId: event.sender.id, recipientId: 'original' })
        try {
          await notes.markQuestionSubmitted(request.profileId, prepared.repoFolder, request.path, request.staged, prepared.note.id, prepared.questionId)
          return { result: 'sent', questionId: prepared.questionId } // Simulate only delivery to the CLI.
        } finally { prepared.release() }
      })
    }
    registerGitIpc({ ipcMain, service: () => service, assertTrustedSender: () => undefined, isMainWindowSender: event => event.sender.id === window.webContents.id })
    await window.loadFile(join(out, 'index.html'))

    const ui = code => window.webContents.executeJavaScript(code)
    const until = async (condition, label, timeout = refreshNotes ? 45_000 : wslResubscribe || navigationOnly ? 30_000 : 12_000) => {
      const ready = typeof condition === 'function' ? condition : () => ui(condition)
      const end = Date.now() + timeout
      while (Date.now() < end) { if (await ready()) return; await delay(40) }
      const text = await ui('document.body.innerText.slice(0, 1500)')
      throw new Error(`Timed out: ${label}\n--- panel text ---\n${text}`)
    }
    // Real Git operations can take over 30 seconds on a busy Windows host. Their completion
    // can be visible in the renderer or in the main process while the panel is hidden.
    const waitForGit = (condition, label) => until(condition, label, 90_000)
    const text = selector => ui(`(document.querySelector(${JSON.stringify(selector)}) || {}).innerText || ''`)
    const click = async (selector, modifiers = []) => {
      // A missing target is reported as a value, with what the panel was showing, so a failure says where it stopped.
      const point = await ui(`(() => {
        const element = document.querySelector(${JSON.stringify(selector)});
        if (!element) return { missing: document.body.innerText.slice(0, 1200) };
        element.scrollIntoView({ block: 'center' });
        const rect = element.getBoundingClientRect();
        return { x: Math.round(rect.left + rect.width / 2), y: Math.round(rect.top + rect.height / 2) };
      })()`)
      if (point.missing !== undefined) throw new Error(`No click target ${selector}. The panel showed:
${point.missing}`)
      window.webContents.sendInputEvent({ type: 'mouseMove', ...point })
      window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, modifiers, ...point })
      window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, modifiers, ...point })
    }
    const clickByText = async (selector, label) => {
      // Mark exactly one element, clearing any earlier mark, then click it with native input. It can still be on its way after the last click.
      const mark = () => ui(`(() => {
        for (const old of document.querySelectorAll('[data-click-target]')) old.removeAttribute('data-click-target');
        const element = [...document.querySelectorAll(${JSON.stringify(selector)})].find(candidate => candidate.innerText.includes(${JSON.stringify(label)}));
        if (!element) return false;
        element.setAttribute('data-click-target', '');
        return true;
      })()`)
      let found = await mark()
      for (const end = Date.now() + 5_000; !found && Date.now() < end; found = await mark()) await new Promise(resolve => setTimeout(resolve, 50))
      assert.ok(found, `no ${selector} containing ${label}`)
      await click('[data-click-target]')
    }
    const chooseRepo = async name => {
      if (!await ui('!!document.querySelector(".git-repos:popover-open")')) await click('.git-repo-switch')
      await until('!!document.querySelector(".git-repos:popover-open")', 'repository picker opened')
      // The list opens just under its button, not at the window's top-left corner.
      const placement = await ui(`(() => {
        const button = document.querySelector('.git-repo-switch').getBoundingClientRect()
        const list = document.querySelector('.git-repos').getBoundingClientRect()
        return { gap: list.top - button.bottom, overlaps: list.left <= button.right && list.right >= button.left }
      })()`)
      assert.ok(placement.gap >= 0 && placement.gap <= 8 && placement.overlaps, `repository list opens under its button: ${JSON.stringify(placement)}`)
      await clickByText('.git-repo', name)
    }
    // A hidden window does not repaint on its own, so a capture would show the previous frame. Paint, then capture.
    const screenshot = async name => {
      await ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      window.webContents.invalidate()
      await delay(250)
      await window.webContents.capturePage().then(image => writeFile(join(out, name), image.toPNG()))
    }
    const results = {}
    await ui('window.focus()')

    const pressDiffKey = (modifiers = [], keyCode = 'Return') => {
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
      if (keyCode === 'Return') window.webContents.sendInputEvent({ type: 'char', keyCode: '\r', modifiers })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    }
    const editor = 'document.querySelector(".git-diff-comment-input")'
    const replaceEditorText = async value => {
      await ui(`${editor}.focus(); ${editor}.select()`)
      await window.webContents.insertText(value)
      await until(`${editor}?.value === ${JSON.stringify(value)}`, 'editor accepts the complete text')
    }
    const checkDiffEditing = async () => {
      await until(`!!${editor} && ${editor}.title.includes("Enter")`, 'editor with shortcuts')
      assert.match(await text('.git-diff-shortcuts'), /Shift\+Enter or Alt\+Enter/)
      const attempts = () => lineRequests.length + noteAttempts.length
      const before = attempts()
      pressDiffKey()
      await until(`${editor}?.value === ""`, 'empty Enter keeps an empty draft')
      for (const modifier of ['shift', 'alt']) {
        for (const end of [2, 4]) {
          await replaceEditorText('abcdef')
          await ui(`${editor}.setSelectionRange(2, ${end})`)
          pressDiffKey([modifier])
          const expected = 'ab\n' + 'abcdef'.slice(end)
          await until(`${editor}?.value === ${JSON.stringify(expected)}`, modifier + ' replaces the selection with a single newline')
          assert.deepEqual(await ui(`[document.activeElement === ${editor}, ${editor}.selectionStart, ${editor}.selectionEnd]`), [true, 3, 3])
        }
        await replaceEditorText('x'.repeat(2000))
        await ui(`${editor}.setSelectionRange(1, 1)`)
        pressDiffKey([modifier])
        assert.equal(await ui(`${editor}.value`), 'x'.repeat(2000))
      }
      await replaceEditorText('first\nsecond')
      for (const options of [{ isComposing: true }, { keyCode: 229 }, { repeat: true }, { ctrlKey: true, altKey: true }]) {
        await ui(`${editor}.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...${JSON.stringify(options)} }))`)
      }
      await ui('window.__setAvailability("stopped")')
      await until('document.querySelector(".git-diff-shortcuts").innerText.includes("session")', 'unavailable target indicated')
      pressDiffKey()
      await ui('window.__setAvailability("running")')
      await until('document.querySelector(".git-diff-shortcuts").innerText.startsWith("Enter ")', 'target available again')
      assert.equal(await ui(`${editor}.value`), 'first\nsecond')
      assert.equal(attempts(), before, 'empty, composing, repeated, ambiguous and unavailable Enter never submit')
      pressDiffKey([], 'Escape')
      await until(`!${editor}`, 'Escape cancels editing')
    }

    // 1. The panel opens on the repository with changes and lists the others.
    if (navigationOnly) await until('!!document.querySelector(".git-entry")', 'navigation repository and file list ready', 60_000)
    else if (singleRepo) await until('!!document.querySelector(".git-tabs")', 'repository ready', 60_000)
    else await until('!!document.querySelector(".git-repo-selected")', 'repositories listed')
    if (subscriptionOnly || wslResubscribe || singleRepo) {
      if (navigationOnly) await checkChangeNavigation()
      else if (refreshNotes) results.refresh = await checkRefresh({ ui, until, click, clickByText, screenshot, replaceEditorText })
      else if (storageOnly) await checkStorage()
      else if (wslResubscribe) await checkWslResubscribe()
      else await checkSubscriptionRecovery()
      await service.dispose()
      await writeFile(join(out, 'result.json'), JSON.stringify({ passed: true, ...results }, null, 2))
      app.quit()
      return
    }
    assert.match(await ui('document.querySelector(".git-repo-switch").getAttribute("aria-label")'), /4 repositories/)
    assert.equal(await ui('document.querySelector(".git-repos").getBoundingClientRect().height'), 0, 'repository list starts closed')
    assert.match(await text('.git-repo-selected'), /alpha/)
    assert.deepEqual(await ui('[...document.querySelectorAll(".git-repo-name")].map(element => element.innerText)'), ['alpha', 'beta', 'delta', 'gamma'])
    results.repositories = true

    // 2. Staged, changed and untracked files are grouped.
    await until('!!document.querySelector(".git-group")', 'file groups')
    assert.deepEqual(await ui('[...document.querySelectorAll(".git-group h3")].map(element => element.textContent)'), ['Staged (1)', 'Changes (1)', 'Untracked (1)'])
    results.groups = true

    if (activeSession) {
      const waitForContext = async () => {
        const deadline = Date.now() + 12000
        while (!contextWaiting && Date.now() < deadline) await delay(20)
        assert.ok(contextWaiting, 'context request reached explicit test barrier')
      }
      assert.equal(await ui(`document.querySelectorAll('[aria-label="Prompt destination"],[aria-label="Browser session"],[aria-label="Connect browser to session"],.git-prompt-target,.tool-browser-host:not([hidden]) .browser-toolbar').length`), 0, 'Git has no destination row or browser toolbar')
      await ui(`window.originalGit=document.querySelector('.git-panel');document.querySelector('[aria-label="Commit message"]').focus();true`)
      await window.webContents.insertText('keep draft')
      await until(`document.querySelector('[aria-label="Commit message"]').value === 'keep draft'`, 'draft entered')
      const selectSession = async (id, label) => {
        await ui(`window.__setTarget(${JSON.stringify(id)})`)
        await until(`document.querySelector('[data-active-session]').dataset.activeSession === ${JSON.stringify(id ?? '')}`, label)
      }
      // Keep the full history so a rejected request cannot deliver to either session unnoticed.
      let expectedInserts = 0
      const checkCount = async label => assert.equal(await ui('window.__inserted.length'), expectedInserts, label)
      const expectInsert = async (tabId, label) => {
        expectedInserts++
        await until(`window.__inserted.length >= ${expectedInserts}`, label)
        await checkCount(label)
        const entry = await ui('window.__inserted.at(-1)')
        assert.equal(entry.tabId, tabId, label)
        return entry
      }
      // Insertion can precede the end of the previous draft's busy state.
      const draft = () => clickByText('.git-commit button:enabled', 'Draft with Copilot')
      const waitForDraft = (state, label) => until(`[...document.querySelectorAll('.git-commit button:${state}')].some(b => b.innerText === 'Draft with Copilot')`, label)
      await draft()
      await expectInsert('tab-1', 'first session receives Git context')
      await selectSession('tab-2', 'target follows current session')
      await draft()
      await expectInsert('tab-2', 'second session receives Git context')
      holdContext()
      await draft()
      await waitForContext()
      await selectSession('tab-1', 'switch during Git draft')
      releaseContext()
      await expectInsert('tab-1', 'delayed Git draft uses current session')
      await selectSession('tab-2', 'restore second session')
      assert.equal(await ui('document.querySelector(".git-panel")===window.originalGit'), true)
      assert.equal(await ui(`document.querySelector('[aria-label="Commit message"]').value`), 'keep draft')
      assert.match(await text('.git-repo-selected'), /alpha/)
      holdContext()
      await draft()
      await waitForContext()
      await ui('window.__setProfile("other")')
      await until(`document.querySelector('[data-active-profile]').dataset.activeProfile==='other'`, 'project changed with old session still present')
      releaseContext()
      await until('document.body.textContent.includes("Open or resume a session in this project")', 'old project cannot deliver delayed context')
      await checkCount('no cross-project draft')
      await ui(`window.__setProfile('${PROFILE}')`)
      await waitForDraft('enabled', 'restored project can draft')
      for (const mode of ['dormant', 'completed', 'crashed', 'popped']) {
        await ui(`window.__setAvailability(${JSON.stringify(mode)})`)
        await waitForDraft('disabled', mode + ' active session cannot receive context')
        await ui('window.__setAvailability("running")')
        await waitForDraft('enabled', 'running session can draft after ' + mode)
      }
      await selectSession('other-project', 'front session belongs to another project')
      await waitForDraft('disabled', 'no cross-project fallback')
      await selectSession('tab-2', 'return to second session for Browser')
      await ui('window.__setTool("browser")')
      const browser = '.tool-browser-host:not([hidden])'
      const browserError = browser + ' .browser-error[role="alert"]'
      const browserNotice = browser + ' .browser-notice[role="status"]'
      const consoleAction = 'Add console errors to the prompt'
      const screenshotAction = 'Attach screenshot to the prompt'
      const pickAction = 'Select element to add to the prompt'
      const action = label => `${browser} .browser-controls [aria-label="${label}"]`
      const ready = label => until(`!!document.querySelector('${action(label)}:enabled')`, label + ' available')
      const idlePick = () => until(`!!document.querySelector('${action(pickAction)}[aria-pressed="false"]')`, 'element picker idle')
      const clickBrowserContext = async label => {
        const more = browser + ' [aria-label="More browser controls"]'
        await click(more)
        await until(`document.querySelector('${more}').getAttribute('aria-expanded') === 'true'`, 'browser controls open')
        await ready(label)
        await idlePick()
        await click(action(label))
      }
      const holdBrowserContext = async label => {
        holdContext()
        await clickBrowserContext(label)
        await waitForContext()
        await until(`!document.querySelector('${browserError}')`, label + ' cleared earlier error')
        await checkCount(label + ' still pending')
      }
      const expectRefusal = async (message, label) => {
        await until(async () => (await text(browserError)).includes(message), label)
        await checkCount(label)
      }
      await ready(consoleAction)
      assert.equal(await ui(`document.querySelectorAll('[aria-label="Prompt destination"],[aria-label="Browser session"],[aria-label="Connect browser to session"]').length`), 0)
      await clickBrowserContext(consoleAction)
      await expectInsert('tab-2', 'browser context uses current session')
      await selectSession('tab-1', 'first session selected again')
      await clickBrowserContext(consoleAction)
      await expectInsert('tab-1', 'browser target follows session switch')
      // Unlike a Git draft, a delayed Browser request belongs only to the session that requested it.
      for (const [label, detail] of [[screenshotAction, { image: true }], [pickAction, { text: 'Selected element' }]]) {
        await holdBrowserContext(label)
        await selectSession('tab-2', 'switch during Browser context request')
        releaseContext()
        await expectRefusal('The session in front changed', label + ' refused after switch')
        await selectSession('tab-1', 'restore first session')
        await holdBrowserContext(label)
        releaseContext()
        const entry = await expectInsert('tab-1', label + ' delivered without a switch')
        assert.deepEqual(entry, { tabId: 'tab-1', ...detail })
      }
      await idlePick()
      // Two consecutive no-session failures can leave identical guidance on screen.
      await selectSession(null, 'no current session for console')
      await clickBrowserContext(consoleAction)
      await expectRefusal('Open or resume a session', 'no-session console guidance')
      await selectSession('tab-1', 'restore session before screenshot')
      await holdBrowserContext(screenshotAction)
      await selectSession(null, 'close session during screenshot')
      releaseContext()
      await expectRefusal('Open or resume a session', 'delayed screenshot cannot use closed session')
      await ui('window.__setTool("git")')
      await screenshot('git-current-session.png')
      await ui('window.__setTarget("tab-1");window.__setLinux({wslDistro:"Ubuntu",cli:"codex"})')
      await until('document.querySelector(".git-group") && document.querySelector(".git-tabs").innerText.includes("Turns") && document.querySelector("[data-active-session]").dataset.activeSession==="tab-1"', 'WSL session selected')
      await clickByText('.git-entry', 'a.txt')
      await until('!!document.querySelector(".git-diff-add")', 'WSL Git diff visible')
      await click('.git-diff-add')
      await until('document.querySelector(".git-cursor-status")?.innerText.includes("Add to prompt")', 'manual context for other Linux CLIs')
      assert.equal(await ui('window.__cursorContext("tab-1")'), undefined)
      await clickByText('.git-cursor-status button', 'Add to prompt')
      const excerpt = await expectInsert('tab-1', 'Linux session receives an explicit excerpt')
      assert.match(excerpt.text, /Cursor: new line 2/)
      await ui('window.__setHost("launcher"); window.__setLinux({wslDistro:"Ubuntu"})')
      await until('document.querySelector(".git-diff-add-prompt").disabled', 'the launcher has no prompt target')
      await ui('window.__setHost("document")')
      await until('!document.querySelector(".git-diff-add-prompt").disabled', 'WSL Git in a document has its own target')
      await click('.git-diff-add')
      await until('window.__cursorContext("tab-1")?.includes("Cursor: new line 2")', 'document Git context reaches its WSL session')
      assert.equal(await ui('window.__cursorContext("tab-2")'), undefined)
      await ui('window.__setLinux({wslDistro:"Rocky10"})')
      await until('document.querySelector(".git-diff-add-prompt").disabled', 'mismatched distribution blocked')
      await ui('window.__setHost("single"); window.__setLinux({wslDistro:"Ubuntu"}); window.__setTool("browser")')
      await ready(consoleAction)
      await until(`document.querySelector('[data-active-session]').dataset.activeSession === 'tab-1' && !document.querySelector('${browserError}, ${browserNotice}')`, 'WSL browser ready')
      const screenshotButton = `document.querySelector('${action(screenshotAction)}')`
      // The Linux CLI reads the Windows clipboard itself, so a WSL session takes the same Alt+V as a host session.
      assert.equal(await ui(`${screenshotButton}.disabled`), false)
      assert.match(await ui(`${screenshotButton}.title`), /The Linux CLI reads it from the Windows clipboard\.$/)
      await clickBrowserContext(screenshotAction)
      assert.deepEqual(await expectInsert('tab-1', 'WSL browser sends the image shortcut'), { tabId: 'tab-1', image: true })
      await until(async () => (await text(browserNotice)).includes('Alt+V sent. Wait until the image appears in the prompt'), 'WSL screenshot notice says what was sent')
      assert.doesNotMatch(await text(browserNotice), /attached|wl-clipboard/)
      await ui('window.__setLinux({wslDistro:"Ubuntu",cli:"antigravity"})')
      await until(`/Antigravity asks for wl-clipboard/.test(${screenshotButton}.title)`, 'Antigravity is told what it needs')
      await ui('window.__setLinux({wslDistro:"Ubuntu"})')
      await until(`!/wl-clipboard/.test(${screenshotButton}.title)`, 'other Linux CLIs see no package name')
      await clickBrowserContext(consoleAction)
      const consoleEntry = await expectInsert('tab-1', 'WSL browser delivers console text')
      assert.match(consoleEntry.text, /\[Browser console\]/)
      assert.match(consoleEntry.text, /fixture error/)
      await until(async () => (await text(browserNotice)).includes('Console errors and failed requests added'), 'WSL console success notice')
      assert.equal(await ui(`!!document.querySelector('${browserError}')`), false)
      await checkCount('one WSL console insertion')

      // A real stopped merge with a WSL session in the renderer. The only handoff is the editable draft.
      git(alpha, 'commit', '-qam', 'Keep the test changes')
      await stopOnConflict(alpha)
      await ui('window.__setTool("git")')
      service.requestRefresh(PROFILE)
      await until('document.querySelector(".git-resolve button:enabled")?.textContent === "Add resolution request to prompt"', 'WSL conflict draft available')
      const writesBefore = terminalWrites.length
      await click('.git-resolve button')
      const request = await expectInsert('tab-1', 'the WSL conflict request reaches the current prompt once')
      assert.match(request.text, /a merge into `main` has stopped on conflicts/)
      assert.match(request.text, /Conflicted files: a\.txt\./)
      await until('document.querySelector(".git-feedback[data-area=sync]")?.textContent.includes("press Enter")', 'the person submits the draft')
      assert.equal(resolveRequests, 0, 'no host resolver task')
      assert.equal(terminalWrites.length, writesBefore, 'no terminal keys from the Git panel')
      await checkCount('only one WSL resolution draft')
      await service.dispose()
      await writeFile(join(out, 'result.json'), JSON.stringify({ passed: true, activeSession: true, noPicker: true, retainedGit: true, unavailableGuards: true, wslConflictDraft: true }, null, 2))
      app.quit()
      return
    }

    // 3. A diff appears for a clicked file, coloured by line kind.
    await clickByText('.git-entry', 'a.txt')
    await until('!!document.querySelector(".git-diff-add")', 'diff shown')
    assert.match(await text('.git-diff-lines'), /\+two/)
    assert.equal(await ui('document.querySelectorAll(".git-diff-hunk").length > 0'), true)
    assert.match(await text('.git-diff-side'), /working tree/)
    results.diff = true

    if (cursorOnly) {
      // An edit to an already modified file changes the content stamp without changing the entry ID.
      const original = await readFile(join(alpha, 'a.txt'))
      const before = diffReads
      await writeFile(join(alpha, 'a.txt'), 'one\ncontent refresh\n')
      service.requestRefresh(PROFILE)
      await until('document.querySelector(".git-diff-lines")?.innerText.includes("+content refresh")', 'content stamp update')
      assert.equal(diffReads - before, 1, 'one diff request for a content-only update')
      await writeFile(join(alpha, 'a.txt'), original)
      service.requestRefresh(PROFILE)
      await until('document.querySelector(".git-diff-lines")?.innerText.includes("+two")', 'original line restored')
    }

    // A clicked line becomes CLI context without a comment or an explicit paste.
    await click('.git-diff-add')
    await until('!!document.querySelector(".git-diff-cursor")', 'cursor line highlighted')
    const cursorContext = await ui('window.__cursorContext("tab-1")')
    assert.match(cursorContext, /File: "a.txt"/)
    assert.match(cursorContext, /Cursor: new line 2/)
    assert.match(cursorContext, /> \+two/)
    assert.equal(await ui('document.querySelectorAll(".git-diff-comment").length'), 0)
    assert.equal(await ui('window.__cursorContext("other-tab")'), undefined, 'context stays in the target session')
    await click('.git-diff-path')
    assert.equal(await ui('window.__cursorContext("tab-1")'), cursorContext, 'moving back out of the diff retains the line')
    await click('[aria-label="Clear cursor context"]')
    await until('window.__cursorContext("tab-1") === undefined', 'clearing the cursor removes its context')
    await click('.git-diff-add')
    results.cursorContext = true

    if (cursorOnly) {
      // Hover never arms a reference; native clicks and real xterm input go through the preload bridge.
      await ui('window.__showTerminal()')
      await until('!!document.querySelector(".xterm-helper-textarea")', 'terminal mounted')
      await click('[aria-label="Clear cursor context"]')
      const point = await ui('(() => { const r = document.querySelector(".git-diff-add").getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()')
      window.webContents.sendInputEvent({ type: 'mouseMove', ...point })
      await ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      assert.equal(await ui('window.__cursorContext("tab-1")'), undefined, 'hover does not arm context')
      await click('.git-diff-add')
      await until('!!window.__cursorContext("tab-1")', 'click supplies context')
      const transit = await ui('(() => { const r = document.querySelector(".git-diff-context").getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) }; })()')
      window.webContents.sendInputEvent({ type: 'mouseMove', ...transit })
      await ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      assert.match(await ui('window.__cursorContext("tab-1")'), /Cursor: new line 2/, 'pointer transit keeps the clicked line')
      await screenshot('cursor-context.png')
      const [first, last, boundary] = await ui(`[...document.querySelectorAll('.git-diff-add .git-diff-code')].map(span => {
        const rect = span.getBoundingClientRect()
        return { x: Math.round(rect.left + 1), y: Math.round(rect.top + rect.height / 2) }
      })`)
      const drag = async (from, to, count = 2) => {
        window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...from })
        window.webContents.sendInputEvent({ type: 'mouseMove', modifiers: ['leftButtonDown'], ...to })
        window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...to })
        await until(`document.querySelectorAll(".git-diff-cursor").length === ${count}`, 'drag highlights selected rows')
      }
      first.x += 10
      last.x += 20
      const below = await ui('Math.round(document.querySelector(".git-diff-lines").getBoundingClientRect().bottom + 12)')
      await drag(first, { x: first.x, y: below }, 3)
      assert.match(await ui('window.__cursorContext("tab-1")'), /Selection: new lines 2–4/)
      await ui('getSelection().removeAllRanges()')
      await drag(first, boundary)
      assert.match(await ui('window.__cursorContext("tab-1")'), /Selection: new lines 2–3/)
      await ui('getSelection().removeAllRanges()')
      await click('[aria-label="Clear cursor context"]')
      await until('!window.__cursorContext("tab-1")', 'clear before reverse drag')
      for (const reason of ['dragstart', 'blur']) {
        await ui(`(() => {
          const code = document.querySelector('.git-diff-add .git-diff-code')
          getSelection().selectAllChildren(code)
          code.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 10 }))
          if ('${reason}' === 'blur') window.dispatchEvent(new Event('blur'))
          else code.dispatchEvent(new DragEvent('dragstart', { bubbles: true }))
          document.querySelector('button').dispatchEvent(new MouseEvent('mouseup', { bubbles: true }))
        })()`)
        await ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
        assert.equal(await ui('window.__cursorContext("tab-1")'), undefined, reason + ' cancels the pending selection')
        await ui('getSelection().removeAllRanges()')
      }
      await drag(last, first)
      await click('.git-diff-add')
      await until('window.__cursorContext("tab-1")?.includes("Cursor: new line 2")', 'click replaces selection')
      await drag(first, last)
      await ui('document.querySelector(".xterm-helper-textarea").focus()')
      await window.webContents.insertText('why is this code needed?')
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
      const end = Date.now() + 5_000
      while (!terminalWrites.some(write => write.data === '\r') && Date.now() < end) await delay(20)
      const submitted = terminalWrites.find(write => write.data === '\r')
      assert.equal(submitted?.tabId, 'tab-1')
      assert.match(submitted?.context ?? '', /Selection: new lines 2–3[\s\S]*\n\+two\n\+preview A\n/)
      assert.doesNotMatch(submitted.context, /preview B/)
      assert.ok(terminalWrites.some(write => write.data.includes('why is this code needed?')))
      assert.equal(terminalWrites.filter(write => write.context !== undefined).length, 1, 'context is supplied only on Enter')
      await until('!window.__cursorContext("tab-1")', 'successful attachment consumes the reference')
      await window.webContents.insertText('now run the tests')
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
      const followUpDeadline = Date.now() + 5_000
      while (terminalWrites.filter(write => write.data === '\r').length < 2 && Date.now() < followUpDeadline) await delay(20)
      assert.equal(terminalWrites.filter(write => write.data === '\r').length, 2)
      assert.equal(terminalWrites.filter(write => write.data === '\r')[1].context, undefined, 'a follow-up has no stale excerpt')

      await click('.git-diff-add')
      await until('!!window.__cursorContext("tab-1")', 'reference selected for declined attachment')
      acceptCursorContext = false
      await ui('document.querySelector(".xterm-helper-textarea").focus()')
      await window.webContents.insertText('/help')
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
      await until('/Not added to the last prompt/.test(document.querySelector(".git-cursor-status")?.textContent || "")', 'declined attachment is reported')
      assert.match(await ui('window.__cursorContext("tab-1")'), /Cursor: new line 2/, 'declined attachment keeps its reference')
      acceptCursorContext = true
      // Explicitly hold a provider acknowledgement, select another line, then complete the old request.
      await ui('window.__pendingCursor = window.__cursorRequest("tab-1"); true')
      await click('.git-diff-context')
      await until('/Cursor: new line 1/.test(window.__cursorContext("tab-1") || "")', 'a new reference is selected while the old request is pending')
      await ui('window.__pendingCursor.complete(true); true')
      await ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      assert.match(await ui('window.__cursorContext("tab-1")'), /Cursor: new line 1/, 'old acknowledgement cannot consume a newer selection')
      results.oneShotContext = true
      results.clickOnlyContext = true
      results.declinedContext = true
      results.acknowledgementIsolation = true
      await ui('window.__setTarget("tab-2")')
      await until('!document.querySelector(".git-diff-cursor")', 'session switch clears cursor')
      assert.equal(await ui('window.__cursorContext("tab-1")'), undefined)
      assert.equal(await ui('window.__cursorContext("tab-2")'), undefined)
      await click('.git-diff-add')
      await until('/a.txt/.test(window.__cursorContext("tab-2") || "")', 'new session reference selected')
      await clickByText('.git-entry', 'b.txt')
      await until('/buzz/.test(document.querySelector(".git-diff-lines")?.innerText || "")', 'another file loaded')
      assert.equal(await ui('window.__cursorContext("tab-2")'), undefined, 'switching files clears context')
      await click('.git-diff-add')
      await until('/Change: staged/.test(window.__cursorContext("tab-2") || "")', 'staged line selected')
      await click('.git-diff-whole-file')
      await until('document.querySelector(".git-diff-whole-file").ariaPressed === "true"', 'whole-file view selected')
      assert.equal(await ui('window.__cursorContext("tab-2")'), undefined, 'switching views clears context')
      await until('/ bee/.test(document.querySelector(".git-diff-lines")?.innerText || "")', 'whole-file view loaded')
      await click('.git-diff-add')
      await writeFile(join(alpha, 'b.txt'), 'new diff content\n')
      git(alpha, 'add', 'b.txt')
      service.requestRefresh(PROFILE)
      await until('/new diff content/.test(document.querySelector(".git-diff-lines")?.innerText || "")', 'changed diff loaded')
      assert.equal(await ui('window.__cursorContext("tab-2")'), undefined, 'a changed diff clears context')
      await click('.git-diff-del')
      await until('/Cursor: old line 1[\\s\\S]*> -bee/.test(window.__cursorContext("tab-2") || "")', 'deleted code points to the old file line')
      await click('.git-diff-add .git-diff-gutter')
      await until('!!document.querySelector(".git-diff-comment-input")', 'inline question editor')
      assert.match(await ui('window.__cursorContext("tab-2")'), /Cursor: old line 1/, 'opening the editor leaves the selection alone')
      window.webContents.insertText('Why replace this line?')
      await ui('window.__refuseInsert = true')
      await clickByText('.git-diff-comment-actions button', 'Add to prompt')
      await until('document.body.innerText.includes("CLI prompt is unavailable")', 'missing terminal reported')
      assert.equal(await ui('document.querySelector(".git-diff-comment-input").value'), 'Why replace this line?')
      assert.match(await ui('window.__cursorContext("tab-2")'), /Cursor: old line 1/)
      await ui('window.__refuseInsert = false')
      await clickByText('.git-diff-comment-actions button', 'Add to prompt')
      await until('window.__inserted.length === 1 && !window.__cursorContext("tab-2")', 'explicit question replaces pending context')
      const question = await ui('window.__inserted[0]')
      assert.equal(question.tabId, 'tab-2')
      assert.match(question.text, /^Why replace this line\?[\s\S]*Change: staged[\s\S]*Cursor: new line 1[\s\S]*> \+new diff content/)
      // A single status failure must not strand an otherwise unchanged draft after an explicit rescan.
      await click('.git-diff-comment-edit')
      await until('!!document.querySelector(".git-diff-comment-input")', 'editing saved question')
      const getStatus = service.getStatus.bind(service)
      service.getStatus = async () => { throw new Error('Temporary status read failure') }
      try {
        git(alpha, 'branch', '-m', 'renamed-for-retry')
        service.requestRefresh(PROFILE)
        await until('document.body.innerText.includes("Temporary status read failure")', 'status error shown')
        assert.equal(await ui('document.querySelector(".git-diff-comment-actions button").disabled'), true)
        await ui('document.querySelector(".git-diff-comment-input").dispatchEvent(new KeyboardEvent("keydown", {key:"Enter", ctrlKey:true, bubbles:true}))')
        assert.equal(await ui('document.querySelector(".git-diff-comment-input").value'), 'Why replace this line?')
      } finally { service.getStatus = getStatus }
      await click('[aria-label="Rescan repositories"]')
      await until('!document.body.innerText.includes("Temporary status read failure") && !!document.querySelector(".git-diff-comment-actions button:first-child:not(:disabled)")', 'unchanged status retried')
      await clickByText('.git-diff-comment-actions button', 'Save')
      await until('!!document.querySelector(".git-diff-comment-text") && !document.querySelector(".git-diff-comment-input")', 'draft saved after retry')

      // Changing only lines below the viewport should not remount the scrolling container.
      const long = Array.from({ length: 300 }, (_, i) => 'line ' + i + '\n').join('')
      const stageText = async text => {
        await writeFile(join(alpha, 'b.txt'), text)
        git(alpha, 'add', 'b.txt')
        service.requestRefresh(PROFILE)
      }
      await click('.git-diff-comment-edit')
      await until(`!!${editor}`, 'Host line editor reopened')
      await replaceEditorText('Keep this if the diff changes')
      pressDiffKey()
      await until(`${editor}?.readOnly`, 'Host question started')
      await stageText(long)
      await until('document.querySelector(".git-diff-lines")?.innerText.includes("+line 299")', 'long diff')
      assert.equal(lineRequests.length, 1)
      lineRequests[0].resolve({ result: 'refused', message: 'The selected line changed.' })
      await until('!!document.querySelector(".git-diff-comment-recovery button:not(:disabled)")', 'Host draft detached on refresh')
      assert.equal(await ui('document.querySelector(".git-diff-comment-recovery textarea").value'), 'Keep this if the diff changes')
      assert.equal(await ui(`!!${editor}`), false)
      await click('.git-diff-comment-recovery button')
      const scroll = await ui('window.__lines = document.querySelector(".git-diff-lines"); window.__lines.scrollTop = 1500; window.__lines.scrollTop')
      assert.ok(scroll > 0)
      await stageText(long + 'more below\n')
      await until('document.querySelector(".git-diff-lines")?.innerText.includes("+more below")', 'long diff refreshed')
      assert.equal(await ui('window.__lines === document.querySelector(".git-diff-lines") && window.__lines.scrollTop'), scroll)
      await click('.git-diff-add')
      await until('!!window.__cursorContext("tab-2")', 'cursor context active before closing the panel')
      await click('button[aria-label="Close Git panel"]')
      await until('!!document.querySelector("#closed")', 'panel closed')
      assert.equal(await ui('window.__cursorContext("tab-2")'), undefined, 'unmount removes context provider')
      await service.dispose()
      await writeFile(join(out, 'result.json'), JSON.stringify({ passed: true, ...results, terminalInput: true, invalidation: true }, null, 2))
      app.quit()
      return
    }

    // 4. Add to prompt puts a bounded, fenced diff in the target session's prompt.
    await click('.git-diff-head .git-diff-add-prompt')
    await until('window.__inserted.length === 1', 'prompt text inserted')
    const first = await ui('window.__inserted[0]')
    assert.equal(first.tabId, 'tab-1')
    assert.match(first.text, /unstaged change to `a\.txt` in `alpha`/)
    assert.match(first.text, /```diff[\s\S]*\+two[\s\S]*```/)
    assert.ok(first.text.length <= 11_000)
    assert.match(await text('.git-message-info'), /Main session/)
    results.addToPrompt = true

    // 5. Staged and untracked files have their own diffs.
    await clickByText('.git-entry', 'b.txt')
    await until('/buzz/.test(document.querySelector(".git-diff-lines")?.innerText || "")', 'staged diff')
    assert.match(await text('.git-diff-side'), /staged/)
    // A line's text follows its comment gutter button, so match the end of the line.
    const showsFirstLine = '[...document.querySelectorAll(".git-diff-context")].some(line => line.textContent.endsWith(" bee\\n"))'
    assert.equal(await ui(showsFirstLine), false, 'the usual diff leaves out lines far from the change')

    // 5a. Whole file shows every line with the change in place, is remembered, and Add to prompt still sends the change.
    await click('.git-diff-head .git-diff-whole-file')
    await until(showsFirstLine, 'whole file shown')
    assert.match(await text('.git-diff-lines'), /\+buzz/)
    assert.equal(await ui('document.querySelector(".git-diff-whole-file").getAttribute("aria-pressed")'), 'true')
    assert.equal(await ui('localStorage.getItem("git-diff-whole-file")'), '1')
    await click('.git-diff-head .git-diff-add-prompt')
    await until('window.__inserted.length === 2', 'prompt text inserted from the whole-file view')
    const compact = (await ui('window.__inserted[1]')).text
    assert.match(compact, /staged change to `b\.txt`[\s\S]*\+buzz/)
    assert.doesNotMatch(compact, /^ bee$/m, 'the prompt gets the change with its usual context, not the whole file')
    await click('.git-diff-head .git-diff-whole-file')
    await until(`!(${showsFirstLine})`, 'back to the usual diff')
    assert.equal(await ui('localStorage.getItem("git-diff-whole-file")'), '0')
    results.wholeFile = true

    await clickByText('.git-entry', 'new.txt')
    await until('/\\+hello/.test(document.querySelector(".git-diff-lines")?.innerText || "")', 'untracked diff')
    results.stagedAndUntracked = true

    // 6. Draft commit message builds a prompt from the staged files only.
    await clickByText('.git-commit-row button', 'Draft with Copilot')
    await until('window.__inserted.length === 3', 'draft prompt inserted')
    const draft = await ui('window.__inserted[2]')
    assert.match(draft.text, /conventional-commit message/)
    assert.match(draft.text, /### b\.txt/)
    assert.doesNotMatch(draft.text, /### a\.txt/)
    results.draftMessage = true

    // 7. Hostile file contents are shown as text, never as markup.
    await writeFile(join(alpha, 'evil.txt'), '<img src=x onerror="window.__pwned=1"><script>window.__pwned=2</script>\n')
    service.requestRefresh(PROFILE)
    await until('[...document.querySelectorAll(".git-entry-name")].some(element => element.innerText === "evil.txt")', 'new file appears without a manual refresh')
    await clickByText('.git-entry', 'evil.txt')
    await until('/onerror/.test(document.querySelector(".git-diff-lines")?.innerText || "")', 'hostile diff shown as text')
    assert.equal(await ui('document.querySelectorAll(".git-diff img, .git-diff script").length'), 0)
    assert.equal(await ui('window.__pwned === undefined'), true)
    results.liveRefreshAndEscaping = true

    // 8. A clean repository, and its history.
    await chooseRepo('beta')
    await until('/clean/i.test(document.querySelector(".git-changes")?.innerText || "")', 'clean repository')
    // Keep the switch pending while the user visits Changes on the old HEAD.
    const switchConfirmation = Promise.withResolvers()
    confirmAnswer = switchConfirmation.promise
    await clickByText('.git-tabs button', 'Branches')
    await until('!!document.querySelector(\'button[aria-label="Switch to main"]:enabled\')', 'main can be selected')
    await click('button[aria-label="Switch to main"]')
    await until('!!document.querySelector(".git-branches .git-feedback button")', 'branch switch in progress')
    await clickByText('.git-tabs button', 'Changes')
    await until('!!document.querySelector(".git-amend-open")', 'the Changes tab is shown')
    await click('.git-amend-open')
    assert.equal(await ui('!!document.querySelector(".git-amend-open:disabled")'), true, 'Amend stays locked during a pending branch switch')
    switchConfirmation.resolve(true)
    await until('document.querySelector(".git-branch-name").textContent === "main" && !!document.querySelector(".git-amend-open:enabled")', 'amend available again on the new HEAD')
    assert.equal(await ui('!!document.querySelector(".git-commit textarea")'), false, 'switching did not create an amend draft from the previous tip')
    assert.equal(confirmations.pop()?.title, 'Switch to "main"?')
    confirmAnswer = true
    await clickByText('.git-tabs button', 'History')
    await until('/init beta/.test(document.querySelector(".git-log")?.innerText || "")', 'history listed')
    assert.match(await text('.git-log'), /Check/)
    await clickByText('.git-log-subject', 'init beta')
    await until('document.querySelectorAll(".git-commit-file").length === 2', 'root commit lists both changed files')
    await clickByText('.git-commit-file', 'a.txt')
    await until('document.querySelector(".git-commit-details .git-diff-add")?.textContent.includes("+one")', 'root commit shows the original addition')
    assert.equal(await ui('!!document.querySelector(".git-commit-details .git-diff-gutter")'), false, 'historical patches are read-only')
    await clickByText('.git-log-subject', 'init beta')
    await until('!document.querySelector(".git-commit-details")', 'commit details collapsed')
    results.history = true

    // 9. A repository whose config names a program waits for review, and opens after the user trusts it.
    await chooseRepo('gamma')
    await until('!!document.querySelector(".git-review")', 'review card')
    assert.match(await text('.git-review'), /core\.sshcommand/)
    // Turns are read from the app's own store, so they stay in reach while the repository waits for review.
    await until('!!document.querySelector(".git-turns-held .git-turns") && !document.querySelector(".git-tabs")', 'Turns shown without the project-backed tabs')
    assert.match(await text('.git-turns-held .git-section-title'), /^turns$/i)
    // Trust accepts the whole value, so the card shows the whole value: the command after the padding is on screen.
    const card = await ui('document.querySelector(".git-review").textContent')
    assert.match(card, /HIDDEN-COMMAND > review-marker\.txt/)
    assert.match(card, /⟦220 spaces⟧/)
    assert.doesNotMatch(card, /cat…/)
    assert.equal(await ui('!!document.querySelector(".git-tabs")'), false, 'nothing of the repository is shown before it is trusted')
    await screenshot('needs-review.png')
    await click('.git-review button')
    await until('!document.querySelector(".git-review") && !!document.querySelector(".git-tabs")', 'trusted repository opens')
    results.trustReview = true

    // 9b. History pages without overlap, even when "Load more" is clicked twice while a page is still loading.
    const originalTip = git(delta, 'rev-parse', 'HEAD').trim()
    const expectedHashes = git(delta, 'rev-list', originalTip).trim().split(/\s+/).map(hash => hash.slice(0, 7))
    const realGetLog = service.getLogPage.bind(service)
    const secondPage = Promise.withResolvers()
    const pageRequested = Promise.withResolvers()
    service.getLogPage = async (...args) => {
      if (args[4] === 50) {
        pageRequested.resolve()
        await secondPage.promise
      }
      return realGetLog(...args)
    }
    await chooseRepo('delta')
    await until('!!document.querySelector(".git-tabs")', 'delta opens')
    await clickByText('.git-tabs button', 'History')
    await until('document.querySelectorAll(".git-log li").length === 50', 'first page of history')
    await click('.git-history > button')
    await until('document.querySelector(".git-history > button")?.disabled === true', 'Load more is disabled while the page loads')
    assert.match(await text('.git-history > button'), /Loading/)
    await click('.git-history > button')
    await pageRequested.promise
    // Rewrite to a different ancestry before Git serves page two, ahead of the next project refresh.
    git(delta, 'update-ref', 'HEAD', 'HEAD~10', originalTip)
    git(delta, 'commit', '--only', '--amend', '--allow-empty', '-qm', 'Amended history tip')
    secondPage.resolve()
    await until('document.querySelectorAll(".git-log li").length >= 100', 'second page appended')
    const hashes = () => ui('[...document.querySelectorAll(".git-log-meta code")].map(element => element.innerText)')
    let seen = await hashes()
    assert.equal(seen.length, 100, 'two quick clicks append one page, not two')
    assert.equal(new Set(seen).size, 100, 'no commit is listed twice')
    await click('.git-history > button')
    await until('document.querySelectorAll(".git-log li").length === 120', 'last page appended')
    seen = await hashes()
    assert.equal(new Set(seen).size, 120, 'every commit is listed exactly once and none is skipped')
    assert.equal(await ui('!document.querySelector(".git-history > button")'), true, 'no Load more once the history is complete')
    assert.deepEqual(seen, expectedHashes, 'every page came from the tip shown before the amend')
    service.requestRefresh(PROFILE)
    await until('document.querySelector(".git-log-subject")?.textContent === "Amended history tip" && document.querySelectorAll(".git-log li").length === 50', 'observing the amended tip restarts history')
    service.getLogPage = realGetLog
    results.historyPaging = true

    // 9c. The commit-message prompt accounts for every staged file, including those whose diffs were not read.
    await clickByText('.git-tabs button', 'Changes')
    await until('/Staged \\(31\\)/.test(document.body.textContent)', 'delta staged files')
    const insertedBefore = await ui('window.__inserted.length')
    await clickByText('.git-commit-row button', 'Draft with Copilot')
    await until(`window.__inserted.length === ${insertedBefore + 1}`, 'draft prompt for delta')
    const stagedDraft = (await ui('window.__inserted.at(-1)')).text
    const headings = (stagedDraft.match(/^### /gm) ?? []).length
    const stated = Number(/(\d+) more staged files? not shown/.exec(stagedDraft)?.[1] ?? 0)
    assert.equal(headings + stated, 31, `${headings} diffs shown + ${stated} stated omitted must be all 31`)
    assert.ok(stagedDraft.includes('extra-30.txt'), 'the last staged file appears in the prompt')
    assert.ok(stagedDraft.length <= 11_000)
    results.draftAccountsForEveryFile = true

    // 10. Back to alpha for the screenshot, then close: the panel tells the main process to stop.
    await chooseRepo('alpha')
    await clickByText('.git-tabs button', 'Changes')
    await until('[...document.querySelectorAll(".git-entry-name")].some(element => element.innerText === "a.txt")', 'alpha files loaded')
    await clickByText('.git-entry', 'a.txt')
    await until('!!document.querySelector(".git-diff-add")', 'diff for the screenshot')
    // The code appears before the notes read completes. A failed read adds a banner that takes space from the diff.
    const notesOnly = '.git-diff-area .git-diff-notes-only'
    await click(notesOnly)
    await until(`!!document.querySelector('.git-diff-area .git-reading .git-diff-notice, .git-diff-area .git-message-error')`, 'notes read for a.txt')
    assert.equal(await ui('document.querySelector(".git-diff-area .git-message-error")?.innerText'), undefined)
    assert.equal(await ui('document.querySelector(".git-diff-area .git-reading .git-diff-notice").innerText'), 'No note explains this file yet.')
    await click(notesOnly)
    await until('!!document.querySelector(".git-diff-lines .git-diff-add") && !document.querySelector(".git-reading")', 'back to the code')
    await screenshot('panel.png')

    // The divider between the file list and the diff: dragging it down gives the list more of the height, and the diff the rest.
    const listHeight = () => ui('document.querySelector(".git-changes-list").getBoundingClientRect().height')
    const divider = await ui('(() => { const r = document.querySelector(".git-changes .splitter-horizontal").getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()')
    const listBefore = await listHeight()
    window.webContents.sendInputEvent({ type: 'mouseMove', ...divider })
    window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...divider })
    window.webContents.sendInputEvent({ type: 'mouseMove', x: divider.x, y: divider.y + 80 })
    window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, x: divider.x, y: divider.y + 80 })
    await until(`document.querySelector(".git-changes-list").getBoundingClientRect().height > ${listBefore + 40}`, 'list grew after dragging the divider')
    assert.ok(await ui('document.querySelector(".git-diff-lines").getBoundingClientRect().height > 40'), 'the diff still has room')
    assert.equal(await ui('localStorage.getItem("git-changes-list-share") !== null'), true)
    // A short window with the list at its largest share: the list gives way, and the diff still starts on screen.
    window.setContentSize(460, 560)
    await until('window.innerHeight === 560', 'window shortened')
    await ui('document.querySelector(".git-changes .splitter-horizontal").focus()')
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'End' }); window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'End' })
    await until('document.querySelector(".git-changes .splitter-horizontal").getAttribute("aria-valuenow") === "80"', 'list share at its maximum')
    assert.equal(await ui('window.innerWidth'), 460)
    assert.equal(await ui('document.querySelectorAll(".git-repos .git-repo").length'), 4)
    const visibleChanges = await ui(`[...document.querySelectorAll('.git-diff-add, .git-diff-del')].filter(line => {
      const rect = line.getBoundingClientRect()
      const x = rect.left + rect.width / 2
      return rect.height > 0 && [rect.top + 1, rect.bottom - 1].every(y => line.contains(document.elementFromPoint(x, y)))
    }).map(line => line.textContent.trim())`)
    assert.ok(visibleChanges.length >= 3, `three complete changed lines on screen at 460×560: ${visibleChanges.join(', ')}`)
    await screenshot('short-window.png')

    // A long notes error must leave the code and Try again usable at the largest list share.
    const codeBeforeError = await text('.git-diff-lines')
    for (const width of [460, 320]) {
      window.setContentSize(width, 560)
      await until(`innerWidth === ${width} && innerHeight === 560`, 'short window for notes retry')
      notesReadError = 'Unable to read /' + 'a'.repeat(520)
      window.webContents.send('desktop:git-notes-changed', { profileId: PROFILE, repoFolder: alpha, path: 'a.txt', staged: false })
      const alert = '.git-diff-area .git-message-error'
      await until(`!!document.querySelector('${alert} button')`, 'failed notes read')
      assert.ok((await text(alert)).includes(notesReadError))
      const layout = await ui(`(() => {
        const panel = document.querySelector('.git-panel')
        const area = panel.querySelector('.git-diff-area')
        const lines = area.querySelector('.git-diff-lines')
        const error = area.querySelector('.git-message-error')
        const message = error.querySelector('span')
        const button = error.querySelector('button')
        const rect = button.getBoundingClientRect()
        const x = Math.round(rect.left + rect.width / 2), y = Math.round(rect.top + rect.height / 2)
        return {
          x, y, reachable: document.elementFromPoint(x, y) === button,
          fits: [panel, area].every(el => el.scrollTop === 0 && el.scrollHeight <= el.clientHeight + 1),
          separate: lines.getBoundingClientRect().bottom <= error.getBoundingClientRect().top + 1,
          code: lines.clientHeight >= 50 && lines.scrollHeight > lines.clientHeight,
          wraps: message && message.scrollHeight > message.clientHeight && message.scrollWidth <= message.clientWidth + 1
        }
      })()`)
      assert.ok(layout.reachable && layout.fits && layout.separate && layout.code && layout.wraps, `notes error at ${width}: ${JSON.stringify(layout)}`)
      const reads = notesReads
      notesReadError = undefined
      if (width === 460) {
        // click() scrolls its target into view, which would hide a clipped button.
        const point = { x: layout.x, y: layout.y }
        window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
        window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
      } else {
        window.webContents.focus()
        await ui(`document.querySelector('${alert} button').focus({ preventScroll: true })`)
        pressDiffKey(['shift'], 'Tab')
        await until(`!!document.querySelector('${alert} span:focus-visible')`, 'long error reachable by keyboard')
        pressDiffKey([], 'PageDown')
        await until(`document.querySelector('${alert} span:focus-visible')?.scrollTop > 0`, 'scroll the full error with the keyboard')
        pressDiffKey([], 'Tab')
        await until(`!!document.querySelector('${alert} button:focus')`, 'Tab to retry')
        assert.equal(await ui('document.querySelector(".git-panel").scrollTop'), 0)
        pressDiffKey([], 'Return')
      }
      await until(async () => notesReads > reads && await ui(`!document.querySelector('${alert}')`), 'retry reads the notes and clears the error')
      assert.equal(notesReads, reads + 1)
      assert.equal(await text('.git-diff-lines'), codeBeforeError)
    }
    window.setContentSize(460, 560)
    await until('innerWidth === 460', 'width restored after notes retry')
    await ui('document.querySelector(".git-changes .splitter-horizontal").focus()')
    // Back to the default share (80 → 40 in steps of 5) and size for the rest of the check.
    for (let step = 0; step < 8; step++) { window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Up' }); window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Up' }) }
    await until('document.querySelector(".git-changes .splitter-horizontal").getAttribute("aria-valuenow") === "40"', 'list share back to 40')
    window.setContentSize(460, 900)
    await until('window.innerHeight === 900', 'window restored')
    results.listDiffDivider = true

    // 11. Stage and unstage with the row buttons, and "Stage all", against the real repository.
    const slash = String.fromCharCode(92)
    const forwardSlashes = path => path.split(slash).join('/')
    const groups = () => ui('[...document.querySelectorAll(".git-group h3")].map(element => element.textContent)')
    const gitIn = (...args) => git(alpha, ...args)
    const addComment = async (selector, comment) => {
      await click(selector)
      await until('!!document.querySelector(".git-diff-comment-input")', 'diff comment editor opened')
      window.webContents.insertText(comment)
      await clickByText('.git-diff-comment-actions button', 'Save')
      await until(`[...document.querySelectorAll(".git-diff-comment-text")].some(element => element.textContent === ${JSON.stringify(comment)})`, 'diff comment saved')
    }
    const sameFileAndComment = side => `document.querySelector(".git-diff-path")?.textContent === "a.txt" &&
      document.querySelector(".git-diff-side")?.textContent === ${JSON.stringify(side)} &&
      document.querySelector(".git-diff-comment-text")?.textContent === "Keep this addition"`
    await addComment('.git-diff-add .git-diff-gutter', 'Keep this addition')
    await click('button[aria-label="Stage a.txt"]')
    await until('/Staged \\(2\\)/.test(document.body.textContent)', 'a.txt staged')
    assert.match(gitIn('status', '--porcelain'), /^M[ M] a\.txt$/m, 'the real index changed')
    await until(sameFileAndComment('staged'), 'selection and comment follow a.txt when staged')
    await click('button[aria-label="Unstage a.txt"]')
    await until('/Staged \\(1\\)/.test(document.body.textContent) && /Changes \\(1\\)/.test(document.body.textContent)', 'a.txt unstaged again')
    await until(sameFileAndComment('working tree'), 'selection and comment follow a.txt when unstaged')
    assert.equal(await ui('document.body.textContent.includes("Mark resolved")'), false)

    gitIn('add', '--', 'a.txt')
    service.requestRefresh(PROFILE)
    await until(sameFileAndComment('staged'), 'selection and comment also follow external staging')
    await writeFile(join(alpha, 'a.txt'), 'one\ntwo\nthree\n')
    service.requestRefresh(PROFILE)
    await until('!!document.querySelector("button[aria-label=\\"Stage a.txt\\"]")', 'a.txt is partially staged')
    const clickWorkingFile = () => clickByText('.git-group[aria-label="Changes"] .git-entry', 'a.txt')
    await clickWorkingFile()
    await until('document.querySelector(".git-diff-add")?.textContent.endsWith("+three\\n")', 'working side shows only the remaining change')
    await addComment('.git-diff-context button[aria-label="Comment on line 2"]', 'Review the context in the working diff')
    await click('button[aria-label="Stage a.txt"]')
    await until(sameFileAndComment('staged'), 'staging the rest keeps the staged comment')
    await until('document.querySelector(".git-diff-unanchored li")?.textContent === "Review the context in the working diff"', 'a moved draft with different context is shown without an anchor')
    const promptCount = await ui('window.__inserted.length')
    await clickByText('.git-diff-comments-bar button', 'Add comments to prompt')
    await until(`window.__inserted.length === ${promptCount + 1}`, 'the preserved comments go to the prompt')
    assert.match((await ui('window.__inserted.at(-1)')).text, /Unanchored comment:\s+Review the context in the working diff/)
    await click('button[aria-label="Unstage a.txt"]')
    await until(sameFileAndComment('working tree'), 'selection follows the file back after unstaging')
    assert.match(await text('.git-diff-unanchored'), /Review the context in the working diff/)
    await writeFile(join(alpha, 'a.txt'), 'one\ntwo\n')
    service.requestRefresh(PROFILE)
    results.stagingCommentContinuity = true

    const key = (keyCode, modifiers = []) => {
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
      window.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
    }
    const focusFilter = async () => {
      await ui('document.querySelector(".git-path-filter").focus()')
      await until('document.activeElement?.matches(".git-path-filter")', 'filter receives keyboard input')
    }
    await ui('document.querySelector(".git-tabs [aria-selected=true]").focus()')
    key('Right')
    await until('document.activeElement?.textContent === "Turns" && !!document.querySelector(".git-turns")', 'Right selects Turns')
    // The check's service has no checkpoint store: the tab says so and lists nothing.
    await until('document.querySelector(".git-turns")?.innerText.includes("Turn checkpoints are not available here")', 'Turns without a store')
    key('Right')
    await until('document.activeElement?.textContent === "History" && !!document.querySelector(".git-history") && !document.querySelector(".git-turns")', 'Right selects History')
    key('Home')
    await until('document.activeElement?.textContent.startsWith("Changes") && !!document.querySelector(".git-path-filter")', 'Home returns to Changes')
    await focusFilter()
    window.webContents.insertText('NEW.TXT')
    await until('document.querySelectorAll(".git-entry").length === 1 && document.querySelector(".git-entry-name")?.textContent === "new.txt"', 'case-insensitive path match')
    key('Down')
    await until('document.activeElement?.matches(".git-entry") && document.querySelector(".git-diff-path")?.textContent === "new.txt"', 'Down previews the first match')
    await clickByText('.git-group-action', 'Stage shown')
    await until('!!document.querySelector(".git-group[aria-label=Staged] .git-entry")', 'only the matching untracked file is staged')
    assert.deepEqual(gitIn('diff', '--cached', '--name-only').trim().split(/\r?\n/).sort(), ['b.txt', 'new.txt'])
    await clickByText('.git-group-action', 'Unstage shown')
    await until('!!document.querySelector(".git-group[aria-label=Untracked] .git-entry")', 'filtered file unstaged')
    await focusFilter()
    window.webContents.insertText('missing')
    await until('document.querySelectorAll(".git-entry").length === 0 && document.body.textContent.includes("No matching files.")', 'empty filter result')
    key('Escape')
    await until('document.querySelector(".git-path-filter")?.value === "" && document.querySelectorAll(".git-entry").length === 4', 'Escape restores all file rows')
    key('Down')
    await until('document.activeElement?.closest(".git-group")?.ariaLabel === "Staged"', 'first file focused')
    key('Down')
    await until('document.activeElement?.closest(".git-group")?.ariaLabel === "Changes"', 'Down crosses into changed files')
    const keyboardModifier = process.platform === 'darwin' ? 'meta' : 'control'
    key('Down', [keyboardModifier])
    await until('document.activeElement?.closest(".git-group")?.ariaLabel === "Untracked"', 'modifier moves focus independently')
    key('Down', [keyboardModifier])
    await until('document.activeElement === [...document.querySelectorAll(".git-entry")].at(-1)', 'focus skips an untracked file without marking it')
    key('Space')
    await until('document.querySelector(".git-entry-selected")?.closest(".git-group")?.ariaLabel === "Untracked"', 'Space previews the focused file')
    assert.equal(await ui('document.querySelectorAll(".git-entry-marked").length'), 2, 'Space toggled a second file without a system shortcut')
    key('Up', [keyboardModifier])
    await until('document.activeElement === document.querySelector(".git-group[aria-label=Untracked] .git-entry")', 'focus moves to the skipped file')
    key('Space')
    await until('document.querySelector(".git-marked-count")?.textContent === "3 selected"', 'third file marked')
    key('Space')
    await until('document.querySelector(".git-marked-count")?.textContent === "2 selected"', 'third file unmarked')
    assert.deepEqual(await ui('({ pressed: document.querySelectorAll(".git-entry[aria-pressed=true]").length, focused: document.activeElement?.getAttribute("aria-pressed"), preview: document.activeElement?.getAttribute("aria-current") })'),
      { pressed: 2, focused: 'false', preview: 'true' }, 'pressed rows match the toolbar even when the previewed file is unmarked')
    key('Down', [keyboardModifier])
    await until('document.activeElement?.getAttribute("aria-pressed") === "true"', 'focus moved to a marked file')
    key('Space')
    await until('document.querySelectorAll(".git-entry[aria-pressed=true]").length === 1 && !document.querySelector(".git-marked")', 'one file stays marked after the toolbar closes')
    await focusFilter()
    window.webContents.insertText('NEW.TXT')
    await until('document.querySelectorAll(".git-entry").length === 1', 'filter narrowed for keyboard dismissal')
    key('Down')
    await until('document.activeElement?.matches(".git-entry")', 'focus moved to the matching file')
    key('Escape')
    await until('document.activeElement?.matches(".git-path-filter") && document.querySelector(".git-path-filter")?.value === "" && document.querySelectorAll(".git-entry").length === 4', 'Escape on a file clears the filter and returns focus to search')
    results.keyboardAndFilter = true

    // 11b. Several files at once: Ctrl+click (Cmd on macOS) a changed and an untracked file, stage both, then unstage both.
    const pickKey = process.platform === 'darwin' ? 'meta' : 'control'
    const entryIn = (group, index) => `[...document.querySelectorAll(".git-group")].find(candidate => candidate.getAttribute("aria-label") === ${JSON.stringify(group)}).querySelectorAll(".git-entry")[${index}]`
    const pickEntryIn = async (group, index, modifiers = []) => {
      await ui(`(() => { for (const old of document.querySelectorAll("[data-pick]")) old.removeAttribute("data-pick"); ${entryIn(group, index)}.setAttribute("data-pick", "") })()`)
      await click('[data-pick]', modifiers)
    }
    const untrackedName = await ui(`${entryIn('Untracked', 0)}.querySelector(".git-entry-name").textContent`)
    await pickEntryIn('Changes', 0)
    assert.equal(await ui('!document.querySelector(".git-marked")'), true, 'one file selected: no bar')
    await pickEntryIn('Untracked', 0, [pickKey])
    await until('/2 selected/.test(document.querySelector(".git-marked")?.innerText || "")', 'two files selected across Changes and Untracked')
    assert.equal(await ui('document.querySelectorAll(".git-entry-marked").length'), 2)
    await clickByText('.git-marked button', 'Stage')
    await until('/Staged \\(3\\)/.test(document.body.textContent) && /Untracked \\(1\\)/.test(document.body.textContent) && !document.querySelector(".git-marked")', 'both staged together')
    assert.match(gitIn('status', '--porcelain'), /^M[ M] a\.txt$/m, 'the changed file is in the real index')
    assert.ok(gitIn('status', '--porcelain').split(/\r?\n/).some(line => line.startsWith('A ') && line.endsWith(untrackedName.replace(/\/$/, ''))), 'and so is the untracked one')
    const stagedNames = await ui('[...[...document.querySelectorAll(".git-group")].find(group => group.getAttribute("aria-label") === "Staged").querySelectorAll(".git-entry-name")].map(element => element.textContent)')
    const aIndex = stagedNames.indexOf('a.txt')
    const newIndex = stagedNames.indexOf(untrackedName)
    await pickEntryIn('Staged', aIndex)
    await pickEntryIn('Staged', newIndex, [pickKey])
    await until('/2 selected/.test(document.querySelector(".git-marked")?.innerText || "")', 'two staged files selected')
    await click(`button[aria-label="Unstage the 2 selected files"]`)
    await until('/Staged \\(1\\)/.test(document.body.textContent) && /Changes \\(1\\)/.test(document.body.textContent) && /Untracked \\(2\\)/.test(document.body.textContent)', 'a row button unstages the whole selection')
    results.multiSelect = true

    const untrackedGroup = await ui('[...document.querySelectorAll(".git-group")].find(group => group.getAttribute("aria-label") === "Untracked").querySelector(".git-group-action").textContent')
    assert.equal(untrackedGroup, 'Stage all')
    await ui('(() => { const group = [...document.querySelectorAll(".git-group")].find(candidate => candidate.getAttribute("aria-label") === "Untracked"); group.querySelector(".git-group-action").setAttribute("data-pick", "") })()')
    await click('[data-pick]')
    await until('/Staged \\(3\\)/.test(document.body.textContent) && !/Untracked/.test(document.body.textContent)', 'stage all untracked')
    assert.deepEqual((await groups()).map(title => title.replace(/ \(\d+\)/, '')), ['Staged', 'Changes'])
    results.stageAndUnstage = true

    // 12. Type a message and commit; the real repository gets exactly that commit.
    await ui('document.querySelector(".git-commit textarea").focus()')
    window.webContents.insertText('feat: committed from the panel')
    await until('document.querySelector(".git-commit textarea").value === "feat: committed from the panel"', 'message typed')
    await screenshot('commit-box.png')
    const headBefore = gitIn('rev-parse', 'HEAD').trim()
    await click('.git-commit-button')
    await until('/Committed [0-9a-f]{7}: feat: committed from the panel/.test(document.querySelector(".git-message-info")?.innerText || "")', 'commit reported')
    assert.equal(gitIn('log', '-1', '--format=%s').trim(), 'feat: committed from the panel')
    assert.notEqual(gitIn('rev-parse', 'HEAD').trim(), headBefore)
    assert.equal(await ui('document.querySelector(".git-commit textarea")?.value ?? ""'), '', 'the message box is cleared')
    assert.equal(gitIn('diff', '--cached', '--name-only').trim(), '', 'nothing is left staged')
    results.commit = true

    // 13. A repository hook needs approval first, then runs; a slow hook can be cancelled.
    const hookPath = join(alpha, '.git', 'hooks', 'pre-commit')
    const marker = join(directory, 'hook-ran.txt')
    await mkdir(join(alpha, '.git', 'hooks'), { recursive: true })
    await rm(hookPath, { force: true })
    await writeFile(hookPath, `#!/bin/sh\necho "hook says hi" >&2\necho ran > "${forwardSlashes(marker)}"\n`, { mode: 0o755 })
    await writeFile(join(alpha, 'hooked.txt'), 'x\n')
    service.requestRefresh(PROFILE)
    await until('[...document.querySelectorAll(".git-entry-name")].some(element => element.innerText === "hooked.txt")', 'new file listed')
    await click('button[aria-label="Stage hooked.txt"]')
    await until('/Staged \\(1\\)/.test(document.body.textContent)', 'hooked.txt staged')
    await ui('document.querySelector(".git-commit textarea").focus()')
    window.webContents.insertText('chore: through a hook')
    await until('document.querySelector(".git-commit textarea").value === "chore: through a hook"', 'second message typed')
    await click('.git-commit-button')
    await until('!!document.querySelector(".git-hooks")', 'hook approval requested')
    assert.match(await text('.git-hooks'), /pre-commit/)
    assert.equal(existsSync(marker), false, 'nothing ran before approval')
    const linked = join(realpathSync.native(directory), 'approval-worktree')
    git(beta, 'worktree', 'add', '-q', '-b', 'approval-worktree', linked)
    await writeFile(join(linked, 'staged.txt'), 'unrelated\n')
    git(linked, 'add', '.')
    const otherHead = git(linked, 'rev-parse', 'HEAD')
    const otherLinked = join(realpathSync.native(directory), 'other', 'approval-worktree')
    git(beta, 'worktree', 'add', '-q', '--detach', otherLinked)
    reportedWorktrees.push(linked, otherLinked)
    service.requestRefresh(PROFILE)
    const linkedSelected = `document.querySelector(".git-repo-selected .git-repo-path")?.textContent === ${JSON.stringify(linked)}`
    await click('.git-repo-switch')
    await until('document.querySelectorAll(".git-repos:popover-open .git-repo-path").length === 2', 'both worktree paths are listed')
    for (const path of [linked, otherLinked]) {
      assert.ok(await ui(`[...document.querySelectorAll('.git-repo-path')].some(element => element.innerText === ${JSON.stringify(path)} && element.checkVisibility())`),
        'same-named worktrees have visible, distinct paths')
    }
    await chooseRepo(linked)
    await until(`${linkedSelected} && !!document.querySelector(".git-commit textarea")`, 'manual switch loads the other staged file')
    assert.equal(await ui('!!document.querySelector(".git-hooks")'), false, 'the other repository has no approval')
    await chooseRepo('alpha')
    await until('document.querySelector(".git-commit textarea")?.value === "chore: through a hook"', 'the original draft is preserved')
    await click('.git-commit-button')
    await until('!!document.querySelector(".git-hooks")', 'the original repository asks again')
    await ui(`window.__setWorktree(${JSON.stringify(linked)})`)
    await until(`${linkedSelected} && !!document.querySelector(".git-commit textarea")`, 'automatic switch loads the worktree')
    assert.equal(await ui('!!document.querySelector(".git-hooks")'), false, 'automatic switching clears the pending approval too')
    assert.equal(git(linked, 'rev-parse', 'HEAD'), otherHead, 'the other repository never committed')
    assert.equal(existsSync(marker), false, 'the original hook never ran')
    await ui('window.__setWorktree(null)')
    await chooseRepo('alpha')
    await until('document.querySelector(".git-commit textarea")?.value === "chore: through a hook"', 'the original draft is still present')
    await click('.git-commit-button')
    await until('!!document.querySelector(".git-hooks")', 'fresh approval requested in the original repository')
    await screenshot('hooks-approval.png')
    // Simulate a terminal changing branches after the renderer sends its approval but before main checks it.
    const originalCommit = service.commit.bind(service)
    service.commit = async (...args) => {
      if (args[5] !== null) gitIn('switch', '-q', '-c', 'approval-race')
      return originalCommit(...args)
    }
    await clickByText('.git-hooks button', 'Allow these hooks')
    await until('/changed after Git asked for hook approval/.test(document.querySelector(".git-message-error")?.textContent || "")', 'main refuses an approval for the previous branch')
    service.commit = originalCommit
    assert.equal(existsSync(marker), false, 'the stale approval did not run the hook')
    gitIn('switch', '-q', 'main')
    gitIn('branch', '-d', 'approval-race')
    service.requestRefresh(PROFILE)
    await until('document.querySelector(".git-branch-name")?.textContent === "main"', 'the original branch is shown again')
    await click('.git-commit-button')
    await until('!!document.querySelector(".git-hooks")', 'fresh approval requested on the original branch')
    const beforeModeChange = gitIn('rev-parse', 'HEAD')
    assert.match(gitIn('ls-files', '-s', '--', 'hooked.txt'), /^100644 /, 'initial approval is for a non-executable file')
    service.commit = async (...args) => {
      if (args[5] !== null) gitIn('update-index', '--chmod=+x', '--', 'hooked.txt')
      return originalCommit(...args)
    }
    await clickByText('.git-hooks button', 'Allow these hooks')
    await until('/staged files changed/i.test(document.querySelector(".git-message-error")?.textContent || "")', 'main refuses approval after a mode-only change')
    service.commit = originalCommit
    assert.equal(gitIn('rev-parse', 'HEAD'), beforeModeChange, 'changing the staged mode did not commit')
    assert.equal(existsSync(marker), false, 'the hook did not run after a mode-only change')
    assert.match(gitIn('ls-files', '-s', '--', 'hooked.txt'), /^100755 /)
    await clickByText('.git-group[aria-label="Staged"] .git-entry', 'hooked.txt')
    await until('/new file mode 100755/.test(document.querySelector(".git-diff-lines")?.textContent || "")', 'the new mode is shown')
    gitIn('update-index', '--chmod=-x', '--', 'hooked.txt')
    service.requestRefresh(PROFILE)
    await until('/new file mode 100644/.test(document.querySelector(".git-diff-lines")?.textContent || "")', 'the original mode is restored')
    // A new approval can use the now-current staged version.
    await click('.git-commit-button')
    await until('!!document.querySelector(".git-hooks")', 'fresh approval requested for the original mode')
    await clickByText('.git-hooks button', 'Allow these hooks')
    await until('/Committed/.test(document.querySelector(".git-message-info")?.innerText || "")', 'committed after approval')
    assert.equal(existsSync(marker), true, 'the approved hook ran')
    assert.equal(gitIn('log', '-1', '--format=%s').trim(), 'chore: through a hook')

    await writeFile(hookPath, '#!/bin/sh\necho "slow hook started"\nsleep 30\n', { mode: 0o755 })
    await writeFile(join(alpha, 'slow.txt'), 'x\n')
    service.requestRefresh(PROFILE)
    await until('[...document.querySelectorAll(".git-entry-name")].some(element => element.innerText === "slow.txt")', 'slow.txt listed')
    await click('button[aria-label="Stage slow.txt"]')
    await until('/Staged \\(1\\)/.test(document.body.textContent)', 'slow.txt staged')
    await ui('document.querySelector(".git-commit textarea").focus()')
    window.webContents.insertText('chore: never finishes')
    await until('document.querySelector(".git-commit textarea").value === "chore: never finishes"', 'third message typed')
    await click('.git-commit-button')
    await until('!!document.querySelector(".git-hooks")', 'the changed hook is a new question')
    await clickByText('.git-hooks button', 'Allow these hooks')
    await until('/slow hook started/.test(document.querySelector(".git-progress")?.textContent || "")', 'the hook output streams into the panel')
    assert.equal(await ui('document.querySelector(".git-commit .git-output-details").open'), false)
    await click('.git-commit .git-output-details summary')
    await until('/slow hook started/.test(document.querySelector(".git-commit .git-progress")?.innerText || "")', 'expanded output shows the running hook')
    assert.match(await text('.git-commit-button'), /Committing/)
    // While a write runs, no other repository can be selected, so Cancel and the output can only mean the repository running it.
    assert.equal(await ui('[...document.querySelectorAll(".git-repo")].find(element => element.innerText.includes("beta")).disabled'), true, 'other repositories are locked during a write')
    assert.equal(await ui('document.querySelector(".git-overview-toggle")?.disabled'), true, 'overview toggle is disabled while a write runs')
    await chooseRepo('beta')
    await delay(150)
    assert.match(await text('.git-repo-selected'), /alpha/, 'a click on a locked repository does nothing')
    window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Escape' }); window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Escape' })
    await until('!document.querySelector(".git-repos:popover-open")', 'Escape dismisses the repository picker')
    await ui(`window.__setWorktree(${JSON.stringify(linked)})`)
    await until('!!document.querySelector(".git-commit-row .git-commit-button:disabled")', 'the active commit still owns the operation')
    assert.match(await text('.git-repo-selected'), /alpha/, 'automatic following also waits while Git is running')
    const headBeforeCancel = gitIn('rev-parse', 'HEAD').trim()
    await clickByText('.git-commit-row button', 'Cancel')
    await until(`${linkedSelected} && !!document.querySelector(".git-commit textarea")`, 'automatic following resumes after the write')
    assert.equal(await ui('!!document.querySelector(".git-message-error, .git-output, .git-hooks, .git-progress")'), false, 'worktree shows none of the original repository’s feedback')
    await chooseRepo('alpha')
    await until('/Cancelled/.test(document.querySelector(".git-message-error")?.innerText || "")', 'cancelled')
    assert.equal(await ui('document.querySelector(\'.git-feedback[data-area="commit"] details\').open'), false)
    await click('.git-feedback[data-area="commit"] summary')
    await until('/slow hook started/.test(document.querySelector(".git-output")?.innerText || "")', 'the hook output belongs to the original repository')
    await chooseRepo('beta')
    await until('document.querySelector(".git-repo-selected")?.innerText.startsWith("beta")', 'manual switch after the failure')
    assert.equal(await ui('!!document.querySelector(".git-message-error, .git-output")'), false, 'manual switching hides another repository’s errors and output')
    await chooseRepo('alpha')
    await until('document.querySelector(".git-commit textarea")?.value === "chore: never finishes"', 'back in the original repository')
    assert.equal(gitIn('rev-parse', 'HEAD').trim(), headBeforeCancel, 'no commit was made')
    assert.equal(existsSync(join(alpha, '.git', 'index.lock')), false, 'cancelling during a hook leaves no lock behind')
    assert.equal(await ui('!!document.querySelector(".git-commit textarea")?.value'), true, 'the message is kept for another try')
    await screenshot('cancelled.png')
    results.hooksAndCancel = true
    results.repositoryScopedFeedback = true
    // The local commits in the next step would each wait for the slow hook.
    await rm(hookPath, { force: true })
    await ui('window.__setWorktree(null)')
    reportedWorktrees.length = 0
    service.requestRefresh(PROFILE)

    // 14. Fetch, Pull and Push against a real (local) remote; a new branch is only published after the person confirms.
    const bare = join(directory, 'remote.git')
    await mkdir(bare)
    git(bare, 'init', '-q', '--bare')
    git(alpha, 'reset', '-q')                                        // the cancelled commit left slow.txt staged
    git(alpha, 'remote', 'add', 'origin', bare)
    git(alpha, 'push', '-q', '-u', 'origin', 'main')
    git(directory, 'clone', '-q', bare, 'colleague')
    const colleague = join(directory, 'colleague')
    const remoteHead = (branch = 'main') => git(bare, 'rev-parse', `refs/heads/${branch}`).trim()
    service.requestRefresh(PROFILE)
    await until('document.querySelector(".git-branch-upstream")?.innerText === "origin/main"', 'the upstream is shown')
    await screenshot('sync-idle.png')
    assert.equal(await ui('[...document.querySelectorAll(".git-sync-row button")].map(element => element.innerText).join("|")'), 'Fetch|Pull|Push', 'nothing to pull or push yet')
    assert.equal(await ui('[...document.querySelectorAll(".git-sync-row button")].filter(element => element.disabled).map(element => element.innerText).join("|")'), 'Push', 'Push says there is nothing to do; Pull fetches first, so it stays available')

    await writeFile(join(colleague, 'theirs.txt'), 'from a colleague\n')
    git(colleague, 'add', '.'); git(colleague, 'commit', '-q', '-m', 'colleague work'); git(colleague, 'push', '-q', 'origin', 'HEAD')
    await clickByText('.git-sync-row button', 'Fetch')
    await until('/Fetched origin\\./.test(document.querySelector(\'.git-feedback[data-area="sync"] .git-message-info\')?.innerText || "")', 'fetch reported')
    await until('[...document.querySelectorAll(".git-sync-row button")].some(element => element.innerText === "Pull \u21931")', 'the fetch shows one commit to pull')
    assert.equal(existsSync(join(alpha, 'theirs.txt')), false, 'a fetch changes no file')
    await clickByText('.git-sync-row button', 'Pull')
    await until('/Fast-forwarded main/.test(document.querySelector(".git-message-info")?.innerText || "")', 'pull reported')
    assert.equal(existsSync(join(alpha, 'theirs.txt')), true, 'the pull brought the file in')
    assert.equal(git(alpha, 'rev-parse', 'HEAD').trim(), remoteHead())

    git(alpha, 'commit', '-q', '--allow-empty', '-m', 'local work')
    service.requestRefresh(PROFILE)
    await until('[...document.querySelectorAll(".git-sync-row button")].some(element => element.innerText === "Push \u21911")', 'one commit to push')
    await clickByText('.git-sync-row button', 'Push')
    await until('/Pushed main to origin\\/main/.test(document.querySelector(".git-message-info")?.innerText || "")', 'push reported')
    assert.equal(remoteHead(), git(alpha, 'rev-parse', 'HEAD').trim(), 'the remote has the commit')

    git(alpha, 'checkout', '-q', '-b', 'topic')
    git(alpha, 'commit', '-q', '--allow-empty', '-m', 'topic work')
    service.requestRefresh(PROFILE)
    await until('[...document.querySelectorAll(".git-sync-row button")].some(element => element.innerText === "Publish\u2026")', 'a branch without an upstream offers Publish')
    await checkStorage()
    await until('document.querySelector(".git-branch-current")?.innerText.includes("no upstream")', 'topic has no upstream')
    await clickByText('.git-sync-row button', 'Publish')
    await until('!!document.querySelector(".git-publish")', 'publishing asks first')
    assert.throws(() => remoteHead('topic'), 'nothing was sent before the confirmation')
    assert.match(await text('.git-publish'), /topic/)
    await screenshot('publish-confirm.png')
    await clickByText('.git-publish button', 'Publish to origin')
    await until('/Published topic to origin/.test(document.querySelector(".git-message-info")?.innerText || "")', 'publish reported')
    assert.equal(remoteHead('topic'), git(alpha, 'rev-parse', 'HEAD').trim())
    assert.equal(git(alpha, 'rev-parse', '--abbrev-ref', '@{upstream}').trim(), 'origin/topic')
    await until('document.querySelector(".git-branch-current")?.innerText.includes("origin/topic")', 'publishing updates the open branch list')
    git(colleague, 'fetch', '-q', 'origin')
    git(colleague, 'checkout', '-q', '-b', 'topic', 'origin/topic')
    git(colleague, 'commit', '-q', '--allow-empty', '-m', 'peer topic work')
    git(colleague, 'push', '-q', 'origin', 'topic')
    git(alpha, 'commit', '-q', '--allow-empty', '-m', 'local topic work')
    service.requestRefresh(PROFILE)
    await until('document.querySelector(".git-sync-row")?.innerText.includes("Push ↑1")', 'one local commit before pulling')
    assert.doesNotMatch(await text('.git-branch-current'), /↓1/)
    await clickByText('.git-sync-row button', 'Pull')
    await until('document.querySelector(".git-branch-current")?.innerText.includes("↑1 ↓1")', 'a diverged pull refreshes the open branch list')
    git(alpha, 'merge', '-q', '--no-edit', 'origin/topic')
    git(alpha, 'push', '-q', 'origin', 'topic')
    service.requestRefresh(PROFILE)
    await clickByText('.git-tabs button', 'Changes')
    await until('!!document.querySelector(".git-commit textarea")', 'Changes reopened')
    results.sync = true

    // 15. Branches: suggest, edit and create, then switch (asked first, refused while a session is working).
    await writeFile(join(alpha, 'branch-staged.txt'), 'keep this staged\n')
    gitIn('add', '--', 'branch-staged.txt')
    const headBeforeBranch = gitIn('rev-parse', 'HEAD')
    const statusBeforeBranch = gitIn('status', '--porcelain')
    assert.match(statusBeforeBranch, /^A  branch-staged\.txt$/m)
    assert.match(statusBeforeBranch, /^ M a\.txt$/m)
    const branchInput = '[aria-label="New branch name"]'
    const taskTitleInput = '[aria-label="Task title"]'
    const valueOf = selector => `document.querySelector(${JSON.stringify(selector)})?.value`
    const fillField = async (selector, value) => {
      await ui(`{ const input = document.querySelector(${JSON.stringify(selector)}); input.focus(); input.select() }`)
      window.webContents.insertText(value)
      await until(`${valueOf(selector)} === ${JSON.stringify(value)}`, `typed ${value}`)
    }
    const branchButton = label => clickByText('.git-branch-new button', label)
    const waitForBranchList = () => until('[...document.querySelectorAll(".git-branch-new button")].some(button => button.textContent === "Suggest name" && !button.disabled)', 'suggestions are ready')
    const chooseBranchRepo = async name => {
      const target = JSON.stringify(name)
      await until(`[...document.querySelectorAll('.git-repo:not(:disabled) .git-repo-name')].some(repo => repo.textContent === ${target})`, `${name} can be selected`)
      await chooseRepo(name)
      await until(`document.querySelector('.git-repo-selected .git-repo-name')?.textContent === ${target}`, `${name} is selected`)
      await waitForBranchList()
    }

    await fillField('.git-commit textarea', 'feat(git): Add branch name suggestions')
    await clickByText('.git-tabs button', 'Branches')
    await waitForBranchList()
    assert.match(await text('.git-branch-current'), /topic/, 'the current branch is marked')
    gitIn('branch', 'feat/add-branch-name-suggestions')
    await click('button[aria-label="Rescan repositories"]')
    await until('document.querySelector(".git-branches").innerText.includes("feat/add-branch-name-suggestions")', 'rescan loads an externally created branch')
    const refsBeforeSuggestion = gitIn('branch', '--list')
    await branchButton('Suggest name')
    await until(`${valueOf(branchInput)} === 'feat/add-branch-name-suggestions-2'`, 'the suggestion uses the draft and finds a free name')
    assert.equal(gitIn('branch', '--list'), refsBeforeSuggestion, 'suggesting a name creates no branch')
    assert.equal(gitIn('branch', '--show-current').trim(), 'topic', 'suggesting a name leaves the checked-out branch alone')
    assert.equal(gitIn('rev-parse', 'HEAD'), headBeforeBranch)

    await chooseBranchRepo('beta')
    assert.equal(await ui(valueOf(branchInput)), '', 'the other repository has its own branch draft')
    await branchButton('Suggest name')
    await until(`!!document.querySelector(${JSON.stringify(taskTitleInput)})`, 'a blank commit draft asks for a task title')
    await fillField(taskTitleInput, 'Fix search filters')
    await branchButton('Suggest from title')
    await until(`${valueOf(branchInput)} === 'fix-search-filters'`, 'the task title supplies the branch name')
    await chooseBranchRepo('alpha')
    assert.equal(await ui(valueOf(branchInput)), 'feat/add-branch-name-suggestions-2', 'the originating draft is restored')

    await fillField(branchInput, 'feat/add-branch-name-suggestions')
    await branchButton('Create and switch')
    await until('/A branch with that name already exists/.test(document.querySelector(".git-message-error")?.innerText || "")', 'Git refuses an occupied name')
    await waitForBranchList()
    assert.equal(await ui(valueOf(branchInput)), 'feat/add-branch-name-suggestions', 'failed creation keeps the draft')
    await fillField(branchInput, 'ui-branch')
    await screenshot('branches.png')
    await branchButton('Create and switch')
    await until('/Created and switched to ui-branch/.test(document.querySelector(".git-message-info")?.innerText || "")', 'branch created')
    assert.equal(gitIn('branch', '--show-current').trim(), 'ui-branch')
    assert.equal(gitIn('rev-parse', 'HEAD'), headBeforeBranch)
    assert.equal(gitIn('status', '--porcelain'), statusBeforeBranch, 'creating at HEAD preserves staged and unstaged changes')
    await until('/ui-branch/.test(document.querySelector(".git-branch-current")?.innerText || "")', 'the list shows the new current branch')
    assert.equal(await ui(valueOf(branchInput)), '', 'successful creation clears the originating draft')
    await chooseBranchRepo('beta')
    assert.equal(await ui(valueOf(branchInput)), 'fix-search-filters', 'creating in alpha leaves the other draft intact')
    await fillField(branchInput, 'manual-beta')
    await branchButton('Create and switch')
    await until('/Created and switched to manual-beta/.test(document.querySelector(".git-message-info")?.innerText || "")', 'manual entry also creates a branch')
    assert.equal(git(join(workspace, 'beta'), 'branch', '--show-current').trim(), 'manual-beta')
    await chooseBranchRepo('alpha')
    await fillField(branchInput, 'manual-branch')

    agentBusy = true
    await click('button[aria-label="Switch to main"]')
    await until('/is working/.test(document.querySelector(".git-message-error")?.innerText || "")', 'a working session blocks the switch')
    assert.equal(git(alpha, 'branch', '--show-current').trim(), 'ui-branch', 'nothing moved')
    assert.equal(confirmations.length, 0, 'the person was not even asked')
    agentBusy = false
    await waitForBranchList()
    await click('button[aria-label="Switch to main"]')
    await until('/Switched to main/.test(document.querySelector(".git-message-info")?.innerText || "")', 'switched')
    assert.equal(git(alpha, 'branch', '--show-current').trim(), 'main')
    assert.equal(await ui(valueOf(branchInput)), 'manual-branch', 'switching to an existing branch keeps a manually entered draft')
    assert.equal(confirmations.length, 1)
    assert.equal(confirmations[0].title, 'Switch to "main"?')
    gitIn('reset', '-q', '--', 'branch-staged.txt')
    await rm(join(alpha, 'branch-staged.txt'))
    results.branches = true

    // 16. Discard: a tracked file (a copy is saved first), an untracked file (to the "bin"), a declined window, and a working session.
    await clickByText('.git-tabs button', 'Changes')
    await until('!!document.querySelector("button[aria-label=\\"Discard a.txt\\"]")', 'Discard is offered on a changed file')
    assert.match(gitIn('status', '--porcelain'), /^ M a\.txt$/m, 'a.txt has an unstaged edit')
    const edited = await readFile(join(alpha, 'a.txt'), 'utf8')
    confirmations.length = 0
    await screenshot('discard-buttons.png')
    await click('button[aria-label="Discard a.txt"]')
    await until('/Discarded 1 change/.test(document.querySelector(".git-message-info")?.innerText || "")', 'discard reported')
    assert.equal(confirmations.length, 1)
    assert.equal(confirmations[0].title, 'Discard 1 change?')
    assert.equal(confirmations[0].danger, true)
    assert.match(confirmations[0].detail, /a\.txt/)
    assert.equal((await readFile(join(alpha, 'a.txt'), 'utf8')).replace(/\r/g, ''), 'one\n', 'back to the committed version')
    const { readdir } = await import('node:fs/promises')
    const saved = await readdir(copies)
    assert.equal(saved.length, 1, 'one saved copy')
    assert.equal(await readFile(join(copies, saved[0], 'files', 'a.txt'), 'utf8'), edited, 'it holds what was discarded')
    assert.match(await text('.git-message-info'), /A copy of the changed file is saved in/)

    await until('[...document.querySelectorAll(".git-entry-name")].some(element => element.innerText === "slow.txt")', 'the untracked file is listed')
    await click('button[aria-label="Discard slow.txt"]')
    // The notice from the previous discard may still be on screen for a moment, so wait for the file itself to be gone.
    for (let waited = 0; existsSync(join(alpha, 'slow.txt')) && waited < 12_000; waited += 50) await delay(50)
    assert.equal(existsSync(join(alpha, 'slow.txt')), false, 'the untracked file was discarded')
    await until('/Discarded 1 change/.test(document.querySelector(".git-message-info")?.innerText || "")', 'the untracked discard was reported')
    assert.equal((await readdir(bin)).length, 1, 'it is in the bin')

    await writeFile(join(alpha, 'keep.txt'), 'keep me\n')
    service.requestRefresh(PROFILE)
    await until('[...document.querySelectorAll(".git-entry-name")].some(element => element.innerText === "keep.txt")', 'a new untracked file is listed')
    confirmAnswer = false
    await click('button[aria-label="Discard keep.txt"]')
    await until('/Nothing was discarded/.test(document.querySelector(".git-message-info")?.innerText || "")', 'declining is reported as a notice')
    assert.equal(existsSync(join(alpha, 'keep.txt')), true, 'declining deletes nothing')
    confirmAnswer = true
    agentBusy = true
    confirmations.length = 0
    await click('button[aria-label="Discard keep.txt"]')
    await until('/is working/.test(document.querySelector(".git-message-error")?.innerText || "")', 'a working session blocks the discard')
    assert.equal(confirmations.length, 0, 'the person was not asked')
    assert.equal(existsSync(join(alpha, 'keep.txt')), true)
    agentBusy = false
    results.discard = true

    // 17. Amend: an unpushed commit is reworded from the panel; once it is pushed, Amend says it is not possible.
    git(alpha, 'commit', '--allow-empty', '--no-verify', '-q', '-m', 'amend me')
    const countBefore = gitIn('rev-list', '--count', 'HEAD').trim()
    const headBeforeAmend = gitIn('rev-parse', 'HEAD').trim()
    service.requestRefresh(PROFILE)
    const aheadBeforeAmend = gitIn('rev-list', '--count', 'origin/main..HEAD').trim()
    await until(`document.querySelector(".git-sync-row")?.innerText.includes("Push ↑${aheadBeforeAmend}")`, 'the panel has refreshed to the commit to amend')
    // An earlier step left a draft in the box: clear it, so the box closes and Amend is offered the way a person would find it.
    const clearDraft = async () => {
      await ui('document.querySelector(".git-commit textarea").focus(); document.querySelector(".git-commit textarea").select()')
      window.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' }); window.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' })
    }
    await clearDraft()
    await until('!!document.querySelector(".git-amend-open")', 'Amend is offered when there is a commit')
    await clickByText('.git-amend-open', 'Amend last commit')
    await until('document.querySelector(".git-commit textarea")?.value === "amend me"', 'the last message fills the box')
    assert.equal(await ui('document.querySelector(".git-amend-toggle input").checked'), true)
    await clickByText('.git-tabs button', 'Branches')
    await waitForBranchList()
    await branchButton('Suggest name')
    await until(`!!document.querySelector(${JSON.stringify(taskTitleInput)})`, 'an amend message does not supply the suggestion')
    assert.equal(await ui(valueOf(branchInput)), 'manual-branch')
    await chooseBranchRepo('beta')
    await chooseBranchRepo('alpha')
    await branchButton('Suggest name')
    await until(`!!document.querySelector(${JSON.stringify(taskTitleInput)})`, 'the untouched amend prefill remains ineligible after changing repositories')
    await clickByText('.git-tabs button', 'Changes')
    await until('!!document.querySelector(".git-amend-toggle input")', 'commit controls return after leaving Branches')
    await click('.git-amend-toggle input')
    await until('document.querySelector(".git-amend-toggle input")?.checked', 'amend is reopened')
    await fillField('.git-commit textarea', 'amend me, reworded')
    assert.match(await text('.git-commit-button'), /Amend commit/)
    await screenshot('amend.png')
    await click('.git-commit-button')
    await until('/Amended [0-9a-f]{7}: amend me, reworded/.test(document.querySelector(".git-message-info")?.innerText || "")', 'amend reported')
    assert.equal(gitIn('log', '-1', '--format=%s').trim(), 'amend me, reworded')
    assert.equal(gitIn('rev-list', '--count', 'HEAD').trim(), countBefore, 'no commit was added')
    assert.notEqual(gitIn('rev-parse', 'HEAD').trim(), headBeforeAmend, 'the commit was replaced')

    // Delay the read so the user can edit while the old message is on the way.
    const readHead = service.getHeadCommit.bind(service)
    const releaseHead = Promise.withResolvers()
    service.getHeadCommit = async (...args) => {
      const info = await readHead(...args)
      await releaseHead.promise
      return info
    }
    await click('.git-amend-open')
    await until('document.querySelector(".git-amend-toggle input")?.checked', 'Amend opens while the message is loading')
    await fillField('.git-commit textarea', 'keep this draft')
    releaseHead.resolve()
    await until('!!document.querySelector(".git-commit-button:enabled")', 'the delayed message has loaded')
    service.getHeadCommit = readHead
    assert.equal(await ui(valueOf('.git-commit textarea')), 'keep this draft')
    git(alpha, 'commit', '--allow-empty', '-q', '-m', 'intervening commit')
    const intervening = gitIn('rev-parse', 'HEAD').trim()
    service.requestRefresh(PROFILE)
    await until('document.querySelector(".git-feedback")?.textContent.includes("Amend was turned off: the last commit changed")', 'an intervening commit stops Amend')
    assert.equal(await ui('document.querySelector(".git-amend-toggle input").checked'), false)
    assert.equal(await ui(valueOf('.git-commit textarea')), 'keep this draft')

    // No file-list change or new commit. A branch switch still invalidates a pending approval.
    await writeFile(hookPath, '#!/bin/sh\nexit 0\n', { mode: 0o755 })
    await click('.git-amend-toggle input')
    await until('!!document.querySelector(".git-commit-button:enabled")', 'Amend on the new commit is ready')
    await click('.git-commit-button')
    await until('!!document.querySelector(".git-hooks")', 'Amend asks to run the hook')
    git(alpha, 'switch', '-q', '-c', 'same-tip')
    service.requestRefresh(PROFILE)
    await until('document.querySelector(".git-feedback")?.textContent.includes("Amend was turned off: the branch changed")', 'a branch switch stops Amend')
    assert.equal(await ui('document.querySelector(".git-amend-toggle input").checked'), false)
    assert.equal(await ui('!!document.querySelector(".git-hooks")'), false)
    assert.equal(await ui(valueOf('.git-commit textarea')), 'keep this draft')
    git(alpha, 'switch', '-q', 'main')
    service.requestRefresh(PROFILE)
    await until('document.querySelector(".git-branch-name").textContent === "main"', 'back on the original branch')
    assert.equal(await ui('!!document.querySelector(".git-hooks")'), false)
    for (const ref of ['main', 'same-tip']) assert.equal(gitIn('rev-parse', ref).trim(), intervening)
    await rm(hookPath)

    // A prior panel branch result must not hide subsequent warnings in the Branches tab.
    await clickByText('.git-tabs button', 'Branches')
    await until(`!!document.querySelector('button[aria-label="Switch to same-tip"]:enabled')`, 'same-tip can be selected')
    await click('button[aria-label="Switch to same-tip"]')
    await until('/Switched to same-tip/.test(document.querySelector(".git-message-info")?.innerText || "")', 'panel branch switch reported')
    await clickByText('.git-tabs button', 'Changes')
    for (const branch of ['main', 'same-tip']) {
      await until('!!document.querySelector(".git-amend-toggle input:enabled")', 'Amend is available after switching')
      await click('.git-amend-toggle input')
      await until('!!document.querySelector(".git-commit-button:enabled")', 'Amend loaded after switching')
      git(alpha, 'switch', '-q', branch)
      service.requestRefresh(PROFILE)
      await until('document.querySelector(".git-feedback[data-area=commit]")?.textContent === "Amend was turned off: the branch changed."', 'one warning by the draft')
      assert.equal(await ui('document.querySelector(".git-amend-toggle input").checked'), false)
      assert.equal(await ui(valueOf('.git-commit textarea')), 'keep this draft')
    }
    await clickByText('.git-tabs button', 'Branches')
    await until('/Switched to same-tip/.test(document.querySelector(".git-feedback[data-area=branch]")?.innerText || "")', 'the Branches tab still reports the switch')
    await clickByText('.git-tabs button', 'Changes')
    git(alpha, 'switch', '-q', 'main')
    service.requestRefresh(PROFILE)
    await until('document.querySelector(".git-branch-name").textContent === "main"', 'ready to publish main')
    await clearDraft()
    git(alpha, 'push', '-q', 'origin', 'main')
    service.requestRefresh(PROFILE)
    await until('!!document.querySelector(".git-amend-open")', 'Amend can be opened again')
    await clickByText('.git-amend-open', 'Amend last commit')
    await until('/already on origin\\/main/.test(document.querySelector(".git-note")?.innerText || "")', 'a pushed commit says why it cannot be amended')
    assert.equal(await ui('document.querySelector(".git-commit-button").disabled'), true)
    await screenshot('amend-published.png')
    await ui('document.querySelector(".git-amend-toggle input").click()')
    await until('!document.querySelector(".git-commit")', 'turning Amend off closes the box again')
    results.amend = true
    // A shallow boundary can change traversal order at an existing offset even when the tip stays fixed.
    const rootCommit = git(delta, 'rev-list', '--max-parents=0', 'HEAD').trim()
    const side = Array.from({ length: 75 }, (_, i) => [
      'commit refs/heads/side', 'committer Check <check@example.com> ' + (1_700_100_000 + i) + ' +0000',
      'data 4', 'side', ...(i === 0 ? ['from ' + rootCommit] : []), '',
    ].join('\n')).join('\n')
    execFileSync('git', ['fast-import', '--quiet'], { cwd: delta, input: side + '\n', stdio: 'pipe' })
    const merge = git(delta, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-p', 'side', '-m', 'shallow merge').trim()
    git(delta, 'branch', 'shallow-merge', merge)
    const shallow = join(workspace, 'shallow')
    git(workspace, 'clone', '-q', '--branch', 'shallow-merge', '--depth=31', pathToFileURL(delta).href, shallow)
    await click('button[aria-label="Rescan repositories"]')
    await until('[...document.querySelectorAll(".git-repo-name")].some(row => row.textContent === "shallow")', 'shallow clone discovered')
    await chooseRepo('shallow')
    await clickByText('.git-tabs button', 'History')
    await until('document.querySelectorAll(".git-log li").length === 50', 'first shallow page')
    const oldPage = await hashes()
    const boundaries = (await readFile(join(shallow, '.git', 'shallow'), 'utf8')).trim().split(/\s+/)
    const boundaryIndex = oldPage.findIndex(hash => boundaries.some(oid => oid.startsWith(hash)))
    assert.ok(boundaryIndex >= 0, 'the initial page includes a shallow boundary')
    await click('.git-log > li:nth-child(' + (boundaryIndex + 1) + ') .git-log-subject')
    await until('document.querySelector(".git-commit-details")?.textContent.includes("Fetch parent commit")', 'shallow boundary explains why its patch is unavailable')
    assert.equal(await ui('document.querySelectorAll(".git-commit-file").length'), 0)
    git(shallow, 'fetch', '-q', '--deepen=40', 'origin')
    assert.equal(git(shallow, 'rev-parse', 'HEAD').trim(), merge)
    const deepHashes = git(shallow, 'rev-list', 'HEAD').trim().split(/\s+/).map(hash => hash.slice(0, 7))
    assert.notDeepEqual(oldPage, deepHashes.slice(0, 50), 'deepening reordered the first page')
    await click('.git-history > button')
    await until('document.querySelector(".git-history > button")?.disabled === false', 'deepened history loaded')
    // The button reads as enabled until the click above has been handled, so wait for the page the click loads.
    await until(`JSON.stringify([...document.querySelectorAll(".git-log-meta code")].map(element => element.innerText)) === ${JSON.stringify(JSON.stringify(deepHashes.slice(0, 50)))}`, 'a changed traversal restarts on the current first page')
    await click('.git-history > button')
    await until('document.querySelectorAll(".git-log li").length === 100', 'deepened second page')
    assert.deepEqual(await hashes(), deepHashes.slice(0, 100))
    results.shallowHistory = true

    // Repositories overview: two repos + nested linked worktree + identical filename + unavailable repo + drafts/diffs + 320px header fit.
    const alphaWt = join(workspace, 'alpha-wt')
    const brokenRepo = join(workspace, 'broken-repo')
    git(alpha, 'worktree', 'add', '-q', alphaWt, '-b', 'overview-wt')
    await mkdir(brokenRepo, { recursive: true })
    await writeFile(join(brokenRepo, '.git'), 'invalid pointer\n')
    await writeFile(join(alpha, 'shared.txt'), 'from-alpha\n')
    git(alpha, 'add', 'shared.txt')
    await writeFile(join(alphaWt, 'shared.txt'), 'from-alpha-wt\n')
    await writeFile(join(beta, 'shared.txt'), 'from-beta\n')
    git(beta, 'add', 'shared.txt')
    await click('button[aria-label="Rescan repositories"]')
    await until('[...document.querySelectorAll(".git-repo-name")].some(row => row.textContent === "alpha-wt") && [...document.querySelectorAll(".git-repo-name")].some(row => row.textContent === "broken-repo")', 'overview fixture repos discovered')
    await click('.git-overview-toggle')
    await until('!!document.querySelector(".git-overview") && !document.querySelector(".git-repo-view")', 'repositories overview opened')
    assert.equal(await ui('document.querySelectorAll(".git-commit, .git-sync, .git-entry-action, .git-group-action").length'), 0, 'overview has no Git write controls')
    assert.equal(await ui('!!document.querySelector(\'.git-overview-worktrees[aria-label="Linked worktrees of alpha"] .git-overview-row\')'), true, 'linked worktree grouped under alpha')
    assert.match(await ui('[...document.querySelectorAll(".git-overview-row")].find(el => el.innerText.includes("broken-repo"))?.innerText || ""'), /Unavailable/)
    assert.doesNotMatch(await ui('[...document.querySelectorAll(".git-overview-row")].find(el => el.innerText.includes("broken-repo"))?.innerText || ""'), /Clean|No commits yet/)
    // Clicking alpha from overview opens alpha's own shared.txt diff and keeps its commit draft.
    await clickByText('.git-overview-row', 'alpha\n')
    await until('!document.querySelector(".git-overview") && /alpha/.test(document.querySelector(".git-repo-selected")?.innerText || "")', 'alpha opened from overview')
    await until('[...document.querySelectorAll(".git-entry-name")].some(el => el.innerText === "shared.txt")', 'alpha shared.txt listed')
    await clickByText('.git-entry', 'shared.txt')
    await until('/\\+from-alpha\\b/.test(document.querySelector(".git-diff-lines")?.innerText || "")', 'alpha diff for shared.txt')
    await ui('(() => { const ta = document.querySelector(".git-commit textarea"); ta.focus(); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "draft: alpha overview"); ta.dispatchEvent(new Event("input", { bubbles: true })) })()')
    // Clicking alpha-wt opens its own shared.txt diff without inheriting alpha's diff or draft.
    await click('.git-overview-toggle')
    await until('!!document.querySelector(".git-overview")', 'overview reopened')
    await clickByText('.git-overview-row', 'alpha-wt')
    await until('!document.querySelector(".git-overview") && /alpha-wt/.test(document.querySelector(".git-repo-selected")?.innerText || "")', 'alpha-wt opened from overview')
    await until('[...document.querySelectorAll(".git-entry-name")].some(el => el.innerText === "shared.txt")', 'alpha-wt shared.txt listed')
    await clickByText('.git-entry', 'shared.txt')
    await until('/\\+from-alpha-wt\\b/.test(document.querySelector(".git-diff-lines")?.innerText || "")', 'alpha-wt diff for shared.txt')
    // Clicking beta opens beta's own shared.txt diff and keeps an independent draft.
    await click('.git-overview-toggle')
    await until('!!document.querySelector(".git-overview")', 'overview reopened for beta')
    await clickByText('.git-overview-row', 'beta')
    await until('!document.querySelector(".git-overview") && /beta/.test(document.querySelector(".git-repo-selected")?.innerText || "")', 'beta opened from overview')
    await until('[...document.querySelectorAll(".git-entry-name")].some(el => el.innerText === "shared.txt")', 'beta shared.txt listed')
    await clickByText('.git-entry', 'shared.txt')
    await until('/\\+from-beta\\b/.test(document.querySelector(".git-diff-lines")?.innerText || "")', 'beta diff for shared.txt')
    await ui('(() => { const ta = document.querySelector(".git-commit textarea"); ta.focus(); Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "draft: beta overview"); ta.dispatchEvent(new Event("input", { bubbles: true })) })()')
    // Returning to alpha preserves alpha's commit draft.
    await click('.git-overview-toggle')
    await until('!!document.querySelector(".git-overview")', 'overview reopened to return to alpha')
    // Live local refresh updates overview counts without leaving overview.
    await writeFile(join(beta, 'live-overview.txt'), 'live\n')
    service.requestRefresh(PROFILE)
    await until('/2 changes/.test([...document.querySelectorAll(".git-overview-row")].find(el => el.innerText.includes("beta"))?.innerText || "")', 'overview updates on local status refresh')
    // Verify 320px minimum-width header layout has no horizontal overflow.
    window.setContentSize(320, 900)
    await delay(100)
    const headerFit = await ui(`(() => {
      const header = document.querySelector('.git-panel-header').getBoundingClientRect()
      const items = [...document.querySelectorAll('.git-panel-header > *')].map(el => el.getBoundingClientRect())
      return { width: header.width, right: header.right, maxRight: Math.max(...items.map(r => r.right)), minLeft: Math.min(...items.map(r => r.left)) }
    })()`)
    assert.ok(headerFit.maxRight <= headerFit.right + 1 && headerFit.minLeft >= 0, `header fits at 320px: ${JSON.stringify(headerFit)}`)
    window.setContentSize(460, 900)
    await delay(100)
    await clickByText('.git-overview-row', 'alpha\n')
    await until('!document.querySelector(".git-overview") && document.querySelector(".git-commit textarea")?.value === "draft: alpha overview"', 'alpha draft preserved across overview navigation')
    // The draft typed into beta's message box above is kept with beta, and the subscription recovery check expects an
    // empty box there, as it finds when it runs alone. Take the draft out while shared.txt is still staged: the commit
    // button is then disabled only once the panel itself has dropped the draft.
    await chooseRepo('beta')
    await until('document.querySelector(".git-commit textarea")?.value === "draft: beta overview"', 'beta draft kept while alpha was open')
    await until('!!document.querySelector(".git-commit-button:enabled")', 'beta can commit its draft')
    await clearDraft()
    await until('document.querySelector(".git-commit textarea")?.value === "" && !!document.querySelector(".git-commit-button:disabled")', 'beta draft cleared')
    // Restore clean beta and remove temporary overview fixtures before subscription recovery check.
    git(beta, 'reset', '-q', 'HEAD', '--', 'shared.txt')
    await rm(join(beta, 'shared.txt'), { force: true })
    await rm(join(beta, 'live-overview.txt'), { force: true })
    git(alpha, 'worktree', 'remove', '--force', alphaWt)
    await rm(brokenRepo, { recursive: true, force: true })
    await click('button[aria-label="Rescan repositories"]')
    await until('![...document.querySelectorAll(".git-repo-name")].some(row => row.textContent === "broken-repo")', 'temporary overview fixtures cleaned up')
    results.overview = true

    await checkSubscriptionRecovery()

    assert.equal(service.hasSubscribers(), true)
    await click('button[aria-label="Close Git panel"]')
    await until('!!document.querySelector("#closed")', 'panel closed')
    const end = Date.now() + 5_000
    while (service.hasSubscribers() && Date.now() < end) await delay(40)
    assert.equal(service.hasSubscribers(), false, 'closing the panel releases the project in the main process')
    results.teardown = true

    await service.dispose()
    await writeFile(join(out, 'result.json'), JSON.stringify({ passed: true, ...results }, null, 2))
    app.quit()

    // Exercise WSL visibility against one live GitService and throwaway local repositories.
    // Closing the last subscriber releases the repository IDs without stopping the worker.
    async function checkWslResubscribe() {
      const waitFor = async (condition, label) => {
        for (let i = 0; i < 250; i++) { if (condition()) return; await delay(20) }
        assert.fail(label)
      }
      const choose = async () => {
        await until('!!document.querySelector(".git-group")', 'file list')
        await clickByText('.git-group[aria-label="Changes"] .git-entry', 'a.txt')
        await until('!!document.querySelector(".git-diff-add .git-diff-gutter")', 'working file')
      }
      // Hold each requested diff after Git finishes but before IPC returns to the panel.
      const switchDuringPrompt = async clickAction => {
        const before = await ui('window.__inserted.length')
        holdContext()
        try {
          await clickAction()
          await waitForGit(() => contextWaiting, 'prompt diff reached the IPC barrier')
          await ui('window.__setTool("browser")')
          await ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
          assert.equal(service.hasSubscribers(), true, 'keep the prompt action subscribed while hidden')
        } finally {
          releaseContext()
        }
        await waitFor(() => !service.hasSubscribers(), 'release the hidden subscription after prompt insertion')
        await ui('window.__setTool("git")')
        await until('!!document.querySelector(".git-group")', 'return after preparing a prompt')
        const prompts = await ui('window.__inserted')
        assert.equal(prompts.length, before + 1, 'insert exactly once')
        assert.equal(prompts[before].tabId, 'tab-1')
        return prompts[before].text
      }
      const hide = async () => {
        await ui('window.__setTool("browser")')
        await waitFor(() => !service.hasSubscribers(), 'unsubscribe while reading')
      }
      const pre = 'document.querySelector(".git-diff-lines")'
      const frames = () => ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      const position = () => ui(`(() => {
        const lines = ${pre}
        const top = lines.getBoundingClientRect().top
        const row = [...lines.querySelectorAll('[data-line-number]')].find(line => {
          const rect = line.getBoundingClientRect()
          return rect.bottom > top && rect.top < top + lines.clientHeight
        })
        return { top: lines.scrollTop, left: lines.scrollLeft, row: row?.dataset.lineNumber, rowTop: row?.getBoundingClientRect().top - top }
      })()`)
      const scroll = async (top, left) => {
        await ui(`${pre}.scrollTo(${left}, ${top})`)
        await frames()
        const result = await position()
        assert.ok(result.top > 0 && result.left > 0 && result.row, 'read a long, wide diff')
        return result
      }
      const note = '!!document.querySelector(".git-diff-lines [data-note-id=reading]")'
      const annotated = async () => {
        await until('!!document.querySelector(".git-diff-lines [data-note-id=below]")', 'long annotated diff restored')
        await frames()
        assert.equal(await ui(note), noteAbove)
      }
      const showReading = async () => {
        await ui('window.__setTool("git")')
        await waitForGit(`${pre}?.innerText.includes("row 260")`, 'diff before inline notes')
      }
      const returnToFile = async () => {
        await showReading()
        await annotated()
      }
      const holdNotesOnReturn = async (above = noteAbove) => {
        await hide()
        noteAbove = above
        readingNotes = Promise.withResolvers()
        await showReading()
        await waitFor(() => readingNotes.waiting, 'notes read started')
        await frames()
        assert.equal(await ui(note), false)
      }
      const releaseNotes = async () => {
        readingNotes.resolve()
        readingNotes = undefined
        await annotated()
      }
      const atStart = async label => assert.deepEqual(await ui(`[${pre}.scrollTop, ${pre}.scrollLeft]`), [0, 0], label)
      await until('!!document.querySelector(".git-commit-row")', 'staged file ready')
      alphaOnly = true
      await clickByText('.git-entry', 'reading.txt')
      await annotated()
      const middle = await scroll(2650, 120)
      await holdNotesOnReturn()
      assert.equal((await position()).top, middle.top, 'restore before the note arrives')
      await releaseNotes()
      assert.deepEqual(await position(), middle, 'return to the same row after Chromium lays out the note')
      await hide()
      await returnToFile()
      assert.deepEqual(await position(), middle, 'switching twice without scrolling keeps the position')

      // Add notes can finish while the reader uses another tool. Check both changes in layout.
      await holdNotesOnReturn(false)
      await releaseNotes()
      const afterRemoval = await position()
      const beforeAddition = await scroll(1700, 95)
      await holdNotesOnReturn(true)
      await releaseNotes()
      const afterAddition = await position()
      for (const [before, after, action] of [[beforeAddition, afterAddition, 'adding'], [middle, afterRemoval, 'removing']]) {
        assert.equal(after.row, before.row, `${action} a note above the reader preserves the row`)
        assert.ok(Math.abs(after.rowTop - before.rowTop) <= 1, `${action} a note preserves the offset within the row`)
        assert.equal(after.left, before.left)
      }
      assert.ok(afterAddition.top > beforeAddition.top && afterRemoval.top < middle.top, 'offsets follow the changed layout')

      // A draft remounts with autofocus, and until then the old offset is past the end of the diff.
      await clickByText('.git-diff-note-actions button', 'Ask')
      await until(`!!${editor}`, 'note editor open')
      await replaceEditorText('Still reading')
      const bottom = await scroll(100_000, 90)
      await holdNotesOnReturn()
      assert.ok((await position()).top < bottom.top, 'the provisional restore is clamped')
      await ui(`${pre}.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control', ctrlKey: true, bubbles: true }))`)
      await hide()
      readingNotes.resolve()
      readingNotes = undefined
      await returnToFile()
      assert.equal(await ui(`document.activeElement === ${editor} && ${editor}.value`), 'Still reading')
      assert.deepEqual(await position(), bottom, 'another switch while waiting cannot save a clamped offset or follow autofocus')
      pressDiffKey([], 'Escape')
      await until(`!${editor}`, 'draft closed')

      await scroll(2600, 110)
      await holdNotesOnReturn()
      await ui(`${pre}.focus({ preventScroll: true })`)
      pressDiffKey([], 'Home')
      await until(`${pre}.scrollTop === 0`, 'reader moved while waiting')
      await ui(`${pre}.scrollLeft = 0`)
      await releaseNotes()
      await atStart('late notes respect manual scrolling')
      await hide()
      await returnToFile()
      await atStart('a deliberate return to zero survives a switch')

      const beforeFailure = await scroll(2400, 80)
      await holdNotesOnReturn()
      readingNotes.reject(new Error('Simulated notes read failure'))
      readingNotes = undefined
      const failure = 'document.querySelector(".git-diff-area .git-message-error")?.innerText.includes("The notes could not be loaded")'
      await until(failure, 'the failed notes read offers a retry')
      await frames()
      assert.deepEqual(await ui(`[${pre}.scrollTop, ${pre}.scrollLeft]`), [beforeFailure.top, beforeFailure.left], 'a failed notes read leaves the diff in place')
      await clickByText('.git-diff-area .git-message-error button', 'Try again')
      await annotated()
      assert.ok(!await ui(failure), 'retry loads the notes and clears the failure')
      const lastTop = await ui(`${pre}.scrollTo(100, 1800); window.__setTool("browser"); ${pre}.scrollTop`)
      assert.ok(lastTop > 0 && lastTop !== beforeFailure.top)
      await waitFor(() => !service.hasSubscribers(), 'unsubscribe in the same task as a scroll')
      await returnToFile()
      assert.equal((await position()).top, lastTop, 'capture before the queued scroll event')

      // Untracked files have identical content in both modes. The mode alone invalidates the saved position.
      await click('.git-diff-whole-file')
      await until('!!document.querySelector(".git-change-marker")', 'whole file navigation')
      await annotated()
      await atStart('Whole file starts at the top')
      await scroll(2300, 50)
      await holdNotesOnReturn()
      await click('[aria-label="Next change"]')
      await until(`document.querySelector('.git-diff-line[data-jump]')?.dataset.lineNumber === '1'`, 'jump to first change')
      const jumped = await position()
      assert.equal(jumped.row, '1')
      await releaseNotes()
      assert.deepEqual(await position(), jumped, 'late notes respect change navigation')
      await click('.git-diff-whole-file')
      await until('!document.querySelector(".git-change-marker")', 'back to changes only')
      await annotated()
      await atStart('the previous changes-only position was discarded')

      await scroll(2100, 75)
      await clickByText('.git-entry', 'other.txt')
      await until(`${pre}?.innerText.includes("not a match")`, 'another file')
      await clickByText('.git-entry', 'reading.txt')
      await annotated()
      await atStart('a file detour discards the position even without scrolling the other file')
      await scroll(2300, 60)
      await hide()
      const path = join(alpha, 'reading.txt')
      await writeFile(path, 'new first line\n' + await readFile(path, 'utf8'))
      await returnToFile()
      await atStart('changed content cannot reuse the position')
      await scroll(2100, 70)
      await hide()
      git(alpha, 'add', 'reading.txt')
      await returnToFile()
      assert.equal(await text('.git-diff-side'), 'staged')
      await atStart('a different side cannot inherit the position')
      await hide()
      git(alpha, 'restore', '--staged', '--', 'reading.txt')
      await returnToFile()

      const message = await switchDuringPrompt(() => clickByText('.git-commit-row button', 'Draft with Copilot'))
      assert.match(message, /conventional-commit message/)
      assert.match(message, /### b\.txt/)
      await clickByText('.git-entry', 'b.txt')
      await until('document.querySelector(".git-diff-lines")?.innerText.includes("buzz")', 'staged diff')
      const retryNotice = 'document.querySelector(".git-diff-area")?.innerText.includes("Rescan repositories")'
      await until(retryNotice, 'transient AI notes failure')
      await click('button[aria-label="Rescan repositories"]')
      await until('document.querySelector(".git-diff-lines")?.innerText.includes("buzz") && !' + retryNotice, 'rescan retries notes on an unchanged diff')
      assert.ok(stagedNotesReads >= 2)
      await click('.git-diff-whole-file')
      await until('document.querySelector(".git-diff-lines")?.innerText.includes("bee")', 'whole file loaded')
      const wholeNotice = 'document.querySelector(".git-diff-area")?.innerText.includes("Turn off Whole file")'
      await until(wholeNotice, 'AI notes explain a truncated whole-file view even without a saved note')
      const plain = await scroll(3200, 80)
      const compact = await switchDuringPrompt(() => click('.git-diff-head .git-diff-add-prompt'))
      assert.match(compact, /staged change to .*b\.txt[\s\S]*\+buzz/)
      assert.doesNotMatch(compact, /^ bee$/m)
      await until('document.querySelector(".git-diff-lines")?.innerText.includes("bee")', 'whole file restored')
      await until(wholeNotice, 'whole file notes settled')
      await frames()
      assert.deepEqual(await position(), plain, 'restore the diff after a pending action releases the hidden subscription')
      await click('.git-diff-whole-file')
      await until('document.querySelector(".git-diff-whole-file")?.ariaPressed === "false"', 'reset whole file')
      await until('document.querySelector(".git-diff-lines")?.innerText.includes("buzz")', 'changes beyond the preview')
      assert.equal(await ui(wholeNotice), false, 'the notice does not carry over to changes only')

      await choose()
      await until('!!document.querySelector(".git-diff-note")', 'note seeded')

      // Add notes asks main once, says what became of the request, and pastes only when main typed nothing.
      const addNotes = async (outcome, message, meanwhile) => {
        const before = await ui('window.__inserted.length')
        notesRequest = undefined
        await click('.git-diff-add-notes')
        await waitFor(() => notesRequest, 'notes request reached main')
        assert.equal(notesRequest.tabId, 'tab-1')
        const { repoId, ...report } = notesRequest.report
        assert.match(repoId, /^repo-/)
        assert.deepEqual(report, { profileId: PROFILE, toolTabId: GIT_TAB, path: 'a.txt', staged: false, wholeFile: false })
        await until('document.querySelector(".git-diff-add-notes").disabled && document.querySelector(".git-diff-add-notes").innerText === "Asking…"', 'one request at a time')
        await meanwhile?.()
        notesRequest.resolve(outcome)
        await until(`document.body.innerText.includes(${JSON.stringify(message)})`, `notes request ${outcome.result}`)
        await until('!document.querySelector(".git-diff-add-notes").disabled', 'ready again')
        return (await ui('window.__inserted')).slice(before)
      }
      assert.deepEqual(await addNotes({ result: 'sent' }, 'will appear on its diff'), [])
      assert.deepEqual(await addNotes({ result: 'pasted' }, 'Check the terminal and press Enter'), [])
      assert.deepEqual(await addNotes({ result: 'changed' }, 'not submitted'), [])
      assert.deepEqual(await addNotes({ result: 'changed', typed: true }, 'It is shown above the terminal'), [])
      const shown = label => until(`document.querySelector(".unsent-input textarea")?.value === ${JSON.stringify(unsentText)}`, label)
      unsentText = 'p'.repeat(4_200) + ' and my words'
      await ui('window.__setUnsent(1)')
      await shown('all the unsent text')
      unsentText += '\nand more'
      await ui('window.__setUnsent(2)')
      await shown('text added later')
      await clickByText('.unsent-input button', 'Dismiss')
      await until('!document.querySelector(".unsent-input")', 'unsent text dismissed')
      assert.equal(dismissedUnsent, 2)
      assert.deepEqual(await addNotes({ result: 'refused', message: 'Refused by main.' }, 'Refused by main.'), [])
      const pastedNotes = await addNotes({ result: 'paste', reason: 'busy', prompt: 'Notes prompt' }, 'because it is busy')
      assert.deepEqual(pastedNotes.map(({ tabId, text }) => ({ tabId, text })), [{ tabId: 'tab-1', text: 'Notes prompt' }])
      assert.deepEqual(await addNotes({ result: 'paste', reason: 'busy', prompt: 'Notes prompt' }, 'nothing was sent', async () => {
        await clickByText('.git-entry', 'b.txt')
        await until('document.querySelector(".git-diff-lines")?.innerText.includes("buzz")', 'another file opened meanwhile')
      }), [])
      await choose()
      await until('!!document.querySelector(".git-diff-note")', 'note shown again')
      await click('.git-diff-add .git-diff-gutter')
      await checkDiffEditing()
      await ui('window.__setAvailability("cli-only")')
      await click('.git-diff-add .git-diff-gutter')
      await until('document.querySelector(".git-diff-ask")?.disabled && document.querySelector(".git-diff-shortcuts").innerText.includes("read the reply in the CLI")', 'line editor for direct submission')
      await replaceEditorText('Why this addition?')
      const inserted = await ui('window.__inserted.length')
      for (const result of ['refused', 'pasted', 'changed', 'sent']) {
        const before = lineRequests.length
        pressDiffKey()
        pressDiffKey()
        await waitFor(() => lineRequests.length > before, 'Enter reaches the line handler')
        await until(`${editor}?.readOnly`, 'line submission held')
        pressDiffKey([], 'Escape')
        assert.equal(await ui(`${editor}.value`), 'Why this addition?')
        assert.equal(lineRequests.length, before + 1, 'no second send while pending')
        const request = lineRequests[before]
        assert.equal(request.tabId, 'tab-1')
        assert.equal(request.report.path, 'a.txt')
        assert.equal(request.anchor.side, 'new')
        assert.equal(request.anchor.line, 2)
        assert.equal(request.question, 'Why this addition?')
        request.resolve(result === 'refused' ? { result, message: 'Copilot is busy.' } : { result, typed: result === 'sent' })
        if (result === 'sent') {
          await until(`!${editor}`, 'submitted question cleared')
          assert.match(await text('.git-diff-area'), /unsent keys are shown above the terminal/)
        } else {
          await until(`${editor} && !${editor}.readOnly`, 'unsent question kept')
          assert.equal(await ui(`${editor}.value`), request.question)
          assert.match(await text('.git-diff-area'), result === 'refused' ? /Copilot is busy/ : /pasted text before trying again/)
        }
      }
      assert.equal(await ui('window.__inserted.length'), inserted, 'direct Enter never falls back to renderer paste')
      assert.equal(await ui('document.querySelectorAll(".git-diff-comment").length'), 0, 'direct Enter never saves')
      await click('.git-diff-add .git-diff-gutter')
      await until('!!document.querySelector(".git-diff-comment-input")', 'comment editor')
      window.webContents.insertText('Keep this addition')
      const unfinished = 'document.querySelector(".git-diff-comment-input")?.value === "Keep this addition"'
      await until(unfinished, 'unfinished comment')
      await ui('window.__setTool("browser")')
      await waitFor(() => !service.hasSubscribers(), 'unsubscribe with an unfinished comment')
      await ui('window.__setTool("git")')
      await until(unfinished, 'restore the selected file and unfinished comment')
      assert.equal(drafts?.comments.length ?? 0, 0, 'editing alone must not save the comment')
      await ui(`${editor}.focus()`)
      pressDiffKey(['control'])
      const saved = 'document.querySelector(".git-diff-comment-text")?.textContent === "Keep this addition"'
      await until(saved, 'saved comment')
      await click('.git-diff-comment-edit')
      await until(unfinished, 'edit for blank save check')
      await replaceEditorText('   ')
      pressDiffKey(['control'])
      assert.ok(await ui('document.querySelector(".git-diff-comment-actions button").disabled'))
      pressDiffKey([], 'Escape')
      await until(saved, 'blank shortcut never deletes an existing comment')
      await click('.git-diff-comment-edit')
      await until(unfinished, 'edit for Cmd+Enter')
      await ui(`${editor}.dispatchEvent(new KeyboardEvent("keydown", { key:"Enter", metaKey:true, bubbles:true, cancelable:true }))`)
      await until(saved, 'Cmd+Enter saves without sending')
      assert.equal(lineRequests.length, 4)
      await ui('window.__setAvailability("running")')
      await ui('window.__setTool("browser")')
      await waitFor(() => !service.hasSubscribers(), 'hidden panel should unsubscribe')
      drafts = undefined
      await ui('window.__setTool("git")')
      await until(saved, 'saved comment after resubscription')
      await waitFor(() => drafts, 'draft handoff after resubscription')
      assert.equal(drafts.comments.length, 1)

      const hold = Promise.withResolvers()
      let stages = 0
      const originalStage = service.stage.bind(service)
      service.stage = async () => { stages++; return hold.promise }
      await click('button[aria-label="Stage a.txt"]')
      await waitFor(() => stages, 'stage request')
      await ui('window.__setTool("browser")')
      await ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      assert.equal(service.hasSubscribers(), true, 'keep the pending write subscribed')
      hold.resolve({ ok: false, reason: 'index-lock', message: 'Simulated write failure', output: '' })
      await waitFor(() => !service.hasSubscribers(), 'unsubscribe after the write finishes')
      await ui('window.__setTool("git")')
      await until('document.body.innerText.includes("Simulated write failure")', 'write feedback on return')
      await until(saved, 'saved comment after the failed write')
      await until('!!document.querySelector(".git-diff-note")', 'note loaded')
      await clickByText('.git-diff-note-actions button', 'Ask')
      await checkDiffEditing()
      await clickByText('.git-diff-note-actions button', 'Ask')
      await until(`!!${editor}`, 'reopened note')
      await replaceEditorText('Try this question')
      refuseNote = true
      for (const modifiers of [['control'], ['meta']]) {
        const before = noteAttempts.length
        pressDiffKey(modifiers)
        await waitFor(() => noteAttempts.length > before, 'note confirm shortcut')
        await until(`!${editor}.readOnly`, 'note refusal keeps the draft')
        assert.equal(await ui(`${editor}.value`), 'Try this question')
      }
      refuseNote = false
      pressDiffKey([], 'Escape')
      await until(`!${editor}`, 'note closed')
      await clickByText('.git-diff-note-actions button', 'Ask')
      await until('!!document.querySelector(".git-diff-note-ask-form textarea")', 'question editor')
      await replaceEditorText('Why this change?')
      const question = 'document.querySelector(".git-diff-note-ask-form textarea")?.value === "Why this change?"'
      await until(question, 'unfinished note question')
      await ui('window.__setTool("browser")')
      await waitFor(() => !service.hasSubscribers(), 'unsubscribe while editing a question')
      await ui('window.__setTool("git")')
      await waitForGit(question, 'restore the question on the same note')
      holdStatus = Promise.withResolvers()
      await ui(`${editor}.focus()`)
      pressDiffKey()
      pressDiffKey()
      await waitForGit(() => preparing, 'question preparation reached status')
      assert.deepEqual(noteAttempts, ['Try this question', 'Try this question', 'Why this change?'])
      await ui('window.__setTool("browser")')
      await ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      assert.equal(service.hasSubscribers(), true, 'keep the subscription for the remaining diff reads')
      await ui('window.__setTool("git")')
      await until(question, 'restore pending question')
      assert.equal(await ui('document.querySelector(".git-diff-note-ask-form button").disabled'), true)
      await ui('window.__setTool("browser")')
      await ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      holdStatus.resolve()
      await waitForGit(() => !service.hasSubscribers(), 'release the hidden subscription after question preparation')
      assert.equal(prepared?.note.thread.length, 1)
      assert.equal(prepared.note.thread[0].text, 'Why this change?')
      await ui('window.__setTool("git")')
      await until('document.querySelector(".git-diff-note-pending")?.innerText.includes("Sent")', 'return to the submitted note after sending')
      assert.equal(await ui('!!document.querySelector(".git-diff-note-ask-form")'), false)
      await clickByText('.git-diff-note-actions button', 'Ask follow-up')
      await until('document.querySelector(".git-diff-note-ask-form textarea")?.value === ""', 'sent text cleared')
      await clickByText('.git-diff-note-ask-form button', 'Cancel')
      assert.equal(sends, 1, 'never repeat the question')
      assert.equal(stages, 1, 'never replay the write')

      // Deletion can wait behind other work in the note service before resolving the repository.
      let removed = false
      ipcMain.handle('desktop:git-notes-delete', async (event, profile, ...args) => {
        await waitContext()
        removed = await removeNote(profile, event.sender.id, ...args)
        return removed
      })
      holdContext()
      await clickByText('.git-diff-note-actions button', 'Remove')
      await waitFor(() => contextWaiting, 'note deletion started')
      await ui('window.__setTool("browser")')
      await ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      assert.equal(service.hasSubscribers(), true, 'retain subscription for queued note deletion')
      releaseContext()
      await waitFor(() => !service.hasSubscribers(), 'release after deletion')
      assert.equal(removed, true)
      await ui('window.__setTool("git")')
      await until(saved, 'return after removing an AI note')
      // A rejected line Ask preserves the draft, never saves a comment and cannot fall back to pasting.
      const insertions = await ui('window.__inserted.length')
      await click('.git-diff-context .git-diff-gutter')
      await until('document.querySelector(".git-diff-ask")?.disabled', 'empty Ask disabled')
      window.webContents.insertText('Why keep this?')
      await until('!!document.querySelector(".git-diff-ask:enabled")', 'ready to ask')
      refuseQuestion = true
      await click('.git-diff-ask')
      await until('document.querySelector(".git-diff-ask")?.innerText === "Retry"', 'rejected question can retry')
      assert.equal(await ui('document.querySelector(".git-diff-comment-input").value'), 'Why keep this?')
      assert.equal(await ui('window.__inserted.length'), insertions)
      const beforeRetry = noteAttempts.length
      await ui(`${editor}.focus()`)
      pressDiffKey()
      await waitFor(() => noteAttempts.length > beforeRetry, 'Enter retries through the inline question handler')
      await until('document.querySelector(".git-diff-ask")?.innerText === "Retry"', 'failed Enter keeps editable question')
      assert.equal(lineRequests.length, 4, 'an inline rejection never triggers a CLI-only submit')
      refuseQuestion = false
      await ui('document.querySelector(".git-diff-ask").click(); document.querySelector(".git-diff-ask")?.click()')
      await waitForGit('document.querySelector(".git-diff-note-msg-text")?.innerText === "Why keep this?"', 'line question in its own thread')
      assert.ok(await ui('document.querySelector(".git-diff-note-pending").innerText.includes("waiting")'))
      assert.equal(await ui('document.querySelectorAll(".git-diff-comment").length'), 1, 'only the saved comment')
      assert.equal(sends, 2, 'one new question despite the double click')
      assert.equal(await ui('window.__inserted.length'), insertions)
      await click('.git-diff-comment-edit')
      await until(unfinished, 'edit saved comment')
      window.webContents.insertText(' more')
      await until('document.querySelector(".git-diff-comment-input")?.value.includes("more")', 'unsaved changes')
      await ui('window.__setTool("browser")')
      await waitFor(() => !service.hasSubscribers(), 'unsubscribe before file change')
      await writeFile(join(alpha, 'a.txt'), 'one\nreplacement line\n')
      await ui('window.__setTool("git")')
      await until('document.querySelector(".git-diff")?.innerText.includes("replacement line")', 'changed diff')
      assert.equal(await ui('!!document.querySelector(".git-diff-comment-input")'), false, 'never attach an edit to changed content')

      await until('document.querySelector(".git-diff-comment-recovery textarea")?.value.includes("more")', 'changed-diff draft is recoverable')
      service.stage = originalStage
      await click('.git-path-filter')
      await until('document.activeElement.matches(".git-path-filter")', 'filter focused before typing')
      await window.webContents.insertText('new')
      await until('document.querySelectorAll(".git-entry").length === 2', 'filtered file list')
      await click('.git-entry')
      await ui('document.querySelectorAll(".git-entry")[1].setAttribute("data-second", "")')
      await click('[data-second]', [process.platform === 'darwin' ? 'meta' : 'control'])
      const marked = 'document.querySelectorAll(".git-entry-marked").length === 2'
      await until(marked, 'two files marked')
      await ui('window.__setTool("browser")')
      await waitFor(() => !service.hasSubscribers(), 'unsubscribe with marks')
      alphaOnly = false
      await ui('window.__setTool("git")')
      await until(marked, 'both marked files restored')
      assert.equal(await ui('document.querySelector(".git-path-filter").value'), 'new')
      await clickByText('.git-group[aria-label="Untracked"] button', 'Stage shown')
      await until('document.querySelectorAll(".git-group[aria-label=Staged] .git-entry").length === 2', 'stage fresh matching entries')
      assert.deepEqual(git(alpha, 'diff', '--cached', '--name-only').trim().split(/\r?\n/).sort(), ['b.txt', 'new.txt', 'new2.txt'])

      await click('.git-overview-toggle')
      const overview = 'document.querySelectorAll(".git-overview-row").length === 4 && !document.querySelector(".git-repo-view")'
      await until(overview, 'read-only overview')
      await hide()
      await ui('window.__setTool("git")')
      await until(overview, 'restore read-only overview')
      await click('.git-overview-toggle')
      await chooseRepo('delta')
      await until('!!document.querySelector(".git-tabs")', 'delta ready')
      await clickByText('.git-tabs button', 'History')
      for (const count of [50, 100]) {
        await until('document.querySelectorAll(".git-log li").length === ' + count, 'history page')
        await click('.git-history > button')
      }
      await until('document.querySelectorAll(".git-log li").length === 120', 'third page')
      await click('.git-log li:last-child .git-log-subject')
      await until('!!document.querySelector(".git-commit-file")', 'root commit files')
      await clickByText('.git-commit-file', 'base.txt')
      const patch = 'document.querySelectorAll(".git-log li").length === 120 && document.querySelector(".git-commit-details .git-diff")?.innerText.includes("base")'
      await until(patch, 'open third-page patch')
      await hide()
      await ui('window.__setTool("git")')
      await until(patch, 'restore third-page patch')
      await hide()
      git(delta, 'commit', '-qm', 'New tip')
      await ui('window.__setTool("git")')
      await until('document.querySelector(".git-log-subject")?.textContent === "New tip" && document.querySelectorAll(".git-log li").length === 50', 'new tip resets history')
      assert.equal(await ui('!!document.querySelector(".git-commit-details")'), false)

      // Simulate worker-side root validation before the trust handler checks the subscriber.
      await chooseRepo('gamma')
      await until('!!document.querySelector(".git-review")', 'untrusted repository')
      const trust = service.trust.bind(service)
      let approval
      let attempts = 0
      service.trust = async (...args) => {
        attempts++
        if (!await approval.promise) throw new Error('Simulated trust store failure')
        return trust(...args)
      }
      for (const success of [false, true]) {
        approval = Promise.withResolvers()
        await click('.git-review button')
        await waitFor(() => attempts === (success ? 2 : 1), 'explicit trust request')
        await ui('window.__setTool("browser")')
        await ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
        assert.equal(service.hasSubscribers(), true, 'retain subscription while trusting')
        approval.resolve(success)
        await waitForGit(() => !service.hasSubscribers(), 'release after trust')
        await ui('window.__setTool("git")')
        if (success) {
          await until('document.querySelector(".git-repo-selected")?.innerText.includes("gamma") && !!document.querySelector(".git-tabs")', 'trusted repository opens on return')
        } else {
          await until('document.body.innerText.includes("Simulated trust store failure") && !!document.querySelector(".git-review")', 'trust failure still visible on return')
        }
        assert.equal(attempts, success ? 2 : 1, 'one request per explicit click')
      }
    }

    async function checkChangeNavigation() {
      const next = '[aria-label="Next change"]'
      const previous = '[aria-label="Previous change"]'
      const count = 'document.querySelector(".git-change-count")?.innerText'
      const pre = 'document.querySelector(".git-diff-lines")'
      const ready = `document.querySelector('${next}')?.ariaDisabled === 'false'`
      const frames = () => ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      const waitForLine = line => waitForGit(`!!window.navLine(${JSON.stringify(line)})`, `Git diff containing ${line}`)
      const at = async (n, code, total = 6) => {
        await until(`${count} === '${n} of ${total}' && window.navVisible(${JSON.stringify(code)})`, `change ${n} at ${code}`)
        await frames()
        assert.equal(await text('.git-change-count'), `${n} of ${total}`, 'the asynchronous scroll kept the chosen block')
      }
      await ui(`
        window.navLine = text => [...document.querySelectorAll('.git-diff-code')].find(line => line.textContent === text)
        window.navVisible = text => {
          const rect = window.navLine(text)?.getBoundingClientRect()
          const scroller = ${pre}
          const top = scroller.getBoundingClientRect().top
          return rect && rect.top >= top && rect.bottom <= top + scroller.clientHeight
        }
        window.navMarker = () => document.querySelector('.git-change-deletion').parentElement
        true`)
      await clickByText('.git-entry', 'navigation.txt')
      await waitForLine('+first edit')
      assert.equal(await ui('!!document.querySelector(".git-change-overview, .git-change-count, .git-diff-viewport")'), false)
      await click('.git-diff-whole-file')
      await waitForLine(' line 150') // unchanged context outside the changes-only hunks
      await until(`${ready} && ${count} === '6 changes' && !!document.querySelector('.git-diff-note') && !!document.querySelector('.git-change-marker')`, 'whole file and note')
      await frames()
      assert.ok(await ui(`${pre}.focus({preventScroll:true}); document.activeElement === ${pre}`), 'the diff can take focus after an inline question')
      assert.match(await ui('window.navMarker().ariaLabel'), /deletion, old lines 450–451/)
      assert.equal(await ui('document.querySelector(".git-change-overview").tabIndex'), 0)
      assert.ok(await ui('document.querySelector(".git-change-overview").compareDocumentPosition(document.querySelector(".git-diff-gutter")) & Node.DOCUMENT_POSITION_FOLLOWING'), 'overview comes before thousands of comment tab stops')
      assert.equal(await ui('[...document.querySelectorAll(".git-change-marker")].every(m => m.tabIndex === -1)'), true)
      const nextLeft = `document.querySelector('${next}').getBoundingClientRect().left`
      const buttonStart = await ui(nextLeft)
      await click(next)
      await at(1, '+first edit')
      assert.equal(await ui(nextLeft), buttonStart, 'the count does not shift Next under the pointer')
      assert.equal(await ui(`document.activeElement.matches('${next}')`), true)
      pressDiffKey()
      await at(2, '+nearby addition')
      await click(previous)
      await at(1, '+first edit')

      // Opening a comment changes the height of the first row. Jump past it and a tall inline note.
      await click('.git-diff-gutter[aria-label="Comment on line 1"]')
      await until(`!!${editor}`, 'comment on first change')
      await replaceEditorText('A comment that wraps across several lines. '.repeat(8))
      await clickByText('.git-diff-comment-actions button', 'Save')
      await until('!!document.querySelector(".git-diff-comment")', 'saved comment')
      await ui(`${pre}.scrollLeft = 80; document.querySelector('${next}').focus({preventScroll:true})`)
      const scrolls = `[${pre}.scrollLeft, document.querySelector('.git-panel').scrollTop]`
      const before = await ui(scrolls)
      assert.ok(before[0] > 0)
      pressDiffKey()
      await at(2, '+nearby addition')
      pressDiffKey()
      await at(3, '-line 450')
      assert.deepEqual(await ui(scrolls), before)
      assert.equal(await ui('window.__cursorContext("tab-1")'), undefined)
      assert.equal(await ui('!!document.querySelector(".git-diff-cursor")'), false)
      await ui(`${pre}.scrollLeft = 0`)
      const changeNote = async (line, size) => {
        const markerTop = await ui('window.navMarker().style.top')
        navigationNoteLine = line
        navigationNoteSize = size
        window.webContents.send('desktop:git-notes-changed', { profileId: PROFILE, repoFolder: alpha, path: 'navigation.txt', staged: false })
        await until(`window.navMarker().style.top !== ${JSON.stringify(markerTop)}`, `marker follows note at ${line} without manual scrolling`)
      }
      await changeNote(120, 90)
      await at(3, '-line 450')
      const withNote = await ui(`${pre}.scrollHeight`)
      await changeNote(720, 90)
      assert.equal(await ui(`${pre}.scrollHeight`), withNote, 'moving an existing note keeps total height unchanged')
      await at(3, '-line 450')
      const middle = await ui(`${pre}.scrollTop`)
      await ui('window.__setTool("browser")')
      await until(`${pre}.clientHeight === 0`, 'hidden panel')
      await frames()
      await ui('window.__setTool("git")')
      await until(`${pre}.clientHeight > 0 && ${ready}`, 'shown panel')
      await at(3, '-line 450')
      assert.equal(await ui(`${pre}.scrollTop`), middle)
      await click(next)
      await at(4, '+later addition')
      await click(next)
      await at(5, '+near the end')
      const clamped = await ui(`${pre}.scrollTop`)
      await click(next)
      await at(6, '-line 900')
      assert.equal(await ui(`${pre}.scrollTop`), clamped)
      await click(next)
      await at(1, '+first edit')
      await click(previous)
      await at(6, '-line 900')
      await ui(`${pre}.scrollTop = ${middle}`)
      await at(3, '-line 450')
      await ui(`${pre}.scrollTop = 0`)
      await at(1, '+first edit')

      // Dense edits share a hit target but remain distinct at the bottom limit.
      await click('.git-change-marker:last-child')
      await at(5, '+near the end')
      await click('.git-change-marker:last-child')
      await at(6, '-line 900')
      await click('.git-change-marker:has(.git-change-deletion)')
      await at(3, '-line 450')
      assert.equal(await ui('document.activeElement.matches(".git-change-overview")'), true)
      pressDiffKey([], 'Home')
      await at(1, '+first edit')
      pressDiffKey([], 'Down')
      await at(2, '+nearby addition')
      pressDiffKey([], 'End')
      await at(6, '-line 900')
      pressDiffKey([], 'Up')
      await at(5, '+near the end')
      window.setContentSize(320, 900)
      await until('window.innerWidth === 320', 'minimum dock width')
      await frames()
      assert.ok(await ui('document.querySelector(".git-diff-path").clientWidth > 0 && [...document.querySelectorAll(".git-diff-head button")].every(b => b.getBoundingClientRect().right <= 320)'))
      await screenshot('narrow.png')
      window.setContentSize(560, 900)
      await until('window.innerWidth === 560', 'restore width')
      // Inspect the temporary style in the same renderer task as the jump, before its timer can expire.
      assert.ok(await ui(`(() => {
        window.navMarker().click()
        const line = window.navLine('-line 450').parentElement
        return line.hasAttribute('data-jump') && getComputedStyle(line).backgroundImage !== 'none'
      })()`), 'the chosen block is highlighted')
      await at(3, '-line 450')
      await screenshot('navigation.png')
      await until('!document.querySelector(".git-diff-line[data-jump]")', 'temporary highlight cleared')

      // Hold a same-scope refresh so Enter cannot act on stale destinations or lose keyboard focus.
      await ui(`window.oldDiff = ${pre}; document.querySelector('${next}').focus({preventScroll:true})`)
      const oldTop = await ui('window.oldDiff.scrollTop')
      const path = join(alpha, 'navigation.txt')
      const updated = (await readFile(path, 'utf8')).replace('later addition\n', '')
      holdContext()
      await writeFile(path, updated)
      service.requestRefresh(PROFILE)
      await until(`document.querySelector('${next}')?.ariaDisabled === 'true'`, 'navigation unavailable during refresh')
      pressDiffKey()
      await frames()
      assert.equal(await text('.git-change-count'), '3 of 6')
      releaseContext()
      await waitForGit('!!window.navLine("+near the end") && !window.navLine("+later addition")', 'Git read after removing an addition')
      await until(`${ready} && ${count} === '3 of 5'`, 'refresh updates change count')
      assert.ok(await ui(`window.oldDiff === ${pre} && document.activeElement.matches('${next}')`))
      assert.equal(await ui(`${pre}.scrollTop`), oldTop)
      pressDiffKey()
      await at(4, '+near the end', 5)
      // Stage through the panel so a second file click cannot mask stale navigation after an index move.
      const stage = 'button[aria-label="Stage navigation.txt"]'
      await until(`document.querySelector('${stage}')?.disabled === false`, 'stage button ready')
      await click(stage)
      await waitForGit(`document.querySelector('.git-group[aria-label="Staged"] .git-entry-selected')?.innerText.includes('navigation.txt')
        && document.querySelector('.git-diff-side')?.innerText === 'staged'`, 'selection follows the staged file')
      await waitForLine('+near the end')
      await until(`${ready} && ${count} === '5 changes'`, 'navigation resets on the staged side')
      await click(previous)
      await at(5, '-line 900', 5)

      // Neither button nor the keyboard should step past an unseen edit when scrolling in unchanged code.
      await clickByText('.git-entry', 'gaps.txt')
      await waitForLine('+gap A')
      await until(`${ready} && ${count} === '3 changes'`, 'file with leading and trailing context')
      const gap = async offset => {
        await ui(`${pre}.scrollTop = ${offset}`)
        await frames()
        await until(`${count} === '3 changes' && !document.querySelector('.git-change-marker[aria-current]')`, 'no active edit in this gap')
      }
      const height = await ui(`${pre}.scrollHeight`)
      await gap(100)
      await click(next)
      await at(1, '+gap A', 3)
      await gap(height * .55)
      await click(next)
      await at(2, '+gap B', 3)
      await gap(height * .4)
      await click(previous)
      await at(1, '+gap A', 3)
      await gap(height)
      await click(previous)
      await at(3, '+gap C', 3)
      await ui('document.querySelector(".git-change-overview").focus({preventScroll:true})')
      await gap(height * .75)
      pressDiffKey([], 'Up')
      await at(2, '+gap B', 3)
      await gap(height * .8)
      pressDiffKey([], 'Down')
      await at(3, '+gap C', 3)

      await clickByText('.git-entry', 'empty.txt')
      await waitForGit('document.querySelector(".git-diff-notice")?.innerText.includes("No textual change")', 'empty file')
      assert.equal(await ui('!!document.querySelector(".git-change-overview, .git-change-count")'), false)
      // Exercise both sides of the row cap with a single file selection and a same-file refresh.
      await clickByText('.git-entry', 'limited.txt')
      await waitForLine('+first')
      await until(`${ready} && ${count} === '1 change shown'`, 'only the reachable change counts')
      await ui(`${pre}.scrollTop = 5000`)
      await frames()
      assert.equal(await ui(`${count} === '1 change shown' && !window.navVisible("+first")`), true)
      await click(next)
      await until(`${count} === '1 of 1 shown' && window.navVisible("+first")`, 'single change can be revisited')
      await writeFile(join(alpha, 'limited.txt'), 'same\n'.repeat(4010) + 'past the limit\n')
      await ui('window.dispatchEvent(new Event("focus"))')
      await waitForGit(`!!${pre} && !window.navLine("+first") && document.querySelector('.git-diff-notice')?.innerText.includes('Showing the first')`, 'focus refresh loads the version with all edits past the cap')
      assert.equal(await ui('!!document.querySelector(".git-change-count, .git-change-overview, .git-change-marker")'), false)
      assert.equal(await ui('document.activeElement.matches(".git-diff-whole-file")'), true, 'focus returns to Whole file when the last visible change disappears')

      await clickByText('.git-entry', 'added.txt')
      await waitForLine('+added 1')
      await until(`${ready} && document.querySelector(".git-change-marker")?.ariaLabel.includes("new lines 1–600")`, 'one tall block')
      await ui(`${pre}.scrollTop = 5000; document.querySelector('.git-change-overview').focus({preventScroll:true})`)
      await until(`${count} === '1 of 1' && !window.navVisible('+added 1')`, 'scrolled away from start')
      const highlighted = await ui(`(() => {
        document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
        return document.querySelectorAll('.git-diff-line[data-jump]').length
      })()`)
      await at(1, '+added 1', 1)
      assert.ok(highlighted > 0 && highlighted < 600, 'only the visible part of a tall change animates')
      await click('.git-diff-whole-file')
      await until('document.querySelector(".git-diff-lines") && !document.querySelector(".git-change-count, .git-change-overview, .git-diff-viewport")', 'changes only restored')
      results.changeNavigation = true
    }

    async function checkStorage() {
      const storageTree = join(realpathSync.native(directory), 'storage-preview')
      git(alpha, 'worktree', 'add', '-q', '--detach', storageTree)
      await writeFile(join(storageTree, '.gitignore'), 'cache/\n')
      await mkdir(join(storageTree, 'cache'))
      await writeFile(join(storageTree, 'cache', 'CACHEDIR.TAG'), 'Signature: 8a477f597d28d172789f06886806bc55')
      const { plainFs } = await import('../dist/src/main/plain-fs.js')
      const archive = join(storageTree, 'cache', 'default_app.asar')
      await plainFs.promises.copyFile(join(process.resourcesPath, 'default_app.asar'), archive)
      const bytes = (await plainFs.promises.stat(archive)).size + 43
      const { formatFileSize } = await import('../dist/src/renderer/file-viewers.js')
      await clickByText('.git-tabs button', 'Branches')
      await until('!!document.querySelector(".git-worktree-storage button")', 'dirty linked checkout offers Inspect storage', 60_000)
      assert.equal(await ui('!!document.querySelector(".git-storage-report")'), false)
      // A different workspace uses this checkout as its default terminal folder, without a session owner.
      const { ProjectToolService } = await import('../dist/src/main/project-tools.js')
      const { ToolTerminals } = await import('../dist/src/main/tool-terminal.js')
      storageTools = new ProjectToolService({
        userData: join(directory, 'storage-tools'), owner: () => window, project: () => ({ name: 'other', path: storageTree }),
        session: () => undefined, currentSession: () => null, defaults: () => ({ shared: false, overrides: 'private' }),
        browserOptions: () => ({}), changed() {}, error(error) { throw error },
      })
      storageTools.terminalEnvironment = async () => ({})
      storageTools.terminals = new ToolTerminals((_file, _args, { cwd }) => {
        assert.equal(cwd, storageTree)
        return { onData() {}, onExit() {}, write() {}, resize() {}, kill() {}, dispose() {} }
      })
      try {
        for (const kind of process.platform === 'win32' ? ['local', 'wsl'] : ['local']) {
          const shell = await storageTools.terminalAction('other', { action: 'create', kind })
          assert.equal(shell.status, 'running')
          await clickByText('.git-worktree-storage button', 'Inspect storage')
          await until('!!document.querySelector(".git-worktree-storage [role=alert]")', kind + ' terminal blocks the scan')
          assert.equal(await text('.git-worktree-storage [role=alert]'), 'A Desktop session or terminal uses this worktree.')
          await clickByText('.git-worktree-storage button', 'Dismiss')
          await until('!document.querySelector(".git-worktree-storage [role=alert]")', 'refusal dismissed')
          await storageTools.terminalAction('other', { action: 'close', id: shell.id })
          assert.deepEqual(storageTools.storageTerminalFolders(), [])
        }
      } finally {
        await storageTools.dispose()
        storageTools = undefined
      }
      await clickByText('.git-worktree-storage button', 'Inspect storage')
      await until('!!document.querySelector(".git-worktree-storage [role=status]")', 'inspection started')
      await clickByText('.git-worktree-storage button', 'Cancel')
      await until('!document.querySelector(".git-worktree-storage [role=status]")', 'cancel stopped the inspection')
      await clickByText('.git-worktree-storage button', 'Inspect storage')
      // The real inspection is allowed up to 60 seconds, including Git subprocess startup.
      await until(`document.querySelector(".git-storage-report")?.innerText.includes(${JSON.stringify(formatFileSize(bytes))})`, 'archive counted as a file', 60_000)
      await plainFs.promises.unlink(archive) // Electron must not retain an archive handle.
      await screenshot('storage.png')
      await clickByText('.git-worktree-storage button', 'Dismiss')
      await until('!document.querySelector(".git-storage-report")', 'storage snapshot dismissed')
      if (process.platform === 'win32' && process.arch === 'x64') {
        for (const answer of [false, true]) {
          confirmAnswer = answer
          let switched = false
          duringRecovery = async () => {
            // Change Git tabs after confirmation while the service holds the worktree guard.
            // Unmounting the list must not cancel a write that the panel now owns.
            await clickByText('.git-tabs button', 'Changes')
            await until('!document.querySelector(".git-worktrees")', 'worktree list unmounted')
            await ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
            await clickByText('.git-tabs button', 'Branches')
            switched = true
          }
          await clickByText('.git-worktree-storage button', 'Inspect storage')
          await until('!!document.querySelector(".git-storage-report input")', 'eligible recovery choice', 60_000)
          assert.equal(await ui('document.querySelector(".git-storage-report input").checked'), false)
          assert.equal(await ui('document.querySelector(".git-storage-report button").disabled'), true)
          await click('.git-storage-report input')
          await until('!document.querySelector(".git-storage-report button").disabled', 'explicit selection enables recovery')
          await clickByText('.git-storage-report button', 'Move selected')
          await until(answer ? '!!document.querySelector(".git-cache-folder bdi")' : 'document.body.innerText.includes("No caches moved")',
            'cache recovery confirmation result', 70_000)
          const prompt = confirmations.pop()
          assert.equal(switched, answer)
          assert.equal(prompt.danger, true)
          assert.match(prompt.detail, /cache\/ \(43 bytes\)/)
          assert.equal(existsSync(join(storageTree, 'cache')), !answer)
        }
        const folder = await text('.git-cache-folder bdi')
        assert.equal(await readFile(join(folder, 'cache', 'CACHEDIR.TAG'), 'utf8'), 'Signature: 8a477f597d28d172789f06886806bc55')
        await screenshot('storage-recovery.png')
      }
      git(alpha, 'worktree', 'remove', '--force', storageTree)
      results.worktreeStorage = true
    }

    async function checkSubscriptionRecovery() {
      // A sandboxed email-style preview and a vetoed main navigation leave this document in place.
      const { once } = await import('node:events')
      await chooseRepo('beta')
      await clickByText('.git-tabs button', 'History')
      await until('document.querySelector(".git-log")?.innerText.includes("init beta")', 'beta history shown')
      const waitForNavigation = (event) => once(window.webContents, event, { signal: AbortSignal.timeout(10_000) })
        .catch(cause => { throw new Error('Timed out waiting for ' + event, { cause }) })
      const iframeStarted = waitForNavigation('did-start-loading')
      await Promise.all([iframeStarted, ui(`(() => {
        const iframe = document.createElement('iframe')
        iframe.id = 'email-preview-fixture'
        iframe.setAttribute('sandbox', '')
        iframe.srcdoc = '<p>Email preview</p>'
        document.body.append(iframe)
      })()`)])
      assert.equal(service.hasSubscribers(), true, 'subframe navigation did not release Git')
      await ui("document.getElementById('email-preview-fixture').remove()")
      await ui(`(() => {
        const link = document.createElement('a')
        link.id = 'navigation-veto-fixture'
        link.href = './navigation-veto.html'
        link.textContent = 'Test navigation'
        link.style.cssText = 'position: fixed; top: 0; left: 0; z-index: 10000'
        document.body.append(link)
      })()`)
      window.webContents.once('will-navigate', event => event.preventDefault())
      await Promise.all([waitForNavigation('will-navigate'), click('#navigation-veto-fixture')])
      assert.equal(service.hasSubscribers(), true, 'a blocked main navigation did not release Git')
      await ui("document.getElementById('navigation-veto-fixture').remove()")
      await ui("history.replaceState(null, '', '#preview'); undefined")
      assert.equal(service.hasSubscribers(), true, 'a same-document navigation did not release Git')

      // Turns and panel status can both find the same loss. Hold the open so the recovery message is observable.
      const realSubscribe = service.subscribe.bind(service)
      const reopening = Promise.withResolvers()
      let opens = 0
      service.subscribe = async (...args) => { opens++; await reopening.promise; return realSubscribe(...args) }
      service.unsubscribeAll(window.webContents.id)
      await clickByText('.git-tabs button', 'Turns')
      await until('document.querySelector(".git-panel > [role=status]")?.textContent.includes("Reconnecting")', 'Turns reconnects while mounted')
      assert.equal(await ui('document.querySelectorAll(".git-message").length'), 1, 'only the shared recovery status is shown')
      await until('document.querySelector("button[aria-label=\\"Rescan repositories\\"]").disabled', 'Rescan is disabled during recovery')
      reopening.resolve()
      await until('document.querySelector(".git-turns")?.innerText.includes("Turn checkpoints are not available")', 'Turns reloaded after reconnect')
      service.subscribe = realSubscribe
      assert.equal(opens, 1, 'one reopen for simultaneous requests')
      assert.match(await text('.git-repo-selected'), /^beta/)
      assert.equal(await text('.git-tabs [aria-selected=true]'), 'Turns')

      // A child request can discover the loss while the History tab is already mounted.
      await clickByText('.git-tabs button', 'History')
      await until('document.querySelector(".git-log")?.innerText.includes("init beta")', 'History reopened on beta')
      service.unsubscribeAll(window.webContents.id)
      git(beta, 'commit', '--allow-empty', '-qm', 'History after reconnect')
      await clickByText('.git-log-subject', 'init beta')
      await until('document.querySelector(".git-log-subject")?.textContent === "History after reconnect"', 'History loaded the current tip')
      assert.equal(await text('.git-tabs [aria-selected=true]'), 'History')

      service.unsubscribeAll(window.webContents.id)
      git(beta, 'branch', 'branch-after-reconnect')
      await clickByText('.git-tabs button', 'Branches')
      await until('document.querySelector(".git-branches")?.innerText.includes("branch-after-reconnect")', 'Branches loaded a new branch after reconnect')
      await clickByText('.git-tabs button', 'Changes')
      await until('/clean/i.test(document.querySelector(".git-changes")?.innerText || "")', 'Changes shown before losing the subscription')
      service.unsubscribeAll(window.webContents.id)
      await writeFile(join(beta, 'recovered.txt'), 'fresh working tree\n')
      await click('button[aria-label="Rescan repositories"]')
      await until('document.querySelector(".git-changes")?.innerText.includes("recovered.txt")', 'Rescan restored Changes with the new file')
      assert.match(await text('.git-repo-selected'), /^beta/)
      service.unsubscribeAll(window.webContents.id)
      await click('button[aria-label="Stage recovered.txt"]')
      await until('document.querySelector(".git-panel > [role=alert]")?.textContent.includes("Try the action again")', 'a cancelled write is reported after reconnecting')
      assert.equal(git(beta, 'diff', '--cached', '--name-only').trim(), '', 'the interrupted command was not replayed')
      await until('!!document.querySelector(\'button[aria-label="Stage recovered.txt"]:enabled\')', 'staging is available again')
      await click('button[aria-label="Stage recovered.txt"]')
      await until('!!document.querySelector(\'button[aria-label="Unstage recovered.txt"]\')', 'the explicit retry succeeds')
      assert.equal(git(beta, 'diff', '--cached', '--name-only').trim(), 'recovered.txt')
      assert.equal(await ui('!!document.querySelector(".git-panel > [role=alert]")'), false, 'the retry clears the interrupted write message')
      const draftsBefore = await ui('window.__inserted.length')
      service.unsubscribeAll(window.webContents.id)
      await clickByText('.git-commit-row button', 'Draft with Copilot')
      await until('document.querySelector(".git-panel > [role=alert]")?.textContent.includes("Try the action again")', 'a lost draft request is reported')
      assert.equal(await ui('window.__inserted.length'), draftsBefore, 'the draft was never sent to the prompt box')
      await until('!!document.querySelector(".git-commit-row button:enabled")', 'the draft can be retried')
      await clickByText('.git-commit-row button', 'Draft with Copilot')
      await until('window.__inserted.length === ' + (draftsBefore + 1), 'retrying inserts the draft prompt')

      // Create an actual stopped merge in the fixture. The task handler uses the real subscription lookup.
      git(beta, 'commit', '-qm', 'Keep the staged test file')
      await stopOnConflict(beta)
      service.requestRefresh(PROFILE)
      await until('!!document.querySelector(".git-resolve button:enabled")', 'the stopped merge can be resolved')
      service.unsubscribeAll(window.webContents.id)
      await click('.git-resolve button')
      await until('document.querySelector(".git-panel > [role=alert]")?.textContent.includes("Try the action again")', 'a lost resolve request is reported')
      assert.equal(resolveRequests, 0, 'the task was never handed to the session')
      await until('!!document.querySelector(".git-resolve button:enabled")', 'Resolve with Copilot can be retried')
      await click('.git-resolve button')
      await until('document.querySelector(".git-feedback[data-area=sync]")?.textContent.includes("Asked")', 'retrying hands the task to the session')
      assert.equal(resolveRequests, 1)
      // Resolving every conflict with our side leaves an unchanged index, but the merge still needs a commit.
      const ours = git(beta, 'rev-parse', 'HEAD').trim()
      const theirs = git(beta, 'rev-parse', 'MERGE_HEAD').trim()
      git(beta, 'checkout', '--ours', 'a.txt')
      git(beta, 'add', 'a.txt')
      service.requestRefresh(PROFILE)
      await until('document.querySelector(".git-commit-button")?.textContent === "Finish merge" && !document.querySelector(".git-resolve")', 'resolved merge is ready')
      assert.equal(await ui('document.querySelector(".git-commit-button").disabled'), true, 'a message is required')
      assert.doesNotMatch(await text('.git-changes'), /Nothing to commit|Amend the last commit/)
      await ui('document.querySelector(".git-commit textarea").focus()')
      window.webContents.insertText('Keep our version')
      await until('!!document.querySelector(".git-commit-button:enabled")', 'merge message entered')
      await click('.git-commit-button')
      await until('document.querySelector(".git-changes")?.innerText.includes("Nothing to commit")', 'merge finished')
      assert.equal(git(beta, 'log', '-1', '--format=%P').trim(), ours + ' ' + theirs)
      results.resolvedMerge = true
      results.subscriptionRecovery = true

      // A reload releases the old runtime. Interrupt the next discovery, as minimizing does, so the panel has to reopen.
      const beforeReload = (await service.rescan(window.webContents.id, PROFILE)).repos.find(repo => repo.relativePath === 'beta')
      let reloadOpens = 0
      service.subscribe = (...args) => { reloadOpens++; return realSubscribe(...args) }
      beforeDiscovery = () => service.setPaused(true)
      const reloaded = waitForNavigation('did-finish-load')
      window.webContents.reload()
      await reloaded
      await until('/beta/.test(document.querySelector(".git-repo-selected")?.innerText || "")', 'Git panel reopened after reload')
      service.setPaused(false)
      service.subscribe = realSubscribe
      assert.equal(reloadOpens, 2, 'the panel retries the interrupted initial scan')
      const afterReload = (await service.rescan(window.webContents.id, PROFILE)).repos.find(repo => repo.relativePath === 'beta')
      assert.ok(beforeReload && afterReload)
      assert.notEqual(afterReload.id, beforeReload.id, 'a committed reload releases the prior subscription')
      results.navigationLifecycle = true
    }
  }
}
