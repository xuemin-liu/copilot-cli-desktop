import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { regularFile, reportGrowth } from './health-growth.mjs'

// Groups describe where to start. Some desktop checks also need a CLI or Git.
const scenarios = {
  'Windows with WSL': [
    'wsl:check', 'wsl:worktree-check', 'wsl:clone-check', 'wsl:cli-invite-check', 'wsl:side-chat-check',
  ],
  'CLI or local fixtures': [
    'smoke', 'cli:smoke', 'fork:smoke', 'other-cli:check', 'review-meeting-copilot:check',
    'review-meeting-copilot-paths:check', 'meeting-wake:check', 'popout:check', 'meeting:check',
    'activity:check', 'checkpoints:check',
  ],
  'Node and build tools': [
    'workflow:check', 'migration:smoke', 'myterminal:check', 'meeting-binding:check',
    'pr-loop-containment:check',
  ],
  'Desktop or display': [
    'workflow-version:check', 'renderer-recovery:check', 'usage:check', 'paste:check',
    'clipboard:smoke', 'links:check', 'dialog:check', 'close-confirm:check', 'window-recovery:check',
    'file-viewer:check', 'stopped-notice:check', 'conversation:check', 'sidebar:check', 'git:check',
    'git-panel:check', 'git-panel-app:check', 'project-tools:check', 'documents:check',
    'tool-window:check', 'terminal-tools:check', 'session-switch:check', 'session-name:check',
    'terminal-scroll:check', 'skills-picker:check', 'pr-workflows:check', 'review-meeting:check',
    'reviewer-removal:check', 'meeting-strip:check', 'other-cli-settings:check',
    'desktop-control:check', 'desktop-session:check', 'browser-certificate:check',
    'browser-discovery:check', 'recording:check', 'browser-state:check', 'browser-viewer:check',
    'browser-viewport:check', 'browser-unattended:check', 'migration:check', 'browser:check',
  ],
}
const otherScripts = new Set([
  'clean', 'build', 'icon', 'check:imports', 'typecheck', 'start', 'dev', 'test', 'test:scripts',
  'release', 'side-chat:preview', 'cli', 'pack:win', 'dist:win', 'dist:mac', 'dist:linux', 'health',
  'app:checks',
])

function entry(path) {
  if (!/^(?:(?:dist\/)?(?:src|scripts)\/[\w./-]+|vitest\.[\w.-]+)\.(?:[cm]?[jt]sx?)$/.test(path)
      || path.split('/').some(part => !part || part === '.' || part === '..')) {
    throw new Error(`Unsupported check entry ${JSON.stringify(path)}`)
  }
  const candidates = path.startsWith('dist/') && path.endsWith('.js')
    ? ['.ts', '.tsx'].map(ext => path.slice(5, -3) + ext)
    : [path]
  const file = candidates.find(regularFile)
  if (!file) throw new Error(`Missing regular entry ${candidates.join(' or ')}`)
  return file
}

// Recognize this project's clauses, never run them or interpret shell syntax.
function entries(clause) {
  const [tool, ...args] = clause.trim().split(/\s+/)
  if (tool === 'vitest' && args.length === 3 && args[0] === 'run' && args[1] === '--config') {
    return [entry(args[2])]
  }
  if (tool === 'node') {
    if (args[0] === '--test') {
      args.shift()
      if (/^--test-timeout=\d+$/.test(args[0])) args.shift()
      if (args.length) return args.map(entry)
    } else if (args.length && args.slice(1).every(arg => /^--[\w-]+(?:=[\w.-]+)?$/.test(arg))) {
      return [entry(args[0])]
    }
  }
  throw new Error(`Unsupported check clause ${JSON.stringify(clause)}`)
}

function inventory(scripts) {
  const files = new Set()
  const known = new Set(Object.values(scenarios).flat())
  let builds = 0
  for (const name of known) {
    if (!Object.hasOwn(scripts, name)) throw new Error(`Missing package script ${name}`)
  }
  for (const [name, command] of Object.entries(scripts)) {
    if (otherScripts.has(name)) continue
    if (!known.has(name)) {
      console.log(`Manual review needed for new script ${JSON.stringify(name)}`)
      if (!/(?:^|[:-])(?:check|smoke)(?:$|[:-])/.test(name)) continue
    }
    const clauses = command.split('&&').map(s => s.trim())
    if (clauses[0] === 'npm run build') {
      if (!scripts.build) throw new Error('Missing package script build')
      clauses.shift()
      builds++
    }
    if (!clauses.length) throw new Error(`No check entry for ${name}`)
    for (const clause of clauses) for (const file of entries(clause)) files.add(file)
  }
  console.log(`Inventory only — ${known.size} classified scenarios, ${files.size} entry files, ${builds} inline builds`)
  console.log(Object.entries(scenarios).map(([name, list]) => `${name} (${list.length})`).join(' · '))
}

function fastChecks(command) {
  const [tool, flag, ...paths] = (command ?? '').trim().split(/\s+/)
  if (tool !== 'node' || flag !== '--test' || !paths.length || !paths.every(file => /\.test\.(?:ts|mjs)$/.test(file))) {
    throw new Error('Expected check:imports to be node --test followed by test files')
  }
  const env = { ...process.env }
  // A nested node:test invocation otherwise skips every file and exits zero.
  delete env.NODE_TEST_CONTEXT
  const run = spawnSync(process.execPath, ['--test', '--test-reporter=tap', ...paths.map(entry)], {
    env, encoding: 'utf8', timeout: 60_000,
  })
  if (run.error) throw run.error
  const passed = Number(run.stdout.match(/^# pass (\d+)\r?$/m)?.[1])
  const total = Number(run.stdout.match(/^# tests (\d+)\r?$/m)?.[1])
  if (run.status !== 0 || !passed || passed !== total) {
    process.stderr.write(run.stdout + run.stderr)
    throw new Error('check:imports failed, skipped checks or executed no passing tests')
  }
  console.log(`Import, IPC and style checks — ${passed} passed`)
}

try {
  const args = process.argv.slice(2)
  if (args.length && (args.length !== 2 || args[0] !== '--base' || !args[1])) {
    throw new Error('Usage: node scripts/health.mjs [--base <revision>]')
  }
  process.chdir(resolve(import.meta.dirname, '..'))
  const { scripts } = JSON.parse(readFileSync('package.json', 'utf8'))
  inventory(scripts)
  fastChecks(scripts['check:imports'])
  reportGrowth(args[1])
  console.log('Unmeasured — CI, releases and live application checks. See PROJECT_HEALTH.md.')
} catch (error) {
  console.error(`Health check failed — ${error.message}`)
  process.exitCode = 1
}
