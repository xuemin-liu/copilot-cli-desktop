// Per-CLI permission/model settings in the real app. Antigravity is a local fixture: node.exe copied to agy.exe on
// PATH, which reports a version and whose --help has no --model — an installed CLI build that would reject the flag.
// Checks, through the real main process and windows:
//  1. Settings saves model and effort selections, reloads a changed provider, and rejects a malformed model.
//  2. A new tab whose workspace model the installed agy does not list is refused before any process starts.
//  3. A saved tab with that setting, restored on startup, does not launch; it shows a notice naming the field.
//  4. "Use … settings" clears just that field on the tab, starts it, and the next restart keeps working.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const out = resolve('test-results/other-cli-settings')
const delay = ms => new Promise(accept => setTimeout(accept, ms))

if (!process.versions.electron) {
  await mkdir(out, { recursive: true })
  const directory = await mkdtemp(join(process.env.CHECK_TMP ?? tmpdir(), 'other-cli-settings-'))
  let timer
  try {
    const bin = join(directory, 'bin')
    await mkdir(bin)
    const agy = join(bin, process.platform === 'win32' ? 'agy.exe' : 'agy')
    if (process.platform === 'win32') await copyFile(process.execPath, agy)
    else await symlink(process.execPath, agy)
    const pathKey = Object.keys(process.env).find(key => key.toUpperCase() === 'PATH') ?? 'PATH'
    const env = { ...process.env, CHECK_DIR: directory, COPILOT_DESKTOP_MEETING_MCP_PORT: '0',
      ANTIGRAVITY_GEMINI_DIR: join(directory, 'gemini-home'), [pathKey]: [bin, process.env[pathKey]].filter(Boolean).join(delimiter) }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.SHELL
    const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url)], { env, stdio: 'inherit', windowsHide: true })
    timer = setTimeout(() => child.kill(), 180_000)
    assert.equal(await new Promise((accept, reject) => { child.once('error', reject); child.once('exit', accept) }), 0, 'other CLI settings check failed')
    console.log('Per-CLI settings: editor, save validation, launch preflight and recovery work in the real app.')
  } finally {
    clearTimeout(timer)
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {})
  }
} else {
  const { app, BrowserWindow } = await import('electron')
  const directory = process.env.CHECK_DIR
  const userData = join(directory, 'userdata')
  app.setPath('userData', userData)
  void run().catch(async error => {
    console.error(error)
    app.exit(1)
  })

  async function run() {
    for (const name of ['copilot-home', 'userdata', 'gemini-home']) await mkdir(join(directory, name), { recursive: true })
    process.env.COPILOT_HOME = join(directory, 'copilot-home')
    process.env.COPILOT_DISABLE_KEYTAR = '1'
    const repo = join(directory, 'project')
    await mkdir(repo, { recursive: true })
    execFileSync('git', ['init', '-q'], { cwd: repo, stdio: 'pipe' })

    const { resolveAgentCli } = await import('../dist/src/main/agent-cli.js')
    const fixture = await resolveAgentCli('antigravity')
    assert.equal(fixture.error, null, 'the agy fixture resolves')

    // A workspace whose Antigravity model the fixture cannot take, and one saved Antigravity tab that snapshotted it.
    const configPath = join(userData, 'desktop.json')
    const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, writeDesktopConfig, readDesktopConfig } = await import('../dist/src/main/desktop-config.js')
    const project = createWorkspaceProfile(repo, 'default', 'new')
    project.overriddenFields.push('otherCli.antigravity.model')
    project.otherCli = { antigravity: { model: 'model-x' } }
    project.tabs = [{ title: 'Saved Antigravity', lastSessionId: null, cli: 'antigravity', otherCliConfig: { model: 'model-x' }, active: true }]
    const fresh = createWorkspaceProfile(join(directory, 'fresh'))
    await mkdir(fresh.path)
    await writeDesktopConfig(configPath, { ...DEFAULT_DESKTOP_CONFIG, profiles: [project, fresh], activeProfileId: project.id,
      provider: { type: 'openai', baseUrl: 'http://127.0.0.1:1', model: 'local-test-model', offline: true },
      closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false })

    await import('../dist/src/main/main.js')
    await app.whenReady()
    let main
    for (let attempt = 0; attempt < 150 && !main; attempt++) {
      main = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('index.html'))
      if (!main) await delay(100)
    }
    assert.ok(main, 'main window')
    main.setContentSize(1400, 900)
    const ui = code => main.webContents.executeJavaScript(code)
    const tabs = async () => (await ui('window.copilotDesktop.getState()')).tabs
    const tabWhere = async (predicate, label, timeout = 30_000) => {
      const end = Date.now() + timeout
      while (Date.now() < end) {
        const found = (await tabs()).find(predicate)
        if (found) return found
        await delay(150)
      }
      await writeFile(join(out, 'failure.png'), (await main.webContents.capturePage()).toPNG())
      throw new Error(`Timed out: ${label}\n${JSON.stringify(await tabs(), null, 1)}`)
    }

    // 3. The saved tab was restored on startup but did not launch with a model agy cannot take.
    const blocked = await tabWhere(tab => tab.cli === 'antigravity' && tab.otherCliBlocked?.length, 'restored tab blocked by its saved model')
    assert.equal(blocked.processId, null, 'no process was started with the unsupported model')
    await delay(500)
    assert.equal((await tabs()).find(tab => tab.id === blocked.id).status, 'dormant', 'shown as Not running, not as a crash')
    assert.deepEqual(blocked.otherCliBlocked.map(field => [field.key, field.value]), [['model', 'model-x']])
    assert.match(blocked.otherCliBlocked[0].reason, /does not list --model/)
    const notice = await ui('document.querySelector(".other-cli-blocked")?.innerText ?? ""')
    assert.match(notice, /Model “model-x”/)
    await writeFile(join(out, 'blocked.png'), (await main.webContents.capturePage()).toPNG())
    console.log('OK: restored tab with an unsupported saved model did not launch and names the field')

    // 2. A new tab from the same workspace is refused before anything starts.
    const before = (await tabs()).length
    const refused = await ui(`window.copilotDesktop.createTab('new', ${JSON.stringify(project.id)}, null, { cli: 'antigravity' }).then(() => 'started', error => String(error))`)
    assert.match(refused, /Model "model-x".*does not list --model/)
    assert.equal((await tabs()).length, before, 'no tab was added')
    console.log('OK: a new tab with an unsupported workspace model is refused before launch')

    // 4. Recovery clears only that field on the tab, starts it, and the next restart keeps working.
    await ui('document.querySelector(".other-cli-blocked button").click()')
    const started = await tabWhere(tab => tab.id === blocked.id && tab.processId !== null && !tab.otherCliBlocked, 'tab started after recovery')
    assert.equal(started.otherCliConfig, undefined, 'the tab snapshot no longer has the model')
    // The config is written asynchronously after the state changes: wait for the save.
    let savedTab
    for (let attempt = 0; attempt < 50; attempt++) {
      savedTab = (await readDesktopConfig(configPath)).profiles[0].tabs.find(tab => tab.cli === 'antigravity')
      if (savedTab && savedTab.otherCliConfig === undefined) break
      await delay(100)
    }
    assert.equal(savedTab.otherCliConfig, undefined, `the cleared snapshot is saved: ${JSON.stringify(savedTab)}`)
    assert.deepEqual((await readDesktopConfig(configPath)).profiles[0].otherCli, { antigravity: { model: 'model-x' } }, 'the workspace profile is untouched')
    const firstPid = started.processId
    await ui(`window.copilotDesktop.restartTab(${JSON.stringify(blocked.id)})`)
    await tabWhere(tab => tab.id === blocked.id && tab.processId !== null && tab.processId !== firstPid && !tab.otherCliBlocked, 'next restart')
    console.log('OK: recovery cleared just the field, started the tab, and the next restart works')

    // 1. Settings: the editor renders, and a malformed model fails the save instead of being silently dropped.
    await ui('window.copilotDesktop.openSettings()')
    let settings
    for (let attempt = 0; attempt < 150 && !settings; attempt++) {
      settings = BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('settings.html'))
      if (!settings) await delay(100)
    }
    assert.ok(settings, 'settings window')
    settings.setContentSize(1100, 900)
    const sui = code => settings.webContents.executeJavaScript(code)
    const suntil = async (code, label) => {
      const end = Date.now() + 20_000
      while (Date.now() < end) { if (await sui(`Boolean(${code})`)) return; await delay(50) }
      throw new Error(`Timed out: ${label}`)
    }
    const updateControl = (caption) => `[...document.querySelectorAll('label')].find(label => label.textContent.trim() === ${JSON.stringify(caption)})?.querySelector('input')`
    const claudeUpdate = updateControl('Allow native automatic updates for Claude Code')
    const agyUpdate = updateControl('Allow native automatic updates for Antigravity CLI')
    const codexUpdate = updateControl('Automatically update Codex CLI through npm')
    const copilotUpdate = updateControl('Automatically update Copilot CLI when a session starts')
    await suntil(claudeUpdate, 'per-CLI update controls')
    const desktopUpdate = updateControl('Automatically check for and download Desktop updates')
    assert.deepEqual(await sui(`[${desktopUpdate}.checked, ${desktopUpdate}.disabled]`), [false, true], 'unpackaged builds show the saved preference without enabling updates')
    assert.deepEqual(await sui(`[${claudeUpdate}, ${agyUpdate}, ${codexUpdate}, ${copilotUpdate}].map(input => input.checked)`), [true, true, false, true])
    await sui(`${claudeUpdate}.click()`)
    await suntil('window.copilotDesktopSettings.get().then(settings => !settings.allowClaudeAutoUpdate)', 'Claude update preference saved')
    await sui(`${codexUpdate}.click()`)
    await suntil('window.copilotDesktopSettings.get().then(settings => settings.autoUpdateCodex)', 'Codex update preference saved')
    let updatePreferences = await readDesktopConfig(configPath)
    for (let attempt = 0; attempt < 50 && !updatePreferences.autoUpdateCodex; attempt++) {
      await delay(50)
      updatePreferences = await readDesktopConfig(configPath)
    }
    assert.deepEqual([updatePreferences.allowClaudeAutoUpdate, updatePreferences.allowAntigravityAutoUpdate, updatePreferences.autoUpdateCodex], [false, true, true])
    assert.equal(await sui('window.copilotDesktopSettings.get().then(settings => settings.codexUpdate.status)'), 'idle', 'Codex opt-in starts on the next app launch')
    assert.equal(await sui(`${copilotUpdate}.closest('section').querySelector('select').value`), 'stable')
    await suntil('document.querySelector(".other-cli-settings")', 'per-CLI settings')
    await suntil('document.querySelector(\'.settings-card > .settings-form-grid option[value="local-test-model"]\')', 'workspace Copilot model from the configured provider')
    const selectOption = (selector, evaluate = sui) => evaluate(`(() => {
      const option = document.querySelector(${JSON.stringify(selector)})
      const select = option.closest('select')
      if (select.disabled) throw new Error('Picker is disabled')
      select.value = option.value
      select.dispatchEvent(new Event('change', { bubbles: true }))
    })()`)
    const clickButton = (label, evaluate = sui) => evaluate(`[...document.querySelectorAll('button')].find(button => button.textContent.trim() === ${JSON.stringify(label)}).click()`)
    const setInput = (selector, value, evaluate = sui) => evaluate(`(() => {
      const input = document.querySelector(${JSON.stringify(selector)})
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(value)})
      input.dispatchEvent(new Event('input', { bubbles: true }))
    })()`)
    const profileReady = `[...document.querySelector('.settings-card input[maxlength="100"]').closest('.settings-card').querySelectorAll('button')]
      .some(button => button.textContent === 'Save profile' && !button.disabled)`
    const saveLaunch = async (model, effort) => {
      await clickButton('Save profile')
      for (let attempt = 0; attempt < 50; attempt++) {
        const launch = (await readDesktopConfig(configPath)).profiles[0].launch
        if (launch.model === model && launch.reasoningEffort === effort) {
          await suntil(profileReady, 'save finished')
          return
        }
        await delay(100)
      }
      throw new Error(`Workspace did not save model "${model}" and effort "${effort}"`)
    }

    const copilotGrid = '.settings-card > .settings-form-grid'
    await selectOption(`${copilotGrid} option[value="high"]`)
    await saveLaunch('', 'high')
    await selectOption(`${copilotGrid} option[value="--custom-model"]`)
    await setInput(`${copilotGrid} input[maxlength="200"]`, 'custom-review-model')
    await saveLaunch('custom-review-model', 'high')
    await selectOption(`${copilotGrid} option[value="local-test-model"]`)
    await saveLaunch('local-test-model', 'high')
    // Pin a value equal to today's default, edit the Desktop default, then inherit again.
    const workspaceAgent = `${copilotGrid} input[placeholder="Default agent"]`
    const defaultsAgent = '.desktop-defaults input[placeholder="Default agent"]'
    const saveGlobalAgent = async value => {
      await setInput(defaultsAgent, value)
      await clickButton('Preview changes')
      await suntil('document.querySelector(".defaults-preview")', 'preview current workspace membership')
      await clickButton('Save Desktop defaults')
      await suntil('!document.querySelector(".defaults-preview")', 'defaults saved')
      assert.equal((await readDesktopConfig(configPath)).workspaceDefaults.launch.agent, value)
    }
    await sui(`document.querySelector('[aria-label="Pin Custom agent"]').click()`)
    await clickButton('Save profile')
    await suntil(profileReady, 'pin saved')
    await clickButton('Edit defaults')
    await saveGlobalAgent('first-agent')
    assert.equal(await sui(`document.querySelector(${JSON.stringify(workspaceAgent)}).value`), '')
    await sui(`document.querySelector('[aria-label="Use Desktop default for Custom agent"]').click()`)
    await clickButton('Save profile')
    await suntil(profileReady, 'reset saved')
    await saveGlobalAgent('second-agent')
    assert.equal(await sui(`document.querySelector(${JSON.stringify(workspaceAgent)}).value`), 'second-agent')
    const inherited = (await readDesktopConfig(configPath)).profiles[0]
    assert.equal(inherited.launch.agent, 'second-agent')
    assert.equal(inherited.launch.model, 'local-test-model')
    assert.ok(!inherited.overriddenFields.includes('launch.agent'))
    await saveGlobalAgent('')
    // Copy the pinned model, with no permission boxes selected, and return the source to inheritance.
    await sui('document.querySelector(".defaults-copy summary").click()')
    await selectOption(`.defaults-copy option[value="${project.id}"]`)
    assert.equal(await sui('document.querySelectorAll(".defaults-copy input:checked").length'), 7)
    assert.equal(await sui(`[...document.querySelectorAll('.defaults-copy label')].some(label =>
      label.querySelector('input:checked') && /permission|approval|sandbox|remote|export/i.test(label.textContent))`), false)
    await clickButton('Copy and let this workspace follow')
    await clickButton('Preview changes')
    await suntil('document.querySelector(".defaults-preview")?.textContent.includes("Remove overrides")', 'copy preview')
    await clickButton('Save Desktop defaults')
    await suntil('!document.querySelector(".defaults-preview")', 'copy saved')
    const copied = await readDesktopConfig(configPath)
    assert.equal(copied.workspaceDefaults.launch.model, 'local-test-model')
    assert.ok(!copied.profiles[0].overriddenFields.includes('launch.model'))
    await clickButton('Collapse')
    console.log('OK: Desktop defaults preview, explicit equal pin, reset and inherited refresh')

    const providerRevision = await sui('window.copilotDesktopSettings.get().then(settings => settings.copilotModelCatalogRevision)')
    await setInput('input[placeholder="Model or deployment identifier"]', 'replacement-test-model')
    await clickButton('Save provider')
    await suntil('document.querySelector(\'option[value="replacement-test-model"]\')', 'updated Copilot provider model')
    assert.ok(await sui('window.copilotDesktopSettings.get().then(settings => settings.copilotModelCatalogRevision)') > providerRevision,
      'saving the provider invalidates catalogs that concurrent reviewer saves may have prefetched')
    assert.equal(await sui('document.querySelector(\'.settings-card > .settings-form-grid option[value="local-test-model"]\').textContent'), 'local-test-model (saved)')
    assert.equal(await sui('document.querySelectorAll(".other-cli-tab").length'), 3)
    await sui('document.querySelectorAll(".other-cli-tab")[1].click()')
    await suntil('document.querySelectorAll(".other-cli-settings:has(.other-cli-tabs) select").length === 4', 'Codex approval, sandbox, model and effort')
    await suntil('document.querySelector(\'.other-cli-settings:has(.other-cli-tabs) select:not(:disabled) option[value="high"]\')', 'Codex default model effort')
    const rejected = await sui(`window.copilotDesktopSettings.updateWorkspaceProfile(${JSON.stringify(project.id)}, 'project', 'default', 'new',
      ${JSON.stringify(project.launch)}, { antigravity: { model: 'model-x' }, claude: { model: '--bad' } }).then(() => 'saved', error => String(error))`)
    assert.match(rejected, /not a usable model name/)
    assert.deepEqual((await readDesktopConfig(configPath)).profiles[0].otherCli, { antigravity: { model: 'model-x' } }, 'a rejected save changes nothing')
    const cleared = await sui(`window.copilotDesktopSettings.updateWorkspaceProfile(${JSON.stringify(project.id)}, 'project', 'default', 'new',
      ${JSON.stringify(project.launch)}, { antigravity: { model: '' }, claude: { approval: 'plan' } }).then(() => 'saved', error => String(error))`)
    assert.equal(cleared, 'saved')
    assert.deepEqual((await readDesktopConfig(configPath)).profiles[0].otherCli, { claude: { approval: 'plan' } }, 'an empty value clears just that field')
    await sui('document.querySelectorAll(".other-cli-tab")[0].click()')
    await sui('document.querySelector(".other-cli-settings").scrollIntoView({ block: "center" })')
    await delay(150)
    await writeFile(join(out, 'settings.png'), (await settings.webContents.capturePage()).toPNG())
    console.log('OK: settings editor renders; malformed values fail the save; empty values clear')

    // Exercise the built renderer with a fixed Auto catalog independent of any installed account's model policies.
    const fixtureState = await sui('window.copilotDesktopSettings.get()')
    const toggles = `document.querySelectorAll('.workspace-default-toggle input')`
    const toggle = `${toggles}[0]`
    const toggleDefaults = () => sui(`${toggle}.click()`)
    const saveProfile = async () => {
      await clickButton('Save profile')
      await suntil(profileReady, 'profile saved')
      return (await readDesktopConfig(configPath)).profiles[0]
    }
    assert.equal(await sui(`${toggle}.checked`), false)
    assert.equal(await sui(`${toggle}.closest('label').textContent.trim()`), 'Use Desktop defaults for this workspace')
    await setInput(workspaceAgent, 'saved-agent')
    const individual = await saveProfile()
    await setInput(workspaceAgent, 'draft-agent')
    await toggleDefaults()
    assert.equal(await sui(`document.querySelector('.settings-card .launch-field') === null`), true)
    assert.equal(await sui(`!!document.querySelector('.settings-card input[maxlength="100"]')`), true)
    assert.match(await sui(`document.querySelector('.settings-card .settings-warning').textContent`), /Review access/)
    await toggleDefaults()
    assert.equal(await sui(`document.querySelector('${workspaceAgent}').value`), 'draft-agent')
    await toggleDefaults()
    const following = await saveProfile()
    assert.deepEqual(following.overriddenFields, [])
    assert.equal(following.inactiveLaunchPins['launch.agent'].value, 'saved-agent')
    assert.equal(following.launch.agent, '')
    await clickButton('Edit defaults')
    await saveGlobalAgent('live-default')
    await clickButton('Collapse')
    assert.equal(await sui(`${toggle}.checked`), true)
    await sui(`${toggle}.closest('.settings-card').scrollIntoView({ block: 'center' })`)
    await delay(150)
    await writeFile(join(out, 'workspace-defaults.png'), (await settings.webContents.capturePage()).toPNG())
    await toggleDefaults()
    assert.equal(await sui(`document.querySelector('${workspaceAgent}').value`), 'saved-agent')
    const restored = await saveProfile()
    assert.deepEqual(restored.overriddenFields, individual.overriddenFields)
    assert.deepEqual(restored.otherCli, individual.otherCli)
    assert.equal(restored.inactiveLaunchPins, undefined)
    console.log('OK: Desktop defaults hide launch inputs, keep saved pins and restore individual settings')

    const second = `${toggles}[1]`
    assert.equal(await sui(`${second}.checked`), true)
    await sui(`${second}.click()`)
    const secondCard = `${second}.closest('.settings-card')`
    assert.equal(await sui(`${secondCard}.querySelector('input[placeholder="Default agent"]').value`), 'live-default')
    await sui(`[...${secondCard}.querySelectorAll('button')].find(button => button.textContent === 'Save profile').click()`)
    await suntil(`[...${secondCard}.querySelectorAll('button')].some(button => button.textContent === 'Save profile' && !button.disabled)`, 'individual copy saved')
    const { WORKSPACE_FIELDS } = await import('../dist/src/main/workspace-defaults.js')
    assert.deepEqual((await readDesktopConfig(configPath)).profiles[1].overriddenFields, WORKSPACE_FIELDS)
    await clickButton('Edit defaults')
    await saveGlobalAgent('later-default')
    assert.equal((await readDesktopConfig(configPath)).profiles[1].launch.agent, 'live-default')
    console.log('OK: first individual save copies Desktop defaults independently')

    const depthPicker = '.settings-form-grid select:has(option[value="verified"])'
    const workspaceDepth = '.other-cli-settings ' + depthPicker
    assert.equal(await sui(`document.querySelector('${depthPicker}').value`), 'verified')
    assert.equal(await sui(`document.querySelector('${workspaceDepth}').value`), '')
    await selectOption(`${depthPicker} option[value="deep"]`)
    await suntil(`document.querySelector('${workspaceDepth}').selectedOptions[0].textContent.includes('Deep')`, 'inherited depth')
    await selectOption(`${workspaceDepth} option[value="quick"]`)
    assert.equal((await saveProfile()).prVerificationMode, 'quick')
    assert.equal((await readDesktopConfig(configPath)).prVerificationMode, 'deep')
    await sui(`document.querySelector('${workspaceDepth}').scrollIntoView({ block: 'center' })`)
    await delay(150)
    await writeFile(join(out, 'pr-verification.png'), (await settings.webContents.capturePage()).toPNG())
    await selectOption(`${workspaceDepth} option[value=""]`)
    assert.equal((await saveProfile()).prVerificationMode, undefined)
    assert.equal(await sui(`document.querySelector('${workspaceDepth}').value`), '')
    console.log('OK: PR verification defaults to Verified, inherits Desktop changes and resets a saved workspace override')

    fixtureState.reviewerEntries = [{ id: 'fixture-reviewer', cli: 'copilot', reasoningEffort: 'high' }]
    // A General workspace card after the project one: it cannot start hidden reviewers, so it offers no reviewer list.
    fixtureState.profiles = [fixtureState.profiles[0], { ...fixtureState.profiles[0], id: 'general-fixture', name: 'General', general: true }]
    const fixturePreload = join(directory, 'fixture-settings-preload.cjs')
    await writeFile(fixturePreload, `
      const { contextBridge } = require('electron')
      const state = ${JSON.stringify(fixtureState)}
      const unsubscribe = () => () => {}
      let saved
      let savedReviewerFields
      let delaySave = false
      let releaseSave
      contextBridge.exposeInMainWorld('copilotDesktopSettings', {
        get: async () => state,
        getModelCatalog: async (cli) => cli === 'copilot' ? [{id: 'auto', label: 'Auto', efforts: []}] : [],
        onUpdateStateChanged: unsubscribe, onPreferencesChanged: unsubscribe, onSnapshotChanged: unsubscribe, onReviewerUsageChanged: unsubscribe, onCopilotStateChanged: unsubscribe, onCodexUpdateChanged: unsubscribe,
        onMigrationProgress: unsubscribe,
        migrationStatus: async () => ({ recoveryIssues: [], recoveryJournals: [], backups: [], warnings: [], lastImport: null, busy: false, progress: null }),
        usageReport: async () => { throw new Error('Usage is unavailable in this fixture') },
        updateWorkspaceProfile: async (_id, name, _permission, _resume, launch, _otherCli, reviewerEntries, reviewerOverride) => {
          if (!name.trim()) throw new Error('Profile name is required')
          savedReviewerFields = { id: _id, entriesSent: reviewerEntries !== undefined, overrideSent: reviewerOverride !== undefined }
          if (delaySave) {
            delaySave = false
            await new Promise(resolve => { releaseSave = resolve })
            releaseSave = undefined
          }
          saved = launch
          return state
        },
        lastSavedLaunch: () => saved,
        lastSavedReviewerFields: () => savedReviewerFields,
        delayNextSave: () => { delaySave = true },
        isSavePending: () => Boolean(releaseSave),
        finishSave: () => releaseSave(),
      })
    `, 'utf8')
    const fixtureSettings = new BrowserWindow({ show: false, webPreferences: { preload: fixturePreload } })
    fixtureSettings.webContents.on('preload-error', (_event, _path, error) => console.error(error))
    const fixtureUi = async (code) => {
      const result = await fixtureSettings.webContents.executeJavaScript(`(() => {
        try { return { value: (${code}) } } catch (error) { return { error: String(error) } }
      })()`)
      if (result.error) throw new Error(`Settings fixture failed: ${result.error}\n${code}`)
      return result.value
    }
    await fixtureSettings.loadFile(resolve('dist/src/renderer/settings.html'))
    for (let attempt = 0; attempt < 100 && !await fixtureUi('Boolean(document.querySelector(\'option[value="auto"]\'))'); attempt++) await delay(50)
    assert.ok(await fixtureUi('document.querySelector(\'option[value="auto"]\') !== null'), 'fixed Auto catalog reached the built renderer')
    const reviewerSections = await fixtureUi(`[...document.querySelectorAll('.settings-card')].filter(card => card.querySelector('.other-cli-settings')).map(card => ({
      general: Boolean(card.querySelector('.reviewer-settings-general')),
      verification: Boolean(card.querySelector('${workspaceDepth}')),
      overrideSwitch: [...card.querySelectorAll('label.settings-row')].some(label => label.textContent.includes('Override the global reviewer list')),
      usesGlobal: card.textContent.includes('uses the global list'),
    }))`)
    assert.deepEqual(reviewerSections, [
      { general: false, verification: true, overrideSwitch: true, usesGlobal: true },
      { general: true, verification: false, overrideSwitch: false, usesGlobal: false },
    ], 'the General workspace says hidden reviewers start from project workspaces instead of offering a list')
    // Saving General's other settings sends no reviewer fields, so nothing hidden is checked or written for it.
    await fixtureUi(`[...[...document.querySelectorAll('.settings-card')].find(card => card.querySelector('.reviewer-settings-general')).querySelectorAll('button')].find(button => button.textContent.trim() === 'Save profile').click()`)
    for (let attempt = 0; attempt < 100 && (await fixtureUi('window.copilotDesktopSettings.lastSavedReviewerFields()'))?.id !== 'general-fixture'; attempt++) await delay(50)
    assert.deepEqual(await fixtureUi('window.copilotDesktopSettings.lastSavedReviewerFields()'), { id: 'general-fixture', entriesSent: false, overrideSent: false })
    await selectOption(`${copilotGrid} option[value="high"]`, fixtureUi)
    await selectOption(`${copilotGrid} option[value="--custom-model"]`, fixtureUi)
    const customInput = `${copilotGrid} input[maxlength="200"]`
    await fixtureUi(`document.querySelector(${JSON.stringify(customInput)}).focus()`)
    await setInput(customInput, 'auto', fixtureUi)
    await setInput(customInput, 'auto-deployment', fixtureUi)
    await fixtureUi(`document.querySelector(${JSON.stringify(customInput)}).blur()`)
    await clickButton('Save profile', fixtureUi)
    const customLaunch = await fixtureUi('window.copilotDesktopSettings.lastSavedLaunch()')
    assert.equal(customLaunch.model, 'auto-deployment')
    assert.equal(customLaunch.reasoningEffort, 'high', 'typing through Auto must preserve effort for the completed custom model')
    const nameInput = `${copilotGrid} input[maxlength="100"]`
    await setInput(nameInput, '', fixtureUi)
    await clickButton('Save profile', fixtureUi)
    assert.match(await fixtureUi('document.body.innerText'), /Profile name is required/)
    await setInput(nameInput, 'project', fixtureUi)
    await setInput(customInput, 'auto-deployment', fixtureUi)
    await clickButton('Save profile', fixtureUi)
    const retriedLaunch = await fixtureUi('window.copilotDesktopSettings.lastSavedLaunch()')
    assert.equal(retriedLaunch.model, 'auto-deployment')
    assert.equal(retriedLaunch.reasoningEffort, 'high', 'a rejected save must preserve effort for the retry')
    await fixtureUi(`document.querySelector(${JSON.stringify(customInput)}).focus()`)
    await setInput(customInput, 'auto', fixtureUi)
    await fixtureUi(`document.querySelector(${JSON.stringify(customInput)}).blur()`)
    assert.match(await fixtureUi('document.body.innerText'), /Copilot CLI. auto does not support high reasoning effort/)
    assert.ok(await fixtureUi(`[...document.querySelectorAll('button')].find(button => button.textContent === 'Save profile').disabled`))
    assert.deepEqual(await fixtureUi('window.copilotDesktopSettings.lastSavedLaunch()'), retriedLaunch)
    await setInput(customInput, 'auto-deployment', fixtureUi)
    await fixtureUi('window.copilotDesktopSettings.delayNextSave()')
    await clickButton('Save profile', fixtureUi)
    assert.ok(await fixtureUi('window.copilotDesktopSettings.isSavePending()'))
    const agentInput = 'input[placeholder="Default agent"]'
    await setInput(agentInput, 'draft-agent', fixtureUi)
    await fixtureUi('window.copilotDesktopSettings.finishSave()')
    for (let attempt = 0; attempt < 100 && !await fixtureUi(profileReady); attempt++) await delay(50)
    assert.ok(await fixtureUi(profileReady), 'delayed save completed')
    const autoLaunch = await fixtureUi('window.copilotDesktopSettings.lastSavedLaunch()')
    assert.equal(autoLaunch.model, 'auto-deployment')
    assert.equal(autoLaunch.reasoningEffort, 'high', 'correcting the model preserves the effort')
    assert.equal(await fixtureUi(`document.querySelector(${JSON.stringify(agentInput)}).value`), 'draft-agent', 'the concurrent agent edit stays in the draft')
    const displayedEffort = await fixtureUi(`[...document.querySelectorAll(${JSON.stringify(copilotGrid + ' label')})]
      .find(label => label.firstChild.textContent.trim() === 'Reasoning effort').querySelector('select').value`)
    assert.equal(displayedEffort, 'high', 'the saved effort is reflected despite the unrelated edit')
    await setInput(customInput, 'auto-deployment', fixtureUi)
    await fixtureUi(`[...document.querySelectorAll('label.settings-row')].find(label => label.textContent.includes('Override the global reviewer list')).querySelector('input').click()`)
    const reviewerList = '.settings-card .reviewer-settings-list'
    await selectOption(`${reviewerList} option[value="high"]`, fixtureUi)
    await setInput(customInput, 'auto', fixtureUi)
    assert.match(await fixtureUi(`document.querySelector('${reviewerList} [role=alert]').textContent`), /auto does not support high reasoning effort/)
    await setInput(customInput, 'auto-deployment', fixtureUi)
    assert.equal(await fixtureUi(`document.querySelector('${reviewerList} [role=alert]') === null`), true)
    await fixtureUi(`[...document.querySelectorAll('label.settings-row')].find(label => label.textContent.includes('Override the global reviewer list')).querySelector('input').click()`)
    await setInput(customInput, 'auto', fixtureUi)
    assert.match(await fixtureUi("document.querySelector('.settings-card .reviewer-settings-error').textContent"), /Desktop reviewer 1 \(Copilot CLI\). auto does not support high/)
    await setInput(customInput, 'auto-deployment', fixtureUi)
    assert.equal(await fixtureUi("document.querySelector('.settings-card .reviewer-settings-error') === null"), true)
    fixtureSettings.destroy()
    console.log('OK: custom model typing preserves effort and workspace model changes flag incompatible reviewer overrides')

    app.exit(0)
  }
}
