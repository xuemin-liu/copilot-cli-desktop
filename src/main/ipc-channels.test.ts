import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import test from 'node:test'

// Node 24 runs these checks straight from source before typecheck. CI also runs the compiled test. Either way they
// read the TypeScript sources, and never a test file.
const source = new URL(import.meta.url.endsWith('.ts') ? '../' : '../../../src/', import.meta.url)

/**
 * A call from a page reaches the main process by a channel name, written once in src/bridge/ and once where its
 * handler is registered. Nothing else ties the two together: a name that differs fails only when the page makes the
 * call, with "No handler registered". These checks fail first. They read names written out in quotes, so a channel
 * named any other way fails them too.
 */
const INVOKED = /\bipcRenderer\s*\.\s*invoke\(\s*'([^']+)'/g
const HEARD = /\b(?:ipcRenderer\s*\.\s*on|listen)\(\s*'([^']+)'/g
const HANDLED = /\bipcMain\s*\.\s*handle\(\s*'([^']+)'/g
/** git-ipc.ts registers through its own handle(), which makes the one ipcMain.handle call of that file. */
const GIT_HANDLED = /(?<![.\w])handle\(\s*'([^']+)'/g
const SENT = /\.send\(\s*'((?:desktop|desktop-settings):[^']+)'/g
const INVOKE_CALL = /\bipcRenderer\s*\.\s*invoke\(/g
const LISTEN_CALL = /\b(?:ipcRenderer\s*\.\s*on|listen)\(/g
const HANDLE_CALL = /\bipcMain\s*\.\s*handle\(/g
const GIT_HANDLE_CALL = /(?<![.\w])handle\(/g
/** An import or re-export that is not type-only. */
const RUNTIME_IMPORT = /^[ \t]*(?:import|export)\s+(?!type[\s{])(?:[\w\s{},*$]*?\bfrom\s*)?['"]([^'"\n]+)['"]/gm
/** A member of the object a part returns, and of its interface: two spaces, a name, then `:` or `(`. */
const ENTRY = /^ {2}(\w+)\s*:/gm
const MEMBER = /^ {2}(\w+)\??\s*\(/gm

const GIT = 'src/main/git-ipc.ts'
const WINDOWS = [
  { preload: 'src/preload/preload.ts', bridge: 'CopilotDesktopBridge' },
  { preload: 'src/preload/settings-preload.ts', bridge: 'CopilotDesktopSettingsBridge' },
]

type Source = { file: string; text: string }
type Found = { channel: string; file: string }

const find = (pattern: RegExp, { file, text }: Source): Found[] => [...text.matchAll(pattern)].map(match => ({ channel: match[1]!, file }))
const count = (pattern: RegExp, files: Source[]): number => files.reduce((sum, { text }) => sum + [...text.matchAll(pattern)].length, 0)
const show = (found: Found[]): string[] => found.map(({ channel, file }) => `${channel} (${file})`)

function twice(found: Found[]): string[] {
  const seen = new Map<string, string>()
  const repeated: string[] = []
  for (const { channel, file } of found) {
    const first = seen.get(channel)
    if (first) repeated.push(`${channel} (${first}, ${file})`)
    else seen.set(channel, file)
  }
  return repeated
}

async function sources(folder: string): Promise<Source[]> {
  const names = (await readdir(new URL(folder, source))).filter(name => /\.tsx?$/.test(name) && !/\.(test|suite)\.tsx?$/.test(name)).sort()
  return Promise.all(names.map(async name => ({ file: `src/${folder}${name}`, text: (await readFile(new URL(folder + name, source), 'utf8')).replace(/\r\n/g, '\n') })))
}

async function read() {
  const bridge = await sources('bridge/')
  const parts = bridge.filter(({ file }) => file !== 'src/bridge/parts.ts')
  const main = await sources('main/')
  const preload = await sources('preload/')
  const git = main.filter(({ file }) => file === GIT)
  const others = main.filter(({ file }) => file !== GIT)
  return {
    bridge, parts, main, preload, git, others,
    invoked: parts.flatMap(part => find(INVOKED, part)),
    heard: parts.flatMap(part => find(HEARD, part)),
    handled: [...others.flatMap(file => find(HANDLED, file)), ...git.flatMap(file => find(GIT_HANDLED, file))],
    sent: main.flatMap(file => find(SENT, file)),
  }
}

test('every channel a page can call has one handler, and every handler one entry in src/bridge/', async () => {
  const { invoked, handled, parts } = await read()
  assert.ok(parts.length > 10 && invoked.length > 200 && handled.length > 200, 'the parts of the bridge and the channels were found')
  assert.deepEqual(twice(invoked), [], 'a channel is called from one entry of the bridge only')
  assert.deepEqual(twice(handled), [], 'a channel has one handler only')
  const handlers = new Set(handled.map(({ channel }) => channel))
  const calls = new Set(invoked.map(({ channel }) => channel))
  assert.deepEqual(show(invoked.filter(({ channel }) => !handlers.has(channel))), [], 'called from a page, but no handler in src/main/ has this name')
  assert.deepEqual(show(handled.filter(({ channel }) => !calls.has(channel))), [], 'handled in src/main/, but no entry in src/bridge/ calls this name')
})

test('every event a page listens to is sent by the main process, and every event sent has a listener', async () => {
  const { heard, sent } = await read()
  assert.ok(heard.length > 20 && sent.length > 20, 'the events were found')
  assert.deepEqual(twice(heard), [], 'an event has one entry in the bridge only')
  const sending = new Set(sent.map(({ channel }) => channel))
  const listening = new Set(heard.map(({ channel }) => channel))
  assert.deepEqual(show(heard.filter(({ channel }) => !sending.has(channel))), [], "listened to in src/bridge/, but nothing in src/main/ sends it with .send('…')")
  assert.deepEqual([...new Set(show(sent.filter(({ channel }) => !listening.has(channel))))], [], 'sent from src/main/, but no entry in src/bridge/ listens to it')
})

test('channels are named in quotes, where these checks can read them', async () => {
  const { parts, preload, git, others, invoked, heard, handled } = await read()
  assert.equal(count(INVOKE_CALL, parts), invoked.length, "in src/bridge/, ipcRenderer.invoke takes the channel as a 'quoted' name")
  assert.equal(count(LISTEN_CALL, parts), heard.length, "in src/bridge/, ipcRenderer.on and listen take the channel as a 'quoted' name")
  assert.equal(count(INVOKE_CALL, preload), 0, 'calls belong in src/bridge/, not in src/preload/')
  assert.equal(count(HANDLE_CALL, others), handled.filter(({ file }) => file !== GIT).length, "ipcMain.handle takes the channel as a 'quoted' name")
  // git-ipc.ts: one ipcMain.handle, given the channel its own handle() was called with; every handle() names it in quotes.
  assert.equal(git.length, 1)
  assert.equal(count(HANDLE_CALL, git), 1)
  assert.equal(count(/\bdeps\.ipcMain\.handle\(channel,/g, git), 1)
  // The type of the ipcMain it is given also reads `handle(channel: string, …`: the one handle( that registers nothing.
  assert.equal(count(/(?<![.\w])handle\(channel: string,/g, git), 1)
  assert.equal(count(GIT_HANDLE_CALL, git) - 1, handled.filter(({ file }) => file === GIT).length, "in git-ipc.ts, handle takes the channel as a 'quoted' name")
})

test('every part of the bridge is in one preload script and in the type of that window', async () => {
  const { parts, preload } = await read()
  const types = (await readFile(new URL('renderer/global.d.ts', source), 'utf8')).replace(/\r\n/g, '\n')
  const used = new Map<string, string>()
  for (const window of WINDOWS) {
    const script = preload.find(({ file }) => file === window.preload)
    assert.ok(script, window.preload)
    const imported = [...script.text.matchAll(/from '\.\.\/bridge\/([\w-]+)\.js'/g)].map(match => match[1]!).filter(name => name !== 'parts')
    const spread = [...script.text.matchAll(/^ {2}\.\.\.(\w+)\(parts\),$/gm)].map(match => match[1]!)
    const list = new RegExp(`export interface ${window.bridge} extends\\n((?: {2}\\w+,?(?: \\{\\})?\\n)+)`).exec(types)
    assert.ok(list, `global.d.ts lists the parts of ${window.bridge}, one per line`)
    const extended = [...list[1]!.matchAll(/(\w+)/g)].map(match => match[1]!)
    const members = new Map<string, string>()
    const expectedSpread: string[] = []
    const expectedExtended: string[] = []
    for (const name of imported) {
      assert.equal(used.get(name), undefined, `src/bridge/${name}.ts is put together by one preload script only`)
      used.set(name, window.preload)
      const part = parts.find(({ file }) => file === `src/bridge/${name}.ts`)
      assert.ok(part, `src/bridge/${name}.ts`)
      const factory = /^export const (\w+) = \(/m.exec(part.text)?.[1]
      const type = /^export interface (\w+) \{$/m.exec(part.text)?.[1]
      assert.ok(factory && type, `src/bridge/${name}.ts exports one interface and the function that makes its part`)
      expectedSpread.push(factory)
      expectedExtended.push(type)
      const [declared, made] = part.text.split(/^export const \w+ = /m)
      const typed = [...declared!.matchAll(MEMBER)].map(match => match[1]!)
      const entries = [...made!.matchAll(ENTRY)].map(match => match[1]!)
      assert.deepEqual([...typed].sort(), [...entries].sort(), `src/bridge/${name}.ts: the interface and the object have the same members`)
      for (const member of entries) {
        assert.equal(members.get(member), undefined, `${member} is in two parts of ${window.bridge}: ${members.get(member)} and ${name}`)
        members.set(member, name)
      }
    }
    assert.deepEqual([...spread].sort(), expectedSpread.sort(), `${window.preload} puts together every part it imports`)
    assert.deepEqual([...extended].sort(), expectedExtended.sort(), `${window.bridge} in global.d.ts extends the parts ${window.preload} puts together`)
  }
  assert.deepEqual(parts.map(({ file }) => file).filter(file => !used.has(/([\w-]+)\.ts$/.exec(file)![1]!)), [], 'a file in src/bridge/ that no preload script uses')
})

test('the bridge and the preload scripts load nothing a sandboxed preload script cannot', async () => {
  const { bridge, preload } = await read()
  assert.deepEqual(bridge.flatMap(part => find(RUNTIME_IMPORT, part)).map(({ channel, file }) => `${file} imports ${channel}`), [], 'files in src/bridge/ use `import type` only')
  for (const script of preload) {
    const loaded = find(RUNTIME_IMPORT, script).map(({ channel }) => channel)
    assert.deepEqual(loaded.filter(name => name !== 'electron' && !/^\.\.\/bridge\/[\w-]+\.js$/.test(name)), [], `${script.file} loads only electron and the parts of the bridge`)
  }
})

test('the patterns of these checks find what they should and nothing else', () => {
  const file = (text: string): Source => ({ file: 'f', text })
  const names = (found: Found[]): string[] => found.map(({ channel }) => channel)
  assert.deepEqual(names(find(INVOKED, file("a: () => ipcRenderer.invoke('desktop:a'),\n  b: (x) => ipcRenderer.invoke(\n    'desktop:b', x)"))), ['desktop:a', 'desktop:b'])
  assert.deepEqual(find(INVOKED, file('ipcRenderer.invoke(channel)\nipcRenderer.invoke(`desktop:${name}`)')), [])
  assert.equal(count(INVOKE_CALL, [file('ipcRenderer.invoke(channel)\nipcRenderer.invoke(`desktop:${name}`)')]), 2)
  assert.deepEqual(names(find(HEARD, file("ipcRenderer.on('desktop:x', handler)\nlisten('desktop:y', listener)\nipcRenderer.removeListener('desktop:x', handler)"))), ['desktop:x', 'desktop:y'])
  assert.deepEqual(names(find(HANDLED, file("ipcMain.handle('desktop:a', run)\nipcMain.handle(name, run)\nhandle('desktop:b', run)"))), ['desktop:a'])
  const git = file("ipcMain: { handle(channel: string): void }\ndeps.ipcMain.handle(channel, run)\n  handle('desktop:git-a', run)\n  handle(`desktop:git-${name}`, run)")
  assert.deepEqual(names(find(GIT_HANDLED, git)), ['desktop:git-a'])
  assert.equal(count(GIT_HANDLE_CALL, [git]), 3)
  assert.deepEqual(names(find(SENT, file("window.webContents.send('desktop:tool-window-flush', id)\nsend('desktop-settings:changed')\nport.send('other:thing')\nx.send(name)"))), ['desktop:tool-window-flush'])
  assert.deepEqual(names(find(SENT, file("contents.send('desktop-settings:changed', value)"))), ['desktop-settings:changed'])
  assert.deepEqual(names(find(RUNTIME_IMPORT, file("import type { A } from './a.js'\nimport { b } from './b.js'\nexport * from './c.js'\nimport './d.js'\nexport type { E } from './e.js'\nconst x: import('./f.js').F = 1"))), ['./b.js', './c.js', './d.js'])
  assert.deepEqual(twice([{ channel: 'a', file: 'x' }, { channel: 'b', file: 'x' }, { channel: 'a', file: 'y' }]), ['a (x, y)'])
  assert.deepEqual([...'  one: (a) => 1,\n  two: listener => {\n    const handler = 1\n  },\n'.matchAll(ENTRY)].map(match => match[1]), ['one', 'two'])
  assert.deepEqual([...'  /** text */\n  one(a: string): void\n  two?(): void\n   * three(x)\n'.matchAll(MEMBER)].map(match => match[1]), ['one', 'two'])
})
