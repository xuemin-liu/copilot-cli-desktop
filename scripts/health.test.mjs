import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync,
  statSync, symlinkSync, utimesSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'

const root = resolve(import.meta.dirname, '..')
const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
// Keep the disposable Git repositories independent of a caller's hooks and index.
function environment(cwd) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^GIT_/i.test(name)))
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: join(cwd, '.git-no-global-config') }
}

const run = (cwd, ...args) => {
  const child = spawnSync(process.execPath, ['scripts/health.mjs', ...args], {
    cwd, env: environment(cwd), encoding: 'utf8', timeout: 90_000,
  })
  if (child.error) throw child.error
  return { status: child.status, log: child.stdout + child.stderr }
}

test('the real offline report executes the import, IPC and style checks inside node:test', () => {
  const start = performance.now()
  const args = existsSync(join(root, '.git')) ? ['--base', 'HEAD'] : []
  const { status, log } = run(root, ...args)
  const passes = Number(log.match(/Import, IPC and style checks — (\d+) passed/)?.[1])
  assert.equal(status, 0, log)
  assert.ok(passes >= 17, log)
  assert.match(log, /Unmeasured — CI, releases and live application checks/)
  console.log(`Offline health on ${process.platform} — ${passes} checks passed in ${Math.round(performance.now() - start)} ms`)
})

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'health project-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  const write = (name, data) => {
    const path = join(cwd, name)
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, data)
  }
  const scripts = { ...manifest.scripts, 'check:imports': 'node --test scripts/probe.test.mjs' }
  const save = () => write('package.json', JSON.stringify({ scripts }))
  // Only the probe is runnable. Inventory entries must never execute.
  for (const command of Object.values(scripts)) {
    for (const word of command.split(/\s+/)) {
      if (/^(?:dist\/scripts\/|scripts\/|vitest\.)[\w.-]+$/.test(word)) {
        write(word.replace(/^dist\/scripts\/(.+)\.js$/, 'scripts/$1.ts'), 'throw Error("manual check executed")')
      }
    }
  }
  for (const name of ['health.mjs', 'health-growth.mjs']) {
    copyFileSync(join(root, 'scripts', name), join(cwd, 'scripts', name))
  }
  write('scripts/probe.test.mjs', "import test from 'node:test'\ntest('checked', () => {})\n")
  save()
  const git = (...args) => execFileSync('git', args, {
    cwd, encoding: 'utf8',
    env: environment(cwd),
  }).trim()
  const report = (...args) => {
    const { status, log } = run(cwd, ...args)
    assert.equal(status, 0, log)
    return log
  }
  const fails = (reason, ...args) => {
    const { status, log } = run(cwd, ...args)
    assert.equal(status, 1, log)
    assert.match(log, reason)
  }
  return { cwd, write, git, report, fails, save, scripts }
}

test('inventory checks all entries without running scenarios and propagates invariant failures', t => {
  const { cwd, write, scripts, save, report, fails } = fixture(t)
  const original = scripts.smoke
  const probe = scripts['check:imports']
  assert.match(report(), /Inventory only — \d+ classified scenarios, \d+ entry files/)
  delete scripts.smoke
  save()
  fails(/Missing package script smoke/)
  scripts.smoke = original
  scripts['wsl:future-check'] = 'node scripts/absent.mjs --use-fixture'
  save()
  fails(/Missing regular entry scripts\/absent.mjs/)
  write('scripts/absent.mjs', 'throw Error("not a fast check")')
  assert.match(report(), /Manual review needed for new script "wsl:future-check"/)
  scripts.smoke = 'node scripts/../test.mjs'
  save()
  fails(/Unsupported check entry/)
  scripts.smoke = 'node dist/scripts/smoke.js | echo ok'
  save()
  fails(/Unsupported check clause/)
  scripts.smoke = original
  scripts['check:imports'] = 'node --test scripts/probe.test.mjs && echo ok'
  save()
  fails(/Expected check:imports/)
  scripts['check:imports'] = probe
  save()
  write('scripts/probe.test.mjs', "import test from 'node:test'\ntest.skip('nothing', () => {})")
  fails(/executed no passing tests/)
  write('scripts/probe.test.mjs', "import test from 'node:test'\ntest('broken', () => { throw Error('deliberate failure') })")
  fails(/deliberate failure/)
  assert.ok(!existsSync(join(cwd, 'node_modules')))
  assert.ok(!existsSync(join(cwd, 'pnpm-lock.yaml')))
})

const content = (n, value = 'line') => Array(n).fill(value).join('\r\n')

test('comparison preserves the index and distinguishes missing bases, renames and net growth', t => {
  const { cwd, write, git, report, fails } = fixture(t)
  git('init', '-q', '-b', 'main')
  git('config', 'diff.renames', 'copies')
  write('.gitignore', 'src/ignored.ts\n')
  write('src/cross.ts', content(1500))
  write('src/plain.ts', content(1600, 'plain'))
  write('src/old name.ts', content(1750, 'rename'))
  write('src/huge.ts', content(1900, 'shrink'))
  write('src/old empty.ts', '')
  write('asset.png', Buffer.from([0, 1, 2]))
  write('src/binary-base.ts', Buffer.from([0, 1, 2]))
  git('add', '.')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'base')
  const missing = report()
  assert.match(missing, /Comparison unavailable/)
  assert.doesNotMatch(missing, /0 changed paths/)
  fails(/Cannot compare explicit base/, '--base', '--help')
  fails(/Usage/, '--base')
  git('update-ref', 'refs/remotes/origin/main', 'HEAD')
  const index = resolve(cwd, git('rev-parse', '--git-path', 'index'))
  const snapshot = () => [statSync(index).mtimeMs, readFileSync(index)]
  const pristine = snapshot()
  utimesSync(join(cwd, 'src/plain.ts'), 1000, 1000)
  utimesSync(join(cwd, 'asset.png'), 1000, 1000)
  assert.match(report(), /0 changed paths/)
  assert.deepEqual(snapshot(), pristine)

  write('src/old empty.ts', content(1501))
  git('add', 'src/old empty.ts')
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', 'branch edit')
  assert.match(report('--base', 'HEAD'), /0 changed paths/)
  git('mv', 'src/old name.ts', 'src/new name.ts')
  write('src/new name.ts', content(1801, 'rename'))
  // These untracked files are new even though the base has blobs at both paths.
  write('src/old name.ts', content(1790, 'replacement'))
  git('rm', '-q', '--cached', 'src/binary-base.ts')
  write('src/binary-base.ts', content(1600))
  write('src/copy.ts', content(1600, 'plain'))
  write('src/cross.ts', content(1501))
  git('add', 'src/cross.ts', 'src/copy.ts')
  write('src/plain.ts', content(1650, 'plain'))
  write('src/huge.ts', content(1600, 'shrink'))
  write('src/edge.ts', content(1500))
  write('src/new file.py', content(1501))
  write('resources/pr-workflows/tool.mjs', 'x\n'.repeat(1501))
  write('src/x.suite.ts', content(1501))
  write('src/main/fixtures/other.ts', content(1501))
  write('scripts/desktop-check.mjs', content(1501))
  for (const path of ['src/ignored.ts', 'src/generated/file.ts', 'vendor/test.ts', 'dist/large.js', 'src/x.d.ts']) {
    write(path, content(1502))
  }
  write('src/binary.ts', '\0' + content(1501))
  write('src/oversize.ts', 'x\n'.repeat(530_000))
  git('init', '-q', 'nested')
  if (process.platform !== 'win32') symlinkSync('cross.ts', join(cwd, 'src/link.ts'))
  const dirty = snapshot()
  const log = report()
  assert.match(log, /Production — 8 size notices/)
  assert.match(log, /"src\/old name.ts"  1790 lines, new path/)
  assert.match(log, /"src\/binary-base.ts"  1600 lines, new path/)
  assert.match(log, /"src\/old empty.ts"  0 → 1501/)
  assert.match(log, /Tests — 3 size notices/)
  assert.match(log, /"src\/new name.ts"  1750 → 1801 \(\+51\)/)
  assert.match(log, /"src\/cross.ts"  1500 → 1501 \(\+1\)/)
  assert.match(log, /"src\/copy.ts"  1600 lines, new path/)
  assert.match(log, /"src\/new file.py"/)
  assert.match(log, /"resources\/pr-workflows\/tool.mjs"/)
  assert.match(log, /Not measured/)
  assert.deepEqual(snapshot(), dirty)
})
