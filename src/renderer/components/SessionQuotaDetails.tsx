import type { JSX } from 'react'
import {
  formatQuotaAge,
  formatQuotaReset,
  isQuotaWindowExpired,
  quotaPercentSeverity,
  type CliQuotaSnapshot,
} from '../../main/cli-quota-types.js'
import { sessionCliLabel } from '../../main/session-cli.js'

export interface SessionQuotaDetailsProps {
  snapshot: CliQuotaSnapshot
  activeBucketId?: string | undefined
  refreshing?: boolean
  nowMs?: number
  compact?: boolean
  /** A reading of a WSL session. No status line feeds it: Refresh asks the Linux CLI itself. */
  linux?: boolean
  onRefresh?: (() => void) | undefined
}

function emptyStatusMessage(snapshot: CliQuotaSnapshot): string {
  const label = sessionCliLabel(snapshot.cli)
  switch (snapshot.staleReason) {
    case 'not-installed':
      return `${label} is not installed.`
    case 'restart-required':
      return `Restart this ${label} tab to report live limits.`
    case 'no-telemetry':
      return `No live limits reported by ${label} yet (may be disabled by hooks/policy or API-key auth).`
    case 'unsupported':
      return snapshot.error || `Live limits are unavailable for ${label}.`
    case 'signed-out':
      return `Sign in to ${label} to see its limits.`
    case 'error':
      return snapshot.error || `Could not read ${label} limits.`
    case 'window-reset':
      return snapshot.cli === 'claude' || snapshot.cli === 'antigravity'
        ? 'Previous limit window reset — awaiting next turn.'
        : 'Limit window reset — refresh to check.'
    case 'awaiting-session':
      if (snapshot.cli === 'claude' || snapshot.cli === 'antigravity') {
        return `Awaiting first turn in ${label} to capture live limits.`
      }
      break
  }
  return 'No live limits captured yet.'
}

export function SessionQuotaDetails({
  snapshot,
  activeBucketId,
  refreshing = false,
  nowMs = Date.now(),
  compact = false,
  linux = false,
  onRefresh,
}: SessionQuotaDetailsProps): JSX.Element {
  const cliName = sessionCliLabel(snapshot.cli)
  const age = formatQuotaAge(snapshot.updatedAt, nowMs)
  const isStatusLineCli = !linux && (snapshot.cli === 'claude' || snapshot.cli === 'antigravity')
  const refreshTitle = refreshing
    ? `Refreshing ${cliName} limits…`
    : isStatusLineCli
      ? `Check latest ${cliName} telemetry (updates on native CLI turns)`
      : `Refresh ${cliName} limits`

  return (
    <section
      className={`session-quota-details${compact ? ' session-quota-details-compact' : ''}`}
      aria-label={`${cliName} usage details`}
    >
      <div className="session-quota-header">
        <div className="session-quota-heading">
          <strong className="session-quota-cli">{cliName}</strong>
          {snapshot.planLabel && snapshot.planLabel !== cliName && (
            <span className="session-quota-plan">{snapshot.planLabel}</span>
          )}
          {snapshot.provisional && snapshot.windows.length > 0 && (
            <span className="session-quota-provisional" title="Loaded from local cache or rollout; sidebar alerts stay off until live verification.">
              cached
            </span>
          )}
        </div>
        <div className="session-quota-meta">
          {age && <span className="session-quota-age" title={snapshot.updatedAt ? new Date(snapshot.updatedAt).toLocaleString() : undefined}>{age}</span>}
          {onRefresh && (
            <button
              type="button"
              className="icon-button session-quota-refresh"
              aria-label={`Refresh ${cliName} usage`}
              aria-disabled={refreshing ? 'true' : undefined}
              aria-busy={refreshing ? 'true' : undefined}
              title={refreshTitle}
              onClick={() => { if (!refreshing) onRefresh() }}
            >
              {refreshing ? '…' : '↻'}
            </button>
          )}
        </div>
      </div>

      {snapshot.windows.length === 0 ? (
        <p className="session-quota-empty">{emptyStatusMessage(snapshot)}</p>
      ) : (
        <>
          {(snapshot.staleReason === 'restart-required' || snapshot.staleReason === 'unsupported' || snapshot.staleReason === 'no-telemetry') && (
            <p className="session-quota-empty">{emptyStatusMessage(snapshot)}</p>
          )}
          <div className="session-quota-windows">
            {snapshot.windows.map((window) => {
              const expired = isQuotaWindowExpired(window, nowMs)
              const severity = window.disabled || window.unlimited || expired || snapshot.provisional
                ? 'normal'
                : quotaPercentSeverity(window.usedPercent)
              const resetText = expired
                ? 'reset'
                : formatQuotaReset(window.resetsAt, nowMs)
              const pctValue = window.usedPercent !== null ? Math.round(window.usedPercent) : null
              const valueText = window.disabled
                ? 'Disabled'
                : window.unlimited
                  ? 'Unlimited'
                  : expired
                    ? 'Reset'
                    : pctValue !== null
                      ? `${pctValue}%${window.usedCount != null && window.limitCount != null && window.limitCount > 0 ? ` (${window.usedCount}/${window.limitCount})` : ''}`
                      : '—'
              const barWidth = window.disabled || window.unlimited || expired || window.usedPercent === null
                ? 0
                : Math.min(100, Math.max(0, window.usedPercent))

              const activeBucket = !linux && !snapshot.provisional && activeBucketId === window.id
              return (
                <div key={window.id} className={`session-quota-row session-quota-row-${severity}`}>
                  <div className="session-quota-row-top">
                    <span className="session-quota-label">
                      {window.label}
                      {activeBucket && (
                        <span className="session-quota-active" title="Governing limit for the active model">active</span>
                      )}
                    </span>
                    <span className="session-quota-value">{valueText}</span>
                  </div>
                  {!window.disabled && !window.unlimited && window.usedPercent !== null && (
                    <div className="session-quota-bar" aria-hidden="true">
                      <div
                        className={`session-quota-bar-fill session-quota-bar-${severity}`}
                        style={{ width: `${barWidth}%` }}
                      />
                    </div>
                  )}
                  {resetText && !window.disabled && (
                    <div className="session-quota-reset">
                      {expired ? 'Reset — awaiting update' : `Resets ${resetText}`}
                    </div>
                  )}
                </div>
              )
            })}
          </div>
        </>
      )}
    </section>
  )
}
