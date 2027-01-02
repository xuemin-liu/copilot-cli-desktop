// Exercise mounted ProviderSettings transitions in an isolated hidden Electron BrowserWindow.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const artifacts = resolve('test-results/provider-settings-check')
const delay = ms => new Promise(accept => setTimeout(accept, ms))

if (!process.versions.electron) {
  const { build } = await import('esbuild')
  const { ALL_CATALOG_ENTRIES } = await import('../dist/src/main/settings-catalog.js')
  const catalogUiQueries = JSON.stringify(ALL_CATALOG_ENTRIES.map(e => ({ canonicalKey: e.canonicalKey, uiSearchQuery: e.uiSearchQuery })))
  await mkdir(artifacts, { recursive: true })
  await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: false }))
  await build({
    stdin: {
      contents: `
        import { createRoot } from 'react-dom/client';
        import { useState } from 'react';
        import { ProviderSettings, SettingsApp, TieredReviewEditor, WorkspaceProfileEditor } from './src/renderer/components/SettingsApp';
        const initial = { type: 'github', baseUrl: '', model: '', offline: false };
        const baseLaunch = { model: '', reasoningEffort: 'default', contextTier: 'default', mode: 'interactive', maxAutopilotContinues: null, maxAiCredits: null, agent: '', worktree: false, screenReader: false, remoteControl: 'inherit', remoteExport: 'inherit' };
        const baseDefaults = { permissionPreset: 'default', defaultResumeMode: 'auto-resume', launch: baseLaunch };
        const initialProfile = { id: 'p1', name: 'Alpha', path: 'C:\\\\Alpha', ...baseDefaults, useDesktopDefaults: true, overriddenFields: [], tabs: [] };
        const initialSnapshot = {
          settingsRevision: 1,
          reviewerListLimit: 8,
          tieredReview: { tier: 'existing', concurrency: null, quorum: null, timeoutMinutes: null, reviewers: [], checker: null },
          profiles: [initialProfile],
          workspaceDefaults: baseDefaults,
          reviewerEntries: [{ id: 'r1', cli: 'copilot' }],
        };
        const fullAppInitial = {
          ...initialSnapshot,
          settingsRevision: 6,
          settingsReadOnly: false,
          settingsWarning: 'Initial warning that should clear',
          workspaceRevision: 'wrev-1',
          launchAtLogin: false,
          launchAtLoginAvailable: false,
          globalShortcutRegistered: false,
          globalShortcutAccelerator: 'Ctrl+Alt+Space',
          credentials: null,
          activeProfileId: 'p1',
          rollbackVersion: null,
          provider: initial,
          copilotModelCatalogRevision: 0,
          cliVersion: '1.0.0',
          cliCapabilities: { sessionIdentity: false, toolAllowlist: false, launchProfiles: false, remoteSessions: false, plugins: false, acp: false, changeDirectory: false, supportedOptions: [], probeFailed: false },
          cliMaintenance: { running: false, action: null, message: '' },
          codexUpdate: { status: 'idle', installedVersion: null, latestVersion: null, message: '' },
          update: { status: 'idle', version: null, message: '' },
          cliAutoUpdate: { enabled: false, channel: 'stable', available: true, source: 'config' },
          cliUpdates: { copilot: true, codex: true, claude: true, antigravity: true },
          prReviewerTimeoutOverrideMs: null,
          meetingSeatJoinOverrideMs: null,
          meetingSeatDeliveryOverrideMs: null,
          nativeCliUpdatesBlocked: [],
          resources: { status: 'idle', output: '', message: '' },
          access: { permissionPreset: 'default', permissionLabel: 'Default', permissionSource: 'profile', elevation: 'standard-user', warning: null },
          notifications: true,
          trayEnabled: false,
          closeBehavior: 'quit',
          globalShortcutEnabled: false,
          multipleDocuments: false,
          automaticUpdateChecks: false,
          allowClaudeAutoUpdate: true,
          allowAntigravityAutoUpdate: true,
          autoUpdateCodex: false,
          reopenShortcut: 't',
          turnCheckpoints: false,
          openFilesOutsideWorkspace: false,
          desktopControl: false,
          browserProfile: 'separate',
          browserOverrides: 'shared',
          conversationOnly: false,
          maxSessionTabs: 20,
          gitFetchTimeoutSeconds: 60,
          gitReadTimeoutSeconds: 30,
          worktreeTimeoutMinutes: 10,
          worktreeCleanup: 'ask',
          meetingMaxRounds: 6,
          meetingRoundTimeoutMinutes: 15,
          meetingSeatJoinMinutes: { copilot: 5, claude: 5, codex: 5, antigravity: 5 },
          meetingSeatDeliveryMinutes: { copilot: 5, claude: 5, codex: 5, antigravity: 5 },
          meetingDiscussion: false,
          reviewerAllowAll: true,
          prReviewRoundLimit: true,
          prVerificationMode: 'verified',
          prReviewMaxRounds: 9,
          prReviewerTimeoutMinutes: 15,
          rereviewOnTargetAdvance: false,
          minorFindingDeferral: false,
          minorFindingDeferralRounds: 4,
          disabledClis: [],
          showCliUsage: false,
          scheduleLimits: { maxActive: 50, maxPerSession: 20, maxPerProject: 30, maxRunsPerHour: 60, minIntervalSeconds: 60, maxRuntimeMinutes: 30 },
          automationDiscoverySeconds: 300,
          automationRetrySeconds: 60,
          automationRuleLimit: 10,
          hiddenReviewerSlots: 4,
          meetingParticipantLimit: 6,
          activeReviewers: 0,
          activeMeetings: 0,
          queuedReviewers: 0,
          reviewerSlots: [],
        };
        const listeners = { preferences: [], snapshot: [], openSearch: [] };
        window.fixture = { submitted: [], tieredSubmitted: [], profileSubmitted: [], notices: [], errors: [], pending: null, pendingPref: null, initialSearchQuery: undefined };
        window.allCatalogEntries = ${catalogUiQueries};
        window.emitPreferences = payload => { for (const fn of listeners.preferences) fn(payload); };
        window.emitSnapshot = payload => { for (const fn of listeners.snapshot) fn(payload); };
        window.emitOpenSearch = query => { for (const fn of listeners.openSearch) fn(query); };
        window.copilotDesktopSettings = {
          get: async () => ({
            ...structuredClone(fullAppInitial),
            ...(window.fixture.initialSearchQuery !== undefined ? { initialSearchQuery: window.fixture.initialSearchQuery } : {}),
          }),
          updatePreferences(patch) {
            return new Promise((resolve, reject) => { window.fixture.pendingPref = { resolve, reject, patch }; });
          },
          updateProvider(config) {
            window.fixture.submitted.push({ ...config });
            if (window.fixture.mode === 'defer') {
              return new Promise((resolve, reject) => { window.fixture.pending = { resolve, reject, config }; });
            }
            if (window.fixture.mode === 'fail') {
              return Promise.reject(new Error('Invalid provider base URL'));
            }
            const normalized = { ...config, baseUrl: config.baseUrl.trim(), model: config.model.trim() };
            return Promise.resolve({ provider: normalized });
          },
          saveTieredReview(profileId, value) {
            window.fixture.tieredSubmitted.push({ profileId, value });
            return Promise.resolve({ ...initialSnapshot, tieredReview: value ?? initialSnapshot.tieredReview });
          },
          updateWorkspaceProfile(profileId, name) {
            window.fixture.profileSubmitted.push({ profileId, name });
            return Promise.resolve({ ...initialSnapshot, profiles: [{ ...initialProfile, name }] });
          },
          getModelCatalog: async () => [],
          measureLocalStorage: async () => ({ totalBytes: 0, breakdown: [] }),
          onUpdateStateChanged: () => () => {},
          onReviewerUsageChanged: () => () => {},
          onPreferencesChanged: fn => { listeners.preferences.push(fn); return () => {}; },
          onSnapshotChanged: fn => { listeners.snapshot.push(fn); return () => {}; },
          onOpenSearch: fn => { listeners.openSearch.push(fn); return () => {}; },
          onCopilotStateChanged: () => () => {},
          onCodexUpdateChanged: () => () => {},
          onMigrationProgress: () => () => {},
          onCliQuotasChanged: () => () => {},
          migrationStatus: async () => ({ busy: false, exclusive: false, progress: { phase: 'idle', message: '', percent: null }, recoveryIssues: [], recoveryJournals: [], lastImport: null, backups: [], warnings: [] }),
          migrationBackups: async () => ({ busy: false, exclusive: false, progress: { phase: 'idle', message: '', percent: null }, recoveryIssues: [], recoveryJournals: [], lastImport: null, backups: [], warnings: [] }),
          migrationWslDistributions: async () => [],
          usageReport: async () => ({
            month: '2027-01', timezone: 'UTC',
            totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
            models: [], sessions: [],
            unallocated: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 },
            lastCollected: null, lastBackup: null, warnings: [], databasePath: '',
          }),
          getCliQuotas: async () => ({
            enabled: false,
            refreshing: {},
            snapshots: {
              copilot: { cli: 'copilot', installed: null, planLabel: null, source: 'none', provisional: false, updatedAt: null, staleReason: null, error: null, windows: [] },
              claude: { cli: 'claude', installed: null, planLabel: null, source: 'none', provisional: false, updatedAt: null, staleReason: null, error: null, windows: [] },
              codex: { cli: 'codex', installed: null, planLabel: null, source: 'none', provisional: false, updatedAt: null, staleReason: null, error: null, windows: [] },
              antigravity: { cli: 'antigravity', installed: null, planLabel: null, source: 'none', provisional: false, updatedAt: null, staleReason: null, error: null, windows: [] },
            },
          }),
          refreshCliQuotas: async () => ({
            enabled: false,
            refreshing: {},
            snapshots: {
              copilot: { cli: 'copilot', installed: null, planLabel: null, source: 'none', provisional: false, updatedAt: null, staleReason: null, error: null, windows: [] },
              claude: { cli: 'claude', installed: null, planLabel: null, source: 'none', provisional: false, updatedAt: null, staleReason: null, error: null, windows: [] },
              codex: { cli: 'codex', installed: null, planLabel: null, source: 'none', provisional: false, updatedAt: null, staleReason: null, error: null, windows: [] },
              antigravity: { cli: 'antigravity', installed: null, planLabel: null, source: 'none', provisional: false, updatedAt: null, staleReason: null, error: null, windows: [] },
            },
          }),
          refreshCopilotResources: async () => ({ status: 'idle', output: '', message: '' }),
        };
        window.addEventListener('error', event => window.fixture.errors.push(event.message));
        window.addEventListener('unhandledrejection', event => window.fixture.errors.push(String(event.reason)));
        function Fixture() {
          const [provider, setProvider] = useState(initial);
          const [tick, setTick] = useState(0);
          const [snap, setSnap] = useState(initialSnapshot);
          const [showFullApp, setShowFullApp] = useState(false);
          window.setProvider = setProvider;
          window.bumpTick = () => setTick(n => n + 1);
          window.setSnap = setSnap;
          window.setShowFullApp = setShowFullApp;
          const onSave = (operation, success, failure) => operation.then(
            next => { if (next?.provider) setProvider(next.provider); window.fixture.notices.push({ kind: 'success', text: success }); },
            error => { window.fixture.notices.push({ kind: 'error', text: failure + ': ' + (error?.message ?? String(error)) }); },
          );
          const p = snap.profiles[0];
          if (showFullApp) return <div id="full-app-host"><SettingsApp /></div>;
          return <div data-tick={tick}>
            <ProviderSettings provider={provider} onSave={onSave} />
            <div id="tiered-host"><TieredReviewEditor snapshot={snap} catalogs={{}} save={onSave} /></div>
            {p && <div id="profile-host"><WorkspaceProfileEditor profile={p} active={true} defaults={snap.workspaceDefaults} defaultReviewers={snap.reviewerEntries} reviewerListLimit={snap.reviewerListLimit} defaultVerification="verified" modelCatalogs={{}} onSave={onSave} /></div>}
          </div>;
        }
        createRoot(document.getElementById('root')).render(<Fixture />);
      `,
      resolveDir: process.cwd(),
      loader: 'tsx',
    },
    bundle: true,
    platform: 'browser',
    jsx: 'automatic',
    outfile: join(artifacts, 'fixture.js'),
  })
  await writeFile(join(artifacts, 'index.html'), '<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script src="fixture.js"></script></body></html>')
  const env = { ...process.env }
  delete env.ELECTRON_RUN_AS_NODE
  const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url)], { env, stdio: 'inherit', windowsHide: true })
  const timer = setTimeout(() => child.kill(), 90_000)
  try {
    const code = await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', accept) })
    assert.equal(code, 0, 'Provider settings check failed')
    assert.equal(JSON.parse(await readFile(join(artifacts, 'result.json'), 'utf8')).passed, true)
  } finally { clearTimeout(timer) }
} else {
  const { app, BrowserWindow, Menu } = await import('electron')
  void run().catch(error => { console.error(error); app.exit(1) })
  async function run() {
    const profile = await mkdtemp(join(tmpdir(), 'provider-settings-check-'))
    app.setPath('userData', profile)
    app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
    let win
    try {
      await app.whenReady()
      Menu.setApplicationMenu(null)
      win = new BrowserWindow({
        width: 720, height: 600, show: false,
        webPreferences: { contextIsolation: true, sandbox: true, nodeIntegration: false },
      })
      win.webContents.on('console-message', (event) => { if (event.level === 'error') console.error('[renderer]', event.message) })
      await win.loadFile(join(artifacts, 'index.html'))
      const ui = code => win.webContents.executeJavaScript(code)
      const until = async (code, label) => {
        const end = Date.now() + 10_000
        while (Date.now() < end) { const value = await ui(code); if (value) return value; await delay(20) }
        throw new Error(`Timed out: ${label}`)
      }
      const readForm = () => ui(`(() => {
        const section = document.querySelector('section');
        const select = section.querySelector('select');
        const text = section.querySelector('input[type=text]');
        const url = section.querySelector('input[type=url]');
        const offline = section.querySelector('input[type=checkbox]');
        const buttons = [...section.querySelectorAll('button')].map(b => ({ text: b.textContent, disabled: b.disabled }));
        return { type: select.value, model: text.value, modelDisabled: text.disabled, baseUrl: url.value, offline: offline.checked, buttons };
      })()`)
      const setField = (selector, value) => ui(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, ${JSON.stringify(value)});
        el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
      })()`)
      const clickButton = label => ui(`(() => {
        const btn = [...document.querySelectorAll('section button')].find(b => b.textContent === ${JSON.stringify(label)});
        if (!btn) throw new Error('Missing button: ' + ${JSON.stringify(label)});
        btn.click();
      })()`)

      const checks = []
      await until(`!!document.querySelector('section select')`, 'ProviderSettings mounted')

      // 1. Unedited form refreshes immediately after migration import and Save sends imported values.
      const imported1 = { type: 'openai', baseUrl: 'https://imported.example/v1', model: 'model-a', offline: true }
      await ui(`window.setProvider(${JSON.stringify(imported1)})`)
      await until(`document.querySelector('section input[type=text]').value === 'model-a'`, 'unedited form adopts imported provider')
      assert.deepEqual(await readForm(), {
        type: 'openai', model: 'model-a', modelDisabled: false, baseUrl: 'https://imported.example/v1', offline: true,
        buttons: [{ text: 'Save provider', disabled: false }],
      })
      await clickButton('Save provider')
      await until(`window.fixture.submitted.length === 1`, 'Save provider submits imported values')
      assert.deepEqual(await ui(`window.fixture.submitted.at(-1)`), imported1)
      checks.push('Unedited form refreshes after import and Save submits imported values')

      // 2. Edit model A -> B, import B (catches up), then import C without typing -> form refreshes to C and Save sends C.
      await setField('section input[type=text]', 'model-b')
      await until(`document.querySelector('section input[type=text]').value === 'model-b'`, 'edited to model-b')
      assert.ok((await readForm()).buttons.some(b => b.text === 'Discard changes'), 'dirty edit shows Discard changes')
      const importedB = { ...imported1, model: 'model-b' }
      await ui(`window.setProvider(${JSON.stringify(importedB)})`)
      await until(`![...document.querySelectorAll('section button')].some(b => b.textContent === 'Discard changes')`, 'matching import clears dirty draft')
      const importedC = { ...imported1, model: 'model-c' }
      await ui(`window.setProvider(${JSON.stringify(importedC)})`)
      await until(`document.querySelector('section input[type=text]').value === 'model-c'`, 'subsequent import refreshes to model-c')
      await clickButton('Save provider')
      await until(`window.fixture.submitted.length === 2`, 'Save submits model-c')
      assert.deepEqual(await ui(`window.fixture.submitted.at(-1)`), importedC)
      checks.push('Matching import reconciles draft to clean so a subsequent import refreshes cleanly')

      // 3. Unsaved edits survive unrelated updates and imports; Discard changes adopts imported provider.
      await setField('section input[type=text]', 'unsaved-local')
      await until(`document.querySelector('section input[type=text]').value === 'unsaved-local'`, 'unsaved edit applied')
      await ui(`window.bumpTick()`)
      const importedD = { ...imported1, model: 'model-d', offline: false }
      await ui(`window.setProvider(${JSON.stringify(importedD)})`)
      await ui(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)
      assert.equal((await readForm()).model, 'unsaved-local', 'unsaved edits survive unrelated rerenders and imports')
      assert.equal((await readForm()).buttons.find(b => b.text === 'Save provider')?.disabled, true, 'external change while dirty disables Save provider until reload/discard')
      assert.ok((await readForm()).buttons.some(b => b.text === 'Reload latest'), 'conflict banner offers Reload latest')
      await clickButton('Discard changes')
      await until(`document.querySelector('section input[type=text]').value === 'model-d'`, 'Discard changes restores imported provider')
      assert.equal((await readForm()).offline, false)
      checks.push('Unsaved edits are preserved across imports and Discard changes adopts saved values')

      // 4. Deferred in-flight revert: offline false -> true -> Save -> false while pending -> Save succeeds with true -> form keeps false!
      await ui(`window.fixture.mode = 'defer'`)
      await ui(`document.querySelector('section input[type=checkbox]').click()`)
      await until(`document.querySelector('section input[type=checkbox]').checked === true`, 'toggled offline to true')
      await clickButton('Save provider')
      await until(`!!window.fixture.pending`, 'deferred save is in flight')
      await ui(`document.querySelector('section input[type=checkbox]').click()`)
      await until(`document.querySelector('section input[type=checkbox]').checked === false`, 'reverted offline to false while save pending')
      await ui(`window.fixture.pending.resolve({ provider: { ...window.fixture.pending.config } }); window.fixture.pending = null`)
      await until(`[...document.querySelectorAll('section button')].find(b => b.textContent === 'Save provider')?.disabled === false`, 'deferred save settled')
      assert.equal((await readForm()).offline, false, 'in-flight revert back to pre-save false is preserved after save succeeds')
      assert.ok((await readForm()).buttons.some(b => b.text === 'Discard changes'), 'preserved in-flight revert remains dirty against saved true')
      await clickButton('Discard changes')
      await until(`document.querySelector('section input[type=checkbox]').checked === true`, 'Discard syncs back to saved true')
      checks.push('Deferred save preserves an in-flight revert back to pre-save value on success')

      // 5. Deferred in-flight revert + save failure -> draft collapses cleanly to null so a later import refreshes it.
      await ui(`document.querySelector('section input[type=checkbox]').click()`)
      await until(`document.querySelector('section input[type=checkbox]').checked === false`, 'toggled offline to false')
      await clickButton('Save provider')
      await until(`!!window.fixture.pending`, 'second deferred save is in flight')
      await ui(`document.querySelector('section input[type=checkbox]').click()`)
      await until(`document.querySelector('section input[type=checkbox]').checked === true`, 'reverted offline back to saved true while save pending')
      await ui(`window.fixture.pending.reject(new Error('Network error')); window.fixture.pending = null`)
      await until(`[...document.querySelectorAll('section button')].find(b => b.textContent === 'Save provider')?.disabled === false`, 'failed deferred save settled')
      assert.ok(!(await readForm()).buttons.some(b => b.text === 'Discard changes'), 'in-flight revert collapses cleanly when save fails')
      const importedE = { ...importedD, model: 'model-e', offline: false }
      await ui(`window.setProvider(${JSON.stringify(importedE)})`)
      await until(`document.querySelector('section input[type=text]').value === 'model-e'`, 'later import refreshes cleanly after failed-save revert cleanup')
      checks.push('Failed deferred save cleans up a reverted draft so subsequent imports refresh')

      // 6. Save failure preserves edits; save success shows normalized values and keeps form clean for future imports.
      await ui(`window.fixture.mode = 'fail'`)
      await setField('section input[type=text]', '  normalized-model  ')
      await clickButton('Save provider')
      await until(`window.fixture.notices.at(-1)?.kind === 'error'`, 'failed save surfaced error')
      assert.equal((await readForm()).model, '  normalized-model  ', 'failed save keeps user edits')
      await ui(`window.fixture.mode = 'ok'`)
      await clickButton('Save provider')
      await until(`document.querySelector('section input[type=text]').value === 'normalized-model'`, 'successful save displays normalized model')
      assert.ok(!(await readForm()).buttons.some(b => b.text === 'Discard changes'), 'successful save clears dirty state')
      const importedF = { type: 'anthropic', baseUrl: 'https://anthropic.example/v1', model: 'claude-next', offline: false }
      await ui(`window.setProvider(${JSON.stringify(importedF)})`)
      await until(`document.querySelector('section input[type=text]').value === 'claude-next'`, 'subsequent import refreshes after successful save')
      checks.push('Failed save preserves draft and successful save displays normalized values and stays clean')

      // 7. TieredReviewEditor blocks Save when scoped workspace is removed, shows "Removed workspace", and lets user select "Desktop default".
      await setField('#tiered-host select', 'p1')
      await ui(`(() => {
        const selects = document.querySelectorAll('#tiered-host select');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(selects[1], 'lite');
        selects[1].dispatchEvent(new Event('change', { bubbles: true }));
      })()`)
      await ui(`window.setSnap(prev => ({ ...prev, profiles: [] }))`)
      await until(`document.querySelector('#tiered-host [role="alert"]')?.textContent?.includes('removed')`, 'removed-workspace banner shown in TieredReviewEditor')
      const scopeInfo = await ui(`(() => {
        const select = document.querySelector('#tiered-host select');
        return { value: select.value, text: select.selectedOptions[0]?.textContent ?? '', optionCount: select.options.length };
      })()`)
      assert.equal(scopeInfo.value, 'p1', 'removed-workspace select stays on removed scope value')
      assert.equal(scopeInfo.text, 'Removed workspace', 'removed-workspace select shows Removed workspace')
      const tieredSaveDisabled = await ui(`[...document.querySelectorAll('#tiered-host button')].find(b => b.textContent === 'Save PR review settings')?.disabled`)
      assert.equal(tieredSaveDisabled, true, 'TieredReviewEditor disables Save when scoped workspace was removed')
      assert.equal(await ui(`window.fixture.tieredSubmitted.length`), 0)
      await setField('#tiered-host select', '')
      await until(`!document.querySelector('#tiered-host [role="alert"]')`, 'selecting Desktop default clears removed-workspace alert')
      checks.push('TieredReviewEditor blocks Save when scoped workspace is removed and lets user select Desktop default')

      // 8. WorkspaceProfileEditor clean name syncs on external update, ignores unrelated Desktop defaults/global reviewer saves (including mode + launch drafts), and flags workspace-owned conflicts.
      await ui(`window.setSnap(prev => ({ ...prev, profiles: [{ id: 'p1', name: 'Alpha', path: 'C:\\\\Alpha', permissionPreset: 'default', defaultResumeMode: 'auto-resume', launch: prev.workspaceDefaults.launch, useDesktopDefaults: true, overriddenFields: [], tabs: [] }] }))`)
      await until(`document.querySelector('#profile-host input[type=text]')?.value === 'Alpha'`, 'WorkspaceProfileEditor mounted')
      await ui(`window.setSnap(prev => ({ ...prev, profiles: [{ ...prev.profiles[0], name: 'Alpha External' }] }))`)
      await until(`document.querySelector('#profile-host input[type=text]')?.value === 'Alpha External'`, 'clean WorkspaceProfileEditor follows external rename')
      await setField('#profile-host input[type=text]', 'Alpha Local Draft')
      // Turn off "Use Desktop defaults for this workspace" and edit an unpinned launch field too.
      await ui(`document.querySelector('#profile-host .workspace-default-toggle input[type=checkbox]').click()`)
      await until(`!document.querySelector('#profile-host .workspace-default-toggle input[type=checkbox]').checked`, 'unchecked Use Desktop defaults for this workspace')
      await ui(`(() => {
        const label = [...document.querySelectorAll('#profile-host label')].find(el => el.textContent.includes('Custom agent'));
        const input = label?.querySelector('input[type=text]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'local-agent');
        input.dispatchEvent(new Event('input', { bubbles: true }));
      })()`)
      // Saving Desktop defaults (which updates inherited launch.model & launch.agent) and default reviewers must NOT conflict with name/mode/unpinned launch drafts.
      await ui(`window.setSnap(prev => ({
        ...prev,
        reviewerEntries: [{ id: 'r1', cli: 'claude' }],
        workspaceDefaults: { ...prev.workspaceDefaults, launch: { ...prev.workspaceDefaults.launch, model: 'gpt-5', agent: 'default-agent' } },
        profiles: [{ ...prev.profiles[0], launch: { ...prev.profiles[0].launch, model: 'gpt-5', agent: 'default-agent' } }],
      }))`)
      await ui(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)
      assert.equal(await ui(`document.querySelector('#profile-host [role="alert"]')`), null, 'unrelated defaults/reviewer saves do not trigger conflict on name, mode, or unpinned launch drafts')
      assert.equal(await ui(`[...document.querySelectorAll('#profile-host button')].find(b => b.textContent === 'Save profile')?.disabled`), false, 'Save profile stays enabled after unrelated defaults/reviewer saves')
      assert.equal(await ui(`document.querySelector('#profile-host input[type=text]')?.value`), 'Alpha Local Draft', 'name draft survives unrelated defaults/reviewer saves')
      assert.equal(await ui(`document.querySelector('#profile-host .workspace-default-toggle input[type=checkbox]').checked`), false, 'mode draft survives unrelated defaults save')
      // Concurrent external rename DOES conflict and disables Save profile.
      await ui(`window.setSnap(prev => ({ ...prev, profiles: [{ ...prev.profiles[0], name: 'Alpha Concurrent' }] }))`)
      await until(`document.querySelector('#profile-host [role="alert"]')?.textContent?.includes('changed elsewhere')`, 'WorkspaceProfileEditor shows conflict banner')
      assert.equal(await ui(`[...document.querySelectorAll('#profile-host button')].find(b => b.textContent === 'Save profile')?.disabled`), true, 'Save profile disabled on conflict')
      await ui(`[...document.querySelectorAll('#profile-host button')].find(b => b.textContent === 'Reload latest').click()`)
      await until(`document.querySelector('#profile-host input[type=text]')?.value === 'Alpha Concurrent'`, 'Reload latest restores live profile name')
      checks.push('WorkspaceProfileEditor syncs clean props, ignores unrelated defaults/reviewer saves across name/mode/launch drafts, and guards workspace-owned conflicts')

      // 9. TieredReviewEditor allows pinning an inheriting workspace to the equal inherited value.
      await setField('#tiered-host select', 'p1')
      await ui(`(() => {
        const selects = document.querySelectorAll('#tiered-host select');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(selects[1], 'lite');
        selects[1].dispatchEvent(new Event('change', { bubbles: true }));
      })()`)
      await ui(`(() => {
        const selects = document.querySelectorAll('#tiered-host select');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(selects[1], 'existing');
        selects[1].dispatchEvent(new Event('change', { bubbles: true }));
      })()`)
      const pinSaveDisabled = await ui(`[...document.querySelectorAll('#tiered-host button')].find(b => b.textContent === 'Save PR review settings')?.disabled`)
      assert.equal(pinSaveDisabled, false, 'inheriting workspace can save an equal override')
      await ui(`[...document.querySelectorAll('#tiered-host button')].find(b => b.textContent === 'Save PR review settings').click()`)
      await until(`window.fixture.tieredSubmitted.length === 1`, 'pinning equal inherited tiered review submitted')
      assert.equal(await ui(`window.fixture.tieredSubmitted[0].profileId`), 'p1')
      assert.equal(await ui(`window.fixture.tieredSubmitted[0].value.tier`), 'existing')
      checks.push('TieredReviewEditor lets an inheriting workspace pin an explicit equal override')

      // 10. Full SettingsApp checks: global reviewerDraft catch-up, stale preferences rollback, and settingsWarning clearing.
      await ui(`window.setShowFullApp(true)`)
      await until(`!!document.querySelector('#full-app-host h2')`, 'full SettingsApp mounted')
      // 10a. Initial settingsWarning clears when full onSnapshotChanged omits/clears settingsWarning.
      assert.ok(await ui(`document.querySelector('#full-app-host').textContent.includes('Initial warning that should clear')`), 'initial warning visible')
      await ui(`window.emitSnapshot({
        settingsRevision: 7,
        workspaceDefaults: { permissionPreset: 'default', defaultResumeMode: 'auto-resume', launch: { model: '', reasoningEffort: 'default', contextTier: 'default', mode: 'interactive', maxAutopilotContinues: null, maxAiCredits: null, agent: '', worktree: false, screenReader: false, remoteControl: 'inherit', remoteExport: 'inherit' } },
        workspaceRevision: 'wrev-2',
        tieredReview: { tier: 'existing', concurrency: null, quorum: null, timeoutMinutes: null, reviewers: [], checker: null },
        launchAtLogin: false,
        profiles: [{ id: 'p1', name: 'Alpha', path: 'C:\\\\Alpha', permissionPreset: 'default', defaultResumeMode: 'auto-resume', launch: { model: '', reasoningEffort: 'default', contextTier: 'default', mode: 'interactive', maxAutopilotContinues: null, maxAiCredits: null, agent: '', worktree: false, screenReader: false, remoteControl: 'inherit', remoteExport: 'inherit' }, useDesktopDefaults: true, overriddenFields: [], tabs: [] }],
        activeProfileId: 'p1',
        provider: { type: 'github', baseUrl: '', model: '', offline: false },
        copilotModelCatalogRevision: 0,
        globalShortcutRegistered: false,
        settingsReadOnly: false,
      })`)
      await until(`!document.querySelector('#full-app-host').textContent.includes('Initial warning that should clear')`, 'cleared settingsWarning disappears on full snapshot change')
      // 10b. Stale onPreferencesChanged does not clear preferenceEdits before failed optimistic toggle rollback.
      const notifSelector = `(() => {
        const label = [...document.querySelectorAll('#full-app-host label')].find(el => el.textContent.includes('Show native notifications'));
        return label?.querySelector('input[type=checkbox]');
      })()`
      assert.equal(await ui(`${notifSelector}.checked`), true)
      await ui(`${notifSelector}.click()`)
      await until(`${notifSelector}.checked === false && !!window.fixture.pendingPref`, 'optimistic notifications toggle applied')
      await ui(`window.emitPreferences({ notifications: true, settingsRevision: 4 })`)
      await ui(`window.fixture.pendingPref.reject(new Error('Migration busy')); window.fixture.pendingPref = null`)
      await until(`${notifSelector}.checked === true`, 'failed optimistic toggle rolled back despite stale broadcast')
      // 10c. Global reviewerDraft syncs back to null when live catches up, preventing ghost draft/conflict on next update.
      await ui(`(() => {
        const section = [...document.querySelectorAll('#full-app-host section')].find(el => el.querySelector('h2')?.textContent === 'Reviewers');
        const select = [...section.querySelectorAll('select')].find(el => el.value === 'copilot');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(select, 'claude');
        select.dispatchEvent(new Event('change', { bubbles: true }));
      })()`)
      await until(`[...document.querySelectorAll('#full-app-host button')].some(b => b.textContent === 'Save reviewers')`, 'global reviewerDraft became dirty')
      await ui(`window.emitPreferences({ reviewerEntries: [{ id: 'r1', cli: 'claude' }], settingsRevision: 8 })`)
      await until(`![...document.querySelectorAll('#full-app-host button')].some(b => b.textContent === 'Save reviewers')`, 'global reviewerDraft cleared when live caught up')
      await ui(`window.emitPreferences({ reviewerEntries: [{ id: 'r1', cli: 'codex' }], settingsRevision: 9 })`)
      await until(`(() => {
        const section = [...document.querySelectorAll('#full-app-host section')].find(el => el.querySelector('h2')?.textContent === 'Reviewers');
        return [...section.querySelectorAll('select')].some(el => el.value === 'codex');
      })()`, 'subsequent reviewer update renders cleanly without resurrecting stale draft')
      assert.equal(await ui(`[...document.querySelectorAll('#full-app-host button')].some(b => b.textContent === 'Save reviewers')`), false, 'no ghost Save reviewers button')
      assert.equal(await ui(`document.querySelector('#full-app-host').textContent.includes('Default reviewers changed elsewhere')`), false, 'no ghost reviewer conflict banner')
      checks.push('Full SettingsApp clears settingsWarning, preserves rollback on stale preference broadcasts, and syncs global reviewerDraft on catch-up')

      // 11. Settings search integration: onOpenSearch, repeated-query scroll-to-top, cold-start initialSearchQuery, and every ALL_CATALOG_ENTRIES uiSearchQuery matches a visible section.
      await ui(`window.emitOpenSearch('Turn checkpoints')`)
      await until(`document.querySelector('#full-app-host input[type=search]')?.value === 'Turn checkpoints'`, 'onOpenSearch updates search input')
      assert.ok(await ui(`document.querySelectorAll('#full-app-host section').length >= 1`), 'Turn checkpoints query renders matching section')
      // Repeated identical query still scrolls to top.
      await ui(`window.scrollTo(0, 120)`)
      await ui(`window.emitOpenSearch('Turn checkpoints')`)
      await ui(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)
      assert.equal(await ui(`window.scrollY`), 0, 'repeated identical open-search query scrolls to top')

      // Every catalog entry uiSearchQuery must match at least one visible section in SettingsApp!
      const missingQueries = await ui(`(async () => {
        const seen = new Set();
        const missing = [];
        for (const entry of window.allCatalogEntries) {
          if (seen.has(entry.uiSearchQuery)) continue;
          seen.add(entry.uiSearchQuery);
          window.emitOpenSearch(entry.uiSearchQuery);
          await new Promise(r => setTimeout(r, 15));
          const sections = document.querySelectorAll('#full-app-host section').length;
          const empty = document.querySelector('#full-app-host').textContent.includes('No matching settings');
          if (sections === 0 || empty) missing.push(entry);
        }
        window.emitOpenSearch('');
        return missing;
      })()`)
      assert.deepEqual(missingQueries, [], 'every catalog entry uiSearchQuery matches a visible section in SettingsApp')

      // Cold-start initialSearchQuery applies when SettingsApp mounts fresh.
      await ui(`window.setShowFullApp(false)`)
      await until(`!document.querySelector('#full-app-host')`, 'unmounted SettingsApp')
      await ui(`window.fixture.initialSearchQuery = 'Window and startup'; window.setShowFullApp(true)`)
      await until(`document.querySelector('#full-app-host input[type=search]')?.value === 'Window and startup'`, 'cold-start initialSearchQuery populated search box')
      assert.ok(await ui(`document.querySelectorAll('#full-app-host section').length >= 1`), 'cold-start initialSearchQuery matched visible section')
      checks.push('SettingsApp handles cold-start initialSearchQuery, warm onOpenSearch (including repeated-query scroll), and every catalog uiSearchQuery matches a visible section')

      assert.deepEqual(await ui(`window.fixture.errors`), [])
      await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: true, checks, electron: process.versions.electron }, null, 2))
      console.log(`Provider settings check passed (${checks.length} checks)`)
      win.destroy()
      await rm(profile, { recursive: true, force: true }).catch(() => {})
      app.exit(0)
    } catch (error) {
      console.error(error)
      await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: false, error: String(error) }, null, 2)).catch(() => {})
      win?.destroy()
      app.exit(1)
    }
  }
}
