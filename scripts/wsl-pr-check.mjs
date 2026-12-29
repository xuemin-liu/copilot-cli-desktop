// This forge runs in the disposable distribution home alongside Linux Git.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { wslLaunch } from '../dist/src/main/wsl-process.js'

function linuxServer() {
  const { createServer } = require('node:http')
  const fs = require('node:fs')
  const root = process.argv[1]
  const notes = []
  let published = false
  const repo = { id: 42, full_name: 'org/repo' }
  const user = { id: 7, login: 'tester' }
  const server = createServer(async (req, res) => {
    const [base, first, fixed, delivery] = fs.readFileSync(root + '/../refs', 'utf8').trim().split(' ')
    const path = req.url.split('?')[0]
    const reply = value => res.end(JSON.stringify(value))
    // Desktop checks both the named branch API and Git. The delivery branch
    // must stay absent through before-push, until the host presents PR 13.
    if (path.endsWith('/pulls/13')) published = true
    const review = fs.existsSync(root + '/found') ? fixed : first
    const live = new Map([['main', base], ['feat/review', review]])
    if (published) live.set('feat/task', delivery)
    if (path.endsWith('/info/refs')) return res.end([...live].map(([name, sha]) => sha + '\trefs/heads/' + name + '\n').join(''))
    for (const [name, id] of live) {
      if (path.endsWith('/branches/' + encodeURIComponent(name))) return reply({ name, commit: { id } })
    }
    if (path.endsWith('/HEAD')) return res.end('ref: refs/heads/main\n')
    if (path === '/api/v1/version') return reply({ version: '1.22.0' })
    if (path === '/swagger.v1.json') return reply({ info: { title: 'Gitea API' } })
    if (path === '/api/v1/user') return reply(req.headers.authorization ? user : {})
    const number = path.includes('/12') ? 12 : 13
    if (path.endsWith('/reviews')) return reply([])
    if (path.endsWith('/comments')) {
      if (req.method !== 'POST') return reply(notes.filter(n => n.number === number))
      let content = ''
      for await (const chunk of req) content += chunk
      const item = { number, id: 100 + notes.length, user, body: JSON.parse(content).body, created_at: new Date().toISOString() }
      notes.push(item)
      fs.writeFileSync(root + '/../notes', JSON.stringify(notes))
      return reply(item)
    }
    const sha = number === 13 ? delivery : review
    reply({ number, state: 'open', user, head: { ref: number === 13 ? 'feat/task' : 'feat/review', sha, repo },
      base: { ref: 'main', sha: base, repo } })
  })
  // Watch the host's finish markers here. Synchronously launching wsl.exe
  // on every poll stalls Electron while it is processing reviewer requests.
  for (const marker of ['pr-reviewed', 'delivered']) {
    const path = root + '/' + marker
    fs.watchFile(path, { persistent: false, interval: 150 }, stat => {
      if (!stat.isFile()) return
      fs.unwatchFile(path)
      console.log(marker)
    })
  }
  server.listen(0, '127.0.0.1', () => console.log('http://127.0.0.1:' + server.address().port))
  process.stdin.on('end', () => server.close()).resume()
}

export async function startReviewForge(distro, linux, temporary, root) {
  const cmd = wslLaunch({ ...distro, root: '/' }, 'node', ['-e', '(' + linuxServer.toString() + ')()', root])
  const child = spawn(cmd.file, cmd.args, { cwd: cmd.cwd, env: cmd.env, windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'] })
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  const origin = String((await Promise.race([once(lines, 'line'), once(child, 'exit')]))[0]).trim()
  assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/)
  const completed = new Set()
  lines.on('line', line => completed.add(line))
  child.unref()
  child.stdin.unref()
  child.stdout.unref()
  return {
    prepare() { linux('review-setup', temporary, origin) },
    async check(ipc, tab, until, visiblePrompt) {
      const submit = async (command, target) => {
        await delay(1600)
        await ipc('writeTab', tab.id, command + ' ' + target)
        await until(async () => (await visiblePrompt()).includes(target), 'PR request in the rendered Linux prompt')
        await delay(1600)
        await ipc('writeTab', tab.id, '\r')
      }
      await submit('/review-and-fix-pr', origin + '/org/repo/pulls/12')
      await until(() => completed.has('pr-reviewed'), 'approval after Linux re-review', 120_000)
      await submit('/deliver-pr', 'wsl-deliver-check')
      await until(() => completed.has('delivered'), 'Linux delivery vote and PR review', 120_000)
      const notes = JSON.parse(linux('notes', temporary))
      assert.deepEqual(notes.map(note => note.number), [12, 12, 13])
      assert.match(notes[0].body, /Blocking:/)
      for (const note of notes.slice(1)) assert.match(note.body, /^Approved at [0-9a-f]{40}/)
      console.log('Verified WSL PR review, fix, re-review, delivery vote and approved PR.')
    },
  }
}
