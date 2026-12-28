import assert from 'node:assert/strict'
import { shardedTest as test } from './fixtures/sharded-test.js'
import type { DesktopState } from './types.js'
import { fixture } from './main-lifecycle.harness.suite.js'
import { configureWsl } from './main-lifecycle.helpers.suite.js'

test('WSL desktop control checks launch eligibility, host prompt identity, disconnect and reconnect', async () => fixture(async h => {
  const wslDesktop = (command: string, ...args: string[]) => ({ kind: 'desktop', command, args })
  const profile = configureWsl(h, false)
  h.createTestWindow()
  await h.startTestDesktopControl()
  const id = await h.createWslCli(profile.id, 'copilot')
  const old = h.wslTools(id)!
  assert.equal(old.desktop, undefined)
  await h.requestSettings('desktop-settings:update-preferences', { desktopControl: true })
  assert.equal((await old.ask(wslDesktop('windows'))).rejected, true, 'the permission was off at launch')
  old.close()
  for (const cli of ['codex', 'claude', 'antigravity', 'copilot'] as const) {
    const other = await h.createWslCli(profile.id, cli)
    const excluded = h.wslTools(other, cli === 'copilot' ? { rule: 'review' } : { config: { approval: 'allow-all' } })!
    assert.equal(excluded.desktop, undefined)
    assert.equal((await excluded.ask(wslDesktop('windows'))).rejected, true)
    excluded.close()
  }
  const tools = h.wslTools(id)!
  assert.ok(tools.desktop)
  await tools.desktop.connect(async () => 'current')
  const state = () => h.request<DesktopState>('desktop:get-state')
  assert.ok((await state()).desktopControlReadyTabIds?.includes(id))
  await assert.rejects(async () => h.request('desktop:desktop-control-full-screen', id, true), /application windows only/)
  const asked = h.answerMessageBoxes(0)
  assert.equal((await tools.ask(wslDesktop('screenshot', 'screen'))).rejected, true)
  assert.equal(asked.length, 0)
  const denial = await tools.ask(wslDesktop('focus', '42'))
  assert.equal(denial.ok, false)
  assert.equal(asked.length, 1)
  assert.match(asked[0]!.message, /WSL · Ubuntu · WSL Copilot.*bring Notes to the front/i)
  assert.match(asked[0]!.detail, /Copilot session [0-9a-f-]{36}/)
  assert.match(asked[0]!.detail, /Window 42 .*Document\\u\{a\}\\u\{202e\}untrusted/)
  assert.match(asked[0]!.detail, /all eligible windows/)
  assert.deepEqual(asked[0]!.buttons, ['Deny', 'Allow once', 'Allow for this session'])
  assert.equal(JSON.parse((await tools.ask(wslDesktop('status'))).message).canRequest, false)
  await h.request('desktop:desktop-control-set', id, true)
  assert.equal((await state()).desktopControl?.[id]?.enabled, true)
  tools.close()
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(!(await state()).desktopControlReadyTabIds?.includes(id))
  const next = h.wslTools(id)!
  await next.desktop!.connect(async () => 'current')
  assert.equal(JSON.parse((await next.ask(wslDesktop('status'))).message).enabled, false)
  assert.equal((await tools.ask(wslDesktop('windows'))).ok, false)
  await h.requestSettings('desktop-settings:update-preferences', { desktopControl: false })
  assert.equal((await next.ask(wslDesktop('windows'))).ok, false)
  next.close()
}))
