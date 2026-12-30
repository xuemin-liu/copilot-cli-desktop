import { spawnSync } from 'node:child_process'
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

function report(line) {
  console.log(line)
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, '- ' + line + '\n')
}

function check(command, args, timeout, env = process.env) {
  const stdio = args.includes('--deep') || command === '/usr/bin/ditto' ? 'ignore' : 'inherit'
  const result = spawnSync(command, args, { env, timeout, killSignal: 'SIGKILL', stdio })
  if (result.status === 78 && args[0] === 'dist/scripts/package-smoke.js') return 'sandbox unavailable'
  if (result.error?.code === 'ETIMEDOUT') return 'timeout'
  return result.status === 0 && !result.signal && !result.error ? 'passed' : 'failed'
}

/** Inventory on this host cannot prove that another CPU can load its native code. */
export function launchPackages(platform, arch, bundles, run = check, exists = existsSync, log = report, linuxCI = false) {
  let ok = true
  let launched = false
  const attempt = (label, command, args, timeout) => {
    const start = Date.now()
    let outcome = run(command, args, timeout)
    if (linuxCI && platform === 'linux' && outcome === 'sandbox unavailable') {
      log('Default Chromium sandbox unavailable. Retrying with sandbox disabled for this CI launch only.')
      outcome = run(command, args, timeout, { ...process.env, ELECTRON_DISABLE_SANDBOX: '1' })
      label += ' (sandbox disabled, installed sandbox untested)'
    }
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

// Verify the actual downloads independently of the unpacked build folders.
export function verifyMacArchive(zip, appName, run = check, log = report) {
  const folder = mkdtempSync(join(tmpdir(), 'desktop-zip-'))
  const start = Date.now()
  try {
    const extracted = run('/usr/bin/ditto', ['-x', '-k', zip, folder], 30_000)
    const result = extracted === 'passed'
      ? run('/usr/bin/codesign', ['--verify', '--deep', '--strict', join(folder, appName)], 20_000)
      : 'extraction ' + extracted
    log(`${zip} signature — ${result} (${Date.now() - start} ms)`)
    return result === 'passed'
  } finally { rmSync(folder, { recursive: true, force: true }) }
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
    const { version, build } = JSON.parse(readFileSync('package.json', 'utf8'))
    const roots = mac
      ? (await import('../dist/scripts/mac-pty-audit.js')).macBundles(build)
      : ['release/linux-unpacked']
    report(host + (ELECTRON_DISABLE_SANDBOX ? ' — sandbox disabled for CI' : ' — default sandbox settings'))
    const linuxCI = process.env.GITHUB_ACTIONS === 'true' && process.env.RUNNER_OS === 'Linux'
    if (!launchPackages(process.platform, process.arch, roots, check, existsSync, report, linuxCI)) process.exitCode = 1
    if (mac) {
      for (const arch of ['arm64', 'x64']) {
        const file = join(build.directories.output, `Copilot-CLI-Desktop-${version}-${arch}.zip`)
        if (!verifyMacArchive(file, build.productName + '.app')) process.exitCode = 1
      }
    }
  }
}
