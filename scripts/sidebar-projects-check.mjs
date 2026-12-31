// Exercise the real Sidebar with isolated Electron windows and native input.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const artifacts = resolve('test-results/sidebar-projects-check')
const delay = ms => new Promise(accept => setTimeout(accept, ms))

if (!process.versions.electron) {
  const { build } = await import('esbuild')
  await mkdir(artifacts, { recursive: true })
  await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: false }))
  await build({ stdin: { contents: `
    import { createRoot } from 'react-dom/client';
    import { useState } from 'react';
    import { Sidebar } from './src/renderer/components/Sidebar';
    import { ManualReviewProvider } from './src/renderer/components/ManualReview';
    import './src/renderer/styles.css';
    const profiles = Array.from({length: 25}, (_, index) => ({
      id: 'project-' + index, name: 'Project ' + index, path: 'D:/projects/project-' + index, general: index === 0,
      permissionPreset: 'default', defaultResumeMode: 'new', launch: {}, tabs: []
    }));
    const noop = () => {};
    window.fixture = { calls: [], openChanges: [], errors: [], views: [], menus: [], menuErrors: [], menuChoice: null };
    // Stands in for the preload bridge: the View menu's sidebar choices arrive and are reported here.
    window.copilotDesktop = {
      startPrReview: async (...args) => { window.fixture.calls.push({ kind: 'review', args }); },
      enrollFollowup:(taskId,url,reviewers,checks,complete)=>{window.fixture.calls.push({kind:'followup',taskId,url,reviewers,checks,complete});return Promise.resolve();},
      openSessionHistory: id => {window.fixture.calls.push('history:'+id);return window.fixture.failHistory?Promise.reject(new Error('Unavailable')):Promise.resolve();},
      createTask:(tabId,title,replace)=>{window.fixture.calls.push({kind:'createTask',tabId,title,replace});return Promise.resolve();},
      taskAction:(id,action)=>{window.fixture.calls.push({kind:'taskAction',id,action});return Promise.resolve();},
      deliveryAction:(id,action)=>{window.fixture.calls.push(action+':'+id);return Promise.resolve();},
      pauseAutomatic:(paused,projectId)=>{window.fixture.calls.push({kind:'pauseAutomatic',paused,projectId:projectId??null});return Promise.resolve();},
      configureAutomation:(projectId,repository,template,actors,id)=>{window.fixture.calls.push({kind:'configureAutomation',projectId,repository,template,actors,id:id??null});return Promise.resolve();},
      // Stands in for the native menu, which input events cannot reach: it answers with the choice set by the check.
      showItemMenu: (items, position) => { window.fixture.menus.push({ items, position }); const choice = window.fixture.menuChoice; window.fixture.beforeChoice?.(); return new Promise(resolve => setTimeout(() => resolve(choice), 30)); },
      copyText: text => { window.fixture.calls.push('copy:' + text); return window.fixture.failCopy ? Promise.reject(new Error('Clipboard is busy')) : Promise.resolve(); },
      revealWorkspace: id => { window.fixture.calls.push('reveal:' + id); return Promise.resolve(); },
      reportSidebarView: view => { window.fixture.views.push(view); return Promise.resolve(); },
      onSidebarViewRequest: listener => { window.fixture.requestView = listener; return () => { window.fixture.requestView = null; }; },
    };
    const describe = node => node instanceof Element ? node.getAttribute('aria-label') || node.getAttribute('class') || node.tagName : null;
    window.fixture.events = [];
    window.fixture.lastResizeAt = performance.now();
    for (const type of ['pointerdown', 'click', 'focusin', 'focusout']) document.addEventListener(type, event => {
      window.fixture.events.push({type, target:describe(event.target), related:describe(event.relatedTarget), focused:document.hasFocus(),connected:event.target.isConnected});
      if (window.fixture.events.length > 50) window.fixture.events.shift();
    }, true);
    window.addEventListener('resize', () => {
      window.fixture.lastResizeAt = performance.now();
      window.fixture.events.push({type:'resize',width:innerWidth,height:innerHeight});
      if (window.fixture.events.length > 50) window.fixture.events.shift();
    });
    window.addEventListener('error', event => window.fixture.errors.push(event.message));
    window.addEventListener('unhandledrejection', event => window.fixture.errors.push(String(event.reason)));
    const recordOpen = open => window.fixture.openChanges.push(open);
    function Fixture() {
      const [profileList, setProfiles] = useState(profiles);
      window.setProfiles = setProfiles;
      const [collapsed, setCollapsed] = useState(true);
      const [attentionTabs, setAttentionTabs] = useState([]);
      window.setAttentionTabs = setAttentionTabs;
      const [activeTabId, setActiveTabId] = useState(null);
      window.setActiveTabId = setActiveTabId;
      const [tasks,setTasks]=useState([]);window.setTasks=setTasks;
      const [deliveries,setDeliveries]=useState([]);window.setDeliveries=setDeliveries;
      const [defaults,setDefaults]=useState([]);window.setDefaults=setDefaults;
      const [automation,setAutomation]=useState({rules:[],previews:[]});window.setAutomation=setAutomation;
      const [pausedProjects,setPausedProjects]=useState([]);window.setPausedProjects=setPausedProjects;
      window.setCollapsed = setCollapsed;
      return <ManualReviewProvider desktop={{ profiles: profileList }} onError={message => window.fixture.errors.push(message)}>
        <Sidebar profiles={profileList} tabs={attentionTabs} workflowTasks={tasks} workflowFollowupDefaults={defaults} workflowAutomation={automation} workflowPausedProjects={pausedProjects} activeProfileId="project-1" activeTabId={activeTabId}
          meetings={[{id:'ABCD', hostTabId:'codex-meeting', stage:'reviewing', participants:[], waitingFor:[], round:12}]}
          installedOtherCliVersions={{codex:'1.2.0'}}
          installedCliVersion={null} workflowDeliveries={deliveries} canOpenTab collapsed={collapsed}
          onProjectsOpenChange={recordOpen} onToggleCollapsed={() => setCollapsed(value => !value)}
          onSelectWorkspace={() => window.fixture.calls.push('add')}
          onActivateProfile={id => window.fixture.calls.push('activate:' + id)}
          onRemoveProfile={profile => window.fixture.calls.push('remove:' + profile.id)}
          onCreateTab={id => window.fixture.calls.push('create:' + id)}
          onActivateTab={id => window.fixture.calls.push('tab:' + id)} onPopOutTab={noop} onRenameTab={id => window.fixture.calls.push('rename:' + id)}
          onShowLog={id => window.fixture.calls.push('log:' + id)} onMenuError={message => window.fixture.menuErrors.push(message)}
          onCloseTab={id => window.fixture.calls.push('close:' + id)} onRestartTab={id => window.fixture.calls.push('restart:' + id)}
          onUnloadTab={id => window.fixture.calls.push('unload:' + id)} onOpenHistory={() => window.fixture.calls.push('history')}
          onCreateTabWithAttachments={() => window.fixture.calls.push('attachments')} onResumePicker={() => window.fixture.calls.push('resume')}
          onFanOut={() => window.fixture.calls.push('fan-out')} onConnectRemote={() => window.fixture.calls.push('remote')} onOpenSettings={noop} />
        <button id="outside" style={{position:'fixed',left:500,top:20}}>Outside</button>
      </ManualReviewProvider>;
    }
    createRoot(document.getElementById('root')).render(<Fixture />);
  `, resolveDir: process.cwd(), loader: 'tsx' }, bundle: true, platform: 'browser', jsx: 'automatic',
    outfile: join(artifacts, 'fixture.js') })
  await writeFile(join(artifacts, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"><link rel="stylesheet" href="fixture.css"></head><body><div id="root" style="display:flex;height:100vh"></div><script src="fixture.js"></script></body></html>')
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  // Run at a fixed display scale. At 125%, Windows snaps a content size of 786 to 788, and subpixel rounding makes two
  // headings that touch measure as overlapping by millionths of a pixel. Some comparisons below allow for that, not all.
  const child = spawn((await import('electron')).default, ['--force-device-scale-factor=1', fileURLToPath(import.meta.url)], { env, stdio: 'inherit', windowsHide: true })
  const timer = setTimeout(() => child.kill(), 90000)
  try {
    const code = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', accept) })
    assert.equal(code, 0, 'Sidebar integration check failed')
    assert.equal(JSON.parse(await readFile(join(artifacts, 'result.json'), 'utf8')).passed, true)
  } finally { clearTimeout(timer) }
} else {
  const { app, BrowserWindow, Menu } = await import('electron')
  // Do not await app readiness at module scope: Electron waits for ESM
  // evaluation to finish before emitting ready.
  void run().catch(error => { console.error(error); app.exit(1) })
  async function run() {
    const profile = await mkdtemp(join(tmpdir(), 'sidebar-projects-check-'))
    app.setPath('userData', profile)
    app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
    let window
    let lastCommand
    const checks = []
    try {
      await app.whenReady()
      // Electron's default application menu can otherwise arrive after the
      // first render and resize the client viewport during pointer assertions.
      Menu.setApplicationMenu(null)
      window = new BrowserWindow({ width: 800, height: 600, show: false,
        webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false } })
      await window.loadFile(join(artifacts, 'index.html'))
      const ui = code => { lastCommand = code; return window.webContents.executeJavaScript(code) }
      const until = async (code, label) => {
        const end = Date.now() + 10000
        while (Date.now() < end) { const value = await ui(code); if (value) return value; await delay(25) }
        const state = await window.webContents.executeJavaScript('({focus:document.activeElement.outerHTML.slice(0,300),hasFocus:document.hasFocus(),open:!!document.querySelector(".sidebar-projects-popover"),fixture:JSON.parse(JSON.stringify(window.fixture))})')
        throw new Error(`Timed out: ${label}: ${JSON.stringify(state)}`)
      }
      const assertStable = async (code, label) => {
        // Verify settled input continuously; a close is never retried or reopened.
        const end = Date.now() + 300
        do {
          assert.equal(await ui(code), true, label)
          await delay(25)
        } while (Date.now() < end)
      }
      const click = async (selector, leftInset = null, scroll = true) => {
        const point = await ui(`(() => {
          const element = document.querySelector(${JSON.stringify(selector)});
          if (!element) throw new Error('Missing click target');
          if (${scroll}) element.scrollIntoView({block:'nearest'});
          const rect = element.getBoundingClientRect();
          const x = Math.round(rect.left + (${JSON.stringify(leftInset)} ?? rect.width / 2)), y = Math.round(rect.top + rect.height / 2);
          if (!${scroll} && !element.contains(document.elementFromPoint(x, y))) throw new Error('Clipped target: ' + element.outerHTML.slice(0,150));
          return {x,y};
        })()`)
        window.webContents.sendInputEvent({ type: 'mouseMove', ...point })
        window.webContents.sendInputEvent({ type: 'mouseDown', button: 'left', clickCount: 1, ...point })
        window.webContents.sendInputEvent({ type: 'mouseUp', button: 'left', clickCount: 1, ...point })
      }
      const key = (keyCode, modifiers = []) => {
        window.webContents.sendInputEvent({ type: 'keyDown', keyCode, modifiers })
        if (keyCode === 'Tab') window.webContents.sendInputEvent({ type: 'char', keyCode: '\t', modifiers })
        if (keyCode === 'Enter') window.webContents.sendInputEvent({ type: 'char', keyCode: '\r', modifiers })
        window.webContents.sendInputEvent({ type: 'keyUp', keyCode, modifiers })
      }
      const open = async () => {
        await click('.sidebar-projects-button')
        await until('!!document.querySelector(".sidebar-projects-popover") && window.fixture.openChanges.at(-1) === true && document.activeElement.getAttribute("aria-label") === "Project 1"', 'flyout open and active project focused')
      }
      const closed = async () => {
        await until('!document.querySelector(".sidebar-projects-popover") && window.fixture.openChanges.at(-1) === false', 'flyout closed and unobscured callback reported')
      }
      await until('!!document.querySelector(".sidebar-projects-button")', 'fixture ready')
      window.webContents.focus()
      await click('#outside')
      // Initial Chromium viewport delivery can lag loadFile and React mounting,
      // especially with display scaling. Flush layout while the flyout is closed
      // and wait for its client dimensions and resize events to settle.
      await ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      const [initialWidth, initialHeight] = window.getContentSize()
      await until(`innerWidth === ${initialWidth} && innerHeight === ${initialHeight} && performance.now() - window.fixture.lastResizeAt >= 300`, 'initial viewport settled')
      assert.equal(await ui('document.querySelectorAll(".sidebar-projects-button").length'), 1)
      assert.equal(await ui('!!document.querySelector(".sidebar-projects-popover")'), false)

      await open()
      for (const [selector, leftInset] of [['.sidebar-projects-header strong', null], ['.sidebar-projects-popover', 3]]) {
        // Start from a focused row so the click must transfer focus safely.
        await ui('document.querySelector(".sidebar-project-choice[aria-current=true]").focus()')
        await click(selector, leftInset)
        await until('document.activeElement === document.querySelector(".sidebar-projects-popover")', `${selector} click focuses flyout`)
        await assertStable('!!document.querySelector(".sidebar-projects-popover") && window.fixture.openChanges.at(-1) === true', `${selector} click must keep flyout open`)
      }
      key('Escape')
      await closed()
      checks.push('Heading and padding clicks keep flyout open and browser obscured')

      await open()
      key('Escape')
      await closed()
      assert.equal(await ui('document.activeElement.classList.contains("sidebar-projects-button")'), true)
      checks.push('Escape closes and restores trigger focus')

      await open()
      await click('#outside')
      await closed()
      checks.push('Outside pointer closes and reports unobscured')

      for (const [selector, call] of [
        ['.sidebar-project-choice[aria-label="Project 2"]', 'activate:project-2'],
        ['.sidebar-project-row button[aria-label="New session in Project 2"]', 'create:project-2'],
        ['.sidebar-project-row button[aria-label="Remove Project 2"]', 'remove:project-2'],
        ['.sidebar-project-add', 'add'],
      ]) {
        await ui('window.fixture.calls.length = 0')
        await open()
        await click(selector)
        await closed()
        assert.deepEqual(await ui('window.fixture.calls'), [call])
      }
      checks.push('Project, new-session, remove and add actions fire once and close')

      await open()
      // Moving within the flyout or back to the trigger must not close it.
      await ui('document.querySelector(".sidebar-projects-button").focus()')
      assert.equal(await ui('!!document.querySelector(".sidebar-projects-popover")'), true)
      await ui('document.querySelector(".sidebar-project-add").focus()')
      key('Tab')
      await closed()
      assert.equal(await ui('!!document.activeElement.closest(".sidebar-projects-popover")'), false)
      checks.push('Tab leaving flyout dismisses it without stealing focus')

      await open()
      await ui('document.querySelector(".sidebar-projects-header button").focus()')
      key('Tab', ['shift'])
      await closed()
      checks.push('Shift+Tab leaving flyout dismisses it')

      await open()
      window.setSize(800, 300)
      await closed()
      checks.push('Resize dismisses flyout')
      await open()
      const bounds = await ui(`(() => {
        const popover = document.querySelector('.sidebar-projects-popover').getBoundingClientRect();
        const add = document.querySelector('.sidebar-project-add').getBoundingClientRect();
        const list = document.querySelector('.sidebar-projects-list');
        return {left:popover.left,right:popover.right,top:popover.top,bottom:popover.bottom,
          addBottom:add.bottom,width:innerWidth,height:innerHeight,scrolls:list.scrollHeight > list.clientHeight};
      })()`)
      assert.ok(bounds.left >= 0 && bounds.right <= bounds.width && bounds.top >= 0 && bounds.bottom <= bounds.height)
      assert.ok(bounds.addBottom <= bounds.height && bounds.scrolls)
      await ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
      await writeFile(join(artifacts, 'small-viewport.png'), (await window.webContents.capturePage()).toPNG())
      checks.push('Small viewport keeps flyout and Add project visible with scrolling')

      await ui('window.setCollapsed(false)')
      await closed()
      assert.equal(await ui('document.querySelectorAll(".sidebar-projects-button").length'), 0)
      checks.push('Expanding sidebar dismisses flyout and reports unobscured')

      // The expanded list removes a workspace from its row too: hidden until hovered, and blocked while it has a session.
      const removeRow = '.workspace-heading button[aria-label="Remove Project 2"]'
      assert.equal(await ui(`getComputedStyle(document.querySelector(${JSON.stringify(removeRow)})).opacity`), '0')
      await ui('window.fixture.calls.length = 0')
      await click(removeRow)
      await until(`getComputedStyle(document.querySelector(${JSON.stringify(removeRow)})).opacity === '1'`, 'hovered row shows remove')
      assert.deepEqual(await ui('window.fixture.calls'), ['remove:project-2'])
      await ui(`window.setAttentionTabs([{id:'open',title:'Open',workspaceProfileId:'project-2',status:'running',lastSessionId:null,lastActivityAt:1}])`)
      await until(`document.querySelector(${JSON.stringify(removeRow)}).disabled`, 'open session blocks remove')
      assert.match(await ui(`document.querySelector(${JSON.stringify(removeRow)}).title`), /^Close the session open in Project 2/)
      checks.push('Expanded workspace row removes the workspace, and an open session blocks it')

      // A branch badge can be in the DOM but clipped entirely by the activity row after the CLI badge.
      const branch = 'desktop-codex-cli-abc123'
      const codex = { title: 'Codex CLI', cli: 'codex', workspaceProfileId: 'project-1', status: 'running',
        lastSessionId: null, lastActivityAt: 1, worktree: { path: 'D:/projects/project-1.worktrees/' + branch, name: branch, branch } }
      const worktreeTabs = [
        { ...codex, id: 'codex' },
        { ...codex, id: 'codex-active', activity: 'working', activityDetail: { kind: 'thinking', since: Date.now() } },
        { ...codex, id: 'codex-meeting' },
        { ...codex, id: 'codex-version', cliVersion: '1.1.0' },
        { ...codex, id: 'codex-fanout', fanOutLabel: 'fan-out · long task name' },
      ]
      const working = { ...codex, activity: 'working', activityDetail: { kind: 'tools', since: Date.now() - 130_000,
        tools: [{ title: 'Running command', detail: null }, { title: 'Viewing', detail: 'styles.css' }] } }
      const tabs = [...worktreeTabs, { ...working, id: 'codex-plain', worktree: null },
        { ...working, id: 'codex-short', worktree: { ...codex.worktree, branch: 'main' } }]
      await ui(`window.setAttentionTabs(${JSON.stringify(tabs)})`)
      await until(`document.querySelectorAll('.sidebar-session-activity').length === ${tabs.length}`, 'Codex sidebar sessions')
      const originalSize = window.getContentSize()

      // At the app's 280px sidebar and the narrow window's 224px one, the header keeps its label and
      // three actions, and none may reach past the heading's padding.
      for (const [width, padding] of [['280px', ''], ['224px', '8px']]) {
        window.setContentSize(width === '224px' ? 740 : 900, 650)
        await until(`matchMedia('(max-width: 780px)').matches === ${width === '224px'}`, 'sidebar breakpoint')
        const heading = await ui(`(() => {
          const sidebar = document.querySelector('.sidebar');
          sidebar.style.width = ${JSON.stringify(width)};
          sidebar.style.paddingInline = ${JSON.stringify(padding)};
          const row = document.querySelector('.sidebar-section-heading');
          const box = row.getBoundingClientRect();
          const contentRight = box.right - parseFloat(getComputedStyle(row).paddingRight);
          const label = row.querySelector(':scope > span');
          const actions = [...document.querySelectorAll('.sidebar-heading-actions button')].map(button => {
            const rect = button.getBoundingClientRect();
            return {label: button.getAttribute('aria-label'), left: rect.left, right: rect.right};
          });
          return {contentRight, left: box.left, labelClipped: label.scrollWidth > label.clientWidth, actions};
        })()`)
        assert.deepEqual(heading.actions.map(action => action.label), ['Search workspaces and sessions', 'Add workspace', 'More workspace actions'], `header actions at ${width}`)
        assert.equal(heading.labelClipped, false, `Workspaces label is whole at ${width}`)
        for (const action of heading.actions) {
          assert.ok(action.left >= heading.left && action.right <= heading.contentRight + 0.5, `${action.label} fits the ${width} sidebar`)
        }
        const badges = await ui(`[...document.querySelectorAll('.sidebar-session-activity')].map(row => {
          const cli = row.querySelector('.session-cli-chip');
          const branch = row.querySelector('.session-worktree-chip');
          const bounds = row.getBoundingClientRect();
          const fits = element => {
            const rect = element.getBoundingClientRect();
            return rect.left >= bounds.left - 0.5 && rect.right <= bounds.right + 0.5 && rect.height > 0;
          };
          let branchFits = true;
          if (branch) {
            const probe = branch.cloneNode(false);
            probe.textContent = branch.textContent === '⎇ main' ? '⎇ main' : '⎇ …';
            probe.style.cssText = 'position:absolute; visibility:hidden; width:max-content; min-width:0; max-width:none';
            row.append(probe);
            branchFits = fits(branch) && branch.getBoundingClientRect().width >= probe.getBoundingClientRect().width;
            probe.remove();
          }
          return { text: row.textContent, branch: branch?.textContent ?? null, branchFits,
            cliFits: fits(cli) && cli.scrollWidth <= cli.clientWidth,
            statusHidden: getComputedStyle(row.parentElement.querySelector('.sidebar-session-status')).display === 'none' };
        })`)
        for (const expected of ['Thinking', 'ABCD host', 'CLI changed', 'fan-out']) {
          assert.ok(badges.some(badge => badge.text.includes(expected)), `rendered ${expected}`)
        }
        const workingBadges = badges.filter(badge => badge.text.includes('Running command'))
        assert.deepEqual(workingBadges.map(badge => badge.branch), [null, '⎇ main'])
        assert.equal(badges.filter(badge => badge.branch === '⎇ ' + branch).length, worktreeTabs.length)
        for (const badge of badges) {
          assert.ok(badge.text.includes('Codex CLI') && badge.cliFits && badge.branchFits,
            `Session badges fit the ${width} sidebar: ${JSON.stringify(badge)}`)
          assert.equal(badge.statusHidden, width === '224px')
        }
        await ui('document.querySelector(".sidebar-session").scrollIntoView({block:"nearest"})')
        await ui('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))')
        await writeFile(join(artifacts, `worktree-${width}.png`), (await window.webContents.capturePage()).toPNG())
      }
      // The More menu closes on resize, which can arrive after the viewport dimensions change.
      await ui('window.fixture.lastResizeAt = performance.now()')
      window.setContentSize(...originalSize)
      await until(`innerWidth === ${originalSize[0]} && innerHeight === ${originalSize[1]} && performance.now() - window.fixture.lastResizeAt >= 300`, 'original viewport settled')
      await ui('window.setAttentionTabs([])')
      checks.push('Codex CLI and the worktree badge stay visible at both sidebar widths')
      await ui(`(() => { const sidebar = document.querySelector('.sidebar'); sidebar.style.width = '280px'; sidebar.style.paddingInline = '' })()`)
      checks.push('Header label and actions fit both the 280px and the narrow 224px sidebar')

      // The More menu holds the other actions: it opens focused on its first item, arrows move, Escape
      // returns to its button, and an item closes the menu before running.
      const menuItems = `[...document.querySelectorAll('.sidebar-more-menu [role="menuitem"]')]`
      await click('[aria-label="More workspace actions"]')
      await until(`document.activeElement?.matches('.sidebar-more-menu [role="menuitem"]') && document.activeElement.textContent.includes('New session with attachments')`, 'More menu focuses its first item')
      assert.deepEqual(await ui(`${menuItems}.map(item => item.textContent)`),
        ['＋⃞New session with attachments', '⫶Fan out into sessions', '☰Resume a session', '◷Session history', '⇄Connect to remote'])
      const inside = await ui(`(() => {
        const menu = document.querySelector('.sidebar-more-menu').getBoundingClientRect();
        const sidebar = document.querySelector('.sidebar').getBoundingClientRect();
        const button = document.querySelector('[aria-label="More workspace actions"]').getBoundingClientRect();
        return {ok: menu.left >= sidebar.left && menu.right <= sidebar.right && (menu.top >= button.bottom || menu.bottom <= button.top) && menu.bottom <= innerHeight, menu: [menu.left, menu.right, menu.top, menu.bottom], sidebar: [sidebar.left, sidebar.right], button: [button.top, button.bottom], height: innerHeight};
      })()`)
      assert.equal(inside.ok, true, `expanded More menu sits inside the sidebar, off its button and on screen: ${JSON.stringify(inside)}`)
      assert.equal(await ui('window.fixture.openChanges.at(-1)'), false, 'a menu inside the sidebar does not hide the session pane')
      key('Up')
      await until(`document.activeElement?.textContent.includes('Connect to remote')`, 'ArrowUp wraps to the last item')
      key('Home')
      await until(`document.activeElement?.textContent.includes('New session with attachments')`, 'Home moves to the first item')
      key('Down')
      await until(`document.activeElement?.textContent.includes('Fan out into sessions')`, 'ArrowDown moves to the next item')
      key('Escape')
      await until(`!document.querySelector('.sidebar-more-menu') && document.activeElement?.getAttribute('aria-label') === 'More workspace actions'`, 'Escape closes the menu onto its button')
      await click('[aria-label="More workspace actions"]')
      await until(`!!document.querySelector('.sidebar-more-menu')`, 'More menu reopens')
      await ui(`(${menuItems}).find(item => item.textContent.includes('Fan out')).setAttribute('data-check', 'fan-out')`)
      await click('[data-check="fan-out"]')
      await until(`!document.querySelector('.sidebar-more-menu') && window.fixture.calls.at(-1) === 'fan-out'`, 'Fan out runs from the menu and closes it')
      await click('[aria-label="More workspace actions"]')
      await until(`!!document.querySelector('.sidebar-more-menu')`, 'More menu opens for an outside click')
      await click('#outside')
      await until(`!document.querySelector('.sidebar-more-menu')`, 'a click outside closes the More menu')
      checks.push('More menu lists the other actions, moves by keyboard, closes on Escape, outside click and use')

      // Collapsed, the menu opens beside the strip over the session pane, so it reports itself as covering it.
      await ui(`document.querySelector('.sidebar').style.width = ''; window.setCollapsed(true)`)
      await until(`!!document.querySelector('.sidebar-collapsed [aria-label="More workspace actions"]')`, 'collapsed sidebar keeps More')
      await click('[aria-label="More workspace actions"]')
      await until(`!!document.querySelector('.sidebar-more-menu') && window.fixture.openChanges.at(-1) === true`, 'collapsed More menu reports it covers the session pane')
      assert.equal(await ui(`document.querySelector('.sidebar-more-menu').getBoundingClientRect().left >= document.querySelector('.sidebar').getBoundingClientRect().right`), true, 'collapsed More menu opens beside the strip')
      key('Escape')
      await until(`!document.querySelector('.sidebar-more-menu') && window.fixture.openChanges.at(-1) === false`, 'closing the collapsed More menu uncovers the session pane')
      await ui('window.setCollapsed(false)')
      await until(`!document.querySelector('.sidebar-collapsed')`, 'sidebar expanded again')
      checks.push('Collapsed More menu opens beside the strip and hides the session pane while open')

      await until(`JSON.stringify(window.fixture.views.at(-1)) === '{"group":"workspace","order":"manual"}'`, 'initial view reported to the menu')
      const workspaceTab = (id, title, workspaceProfileId, tempReviewer) => ({
        id, title, workspaceProfileId, tempReviewer, status: 'running', lastSessionId: null, lastActivityAt: 1,
      })
      const reviewer = (hostTabId) => ({ seatId: 'seat', groupId: 'group', hostTabId, cli: 'codex', repository: '', prLabel: '', prNumber: null, prUrl: null })
      const workspaceTabs = [
        workspaceTab('sidebar-general', 'General session', 'project-0'),
        workspaceTab('sidebar-host', 'Sidebar host', 'project-1'),
        workspaceTab('sidebar-sibling', 'Other session', 'project-1'),
        workspaceTab('sidebar-reviewer', 'Hosted reviewer', 'project-1', reviewer('sidebar-host')),
        workspaceTab('sidebar-standalone', 'Standalone reviewer', 'project-2', reviewer(null)),
      ]
      await ui(`window.setAttentionTabs(${JSON.stringify(workspaceTabs)}); window.setActiveTabId('sidebar-host')`)
      const hostToggle = '.workspace-group:has([aria-label="Project 1"]) button.workspace-disclosure'
      const standaloneToggle = '.workspace-group:has([aria-label="Project 2"]) button.workspace-disclosure'
      const hostSessions = 'document.querySelector(\'[aria-label="Project 1 sessions"]\')'
      const standaloneSessions = 'document.querySelector(\'[aria-label="Project 2 sessions"]\')'
      const hostControl = `document.querySelector(${JSON.stringify(hostToggle)})`
      const standaloneControl = `document.querySelector(${JSON.stringify(standaloneToggle)})`
      await until(`${hostControl}?.getAttribute('aria-expanded') === 'true' && ${standaloneControl}?.getAttribute('aria-expanded') === 'true'`, 'session and reviewer-only groups start expanded')
      const sessionGroupId = await ui(`${hostControl}.getAttribute('aria-controls')`)
      assert.equal(await ui(`document.getElementById(${JSON.stringify(sessionGroupId)}) === ${hostSessions}`), true)
      assert.equal(await ui(`!document.querySelector('.workspace-group:has([aria-label="Project 3"]) .workspace-disclosure')`), true, 'empty workspaces have no disclosure')
      const callsBeforeCollapse = await ui('window.fixture.calls.length')
      const expandedIcon = await ui(`${hostControl}.querySelector('path').getAttribute('d')`)
      await click('[aria-label="Actions for Sidebar host"]')
      await until(`document.querySelector('[aria-label="Actions for Sidebar host"]').getAttribute('aria-expanded') === 'true'`, 'host actions are open')
      await click('[aria-label="Project 1 sessions"] .sidebar-temp-reviewers summary')
      await until(`!${hostSessions}.querySelector('details').open`, 'hosted reviewers are closed by the user')
      await click(hostToggle)
      await until(`${hostControl}.getAttribute('aria-expanded') === 'false' && ${hostSessions}.hidden`, 'pointer collapses only the host group')
      assert.equal(await ui(`${hostControl}.getAttribute('aria-controls') === ${JSON.stringify(sessionGroupId)}
        && getComputedStyle(${hostSessions}).display === 'none' && ${hostSessions}.getBoundingClientRect().height === 0
        && ${hostSessions}.querySelector('.sidebar-session[aria-current="true"]') !== null
        && ${standaloneControl}.getAttribute('aria-expanded') === 'true'
        && document.querySelector('[aria-label="Remove Project 1"]').disabled`), true)
      assert.notEqual(await ui(`${hostControl}.querySelector('path').getAttribute('d')`), expandedIcon)
      await ui(`document.querySelector('[aria-label="New session in Project 1"]').focus()`)
      key('Tab')
      await until(`document.activeElement === ${standaloneControl}`, 'Tab skips the collapsed sessions and their actions')
      key('Space')
      await until(`${standaloneSessions}.hidden && document.activeElement === ${standaloneControl}`, 'Space collapses a reviewer-only group and keeps focus')
      await ui(`${hostControl}.focus()`)
      key('Enter')
      await until(`!${hostSessions}.hidden && document.activeElement === ${hostControl}`, 'Enter expands the host group and keeps focus')
      assert.equal(await ui(`!${hostSessions}.querySelector('details').open
        && document.querySelector('[aria-label="Actions for Sidebar host"]').getAttribute('aria-expanded') === 'false'`), true,
      'reopening preserves the nested disclosure and dismisses session actions')
      key('Space')
      await until(`${hostSessions}.hidden`, 'Space collapses the host group again')
      assert.equal(await ui('window.fixture.calls.length'), callsBeforeCollapse, 'disclosure never activates, closes, restarts or unloads a session')
      await click('.workspace-row[aria-label="Project 1"]')
      await until(`window.fixture.calls.at(-1) === 'activate:project-1' && ${hostSessions}.hidden`, 'workspace selection is independent of collapse')
      await click('[aria-label="New session in Project 1"]')
      await until(`window.fixture.calls.at(-1) === 'create:project-1' && ${hostSessions}.hidden`, 'New session remains available while collapsed')
      checks.push('Workspace disclosure toggles regular and reviewer-only groups independently and preserves session selection and reviewer state')

      const searchButton = 'button[aria-label="Search workspaces and sessions"]'
      await click(searchButton)
      await until(`document.activeElement.matches('.sidebar-search')`, 'workspace search input has focus')
      await window.webContents.insertText(' ')
      await until(`document.activeElement.value === ' ' && ${hostControl}.getAttribute('aria-expanded') === 'false'`, 'whitespace search leaves collapse available')
      await window.webContents.insertText('Sidebar host')
      await until(`!${hostSessions}.hidden && !${hostControl} && !${standaloneSessions}.hidden`, 'session-title search temporarily reveals matching rows and standalone reviewers')
      assert.equal(await ui(`${hostSessions}.querySelectorAll('.sidebar-session').length === 2
        && ${hostSessions}.parentElement.querySelector('span.workspace-disclosure[aria-hidden="true"]') !== null`), true,
      'only the matching session and its hosted reviewer are present, with an inert chevron')
      await ui(`document.querySelector('.sidebar-search').select()`)
      await window.webContents.insertText('Project 1')
      await until(`${hostSessions}.querySelectorAll('.sidebar-session').length === 3`, 'workspace-name search reveals all its sessions')
      await ui(`document.querySelector('.sidebar-search').select()`)
      await window.webContents.insertText('Project 3')
      await until(`!!document.querySelector('.workspace-row[aria-label="Project 3"]') && !${hostSessions}`, 'workspace search shows a matching empty heading')
      assert.equal(await ui(`!document.querySelector('.workspace-group:has([aria-label="Project 3"]) .workspace-disclosure')`), true)
      await click(searchButton)
      await until(`${hostSessions}?.hidden && ${standaloneSessions}?.hidden
        && !document.querySelector('[aria-label="Project 0 sessions"]').hidden`, 'closing search restores only the saved collapsed groups')
      assert.equal(await ui(`(() => {
        const sidebar = document.querySelector('.sidebar');
        sidebar.style.width = '224px';
        const heading = document.querySelector('.workspace-group:has(.folder-icon-general) .workspace-heading');
        const fits = [...heading.children].every((button, index, buttons) =>
          button.getBoundingClientRect().right <= (buttons[index + 1]?.getBoundingClientRect().left ?? heading.getBoundingClientRect().right) + 0.5);
        sidebar.style.width = '';
        return fits;
      })()`), true, 'General retains its marker and heading controls fit at 224px')
      checks.push('Workspace search temporarily reveals groups and the narrow General heading retains its marker')

      // Right-click and keyboard menus, with real input on the real rows.
      const sessionId = '11111111-2222-4333-8444-555555555555'
      const menuTabs = workspaceTabs.map(tab => tab.id === 'sidebar-host' ? { ...tab, lastSessionId: sessionId } : tab)
      await ui(`window.setAttentionTabs(${JSON.stringify(menuTabs)})`)
      await click(hostToggle)
      await until(`!${hostSessions}.hidden`, 'host sessions shown for the menus')
      const rightClick = async selector => {
        const point = await ui(`(() => { const element = document.querySelector(${JSON.stringify(selector)}); element.scrollIntoView({block:'nearest'}); const box = element.getBoundingClientRect(); return { x: Math.round(box.left + box.width / 2), y: Math.round(box.top + box.height / 2) } })()`)
        window.webContents.sendInputEvent({ type: 'mouseMove', ...point })
        window.webContents.sendInputEvent({ type: 'mouseDown', button: 'right', clickCount: 1, ...point })
        window.webContents.sendInputEvent({ type: 'mouseUp', button: 'right', clickCount: 1, ...point })
      }
      const choose = async (id, open) => {
        await ui(`window.fixture.menuChoice = ${JSON.stringify(id)}; window.fixture.menus.length = 0; window.fixture.calls.length = 0`)
        await open()
        await until('window.fixture.menus.length === 1', 'one menu opened')
        return ui('window.fixture.menus[0]')
      }
      const names = menu => menu.items.map(item => item.separator ? '-' : (item.enabled ? '' : '!') + item.id)
      const hostRow = '[aria-label="Project 1 sessions"] .sidebar-session[aria-label^="Sidebar host"]'
      await ui('document.querySelector("#outside").focus()')
      const sessionMenu = await choose('copy-session-id', () => rightClick(hostRow))
      await until(`window.fixture.calls.at(-1) === 'copy:${sessionId}'`, 'the session ID is copied')
      assert.deepEqual(names(sessionMenu), ['rename', 'copy-session-id', 'show-log', '-', 'pop-out', 'restart', 'unload', '-', 'close'])
      assert.equal(sessionMenu.position, null, 'a pointer menu opens at the pointer')
      assert.equal(await ui('document.activeElement.id'), 'outside', 'a right-click leaves the focus where it was')
      assert.equal(await ui('window.fixture.calls.length'), 1, 'a right-click does not select the session')
      for (const [id, call] of [['rename', 'rename'], ['show-log', 'log'], ['restart', 'restart'], ['unload', 'unload'], ['close', 'close']]) {
        await choose(id, () => rightClick(hostRow))
        await until(`window.fixture.calls.at(-1) === '${call}:sidebar-host'`, id + ' runs for the session')
      }
      await ui(`document.querySelector(${JSON.stringify(hostRow)}).focus()`)
      const keyboardMenu = await choose(null, async () => key('F10', ['shift']))
      const rowBox = await ui(`(() => { const box = document.querySelector(${JSON.stringify(hostRow)}).getBoundingClientRect(); return { left: box.left, right: box.right, top: box.top, bottom: box.bottom } })()`)
      assert.ok(keyboardMenu.position && keyboardMenu.position.x >= rowBox.left - 1 && keyboardMenu.position.x <= rowBox.right + 1
        && keyboardMenu.position.y >= rowBox.top - 1 && keyboardMenu.position.y <= rowBox.bottom + 1, 'Shift+F10 opens the menu at the row: ' + JSON.stringify([keyboardMenu.position, rowBox]))
      await delay(60)
      assert.deepEqual(await ui('window.fixture.calls'), [], 'a dismissed menu does nothing')

      const unknown = await choose('copy-session-id', () => rightClick('[aria-label="Project 1 sessions"] .sidebar-session[aria-label^="Other session"]'))
      assert.ok(names(unknown).includes('!copy-session-id'), 'an unknown ID cannot be copied')
      const reviewerMenu = await choose(null, async () => {
        await ui(`${hostSessions}.querySelector('details').open = true`)
        await rightClick('[aria-label="Project 1 sessions"] .sidebar-temp-reviewers-list .sidebar-session')
      })
      assert.deepEqual(names(reviewerMenu), ['!copy-session-id', 'show-log', '-', 'close'])
      await ui(`${hostSessions}.querySelector('details').open = false`)

      // The session stops while its menu is open: the choice is checked again and nothing runs.
      await ui(`window.fixture.beforeChoice = () => window.setAttentionTabs(${JSON.stringify(menuTabs.map(tab => tab.id === 'sidebar-host' ? { ...tab, status: 'stopping' } : tab))}); true`)
      await choose('restart', () => rightClick(hostRow))
      await delay(120)
      assert.deepEqual(await ui('window.fixture.calls'), [], 'a choice that is no longer available is dropped')
      await ui(`window.fixture.beforeChoice = null; window.fixture.failCopy = true; window.setAttentionTabs(${JSON.stringify(menuTabs)})`)
      await choose('copy-session-id', () => rightClick(hostRow))
      await until(`window.fixture.menuErrors.at(-1) === 'Clipboard is busy'`, 'a failed copy is reported')
      await ui('window.fixture.failCopy = false')

      const workspaceMenu = await choose('copy-path', () => rightClick('.workspace-row[aria-label="Project 1"]'))
      await until(`window.fixture.calls.at(-1) === 'copy:D:/projects/project-1'`, 'the workspace path is copied')
      assert.deepEqual(names(workspaceMenu), ['new-session', '-', 'copy-path', 'reveal', '-', '!remove'])
      for (const [id, call] of [['new-session', 'create'], ['reveal', 'reveal'], ['remove', 'remove']]) {
        await choose(id, () => rightClick('.workspace-row[aria-label="Project 3"]'))
        await until(`window.fixture.calls.at(-1) === '${call}:project-3'`, id + ' runs for the workspace')
      }

      await click(searchButton)
      await until(`document.activeElement.matches('.sidebar-search')`, 'search for a copied ID')
      await window.webContents.insertText(sessionId)
      const found = `[...document.querySelectorAll('.workspace-sessions .sidebar-session-row > .sidebar-session')].map(row => row.getAttribute('aria-label').split(' — ')[0])`
      await until(`JSON.stringify(${found}.filter(name => !name.includes('reviewer'))) === '["Sidebar host"]'`, 'a pasted session ID finds its session among the workspaces')
      await ui(`window.fixture.requestView({ group: 'list' })`)
      await until(`!!document.querySelector('.workspace-sessions-flat') && JSON.stringify(${found}.filter(name => !name.includes('reviewer'))) === '["Sidebar host"]'`, 'a pasted session ID finds its session in the list')
      // "4" is in this ID but in no name, path or title: a short search must not match what the row does not show.
      await ui(`document.querySelector('.sidebar-search').select()`)
      await window.webContents.insertText('4')
      await until(`document.querySelector('.sidebar-search').value === '4' && ${found}.every(name => name.includes('reviewer'))`, 'a short search ignores the hidden ID in the list')
      await ui(`window.fixture.requestView({ group: 'workspace' })`)
      await until('!document.querySelector(".workspace-sessions-flat")', 'grouped view is back')
      assert.equal(await ui(`${found}.every(name => name.includes('reviewer'))`), true, 'a short search ignores the hidden ID among the workspaces')
      await click(searchButton)

      await ui('window.setCollapsed(true)')
      await until(`!!document.querySelector('.sidebar-compact-sessions')`, 'compact strip for the menus')
      await choose('copy-session-id', () => rightClick('.sidebar-compact-sessions [aria-label*="Sidebar host"]'))
      await until(`window.fixture.calls.at(-1) === 'copy:${sessionId}'`, 'the compact strip copies the session ID')
      await open()
      await choose('new-session', () => rightClick('.sidebar-project-choice[aria-label="Project 2"]'))
      await until(`window.fixture.calls.at(-1) === 'create:project-2'`, 'the Projects flyout has the workspace menu')
      await closed()
      await ui('window.setCollapsed(false)')
      await until(`!!${hostControl}`, 'expanded again')
      if (await ui(`!${hostSessions}.hidden`)) await click(hostToggle)
      await until(`${hostSessions}.hidden`, 'host group collapsed as before the menus')
      await ui(`window.setAttentionTabs(${JSON.stringify(workspaceTabs)})`)
      checks.push('Right-click and keyboard menus act on their session or workspace, and a pasted session ID finds its session')

      await ui('window.setCollapsed(true)')
      await until(`!document.querySelector('.workspace-disclosure')
        && !!document.querySelector('.sidebar-compact-sessions [aria-label*="Sidebar host"]')`, 'compact navigation has its original session list')
      await ui(`window.setCollapsed(false); window.fixture.requestView({ group: 'list' })`)
      await until(`!!document.querySelector('.workspace-sessions-flat [aria-label*="Sidebar host"]')
        && !document.querySelector('.workspace-disclosure')`, 'flat sessions ignore group collapse')
      await ui(`window.fixture.requestView({ group: 'workspace' })`)
      await until(`${hostSessions}?.hidden && ${standaloneSessions}?.hidden`, 'grouped view remembers both collapsed groups')
      await ui(`window.setAttentionTabs(${JSON.stringify(workspaceTabs.filter((tab) => tab.workspaceProfileId !== 'project-1'))})`)
      await until(`!${hostSessions} && !${hostControl}`, 'closing the last session removes the disclosure')
      await ui(`window.setAttentionTabs(${JSON.stringify([workspaceTab('sidebar-new', 'New session', 'project-1')])})`)
      await until(`${hostSessions} && !${hostSessions}.hidden && ${hostControl}.getAttribute('aria-expanded') === 'true'`, 'a new session in the emptied workspace starts visible')
      await ui('window.setAttentionTabs([]); window.setActiveTabId(null)')
      checks.push('Compact and flat modes keep their sessions visible and empty workspaces reset the collapse choice')

      await ui(`window.fixture.requestView({ group: 'list' })`)
      await until(`!!document.querySelector('.workspace-sessions-flat') && localStorage.getItem('sidebar-group-mode') === 'list' && JSON.stringify(window.fixture.views.at(-1)) === '{"group":"list","order":"manual"}'`, 'menu groups sessions in one list')
      await ui(`window.fixture.requestView({ order: 'last-updated' })`)
      await until(`localStorage.getItem('sidebar-order-mode') === 'last-updated' && JSON.stringify(window.fixture.views.at(-1)) === '{"group":"list","order":"last-updated"}'`, 'menu orders sessions by last update')
      checks.push('View menu requests regroup, reorder, save and report the sidebar view')
      await ui(`window.setAttentionTabs([
        {id:'approval',title:'Approval',workspaceProfileId:'project-2',status:'approval-needed',lastSessionId:null,lastActivityAt:1},
        {id:'crash',title:'token=fixture-sensitive-value',workspaceProfileId:'project-3',status:'crashed',lastSessionId:null,lastActivityAt:1}
      ])`)
      await until(`document.querySelector('.needs-you-heading')?.textContent.includes('2 new')`, 'cross-project attention shown')
      assert.equal(await ui(`document.querySelector('.needs-you').outerHTML.includes('fixture-sensitive-value')`), false)
      assert.equal(await ui(`document.querySelector('.needs-you li strong').textContent`), 'token=[REDACTED]')
      await click('.needs-you li button')
      await until(`window.fixture.calls.at(-1) === 'tab:crash' && document.querySelector('.needs-you-heading').textContent.includes('1 new')`, 'opening attention navigates and marks seen without dismissing the reason')
      await writeFile(join(artifacts, 'needs-you.png'), (await window.webContents.capturePage()).toPNG())
      await ui(`window.setCollapsed(true)`)
      await until(`!!document.querySelector('[aria-label="Needs you: 2"]')`, 'compact attention available')
      await click('[aria-label="Needs you: 2"]')
      await until(`!!document.querySelector('.needs-you')`, 'compact attention expands sidebar')
      await ui(`window.setAttentionTabs([])`)
      await until(`!document.querySelector('.needs-you')`, 'attention disappears when underlying conditions clear')
      await ui(`window.setAttentionTabs([{id:'crash',title:'Again',workspaceProfileId:'project-3',status:'crashed',lastSessionId:null,lastActivityAt:2}])`)
      await until(`document.querySelector('.needs-you-heading')?.textContent.includes('1 new')`, 'a later episode in the same session becomes unread again')
      checks.push('Cross-project attention prioritizes failures, masks credentials, navigates, tracks seen, expands and clears')
      window.setSize(900,900)
      await ui('document.querySelector(".sidebar").style.width="280px";document.querySelector(".workflow-automations").open=true')
      await until(`!!document.querySelector('.workflow-automations input[placeholder="owner/repository"]')`,'preview rule controls available')
      await ui('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
      const formBounds=await ui(`(() => {const box=document.querySelector('.workflow-automations').getBoundingClientRect();return [...document.querySelectorAll('.workflow-automations input,.workflow-automations select')].every(node=>{const r=node.getBoundingClientRect();return r.left>=box.left&&r.right<=box.right})})()`)
      assert.equal(formBounds,true,'automation controls fit the narrow sidebar')
      await writeFile(join(artifacts,'automation-preview.png'),(await window.webContents.capturePage()).toPNG())
      checks.push('Preview-first automation controls fit the narrow sidebar with scrolling')
      // Jump from the current rule to older history without triggering inspection or starting work.
      await ui(`window.setAutomation({rules:[{
        id:'delivery',revision:'current',projectId:'project-1',repository:'org/repo',template:'assigned-issue',
        actors:[{login:'teammate'}],mode:'automatic',health:'automatic',launches:0,day:0,dayLaunches:0,dailyLimit:3,
        delivery:{cli:'codex',model:'',reasoningEffort:''},capacity:{active:1,limit:3,version:'',tabLimit:20},
        lastPollAt:Date.now()-70000,status:{conditions:['reviewers'],launching:[],uncertain:['older'],manual:[],
          queue:[{id:'queued',reasons:['reviewers']}],reviewers:{used:7,limit:8,needed:2,listLimit:8,meetingLimit:8}}
      }],previews:[
        ...Array.from({length:32},(_,i)=>({id:'past-'+i,state:'started',title:'Past launch '+i,key:'github/org/repo/issue/'+(i+1)})),
        {id:'queued',ruleId:'delivery',revision:'current',state:'preview',key:'github/org/repo/issue/41',title:'Issue #41',
          summary:'Current preview',delivery:{cli:'codex',model:'',reasoningEffort:''}},
        {id:'older',ruleId:'delivery',revision:'prior',state:'uncertain',key:'github/org/repo/issue/40',title:'Issue #40',
          summary:'Older preview',delivery:{cli:'codex',model:'',reasoningEffort:''}}
      ]})`)
      await until(`!!document.querySelector('.automation-recovery button')`, 'uncertain item has a link on its current rule')
      assert.equal(await ui(`document.querySelectorAll('.automation-history li').length`), 30)
      await click('.automation-queue summary')
      await until(`document.querySelector('.automation-queue').open`, 'automatic check order expanded')
      await ui(`document.querySelector('.automation-status').scrollIntoView({block:'center'})`)
      assert.equal(await ui(`(() => {
        const node=document.querySelector('.automation-status')
        return node.scrollWidth<=node.clientWidth+1 && node.innerText.includes('2 needed to start')
      })()`), true, 'reviewer counts and queue fit in a narrow sidebar')
      await writeFile(join(artifacts,'automation-queue.png'),(await window.webContents.capturePage()).toPNG())
      const beforeJump=await ui('window.fixture.calls.length')
      await click('.automation-queue ol button')
      await until(`document.activeElement.closest('.automation-history li')?.id==='automation-preview-queued'`, 'paged queue link targets the right preview')
      await click('.automation-recovery button')
      await until(`document.activeElement.matches('#automation-preview-older [data-inspect-issue]')`, 'paged recovery link focuses the inspection button')
      assert.equal(await ui('window.fixture.calls.length'),beforeJump,'linking never launches work or inspects the issue')
      checks.push('Rule status links to queued work and uncertain launches beyond the first 30 previews')
      await ui(`window.setAttentionTabs([727, 726, 728].map(number => ({
        id: 'review-' + number, title: 'Review PR #' + number + ' · Claude Code (sonnet, high effort)',
        workspaceProfileId: 'project-3', status: 'crashed', lastSessionId: null, lastActivityAt: number
      })))
      window.setAutomation({rules: [], previews: [
        {id: 'past', title: 'Issue #684', state: 'started', summary: 'Long issue description. '.repeat(80)},
        {id: 'pending', title: 'Issue #685', state: 'preview', summary: 'Pending preview. '.repeat(80)}
      ]})`)
      await until(`document.querySelectorAll('.needs-you-list li').length === 3 &&
        document.querySelectorAll('.automation-history details').length === 2`, 'busy sidebar ready')
      assert.deepEqual(await ui(`Array.from(document.querySelectorAll('.automation-history details'), d => d.open)`),
        [false, true], 'past descriptions fold while pending previews remain readable')
      window.setSize(900, 560)
      await until('innerHeight <= 560', 'short sidebar viewport')
      await ui(`document.querySelector('.automation-history li:last-child p').scrollIntoView({block:'end'})`)
      assert.equal(await ui(`(() => {
        const panel = document.querySelector('.workflow-automations')
        const heading = panel.querySelector('summary')
        const box = heading.getBoundingClientRect()
        const alerts = document.querySelector('.needs-you-list')
        const list = document.querySelector('.workspace-list').getBoundingClientRect()
        return alerts.scrollWidth <= alerts.clientWidth && alerts.scrollHeight > alerts.clientHeight &&
          panel.querySelector('form').getBoundingClientRect().bottom < box.top &&
          document.elementFromPoint(box.left + 12, box.top + 10) === heading &&
          panel.getBoundingClientRect().bottom <= list.top + 1 && list.height >= innerHeight / 5
      })()`), true, 'scrolled preview keeps its own collapse control and leaves space for workspaces')
      await writeFile(join(artifacts, 'scrolled-automation.png'), (await window.webContents.capturePage()).toPNG())
      await click('.workflow-automations > summary', null, false)
      await until(`!document.querySelector('.workflow-automations').open`, 'collapse scrolled automation')
      await click(searchButton)
      await ui(`window.fixture.requestView({group:'workspace'})
        window.setDeliveries([{id:'handoff', source:'Review', state:'uncertain', scope:'review', sessionId:'prior'}])
        window.setTasks([{id:'prior', sessionId:'prior', title:'Previous task', outcome:'completed', summary:'Long task. '.repeat(100), validation:[]}])`)
      await until(`document.querySelectorAll('.sidebar-workflows > details').length === 3 &&
        !!document.querySelector('.sidebar-search') && !!document.querySelector('.workspace-row')`, 'all workflow sections available')
      const headings = `[...document.querySelectorAll('.needs-you-heading, .sidebar-workflows > details > summary, .project-schedules-button')]`
      const layoutFits = `(() => {
        const boxes = ${headings}.map(node => node.getBoundingClientRect())
        const list = document.querySelector('.workspace-list').getBoundingClientRect()
        return boxes.length === 5 && boxes.every((box,i) => box.height >= 20 && (!i || boxes[i-1].bottom <= box.top)) &&
          list.height >= 48 && document.querySelector('.sidebar-settings').getBoundingClientRect().bottom <= innerHeight
      })()`
      await ui(`document.querySelector('.sidebar-workflows > details:last-child').open = false`)
      assert.equal(await ui(layoutFits), true, 'closed headings do not overlap when only alerts are open')
      await ui(`document.querySelectorAll('.sidebar-workflows > details').forEach(panel => panel.open = true)`)
      for (const height of [560, 300]) {
        window.setSize(900, height)
        await until(`innerHeight === ${window.getContentSize()[1]}`, 'busy sidebar viewport resized')
        assert.equal(await ui(layoutFits), true, 'non-overlapping controls and workspace access at ' + height)
        await ui(`document.querySelector('.sidebar-workflows').scrollTop = 0
          document.querySelector('.needs-you-list').scrollTop = 0
          document.querySelector('.workspace-list').scrollTop = 0`)
        await click('.needs-you-list li:first-child button', null, false)
        await until(`window.fixture.calls.at(-1)?.startsWith?.('tab:review-')`, 'open stopped review')
        const discard = '.sidebar-workflows > details:last-child li button:last-child'
        await ui(`(() => { const group = document.querySelector('.sidebar-workflows'); group.scrollTop = group.scrollHeight })()`)
        const positions = `${headings}.map(node => node.getBoundingClientRect().top).concat(document.querySelector('.workspace-list').scrollTop)`
        const before = await ui(positions)
        await ui(`document.querySelector('${discard}').scrollIntoView({block:'end', container:'nearest'})`)
        assert.deepEqual(await ui(positions), before, 'body scroll preserves headings and workspace position')
        await click(discard, null, false)
        await until(`window.fixture.calls.at(-1) === 'discard:handoff'`, 'last handoff action reachable')
        await click('.workspace-row', null, false)
        await until(`window.fixture.calls.at(-1)?.startsWith?.('activate:')`, 'workspace row reachable')
        assert.deepEqual(await ui(positions), before, 'workspace activation leaves panel positions intact')
      }
      await click(searchButton)
      window.setSize(900, 900)
      await until('innerHeight > 560', 'restore sidebar viewport')
      await ui(`document.querySelector('.workflow-automations').open = false
        window.fixture.requestView({group:'list'})
        window.setAutomation({rules: [], previews: []})
        window.setDeliveries([])
        window.setTasks([])
        window.setAttentionTabs([{id:'crash',title:'Again',workspaceProfileId:'project-3',status:'crashed',lastSessionId:null,lastActivityAt:2}])`)
      await until(`!document.querySelector('.workflow-tasks')`, 'clear previous task')
      checks.push('Long automation history and multiple alerts leave navigation accessible')
      await ui(`window.setTasks([{id:'task-a',sessionId:'history-a',projectId:'project-1',title:'Checkout change',request:'Original request',assignmentId:'assignment-a',scopeRevision:1,outcome:'needs-input',summary:'Choose behavior',updatedAt:1,question:'Which rounding policy?',worktreePath:'/worktrees/'+ 'long-directory-name-'.repeat(20),comparisonGroup:'comparison-a',meetingIds:['review-a'],validation:[{name:'Tests',status:'passed',revision:'abc123'}],artifacts:[{kind:'url',label:'Review PR',value:'https://github.com/o/r/pull/1'}],reports:[]}])`)
      await until(`!!document.querySelector('.workflow-tasks')`,'task details rendered')
      await ui(`document.querySelector('.workflow-automations').open=false;document.querySelectorAll('.workflow-tasks details,.workflow-tasks').forEach(node=>node.open=true)`)
      await ui('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
      assert.equal(await ui(`document.querySelector('.workflow-tasks').scrollWidth<=document.querySelector('.workflow-tasks').clientWidth+1`),true,'long task links fit the sidebar')
      assert.equal(await ui(`document.querySelector('.workflow-tasks').textContent.includes('Which rounding policy?')`),true)
      await writeFile(join(artifacts,'task-details.png'),(await window.webContents.capturePage()).toPNG())
      checks.push('Task question, evidence and long resource links fit a narrow sidebar')
      await ui(`document.querySelector('.sidebar').style.width = '255px'`)
      const consentLayout = await ui(`(() => {
        const checkbox = document.querySelector('.workflow-review-start input[type=checkbox]')
        const label = checkbox.labels[0]
        const text = label.querySelector('span')
        const range = document.createRange()
        range.selectNodeContents(text)
        const [firstLine, ...remainingLines] = range.getClientRects()
        const box = checkbox.getBoundingClientRect()
        const textStyle = getComputedStyle(text)
        return {
          intrinsicWidth: box.width > 0 && box.width < 24,
          aligned: box.right < firstLine.left && Math.abs(box.top - firstLine.top) <= 4,
          wrapsInColumn: remainingLines.length > 0 && remainingLines.every(line => Math.abs(line.left - firstLine.left) <= 1),
          inheritsLabelStyle: textStyle.fontSize === getComputedStyle(label).fontSize && textStyle.opacity === '1',
        }
      })()`)
      assert.deepEqual(consentLayout, { intrinsicWidth: true, aligned: true, wrapsInColumn: true, inheritsLabelStyle: true },
        'the PR review checkbox aligns with the first line of the wrapping consent text')
      await ui(`document.querySelector('.sidebar').style.width = '280px'`)
      checks.push('PR review consent aligns at narrow sidebar width')
      const review = '.workflow-review-start'
      await ui(`document.querySelector('${review} input[type=url]').focus()`)
      await window.webContents.insertText('https://github.com/owner/repo/pull/8')
      await ui(`document.querySelector('${review} input[type=checkbox]').click()`)
      await until(`!document.querySelector('${review} button[type=submit]').disabled`, 'review consent enables submit')
      await ui(`(() => {
        const project = document.querySelector('${review} select')
        project.value = 'project-2'
        project.dispatchEvent(new Event('change', { bubbles: true }))
      })()`)
      await until(`document.querySelector('${review} button[type=submit]').disabled`, 'changing project clears review consent')
      await ui(`document.querySelector('${review} input[type=checkbox]').click()`)
      await ui(`document.querySelector('${review} button[type=submit]').click()`)
      await until("window.fixture.calls.at(-1)?.kind === 'review'", 'Tasks starts a manual review')
      assert.deepEqual(await ui('window.fixture.calls.at(-1).args'), ['https://github.com/owner/repo/pull/8', true, 'project-2', 'existing'])
      await until(`!document.querySelector('${review} input[type=url]').value`, 'successful manual review clears the URL')
      checks.push('Tasks manual review honors workspace changes and fresh consent')
      await click('.needs-you[aria-label="Needs you"] li:nth-child(2) button')
      await until(`window.fixture.calls.at(-1)==='history:history-a'`,'closed task navigates through History')
      await ui('window.fixture.failHistory=true')
      await click('.needs-you[aria-label="Needs you"] li:nth-child(2) button')
      await until(`document.querySelector('.needs-you[aria-label="Needs you"]').textContent.includes('The session is unavailable')`,'missing history retains a visible task and failure')
      assert.equal(await ui(`document.querySelector('.needs-you-list').getBoundingClientRect().bottom <=
        document.querySelector('.workflow-tasks').getBoundingClientRect().top`), true, 'history error leaves alerts clear of Tasks')
      await writeFile(join(artifacts,'closed-task-attention.png'),(await window.webContents.capturePage()).toPNG())
      checks.push('Closed-session task attention opens History and preserves missing-session recovery')
      await ui(`window.setDefaults([{revision:'revision-a',projectId:'project-1',repository:'owner/repo',reviewers:[{id:7,login:'reviewer'}],failedChecks:true,completeOnMerge:true,activatedAt:100}]);window.setTasks(tasks=>tasks.map(task=>({...task,createdAt:101})))`)
      await until(`document.querySelector('.workflow-followups').textContent.includes('Use project defaults')`,'new task is offered its project template')
      await ui(`document.querySelector('.workflow-followups').open=true`)
      assert.equal(await ui(`!![...document.querySelectorAll('.workflow-followups input[type=checkbox]')].find(input=>input.checked)`),false,'offered defaults remain unaccepted')
      await click('.workflow-followups form button[type=button]')
      await until(`[...document.querySelectorAll('.workflow-followups input[type=checkbox]')].every(input=>input.checked)`,'accepting the template copies its choices')
      assert.equal(await ui(`window.fixture.calls.some(call=>call.kind==='followup')`),false,'acceptance alone launches nothing')
      await click('.workflow-followups input[type=url]')
      await until(`document.activeElement === document.querySelector('.workflow-followups input[type=url]')`, 'follow-up URL field focused')
      await window.webContents.insertText('https://github.com/owner/repo/pull/123')
      await until(`document.querySelector('.workflow-followups input[type=url]').validity.valid`, 'follow-up URL accepted')
      await click('.workflow-followups button[type=submit]')
      await until(`window.fixture.calls.at(-1)?.kind==='followup'`,'explicit enable reaches the bridge')
      assert.deepEqual(await ui(`window.fixture.calls.at(-1)`),{kind:'followup',taskId:'task-a',url:'https://github.com/owner/repo/pull/123',reviewers:['reviewer'],checks:true,complete:true})
      await writeFile(join(artifacts,'followup-defaults.png'),(await window.webContents.capturePage()).toPNG())
      checks.push('Project defaults require acceptance and explicit enrollment with the selected merge condition')

      await ui(`window.setTasks([]);window.setAttentionTabs([{id:'choice-a',title:'Session A',workspaceProfileId:'project-1',lastSessionId:'session-a',status:'running'},{id:'choice-b',title:'Session B',workspaceProfileId:'project-1',lastSessionId:'session-b',status:'running'}])`)
      await until(`document.querySelector('.workflow-tasks > form select')?.options.length===2`,'two known sessions offered')
      await ui(`document.querySelector('.workflow-tasks').open=true;const select=document.querySelector('.workflow-tasks > form select');select.value='choice-b';select.dispatchEvent(new Event('change',{bubbles:true}))`)
      await click('.workflow-tasks > form input')
      await until(`document.activeElement === document.querySelector('.workflow-tasks > form input')`, 'task title field focused')
      await window.webContents.insertText('Selected task')
      await until(`!document.querySelector('.workflow-tasks > form button[type=submit]').disabled`, 'task title accepted')
      await ui(`window.setAttentionTabs([{id:'choice-a',title:'Session A',workspaceProfileId:'project-1',lastSessionId:'session-a',status:'running'}])`)
      await until(`document.querySelector('.workflow-tasks > form select')?.value==='choice-a'`,'removed selection displays the remaining session')
      await click('.workflow-tasks > form button[type=submit]')
      await ui('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
      assert.deepEqual(await ui('window.fixture.calls.at(-1)'),{kind:'createTask',tabId:'choice-a',title:'Selected task',replace:false})
      checks.push('Closing a selected session submits the task to the remaining displayed session')
      await ui(`window.setAttentionTabs([]);window.setTasks([{id:'history-a',sessionId:'session-a',projectId:'project-1',title:'Named history',request:'',assignmentId:'assignment',scopeRevision:1,outcome:'completed',summary:'',validation:[],updatedAt:1}]);window.confirm=()=>false;void 0`)
      await until(`document.querySelector('.workflow-tasks').textContent.includes('Delete task history')`,'terminal history has a deletion action')
      const beforeDelete=await ui('window.fixture.calls.length')
      await click('.workflow-tasks li > button:last-child')
      assert.equal(await ui('window.fixture.calls.length'),beforeDelete,'declined confirmation preserves task history')
      await ui(`window.confirm=message=>{window.fixture.confirmation=message;return true};void 0`)
      await click('.workflow-tasks li > button:last-child')
      await until(`window.fixture.calls.at(-1)?.action==='delete'`,'confirmed local deletion reaches the bridge')
      assert.match(await ui('window.fixture.confirmation'),/Named history/)
      assert.match(await ui('window.fixture.confirmation'),/sessions, files, worktrees and handoff evidence are kept/i)
      checks.push('History deletion confirms the named task and the resources it preserves')

      // Automation project picker stays synchronized across [] -> [A,B] -> select B -> [A] -> [A,B] -> [] and edit-target loss.
      const mkProfile = (id, name) => ({ id, name, path: `D:/projects/${id}`, permissionPreset: 'default', defaultResumeMode: 'new', launch: {}, tabs: [] })
      await ui(`window.setCollapsed(true);window.setProfiles([]);window.setPausedProjects(['proj-a']);window.setAutomation({rules:[],previews:[]})`)
      await until(`!document.querySelector('.workflow-automations')`, 'automation section unmounts when sidebar collapses')
      await ui(`window.setCollapsed(false)`)
      await until(`!!document.querySelector('.workflow-automations')`, 'automation section mounts with empty profiles')
      await ui(`document.querySelector('.workflow-automations').open=true`)
      assert.deepEqual(await ui(`(() => { const root = document.querySelector('.workflow-automations'); const select = root.querySelector('label select'); const pause = root.querySelectorAll(':scope > button')[1]; const submit = root.querySelector('form button[type=submit]'); return { value: select.value, pauseDisabled: pause.disabled, pauseText: pause.textContent, submitDisabled: submit.disabled } })()`), {
        value: '', pauseDisabled: true, pauseText: 'Pause project', submitDisabled: true,
      }, 'empty profiles disables project pause and rule creation')

      await ui(`window.setProfiles(${JSON.stringify([mkProfile('proj-a', 'Alpha'), mkProfile('proj-b', 'Beta')])})`)
      await until(`document.querySelector('.workflow-automations label select')?.value === 'proj-a'`, 'adding first workspaces selects Alpha')
      assert.deepEqual(await ui(`(() => { const root = document.querySelector('.workflow-automations'); const pause = root.querySelectorAll(':scope > button')[1]; const submit = root.querySelector('form button[type=submit]'); return { pauseDisabled: pause.disabled, pauseText: pause.textContent, submitDisabled: submit.disabled } })()`), {
        pauseDisabled: false, pauseText: 'Resume project', submitDisabled: false,
      })
      await ui(`document.querySelector('.workflow-automations').querySelectorAll(':scope > button')[1].click()`)
      await until(`window.fixture.calls.at(-1)?.kind === 'pauseAutomatic'`, 'Resume project sends Alpha')
      assert.deepEqual(await ui(`window.fixture.calls.at(-1)`), { kind: 'pauseAutomatic', paused: false, projectId: 'proj-a' })

      await ui(`(() => { const select = document.querySelector('.workflow-automations label select'); select.value = 'proj-b'; select.dispatchEvent(new Event('change', { bubbles: true })) })()`)
      await until(`document.querySelector('.workflow-automations').querySelectorAll(':scope > button')[1]?.textContent === 'Pause project'`, 'selecting Beta shows Pause project')
      await ui(`document.querySelector('.workflow-automations').querySelectorAll(':scope > button')[1].click()`)
      await until(`window.fixture.calls.at(-1)?.projectId === 'proj-b'`, 'Pause project sends Beta')
      assert.deepEqual(await ui(`window.fixture.calls.at(-1)`), { kind: 'pauseAutomatic', paused: true, projectId: 'proj-b' })

      // Remove selected Beta -> falls back to Alpha and stays on Alpha even if Beta is later re-added.
      await ui(`window.setProfiles(${JSON.stringify([mkProfile('proj-a', 'Alpha')])})`)
      await until(`document.querySelector('.workflow-automations label select')?.value === 'proj-a'`, 'removing Beta switches selection to Alpha')
      assert.equal(await ui(`document.querySelector('.workflow-automations').querySelectorAll(':scope > button')[1].textContent`), 'Resume project')
      await ui(`(() => { const form = document.querySelector('.workflow-automations form'); const inputs = form.querySelectorAll('input'); const setInput = (el, val) => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, val); el.dispatchEvent(new Event('input', { bubbles: true })); }; setInput(inputs[0], 'owner/repo'); setInput(inputs[1], 'teammate') })()`)
      await ui(`document.querySelector('.workflow-automations form button[type=submit]').click()`)
      await until(`window.fixture.calls.at(-1)?.kind === 'configureAutomation'`, 'rule creation sends Alpha')
      assert.deepEqual(await ui(`window.fixture.calls.at(-1)`), { kind: 'configureAutomation', projectId: 'proj-a', repository: 'owner/repo', template: 'assigned-issue', actors: ['teammate'], id: null })

      await ui(`window.setProfiles(${JSON.stringify([mkProfile('proj-a', 'Alpha'), mkProfile('proj-b', 'Beta')])})`)
      await ui('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
      assert.equal(await ui(`document.querySelector('.workflow-automations label select').value`), 'proj-a', 're-adding Beta does not yank selection away from Alpha')

      // Editing a rule whose project disappears requires explicit replacement, even with only one remaining project or after re-addition.
      const ruleB = { id: 'rule-b', projectId: 'proj-b', scopeKey: 'scope-b', repository: 'owner/repo', template: 'assigned-issue', actors: [{ id: '1', login: 'teammate' }], mode: 'preview', health: 'preview', launches: 0, dailyLimit: 3, day: 0, dayLaunches: 0, revision: 'r1' }
      await ui(`window.setAutomation({ rules: ${JSON.stringify([ruleB])}, previews: [] })`)
      const editRule = `[...document.querySelectorAll('.workflow-automations ul li > button')].find(button => button.textContent === 'Edit rule')`
      await until(`Boolean(${editRule})`, 'rule renders Edit rule button')
      await ui(`${editRule}.click()`)
      await until(`document.querySelector('.workflow-automations label select')?.value === 'proj-b'`, 'Edit rule selects rule project Beta')
      await ui(`window.setProfiles(${JSON.stringify([mkProfile('proj-a', 'Alpha')])})`)
      await until(`document.querySelector('.workflow-automations label select')?.value === ''`, 'removing edited project switches to Choose a project placeholder')
      assert.deepEqual(await ui(`(() => { const root = document.querySelector('.workflow-automations'); const select = root.querySelector('label select'); const pause = root.querySelectorAll(':scope > button')[1]; const submit = root.querySelector('form button[type=submit]'); return { value: select.value, firstOption: select.options[0]?.textContent, pauseDisabled: pause.disabled, submitDisabled: submit.disabled, submitText: submit.textContent } })()`), {
        value: '', firstOption: 'Choose a project', pauseDisabled: true, submitDisabled: true, submitText: 'Save changes in Preview',
      })
      await ui(`window.setProfiles(${JSON.stringify([mkProfile('proj-a', 'Alpha'), mkProfile('proj-b', 'Beta')])})`)
      await ui('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
      assert.deepEqual(await ui(`(() => { const root = document.querySelector('.workflow-automations'); return { value: root.querySelector('label select').value, submitDisabled: root.querySelector('form button[type=submit]').disabled } })()`), {
        value: '', submitDisabled: true,
      }, 're-adding Beta mid-edit does not silently re-enable Save')
      await ui(`(() => { const select = document.querySelector('.workflow-automations label select'); select.value = 'proj-a'; select.dispatchEvent(new Event('change', { bubbles: true })) })()`)
      await until(`!document.querySelector('.workflow-automations form button[type=submit]')?.disabled`, 'explicitly choosing Alpha enables Save')
      await ui(`document.querySelector('.workflow-automations form button[type=submit]').click()`)
      await until(`window.fixture.calls.at(-1)?.id === 'rule-b'`, 'explicitly retargeted edit saves with Alpha')
      assert.deepEqual(await ui(`window.fixture.calls.at(-1)`), { kind: 'configureAutomation', projectId: 'proj-a', repository: 'owner/repo', template: 'assigned-issue', actors: ['teammate'], id: 'rule-b' })

      // Clicking Edit rule when its project is already absent also requires explicit choice.
      await ui(`window.setProfiles(${JSON.stringify([mkProfile('proj-a', 'Alpha')])})`)
      await ui(`${editRule}.click()`)
      await until(`document.querySelector('.workflow-automations label select')?.value === '' && document.querySelector('.workflow-automations form button[type=submit]')?.disabled`, 'editing a rule with missing project starts at Choose a project with Save disabled')
      await ui(`document.querySelector('.workflow-automations form button[type=button]').click()`)
      await until(`document.querySelector('.workflow-automations label select')?.value === 'proj-a'`, 'Cancel editing restores fallback selection')

      // Removing all workspaces disables Pause/Save and dispatches no project IPC calls.
      const callsBeforeEmpty = await ui(`window.fixture.calls.length`)
      await ui(`window.setProfiles([])`)
      await until(`document.querySelector('.workflow-automations label select')?.value === '' && document.querySelector('.workflow-automations').querySelectorAll(':scope > button')[1]?.disabled && document.querySelector('.workflow-automations form button[type=submit]')?.disabled`, 'removing last workspace disables project actions')
      await ui(`document.querySelector('.workflow-automations form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))`)
      await ui('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)))')
      assert.equal(await ui(`window.fixture.calls.length`), callsBeforeEmpty, 'no project IPC calls when profiles are empty')
      checks.push('Automation project picker tracks added, removed, re-added, and missing-edit-target workspaces')

      assert.deepEqual(await ui('window.fixture.errors'), [])
      await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: true, checks, bounds, electron: process.versions.electron }, null, 2))
      console.log(`Sidebar projects check passed (${checks.length} checks)`)
      window.destroy()
      await rm(profile, { recursive: true, force: true }).catch(() => {})
      app.exit(0)
    } catch (error) {
      console.error(error)
      console.error('Last renderer command:', lastCommand)
      if (window && !window.isDestroyed()) {
        const diagnostic = await window.webContents.executeJavaScript('({fixture:JSON.parse(JSON.stringify(window.fixture)), focus:document.activeElement.outerHTML.slice(0,300), hasFocus:document.hasFocus(), open:!!document.querySelector(".sidebar-projects-popover")})').catch(() => null)
        await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: false, electron: process.versions.electron, error: String(error), lastCommand, diagnostic }, null, 2))
        console.error(JSON.stringify(diagnostic))
      }
      window?.destroy()
      app.exit(1)
    }
  }
}
