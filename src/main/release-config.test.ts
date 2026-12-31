import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { load } from 'js-yaml'
import { checkMacPty, macBundles } from '../../scripts/mac-pty-audit.js'

test('both macOS outputs need executable terminal helpers, even with another native candidate', async () => {
  const { build } = JSON.parse(await readFile('package.json', 'utf8'))
  const roots = macBundles(build)
  assert.deepEqual(roots.sort(), ['mac', 'mac-arm64'].map(folder => join('release', folder, 'Copilot CLI Desktop.app')).sort())
  const files = new Map<string, { isFile(): boolean; mode: number }>()
  const inspect = (path: string) => files.get(path)
  const app = 'renamed.app'
  const file = (dir: string, name: string) =>
    join(app, 'Contents', 'Resources', 'app.asar.unpacked', 'node_modules', 'node-pty', dir, name)
  const module = (dir: string) => files.set(file(dir, 'pty.node'), { isFile: () => true, mode: 0o644 })
  const helper = (dir: string, mode = 0o755, regular = true) =>
    files.set(file(dir, 'spawn-helper'), { isFile: () => regular, mode })
  const audit = () => checkMacPty(app, inspect)
  checkMacPty('win-unpacked', () => assert.fail('traversed non-Mac package'))
  checkMacPty('linux-unpacked', () => assert.fail('traversed non-Mac package'))
  for (const root of roots) assert.throws(() => checkMacPty(root, inspect), /Missing packaged/)
  const arm = 'prebuilds/darwin-arm64', intel = 'prebuilds/darwin-x64'
  module(arm)
  helper(arm)
  assert.throws(audit, /darwin-x64/)
  module(intel)
  assert.throws(audit, /spawn-helper/)
  for (const mode of [0o644, 0o641, 0o744]) {
    helper(intel, mode)
    assert.throws(audit, /spawn-helper/)
  }
  helper(intel, 0o777, false)
  assert.throws(audit, /spawn-helper/)
  helper(intel)
  audit()
  module('build/Release')
  assert.throws(audit, /build\/Release/)
  helper('build/Release')
  helper(arm, 0o644)
  assert.throws(audit, /darwin-arm64/)
  files.clear()
  module('build/Debug')
  helper('build/Debug')
  audit()
})

interface PackageBuildConfig {
  scripts?: Record<string, unknown>
  build?: {
    electronFuses?: Record<string, unknown>
    files?: unknown[]
    publish?: Array<{ provider?: unknown; owner?: unknown; repo?: unknown }>
    nsis?: { artifactName?: unknown }
  }
}

test('release configuration keeps the GitHub updater feed, asset name, and package audit aligned', async () => {
  const manifest = JSON.parse(await readFile('package.json', 'utf8')) as PackageBuildConfig
  assert.deepEqual(manifest.build?.publish, [{
    provider: 'github',
    owner: 'xuemin-liu',
    repo: 'copilot-cli-desktop',
  }])
  assert.equal(manifest.build?.nsis?.artifactName, 'Copilot-CLI-Desktop-Setup-${version}.${ext}')
  assert.match(String(manifest.scripts?.['pack:win']), /audit-package/)
  assert.match(String(manifest.scripts?.['pack:win']), /package-smoke/)
  assert.match(String(manifest.scripts?.['dist:win']), /audit-package/)
  assert.match(String(manifest.scripts?.['dist:win']), /package-smoke/)
  assert.match(String(manifest.scripts?.['dist:win']), /--publish never/)
  assert.deepEqual(manifest.build?.electronFuses, {
    resetAdHocDarwinSignature: true,
    runAsNode: false,
    enableCookieEncryption: true,
    enableNodeOptionsEnvironmentVariable: false,
    enableNodeCliInspectArguments: false,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    loadBrowserProcessSpecificV8Snapshot: false,
    grantFileProtocolExtraPrivileges: true,
  })
  assert.ok(manifest.build?.files?.includes('!dist/**/*.test.js'))
  assert.ok(manifest.build?.files?.includes('!dist/**/*.map'))
})

test('release workflows build on GitHub, attest their files and always create a draft first', async () => {
  const workflow = await readFile('.github/workflows/release.yml', 'utf8')
  const unix = await readFile('.github/workflows/release-unix.yml', 'utf8')
  // The signature status and update metadata must be checked even when the build is unsigned.
  assert.match(workflow, /draft: true/)
  assert.doesNotMatch(workflow, /draft: false/)
  assert.match(workflow, /overwrite_files: false/)
  assert.ok(workflow.includes("generate_release_notes: ${{ steps.windows.outputs.new_release == 'true' }}"))
  assert.ok(workflow.includes('previous_tag: ${{ steps.windows.outputs.previous }}'))
  assert.doesNotMatch(unix, /gh release upload .*--clobber/)
  assert.match(workflow, /Get-AuthenticodeSignature/)
  assert.match(workflow, /'Valid' } else { 'NotSigned' }/)
  assert.match(workflow, /latest\.yml does not contain/)
  // Only the checked release target can publish or sign. A published release is never changed in place.
  assert.match(workflow, /^permissions:\r?\n {2}contents: read\r?\n/m)
  assert.match(workflow, /needs\.order\.outputs\.release == 'true' && secrets\.WINDOWS_CSC_LINK/)
  assert.doesNotMatch(workflow, /github\.ref_type == 'tag' && secrets\./)
  assert.match(workflow, /Refuse to change a published release/)
  assert.match(workflow, /Could not list releases to check/)
  // A manual macOS/Linux run must start on the tag it builds, because its attestation records the run's own commit.
  assert.match(unix, /"\$GITHUB_REF" != "refs\/tags\/\$RELEASE_TAG"/)
  // A failed command in a multi-line PowerShell step fails the step, not just the last command.
  assert.match(workflow, /\$PSNativeCommandUseErrorActionPreference = \$true\r?\n {10}corepack pnpm typecheck/)
  for (const file of [workflow, unix]) {
    assert.match(file, /uses: actions\/attest@[0-9a-f]{40}/)
    assert.doesNotMatch(file, /uses:\s+[^\s]+@v\d/)
  }
})

type ReleaseStep = { uses?: string; if?: string; with?: Record<string, unknown> }
type ReleaseJobs = Record<string, { steps?: ReleaseStep[] }>

async function releaseJobs(file: string): Promise<ReleaseJobs> {
  const workflow = load(await readFile(`.github/workflows/${file}`, 'utf8')) as { jobs: ReleaseJobs }
  return workflow.jobs
}

function actionName(step: ReleaseStep) {
  return step.uses?.split('@', 1)[0]?.toLowerCase()
}

function assertStagingRetention(file: string, jobs: ReleaseJobs) {
  for (const [job, { steps = [] }] of Object.entries(jobs)) {
    for (const [index, step] of steps.entries()) {
      const action = actionName(step)
      if (action !== 'actions/upload-artifact' && action !== 'actions/upload-artifact/merge') continue
      const days = step.with?.['retention-days']
      assert.ok(days === 1 || days === '1',
        `${file} ${job} step ${index + 1} (${step.uses}) must set retention-days: 1 for release staging`)
    }
  }
}

function assertWindowsHandoff(jobs: ReleaseJobs) {
  const upload = jobs.build?.steps?.find(step =>
    actionName(step) === 'actions/upload-artifact' && step.with?.name === 'windows-release')
  assert.ok(upload, 'build must upload windows-release')
  const steps = jobs.publish?.steps ?? []
  const download = steps.findIndex(step =>
    actionName(step) === 'actions/download-artifact' &&
    step.with?.name === 'windows-release' && step.with.path === 'release')
  assert.ok(download >= 0, 'publish must download windows-release into release')
  assert.equal(steps[download]?.if, "steps.windows.outputs.skip != 'true'",
    'publish must skip the download only when the draft has all Windows files')
  for (const consumer of ['actions/attest', 'softprops/action-gh-release']) {
    assert.ok(steps.findIndex(step => actionName(step) === consumer) > download,
      `publish must download windows-release before ${consumer}`)
  }
}

test('temporary release archives expire after one day', async () => {
  // Direct artifact uploads in release*.yml / release*.yaml are staging. Classify any future
  // diagnostic uploads separately here so their retention stays independent of packaging.
  for (const file of await readdir('.github/workflows')) {
    if (/^release.*\.ya?ml$/i.test(file)) assertStagingRetention(file, await releaseJobs(file))
  }
})

test('each additional pinned upload or merge needs its own one-day retention', async () => {
  const jobs = await releaseJobs('release.yml')
  for (const action of ['actions/upload-artifact', 'Actions/Upload-Artifact/Merge']) {
    const inputs: Record<string, unknown> = { name: 'extra-release' }
    jobs.extra = { steps: [{ uses: `${action}@${'a'.repeat(40)}`, with: inputs }] }
    const check = () => assertStagingRetention('release.yml', jobs)
    assert.throws(check, /extra step 1 .*retention-days: 1/)
    inputs['retention-days'] = 2
    assert.throws(check, /extra step 1 .*retention-days: 1/)
    inputs['retention-days'] = '1'
    check()
  }
})

test('Windows publish downloads the staged archive before using it', async () => {
  const jobs = await releaseJobs('release.yml')
  assertWindowsHandoff(jobs)
  const steps = jobs.publish?.steps ?? []
  const download = steps.find(step =>
    actionName(step) === 'actions/download-artifact' && step.with?.name === 'windows-release')
  assert.ok(download?.with)
  download.with.path = 'elsewhere'
  assert.throws(() => assertWindowsHandoff(jobs), /into release/)
  download.with.path = 'release'
  const late = [...steps.filter(step => step !== download), download]
  assert.throws(() => assertWindowsHandoff({ ...jobs, publish: { steps: late } }), /before actions\/attest/)

  download.if = "steps.windows.outputs.skip == 'true'"
  assert.throws(() => assertWindowsHandoff(jobs), /skip the download/)
  delete download.if
  assert.throws(() => assertWindowsHandoff(jobs), /skip the download/)
})

test('releasing waits for all CI platforms and runs once a day or on request, never for a merge alone', async () => {
  const ci = load(await readFile('.github/workflows/ci.yml', 'utf8')) as {
    on: { push: unknown; schedule: { cron: string }[]; workflow_dispatch: { inputs: { release: { type: string; default: boolean } } } }
    jobs: Record<string, { needs: string; if: string; permissions: unknown; concurrency: unknown
      steps: { uses?: string; with?: Record<string, unknown>; run?: string; env?: Record<string, string> }[] }>
  }
  assert.equal(ci.on.schedule.length, 1)
  assert.match(ci.on.schedule[0]!.cron, /^\d+ \d+ \* \* \*$/, 'once a day')
  const { type, default: preset } = ci.on.workflow_dispatch.inputs.release
  assert.deepEqual({ type, preset }, { type: 'boolean', preset: false })
  const release = ci.jobs['release-main']!
  assert.equal(release.needs, 'test')
  assert.equal(release.if, "(github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.release == true)) && github.ref == 'refs/heads/main' && vars.RELEASE_ON_MAIN == 'true' && vars.RELEASE_AUTO_PUBLISH == 'true'")
  // The whole history: a tested commit behind main is compared with main and with earlier releases.
  assert.equal(release.steps.find(step => step.uses?.startsWith('actions/checkout@'))?.with?.['fetch-depth'], 0)
  assert.equal(release.steps.at(-1)!.env?.RELEASE_DISPATCH, '${{ inputs.release }}')
  assert.deepEqual(release.permissions, { contents: 'write', actions: 'write' })
  assert.deepEqual(release.concurrency, { group: 'release-main', 'cancel-in-progress': false })
  assert.match(release.steps.at(-1)!.run!, /node scripts\/release.mjs release-main/)
  assert.doesNotMatch(JSON.stringify(release.steps), /pnpm install|download-artifact/)
})

const requiredJobs = [
  'test (windows-latest, 1, 3)', 'test (windows-latest, 2, 3)', 'test (windows-latest, 3, 3)',
  'test (ubuntu-latest, 1, 2)', 'test (ubuntu-latest, 2, 2)',
  'test (macos-latest, 1, 2)', 'test (macos-latest, 2, 2)',
]

type ResultStep = ReleaseStep & { id?: string; run?: string; env?: Record<string, string> }
async function ciResult() {
  const ci = load(await readFile('.github/workflows/ci.yml', 'utf8')) as {
    on: Record<string, unknown>
    jobs: {
      test: { if: string; 'continue-on-error'?: boolean }
      result: {
        name: string; if: string; needs: string; permissions: unknown; steps: ResultStep[]
        env: Record<string, string>; 'timeout-minutes': number; 'continue-on-error'?: boolean
      }
    }
  }
  return ci
}

test('CI reports one full result on pushes, daily runs, dispatches and forks, checking only the merge lock on duplicate PR runs', async () => {
  const ci = await ciResult()
  const { test: matrix, result } = ci.jobs
  const sameRepo = "github.event_name == 'pull_request' && github.event.pull_request.head.repo.full_name == github.repository"
  assert.deepEqual(Object.keys(ci.on).sort(), ['pull_request', 'push', 'schedule', 'workflow_dispatch'])
  assert.equal(matrix.if, "github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name != github.repository")
  assert.equal(matrix['continue-on-error'], undefined)
  assert.equal(result['continue-on-error'], undefined)
  assert.equal(result.name, "${{ " + sameRepo + " && 'Merge lockfile check' || 'CI summary' }}")
  assert.equal(result.if, 'always()')
  assert.equal(result.needs, 'test')
  assert.equal(result['timeout-minutes'], 5)
  assert.deepEqual(result.permissions, { actions: 'read', contents: 'read' })
  assert.deepEqual(result.env, {
    MERGE_CHECK: '${{ ' + sameRepo + ' }}',
    PR_HEAD: '${{ github.event.pull_request.head.sha }}',
  })
  const [summary, checkout, node, lock, guard] = result.steps
  assert.ok(summary && checkout && node && lock && guard)
  assert.equal(result.steps.length, 5)
  assert.equal(summary.id, 'summary')
  assert.equal(summary.if, "env.MERGE_CHECK == 'false' && !cancelled()")
  assert.deepEqual(summary.env, { TEST_RESULT: '${{ needs.test.result }}', GH_TOKEN: '${{ github.token }}' })
  for (const step of [checkout, node, lock, guard]) assert.doesNotMatch(JSON.stringify(step), /github\.token|GH_TOKEN/)
  for (const step of result.steps) {
    assert.doesNotMatch(step.run ?? '', /\$\{\{/)
    assert.ok(!('continue-on-error' in step))
  }
  assert.match(checkout.uses!, /^actions\/checkout@[a-f0-9]{40}$/)
  assert.equal(checkout.if, "env.MERGE_CHECK == 'true' && !cancelled()")
  assert.deepEqual(checkout.with, {
    ref: 'refs/pull/${{ github.event.number }}/merge',
    'persist-credentials': false, 'sparse-checkout-cone-mode': false,
    'sparse-checkout': '/package.json\n/pnpm-lock.yaml\n/pnpm-workspace.yaml\n/patches/\n',
  })
  const workspace = load(await readFile('pnpm-workspace.yaml', 'utf8')) as { patchedDependencies: Record<string, string> }
  for (const file of Object.values(workspace.patchedDependencies)) assert.match(file, /^patches\/[^/]+\.patch$/)
  assert.match(node.uses!, /^actions\/setup-node@[a-f0-9]{40}$/)
  assert.deepEqual(node.with, { 'node-version': 24, 'package-manager-cache': false })
  assert.equal(node.if, "env.MERGE_CHECK == 'true' && success() && !cancelled()")
  assert.equal(lock.if, node.if)
  assert.equal(lock.id, 'lock')
  assert.match(lock.run!, /git cat-file commit HEAD.*\n.*parents\[1\].*PR_HEAD/)
  assert.match(lock.run!, /for input in package.json pnpm-lock.yaml pnpm-workspace.yaml;.*\n.*! -f.*-L/)
  assert.match(lock.run!, /^corepack pnpm install --lockfile-only --frozen-lockfile --ignore-scripts$/m)
  assert.match(lock.run!, /git status --porcelain/)
  assert.match(guard.if!, /always\(\) && \(cancelled\(\) \|\| !\(/)
  assert.ok(guard.if!.includes("env.MERGE_CHECK == 'true' && needs.test.result == 'skipped' && steps.lock.outcome == 'success'"))
  assert.ok(guard.if!.includes("env.MERGE_CHECK == 'false' && steps.summary.outcome == 'success'"))
  assert.match(guard.run!, /exit 1/)
})

test('CI summary checks the actual attempt and rejects missing, incomplete or unsuccessful jobs', async () => {
  const { steps } = (await ciResult()).jobs.result
  const verifier = steps.find(step => step.id === 'summary')!.run!
  const source = /^node --input-type=module <<'NODE'\n([\s\S]+)\nNODE\n$/.exec(verifier)?.[1]
  assert.ok(source)
  const head = 'a'.repeat(40)
  const job = { run_id: 42, run_attempt: 2, head_sha: head, status: 'completed', conclusion: 'success' }
  const complete = requiredJobs.map(name => ({ ...job, name, started_at: '2026-12-28T11:00:00Z' }))
  const fixture = {
    TEST_RESULT: 'success', GITHUB_EVENT_NAME: 'push', GITHUB_SHA: head, GITHUB_RUN_ID: '42',
    GITHUB_RUN_ATTEMPT: '2', GITHUB_API_URL: 'https://api.example', GITHUB_REPOSITORY: 'owner/example',
  }
  // Execute the exact inline verifier with synthetic environment and responses, without a network client.
  const check = (jobs: unknown[], env = {}, status = 200, count = jobs.length, link = '') => runInNewContext(
    `(async () => {${source}})()`, {
      process: { env: { ...fixture, ...env } },
      AbortSignal, setTimeout: (resume: () => void) => resume(),
      fetch: async (url: string) => {
        assert.equal(url, 'https://api.example/repos/owner/example/actions/runs/42/attempts/2/jobs?per_page=100')
        return { ok: status === 200, status, headers: { get: () => link }, json: () => ({ jobs, total_count: count }) }
      },
    }) as Promise<void>
  const other = (name: string) => ({ ...job, name, status: 'in_progress', conclusion: null })
  await check([...complete, other('CI summary'), other('release-main')])
  await check(complete, { GITHUB_EVENT_NAME: 'workflow_dispatch' })
  const fork = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_SHA: 'b'.repeat(40), PR_HEAD: head }
  await check(complete, fork)
  await assert.rejects(check(complete, { ...fork, PR_HEAD: '' }), /Missing head/)
  for (const TEST_RESULT of ['failure', 'cancelled', 'skipped', '']) {
    await assert.rejects(check(complete, { TEST_RESULT }), /matrix result/)
  }
  for (const conclusion of ['failure', 'cancelled', 'skipped', null]) {
    await assert.rejects(check([{ ...complete[0], conclusion }, ...complete.slice(1)]), /ended with/)
  }
  for (const change of [{ run_id: 41 }, { run_attempt: 1 }, { head_sha: fork.GITHUB_SHA }]) {
    await assert.rejects(check([{ ...complete[0], ...change }, ...complete.slice(1)], fork), /another run/)
  }
  for (const extra of [complete[0], other('test'), other('test (ubuntu-latest, 3, 3)')]) {
    await assert.rejects(check([...complete, extra]), /Unexpected or duplicate/)
  }
  await assert.rejects(check(complete.slice(1)), /Missing or unfinished/)
  await assert.rejects(check([{ ...complete[0], status: 'pending' }, ...complete.slice(1)]), /Missing or unfinished/)
  await assert.rejects(check(complete, {}, 403), /HTTP 403/)
  await assert.rejects(check(complete, {}, 200, 8), /Incomplete job list/)
  await assert.rejects(check(complete, {}, 200, 7, '<next>; rel="next"'), /Incomplete job list/)
})

test('CI runs every part of the unit tests on every system, and everything else once per system', async () => {
  const ci = load(await readFile('.github/workflows/ci.yml', 'utf8')) as {
    jobs: { test: {
      strategy: { matrix: { include: { os: string; shard: number; shards: number }[] } }
      steps: { name?: string; uses?: string; if?: string; run?: string }[]
    } }
  }
  const { strategy, steps } = ci.jobs.test
  const { include } = strategy.matrix
  assert.deepEqual(include.map(({ os, shard, shards }) => `test (${os}, ${shard}, ${shards})`), requiredJobs)
  assert.deepEqual([...new Set(include.map(entry => entry.os))].sort(), ['macos-latest', 'ubuntu-latest', 'windows-latest'])
  for (const { os } of include) {
    const entries = include.filter(entry => entry.os === os)
    assert.deepEqual(entries.map(entry => `${entry.shard}/${entry.shards}`), entries.map((_, index) => `${index + 1}/${entries.length}`), os)
  }

  const everyPart = steps.filter(step => step.name && !step.if?.includes('matrix.shard == matrix.shards'))
  assert.deepEqual(everyPart.map(step => step.name), ['Enable pinned pnpm', 'Install dependencies', 'Build', 'Unit tests'])
  assert.ok(everyPart.every(step => step.if === undefined))
  // The same command as `pnpm test`, with the part before the file pattern: Node ignores it after the pattern.
  const { scripts } = JSON.parse(await readFile('package.json', 'utf8')) as { scripts: Record<string, string> }
  const [build, once, all] = scripts.test!.split(' && ')
  assert.deepEqual([build, once], ['npm run build', 'npm run test:scripts'])
  assert.equal(everyPart.at(-1)!.run, all!.replace(' --test ', ' --test --test-shard=${{ matrix.shard }}/${{ matrix.shards }} '))
  assert.equal(steps.find(step => step.name === 'Script tests')?.run, 'corepack pnpm test:scripts')
})

test('GUI pilots report raw outcomes only on the final Windows and Linux shards and stay advisory', async () => {
  type Step = ReleaseStep & {
    name?: string
    id?: string
    run?: string
    env?: Record<string, string>
    'continue-on-error'?: boolean
    'timeout-minutes'?: number
  }
  const ci = load(await readFile('.github/workflows/ci.yml', 'utf8')) as {
    jobs: { test: { env: Record<string, string>; steps: Step[] } }
  }
  const { steps, env } = ci.jobs.test
  const timer = steps.findIndex(step => step.id === 'pilot_timer')
  assert.ok(timer >= 0)
  const [start, links, gui, report, upload, pack] = steps.slice(timer)
  assert.ok(start && links && gui && report && upload && pack)
  const both = "(runner.os == 'Windows' || runner.os == 'Linux') && matrix.shard == matrix.shards"
  assert.equal(start.if, both)
  assert.match(start.run!, /GITHUB_OUTPUT.*start=.*Date\.now/)
  assert.equal(links.id, 'links')
  assert.equal(links.if, "runner.os == 'Windows' && matrix.shard == matrix.shards")
  assert.equal(links.run, 'corepack pnpm links:check')
  assert.equal(gui.id, 'parallel_gui')
  assert.equal(gui.if, "runner.os == 'Linux' && matrix.shard == matrix.shards")
  assert.match(env.GUI_CLI_VERSION!, /^\d+\.\d+\.\d+$/)
  assert.ok(gui.run!.includes('"@github/copilot@$GUI_CLI_VERSION"'))
  assert.match(gui.run!, /tool-window-check\.mjs --desktop-control/)
  assert.equal(pack.name, 'Package (unsigned)')
  for (const step of [start, links, gui, report, upload]) {
    assert.ok(step.name)
    assert.equal(step['continue-on-error'], true, step.name)
    assert.equal(step['timeout-minutes'], step === links || step === gui ? 5 : 1, step.name)
    assert.ok(!step.run?.includes('${{'))
  }
  for (const step of steps.filter(s => s.uses)) assert.match(step.uses!, /@[a-f0-9]{40}$/)
  assert.equal(steps.find(s => s.uses?.startsWith('actions/checkout@'))?.id, 'checkout')
  assert.equal(steps.find(s => s.uses?.startsWith('actions/setup-node@'))?.id, 'node')
  assert.equal(report.id, 'pilot_report')
  assert.equal(report.if, `always() && ${both} && steps.checkout.outcome == 'success' && steps.node.outcome == 'success'`)
  assert.equal(report.run, 'node scripts/gui-pilot-report.mjs')
  assert.deepEqual(report.env, {
    LINKS_OUTCOME: '${{ steps.links.outcome }}',
    PARALLEL_GUI_OUTCOME: '${{ steps.parallel_gui.outcome }}',
    PILOT_START: '${{ steps.pilot_timer.outputs.start }}',
    JOB_STATUS: '${{ job.status }}',
    PR_HEAD_SHA: '${{ github.event.pull_request.head.sha }}',
  })
  const release = await releaseJobs('release.yml')
  const pin = release.build!.steps!.find(step => actionName(step) === 'actions/upload-artifact')!.uses
  assert.equal(upload.uses, pin)
  assert.equal(upload.if, `always() && ${both} && steps.pilot_report.outcome == 'success'`)
  assert.deepEqual(upload.with, {
    name: 'gui-pilot-${{ runner.os }}-${{ github.run_id }}-${{ github.run_attempt }}',
    path: '${{ runner.temp }}/gui-pilot.json',
    'if-no-files-found': 'error',
    'retention-days': 21,
  })
  const manifest = JSON.parse(await readFile('package.json', 'utf8'))
  assert.ok(manifest.scripts['test:scripts'].includes('scripts/gui-pilot-report.test.mjs'))
})

test('packaging stays mandatory and the final Unix jobs record the actual advisory launch result', async () => {
  type Step = ReleaseStep & {
    id?: string
    run?: string
    env?: Record<string, string>
    'timeout-minutes'?: number
    'continue-on-error'?: boolean
  }
  const ci = load(await readFile('.github/workflows/ci.yml', 'utf8')) as { jobs: { test: { steps: Step[] } } }
  const steps = ci.jobs.test.steps
  const [pack, launch, report] = steps.slice(steps.findIndex(step => step.id === 'unsigned'))
  assert.ok(pack && launch && report)
  const unix = "runner.os != 'Windows' && matrix.shard == matrix.shards"
  assert.equal(pack.if, unix)
  assert.equal(pack['continue-on-error'], undefined)
  assert.equal(pack.run, "corepack pnpm ${{ runner.os == 'macOS' && 'dist:mac' || 'dist:linux' }}")
  assert.equal(launch.id, 'package_launch')
  assert.equal(launch.if, `${unix} && steps.unsigned.outcome == 'success'`)
  assert.match(launch.run!, /dbus-run-session -- xvfb-run .*node scripts\/package-pilot\.mjs/)
  assert.match(launch.run!, /else\s+node scripts\/package-pilot\.mjs/)
  assert.equal(launch['timeout-minutes'], 5)
  assert.equal(report['timeout-minutes'], 1)
  for (const step of [launch, report]) {
    assert.equal(step['continue-on-error'], true)
    assert.doesNotMatch(step.run!, /\$\{\{|--legacy|--no-sandbox/)
  }
  assert.equal(report.if, `always() && ${unix} && steps.checkout.outcome == 'success' && steps.node.outcome == 'success'`)
  assert.equal(report.run, 'node scripts/package-pilot.mjs --report')
  assert.deepEqual(report.env, { PACKAGE_OUTCOME: '${{ steps.unsigned.outcome }}', LAUNCH_OUTCOME: '${{ steps.package_launch.outcome }}' })
  const manifest = JSON.parse(await readFile('package.json', 'utf8'))
  assert.ok(manifest.scripts['test:scripts'].split(' ').includes('scripts/package-smoke.test.mjs'))
  for (const script of ['dist:win', 'pack:win']) assert.doesNotMatch(manifest.scripts[script], /--legacy/)
})

test('automatic publication is confined to pushed tags or exact CI dispatches and follows the verified builds', async () => {
  type Job = {
    needs: string
    if: string
    outputs: Record<string, string>
    permissions: Record<string, string>
    concurrency: { group: string }
    steps: Array<{ id?: string; if?: string; run?: string; env?: Record<string, string> }>
    'timeout-minutes': number
  }
  const workflow = load(await readFile('.github/workflows/release.yml', 'utf8')) as {
    on: { push: unknown }
    jobs: { order: Job; publish: Job; finalize: Job }
  }
  const { publish, finalize } = workflow.jobs
  assert.deepEqual(workflow.on.push, { tags: ['v*'] })
  const { order } = workflow.jobs
  assert.equal(order.steps.find(step => step.id === 'target')?.if,
    "github.ref_type == 'tag' && (github.event_name == 'push' || (github.event_name == 'workflow_dispatch' && github.actor == 'github-actions[bot]' && inputs.release_commit == github.sha && vars.RELEASE_ON_MAIN == 'true' && vars.RELEASE_AUTO_PUBLISH == 'true'))")
  assert.equal(order.outputs.release, '${{ steps.target.outputs.release }}')
  assert.deepEqual(publish.needs, ['order', 'build'])
  assert.equal(publish.if, "needs.order.outputs.release == 'true'")
  assert.equal(publish.concurrency.group, 'release-draft')
  assert.equal(publish['timeout-minutes'], 10)
  const dispatch = publish.steps.find(step => step.id === 'dispatch')?.run ?? ''
  assert.match(dispatch, /X-GitHub-Api-Version: 2026-03-10/)
  assert.match(dispatch, /release-unix\.yml\/dispatches/)
  assert.match(dispatch, /\.workflow_run_id/)
  assert.equal(publish.outputs.unix_run_id, '${{ steps.dispatch.outputs.run_id }}')
  assert.equal(finalize.needs, 'publish')
  assert.equal(finalize.if, "needs.publish.result == 'success' && vars.RELEASE_AUTO_PUBLISH == 'true'")
  assert.equal(finalize.concurrency.group, 'release-finalize-${{ github.ref_name }}')
  assert.ok(finalize['timeout-minutes'] >= 195)
  assert.deepEqual(finalize.permissions, { contents: 'write', actions: 'read' })
  const finish = finalize.steps.at(-1)
  assert.equal(finish?.env?.UNIX_RUN_ID, '${{ needs.publish.outputs.unix_run_id }}')
  assert.equal(finish?.env?.RELEASE_AUTO_PUBLISH, '${{ vars.RELEASE_AUTO_PUBLISH }}')
  assert.equal(finish?.env?.RELEASE_COMMIT, '${{ inputs.release_commit }}')
  assert.equal(finish?.env?.RELEASE_ON_MAIN, '${{ vars.RELEASE_ON_MAIN }}')
  assert.equal(finish?.run, 'node scripts/release.mjs finalize')
  assert.doesNotMatch(JSON.stringify(finalize.steps), /gh release (create|upload)|action-gh-release|pnpm install/)
})


