import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import test from 'node:test'
import { capturedActivePage, type ActivePageCursor } from './browser-active-page.js'

test('a captured session page is still the session page when read outside its async context', () => {
  const storage = new AsyncLocalStorage<ActivePageCursor>()
  const panelPage = 3
  let valid = true
  const sessionCursor: ActivePageCursor = { active: () => 7, validate: () => { if (!valid) throw new Error('session ended') } }
  // Captured inside the session's context, as a test run does when it starts.
  const page = storage.run(sessionCursor, () => capturedActivePage(storage.getStore(), () => panelPage))
  // Read outside any context, as a debugger event handler reads it.
  assert.equal(storage.getStore(), undefined)
  assert.equal(page(), 7, 'the session page, not the page the panel shows')
  valid = false
  assert.equal(page(), null, 'an ended session names no page, and reading it does not throw')
})

test('without a session cursor the page the panel shows is used', () => {
  let panelPage = 3
  const page = capturedActivePage(undefined, () => panelPage)
  assert.equal(page(), 3)
  panelPage = 4
  assert.equal(page(), 4)
})
