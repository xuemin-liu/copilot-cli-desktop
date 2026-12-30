import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { SessionTitleButton } from '../renderer/components/SessionTitleButton.js'
import type { DesktopSessionTab } from './types.js'
import { nameSyncAction, renameCommand } from './session-name-sync.js'
import { automaticSessionTitle, localSessionTitle, modelSessionTitle, validSavedTitle, validSessionTitle } from './session-title.js'
import { TitleCandidates } from './session-title-ranker.js'

test('automatic titles defer greetings and weak fragments without changing the explicit wand', () => {
  for (const request of [
    'Hi', 'hello there', 'good morning', 'what can you do?', 'hello, are you working?', 'hey, how are you?',
    'looks good', 'got it', '你好', '好的', '谢谢', 'look into why', 'have bug where', 'take a look at this screenshot', '[REDACTED] /private/path',
  ]) assert.equal(automaticSessionTitle({ request }), null, request)
  assert.equal(localSessionTitle('hello there'), 'there')
  assert.equal(automaticSessionTitle({ request: 'can you look into why the login page redirects twice?' }), 'login page redirects')
  assert.equal(automaticSessionTitle({ request: 'I have a bug where the terminal loses focus' }), 'terminal loses focus')
  assert.equal(automaticSessionTitle({ request: 'hello there', candidates: ['hello there', 'Fix login redirects'] }), 'Fix login redirects')
  assert.equal(automaticSessionTitle({ request: '修复登录问题' }), '修复登录问题')
  assert.equal(automaticSessionTitle({ request: 'Fix the login redirect loop' }), 'Fix login redirect')
})

test('names a CLI saved can be longer and join words with a slash, but hold no paths or private text', () => {
  for (const title of ['Sleep button in session toolbar', 'Fix CI/CD pipeline', '修复登录问题', 'x'.repeat(80), 'Track TCP/IP and I/O errors']) {
    assert.equal(validSavedTitle(title), true, title)
  }
  for (const title of [
    '', ' ', '...', ' padded', 'padded ', 'x'.repeat(81), 'two\nlines', 'line\u2028separator', 'hidden\u200bmark', 'half \ud800',
    'Read /etc', 'Read (/etc)', 'Open ./notes', 'Open ../notes', 'Open ~/notes', 'Open C:/notes', 'Open C:\\notes', 'Edit src/main/app',
    'See https://example.org', 'See www.example.org', 'Call 12345678', 'Use [REDACTED]', 'a <b> c', 'mail me@example.org', null, 7,
  ]) assert.equal(validSavedTitle(title), false, JSON.stringify(title))
  assert.equal(validSessionTitle('Sleep button in session toolbar'), false, 'the wand and model output keep three words')
})

test('automatic titles take a chosen name first, then a made-up one once there is a task, then words from the request', () => {
  const request = 'Fix the login redirect loop'
  const aiTitle = 'Login page redirects in a loop'
  for (const [source, expected] of [
    [{ request, aiTitle, customTitle: 'My login work' }, 'My login work'],
    [{ request: 'hello there', customTitle: 'My login work' }, 'My login work'],
    [{ request, aiTitle }, aiTitle],
    [{ request, aiTitle: '  Login   page  ' }, 'Login page'],
    [{ request, aiTitle, customTitle: '' }, aiTitle],
    [{ request, aiTitle, customTitle: 'Open /etc/passwd' }, aiTitle],
    [{ request, aiTitle: 'Open /etc/passwd' }, 'Fix login redirect'],
    [{ skill: true, aiTitle }, aiTitle],
    [{ skill: true, request: '123', aiTitle }, aiTitle],
    [{ skill: true, request: '123' }, null],
    [{ request: '123', aiTitle }, null],
    [{ aiTitle }, null],
    ...['hello there', 'what can you do?', 'hey, how are you?', 'look into why', '谢谢'].map(text => [{ request: text, aiTitle }, null] as const),
  ] as const) assert.equal(automaticSessionTitle(source), expected, JSON.stringify(source))
})

test('local session names skip introductions, commands and private tokens', () => {
  for (const [input, expected] of [
    ['Can you please fix the login redirect loop?', 'fix login redirect'],
    ['I want to add a rename button.', 'add rename button'],
    ['Now resolve ticket #512.', 'resolve ticket 512'],
    ['Go ahead and reserve seat #38.', 'reserve seat 38'],
    ['Thanks, please go ahead and reserve seat #38.', 'reserve seat 38'],
    ['Implement dark mode for the settings page as described in #45', 'Implement dark mode'],
    ['Add retry logic to the uploader, see issue #88', 'Add retry logic'],
    ['Fix the login redirect loop reported by Anna in #123.', 'Fix login redirect'],
    ['Migrate the billing tables to Postgres before #310 lands', 'Migrate billing tables'],
    ['Call #1234567890 please', 'Call'],
    ['$deliver-pr please fix https://example.org/foo C:\\Users\\name the build', 'fix build'],
    ['/plan 修复登录问题', '修复登录问题'],
    ['Hi! Thanks. [REDACTED]', null],
    ['[REDACTED] /home/me ./test', null],
    ['a'.repeat(39) + '😀test', 'a'.repeat(39)],
  ] as const) assert.equal(localSessionTitle(input), expected)
})

test('offline ranking recognizes a specific choice and discounts routine follow-ups', () => {
  for (const [opening, goal, followup] of [
    ['List all the issues', 'Resolve issue #942', 'Run tests again'],
    ['What are the pricing options?', 'Book the economy ticket', 'Is it ready?'],
    ['Show all tables', 'Rename accounts table', 'Looks good'],
    ['Compare available dates', 'Reserve a table for four', 'Sounds really good.'],
    ['列出所有的项目', '实现用户认证', '再试一下'],
    ['列出所有选项', '实现人脸识别', '谢谢你的帮助。'],
  ] as const) {
    const choices = new TitleCandidates()
    for (const request of [opening, goal, followup]) choices.add(request)
    assert.equal(choices.request, goal)
    assert.deepEqual(choices.shortlist(), [opening, goal, followup])
  }
  const unknown = new TitleCandidates()
  unknown.add('Pavo frondosa')
  unknown.add('Lumen margo')
  assert.equal(unknown.request, 'Pavo frondosa')
})

test('offline ranking distinguishes follow-up work from a testing task with its own scope', () => {
  for (const [task, ...followups] of [
    ['Implement OAuth login for the admin portal', 'Add unit tests'],
    ['Add CSV export to the billing page', 'Add unit tests'],
    ['Fix the login redirect loop', 'Add unit tests', 'Commit and push', 'Create a pull request', 'Merge it'],
    ['Why does the checkout page time out?', 'Fix it', 'Run the tests'],
    ['Refactor the upload queue to use streams', 'Fix the lint errors'],
    ['Add validation', 'Add unit tests'],
  ] as const) {
    const choices = new TitleCandidates()
    for (const turn of [task, ...followups]) choices.add(turn)
    assert.equal(choices.request, task)
  }
  const choices = new TitleCandidates()
  choices.add('List the available actions')
  choices.add('Add unit tests for file uploads')
  choices.add('Run the tests')
  assert.equal(choices.request, 'Add unit tests for file uploads')
})

test('the shortlist keeps distinct alternatives in order even after many follow-ups', () => {
  const choices = new TitleCandidates()
  const opening = 'Show me the catalog'
  const pivot = 'Restore design 735'
  choices.add(opening)
  choices.add(pivot)
  choices.add(pivot)
  for (let n = 1; n <= 20; n++) choices.add('What is the status' + '?'.repeat(n))
  choices.add('Check again')
  const list = choices.shortlist()
  assert.ok(list.length <= 6)
  assert.deepEqual(list.slice(0, 2), [opening, pivot])
  assert.equal(new Set(list).size, list.length)
  assert.equal(list.at(-1), 'Check again')
  assert.equal(choices.request, pivot)
})

test('the model chooses the task even if its suggested wording needs local extraction', () => {
  const requests = ['Compare hotels', 'Reserve room #56', 'Check again']
  const results = [
    { id: 3, score: 3, title: 'Check again' },
    { id: 1, score: 25, title: 'Compare hotels' },
    { id: 2, score: 95, title: 'Hotel booking #56' },
  ]
  const select = () => modelSessionTitle(JSON.stringify(results), requests)
  assert.equal(select(), 'Hotel booking 56')
  const fenced = '\x60\x60\x60json\n' + JSON.stringify(results, null, 2) + '\n\x60\x60\x60'
  assert.equal(modelSessionTitle(fenced, requests), 'Hotel booking 56')
  assert.equal(modelSessionTitle(fenced + '\nExtra prose', requests), null)
  assert.equal(modelSessionTitle('~~~\nUnscored title\n~~~', requests), null)
  assert.equal(modelSessionTitle(fenced.replace('"id": 2', '"id": 1'), requests), null)
  results[2]!.title = 'Make a new hotel reservation'
  assert.equal(select(), 'Reserve room 56')
  results[2]!.title = '/rename private'
  assert.equal(select(), 'Reserve room 56')
  results[0]!.score = 99
  assert.equal(select(), 'Check again')
})

test('invalid rankings cannot put scores, JSON or untrusted labels in a title', () => {
  const row = { id: 1, score: 90, title: 'New draft' }
  for (const invalid of [{ ...row, id: 2 }, { ...row, score: '10' }, { ...row, score: -1 },
    { ...row, score: 101 }, { ...row, title: null }, null]) {
    assert.equal(modelSessionTitle(JSON.stringify([invalid]), ['Write draft']), null)
  }
  assert.equal(modelSessionTitle(JSON.stringify([row, row]), ['Write draft', 'Edit draft']), null)
  for (const invalid of ['[{"score":9,"title":"Login"}]', '{"score":9,"title":"Log', '95 Fix login',
    'Score: 95 Login', '92: Login redirects', 'Login (93%)', '[]', '~~~json', '%%%']) {
    assert.equal(modelSessionTitle(invalid, ['Write draft']), null, invalid)
  }
})

test('a generated title is a single short line, never a truncated explanation', () => {
  assert.equal(modelSessionTitle('Title: “Fix  Login Redirects”'), 'Fix Login Redirects')
  assert.equal(modelSessionTitle(' 修复登录问题 '), '修复登录问题')
  for (const text of ['', '   ', '---', 'Title:\nLogin', 'Fix\nLogin', 'Fix the Login Loop', 'Fix [REDACTED]',
    'a'.repeat(41), 'x\u202Ey', 'Token=secret', '/rename test', 'x\x1by']) assert.equal(modelSessionTitle(text), null, text)
  assert.equal(validSessionTitle({ text: 'unexpected' }), false)
})

test('a generated title matches the name Copilot confirms after normalizing spaces', () => {
  const title = modelSessionTitle('Login\u00a0\u2002Redirects')!
  assert.equal(title, 'Login Redirects')
  const name = renameCommand(title)!.slice('/rename '.length)
  const tab = { title, renamePending: true, remote: false, lastSessionId: 'id' }
  assert.deepEqual(nameSyncAction(tab, { name, userNamed: true }), { kind: 'confirmed' })
})

test('session title button describes the applicable route and excludes special tabs', () => {
  const render = (props: Partial<DesktopSessionTab>) => renderToStaticMarkup(
    <SessionTitleButton tab={{ status: 'running', ...props } as DesktopSessionTab} onError={() => {}} />)
  assert.match(render({}), /aria-label="Rename from chat history"/)
  assert.match(render({ cli: 'claude' }), /quota/)
  assert.match(render({ wslDistro: 'Ubuntu' }), /main task locally/)
  assert.match(render({ cli: 'codex' }), /main task locally/)
  assert.match(render({ status: 'dormant' }), /disabled/)
  assert.equal(render({ remote: true }), '')
  assert.equal(render({ sideChat: true }), '')
})
