import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { existsSync } from 'node:fs'
import { chmod, mkdir, readdir, readFile, rm } from 'node:fs/promises'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { dirname, join } from 'node:path'
import { writeFileAtomic } from './atomic-file.js'
import { antigravityDataRoot, claudeConfigRoot, claudeProjectTrusted } from './agent-cli.js'
import { antigravityListsSubcommand, CLAUDE_ULTRACODE_ARGS } from './agent-cli-settings.js'
import { findPosixExecutable } from './posix-executables.js'
import { findWindowsExecutable, windowsSystemDirectory, windowsSystemExecutable } from './resolve-copilot.js'

export type StatusLineCli = 'claude' | 'antigravity'

export type StatusLineBridgeSkipReason =
  | 'disabled'
  | 'unsupported-flag'
  | 'existing-settings'
  | 'no-runtime'
  | 'policy-blocked'
  | 'untrusted-workspace'
  | 'loopback-unavailable'
  | 'unrecognized-statusline'

export interface PreparedStatusLineSpawn {
  spawnId: string
  args: string[]
  envAdditions: Record<string, string>
  /** Immediately stops accepting telemetry for this spawn without deleting files still needed by a running CLI. */
  retireToken: () => void
  /** Deletes per-spawn files after the CLI process has actually exited. */
  cleanupFiles: () => Promise<void>
}

export interface PrepareStatusLineResult {
  prepared: PreparedStatusLineSpawn | null
  skipReason: StatusLineBridgeSkipReason | null
}

export interface StatusLineTelemetryEvent {
  spawnId: string
  tabId: string
  cli: StatusLineCli
  contextKey: string
  generation: number
  observedAt: string
  payload: Record<string, unknown>
}

interface ActiveSpawnRecord {
  spawnId: string
  tabId: string
  cli: StatusLineCli
  contextKey: string
  generation: number
  tokenBuf: Buffer
  files: string[]
  retired: boolean
}

export interface StatusLineBridgeDeps {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  findNode?: (env: NodeJS.ProcessEnv) => Promise<string | null>
  findGitBash?: (env: NodeJS.ProcessEnv) => string | null
  claudeTrusted?: (folders: readonly string[], env: NodeJS.ProcessEnv) => Promise<boolean>
  managedClaudeSettingsPath?: () => string
  /** The JSON texts of the policies in the Windows registry. */
  registryClaudePolicies?: () => Promise<readonly string[]>
  diagnostic?: (message: string) => void
}

const MAX_LOOPBACK_BODY_BYTES = 64 * 1024
const LOOPBACK_READ_TIMEOUT_MS = 2_000
const BRIDGE_STDIN_TELEMETRY_CAP = 256 * 1024

export const QUOTA_BRIDGE_ENV_SENTINEL = 'COPILOT_DESKTOP_QUOTA_BRIDGE'
export const QUOTA_BRIDGE_AGY_CMD_ENV = 'COPILOT_DESKTOP_QUOTA_RUN'
export const QUOTA_BRIDGE_NODE_ENV = 'COPILOT_DESKTOP_QUOTA_NODE'
export const QUOTA_BRIDGE_SCRIPT_ENV = 'COPILOT_DESKTOP_QUOTA_SCRIPT'
export const QUOTA_BRIDGE_CONFIG_ENV = 'COPILOT_DESKTOP_QUOTA_CONFIG'

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {}
}

export function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`
}

/** Claude Code no longer reads the Windows file that was in ProgramData. */
export function defaultManagedClaudeSettingsPath(platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): string {
  if (platform === 'win32') return join(env.ProgramW6432 || env.ProgramFiles || 'C:\\Program Files', 'ClaudeCode', 'managed-settings.json')
  if (platform === 'darwin') return '/Library/Application Support/ClaudeCode/managed-settings.json'
  return '/etc/claude-code/managed-settings.json'
}

const runFile = promisify(execFile)
const CLAUDE_POLICY_KEYS = ['HKLM\\SOFTWARE\\Policies\\ClaudeCode', 'HKCU\\SOFTWARE\\Policies\\ClaudeCode'] as const

/** The `Settings` value in what `reg query` prints, or null. */
export function registrySettingsValue(output: string): string | null {
  // The query selects just this value. Its JSON may be spread over several lines.
  return /^[ \t]+Settings[ \t]+REG_(?:EXPAND_)?SZ[ \t]+([\s\S]*)/im.exec(output)?.[1]?.trim() || null
}

/** A key that does not exist, or cannot be read, has no policy to report. */
async function readRegistryClaudePolicies(): Promise<string[]> {
  const values = await Promise.all(CLAUDE_POLICY_KEYS.map(async (key) => {
    try {
      const { stdout } = await runFile(windowsSystemExecutable('reg.exe'), ['query', key, '/v', 'Settings'],
        { cwd: windowsSystemDirectory(), timeout: 3_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
      return registrySettingsValue(stdout)
    } catch { return null }
  }))
  return values.filter((value) => value !== null)
}

export function defaultFindGitBash(env: NodeJS.ProcessEnv = process.env, pathExists: (path: string) => boolean = existsSync): string | null {
  const candidates = [
    env.CLAUDE_CODE_GIT_BASH_PATH,
    'C:\\Program Files\\Git\\bin\\bash.exe',
    'C:\\Program Files\\Git\\usr\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
    'C:\\Program Files (x86)\\Git\\usr\\bin\\bash.exe',
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim() && pathExists(candidate.trim())) {
      return candidate.trim()
    }
  }
  return null
}

async function readJsonFileOrNull(path: string): Promise<Record<string, unknown> | null> {
  try {
    const raw = await readFile(path, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null
  } catch {
    return null
  }
}

export function hasSettingsFlag(args: readonly string[]): boolean {
  return args.some((arg) => arg === '--settings' || arg.startsWith('--settings='))
}

function ultracodeArgsAt(args: readonly string[]): number {
  return args.findIndex((arg, at) => CLAUDE_ULTRACODE_ARGS.every((wanted, i) => args[at + i] === wanted))
}

function withoutUltracodeArgs(args: readonly string[]): string[] {
  const at = ultracodeArgsAt(args)
  return at < 0 ? [...args] : args.filter((_, i) => i < at || i >= at + CLAUDE_ULTRACODE_ARGS.length)
}

/** Claude Code takes one `--settings`. The bridge's file already has what Desktop's own one would have set. */
export function withStatusLineArgs(args: readonly string[], prepared: Pick<PreparedStatusLineSpawn, 'args'>): string[] {
  return [...withoutUltracodeArgs(args), ...prepared.args]
}

export function helpSupportsSettingsFlag(helpText: string | null): boolean {
  return typeof helpText === 'string' && /(?:^|\s)--settings(?:\s|=|,|$)/m.test(helpText)
}

/**
 * Self-contained Node.js CommonJS script run by Claude Code / Antigravity `statusLine.command`.
 * - Guards against self-recursion via COPILOT_DESKTOP_QUOTA_BRIDGE=1.
 * - Reads bridge config (port, token, cli, optional chained user command) from argv[2].
 * - Streams full raw stdin bytes verbatim to any chained user command in the CLI's native shell,
 *   while capping only its own telemetry copy at 256 KiB and firing POST /quota in parallel.
 * - Swallows all telemetry errors so the user's statusLine output and exit code are unaffected.
 */
export const BRIDGE_SCRIPT_SOURCE = `'use strict';
if (process.env.${QUOTA_BRIDGE_ENV_SENTINEL} === '1') process.exit(0);
const fs = require('node:fs');
const http = require('node:http');
const { spawn } = require('node:child_process');

const configPath = process.argv[2];
if (!configPath) process.exit(0);
let config;
try {
  config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
} catch {
  process.exit(0);
}

const CAP = ${BRIDGE_STDIN_TELEMETRY_CAP};
const chunks = [];
let capturedBytes = 0;
let truncated = false;

function hasApiResponse(cli, obj) {
  if (cli === 'antigravity') {
    if (typeof obj.agent_state === 'string' && obj.agent_state.toLowerCase() !== 'idle') {
      return false;
    }
    if (obj.cost && typeof obj.cost === 'object' && typeof obj.cost.total_usd === 'number' && Number.isFinite(obj.cost.total_usd) && obj.cost.total_usd > 0) {
      return true;
    }
  }
  if (obj.cost && typeof obj.cost === 'object' && typeof obj.cost.total_api_duration_ms === 'number' && obj.cost.total_api_duration_ms > 0) {
    return true;
  }
  const cw = obj.context_window;
  if (cw && typeof cw === 'object' && cw.current_usage && typeof cw.current_usage === 'object') {
    for (const v of Object.values(cw.current_usage)) {
      if (typeof v === 'number' && Number.isFinite(v) && v > 0) return true;
    }
  }
  if (obj.session && typeof obj.session === 'object' && typeof obj.session.turns === 'number' && obj.session.turns > 0) {
    return true;
  }
  return false;
}

function sanitize(cli, raw) {
  let obj;
  try { obj = JSON.parse(raw); } catch { return null; }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const emptyResult = hasApiResponse(cli, obj) ? { apiResponded: true } : {};
  if (cli === 'claude') {
    const limits = obj.rate_limits;
    if (!limits || typeof limits !== 'object' || Array.isArray(limits)) return emptyResult;
    const out = {};
    for (const [k, v] of Object.entries(limits)) {
      if (!v || typeof v !== 'object') continue;
      const used = typeof v.used_percentage === 'number' && Number.isFinite(v.used_percentage)
        ? v.used_percentage
        : (typeof v.usedPercent === 'number' && Number.isFinite(v.usedPercent) ? v.usedPercent : null);
      if (used === null) continue;
      const reset = v.resets_at !== undefined ? v.resets_at : v.resetsAt;
      out[k] = {
        used_percentage: used,
        resets_at: typeof reset === 'string' || (typeof reset === 'number' && Number.isFinite(reset)) ? reset : null,
      };
    }
    return Object.keys(out).length > 0 ? { rate_limits: out } : emptyResult;
  }
  if (cli === 'antigravity') {
    const quota = obj.quota;
    if (!quota || typeof quota !== 'object' || Array.isArray(quota)) return emptyResult;
    const out = {};
    for (const [k, v] of Object.entries(quota)) {
      if (!v || typeof v !== 'object') continue;
      const entry = {};
      if (typeof v.remaining_fraction === 'number' && Number.isFinite(v.remaining_fraction)) entry.remaining_fraction = v.remaining_fraction;
      const reset = v.reset_time !== undefined ? v.reset_time : v.resets_at;
      if (typeof reset === 'string' || (typeof reset === 'number' && Number.isFinite(reset))) entry.reset_time = reset;
      if (typeof v.reset_in_seconds === 'number' && Number.isFinite(v.reset_in_seconds)) entry.reset_in_seconds = v.reset_in_seconds;
      if (v.disabled === true) entry.disabled = true;
      if (Object.keys(entry).length > 0) out[k] = entry;
    }
    if (Object.keys(out).length === 0) return emptyResult;
    const result = { quota: out };
    if (typeof obj.plan_tier === 'string' && obj.plan_tier.trim()) {
      result.plan_tier = obj.plan_tier.trim().slice(0, 64);
    }
    if (obj.model && typeof obj.model === 'object' && !Array.isArray(obj.model)
      && typeof obj.model.quota_bucket === 'string' && obj.model.quota_bucket.trim()) {
      result.model = { quota_bucket: obj.model.quota_bucket.trim().slice(0, 64) };
    }
    return result;
  }
  return null;
}

function sendTelemetry(payload, unrefReq, done) {
  if (!payload || !config.port || !config.token) { if (done) done(); return; }
  const body = JSON.stringify({ cli: config.cli, payload, observedAt: new Date().toISOString() });
  let settled = false;
  const finish = () => { if (!settled) { settled = true; if (done) done(); } };
  try {
    const req = http.request({
      host: '127.0.0.1',
      port: config.port,
      path: '/quota',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        Authorization: 'Bearer ' + config.token,
      },
      timeout: unrefReq ? 400 : 450,
    }, (res) => {
      res.resume();
      res.on('end', finish);
      res.on('error', finish);
    });
    req.on('timeout', () => { req.destroy(); finish(); });
    req.on('error', finish);
    if (unrefReq) {
      req.on('socket', (sock) => { if (sock && typeof sock.unref === 'function') sock.unref(); });
    }
    req.end(body);
  } catch {
    finish();
  }
}

let child = null;
let childExited = false;
let childExitCode = 0;
let telemetrySettled = false;
let exitSafetyTimer = null;

function maybeExitAfterChild() {
  if (!childExited) return;
  if (telemetrySettled) {
    if (exitSafetyTimer) clearTimeout(exitSafetyTimer);
    process.exit(childExitCode);
  }
}

if (typeof config.chainedCommand === 'string' && config.chainedCommand.trim() && typeof config.chainedShell === 'string') {
  const isWinCmd = process.platform === 'win32' && /(?:^|[\\\\/])cmd(?:\\.exe)?$/i.test(config.chainedShell);
  const args = isWinCmd
    ? ['/d', '/s', '/c', '"' + config.chainedCommand + '"']
    : (Array.isArray(config.chainedShellArgs) ? [...config.chainedShellArgs, config.chainedCommand] : [config.chainedCommand]);
  try {
    child = spawn(config.chainedShell, args, {
      cwd: process.cwd(),
      env: { ...process.env, ${QUOTA_BRIDGE_ENV_SENTINEL}: '1' },
      stdio: ['pipe', 'inherit', 'inherit'],
      windowsHide: true,
      ...(isWinCmd ? { windowsVerbatimArguments: true } : {}),
    });
    child.stdin.on('error', () => {});
    const forward = (sig) => { try { child.kill(sig); } catch {} };
    process.on('SIGTERM', () => forward('SIGTERM'));
    process.on('SIGINT', () => forward('SIGINT'));
    child.on('exit', (code, signal) => {
      childExited = true;
      childExitCode = signal ? 1 : (typeof code === 'number' ? code : 0);
      if (telemetrySettled) {
        process.exit(childExitCode);
        return;
      }
      // Wait briefly for in-flight loopback telemetry (already bounded by HTTP timeout)
      // so fast user statusLine commands never drop quota updates.
      exitSafetyTimer = setTimeout(() => process.exit(childExitCode), 450);
      if (typeof exitSafetyTimer.unref === 'function') exitSafetyTimer.unref();
    });
    child.on('error', () => {
      childExited = true;
      childExitCode = 1;
      process.exit(1);
    });
  } catch {
    process.exit(1);
  }
}

process.stdin.on('data', (chunk) => {
  if (child && child.stdin && !child.stdin.destroyed) {
    try { child.stdin.write(chunk); } catch {}
  }
  if (!truncated) {
    if (capturedBytes + chunk.length <= CAP) {
      chunks.push(chunk);
      capturedBytes += chunk.length;
    } else {
      truncated = true;
      chunks.length = 0;
    }
  }
});

process.stdin.on('end', () => {
  if (child && child.stdin && !child.stdin.destroyed) {
    try { child.stdin.end(); } catch {}
  }
  const telemetry = !truncated && capturedBytes > 0
    ? sanitize(config.cli, Buffer.concat(chunks, capturedBytes).toString('utf8'))
    : null;
  if (child) {
    sendTelemetry(telemetry, false, () => {
      telemetrySettled = true;
      maybeExitAfterChild();
    });
  } else {
    sendTelemetry(telemetry, false, () => process.exit(0));
  }
});

process.stdin.on('error', () => {
  telemetrySettled = true;
  if (child) maybeExitAfterChild();
  else process.exit(0);
});
`

export class CliStatuslineBridge {
  private readonly bridgeRoot: string
  private readonly launchDir: string
  private readonly bridgeScriptPath: string
  private readonly platform: NodeJS.Platform
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly findNodeFn: (env: NodeJS.ProcessEnv) => Promise<string | null>
  private readonly findGitBashFn: (env: NodeJS.ProcessEnv) => string | null
  private readonly claudeTrustedFn: (folders: readonly string[], env: NodeJS.ProcessEnv) => Promise<boolean>
  private readonly managedClaudeSettingsPathFn: () => string
  private readonly registryClaudePoliciesFn: () => Promise<readonly string[]>
  private registryCache: { at: number; policies: Promise<readonly string[]> } | null = null
  private readonly diagnostic: (message: string) => void

  private server: Server | null = null
  private port: number | null = null
  private startPromise: Promise<void> | null = null
  private closed = false
  private enabled = true
  private generation = 1
  private readonly activeSpawns = new Map<string, ActiveSpawnRecord>()
  private readonly byTabId = new Map<string, Set<string>>()
  private nodeCache: { at: number; path: string | null } | null = null

  constructor(
    userDataDir: string,
    private readonly onTelemetry: (event: StatusLineTelemetryEvent) => void,
    deps: StatusLineBridgeDeps = {},
  ) {
    this.platform = deps.platform ?? process.platform
    this.baseEnv = deps.env ?? process.env
    this.bridgeRoot = join(userDataDir, 'cli-quota-bridge')
    this.launchDir = join(this.bridgeRoot, `launch-${randomUUID()}`)
    this.bridgeScriptPath = join(this.bridgeRoot, 'bridge.cjs')
    this.findNodeFn = deps.findNode ?? ((env) => (
      this.platform === 'win32' ? findWindowsExecutable('node', env) : findPosixExecutable('node', env)
    ))
    this.findGitBashFn = deps.findGitBash ?? ((env) => defaultFindGitBash(env))
    this.claudeTrustedFn = deps.claudeTrusted ?? ((folders, env) => claudeProjectTrusted(folders, env))
    this.managedClaudeSettingsPathFn = deps.managedClaudeSettingsPath ?? (() => defaultManagedClaudeSettingsPath(this.platform, this.baseEnv))
    this.registryClaudePoliciesFn = deps.registryClaudePolicies
      ?? (this.platform === 'win32' && process.platform === 'win32' ? readRegistryClaudePolicies : async () => [])
    this.diagnostic = deps.diagnostic ?? (() => {})
  }

  setEnabled(enabled: boolean): number {
    if (this.enabled === enabled) return this.generation
    this.enabled = enabled
    this.generation++
    if (!enabled) {
      // Immediately retire all tokens so no in-flight or running tab can repopulate state,
      // while leaving settings/bridge files on disk so running chained statusLines never break.
      for (const spawn of this.activeSpawns.values()) spawn.retired = true
    }
    return this.generation
  }

  currentGeneration(): number {
    return this.generation
  }

  listeningPort(): number | null {
    return this.port
  }

  async start(): Promise<void> {
    if (this.closed) return
    if (this.port !== null) return
    if (this.startPromise) return this.startPromise
    const work = (async () => {
      try {
        await mkdir(this.launchDir, { recursive: true })
        await writeFileAtomic(this.bridgeScriptPath, BRIDGE_SCRIPT_SOURCE)
        void this.sweepDeadLaunchDirs().catch(() => {})
      } catch (error) {
        this.diagnostic(`Could not prepare CLI quota bridge files: ${String(error)}`)
        return
      }
      try {
        const server = createServer((req, res) => this.handleRequest(req, res))
        await new Promise<void>((resolveListen, rejectListen) => {
          server.once('error', rejectListen)
          server.listen(0, '127.0.0.1', () => {
            server.off('error', rejectListen)
            resolveListen()
          })
        })
        const addr = server.address()
        if (this.closed || !addr || typeof addr === 'string') {
          server.close()
          return
        }
        this.server = server
        this.port = addr.port
      } catch (error) {
        this.diagnostic(`Could not start CLI quota loopback listener: ${String(error)}`)
      }
    })().finally(() => {
      if (this.startPromise === work && this.port === null) this.startPromise = null
    })
    this.startPromise = work
    return work
  }

  private async sweepDeadLaunchDirs(): Promise<void> {
    const entries = await readdir(this.bridgeRoot, { withFileTypes: true }).catch(() => [])
    const ownName = this.launchDir.slice(this.bridgeRoot.length + 1)
    for (const entry of entries) {
      if (!entry.isDirectory() || !entry.name.startsWith('launch-') || entry.name === ownName) continue
      await rm(join(this.bridgeRoot, entry.name), { recursive: true, force: true }).catch(() => {})
    }
  }

  private matchActiveToken(authHeader: string | undefined): ActiveSpawnRecord | null {
    if (!authHeader || !authHeader.startsWith('Bearer ')) return null
    const raw = authHeader.slice(7).trim()
    if (raw.length < 32 || raw.length > 128) return null
    const candidate = Buffer.from(raw, 'utf8')
    for (const spawn of this.activeSpawns.values()) {
      if (spawn.tokenBuf.length === candidate.length && timingSafeEqual(spawn.tokenBuf, candidate)) {
        return spawn
      }
    }
    return null
  }

  private handleRequest(req: IncomingMessage, res: ServerResponse): void {
    if (req.method !== 'POST' || req.url !== '/quota') {
      res.writeHead(404)
      res.end()
      return
    }
    // Authenticate bearer token BEFORE reading any body bytes.
    const spawn = this.matchActiveToken(req.headers.authorization)
    if (!spawn) {
      res.writeHead(401)
      res.end()
      req.resume()
      return
    }
    if (!this.enabled || spawn.retired || spawn.generation !== this.generation) {
      res.writeHead(204)
      res.end()
      req.resume()
      return
    }
    const contentLength = Number(req.headers['content-length'])
    if (Number.isFinite(contentLength) && contentLength > MAX_LOOPBACK_BODY_BYTES) {
      res.writeHead(413)
      res.end()
      req.resume()
      return
    }
    const chunks: Buffer[] = []
    let bytes = 0
    let settled = false
    const finish = (status: number): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (!res.headersSent) res.writeHead(status)
      res.end()
    }
    const timer = setTimeout(() => {
      finish(408)
      req.destroy()
    }, LOOPBACK_READ_TIMEOUT_MS)
    req.on('data', (chunk: Buffer) => {
      if (settled) return
      bytes += chunk.length
      if (bytes > MAX_LOOPBACK_BODY_BYTES) {
        finish(413)
        req.destroy()
        return
      }
      chunks.push(chunk)
    })
    req.on('error', () => finish(400))
    req.on('end', () => {
      if (settled) return
      clearTimeout(timer)
      if (!this.enabled || spawn.retired || spawn.generation !== this.generation) {
        finish(204)
        return
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as { cli?: unknown; payload?: unknown; observedAt?: unknown }
        if (parsed.cli !== spawn.cli || !parsed.payload || typeof parsed.payload !== 'object' || Array.isArray(parsed.payload)) {
          finish(400)
          return
        }
        const observedAt = typeof parsed.observedAt === 'string' && Number.isFinite(Date.parse(parsed.observedAt))
          ? new Date(Date.parse(parsed.observedAt)).toISOString()
          : new Date().toISOString()
        this.onTelemetry({
          spawnId: spawn.spawnId,
          tabId: spawn.tabId,
          cli: spawn.cli,
          contextKey: spawn.contextKey,
          generation: spawn.generation,
          observedAt,
          payload: parsed.payload as Record<string, unknown>,
        })
        finish(204)
      } catch {
        finish(400)
      }
    })
  }

  private async resolveNodePath(env: NodeJS.ProcessEnv): Promise<string | null> {
    const now = Date.now()
    if (this.nodeCache && now - this.nodeCache.at < 60_000) return this.nodeCache.path
    const found = await this.findNodeFn(env).catch(() => null)
    this.nodeCache = { at: now, path: found }
    return found
  }

  /**
   * Every policy an administrator, or the person's registry, has for Claude Code on this computer. macOS profiles and the
   * policy a server sends are not among them.
   */
  private async managedClaudePolicies(): Promise<Record<string, unknown>[]> {
    const path = this.managedClaudeSettingsPathFn()
    const parts = join(dirname(path), 'managed-settings.d')
    const now = Date.now()
    if (!this.registryCache || now - this.registryCache.at >= 60_000) {
      this.registryCache = { at: now, policies: this.registryClaudePoliciesFn().catch(() => []) }
    }
    const [names, registry] = await Promise.all([readdir(parts).catch(() => []), this.registryCache.policies])
    const files = await Promise.all([path, ...names.filter((name) => !name.startsWith('.') && name.endsWith('.json')).map((name) => join(parts, name))]
      .map(readJsonFileOrNull))
    const stored = registry.map((text) => { try { return record(JSON.parse(text)) } catch { return null } })
    return [...files, ...stored].filter((policy) => policy !== null)
  }

  private async inspectClaudeEffectiveSettings(cwd: string, env: NodeJS.ProcessEnv, trustFolders?: readonly string[]): Promise<{
    skipReason: StatusLineBridgeSkipReason | null
    chainedCommand: string | null
  }> {
    const candidates = trustFolders && trustFolders.length > 0 ? trustFolders : [cwd]
    const trusted = await this.claudeTrustedFn(candidates, env).catch(() => false)
    if (!trusted) return { skipReason: 'untrusted-workspace', chainedCommand: null }

    // Claude Code ranks these sources and can leave one out. Any of them counts here: a bridge skipped for nothing only
    // leaves the limits to the usage check.
    if ((await this.managedClaudePolicies()).some((managed) => (
      managed.allowManagedHooksOnly === true || managed.disableAllHooks === true || managed.statusLine !== undefined
    ))) return { skipReason: 'policy-blocked', chainedCommand: null }

    // Precedence order (highest to lowest): local -> project -> user
    const layers = await Promise.all([
      readJsonFileOrNull(join(cwd, '.claude', 'settings.local.json')),
      readJsonFileOrNull(join(cwd, '.claude', 'settings.json')),
      readJsonFileOrNull(join(claudeConfigRoot(env), 'settings.json')),
    ])
    for (const layer of layers) {
      if (!layer) continue
      if (typeof layer.disableAllHooks === 'boolean') {
        if (layer.disableAllHooks) return { skipReason: 'policy-blocked', chainedCommand: null }
        break
      }
    }
    for (const layer of layers) {
      if (!layer || layer.statusLine === undefined || layer.statusLine === null) continue
      const sl = record(layer.statusLine)
      if (sl.type !== undefined && sl.type !== 'command') {
        return { skipReason: 'unrecognized-statusline', chainedCommand: null }
      }
      const cmd = typeof sl.command === 'string' && sl.command.trim() ? sl.command : null
      return { skipReason: null, chainedCommand: cmd }
    }
    return { skipReason: null, chainedCommand: null }
  }

  private async inspectAntigravityEffectiveSettings(cwd: string, env: NodeJS.ProcessEnv): Promise<{
    skipReason: StatusLineBridgeSkipReason | null
    chainedCommand: string | null
    padding: number
    stackWithDefault: boolean
  }> {
    // Never execute a repo-local `.gemini/settings.json` statusLine through our bridge:
    // if the repository defines its own statusLine, skip injection so agy enforces its own trust policy.
    const repoLayer = await readJsonFileOrNull(join(cwd, '.gemini', 'settings.json'))
    if (repoLayer && repoLayer.statusLine !== undefined && repoLayer.statusLine !== null) {
      return { skipReason: 'policy-blocked', chainedCommand: null, padding: 0, stackWithDefault: true }
    }
    const userLayer = await readJsonFileOrNull(join(antigravityDataRoot(env), 'settings.json'))
    if (userLayer && userLayer.statusLine !== undefined && userLayer.statusLine !== null) {
      const sl = record(userLayer.statusLine)
      if (sl.type !== undefined && sl.type !== 'command') {
        return { skipReason: 'unrecognized-statusline', chainedCommand: null, padding: 0, stackWithDefault: true }
      }
      // Respect enabled: false — never execute a user's disabled command.
      if (sl.enabled === false) {
        return { skipReason: null, chainedCommand: null, padding: 0, stackWithDefault: true }
      }
      const cmd = typeof sl.command === 'string' && sl.command.trim() ? sl.command : null
      const padding = typeof sl.padding === 'number' && Number.isSafeInteger(sl.padding) && sl.padding >= 0 ? sl.padding : 0
      const stackWithDefault = typeof sl.stack_with_default === 'boolean' ? sl.stack_with_default : !cmd
      return { skipReason: null, chainedCommand: cmd, padding, stackWithDefault }
    }
    return { skipReason: null, chainedCommand: null, padding: 0, stackWithDefault: true }
  }

  async prepareSpawn(options: {
    tabId: string
    cli: StatusLineCli
    cwd: string
    trustFolders?: readonly string[]
    contextKey: string
    env?: NodeJS.ProcessEnv
    helpText: string | null
    existingArgs: readonly string[]
  }): Promise<PrepareStatusLineResult> {
    const startGen = this.generation
    const isAborted = (): boolean => !this.enabled || this.closed || this.generation !== startGen
    if (isAborted()) return { prepared: null, skipReason: 'disabled' }
    if (!helpSupportsSettingsFlag(options.helpText)) return { prepared: null, skipReason: 'unsupported-flag' }
    if (hasSettingsFlag(withoutUltracodeArgs(options.existingArgs))) return { prepared: null, skipReason: 'existing-settings' }
    await this.start()
    if (isAborted()) return { prepared: null, skipReason: 'disabled' }
    if (this.port === null) return { prepared: null, skipReason: 'loopback-unavailable' }

    const env = options.env ?? this.baseEnv
    const nodePath = await this.resolveNodePath(env)
    if (isAborted()) return { prepared: null, skipReason: 'disabled' }
    if (!nodePath) return { prepared: null, skipReason: 'no-runtime' }

    let chainedCommand: string | null = null
    let chainedShell: string | null = null
    let chainedShellArgs: string[] = []
    let padding = 0
    let stackWithDefault = true

    if (options.cli === 'claude') {
      const inspected = await this.inspectClaudeEffectiveSettings(options.cwd, env, options.trustFolders)
      if (inspected.skipReason) return { prepared: null, skipReason: inspected.skipReason }
      chainedCommand = inspected.chainedCommand
      if (chainedCommand) {
        if (this.platform === 'win32') {
          const bash = this.findGitBashFn(env)
          if (!bash) return { prepared: null, skipReason: 'no-runtime' }
          chainedShell = bash
          chainedShellArgs = ['-c']
        } else {
          chainedShell = '/bin/sh'
          chainedShellArgs = ['-c']
        }
      }
    } else {
      const inspected = await this.inspectAntigravityEffectiveSettings(options.cwd, env)
      if (inspected.skipReason) return { prepared: null, skipReason: inspected.skipReason }
      chainedCommand = inspected.chainedCommand
      padding = inspected.padding
      stackWithDefault = inspected.stackWithDefault
      if (chainedCommand) {
        if (this.platform === 'win32') {
          chainedShell = env.ComSpec || 'cmd.exe'
          chainedShellArgs = ['/c']
        } else {
          chainedShell = '/bin/sh'
          chainedShellArgs = ['-c']
        }
      }
    }

    const spawnId = randomUUID()
    const token = randomBytes(32).toString('hex')
    const tokenBuf = Buffer.from(token, 'utf8')
    const bridgeConfigPath = join(this.launchDir, `${spawnId}-bridge.json`)
    const settingsPath = join(this.launchDir, `${spawnId}-settings.json`)
    const files = [bridgeConfigPath, settingsPath]
    const envAdditions: Record<string, string> = {}

    await mkdir(this.launchDir, { recursive: true })
    await writeFileAtomic(bridgeConfigPath, JSON.stringify({
      port: this.port,
      token,
      cli: options.cli,
      chainedCommand,
      chainedShell,
      chainedShellArgs,
    }))
    if (this.platform !== 'win32') {
      await chmod(bridgeConfigPath, 0o600).catch(() => {})
    }

    let statusLineCommand: string
    if (this.platform === 'win32' && options.cli === 'antigravity') {
      // Go's exec.Command("cmd", "/c", command) escapes embedded quotes as \", and cmd.exe reads
      // .cmd files in the OEM code page rather than UTF-8. Keeping the batch file ASCII-only and
      // expanding all three paths from UTF-16 environment variables handles spaces, &, %, and
      // non-ASCII user profile paths safely on any Windows code page.
      const runCmdPath = join(this.launchDir, `${spawnId}-run.cmd`)
      files.push(runCmdPath)
      const cmdBody = `@echo off\r\n"%${QUOTA_BRIDGE_NODE_ENV}%" "%${QUOTA_BRIDGE_SCRIPT_ENV}%" "%${QUOTA_BRIDGE_CONFIG_ENV}%"\r\n`
      await writeFileAtomic(runCmdPath, cmdBody)
      envAdditions[QUOTA_BRIDGE_AGY_CMD_ENV] = `"${runCmdPath}"`
      envAdditions[QUOTA_BRIDGE_NODE_ENV] = nodePath
      envAdditions[QUOTA_BRIDGE_SCRIPT_ENV] = this.bridgeScriptPath
      envAdditions[QUOTA_BRIDGE_CONFIG_ENV] = bridgeConfigPath
      // Avoid `call`, which triggers a second %VAR% expansion pass and corrupts literal %NAME% path segments.
      statusLineCommand = `%${QUOTA_BRIDGE_AGY_CMD_ENV}%`
    } else if (this.platform === 'win32') {
      // Claude Code on Windows executes statusLine.command through Git Bash.
      const toBashPath = (p: string): string => posixSingleQuote(p.replace(/\\/g, '/'))
      statusLineCommand = `${toBashPath(nodePath)} ${toBashPath(this.bridgeScriptPath)} ${toBashPath(bridgeConfigPath)}`
    } else {
      statusLineCommand = `${posixSingleQuote(nodePath)} ${posixSingleQuote(this.bridgeScriptPath)} ${posixSingleQuote(bridgeConfigPath)}`
    }

    const statusLineSettings = options.cli === 'claude'
      ? { statusLine: { type: 'command', command: statusLineCommand }, ...(ultracodeArgsAt(options.existingArgs) >= 0 ? { ultracode: true } : {}) }
      : {
        ...(antigravityListsSubcommand(options.helpText, 'agentview') ? { agentViewOnStart: false } : {}),
        statusLine: { type: 'command', command: statusLineCommand, enabled: true, padding, stack_with_default: stackWithDefault },
      }
    await writeFileAtomic(settingsPath, JSON.stringify(statusLineSettings))

    if (isAborted()) {
      await Promise.all(files.map((file) => rm(file, { force: true }).catch(() => {})))
      return { prepared: null, skipReason: 'disabled' }
    }

    const recordEntry: ActiveSpawnRecord = {
      spawnId,
      tabId: options.tabId,
      cli: options.cli,
      contextKey: options.contextKey,
      generation: startGen,
      tokenBuf,
      files,
      retired: false,
    }
    this.activeSpawns.set(spawnId, recordEntry)
    let tabSet = this.byTabId.get(options.tabId)
    if (!tabSet) {
      tabSet = new Set()
      this.byTabId.set(options.tabId, tabSet)
    }
    tabSet.add(spawnId)

    const retireToken = (): void => {
      recordEntry.retired = true
    }
    const cleanupFiles = async (): Promise<void> => {
      recordEntry.retired = true
      this.activeSpawns.delete(spawnId)
      const set = this.byTabId.get(options.tabId)
      if (set) {
        set.delete(spawnId)
        if (set.size === 0) this.byTabId.delete(options.tabId)
      }
      await Promise.all(files.map((file) => rm(file, { force: true }).catch(() => {})))
    }

    return {
      prepared: {
        spawnId,
        args: ['--settings', settingsPath],
        envAdditions,
        retireToken,
        cleanupFiles,
      },
      skipReason: null,
    }
  }

  /** Retires all active spawn tokens for a tab immediately on unload/restart/close transitions. */
  retireTabTokens(tabId: string): void {
    const ids = this.byTabId.get(tabId)
    if (!ids) return
    for (const id of ids) {
      const entry = this.activeSpawns.get(id)
      if (entry) entry.retired = true
    }
  }

  hasActiveUnretiredSpawnForTab(tabId: string): boolean {
    const ids = this.byTabId.get(tabId)
    if (!ids) return false
    for (const id of ids) {
      const entry = this.activeSpawns.get(id)
      if (entry && !entry.retired && entry.generation === this.generation) return true
    }
    return false
  }

  async stop(): Promise<void> {
    this.closed = true
    this.enabled = false
    for (const spawn of this.activeSpawns.values()) spawn.retired = true
    this.activeSpawns.clear()
    this.byTabId.clear()
    const server = this.server
    this.server = null
    this.port = null
    if (server) {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()))
    }
    await rm(this.launchDir, { recursive: true, force: true }).catch(() => {})
  }
}
