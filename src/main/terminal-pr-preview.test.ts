import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { parseTerminalPullUrl } from './terminal-pr-preview-types.js'
import { authorizeTerminalPullPreview, decodePullPreview, readTerminalPullPreview, terminalPullRepository } from './terminal-pr-preview.js'

const url = 'https://github.com/example/repo/pull/609'
const target = parseTerminalPullUrl(url)!
const head = 'a'.repeat(40)
const payload = (state = 'SUCCESS', oid = head) => ({ data: { repository: { nameWithOwner: 'Example/Repo', pullRequest: {
  number: 609, title: 'Preview PR', state: 'OPEN', isDraft: false, headRefOid: head, statusCheckRollup: { state, commit: { oid } },
} } } })

test('only raw canonical GitHub PR URLs are accepted', () => {
  assert.deepEqual(target, { url, owner: 'example', repository: 'repo', number: 609 })
  for (const invalid of [url + '/', url + '?', url + '#', url + '\n', url + '/files', url.replace('/609', '/0609'),
    url.replace('/609', '/2147483648'), url.replace('https:', 'http:'), url.replace('github.com', 'github.com:443'),
    url.replace('github.com', 'github.com.evil'), url.replace('github.com', 'user@github.com'), url.replace('/repo/', '/%72epo/'),
    url.replace('/repo/', '/../'), url.replace('/repo/', '/./'), url.replace('/repo/', '/other/../repo/')]) assert.equal(parseTerminalPullUrl(invalid), null, invalid)
})

test('check summary is bound to the current head and never passes partial, malformed or mismatched results', () => {
  assert.deepEqual(decodePullPreview(payload(), target), { kind: 'ready', title: 'Preview PR', state: 'open', head, checks: 'passed' })
  for (const [state, expected] of [['FAILURE', 'failed'], ['ERROR', 'failed'], ['PENDING', 'pending'], ['EXPECTED', 'pending'], ['NEW_STATE', 'unknown']]) {
    assert.equal((decodePullPreview(payload(state), target) as { checks: string }).checks, expected)
  }
  assert.equal((decodePullPreview(payload('SUCCESS', 'b'.repeat(40)), target) as { checks: string }).checks, 'unknown')
  assert.equal((decodePullPreview({ ...payload(), errors: [{ message: 'Forbidden' }] }, target) as { checks: string }).checks, 'unknown')
  const renamed = payload()
  renamed.data.repository.nameWithOwner = 'other/repo'
  assert.deepEqual(decodePullPreview(renamed, target), { kind: 'unavailable' })
  const wrong = payload()
  wrong.data.repository.pullRequest.number = 1
  assert.deepEqual(decodePullPreview(wrong, target), { kind: 'unavailable' })
})

test('fixed GraphQL request declines redirects, excludes PR bodies and checks current authorization before dispatch', async () => {
  const controller = new AbortController()
  let calls = 0
  const request: typeof fetch = async (endpoint, init) => {
    calls++
    assert.equal(endpoint, 'https://api.github.com/graphql')
    assert.equal(init?.method, 'POST')
    assert.equal(init?.redirect, 'manual')
    const body = JSON.parse(String(init?.body))
    assert.match(body.query, /followRenames: false/)
    assert.doesNotMatch(body.query, /\b(?:mutation|body|bodyHTML)\b/)
    assert.deepEqual(body.variables, { owner: 'example', repo: 'repo', number: 609 })
    return new Response(null, { status: 302, headers: { Location: 'https://example.org/' } })
  }
  const token = async () => 'fake_token'
  assert.deepEqual(await readTerminalPullPreview(target, '.', controller.signal, () => true, token, request), { kind: 'unavailable' })
  assert.equal(calls, 1)
  assert.deepEqual(await readTerminalPullPreview(target, '.', controller.signal, () => true, async () => null, request), { kind: 'signed-out' })
  assert.equal(calls, 1)
  let current = true
  assert.deepEqual(await readTerminalPullPreview(target, '.', controller.signal, () => current, async () => { current = false; return 'fake_token' }, request), { kind: 'cancelled' })
  assert.equal(calls, 1)
})

test('cross-repository and unknown workspace require consent bound to current workspace and session', async () => {
  let prompts = 0
  let current = true
  let repo: string | null = 'example/repo'
  const workspace = async () => repo
  const confirm = async () => { prompts++; return true }
  assert.equal(await authorizeTerminalPullPreview(target, () => current, workspace, confirm), true)
  assert.equal(prompts, 0)
  repo = 'other/repo'
  assert.equal(await authorizeTerminalPullPreview(target, () => current, workspace, confirm), true)
  assert.equal(prompts, 1)
  repo = null
  assert.equal(await authorizeTerminalPullPreview(target, () => current, workspace, async () => false), false)
  assert.equal(await authorizeTerminalPullPreview(target, () => current, workspace, async () => { current = false; return true }), false)
  current = true
  assert.equal(await authorizeTerminalPullPreview(target, () => current, workspace, async () => { repo = 'third/repo'; return true }), false)
  current = false
  assert.equal(await authorizeTerminalPullPreview(target, () => current, workspace, confirm), false)
  assert.equal(prompts, 1)
})

test('repository discovery refuses linked or unsafe Git entries before invoking Git', async () => {
  const root = await mkdtemp(join(tmpdir(), 'terminal-pr-preview-'))
  try {
    const workspace = join(root, 'workspace')
    const other = join(root, 'other')
    await mkdir(workspace)
    await mkdir(other)
    let reads = 0
    const runner = async () => ({ run: async () => {
      reads++
      return { exitCode: 0, stdout: Buffer.from('https://github.com/example/repo.git'), stderr: '', stdoutTruncated: false, cancelled: false, timedOut: false, durationMs: 1 }
    } })
    const signal = new AbortController().signal
    await symlink(other, join(workspace, '.git'), process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal(await terminalPullRepository(workspace, undefined, signal, runner), null)
    assert.equal(reads, 0)
    await rm(join(workspace, '.git'), { recursive: true, force: true })
    await mkdir(join(workspace, '.git', 'objects', 'info'), { recursive: true })
    if (process.platform === 'win32') {
      await writeFile(join(workspace, '.git', 'objects', 'info', 'alternates'), '\\\\server\\share\\objects\n')
      assert.equal(await terminalPullRepository(workspace, undefined, signal, runner), null)
      assert.equal(reads, 0)
      await rm(join(workspace, '.git', 'objects', 'info', 'alternates'))
    }
    assert.equal(await terminalPullRepository(workspace, undefined, signal, runner), 'example/repo')
    assert.equal(reads, 1)
  } finally { await rm(root, { recursive: true, force: true }) }
})
