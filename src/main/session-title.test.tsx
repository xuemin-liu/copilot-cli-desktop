import assert from 'node:assert/strict'
import test from 'node:test'
import { renderToStaticMarkup } from 'react-dom/server'
import { SessionTitleButton } from '../renderer/components/SessionTitleButton.js'
import type { DesktopSessionTab } from './types.js'
import { nameSyncAction, renameCommand } from './session-name-sync.js'
import { localSessionTitle, modelSessionTitle, validSessionTitle } from './session-title.js'

test('local session names skip introductions, commands and private tokens', () => {
  for (const [input, expected] of [
    ['Can you please fix the login redirect loop?', 'fix login redirect'],
    ['I want to add a rename button.', 'add rename button'],
    ['$deliver-pr please fix https://example.org/foo C:\\Users\\name the build', 'fix build'],
    ['/plan 修复登录问题', '修复登录问题'],
    ['Hi! Thanks. [REDACTED]', null],
    ['[REDACTED] /home/me ./test', null],
    ['a'.repeat(39) + '😀test', 'a'.repeat(39)],
  ] as const) assert.equal(localSessionTitle(input), expected)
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
  assert.match(render({ wslDistro: 'Ubuntu' }), /first task/)
  assert.match(render({ cli: 'codex' }), /first task/)
  assert.match(render({ status: 'dormant' }), /disabled/)
  assert.equal(render({ remote: true }), '')
  assert.equal(render({ sideChat: true }), '')
})
