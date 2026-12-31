import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { fixture } from './main-lifecycle.harness.suite.js'
import { configure } from './main-lifecycle.helpers.suite.js'

test('lifecycle terminal settings persist across reloads without loading the Electron executable', async () => {
  for (const size of [23, 12]) {
    await fixture(async (h, directory) => {
      const { profile } = configure(h, directory)
      const settings = () => h.request<{ defaultFontSize: number }>('desktop:myterminal', profile.id, 'settings:get', [])
      assert.equal((await settings()).defaultFontSize, 14)
      await h.request('desktop:myterminal', profile.id, 'settings:set', [{ defaultFontSize: size }])

      const key = createHash('sha256').update(profile.id).digest('hex').slice(0, 24)
      const file = join(directory, 'myterminal', key, 'myterminal.json')
      assert.equal(JSON.parse(await readFile(file, 'utf8'))['settings-prefs'].defaultFontSize, size)
      await h.reloadToolPanels()
      assert.equal((await settings()).defaultFontSize, size)
    })
  }

  const require = createRequire(import.meta.url)
  for (const name of ['electron', 'electron-store']) {
    assert.ok(!require.cache[require.resolve(name)], `the lifecycle fixture loaded external ${name}`)
  }
})
