import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, readFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function report(line) {
  console.log(line)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, '- ' + line + '\n')
}

function check(command, args, timeout) {
  const result = spawnSync(command, args, { timeout, killSignal: 'SIGKILL', stdio: 'inherit' })
  if (result.error?.code === 'ETIMEDOUT') return 'timeout'
  return result.status === 0 && !result.signal && !result.error ? 'passed' : 'failed'
}

/** Inventory on this host cannot prove that another CPU can load its native code. */
export function launchPackages(platform, arch, bundles, run = check, exists = existsSync, log = report) {
  let ok = true
  let launched = false
  const attempt = (label, command, args, timeout) => {
    const start = Date.now()
    const outcome = run(command, args, timeout)
    log(`${label} — ${outcome} (${Date.now() - start} ms)`)
    if (outcome !== 'passed') ok = false
  }
  for (const root of bundles) {
    const mac = platform === 'darwin'
    const target = mac ? basename(dirname(root)) : 'linux'
    const executable = mac ? join(root, 'Contents/MacOS/Copilot CLI Desktop') : join(root, 'copilot-cli-desktop')
    if (!exists(executable)) {
      log(`${root} — missing expected executable`)
      ok = false
      continue
    }
    if (mac) {
      attempt(`${root} host file inventory`, process.execPath, ['dist/scripts/audit-package.js', root], 20_000)
      const framework = join(root, 'Contents/Frameworks/Electron Framework.framework/Versions/A/Electron Framework')
      attempt(`${root} framework signature`, '/usr/bin/codesign', ['--verify', framework], 15_000)
      const native = arch === 'x64' ? 'mac' : 'mac-' + arch
      if (target !== native && target !== 'mac-universal') {
        log(`${root} — launch untested on ${arch} host`)
        continue
      }
    }
    // Still try the actual executable when the read-only signature check fails.
    launched = true
    attempt(`${root} packaged launch and smoke exit`, process.execPath, ['dist/scripts/package-smoke.js', executable], 75_000)
  }
  if (!launched && ok) log('No host-native launch on this architecture')
  return launched && ok
}

export function packageResult(packaging, launch) {
  if (packaging !== 'success') return `Packaging ${packaging}, launch skipped`
  return `Packaged launch step ${launch}`
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { GITHUB_SHA, PACKAGE_OUTCOME, LAUNCH_OUTCOME, ELECTRON_DISABLE_SANDBOX } = process.env
  const host = `${GITHUB_SHA ?? 'local'} ${process.platform} ${process.arch}`
  if (process.argv[2] === '--report') {
    report(host + ' — ' + packageResult(PACKAGE_OUTCOME, LAUNCH_OUTCOME))
  } else {
    const mac = process.platform === 'darwin'
    if (!mac && process.platform !== 'linux') throw new Error('Expected Linux or macOS')
    const roots = mac
      ? (await import('../dist/scripts/mac-pty-audit.js')).macBundles(JSON.parse(readFileSync('package.json', 'utf8')).build)
      : ['release/linux-unpacked']
    report(host + (ELECTRON_DISABLE_SANDBOX ? ' — sandbox disabled for CI' : ' — default sandbox settings'))
    if (!launchPackages(process.platform, process.arch, roots)) process.exitCode = 1
  }
}
