import test from 'node:test'
import assert from 'node:assert/strict'
import { join, resolve } from 'node:path'
import { ABOUT_COPYRIGHT, REPOSITORY_URL, buildAboutPanelOptions, resolveAboutPanelIconPath } from './about-panel.js'

test('resolveAboutPanelIconPath uses app.asar.unpacked when packaged and never returns an app.asar path', () => {
  const resourcesPath = resolve('/opt/Copilot CLI Desktop/resources')
  const expected = join(resourcesPath, 'app.asar.unpacked', 'build', 'icon.png')
  const checked: string[] = []
  const found = resolveAboutPanelIconPath({
    isPackaged: true,
    resourcesPath,
    appPath: join(resourcesPath, 'app.asar'),
    exists: (path) => { checked.push(path); return path === expected },
  })
  assert.equal(found, expected)
  assert.deepEqual(checked, [expected])

  const missing = resolveAboutPanelIconPath({
    isPackaged: true,
    resourcesPath,
    appPath: join(resourcesPath, 'app.asar'),
    exists: () => false,
  })
  assert.equal(missing, null)
})

test('resolveAboutPanelIconPath uses appPath/build/icon.png when unpackaged', () => {
  const appPath = resolve('/workspace/copilot-cli-desktop')
  const expected = join(appPath, 'build', 'icon.png')
  assert.equal(
    resolveAboutPanelIconPath({ isPackaged: false, appPath, exists: (path) => path === expected }),
    expected,
  )
  assert.equal(
    resolveAboutPanelIconPath({ isPackaged: false, appPath, exists: () => false }),
    null,
  )
})

test('resolveAboutPanelIconPath returns null when the selected base directory is missing, empty, or relative', () => {
  let called = false
  const exists = () => { called = true; return true }
  assert.equal(resolveAboutPanelIconPath({ isPackaged: true, exists }), null)
  assert.equal(resolveAboutPanelIconPath({ isPackaged: true, resourcesPath: '', exists }), null)
  assert.equal(resolveAboutPanelIconPath({ isPackaged: true, resourcesPath: 'relative/resources', exists }), null)
  assert.equal(resolveAboutPanelIconPath({ isPackaged: false, exists }), null)
  assert.equal(resolveAboutPanelIconPath({ isPackaged: false, appPath: '', exists }), null)
  assert.equal(resolveAboutPanelIconPath({ isPackaged: false, appPath: 'relative/app', exists }), null)
  assert.equal(called, false)
})

test('buildAboutPanelOptions populates Linux, Windows, and leaves macOS native', () => {
  const iconPath = resolve('/opt/Copilot CLI Desktop/resources/app.asar.unpacked/build/icon.png')
  assert.deepEqual(buildAboutPanelOptions({ platform: 'linux', version: '0.1.196', iconPath }), {
    applicationName: 'Copilot CLI Desktop',
    applicationVersion: '0.1.196',
    copyright: ABOUT_COPYRIGHT,
    website: REPOSITORY_URL,
    iconPath,
  })

  const linuxWithoutIcon = buildAboutPanelOptions({ platform: 'linux', version: '0.1.196', iconPath: null })
  assert.deepEqual(linuxWithoutIcon, {
    applicationName: 'Copilot CLI Desktop',
    applicationVersion: '0.1.196',
    copyright: ABOUT_COPYRIGHT,
    website: REPOSITORY_URL,
  })
  assert.equal('iconPath' in linuxWithoutIcon!, false)

  const win32 = buildAboutPanelOptions({ platform: 'win32', version: '0.1.196', iconPath })
  assert.deepEqual(win32, {
    applicationName: 'Copilot CLI Desktop',
    applicationVersion: '0.1.196',
    copyright: ABOUT_COPYRIGHT,
    iconPath,
  })
  assert.equal('website' in win32!, false)

  assert.equal(buildAboutPanelOptions({ platform: 'darwin', version: '0.1.196', iconPath }), null)
})
