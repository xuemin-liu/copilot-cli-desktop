/** History reads stay independent of optional model calls. Hold only the approved operation, never conversation text. */
import {
  desktopConfig,
  configWritesBlocked,
} from './main-variables.js'
import { wsl } from './main.js'
import { wslKey } from './wsl-location.js'
import {
  historyModelFailures,
  validHistoryModel,
  type WslHistoryModel,
  type HistoryAction,
  type HistoryModelReply,
} from './wsl-history-model.js'
import type { LinuxSwitchSource } from './wsl-protocol.js'
import { validSessionTitle } from './session-title.js'
import { normalizeSessionSummary } from './desktop-session-catalog.js'
import { WslReadTimeout } from './wsl-client.js'

const running = new Map<string, AbortController>()
// A settings write can fail and roll back. Never let an unsaved opt-in send text.
export const pendingHistorySettings = new WeakSet<WslHistoryModel>()

export function effectiveHistoryModel(profileId: string): WslHistoryModel | undefined {
  const profile = desktopConfig.profiles.find(item => item.id === profileId)
  const grant = profile?.wslHistoryModel
  if (!profile?.wsl || !validHistoryModel(grant) || grant.location !== wslKey(profile.wsl)
    || configWritesBlocked || pendingHistorySettings.has(grant) || desktopConfig.disabledClis.includes('copilot')) return
  return grant
}

interface ModelTarget {
  tabId: string
  profileId: string
  worktree: string | undefined
  source: LinuxSwitchSource
  selection: WslHistoryModel
  action: HistoryAction
  deadline: number
  signal: AbortSignal
  current: () => boolean
}

export async function askHistoryModel(target: ModelTarget): Promise<HistoryModelReply> {
  const { tabId, profileId, worktree, source, selection, action } = target
  const location = desktopConfig.profiles.find(profile => profile.id === profileId)?.wsl
  const client = wsl.existingSession(profileId, worktree)
  if (!location || !client || !selection[action]) return { reason: 'unavailable' }
  const current = () => !target.signal.aborted && target.current() && selection === effectiveHistoryModel(profileId)
    && client.started && wsl.existingSession(profileId, worktree) === client
    && client.target.guid === location.guid && client.target.name === location.name
    && client.target.root === (worktree ?? location.root)
  if (!current()) return { reason: 'changed' }
  // Leave room for the final name check and the local result before the outer 30-second deadline.
  const timeoutMs = Math.min(20_000, Math.floor(target.deadline - performance.now() - 5_000))
  if (timeoutMs < 500) return { reason: 'timeout' }
  running.get(tabId)?.abort()
  const controller = new AbortController()
  running.set(tabId, controller)
  const timeout = AbortSignal.timeout(timeoutMs + 1000)
  const signal = AbortSignal.any([target.signal, controller.signal, timeout])
  const monitor = setInterval(() => { if (!current()) controller.abort() }, 150)
  try {
    const check = () => { if (!current()) controller.abort() }
    const result = await client.call({ op: 'session-model', source, project: location.root, action, selection, timeoutMs },
      check, undefined, signal)
    if (signal.aborted || !current()) return { reason: 'changed' }
    if (result && typeof result === 'object') {
      if ('reason' in result && typeof result.reason === 'string' && Object.hasOwn(historyModelFailures, result.reason)) {
        return { reason: result.reason }
      }
      if ('text' in result && typeof result.text === 'string') {
        if (action === 'title' && validSessionTitle(result.text)) return { text: result.text }
        if (action === 'summary' && result.text && normalizeSessionSummary(result.text) === result.text) return { text: result.text }
      }
    }
    return { reason: 'unavailable' }
  } catch (error) {
    if (timeout.aborted || error instanceof WslReadTimeout) return { reason: 'timeout' }
    return { reason: signal.aborted ? 'changed' : 'unavailable' }
  } finally {
    clearInterval(monitor)
    if (running.get(tabId) === controller) running.delete(tabId)
  }
}
