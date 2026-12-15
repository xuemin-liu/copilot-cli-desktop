// Production Electron + live CLI: a refused certificate warns in the project Browser tab's page area, and Proceed loads the page.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createServer } from 'node:https'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { app, BrowserWindow } from 'electron'
import { ui } from './check-helpers.mjs'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
async function until(action, label) {
  const deadline = Date.now() + 40_000
  while (Date.now() < deadline) { const result = await action(); if (result) { console.log(`[browser-certificate] ${label}`); return result }; await delay(100) }
  throw new Error(`Timed out: ${label}`)
}
export async function runBrowserCertificateCheck() {
  await app.whenReady()
  const artifacts = process.env.DESKTOP_UI_CHECK_ARTIFACTS
  await mkdir(artifacts, { recursive: true })
  const key = join(artifacts, 'site.key')
  const cert = join(artifacts, 'site.crt')
  await promisify(execFile)('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '30',
    '-subj', '/CN=site.invalid', '-addext', 'subjectAltName=DNS:site.invalid'], { windowsHide: true })
  const requests = []
  const site = createServer({ key: await readFile(key), cert: await readFile(cert) }, (request, response) => {
    requests.push(request.url)
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end('<!doctype html><title>Certificate page</title><h1>certificate-page</h1>')
  })
  await new Promise(resolve => site.listen(0, '127.0.0.1', resolve))
  const siteUrl = `https://127.0.0.1:${site.address().port}/`
  const main = await until(() => BrowserWindow.getAllWindows().find(window => window.webContents.getURL().endsWith('/index.html')), 'main window')
  const state = (window = main) => ui(window, 'window.copilotDesktop.getState()')
  const screenshot = async (window, name) => writeFile(join(artifacts, `${name}.png`), (await window.webContents.capturePage()).toPNG())
  const click = (window, selector) => ui(window, `setTimeout(() => document.querySelector(${JSON.stringify(selector)}).click(), 50); true`)
  try {
    await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: false }))
    const source = await until(async () => (await state()).tabs.find(tab => tab.status === 'running' && tab.activity === 'idle'), 'session idle')
    // The session's Browser button opens a project Browser tab beside the terminal.
    await click(main, '.session-pane-visible .session-browser-toggle')
    const panel = '.workspace-tools:not([hidden])'
    await until(() => ui(main, `document.querySelector('${panel} .browser-panel') !== null`), 'browser beside terminal')
    const tools = () => ui(main, 'window.copilotDesktop.toolsState()')
    const tab = await until(async () => (await tools()).projects.find(project => project.profileId === source.workspaceProfileId)?.tabs.find(tab => tab.kind === 'browser' && tab.resource), 'browser tab')
    const id = JSON.stringify(tab.resource)

    // Through the real IPC: the refused certificate answers with a warning, not a failed address.
    const answered = await ui(main, `window.copilotDesktop.browserNavigate(${id}, ${JSON.stringify(siteUrl)})`)
    assert.equal(answered.certificateWarning?.error, 'ERR_CERT_AUTHORITY_INVALID')
    assert.equal(answered.url, siteUrl)
    assert.deepEqual(requests, [], 'a refused certificate sends no request')
    await until(() => ui(main, `document.querySelector('${panel} .browser-viewport .browser-certificate') !== null`), 'warning in the page area')
    assert.equal(await ui(main, `document.querySelector('${panel} .browser-error')`), null)
    assert.ok(!main.contentView.children.some(child => child.webContents?.getURL() === siteUrl && child.getVisible()), 'the page is hidden behind the warning')
    await screenshot(main, '01-warning')

    await click(main, `${panel} .browser-certificate summary`)
    await until(() => ui(main, `document.querySelector('${panel} .browser-certificate details').open`), 'Advanced open')
    await delay(300)
    await screenshot(main, '02-advanced')
    await click(main, `${panel} .browser-certificate-proceed`)
    await until(() => requests.includes('/'), 'Proceed reaches the site')
    await until(() => ui(main, `document.querySelector('${panel} .browser-certificate') === null && document.querySelector('${panel} .browser-not-secure')?.checkVisibility()`), 'page shown as not secure')
    const view = await until(() => main.contentView.children.find(child => child.webContents?.getURL() === siteUrl && child.getVisible()), 'page visible in the panel')
    await until(() => view.webContents.getTitle() === 'Certificate page', 'page loaded')
    assert.equal((await ui(main, `window.copilotDesktop.browserState(${id})`)).error, null)
    await screenshot(main, '03-proceeded')

    await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: true, sourceSessionId: source.lastSessionId, checks: ['warning through real IPC', 'page hidden', 'Proceed loads the page', 'not secure indicator'] }, null, 2))
    console.log('[browser-certificate] PASS: the warning is answered in the page area and Proceed loads the page')
  } catch (error) {
    for (const [index, window] of BrowserWindow.getAllWindows().entries()) await screenshot(window, `failure-${index}`).catch(() => {})
    throw error
  } finally { site.close(); app.quit() }
}
