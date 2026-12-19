import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { load } from 'js-yaml'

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

test('main tagging waits for all CI platforms and only runs on opted-in main pushes', async () => {
  const ci = load(await readFile('.github/workflows/ci.yml', 'utf8')) as {
    jobs: Record<string, { needs: string; if: string; permissions: unknown; concurrency: unknown; steps: { run?: string }[] }>
  }
  const release = ci.jobs['release-main']!
  assert.equal(release.needs, 'test')
  assert.equal(release.if, "github.event_name == 'push' && github.ref == 'refs/heads/main' && vars.RELEASE_ON_MAIN == 'true' && vars.RELEASE_AUTO_PUBLISH == 'true'")
  assert.deepEqual(release.permissions, { contents: 'write', actions: 'write' })
  assert.deepEqual(release.concurrency, { group: 'release-main', 'cancel-in-progress': false })
  assert.match(release.steps.at(-1)!.run!, /node scripts\/release.mjs release-main/)
  assert.doesNotMatch(JSON.stringify(release.steps), /pnpm install|download-artifact/)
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


