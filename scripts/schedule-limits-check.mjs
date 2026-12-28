// Exercise native form validation in Chromium. Run with node scripts/schedule-limits-check.mjs.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

if (!process.versions.electron) {
  const { build } = await import('esbuild')
  const dir = await mkdtemp(join(tmpdir(), 'schedule-limits-'))
  try {
    await build({
      stdin: { resolveDir: process.cwd(), loader: 'tsx', contents: `
        import { createRoot } from 'react-dom/client'
        import { flushSync } from 'react-dom'
        import { ScheduleForm } from './src/renderer/components/KeepGoingBar'
        import { ScheduleLimitSettings } from './src/renderer/components/SettingsApp'
        import { DEFAULT_SCHEDULE_LIMITS } from './src/main/schedule-limits'
        const root = createRoot(document.querySelector('main'))
        window.sent = []
        window.copilotDesktop = { async createSchedule(tab, input) { window.sent.push(input) } }
        window.copilotDesktopSettings = { async updatePreferences(patch) { window.sent.push(patch); return patch } }
        window.settings = () => flushSync(() => root.render(
          <ScheduleLimitSettings limits={DEFAULT_SCHEDULE_LIMITS} save={async operation => { await operation }} />))
        window.form = minutes => {
          const edit = minutes && { id: 's', revision: 'r', text: 'Check CI', kind: 'every',
            nextAt: Date.now() + 600000, everyMs: minutes * 60000, lateGraceMinutes: 2, end: { kind: 'none' }, sent: 0 }
          const limits = { ...DEFAULT_SCHEDULE_LIMITS, minEveryMinutes: 10, maxEveryMinutes: 20, lateGraceMinutes: 8 }
          flushSync(() => root.render(<ScheduleForm key={minutes} tabId="t" edit={edit} limits={limits}
            now={Date.now()} onDone={() => {}} onError={message => { if (message) throw Error(message) }} />))
        }
        window.change = (field, value) => {
          Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), 'value').set.call(field, value)
          field.dispatchEvent(new Event(field.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
        }
      ` },
      bundle: true, jsx: 'automatic', outfile: join(dir, 'fixture.js'),
    })
    await writeFile(join(dir, 'index.html'), '<!doctype html><meta charset="utf-8"><main></main><script src="fixture.js"></script>')
    const env = { ...process.env }
    delete env.ELECTRON_RUN_AS_NODE
    const result = spawnSync((await import('electron')).default, [fileURLToPath(import.meta.url), dir],
      { env, stdio: 'inherit', windowsHide: true, timeout: 60_000 })
    assert.equal(result.status, 0, result.error?.message)
  } finally { await rm(dir, { recursive: true, force: true, maxRetries: 4 }) }
} else {
  const { app, BrowserWindow } = await import('electron')
  const dir = process.argv.at(-1)
  app.setPath('userData', dir)
  app.whenReady().then(async () => {
    const win = new BrowserWindow({ show: false })
    await win.loadFile(join(dir, 'index.html'))
    const ui = code => win.webContents.executeJavaScript(code)
    for (const minutes of [5, 120]) {
      await ui(`window.form(${minutes}); change(document.querySelector('textarea'), 'Updated')`)
      await ui('document.querySelector("form").requestSubmit()')
      const saved = await ui('sent.pop()')
      assert.equal(saved.text, 'Updated')
      assert.equal(saved.everyMinutes, minutes)
    }
    await ui('window.form(null); change(document.querySelector("select"), "every")')
    assert.equal(await ui('document.querySelector("input").valueAsNumber'), 20)
    await ui('change(document.querySelector("input"), 21)')
    assert.equal(await ui('document.querySelector("input").checkValidity()'), false)
    await ui('settings(); change(document.querySelectorAll("input")[0], 3)')
    assert.ok(await ui('document.querySelector("button").disabled'))
    await ui('change(document.querySelectorAll("input")[1], 2)')
    await ui('document.querySelector("button").click()')
    const saved = await ui('sent.pop().scheduleLimits')
    assert.equal(saved.maxActive, 3)
    assert.equal(saved.maxPerSession, 2)
    await ui('document.querySelectorAll("button")[1].click()')
    assert.deepEqual(await ui('sent.pop().scheduleLimits'), { ...saved, maxActive: 50, maxPerSession: 10 })
    console.log('Schedule limits form checks passed')
    win.destroy()
    app.exit(0)
  }).catch(error => { console.error(error); app.exit(1) })
}
