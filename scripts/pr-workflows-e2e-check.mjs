// End-to-end verification of multi-CLI PR workflow skill provisioning, environment wiring, one-shot reviewer execution,
// remote Gitea forge evidence verification (incomplete -> retry findings -> pre-push barrier -> round 2 worktree reuse -> approved),
// and clean worktree teardown inside the real Electron app.
import './check-electron-output.mjs'
import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const artifacts = resolve('test-results/pr-workflows-e2e')
const delay = (ms) => new Promise((accept) => setTimeout(accept, ms))

function mcpPost(urlStr, body, sessionId) {
  const parsed = new URL(urlStr)
  return new Promise((resolveReq, rejectReq) => {
    const payload = JSON.stringify(body)
    const req = request(
      {
        host: parsed.hostname,
        port: Number(parsed.port),
        path: `${parsed.pathname}${parsed.search}`,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
          connection: 'close',
          ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
        },
      },
      (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolveReq({
            status: res.statusCode ?? 0,
            sessionId: res.headers['mcp-session-id'] ?? null,
            json: text ? JSON.parse(text) : null,
          })
        })
      },
    )
    req.on('error', rejectReq)
    req.end(payload)
  })
}

if (!process.versions.electron) {
  await mkdir(artifacts, { recursive: true })
  await writeFile(join(artifacts, 'result.json'), JSON.stringify({ passed: false }))
  const base = process.env.CHECK_TMP ?? tmpdir()
  await mkdir(base, { recursive: true })
  const directory = await mkdtemp(join(base, 'pr-workflows-e2e-'))
  let timer
  try {
    const bin = join(directory, 'bin')
    await mkdir(bin, { recursive: true })
    const stubScript = join(directory, 'agy-stub.mjs')
    await writeFile(
      stubScript,
      [
        "import { execFileSync } from 'node:child_process'",
        "import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'",
        "import { join } from 'node:path'",
        'const args = process.argv.slice(2)',
        "if (args[0] === 'models') process.exit(0)",
        "if (args.includes('--version')) { console.log('agy 2.0.99-e2e'); process.exit(0) }",
        "if (args.includes('--help')) {",
        "  console.log('Usage: agy [options]\\n  --dangerously-skip-permissions\\n  --add-dir <dir>\\n  --prompt-interactive <prompt>\\n  --print <prompt>\\n  --conversation <id>\\n  --mode <mode>\\n  --model <model>')",
        '  process.exit(0)',
        '}',
        'const dumpDir = process.env.E2E_STUB_DUMP_DIR',
        'const dumpPid = process.env.E2E_WRAPPER_PID || String(process.pid)',
        'const isOneShot = args.includes("--print")',
        'let behavior = { mode: "silent" }',
        'if (process.env.E2E_STUB_BEHAVIOR_FILE) {',
        '  try { behavior = JSON.parse(readFileSync(process.env.E2E_STUB_BEHAVIOR_FILE, "utf8")) } catch {}',
        '}',
        'if (dumpDir) {',
        '  mkdirSync(dumpDir, { recursive: true })',
        '  writeFileSync(join(dumpDir, `agy-${dumpPid}.json`), JSON.stringify({',
        '    pid: Number(dumpPid),',
        '    cwd: process.cwd(),',
        '    args,',
        '    isOneShot,',
        '    mode: behavior.mode,',
        '    prTools: process.env.COPILOT_DESKTOP_PR_TOOLS ?? null,',
        '    prState: process.env.COPILOT_DESKTOP_PR_STATE ?? null,',
        '    seatReceipt: process.env.COPILOT_DESKTOP_SEAT_RECEIPT ?? null,',
        '    allowHttpOrigin: process.env.COPILOT_DESKTOP_ALLOW_HTTP_ORIGIN ?? null,',
        '  }, null, 2))',
        '}',
        'if (!isOneShot) {',
        '  setInterval(() => {}, 10_000)',
        '} else {',
        '  const runOneShot = async () => {',
        '    const prompt = args[args.indexOf("--print") + 1]',
        '    const briefPath = /"([^"]+reviewer-brief[.]md)"/.exec(prompt)?.[1]',
        '    const briefText = readFileSync(briefPath, "utf8")',
        '    if (behavior.verify) {',
        '      const cfg = JSON.parse(readFileSync(process.env.COPILOT_DESKTOP_SEAT_RECEIPT, "utf8"))',
        '      const attempt = /pr-verify[.]mjs" ([a-f0-9]+) report/.exec(briefText)?.[1]',
        '      if (!attempt || attempt !== cfg.attempt || cfg.verificationMode !== "deep") throw new Error("Wrong verification brief")',
        '      const verify = (...args) => execFileSync(process.execPath, [join(process.env.COPILOT_DESKTOP_PR_TOOLS, "pr-verify.mjs"), attempt, ...args], { encoding: "utf8" })',
        '      const { port, verificationMode, ...identity } = cfg',
        '      const report = { sequence: 1, identified: 1, verifying: 1, confirmed: 0, disproved: 0, inconclusive: 0, tests: [] }',
        '      for (const wrong of [{ seatToken: "0".repeat(64) }, { round: 0 }, { head: cfg.base }, { base: cfg.head }, { attempt: "stale" }, { generation: "stale" }, { kind: "approved" }]) {',
        '        const answer = await fetch(`http://127.0.0.1:${port}/pr-seat-progress`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...identity, report, ...wrong }) })',
        '        if (answer.status !== 400) throw new Error("Bad progress accepted")',
        '      }',
        '      verify("report", "1", "1", "1", "0", "0", "0")',
        '      for (let i = 0; i < 400 && !existsSync(behavior.observed); i++) await new Promise(r => setTimeout(r, 50))',
        '      if (!existsSync(behavior.observed)) throw new Error("Live verification never reached the renderer")',
        '      const copy = JSON.parse(verify("prepare", "base"))',
        '      if (copy.sha !== cfg.base || !readFileSync(join(copy.directory, "unrelated-main.ts"), "utf8").includes("mainExtra")) throw new Error("Did not get exact base tip")',
        '      copyFileSync(behavior.verify, join(copy.directory, "test.asar"))',
        '      writeFileSync(join(dumpDir, `scratch-${dumpPid}.json`), JSON.stringify(copy))',
        '      verify("report", "2", "2", "0", "1", "1", "0", "--test", "base:passed:version", "--test", "head:failed:version", "--tokens", "17")',
        '    }',
        '    if (dumpDir) writeFileSync(join(dumpDir, `brief-${dumpPid}.md`), briefText)',
        '    const tag = briefText.match(/\\[Antigravity CLI[^\\]]*\\]/)[0]',
        '    const followUp = behavior.followUp ? `\\nFollow-up: ${behavior.followUp}` : ""',
        '    if (behavior.mode === "silent") {',
        '      return',
        '    }',
        '    if (behavior.mode === "findings" && behavior.giteaOrigin) {',
        '      const res = await fetch(`${behavior.giteaOrigin}/api/v1/repos/daq/daq-service/issues/12/comments`, {',
        '        method: "POST",',
        '        headers: { "content-type": "application/json", authorization: "token e2e-tok", connection: "close" },',
        '        body: JSON.stringify({ body: `Blocking: bump version to 3 before merging.\\n${tag}${followUp}` }),',
        '      })',
        '      const posted = await res.json()',
        '      if (process.env.COPILOT_DESKTOP_PR_TOOLS && process.env.COPILOT_DESKTOP_SEAT_RECEIPT) {',
        '        execFileSync(process.execPath, [join(process.env.COPILOT_DESKTOP_PR_TOOLS, "pr-seat-receipt.mjs"), "--kind", "findings", "--id", String(posted.id), "--kind-type", "issue"], { stdio: "inherit" })',
        '      }',
        '      return',
        '    }',
        '    if (behavior.mode === "approve" && behavior.giteaOrigin && process.env.COPILOT_DESKTOP_PR_TOOLS && process.env.COPILOT_DESKTOP_SEAT_RECEIPT) {',
        '      const cfg = JSON.parse(readFileSync(process.env.COPILOT_DESKTOP_SEAT_RECEIPT, "utf8"))',
        '      const notePath = join(dumpDir, `approve-note-${dumpPid}.md`)',
        '      writeFileSync(notePath, `${tag}\\nVerified round 2 fix and checks pass.${followUp}\\n`)',
        '      const out = execFileSync(process.execPath, [',
        '        join(process.env.COPILOT_DESKTOP_PR_TOOLS, "pr-approve.mjs"),',
        '        `${behavior.giteaOrigin}/daq/daq-service/pulls/12`,',
        '        "12",',
        '        cfg.head,',
        '        cfg.base,',
        '        notePath,',
        '      ], { encoding: "utf8", env: { ...process.env, GITEA_TOKEN: "e2e-tok", GITEA_URL: behavior.giteaOrigin } })',
        '      const parsedApprove = JSON.parse(out)',
        '      execFileSync(process.execPath, [join(process.env.COPILOT_DESKTOP_PR_TOOLS, "pr-seat-receipt.mjs"), "--kind", "approved", "--id", String(parsedApprove.id), "--kind-type", parsedApprove.kind], { stdio: "inherit" })',
        '      return',
        '    }',
        '  }',
        '  runOneShot().catch((err) => { console.error(err); process.exitCode = 1 })',
        '}',
      ].join('\n'),
      'utf8',
    )
    if (process.platform === 'win32') {
      const cscCandidates = [
        join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
        join(process.env.SystemRoot ?? 'C:\\Windows', 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
      ]
      let csc = null
      for (const candidate of cscCandidates) {
        if (await stat(candidate).then(() => true, () => false)) {
          csc = candidate
          break
        }
      }
      if (csc) {
        const csFile = join(directory, 'AgyStub.cs')
        const agyExe = join(bin, 'agy.exe')
        await writeFile(
          csFile,
          `using System;
using System.Diagnostics;
using System.Text;
class AgyStub {
  static int Main(string[] args) {
    var psi = new ProcessStartInfo(${JSON.stringify(process.execPath)});
    var sb = new StringBuilder();
    sb.Append("\\"").Append(${JSON.stringify(stubScript)}.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"")).Append("\\"");
    foreach (var a in args) {
      sb.Append(" \\"").Append(a.Replace("\\\\", "\\\\\\\\").Replace("\\"", "\\\\\\"")).Append("\\"");
    }
    psi.Arguments = sb.ToString();
    psi.UseShellExecute = false;
    psi.EnvironmentVariables["E2E_WRAPPER_PID"] = Process.GetCurrentProcess().Id.ToString();
    var p = Process.Start(psi);
    p.WaitForExit();
    return p.ExitCode;
  }
}
`,
          'utf8',
        )
        execFileSync(csc, ['/nologo', `/out:${agyExe}`, csFile], { stdio: 'pipe', windowsHide: true })
      } else {
        await copyFile(process.execPath, join(bin, 'agy.exe'))
      }
    } else {
      const agySh = join(bin, 'agy')
      await writeFile(agySh, `#!/bin/sh\nexec "${process.execPath}" "${stubScript}" "$@"\n`, { mode: 0o755 })
    }

    const pathKey = Object.keys(process.env).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH'
    const env = {
      ...process.env,
      E2E_DIR: directory,
      E2E_ARTIFACTS: artifacts,
      E2E_STUB_DUMP_DIR: join(directory, 'stub-dumps'),
      E2E_STUB_BEHAVIOR_FILE: join(directory, 'stub-behavior.json'),
      COPILOT_DESKTOP_MEETING_MCP_PORT: '0',
      ANTIGRAVITY_GEMINI_DIR: join(directory, 'gemini-home'),
      GITEA_TOKEN: 'e2e-tok',
      [pathKey]: [bin, process.env[pathKey]].filter(Boolean).join(delimiter),
    }
    delete env.ELECTRON_RUN_AS_NODE
    delete env.SHELL
    const child = spawn((await import('electron')).default, [fileURLToPath(import.meta.url)], {
      env,
      stdio: 'inherit',
      windowsHide: true,
    })
    timer = setTimeout(() => child.kill(), 240_000)
    const code = await new Promise((accept, reject) => {
      child.once('error', reject)
      child.once('exit', accept)
    })
    assert.equal(code, 0, 'PR workflows Electron E2E check failed')
    const result = JSON.parse(await readFile(join(artifacts, 'result.json'), 'utf8'))
    assert.equal(result.passed, true)
    console.log('PR workflow skills, one-shot reviewer lifecycle, remote Gitea verification, worktree reuse, and clean teardown verified end-to-end.')
  } finally {
    clearTimeout(timer)
    await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }).catch(() => {})
  }
} else {
  const { app, BrowserWindow, dialog } = await import('electron')
  const directory = process.env.E2E_DIR
  const out = process.env.E2E_ARTIFACTS
  const dumpDir = process.env.E2E_STUB_DUMP_DIR
  const behaviorFile = process.env.E2E_STUB_BEHAVIOR_FILE
  const userData = join(directory, 'userdata')
  app.setPath('userData', userData)

  // A covered or locked screen must not stop the windows from painting.
  app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion')
  const prompts = []
  dialog.showMessageBox = async (...args) => {
    prompts.push(args.at(-1)?.title)
    return { response: 0, checkboxChecked: false }
  }

  let giteaServer = null
  void run().catch(async (error) => {
    console.error(error)
    await writeFile(join(out, 'result.json'), JSON.stringify({ passed: false, error: String(error?.stack ?? error) })).catch(() => {})
    app.exit(1)
  })

  async function run() {
    for (const name of ['copilot-home', 'claude-home', 'codex-home', 'gemini-home', 'userdata', 'stub-dumps']) {
      await mkdir(join(directory, name), { recursive: true })
    }
    // Seed legacy unmanaged review-pr skills to verify Electron startup upgrades and backs them up automatically!
    await mkdir(join(directory, 'claude-home', 'skills', 'review-pr'), { recursive: true })
    await writeFile(join(directory, 'claude-home', 'skills', 'review-pr', 'SKILL.md'), '# Legacy Claude review-pr\n')
    await mkdir(join(directory, 'codex-home', 'skills', 'review-pr', 'scripts'), { recursive: true })
    await writeFile(join(directory, 'codex-home', 'skills', 'review-pr', 'SKILL.md'), '# Legacy Codex review-pr\n')
    await writeFile(join(directory, 'codex-home', 'skills', 'review-pr', 'scripts', 'pr_supervisor.py'), 'legacy = True\n')

    await writeFile(
      join(directory, 'gitconfig'),
      '[user]\n\tname = E2E Check\n\temail = e2e@example.com\n[init]\n\tdefaultBranch = main\n',
    )
    process.env.GIT_CONFIG_NOSYSTEM = '1'
    process.env.GIT_CONFIG_GLOBAL = join(directory, 'gitconfig')
    process.env.COPILOT_HOME = join(directory, 'copilot-home')
    process.env.COPILOT_DISABLE_KEYTAR = '1'
    process.env.CLAUDE_CONFIG_DIR = join(directory, 'claude-home')
    process.env.CODEX_HOME = join(directory, 'codex-home')
    await writeFile(join(directory, 'copilot-home', 'config.json'), JSON.stringify({ trustedFolders: [directory] }))

    // Start real local mock Gitea HTTP API server for PR #12!
    let giteaHead = ''
    let giteaBase = ''
    let reportedBase = ''
    let moveBaseOnReviewComments = ''
    let nextIssueCommentId = 900
    const giteaReviews = []
    const giteaIssueComments = []
    giteaServer = createServer(async (req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const chunks = []
      for await (const c of req) chunks.push(c)
      const bodyText = Buffer.concat(chunks).toString('utf8')

      if (url.pathname === '/api/v1/version') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ version: '1.22.0' }))
        return
      }
      if (url.pathname === '/api/v1/user') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ id: 7, login: 'e2e-user' }))
        return
      }
      if (url.pathname.endsWith('/info/refs')) return res.end(giteaBase + '\trefs/heads/main\n' + giteaHead + '\trefs/heads/feat/gitea-pr-12\n')
      if (url.pathname.endsWith('/HEAD')) return res.end('ref: refs/heads/main\n')
      if (url.pathname.startsWith('/api/v1/repos/daq/daq-service/branches/')) {
        const name = decodeURIComponent(url.pathname.split('/').pop())
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ name, commit: { id: name === 'main' ? giteaBase : giteaHead } }))
      }
      if (url.pathname === '/api/v1/repos/daq/daq-service/pulls/12') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({
          number: 12,
          state: 'open',
          merged: false,
          mergeable: true,
          user: { id: 7, login: 'e2e-user' },
          head: { ref: 'feat/gitea-pr-12', sha: giteaHead, repo: { id: 42, full_name: 'daq/daq-service' } },
          base: { ref: 'main', sha: reportedBase, repo: { id: 42, full_name: 'daq/daq-service' } },
        }))
        return
      }
      if (url.pathname === '/api/v1/repos/daq/daq-service/pulls/12/files') {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([{ filename: 'service.ts' }]))
        return
      }
      if (url.pathname === '/api/v1/repos/daq/daq-service/pulls/12/reviews') {
        if (req.method === 'POST') {
          const parsed = JSON.parse(bodyText)
          const nowIso = new Date().toISOString()
          const item = {
            id: ++nextIssueCommentId,
            state: parsed.event === 'APPROVE' ? 'APPROVED' : 'COMMENT',
            user: { id: 7, login: 'e2e-user' },
            body: parsed.body,
            commit_id: parsed.commit_id,
            submitted_at: nowIso,
            updated_at: nowIso,
            html_url: `http://127.0.0.1/daq/daq-service/pulls/12#pullrequestreview-${nextIssueCommentId}`,
          }
          giteaReviews.push(item)
          res.writeHead(201, { 'content-type': 'application/json' })
          res.end(JSON.stringify(item))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(giteaReviews))
        return
      }
      const reviewById = /^\/api\/v1\/repos\/daq\/daq-service\/pulls\/12\/reviews\/(\d+)$/.exec(url.pathname)
      if (reviewById) {
        const found = giteaReviews.find((r) => Number(r.id) === Number(reviewById[1]))
        res.writeHead(found ? 200 : 404, { 'content-type': 'application/json' })
        res.end(JSON.stringify(found ?? { message: 'Not found' }))
        return
      }
      const reviewComments = /^\/api\/v1\/repos\/daq\/daq-service\/pulls\/12\/reviews\/(\d+)\/comments$/.exec(url.pathname)
      if (reviewComments) {
        if (moveBaseOnReviewComments) {
          giteaBase = moveBaseOnReviewComments
          moveBaseOnReviewComments = ''
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify([]))
        return
      }
      if (url.pathname === '/api/v1/repos/daq/daq-service/issues/12/comments') {
        if (req.method === 'POST') {
          const parsed = JSON.parse(bodyText)
          const nowIso = new Date().toISOString()
          const item = {
            id: ++nextIssueCommentId,
            user: { id: 7, login: 'e2e-user' },
            body: parsed.body,
            created_at: nowIso,
            updated_at: nowIso,
            html_url: `http://127.0.0.1/daq/daq-service/pulls/12#issuecomment-${nextIssueCommentId}`,
          }
          giteaIssueComments.push(item)
          res.writeHead(201, { 'content-type': 'application/json' })
          res.end(JSON.stringify(item))
          return
        }
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(giteaIssueComments))
        return
      }
      res.writeHead(404, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ message: `Not found: ${url.pathname}` }))
    })
    const giteaPort = await new Promise((resolvePort, reject) => {
      giteaServer.once('error', reject)
      giteaServer.listen(0, '127.0.0.1', () => resolvePort(giteaServer.address().port))
    })
    const giteaOrigin = `http://127.0.0.1:${giteaPort}`
    process.env.GITEA_URL = giteaOrigin
    const prUrl = `${giteaOrigin}/daq/daq-service/pulls/12`

    // Create bare remote origin + working repository with main (base) and feat/gitea-pr-12 (head1).
    const originBare = join(directory, 'origin.git')
    const workspace = join(directory, 'project')
    const repo = join(workspace, 'service')
    const linked = join(workspace, 'feature')
    await mkdir(originBare, { recursive: true })
    await mkdir(repo, { recursive: true })
    execFileSync('git', ['init', '--bare', '-q'], { cwd: originBare, env: process.env, stdio: 'pipe' })
    const git = (...args) =>
      execFileSync('git', args, { cwd: repo, env: process.env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
    git('init', '-q')
    git('remote', 'add', 'origin', `${giteaOrigin}/daq/daq-service.git`)
    git('remote', 'set-url', '--push', 'origin', originBare)
    await writeFile(join(repo, 'service.ts'), 'export const version = 1\n')
    git('add', '.')
    git('commit', '-q', '-m', 'initial main')
    const mergeBaseSha = git('rev-parse', 'HEAD')
    git('push', '-q', originBare, 'main:refs/heads/main')

    git('checkout', '-q', '-b', 'feat/gitea-pr-12')
    await writeFile(join(repo, 'service.ts'), 'export const version = 2\n')
    git('add', '.')
    git('commit', '-q', '-m', 'feat round 1')
    const head1Sha = git('rev-parse', 'HEAD')
    git('push', '-q', originBare, 'feat/gitea-pr-12:refs/heads/feat/gitea-pr-12')
    git('update-ref', 'refs/remotes/origin/feat/gitea-pr-12', head1Sha)

    // Advance target branch `main` AFTER branching `feat/gitea-pr-12` so `origin/main` tip !== `merge-base(origin/main, head1Sha)`!
    // This verifies divergent branches work end-to-end across resolveGitRevisionsForReview, pr-approve.mjs, and pr_reviewers_finish("approved").
    git('checkout', '-q', 'main')
    await writeFile(join(repo, 'unrelated-main.ts'), 'export const mainExtra = true\n')
    git('add', '.')
    git('commit', '-q', '-m', 'advance main past merge-base')
    const baseSha = git('rev-parse', 'HEAD')
    assert.notEqual(baseSha, mergeBaseSha, 'target branch tip advanced past merge-base')
    git('push', '-q', originBare, 'main:refs/heads/main')
    git('update-ref', 'refs/remotes/origin/main', baseSha)
    git('worktree', 'add', '-q', '--detach', linked, head1Sha)

    reportedBase = mergeBaseSha // The PR response never catches up to main.
    giteaBase = baseSha
    giteaHead = head1Sha

    const { createWorkspaceProfile, DEFAULT_DESKTOP_CONFIG, readDesktopConfig, writeDesktopConfig } = await import('../dist/src/main/desktop-config.js')
    const project = createWorkspaceProfile(workspace, 'default', 'new')
    project.prVerificationMode = 'deep'
    // A second workspace with its own override, which nothing below may change.
    const otherWorkspace = createWorkspaceProfile(join(directory, 'other-workspace'))
    Object.assign(otherWorkspace, { reviewerOverride: true, reviewerEntries: [{ id: 'other-only', cli: 'antigravity', model: 'other-model' }] })
    project.reviewerEntries = [
      { id: 'pr-first', cli: 'antigravity', model: 'review-model-one' },
      { id: 'pr-second', cli: 'antigravity', model: 'review-model-two' },
    ]
    await writeDesktopConfig(join(userData, 'desktop.json'), {
      ...DEFAULT_DESKTOP_CONFIG,
      profiles: [project, otherWorkspace],
      activeProfileId: project.id,
      reviewerAllowAll: true,
      reviewerStartPrompt: true,
      prVerificationMode: 'quick',
      prReviewMaxRounds: 3,
      closeBehavior: 'quit',
      trayEnabled: false,
      notifications: false,
      automaticUpdateChecks: false,
    })

    const tagged = await (await import('./reviewer-test-host.mjs')).loadReviewerTestHost()
    await app.whenReady()

    let main
    for (let attempt = 0; attempt < 150 && !main; attempt++) {
      main = BrowserWindow.getAllWindows().find((w) => w.webContents.getURL().endsWith('index.html'))
      if (!main) await delay(100)
    }
    assert.ok(main, 'main window loaded')
    const ui = (code) => main.webContents.executeJavaScript(code)
    for (let i = 0; i < 150; i++) {
      const ready = await ui('typeof window.copilotDesktop?.getState === "function"').catch(() => false)
      if (ready) break
      await delay(100)
    }
    const getState = () => ui('window.copilotDesktop.getState()')

    let state = await getState()
    for (let i = 0; i < 100 && !state?.meetingToolsUrl; i++) {
      await delay(100)
      state = await getState()
    }
    assert.match(state.meetingToolsUrl ?? '', /^http:\/\/127\.0\.0\.1:\d+\/mcp$/)

    // 1. Verify startup provisioned all 3 forge-agnostic skills across all 4 CLI homes AND backed up legacy skills!
    for (const [cliName, skillsRoot] of [
      ['copilot', join(process.env.COPILOT_HOME, 'skills')],
      ['claude', join(process.env.CLAUDE_CONFIG_DIR, 'skills')],
      ['codex', join(process.env.CODEX_HOME, 'skills')],
      ['antigravity', join(process.env.ANTIGRAVITY_GEMINI_DIR, 'config', 'skills')],
    ]) {
      for (const skillName of ['review-pr', 'fix-pr', 'review-and-fix-pr', 'review-meeting', 'review-and-fix-local', 'host-meeting', 'co-work', 'deliver-pr', 'work-issue', 'report-desktop-issue', 'create-desktop-skill-pack']) {
        const skillMd = await readFile(join(skillsRoot, skillName, 'SKILL.md'), 'utf8')
        assert.match(skillMd, new RegExp(`^name: ${skillName}$`, 'm'), `${cliName} has ${skillName}`)
        assert.doesNotMatch(skillMd, /Legacy /, `${cliName} ${skillName} upgraded from legacy`)
      }
    }
    assert.equal(
      await readFile(join(process.env.CLAUDE_CONFIG_DIR, '.copilot-desktop-skill-backups', 'review-pr', 'SKILL.md'), 'utf8'),
      '# Legacy Claude review-pr\n',
    )
    assert.equal(
      await readFile(join(process.env.CODEX_HOME, '.copilot-desktop-skill-backups', 'review-pr', 'scripts', 'pr_supervisor.py'), 'utf8'),
      'legacy = True\n',
    )
    await assert.rejects(stat(join(process.env.CODEX_HOME, 'skills', 'review-pr', 'scripts')), { code: 'ENOENT' })

    // 2. Launch a foreground Antigravity tab AND restart it, verifying interactive mode + env vars!
    await ui(`window.copilotDesktop.createTab(null, undefined, 'Agy Foreground', { cli: 'antigravity' })`)
    let fgTab = null
    for (let i = 0; i < 100; i++) {
      const s = await getState()
      fgTab = s.tabs.find((t) => t.cli === 'antigravity' && !t.tempReviewer && t.status === 'running' && t.processId)
      if (fgTab) break
      await delay(100)
    }
    assert.ok(fgTab, 'foreground Antigravity tab started')

    const waitDumpForPid = async (pid) => {
      const target = join(dumpDir, `agy-${pid}.json`)
      for (let i = 0; i < 80; i++) {
        const txt = await readFile(target, 'utf8').catch(() => null)
        if (txt) return JSON.parse(txt)
        await delay(100)
      }
      return null
    }

    const firstDump = await waitDumpForPid(fgTab.processId)
    assert.ok(firstDump, 'captured foreground Antigravity stub dump')
    assert.equal(firstDump.isOneShot, false, 'foreground tab runs interactively')
    assert.ok(firstDump.prTools && firstDump.prTools.endsWith('pr-workflows'))
    assert.ok(firstDump.prState && firstDump.prState.endsWith('pr-workflow-state'))

    const oldFgPid = fgTab.processId
    await ui(`window.copilotDesktop.restartTab(${JSON.stringify(fgTab.id)})`)
    let restartedFgTab = null
    for (let i = 0; i < 100; i++) {
      const s = await getState()
      const candidate = s.tabs.find((t) => t.id === fgTab.id && t.status === 'running' && t.processId && t.processId !== oldFgPid)
      if (candidate) {
        restartedFgTab = candidate
        break
      }
      await delay(100)
    }
    assert.ok(restartedFgTab, 'foreground Antigravity tab restarted')
    const restartDump = await waitDumpForPid(restartedFgTab.processId)
    assert.ok(restartDump, 'captured restarted Antigravity stub dump')
    assert.ok(restartDump.prTools && restartDump.prTools.endsWith('pr-workflows'))

    // 3. Exercise full hardened MCP pr_reviewers_* lifecycle on Gitea PR #12!
    const mcpUrl = tagged(state.meetingToolsUrl, restartedFgTab.id)
    const initRes = await mcpPost(mcpUrl, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '2.1.0' } },
    })
    const mcpSessionId = initRes.sessionId
    assert.ok(mcpSessionId)

    // 3a. Mode "silent": one-shot reviewer exits 0 WITHOUT posting to Gitea -> must settle as 'incomplete' and refuse finish('approved')!
    await writeFile(behaviorFile, JSON.stringify({ mode: 'silent', giteaOrigin }))
    const callReviewerTool = async (name, args) => {
      const result = await mcpPost(mcpUrl, { jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name, arguments: args } }, mcpSessionId)
      return result.json.result
    }
    // Neither checkout is an open workspace. The parent has no origin, and only the linked checkout has HEAD at the PR.
    const invalid = join(repo, 'not-a-repo')
    await mkdir(join(invalid, '.git'), { recursive: true })
    const climbed = await callReviewerTool('pr_reviewers_start', { folder: invalid, pr: 12, pr_url: prUrl })
    assert.equal(climbed.isError, true)
    assert.match(climbed.content[0].text, /exact Git checkout root/)
    await rm(invalid, { recursive: true })
    const wrongRepo = await callReviewerTool('pr_reviewers_start', { folder: repo, pr: 12, pr_url: prUrl.replace('daq-service', 'other') })
    assert.equal(wrongRepo.isError, true)
    assert.match(wrongRepo.content[0].text, /matching .*origin/)
    const staleStart = await callReviewerTool('pr_reviewers_start', { folder: linked, pr: 12, pr_url: prUrl, head: head1Sha, base: mergeBaseSha })
    assert.equal(staleStart.isError, true, 'a stale request must not create a group even though the PR metadata matches')
    const startRes = await callReviewerTool('pr_reviewers_start', { folder: linked, pr: 12, pr_url: prUrl, head: 'HEAD', base: 'origin/main' })
    assert.equal(startRes.isError, undefined, startRes.content[0].text)
    const startPayload = JSON.parse(startRes.content[0].text)
    const groupId = startPayload.group.id
    assert.equal(startPayload.group.prNumber, 12)
    assert.equal(startPayload.roundLimit.maxRounds, 3)
    assert.equal(startPayload.roundLimit.atLimit, false)
    assert.equal(startPayload.group.base, baseSha, 'divergent origin/main resolves to target branch tip SHA, not merge-base')
    assert.equal(startPayload.requireExactReviewerTags, true)
    assert.equal(startPayload.expectedReviewerTags.length, 2)
    assert.match(startPayload.expectedReviewerTags[0], /^\[Antigravity CLI 1 r[0-9a-f]+\]$/)
    assert.match(startPayload.expectedReviewerTags[1], /^\[Antigravity CLI 2 r[0-9a-f]+\]$/)

    let incompletePayload = null
    for (let i = 0; i < 80; i++) {
      const waitRes = await mcpPost(
        mcpUrl,
        { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'pr_reviewers_wait', arguments: { wait_seconds: 2 } } },
        mcpSessionId,
      )
      const parsed = JSON.parse(waitRes.json.result.content[0].text)
      if (parsed.allSeatsSettledForRound && parsed.group.seats[0]?.verdict === 'incomplete') {
        incompletePayload = parsed
        break
      }
      await delay(100)
    }
    assert.ok(incompletePayload, 'silent exit 0 without PR post settled as incomplete')
    assert.equal(incompletePayload.allApprovedCurrentHead, false)
    assert.ok(incompletePayload.group.seats.every((seat) => seat.needsAttention && seat.verdict === 'incomplete'))

    // Refuses pr_reviewers_finish(outcome: 'approved') when seat is incomplete!
    const prematureFinish1 = await mcpPost(
      mcpUrl,
      { jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'pr_reviewers_finish', arguments: { outcome: 'approved' } } },
      mcpSessionId,
    )
    assert.equal(prematureFinish1.json.result.isError, true, 'finish("approved") refused when seat is incomplete')

    // Changing Settings after launch must not alter this run's model or permissions.
    await ui('window.copilotDesktop.openSettings()')
    let settings
    for (let attempt = 0; attempt < 120 && !settings; attempt++) {
      settings = BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith('settings.html'))
      if (!settings) await delay(100)
    }
    assert.ok(settings)
    const offStatus = JSON.parse((await mcpPost(mcpUrl, { jsonrpc: '2.0', id: 30, method: 'tools/call', params: { name: 'pr_reviewers_wait', arguments: { wait_seconds: 1 } } }, mcpSessionId)).json.result.content[0].text)
    assert.equal(offStatus.minorDeferral, null, 'status says deferral is off')
    const offBriefs = (await readdir(dumpDir)).filter((name) => name.startsWith('brief-'))
    assert.ok(offBriefs.length > 0)
    for (const name of offBriefs) assert.doesNotMatch(await readFile(join(dumpDir, name), 'utf8'), /Deferring minor findings/, 'no deferral section while it is off')
    await settings.webContents.executeJavaScript(`(async () => {
      const api = window.copilotDesktopSettings
      const saved = await api.updatePreferences({ reviewerAllowAll: false, minorFindingDeferral: true, minorFindingDeferralRounds: 1 })
      const profile = saved.profiles.find((candidate) => candidate.id === ${JSON.stringify(project.id)})
      await api.updateWorkspaceProfile(profile.id, profile.name, profile.permissionPreset, profile.defaultResumeMode,
        profile.launch, profile.otherCli, [{ id: 'changed', cli: 'antigravity', model: 'changed-model' }], undefined, undefined, undefined, 'quick')
    })()`)
    settings.close()

    // 3b. Retry the seat, observe the running check before allowing the stub to post, then verify its verdict.
    const FOLLOW_UP = 'rename `version` to `serviceVersion` — cosmetic, no behaviour change (deferred at round 1)'
    const observed = join(dumpDir, 'live-verification-seen')
    await writeFile(behaviorFile, JSON.stringify({ mode: 'findings', giteaOrigin, observed, followUp: FOLLOW_UP,
      verify: join(process.resourcesPath, 'default_app.asar') }))
    await ui(`window.copilotDesktop.tempReviewerAction(${JSON.stringify(groupId)}, 'retry', 'pr-first')`)

    let retryRunningTab = null
    for (let i = 0; i < 60; i++) {
      const s = await getState()
      const seat = s.tempReviewerGroups?.[0]?.seats?.[0]
      if (seat?.verdict === 'reviewing' && seat.tabId) {
        retryRunningTab = s.tabs.find((t) => t.id === seat.tabId)
        if (retryRunningTab?.processId) break
      }
      await delay(50)
    }
    assert.ok(retryRunningTab, 'retried reviewer is running')
    const reviewerDump1 = await waitDumpForPid(retryRunningTab.processId)
    assert.ok(reviewerDump1, 'captured one-shot reviewer dump')
    assert.equal(reviewerDump1.isOneShot, true, 'reviewerAllowAll launched Antigravity with --print one-shot')
    assert.ok(reviewerDump1.args.includes('--dangerously-skip-permissions'))
    assert.equal(reviewerDump1.args[reviewerDump1.args.indexOf('--model') + 1], 'review-model-one')
    assert.ok(reviewerDump1.seatReceipt && reviewerDump1.seatReceipt.endsWith('seat-receipt.json'))
    assert.equal(reviewerDump1.allowHttpOrigin, giteaOrigin.toLowerCase())
    const worktreePath1 = reviewerDump1.cwd
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath1, encoding: 'utf8', stdio: 'pipe' }).trim(), head1Sha)
    await ui(`window.copilotDesktop.activateTab(${JSON.stringify(restartedFgTab.id)})`)
    const runChip = '.meeting-strip-chips button.meeting-strip-chip:not(.meeting-strip-history)'
    for (let i = 0; i < 100 && !await ui(`!!document.querySelector('${runChip}')`); i++) await delay(50)
    await ui(`document.querySelector('${runChip}[aria-expanded="false"]')?.click()`)
    const counters = '[...document.querySelectorAll(".pr-verification-seat dd")].map(cell => cell.textContent)'
    for (let i = 0; i < 200 && !await ui(`(${counters}).length`); i++) await delay(50)
    assert.deepEqual(await ui(counters), ['1', '1', '0', '0', '0'])
    assert.equal(giteaIssueComments.length, 0)
    await writeFile(observed, 'ready')

    // Wait for Round 1 findings to settle on Gitea!
    let findingsPayload = null
    for (let i = 0; i < 80; i++) {
      const waitRes = await mcpPost(
        mcpUrl,
        { jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'pr_reviewers_wait', arguments: { wait_seconds: 3 } } },
        mcpSessionId,
      )
      const parsed = JSON.parse(waitRes.json.result.content[0].text)
      if (parsed.allSeatsSettledForRound && parsed.group.seats[0]?.verdict === 'findings') {
        findingsPayload = parsed
        break
      }
      await delay(100)
    }
    assert.ok(findingsPayload, 'Gitea findings + seat receipt settled seat as findings')
    assert.equal(findingsPayload.group.seats[0].verification, undefined, 'progress stays out of author status')
    const verifiedRun = (await getState()).tempReviewerGroups.find(group => group.id === groupId)
    assert.equal(verifiedRun.verificationMode, 'deep', 'retry retained the approved depth after settings changed')
    const verification = verifiedRun.seats[0].verification
    assert.equal(verification.report.tokens, 17)
    assert.deepEqual(verification.report.tests.map(test => test.result), ['passed', 'failed'])
    assert.ok(verification.endedAt >= verification.startedAt)
    const results = '.pr-verification-seat details'
    for (let i = 0; i < 100 && !await ui(`!!document.querySelector('${results}')`); i++) await delay(50)
    assert.deepEqual(await ui(counters), ['2', '0', '1', '1', '0'])
    assert.match(await ui('document.querySelector(".pr-verification")?.innerText'), /Deep Review[\s\S]*17 tokens/)
    await ui(`document.querySelector('${results} summary').click()`)
    assert.deepEqual(await ui(`[...document.querySelectorAll('${results} li')].map(row => [...row.children].map(cell => cell.textContent))`),
      [['Base', 'version', 'passed'], ['PR', 'version', 'failed']])
    await ui(`document.querySelector('${results}').scrollIntoView({ block: 'center' })`)
    await delay(100)
    await writeFile(join(out, 'verification-results.png'), (await main.webContents.capturePage()).toPNG())
    await ui(`document.querySelector('${runChip}[aria-expanded="true"]')?.click()`)
    const copy = JSON.parse(await readFile(join(dumpDir, `scratch-${retryRunningTab.processId}.json`), 'utf8'))
    for (let i = 0; i < 120 && await stat(copy.directory).catch(() => null); i++) await delay(100)
    await assert.rejects(stat(copy.directory), { code: 'ENOENT' }, 'successful reviewer exit cleaned even an Electron archive')
    assert.equal(findingsPayload.allApprovedCurrentHead, false)
    assert.deepEqual(findingsPayload.minorDeferral, { afterRounds: 1, active: true }, 'status says deferral applies')
    assert.match(await readFile(join(dumpDir, `brief-${retryRunningTab.processId}.md`), 'utf8'), /## Deferring minor findings \(active from round 1; this is round 1\)/)
    assert.match(giteaIssueComments.at(-1).body, /^Blocking: [\s\S]*\nFollow-up: rename/, 'the mixed verdict holds a blocker and a deferred point')
    assert.equal(findingsPayload.group.seats[1].verdict, 'incomplete', 'a sibling has its own verdict')
    assert.equal(giteaIssueComments.length, 1)

    // Refuses pr_reviewers_finish(outcome: 'approved') when seat posted findings!
    const prematureFinish2 = await mcpPost(
      mcpUrl,
      { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'pr_reviewers_finish', arguments: { outcome: 'approved' } } },
      mcpSessionId,
    )
    assert.equal(prematureFinish2.json.result.isError, true, 'finish("approved") refused when seat has open findings, a deferred point beside them or not')

    // 3c. Author fixes finding, pushes head2Sha, and calls pr_reviewers_round -> verifies worktree reuse + pr-approve.mjs approval!
    await writeFile(behaviorFile, JSON.stringify({ mode: 'approve', giteaOrigin, followUp: FOLLOW_UP }))
    git('checkout', '-q', 'feat/gitea-pr-12')
    await writeFile(join(repo, 'service.ts'), 'export const version = 3\n')
    git('add', '.')
    git('commit', '-q', '-m', 'fix reviewer finding round 2')
    const head2Sha = git('rev-parse', 'HEAD')
    git('push', '-q', originBare, 'feat/gitea-pr-12:refs/heads/feat/gitea-pr-12')
    git('update-ref', 'refs/remotes/origin/feat/gitea-pr-12', head2Sha)
    giteaHead = head2Sha

    await assert.rejects(ui(`window.copilotDesktop.tempReviewerAction(${JSON.stringify(groupId)}, 'retry', 'pr-first')`),
      /live branches|advance the whole group/i, 'a UI retry cannot launch on the previous tip')
    const staleRound = await callReviewerTool('pr_reviewers_round', { head: head2Sha, base: mergeBaseSha, summary: 'Stale request' })
    assert.equal(staleRound.isError, true, 'a stale request must not consume a round')
    const roundRes = await mcpPost(
      mcpUrl,
      {
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'pr_reviewers_round',
          arguments: {
            head: head2Sha,
            base: 'origin/main',
            summary: `🤖 Bumped version to 3 in ${head2Sha}`,
          },
        },
      },
      mcpSessionId,
    )
    assert.equal(roundRes.json.result.isError, undefined, roundRes.json.result.content?.[0]?.text)
    assert.equal((await getState()).tempReviewerGroups.find(group => group.id === groupId).seats[0].verification?.report,
      undefined, 'new round clears results before worktree reuse')

    // Wait for Round 2 approval to settle!
    let approvedPayload = null
    for (let i = 0; i < 80; i++) {
      const waitRes = await mcpPost(
        mcpUrl,
        { jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'pr_reviewers_wait', arguments: { wait_seconds: 3 } } },
        mcpSessionId,
      )
      const parsed = JSON.parse(waitRes.json.result.content[0].text)
      if (parsed.group.round === 2 && parsed.allSeatsSettledForRound && parsed.allApprovedCurrentHead) {
        approvedPayload = parsed
        break
      }
      await delay(100)
    }
    assert.ok(approvedPayload, 'Round 2 Gitea approval via pr-approve.mjs settled allApprovedCurrentHead === true')
    // The approval carries the deferred point: it counted, and the follow-up is on the PR.
    assert.ok([...giteaReviews, ...giteaIssueComments].some((item) => /^Approved at /.test(item.body ?? '') && item.body.includes(`Follow-up: ${FOLLOW_UP}`)), 'the approval keeps the follow-up visible')
    assert.deepEqual(approvedPayload.expectedReviewerTags, startPayload.expectedReviewerTags, 'tags survive retry and round advance')
    assert.ok(approvedPayload.group.seats.every((seat) => seat.verdict === 'approved' && seat.checkedOut === head2Sha))

    // Verify worktree was reused cleanly on Round 2 (same checkout path, updated to head2Sha)!
    assert.equal(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: worktreePath1, encoding: 'utf8', stdio: 'pipe' }).trim(), head2Sha, 'reused Round 1 worktree cleanly at head2Sha')

    // The target branch advances twice without a conflict, then once with one.
    const advanceMain = async (from, file, text) => {
      const inLinked = (...args) => git('-C', linked, ...args)
      inLinked('checkout', '-q', '--detach', from)
      await writeFile(join(linked, file), text)
      inLinked('add', file)
      inLinked('commit', '-q', '-m', 'advance main: ' + file)
      return inLinked('rev-parse', 'HEAD')
    }
    const cleanBase = await advanceMain(baseSha, 'clean-one.ts', 'export const one = 1\n')
    const cleanerBase = await advanceMain(cleanBase, 'clean-two.ts', 'export const two = 2\n')
    const conflictBase = await advanceMain(cleanerBase, 'service.ts', 'export const version = 99\n')
    const LABEL = 'Require re-review when the target branch advances without conflicts'
    await ui('window.copilotDesktop.openSettings()')
    let rereviewSettings
    for (let attempt = 0; attempt < 120 && !rereviewSettings; attempt++) {
      rereviewSettings = BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith('settings.html'))
      if (!rereviewSettings) await delay(100)
    }
    assert.ok(rereviewSettings)
    const checkbox = (action) => rereviewSettings.webContents.executeJavaScript(`(async () => {
      for (let i = 0; i < 100; i++) {
        const label = [...document.querySelectorAll('label')].find((item) => item.textContent.trim() === ${JSON.stringify(LABEL)})
        const input = label?.querySelector('input[type=checkbox]')
        if (input) { ${action}; return input.checked }
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      throw new Error('The re-review checkbox is missing')
    })()`)
    const setRereview = async (value) => {
      if (await checkbox('') !== value) await checkbox('label.scrollIntoView({ block: "center" }); input.click()')
      for (let i = 0; i < 100; i++) {
        const saved = (await readDesktopConfig(join(userData, 'desktop.json'))).rereviewOnTargetAdvance
        if (saved === value && await checkbox('') === value) return
        await delay(50)
      }
      assert.fail('The re-review setting was not saved as ' + value)
    }
    assert.equal(await checkbox(''), false, 'off by default')
    await setRereview(true)
    await writeFile(join(out, 'settings-rereview.png'), (await rereviewSettings.webContents.capturePage()).toPNG())

    // On: a clean advance needs a fresh round. A changed startup configuration is rejected before changing rounds.
    giteaBase = cleanBase
    const staleFinish = await callReviewerTool('pr_reviewers_finish', { outcome: 'approved' })
    assert.equal(staleFinish.isError, true, 'an approved round must be invalidated by a moving target')
    giteaBase = baseSha
    const restoredFinish = await callReviewerTool('pr_reviewers_finish', { outcome: 'approved' })
    assert.equal(restoredFinish.isError, true, 'returning to the original target must not revive obsolete approvals')
    await setRereview(false)
    await mkdir(join(repo, '.claude'), { recursive: true })
    await writeFile(join(repo, '.claude', 'settings.json'), '{}\n')
    git('add', '.claude/settings.json')
    git('commit', '-q', '-m', 'change local reviewer config for round 3')
    const advance = async () => {
      giteaHead = git('rev-parse', 'HEAD')
      git('push', '-q', originBare, 'feat/gitea-pr-12:refs/heads/feat/gitea-pr-12')
      git('update-ref', 'refs/remotes/origin/feat/gitea-pr-12', giteaHead)
      return callReviewerTool('pr_reviewers_round', { head: giteaHead, base: baseSha, summary: 'Update reviewer config.' })
    }
    const blocked = await advance()
    assert.equal(blocked.isError, true)
    assert.match(blocked.content[0].text, /startup configuration/)
    git('revert', '--no-edit', 'HEAD')
    const accepted = await advance()
    assert.equal(accepted.isError, undefined, accepted.content[0].text)
    const head3Sha = giteaHead
    assert.deepEqual(prompts, [])
    let round3Approved = false
    for (let i = 0; i < 80 && !round3Approved; i++) {
      const result = await callReviewerTool('pr_reviewers_wait', { wait_seconds: 3 })
      const parsed = JSON.parse(result.content[0].text)
      round3Approved = parsed.group.round === 3 && parsed.allApprovedCurrentHead
    }
    assert.equal(round3Approved, true, 'both seats approve the corrected revision')

    // 3d. Finish review group as 'approved' (passes live Gitea verification, although main advanced cleanly) and verify hidden tabs + detached worktree are cleaned up!
    giteaBase = cleanBase
    const finishRes = await mcpPost(
      mcpUrl,
      {
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'pr_reviewers_finish', arguments: { outcome: 'approved' } },
      },
      mcpSessionId,
    )
    assert.equal(finishRes.json.result.isError, undefined, finishRes.json.result.content?.[0]?.text)
    const finishPayload = JSON.parse(finishRes.json.result.content[0].text)
    assert.equal(finishPayload.done, true)
    assert.equal(finishPayload.group.outcome, 'approved')
    assert.equal(finishPayload.roundLimit.atLimit, true, 'approval is still available in the final allowed round')
    assert.equal(finishPayload.group.base, baseSha, 'the reviewed base stays')
    assert.deepEqual(finishPayload.retainedReview, { reviewedHead: head3Sha, reviewedBase: baseSha, liveBase: cleanBase })

    // The check right before a merge, after the reviewers exited.
    const recheck = () => callReviewerTool('pr_reviewers_finish', { outcome: 'approved' })
    giteaBase = cleanerBase
    const keptReview = await recheck()
    assert.equal(keptReview.isError, undefined, keptReview.content[0].text)
    assert.equal(JSON.parse(keptReview.content[0].text).retainedReview.liveBase, cleanerBase)
    await setRereview(true)
    const strict = await recheck()
    assert.equal(strict.isError, true)
    assert.match(strict.content[0].text, /Settings require a fresh review/)
    await setRereview(false)
    assert.equal((await recheck()).isError, undefined, 'the setting is read at each check')
    giteaBase = conflictBase
    const conflicted = await recheck()
    assert.equal(conflicted.isError, true)
    assert.match(conflicted.content[0].text, /conflicts with it/)
    giteaBase = cleanerBase
    assert.equal((await recheck()).isError, true, 'a conflict voids the kept review for good')
    giteaBase = baseSha

    const finalState = await getState()
    assert.equal(
      finalState.tabs.some((t) => t.tempReviewer),
      false,
      'all hidden temporary reviewer tabs closed after pr_reviewers_finish',
    )
    await assert.rejects(stat(worktreePath1), { code: 'ENOENT' }, `detached reviewer worktree ${worktreePath1} removed cleanly`)
    git('worktree', 'remove', linked)
    const worktreeList = git('worktree', 'list', '--porcelain')
    assert.equal(
      worktreeList.split(/\r?\n/).filter((line) => line.startsWith('worktree ')).length,
      1,
      'zero leftover git worktrees in project repository',
    )

    // 3e. The workspace reviewer override decides which list a PR review starts, with no fallback either way.
    await ui('window.copilotDesktop.openSettings()')
    let overrideSettings
    for (let attempt = 0; attempt < 120 && !overrideSettings; attempt++) {
      overrideSettings = BrowserWindow.getAllWindows().find((window) => window.webContents.getURL().endsWith('settings.html'))
      if (!overrideSettings) await delay(100)
    }
    assert.ok(overrideSettings)
    const saveWorkspaceReviewers = (entries, override) => overrideSettings.webContents.executeJavaScript(`(async () => {
      const api = window.copilotDesktopSettings
      const profile = (await api.get()).profiles.find((candidate) => candidate.id === ${JSON.stringify(project.id)})
      await api.updateWorkspaceProfile(profile.id, profile.name, profile.permissionPreset, profile.defaultResumeMode,
        profile.launch, profile.otherCli, ${JSON.stringify(entries) ?? 'undefined'}, ${JSON.stringify(override)})
    })()`)
    const globalOnly = [{ id: 'global-only', cli: 'antigravity', model: 'global-model' }]
    await overrideSettings.webContents.executeJavaScript(`window.copilotDesktopSettings.updatePreferences({ reviewerEntries: ${JSON.stringify(globalOnly)} })`)
    await writeFile(behaviorFile, JSON.stringify({ mode: 'silent', giteaOrigin }))
    const startOverrideCase = () => callReviewerTool('pr_reviewers_start', { folder: repo, pr: 12, pr_url: prUrl, head: head3Sha, base: baseSha })
    const stopOverrideCase = async () => {
      const stopped = await callReviewerTool('pr_reviewers_finish', { outcome: 'stopped' })
      assert.equal(stopped.isError, undefined, stopped.content[0].text)
      for (let i = 0; i < 150 && (await getState()).tabs.some((t) => t.tempReviewer); i++) await delay(100)
      assert.equal((await getState()).tabs.some((t) => t.tempReviewer), false)
    }
    // Off: only the global list starts; the workspace's own list is kept for later.
    await saveWorkspaceReviewers(undefined, false)
    const offStart = await startOverrideCase()
    assert.equal(offStart.isError, undefined, offStart.content[0].text)
    const offPayload = JSON.parse(offStart.content[0].text)
    assert.deepEqual(offPayload.group.seats.map((seat) => seat.id), ['global-only'], 'override off: only the global reviewers')
    assert.equal(offPayload.expectedReviewerTags.length, 1)
    await stopOverrideCase()
    let config = await readDesktopConfig(join(userData, 'desktop.json'))
    const kept = config.profiles.find((profile) => profile.id === project.id)
    assert.equal(kept.reviewerOverride, false)
    assert.deepEqual(kept.inactiveReviewerEntries?.map((entry) => entry.id), ['changed'], 'the workspace list is kept while off')
    // On: only the workspace's own list starts again.
    await saveWorkspaceReviewers(undefined, true)
    const onStart = await startOverrideCase()
    assert.equal(onStart.isError, undefined, onStart.content[0].text)
    assert.deepEqual(JSON.parse(onStart.content[0].text).group.seats.map((seat) => seat.id), ['changed'], 'override on: only the workspace reviewers')
    await stopOverrideCase()
    // On and empty: refused, and no reviewers start, global or otherwise.
    await saveWorkspaceReviewers([], true)
    const emptyStart = await startOverrideCase()
    assert.equal(emptyStart.isError, true)
    assert.match(emptyStart.content[0].text, /overrides the global reviewer list with no reviewers/)
    assert.equal((await getState()).tabs.some((t) => t.tempReviewer), false, 'nothing started for an empty override')
    // Neither the global list nor the other workspace changed.
    config = await readDesktopConfig(join(userData, 'desktop.json'))
    assert.deepEqual(config.reviewerEntries, globalOnly)
    const other = config.profiles.find((profile) => profile.id === otherWorkspace.id)
    assert.equal(other.reviewerOverride, true)
    assert.deepEqual(other.reviewerEntries, otherWorkspace.reviewerEntries, 'another workspace is unaffected')

    // 3f. The cap is visible before a push. A handoff needs a matching PR note even if the base moved.
    await saveWorkspaceReviewers(undefined, false)
    await overrideSettings.webContents.executeJavaScript('window.copilotDesktopSettings.updatePreferences({ prReviewMaxRounds: 1, reviewerAllowAll: true })')
    await writeFile(behaviorFile, JSON.stringify({ mode: 'findings', giteaOrigin }))
    const cappedStart = await startOverrideCase()
    assert.equal(cappedStart.isError, undefined, cappedStart.content[0].text)
    const capped = JSON.parse(cappedStart.content[0].text)
    assert.equal(capped.roundLimit.atLimit, true)
    let settled
    for (let i = 0; i < 10; i++) {
      const waited = await callReviewerTool('pr_reviewers_wait', { wait_seconds: 3 })
      settled = JSON.parse(waited.content[0].text)
      if (settled.allSeatsSettledForRound) break
    }
    assert.equal(settled?.allSeatsSettledForRound, true, JSON.stringify(settled?.group))
    assert.equal(settled?.group.seats[0].verdict, 'findings')
    const finding = giteaIssueComments.at(-1)
    const rejectedRound = await callReviewerTool('pr_reviewers_round', { head: head3Sha, base: baseSha, summary: 'New round', force: true })
    assert.equal(rejectedRound.isError, true)
    assert.match(rejectedRound.content[0].text, /1-round PR review limit/)
    const id = ++nextIssueCommentId
    const finishAtLimit = () => callReviewerTool('pr_reviewers_finish', { outcome: 'round-limit', record_id: String(id) })
    const missing = await finishAtLimit()
    assert.equal(missing.isError, true)
    assert.match(missing.content[0].text, /did not confirm that note/)

    const note = {
      id,
      user: { id: 7, login: 'e2e-user' },
      body: `${capped.roundLimit.recordHeading}\nLive head: ${head3Sha}\nLive base: ${baseSha}\nRemaining finding: ${finding.body}\n${finding.html_url}\n`,
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    }
    giteaIssueComments.push(note)
    giteaBase = head1Sha
    assert.equal((await finishAtLimit()).isError, true, 'the note must match the observed live base')
    note.body = note.body.replace(`Live base: ${baseSha}`, `Live base: ${giteaBase}`)
    note.user = { id: 8, login: 'other-user' }
    assert.equal((await finishAtLimit()).isError, true, 'the note must come from the authenticated actor')
    note.user = { id: 7, login: 'e2e-user' }
    moveBaseOnReviewComments = baseSha
    const raced = await finishAtLimit()
    assert.equal(raced.isError, true)
    assert.match(raced.content[0].text, /live PR state or revision changed|did not confirm that note/)
    assert.equal(giteaBase, baseSha)
    note.body = note.body.replace(`Live base: ${head1Sha}`, `Live base: ${giteaBase}`)
    const handedOff = await finishAtLimit()
    assert.equal(handedOff.isError, undefined, handedOff.content[0].text)
    const handoff = JSON.parse(handedOff.content[0].text)
    assert.equal(handoff.outcome, 'round-limit')
    assert.equal(handoff.roundLimit.recordId, String(id))
    assert.equal(handoff.allApprovedCurrentHead, false)
    assert.equal(JSON.parse((await finishAtLimit()).content[0].text).roundLimit.recordId, String(id), 'retry returns the same handoff')
    assert.equal((await getState()).tabs.some((t) => t.tempReviewer), false)
    overrideSettings.close()

    for (const tab of (await getState()).tabs) {
      await ui(`window.copilotDesktop.closeTab(${JSON.stringify(tab.id)})`).catch(() => {})
    }
    await new Promise((r) => giteaServer.close(() => r()))
    await writeFile(
      join(out, 'result.json'),
      JSON.stringify(
        {
          passed: true,
          mcpUrl,
          giteaOrigin,
          baseSha,
          head1Sha,
          head2Sha,
          giteaCommentCount: giteaIssueComments.length,
        },
        null,
        2,
      ),
    )
    app.quit()
  }
}
