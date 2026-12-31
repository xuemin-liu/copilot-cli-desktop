// Real Electron, real git and the real Copilot CLI: saved sessions whose workspace or worktree folder is missing are not
// started anywhere else, and recover through Check again or a replacement folder (issue #392).
//
//   npm run build && node scripts/missing-folder-recovery-check.mjs [--out <folder to keep the run and its screenshots in>]
//
// Copilot runs in a private home against a local stand-in model, so it needs no sign-in and leaves the person's own
// sessions and settings alone. The app has its own userData and meeting port. The folder picker and confirmation boxes
// are answered in-process.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const option = (name, fallback) => { const index = process.argv.indexOf(`--${name}`); return index >= 0 ? process.argv[index + 1] : fallback }
const out = option('out', '')
const delay = (ms) => new Promise((done) => setTimeout(done, ms))
const remembered = 'Remember the word HERON. Reply with exactly: ok'
const question = 'What word did I ask you to remember? Reply with just that word.'
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const same = (left, right) => resolve(left).toLowerCase() === resolve(right).toLowerCase()

async function workspaceCwd(home, id) {
  const yaml = await readFile(join(home, 'session-state', id, 'workspace.yaml'), 'utf8').catch(() => '')
  return /^cwd:\s*(.+)$/m.exec(yaml)?.[1]?.trim().replace(/^['"]|['"]$/g, '') ?? null
}

/** The session's records as Copilot saved them. A resume is recorded only with the next message, so the check asks one. */
async function events(home, id) {
  const text = await readFile(join(home, 'session-state', id, 'events.jsonl'), 'utf8').catch(() => '')
  return text.split('\n').flatMap((line) => { try { return line ? [JSON.parse(line)] : [] } catch { return [] /* a partly written line */ } })
}
const resumes = async (home, id) => (await events(home, id)).filter((event) => event.type === 'session.resume')

if (!process.versions.electron) {
  // ---- setup, outside Electron: a real repository with two linked worktrees and one stored Copilot session ----------
  const { checkCli, checkEnvironment, closeCheckServer, listenForCheck, seedConversation } = await import('../dist/scripts/check-conversation.js')
  const { createCheckModelServer } = await import('./check-model-server.mjs')
  const run = out ? join(resolve(out), `run-${Date.now()}`) : await mkdtemp(join(await realpath(tmpdir()), 'missing-folder-'))
  const project = join(run, 'project')
  const worktrees = join(run, 'project.worktrees')
  await mkdir(project, { recursive: true })
  git(project, 'init', '-q', '-b', 'main')
  await writeFile(join(project, 'README.md'), '# fixture\n')
  git(project, 'add', '.')
  git(project, '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-q', '-m', 'fixture')
  git(project, 'worktree', 'add', '-q', '-b', 'a', join(worktrees, 'a'))
  git(project, 'worktree', 'add', '-q', '-b', 'b', join(worktrees, 'b'))
  // The stand-in knows the word only when the request carries the conversation from before the rename.
  // It also notes the folder Copilot says it works in: Copilot's own resume record no longer names one.
  const askedFrom = []
  const modelServer = createCheckModelServer({ reply: (request) => {
    const texts = (request.messages ?? []).map((message) => JSON.stringify(message.content ?? ''))
    const asked = texts.findLastIndex((text) => text.includes(question))
    if (asked < 0) return { role: 'assistant', content: 'ok' }
    askedFrom.push(...texts.flatMap((text) => text.split('Current working directory: ').slice(1).map((rest) => JSON.parse('"' + rest.split(String.raw`\n`)[0] + '"'))))
    return { role: 'assistant', content: texts.slice(0, asked).some((text) => text.includes(remembered)) ? 'HERON' : 'unknown' }
  } })
  const base = await checkEnvironment(join(run, 'private'), await listenForCheck(modelServer), 'ui-check-model')
  const home = base.COPILOT_HOME
  const sessionId = randomUUID()
  await seedConversation(await checkCli(base), base, project, sessionId, remembered, 'ok')
  assert.ok(same(await workspaceCwd(home, sessionId), project), 'Copilot recorded the project folder')
  // The workspace is renamed outside the app before it starts.
  await rename(project, join(run, 'project-renamed'))
  const env = { ...base, MISSING_FOLDER_RUN: run, MISSING_FOLDER_SESSION: sessionId, COPILOT_DESKTOP_MEETING_MCP_PORT: '47977' }
  const renamed = join(run, 'project-renamed')
  try {
    for (const phase of ['repair', 'restart']) {
      const before = (await resumes(home, sessionId)).length
      askedFrom.length = 0
      const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url), phase], { env, stdio: 'inherit', windowsHide: true })
      const timer = setTimeout(() => child.kill(), 600_000)
      try { assert.equal(await new Promise((done, fail) => { child.once('error', fail); child.once('exit', done) }), 0, `phase ${phase}`) }
      finally { clearTimeout(timer) }
      // Read once Copilot has stopped and let go of its files.
      assert.ok((await resumes(home, sessionId)).length > before, `${phase}: Copilot recorded a new resume`)
      assert.ok(askedFrom.length > 0 && askedFrom.every((folder) => same(folder, renamed)), `${phase}: Copilot works in the new folder: ${askedFrom}`)
    }
    // Copilot 1.0.129 leaves the first folder in workspace.yaml after a resume elsewhere, so that file is not checked.
    console.log(`Copilot's workspace.yaml names ${await workspaceCwd(home, sessionId)}`)
  } finally {
    await closeCheckServer(modelServer)
    // The unpacked CLI in the private home takes 300 MB. Copilot's own records are beside it and stay with the screenshots.
    await rm(join(run, 'private', 'home'), { recursive: true, force: true, maxRetries: 5 }).catch((error) => console.error(`Left behind: ${error.message}`))
  }
  if (!out) await rm(run, { recursive: true, force: true, maxRetries: 5 })
  console.log(`PASS: missing workspace and worktree folders recover in the real app${out ? ` (${run})` : ''}`)
} else {
  const { app, BrowserWindow, dialog } = await import('electron')
  const phase = process.argv.at(-1)
  const run = process.env.MISSING_FOLDER_RUN
  const sessionId = process.env.MISSING_FOLDER_SESSION
  const project = join(run, 'project')
  const renamed = join(run, 'project-renamed')
  const worktreeA = join(run, 'project.worktrees', 'a')
  const worktreeB = join(run, 'project.worktrees', 'b')
  const userData = join(run, 'userdata')
  app.setPath('userData', userData)
  // The person's answers: the folder they pick (null cancels the picker) and the confirmation button they press.
  let picked = null
  let confirm = 0
  const asked = []
  dialog.showOpenDialog = async () => (picked ? { canceled: false, filePaths: [picked] } : { canceled: true, filePaths: [] })
  dialog.showMessageBox = async (...args) => { const options = args.at(-1); asked.push(options); return { response: confirm, checkboxChecked: false } }
  // Quit as a person does, also after a failure: app.exit alone leaves the Copilot sessions running.
  void main().catch((error) => { console.error(error); app.once('will-quit', () => app.exit(1)) }).finally(() => app.quit())

  async function main() {
    if (phase === 'repair') {
      await mkdir(userData, { recursive: true })
      const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
      const profile = createWorkspaceProfile(project)
      profile.tabs = [
        { title: 'Worktree A', lastSessionId: null, launchWorktree: false, launchWorktreePath: worktreeA },
        { title: 'Worktree B', lastSessionId: null, launchWorktree: false, launchWorktreePath: worktreeB },
        { title: 'Root', lastSessionId: sessionId, launchWorktree: false, active: true },
      ]
      await writeDesktopConfig(join(userData, 'desktop.json'), { ...DEFAULT_DESKTOP_CONFIG, profiles: [profile], activeProfileId: profile.id,
        closeBehavior: 'quit', trayEnabled: false, notifications: false, automaticUpdateChecks: false })
    }
    await import('../dist/src/main/main.js')
    await app.whenReady()
    let win
    for (let index = 0; index < 600 && !win; index++) { win = BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith('index.html')); if (!win) await delay(100) }
    assert.ok(win, 'the main window opened')
    win.setContentSize(1400, 900)
    win.show()
    const ui = (code) => win.webContents.executeJavaScript(code)
    const state = () => ui('window.copilotDesktop.getState()')
    const tabNamed = async (title) => (await state()).tabs.find((tab) => tab.title === title)
    const until = async (check, label, ms = 60_000) => {
      const end = Date.now() + ms
      while (Date.now() < end) { if (await check()) return; await delay(250) }
      throw new Error(`Timed out: ${label}`)
    }
    const call = (code) => ui(`${code}.then(() => 'ok', (error) => String(error && error.message || error))`)
    const shot = async (name) => { await delay(400); await writeFile(join(run, `${name}.png`), (await win.webContents.capturePage()).toPNG()) }
    // Copilot asks whether it may work in a folder it has not seen. Enter is pressed only while "1. Yes" (this session only)
    // is selected, never "remember this folder". Done once the session runs in `folder` with no question showing.
    const answerTrust = async (title, folder) => {
      const end = Date.now() + 120_000
      let quietSince = null
      while (Date.now() < end) {
        const tab = await tabNamed(title)
        const text = await ui('[...document.querySelectorAll(".session-pane-visible .xterm-rows")].map((rows) => rows.innerText).join("\\n")')
        if (/Do you trust the files in this folder/i.test(text)) {
          quietSince = null
          if (/❯\s*1\.\s*Yes\s*(│|$)/m.test(text)) { await ui(`window.copilotDesktop.writeTab(${JSON.stringify(tab.id)}, "\\r")`); await delay(2000) }
        } else if (tab?.processId) {
          quietSince ??= Date.now()
          if (Date.now() - quietSince > 10_000) return
        }
        await delay(500)
      }
      throw new Error(`Timed out: ${title} runs with no question showing: ${JSON.stringify(await tabNamed(title))}`)
    }

    // The conversation is the same one: asked in the app's own terminal, it still knows the word from before the rename.
    const recall = async (title) => {
      const answers = async () => (await events(process.env.COPILOT_HOME, sessionId)).filter((event) => event.type === 'assistant.message' && event.data?.content === 'HERON').length
      const before = await answers()
      const { id } = await tabNamed(title)
      await ui(`window.copilotDesktop.writeTab(${JSON.stringify(id)}, ${JSON.stringify(question)})`)
      await delay(1000)
      await ui(`window.copilotDesktop.writeTab(${JSON.stringify(id)}, "\\r")`)
      await until(async () => await answers() > before, `${title} answers from the conversation before the rename`)
        .catch(async (error) => {
          console.error(await ui('[...document.querySelectorAll(".session-pane-visible .xterm-rows")].map((rows) => rows.innerText).join("\\n")'))
          await shot('no-answer')
          throw error
        })
    }

    if (phase === 'repair') {
      // ---- 1. The renamed workspace: nothing starts anywhere; the shown tab says why --------------------------------
      await until(async () => (await tabNamed('Root'))?.folderMissing?.kind === 'workspace', 'Root reports its missing workspace folder')
      let root = await tabNamed('Root')
      assert.equal(root.status, 'dormant')
      assert.equal(root.processId, null)
      assert.ok((await state()).tabs.every((tab) => tab.processId === null), 'no session started anywhere else')
      await until(() => ui('[...document.querySelectorAll(".session-stopped-heading")].some((node) => /workspace folder is missing/.test(node.textContent))'), 'the notice shows')
      assert.ok(await ui('[...document.querySelectorAll(".session-stopped-actions button")].some((button) => button.textContent === "Choose replacement folder…")'))
      await shot('1-workspace-missing')

      // ---- 4. An invalid folder and a cancelled picker change nothing ------------------------------------------------
      const profileBefore = (await state()).profiles[0]
      picked = join(run, 'nowhere')
      assert.match(await call(`window.copilotDesktop.chooseTabFolder(${JSON.stringify(root.id)})`), /not a folder that exists/)
      picked = null
      assert.equal(await call(`window.copilotDesktop.chooseTabFolder(${JSON.stringify(root.id)})`), 'ok')
      picked = renamed
      confirm = 1
      assert.equal(await call(`window.copilotDesktop.chooseTabFolder(${JSON.stringify(root.id)})`), 'ok')
      assert.deepEqual((await state()).profiles[0].path, profileBefore.path, 'invalid, cancelled and declined choices keep the binding')
      assert.equal((await tabNamed('Root')).processId, null)

      // ---- 1. Recover through the picker: the workspace keeps its id and the session moves to the new folder ----------
      confirm = 0
      asked.length = 0
      await ui(`[...document.querySelectorAll(".session-stopped-actions button")].find((button) => button.textContent === "Choose replacement folder…").click()`)
      await until(async () => (await tabNamed('Root'))?.processId, 'Root starts in the new folder')
      assert.match(asked[0]?.detail ?? '', /all 3 saved sessions of this workspace/)
      const repaired = (await state()).profiles[0]
      assert.equal(repaired.id, profileBefore.id, 'the workspace keeps its id')
      assert.ok(same(repaired.path, renamed), repaired.path)
      await answerTrust('Root', renamed)
      // The folder it resumed in is read from this question's model request, and the new resume record once the app has quit.
      await recall('Root')
      const view = await ui(`window.copilotDesktop.gitOpen(${JSON.stringify(repaired.id)})`)
      assert.ok(view.repos.some((repo) => same(repo.folder, renamed)), `the Git panel reads the new checkout: ${view.repos.map((repo) => repo.folder).join(', ')}`)
      await shot('2-workspace-repaired')

      // ---- 1. A worktree that stayed where it was: git worktree repair, then Check again ------------------------------
      const a = await tabNamed('Worktree A')
      assert.match(await call(`window.copilotDesktop.restartTab(${JSON.stringify(a.id)})`), /cannot be used as a worktree of this project/)
      assert.equal((await tabNamed('Worktree A')).folderMissing?.reason, 'unusable')
      await ui(`window.copilotDesktop.activateTab(${JSON.stringify(a.id)})`)
      await shot('3-worktree-unusable')
      git(renamed, 'worktree', 'repair', worktreeA, worktreeB)
      assert.equal(await call(`window.copilotDesktop.restartTab(${JSON.stringify(a.id)})`), 'ok')
      await until(async () => (await tabNamed('Worktree A'))?.processId, 'Worktree A starts in its own worktree')
      assert.ok(same((await tabNamed('Worktree A')).launchWorktreePath, worktreeA), 'its binding is kept')

      // ---- 3. One linked worktree is deleted: cancelling keeps everything; a repair changes only that session ---------
      await rm(worktreeB, { recursive: true, force: true })
      const b = await tabNamed('Worktree B')
      assert.match(await call(`window.copilotDesktop.restartTab(${JSON.stringify(b.id)})`), /no longer exists/)
      assert.equal((await tabNamed('Worktree B')).folderMissing?.reason, 'missing')
      picked = renamed
      confirm = 1
      assert.equal(await call(`window.copilotDesktop.chooseTabFolder(${JSON.stringify(b.id)})`), 'ok')
      assert.ok(same((await tabNamed('Worktree B')).launchWorktreePath, worktreeB), 'a cancelled repair keeps the binding')
      confirm = 0
      asked.length = 0
      assert.equal(await call(`window.copilotDesktop.chooseTabFolder(${JSON.stringify(b.id)})`), 'ok')
      assert.match(asked[0]?.detail ?? '', /for this session only/)
      await until(async () => (await tabNamed('Worktree B'))?.processId, 'Worktree B starts in the project folder, as chosen')
      const after = await state()
      assert.equal(after.tabs.find((tab) => tab.title === 'Worktree B').launchWorktreePath, undefined)
      assert.ok(same(after.tabs.find((tab) => tab.title === 'Worktree A').launchWorktreePath, worktreeA), 'the sibling worktree session is untouched')
      assert.ok(same(after.profiles[0].path, renamed), 'the workspace root is untouched')
      assert.ok(existsSync(worktreeA) && (await stat(join(renamed, '.git'))).isDirectory(), 'no folders were moved or removed')
      await ui(`window.copilotDesktop.activateTab(${JSON.stringify(root.id)})`)
      await delay(1500)
    } else {
      // ---- After another restart: the repaired session, its id and its workspace id are still there -------------------
      await until(async () => (await tabNamed('Root'))?.processId, 'Root resumes after the restart')
      const saved = JSON.parse(await readFile(join(userData, 'desktop.json'), 'utf8'))
      assert.ok(same(saved.profiles[0].path, renamed))
      const root = await tabNamed('Root')
      assert.equal(root.lastSessionId, sessionId, 'the Desktop session keeps its identity')
      assert.equal(root.folderMissing, undefined)
      await answerTrust('Root', renamed)
      await recall('Root')
      await shot('4-after-restart')
    }
  }
}
