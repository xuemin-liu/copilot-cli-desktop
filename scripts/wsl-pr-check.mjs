// Offline Gitea and a local Desktop workspace for the WSL smoke test. All requests stay on Windows loopback.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

export async function startReviewForge(workdir, linux, temporary) {
  const project = join(workdir, 'matching-clone')
  await mkdir(project)
  Object.assign(process.env, { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(workdir, 'test.gitconfig'), GIT_TERMINAL_PROMPT: '0' })
  const git = (...args) => execFileSync('git', args, { cwd: project, windowsHide: true, encoding: 'utf8' }).trim()
  git('init', '-q', '-b', 'main')
  // Even if matching or pinning regresses, this disposable fixture must never contact Bitbucket.
  git('config', '--global', 'protocol.https.allow', 'never')
  git('config', '--global', 'protocol.ssh.allow', 'never')
  git('config', 'user.name', 'Review check')
  git('config', 'user.email', 'check@example.invalid')
  let base, head, fixed, delivery
  const user = { id: 7, login: 'e2e-user' }
  const repo = { id: 42, full_name: 'org/repo' }
  const notes = [], reviews = []
  const server = createServer(async (req, res) => {
    const path = new URL(req.url, 'http://localhost/').pathname
    const respond = (value, code = 200) => {
      res.writeHead(code, { 'content-type': 'application/json', connection: 'close' })
      res.end(JSON.stringify(value))
    }
    if (path === '/org/repo.git/info/refs') {
      res.writeHead(200, { 'content-type': 'text/plain' })
      return res.end(base + '\trefs/heads/main\n')
    }
    if (path === '/org/repo.git/HEAD') return res.end('ref: refs/heads/main\n')
    if (path === '/api/v1/version') return respond({ version: '1.22.0' })
    if (path === '/swagger.v1.json') return respond({ info: { title: 'Gitea API' } })
    if (path === '/api/v1/user') return respond(user)
    if (path === '/api/v1/repos/org/repo') return respond(repo)
    const match = /^\/api\/v1\/repos\/org\/repo\/(?:pulls|issues)\/(12|13)(.*)$/.exec(path)
    const number = Number(match?.[1]), sub = match?.[2]
    const target = number === 12 ? head : delivery
    if (sub === '') return respond({ number, state: 'open', merged: false, user,
      head: { ref: number === 12 ? 'feat/review' : 'feat/task', sha: target, repo },
      base: { ref: 'main', sha: base, repo } })
    if (sub === '/files') return respond([{ filename: 'version.txt' }])
    if (sub === '/reviews' || sub === '/comments') {
      const list = sub === '/reviews' ? reviews : notes
      if (req.method === 'POST') {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const { body, event, commit_id } = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        const timestamp = new Date().toISOString()
        const item = { number, body, user, id: 100 + notes.length + reviews.length, created_at: timestamp, updated_at: timestamp,
          ...(list === reviews ? { commit_id, state: event === 'APPROVE' ? 'APPROVED' : 'COMMENT', submitted_at: timestamp } : {}) }
        list.push(item)
        return respond(item, 201)
      }
      return respond(list.filter(item => item.number === number))
    }
    if (sub?.endsWith('/comments')) return respond([])
    const byId = [...reviews, ...notes].find(item => path.endsWith('/' + item.id))
    return byId ? respond(byId) : respond({}, 404)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  server.unref()
  const origin = 'http://127.0.0.1:' + server.address().port
  const url = origin + '/org/repo'
  Object.assign(process.env, { GITEA_URL: origin, GITEA_TOKEN: 'e2e-tok' })
  git('remote', 'add', 'origin', url + '.git')
  linux('origin', temporary, url + '.git')
  return {
    project,
    approveRound(detail) {
      // Publish the simulated push only after Linux has seen the first verdict and requested a new round.
      if (fixed && detail.includes(fixed)) {
        assert.equal(linux('found', temporary), 'true')
        head = fixed
      }
    },
    async prepare() {
      // The Git UI check created two different-case paths on Linux. Import its revision after
      // separating those names, so a native Windows worktree can represent the exact same tree.
      const bundle = join(workdir, 'linux.bundle')
      await writeFile(bundle, Buffer.from(linux('bundle', temporary), 'base64'))
      git('fetch', '-q', bundle, 'refs/heads/main:refs/remotes/origin/main')
      git('switch', '-q', '-C', 'main', 'refs/remotes/origin/main')
      base = git('rev-parse', 'HEAD')
      const commit = async (name, value) => {
        await writeFile(join(project, 'version.txt'), value)
        git('add', 'version.txt')
        git('commit', '-q', '-m', value)
        const sha = git('rev-parse', 'HEAD')
        git('update-ref', 'refs/remotes/origin/' + name, sha)
        return sha
      }
      git('switch', '-q', '-c', 'stage')
      head = await commit('feat/review', 'one')
      fixed = await commit('feat/review', 'two')
      git('switch', '-q', '-c', 'second', 'main')
      delivery = await commit('feat/task', 'three')
      git('switch', '-q', 'main')
      linux('review-input', temporary, [url, base, head, fixed, delivery].join(' '))
    },
    async checkBitbucket(review) {
      const history = linux('history', temporary).trim().split(/\r?\n/)
      assert.equal(history.length, 7)
      assert.equal(history[0], base)
      const windowsOrigin = 'https://fixture-user@bitbucket.org/org/repo.git'
      git('remote', 'set-url', 'origin', windowsOrigin)
      try {
        const modes = ['required', 'mismatch', 'code']
        if (!process.env.WSL_CHECK_NO_START_PROMPT) modes.unshift('cancel')
        for (const mode of modes) {
          const slug = mode === 'code' ? 'repo' : 'other'
          linux('review-origin', temporary, 'ssh://git@altssh.bitbucket.org:443/org/' + slug + '.git')
          await writeFile(process.env.E2E_STUB_BEHAVIOR_FILE, JSON.stringify({ inspectHistory: mode }))
          await review(mode)
          if (mode === 'cancel' || mode === 'required') continue
          const actual = await readFile(join(process.env.E2E_STUB_DUMP_DIR, mode + '.json'), 'utf8')
          assert.deepEqual(JSON.parse(actual), mode === 'code' ? history : [])
          assert.equal(git('remote', 'get-url', 'origin'), windowsOrigin)
        }
        console.log('Verified Bitbucket mismatch guidance, explicit fallback, and all seven WSL commits in a private Windows checkout.')
      } finally {
        git('remote', 'set-url', 'origin', url + '.git')
        linux('review-origin', temporary, url + '.git')
      }
    },
    async check(ipc, tab, until) {
      const submit = async text => {
        await delay(1600)
        await ipc('writeTab', tab.id, text)
        await delay(400)
        await ipc('writeTab', tab.id, '\r')
      }
      await submit('/review-and-fix-pr ' + url + '/pulls/12')
      await until(() => notes.some(n => n.number === 12 && n.body.includes('Blocking:')), 'a first-round finding on the local forge', 45_000)
      await until(() => linux('found', temporary) === 'true', 'WSL host to see the settled finding', 30_000)
      await until(() => linux('pr-reviewed', temporary) === 'true', 'approval after the WSL host advances and finishes round 2', 60_000)
      assert.ok([...reviews, ...notes].some(r => r.number === 12 && r.body.includes(fixed)))
      console.log('Verified WSL review-and-fix-pr, a posted finding, a new revision and current-head approval.')
      await submit('/deliver-pr wsl-deliver-check')
      await until(() => linux('delivered', temporary) === 'true', 'WSL delivery plan, vote and PR review in the original turn', 75_000)
      assert.ok([...reviews, ...notes].some(r => r.number === 13 && r.body.includes(delivery)))
      console.log('Verified WSL deliver-pr plan, agreed close and review of the matching PR with a local forge.')
    },
  }
}
