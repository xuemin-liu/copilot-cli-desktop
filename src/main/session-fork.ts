import { cp, lstat, mkdtemp, readdir, rename, rm } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { forkStagedCopilotSession, isForkSessionId } from './copilot-rpc.js'
import { scanSessionHistory, SessionHistoryValidationError } from './session-history.js'
import type { CopilotResolution } from './types.js'

type ForkRequest = typeof forkStagedCopilotSession

const STAGING_PREFIX = '.desktop-side-fork-'
/** Far longer than a fork can take, so another Desktop's fork is never touched. */
const STALE_STAGING_MS = 60 * 60_000

export function copilotSessionRoot(env: NodeJS.ProcessEnv): string {
  return join(resolve(env.COPILOT_HOME || join(homedir(), '.copilot')), 'session-state')
}

/** Removes copies left by a fork that was killed before it could clean up, as by `wsl --shutdown`. */
export async function removeStaleForkStaging(environment: NodeJS.ProcessEnv, now = Date.now()): Promise<void> {
  const root = copilotSessionRoot(environment)
  for (const entry of await readdir(root, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || !/^\.desktop-side-fork-[A-Za-z0-9]{6}$/.test(entry.name)) continue
    const folder = join(root, entry.name)
    const info = await lstat(folder).catch(() => null)
    if (info?.isDirectory() && now - info.mtimeMs > STALE_STAGING_MS) await rm(folder, { recursive: true, force: true }).catch(() => {})
  }
}

/** Do not mutate, resume, lock, or rename the live source. Fork only inside
 * a disposable COPILOT_HOME on the same volume, then atomically publish the
 * fresh child directory. Copilot owns the fork's event/metadata format.
 * Once `signal` aborts, nothing is published and the staged copy is removed.
 */
export async function forkSessionSnapshot(
  resolution: CopilotResolution,
  cwd: string,
  environment: NodeJS.ProcessEnv,
  sourceSessionId: string,
  title: string,
  requestFork: ForkRequest = forkStagedCopilotSession,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted()
  if (!isForkSessionId(sourceSessionId)) throw new Error('Enter the full source session UUID shown by /session in Copilot')
  const root = copilotSessionRoot(environment)
  const source = join(root, sourceSessionId)
  const historyPath = join(source, 'events.jsonl')
  const sourceInfo = await lstat(source).catch(() => null)
  if (!sourceInfo?.isDirectory() || sourceInfo.isSymbolicLink()) throw new Error('The source must be an existing local Copilot session')
  const staging = await mkdtemp(join(root, STAGING_PREFIX))
  try {
    const frozenHistory = join(staging, 'source-events.jsonl')
    let expected: Awaited<ReturnType<typeof scanSessionHistory>>
    try { expected = await scanSessionHistory(historyPath, sourceSessionId, frozenHistory, signal) }
    catch (error) {
      signal?.throwIfAborted()
      const reason = error instanceof SessionHistoryValidationError
        ? 'The source history format is unsupported or invalid'
        : 'Could not read or snapshot the source history'
      throw new Error(`${reason}: ${error instanceof Error ? error.message : String(error)}. The original session was not changed.`, { cause: error })
    }
    const stagedSource = join(staging, 'session-state', sourceSessionId)
    await cp(source, stagedSource, {
      recursive: true,
      filter: async (path) => {
        signal?.throwIfAborted()
        // Only runtime files at the session root are excluded. Attachments
        // may legitimately have these names. Windows names ignore casing.
        const name = process.platform === 'win32' ? basename(path).toLowerCase() : basename(path)
        if (dirname(path) === source && /^(?:inuse\..*\.lock|\.workspace-fork\.lock|events\.jsonl)$/.test(name)) return false
        if ((await lstat(path)).isSymbolicLink()) throw new Error('Session contains symbolic links; it cannot be safely staged for forking')
        return true
      },
    })
    await rename(frozenHistory, join(stagedSource, 'events.jsonl'))
    const forkId = await requestFork(resolution, cwd, {
      ...environment, COPILOT_HOME: staging, COPILOT_DISABLE_KEYTAR: '1',
    }, sourceSessionId, title, signal)
    if (!isForkSessionId(forkId) || forkId === sourceSessionId) throw new Error('Copilot did not create an independent fork')
    const stagedFork = join(staging, 'session-state', forkId)
    const forkInfo = await lstat(stagedFork)
    if (!forkInfo.isDirectory() || forkInfo.isSymbolicLink()) throw new Error('Invalid fork directory returned by Copilot')
    // Refuse to overwrite any existing session. UUIDs come from Copilot,
    // but existence checks are still required before publishing a folder.
    const destination = join(root, forkId)
    if (await lstat(destination).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false
      throw error
    })) throw new Error('Copilot returned a session ID that already exists; no history was replaced')
    // Reject empty or incompatible helper output instead of opening a
    // context-less side chat. Copilot may rewrite event IDs/metadata, but
    // the saved conversation must survive in its original order.
    try {
      const actual = await scanSessionHistory(join(stagedFork, 'events.jsonl'), forkId, undefined, signal)
      if (expected.messages !== actual.messages || expected.digest !== actual.digest) throw new SessionHistoryValidationError('Conversation was not preserved')
    } catch (error) {
      signal?.throwIfAborted()
      const reason = error instanceof SessionHistoryValidationError
        ? 'Copilot returned incomplete or unsupported fork history'
        : 'Could not read the fork history'
      throw new Error(`${reason}: ${error instanceof Error ? error.message : String(error)}. The original session was not changed.`, { cause: error })
    }
    // Whoever asked may already have been told that the result is unknown.
    signal?.throwIfAborted()
    await rename(stagedFork, destination)
    return forkId
  } finally {
    // `staging` is the unique mkdtemp child above, never the live source/root.
    await rm(staging, { recursive: true, force: true }).catch(() => {})
  }
}
