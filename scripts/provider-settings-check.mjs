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
  await mkdir(artifacts, { recursive: true })
  await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: false }))
  await build({
    stdin: {
      contents: `
        import { createRoot } from 'react-dom/client';
        import { useState } from 'react';
        import { ProviderSettings, TieredReviewEditor, WorkspaceProfileEditor } from './src/renderer/components/SettingsApp';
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
        window.fixture = { submitted: [], tieredSubmitted: [], profileSubmitted: [], notices: [], errors: [], pending: null };
        window.copilotDesktopSettings = {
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
        };
        window.addEventListener('error', event => window.fixture.errors.push(event.message));
        window.addEventListener('unhandledrejection', event => window.fixture.errors.push(String(event.reason)));
        function Fixture() {
          const [provider, setProvider] = useState(initial);
          const [tick, setTick] = useState(0);
          const [snap, setSnap] = useState(initialSnapshot);
          window.setProvider = setProvider;
          window.bumpTick = () => setTick(n => n + 1);
          window.setSnap = setSnap;
          const onSave = (operation, success, failure) => operation.then(
            next => { if (next?.provider) setProvider(next.provider); window.fixture.notices.push({ kind: 'success', text: success }); },
            error => { window.fixture.notices.push({ kind: 'error', text: failure + ': ' + (error?.message ?? String(error)) }); },
          );
          const p = snap.profiles[0];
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

      // 7. TieredReviewEditor blocks Save when scoped workspace is removed (never falls back to global null).
      await setField('#tiered-host select', 'p1')
      await ui(`(() => {
        const selects = document.querySelectorAll('#tiered-host select');
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, 'value').set.call(selects[1], 'lite');
        selects[1].dispatchEvent(new Event('change', { bubbles: true }));
      })()`)
      await ui(`window.setSnap(prev => ({ ...prev, profiles: [] }))`)
      await until(`document.querySelector('#tiered-host [role="alert"]')?.textContent?.includes('removed')`, 'removed-workspace banner shown in TieredReviewEditor')
      const tieredSaveDisabled = await ui(`[...document.querySelectorAll('#tiered-host button')].find(b => b.textContent === 'Save PR review settings')?.disabled`)
      assert.equal(tieredSaveDisabled, true, 'TieredReviewEditor disables Save when scoped workspace was removed')
      assert.equal(await ui(`window.fixture.tieredSubmitted.length`), 0)
      checks.push('TieredReviewEditor blocks Save when scoped workspace is removed')

      // 8. WorkspaceProfileEditor clean name syncs on external update, and dirty draft flags conflict + disables Save.
      await ui(`window.setSnap(prev => ({ ...prev, profiles: [{ id: 'p1', name: 'Alpha', path: 'C:\\\\Alpha', permissionPreset: 'default', defaultResumeMode: 'auto-resume', launch: prev.workspaceDefaults.launch, useDesktopDefaults: true, overriddenFields: [], tabs: [] }] }))`)
      await until(`document.querySelector('#profile-host input[type=text]')?.value === 'Alpha'`, 'WorkspaceProfileEditor mounted')
      await ui(`window.setSnap(prev => ({ ...prev, profiles: [{ ...prev.profiles[0], name: 'Alpha External' }] }))`)
      await until(`document.querySelector('#profile-host input[type=text]')?.value === 'Alpha External'`, 'clean WorkspaceProfileEditor follows external rename')
      await setField('#profile-host input[type=text]', 'Alpha Local Draft')
      await ui(`window.setSnap(prev => ({ ...prev, profiles: [{ ...prev.profiles[0], name: 'Alpha Concurrent' }] }))`)
      await until(`document.querySelector('#profile-host [role="alert"]')?.textContent?.includes('changed elsewhere')`, 'WorkspaceProfileEditor shows conflict banner')
      assert.equal(await ui(`[...document.querySelectorAll('#profile-host button')].find(b => b.textContent === 'Save profile')?.disabled`), true, 'Save profile disabled on conflict')
      await ui(`[...document.querySelectorAll('#profile-host button')].find(b => b.textContent === 'Reload latest').click()`)
      await until(`document.querySelector('#profile-host input[type=text]')?.value === 'Alpha Concurrent'`, 'Reload latest restores live profile name')
      checks.push('WorkspaceProfileEditor syncs clean props and guards dirty drafts on external updates')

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
