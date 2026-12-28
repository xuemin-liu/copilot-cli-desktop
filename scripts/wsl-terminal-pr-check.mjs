// Opt in after building with corepack pnpm links:check --wsl-pr Ubuntu <owner/repo> <open-pr-number> <head-branch>.
// Uses a disposable Linux repository. The authenticated distribution makes only the picker's read-only queries.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { setTimeout as delay } from 'node:timers/promises'
import { WslClient } from '../dist/src/main/wsl-client.js'
import { listWslDistributions, wslLaunch } from '../dist/src/main/wsl-process.js'
import { parseTerminalPullUrl } from '../dist/src/main/terminal-pr-preview-types.js'
import { checkedPullList, checkedPullPreview } from '../dist/src/main/terminal-pr-preview.js'

// Executed by native Linux Node. Only the test owns this folder and its two checkouts.
function fixture() {
  const fs = require('node:fs')
  const { execFileSync } = require('node:child_process')
  const [, action, repo, branch, folder] = process.argv
  const base = action === 'create' ? fs.mkdtempSync('/tmp/desktop-pr-picker-') : folder
  if (!/^\/tmp\/desktop-pr-picker-[a-zA-Z0-9]{6}$/.test(base) || fs.realpathSync(base) !== base) throw new Error('Invalid test directory')
  if (action === 'cleanup') return fs.rmSync(base, { recursive: true })
  const root = base + '/repo'
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8',
    env: { PATH: process.env.PATH, HOME: base, GIT_CONFIG_NOSYSTEM: '1' } })
  try {
    fs.mkdirSync(root)
    fs.mkdirSync(base + '/signed-out')
    git('init', '-q', '-b', 'preview-fixture')
    git('-c', 'user.name=Test', '-c', 'user.email=preview@example.invalid', 'commit', '--allow-empty', '-qm', 'init')
    git('remote', 'add', 'origin', 'https://github.com/' + repo + '.git')
    git('worktree', 'add', '-q', '-b', branch, base + '/linked')
    process.stdout.write(base)
  } catch (error) {
    fs.rmSync(base, { recursive: true })
    throw error
  }
}

export async function checkWslPullPicker({ window, ipcMain, ui }, name, repo, number, branch) {
  const target = parseTerminalPullUrl(`https://github.com/${repo}/pull/${number}`)
  assert.ok(target && branch && /^[\w][\w./-]*$/.test(branch) && branch !== 'preview-fixture', 'Pass an open same-repository PR and branch')
  const repository = (target.owner + '/' + target.repository).toLowerCase()
  const distro = (await listWslDistributions()).find(item => item.name === name)
  assert.ok(distro, 'Choose an installed WSL distribution')
  const linux = (...args) => {
    const launch = wslLaunch({ ...distro, root: '/' }, 'node', ['-e', '(' + fixture.toString() + ')()', ...args])
    return execFileSync(launch.file, launch.args, { cwd: launch.cwd, env: launch.env, encoding: 'utf8', timeout: 30_000, windowsHide: true })
  }
  const base = linux('create', repository, branch)
  class SignedOutClient extends WslClient {
    workerLaunch(bytes) {
      const launch = super.workerLaunch(bytes)
      const index = launch.args.indexOf('--exec')
      assert.ok(index >= 0)
      launch.args.splice(index + 1, 0, '/usr/bin/env', '-u', 'GH_TOKEN', '-u', 'GITHUB_TOKEN', 'GH_CONFIG_DIR=' + base + '/signed-out')
      return launch
    }
  }
  const project = new WslClient('1111222233334444', { ...distro, root: base + '/repo' })
  const linked = new WslClient('1111222233334444', { ...distro, root: base + '/linked' })
  const signedOut = new SignedOutClient('1111222233334444', project.target)
  let client = project
  let list, detail, cancellation
  const until = async (test, label) => {
    const end = Date.now() + 55_000
    do {
      if (await test()) return
      await delay(50)
    } while (Date.now() < end)
    throw new Error('Timed out waiting for ' + label)
  }
  const close = async () => {
    await ui('document.querySelector(".terminal-pull-dialog .input-dialog-actions button:last-child").click()')
    await until(() => ui('!document.querySelector(".terminal-pull-dialog")'), 'picker close')
  }
  const open = async () => {
    list = undefined
    await ui('document.querySelector(".terminal-pull-action").click()')
    await until(() => !!list, 'Linux lookup')
  }
  try {
    for (const channel of ['terminal-pr-list', 'terminal-pr-preview', 'cancel-terminal-pr-preview']) ipcMain.removeHandler('desktop:' + channel)
    ipcMain.handle('desktop:terminal-pr-list', (_event, _tab, key, page) => {
      list = client.call({ op: 'terminal-pr-list', key, page }).then(result => checkedPullList(result, page))
      return list
    })
    ipcMain.handle('desktop:terminal-pr-preview', async (_event, _tab, key, value) => {
      assert.equal(value, target.url.toLowerCase())
      const expectedOrigin = await client.call({ op: 'terminal-pr-origin', key })
      assert.equal(expectedOrigin, repository)
      detail = client.call({ op: 'terminal-pr-detail', key, url: value, expectedOrigin }).then(checkedPullPreview)
      return detail
    })
    ipcMain.handle('desktop:cancel-terminal-pr-preview', (_event, _tab, key) => {
      cancellation = client.call({ op: 'terminal-pr-cancel', key })
      return cancellation
    })
    await ui(`window.showWorkspace({ title: 'Linux PR preview', popout: true, wslDistro: ${JSON.stringify(name)} })`)
    await until(() => ui('document.querySelector(".session-pane-title").innerText === "Linux PR preview"'), 'WSL fixture')
    const trees = await project.call({ op: 'worktrees', path: linked.target.root })
    assert.ok(trees.some(tree => tree.path === linked.target.root), 'Linux confirmed the linked checkout')
    for (client of [project, linked]) {
      await open()
      const result = await list
      assert.equal(result.kind, 'ready', 'check gh auth status in the distribution')
      assert.deepEqual(result.workspace, { repository, branch: client === project ? 'preview-fixture' : branch })
      const selected = result.pulls.find(pull => pull.number === target.number)
      assert.ok(selected, 'the test PR must be open and on the first page')
      assert.equal(selected.matchesBranch, client === linked)
      await until(() => ui(`Array.from(document.querySelectorAll('.terminal-pull-options button strong')).some(n => n.textContent === '#${target.number}')`), 'open PR in the picker')
      assert.equal(await ui('!!document.querySelector(".terminal-pull-match")'), client === linked)
      detail = undefined
      await ui(`Array.from(document.querySelectorAll('.terminal-pull-options button strong')).find(n => n.textContent === '#${target.number}').closest('button').click()`)
      await until(() => !!detail, 'Linux PR details')
      const preview = await detail
      assert.equal(preview.kind, 'ready')
      assert.equal(preview.title, selected.title)
      await until(() => ui(`document.querySelector('.terminal-pull-details code')?.textContent === '${preview.head}'`), 'head SHA in dialog')
      await close()
      console.log('PASS:', name, result.workspace.branch, 'PR', target.number, preview.state, preview.head, preview.checks)
    }
    await open()
    await close()
    await until(() => !!cancellation, 'cancel request')
    assert.equal(await cancellation, null)
    assert.equal((await list).kind, 'cancelled')
    client = signedOut
    await open()
    assert.equal((await list).kind, 'signed-out')
    await until(() => ui(`document.querySelector('.terminal-pull-dialog').innerText.includes(${JSON.stringify('gh auth login in ' + name)})`), 'WSL sign-in guidance')
    await close()
    console.log('PASS:', name, 'cancelled a live lookup and verified an isolated signed-out Linux gh')
  } finally {
    for (const worker of [project, linked, signedOut]) worker.close()
    linux('cleanup', repository, branch, base)
  }
}
