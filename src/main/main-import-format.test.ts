import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import test from 'node:test'

/**
 * main.ts and the main-*.ts files split out of it are edited by many branches at once. When an import lists several
 * names on one line, two branches that each add a different name change the same line and the merge conflicts. One
 * name per line lets Git merge them.
 */
test('main.ts and main-*.ts list imported names one per line', async () => {
  // Node 24 runs this check straight from source before typecheck. CI also runs the compiled test.
  const folder = new URL(import.meta.url.endsWith('.ts') ? './' : '../../../src/main/', import.meta.url)
  const files = (await readdir(folder)).filter(name => /^main(-[a-z-]+)?\.ts$/.test(name))
  assert.ok(files.includes('main.ts'))
  const packed: string[] = []
  for (const file of files) {
    const lines = (await readFile(new URL(file, folder), 'utf8')).split(/\r?\n/)
    lines.forEach((line, index) => {
      if (/^import\b[^{]*\{[^}]*,[^}]*\}/.test(line)) packed.push(`src/main/${file}:${index + 1}`)
    })
  }
  assert.deepEqual(packed, [], 'Put each imported name on its own line, sorted, each followed by a comma, as the imports around it are.')
})
