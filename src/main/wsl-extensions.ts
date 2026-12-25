import type { Stats } from 'node:fs'
import { lstat, readdir, realpath, statfs } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { discoverCopilotCapabilities, runCopilotCommand } from './copilot-command.js'
import { buildPluginInstallArgs, buildResourceMutationArgs, isCopilotResourceAction } from './copilot-resources.js'
import { cliHasExplicitEnvOverride, cliSkillsLocations } from './pr-workflow-skills.js'
import { withoutSensitiveEnvironment } from './secure-credentials.js'
import { SESSION_CLIS, sessionCliLabel, type SessionCli } from './session-cli.js'
import { parsePackSource, skillPacks } from './skill-packs.js'
import { resolveCli } from './wsl-linux-session.js'
import { validLinuxRoot } from './wsl-location.js'
import type { WslRequest } from './wsl-protocol.js'
import { skillNames, withWslSkillsHome } from './wsl-skills.js'

const overrides = { copilot: 'COPILOT_HOME', claude: 'CLAUDE_CONFIG_DIR', codex: 'CODEX_HOME', antigravity: 'ANTIGRAVITY_GEMINI_DIR' }

async function nativePath(path: string) {
  if (await realpath(path) !== path || (await statfs(path)).type === 0x01021997) throw new Error('Use native Linux storage without links.')
}

function owned(path: string, info: Stats) {
  if (info.uid !== process.getuid?.() || (info.mode & 0o022)) throw new Error('Use Linux files owned and writable only by this user. Check the owner and permissions of ' + path)
}

async function directory(path: string) {
  const info = await lstat(path)
  if (!info.isDirectory()) throw new Error('Expected a Linux directory without links.')
  owned(path, info)
  await nativePath(path)
}

async function existing(path: string) {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error
    return undefined
  })
}

async function checkedHome(cli: SessionCli, explicitOnly: boolean, environment: NodeJS.ProcessEnv) {
  if (process.platform !== 'linux' || !SESSION_CLIS.includes(cli)) throw new Error('Choose a Linux CLI.')
  const home = environment.HOME ?? homedir()
  const override = environment[overrides[cli]]
  if (explicitOnly && !cliHasExplicitEnvOverride(cli, environment)) throw new Error('Choose an explicit Linux test home.')
  for (const path of [home, override]) {
    if (path !== undefined && (!validLinuxRoot(path) || path === '/' || /^\/mnt\/[a-z](\/|$)/i.test(path)
      || /[\p{Cf}\p{Cc}\p{Zl}\p{Zp}]/u.test(path))) throw new Error('Invalid Linux CLI home.')
  }
  const env = { ...withoutSensitiveEnvironment(environment), HOME: home }
  const locations = cliSkillsLocations(cli, env, home)
  await nativePath(home)
  await nativePath(dirname(locations.baseDir))
  if (await existing(locations.baseDir)) await directory(locations.baseDir)
  return { locations, env, home }
}

async function packFile(path: string, info: Stats, registry: string) {
  owned(path, info)
  await nativePath(path)
  if (info.nlink === 1) return
  // An interrupted publish can leave the exclusive staging link in this same registry.
  if (info.nlink === 2) {
    for (const name of await readdir(registry)) {
      if (!/^[a-f0-9-]{36}\.tmp$/.test(name)) continue
      const tmp = await existing(join(registry, name))
      if (tmp?.isFile() && tmp.dev === info.dev && tmp.ino === info.ino) return
    }
  }
  throw new Error('Unexpected Linux skill file link.')
}

type PackRequest = Extract<WslRequest, { op: 'packs' | 'change-pack' }>
type PluginRequest = Extract<WslRequest, { op: 'plugins' | 'change-plugin' }>

export async function linuxPacks(request: PackRequest, environment = process.env) {
  const { cli } = request
  const { locations, env, home } = await checkedHome(cli, request.explicitOnly, environment)
  const { skillsDir, baseDir } = locations
  const store = skillPacks(cli, env, home, {
    lock: work => withWslSkillsHome(locations, async () => {
      if (request.op === 'change-pack' && request.target !== skillsDir) throw new Error('Linux skills folder changed. Reopen skill packs.')
      return work()
    }, false),
    directory,
    file: (path, info) => packFile(path, info, join(baseDir, '.copilot-desktop-skill-packs')),
    async names() {
      const names = new Set<string>()
      await skillNames(skillsDir, names)
      if (cli === 'copilot' || cli === 'codex') await skillNames(join(home, '.agents', 'skills'), names)
      return names
    },
  })
  const resolved = await resolveCli(cli, env)
  if (!resolved.version) throw new Error('Install Linux ' + sessionCliLabel(cli) + ' in this distribution and try again.')
  if (request.op === 'packs') return store.list()
  const change = request.change
  if (change.action === 'install') await store.install(parsePackSource(change.source))
  else if (change.action === 'remove' || change.action === 'forget') await store.remove(change.id, change.token, change.action === 'forget')
  else throw new Error('Invalid Linux skill pack action.')
  return null
}

async function checkPluginPaths(base: string) {
  if (!await existing(base)) return
  await directory(base)
  for (const name of ['plugins', 'installed-plugins', 'config.json', 'settings.json']) {
    const path = join(base, name)
    const info = await existing(path)
    if (!info) continue
    if (name.endsWith('.json')) {
      if (!info.isFile() || info.nlink !== 1) throw new Error('Use a Linux Copilot configuration without links.')
      owned(path, info)
      await nativePath(path)
    } else await directory(path)
  }
}

export async function linuxPlugins(root: string, request: PluginRequest, environment = process.env) {
  const { locations: { baseDir }, env } = await checkedHome('copilot', request.explicitOnly, environment)
  if (request.op === 'change-plugin' && request.target !== baseDir) throw new Error('Linux Copilot home changed. Refresh plugins.')
  await checkPluginPaths(baseDir)
  const resolution = await resolveCli('copilot', env)
  if ('cli' in resolution || !resolution.version) throw new Error('Install Linux Copilot CLI in this distribution and refresh plugins.')
  const options = { cwd: root, env }
  const caps = await discoverCopilotCapabilities(resolution, (cli, args, probe) => runCopilotCommand(cli, args, { ...probe, ...options }))
  if (caps.probeFailed) throw new Error('Could not check Linux Copilot capabilities. Check the CLI and retry.')
  if (!caps.plugins) throw new Error('Update Linux Copilot CLI to a version with plugin management.')
  if (request.op === 'plugins') {
    const result = await runCopilotCommand(resolution, ['plugins', 'list', '--json'], options)
    return { target: baseDir, output: (result.stdout || result.stderr).trim().slice(0, 500_000) }
  }
  const { action, value } = request.change
  if ((action !== 'install' && !isCopilotResourceAction(action)) || typeof value !== 'string') throw new Error('Invalid plugin action.')
  const args = action === 'install' ? buildPluginInstallArgs(value) : buildResourceMutationArgs(action, 'plugin', value)
  if (args[2] !== value || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value)) throw new Error('Invalid plugin name or source.')
  await checkPluginPaths(baseDir)
  const result = await runCopilotCommand(resolution, args, { ...options, timeout: 120_000 })
  return result.stderr.trim().slice(0, 2048)
}
