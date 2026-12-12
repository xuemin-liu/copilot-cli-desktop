import type { LocalStorageCategory, LocalStorageResult, LocalStorageSize } from '../../main/local-storage.js'
import { formatFileSize } from '../file-viewers.js'

const rows: ReadonlyArray<[LocalStorageCategory, string]> = [
  ['checkpoints', 'Turn checkpoints'],
  ['sessionMetadata', 'Saved session metadata'],
  ['logs', 'Logs'],
]

function displaySize(size?: LocalStorageSize): string {
  if (!size) return '—'
  if (size.status === 'timed-out') return 'Timed out'
  if (size.bytes === null) return 'Unavailable'
  const formatted = formatFileSize(size.bytes)
  return size.status === 'partial' ? `${formatted} · Incomplete` : formatted
}

interface Props {
  result: LocalStorageResult | 'unavailable' | null
  measuring: boolean
  savingCheckpoints: boolean
  measure: () => void
}

export function LocalStorageSettings({ result, measuring, savingCheckpoints, measure }: Props) {
  const measurement = result && result !== 'unavailable' && result.status === 'measured' ? result : null
  const incomplete = measurement && Object.values(measurement.categories).some(size => size.status !== 'complete')
  const total = measurement && (measurement.totalBytes === null ? 'Unavailable'
    : `${formatFileSize(measurement.totalBytes)}${incomplete ? ' · Incomplete' : ''}`)
  const status = savingCheckpoints ? 'Saving checkpoint settings…'
    : measuring ? 'Measuring local storage…'
    : result === 'unavailable' ? 'Local storage measurement is unavailable. Try again.'
    : result?.status === 'busy' ? 'Still finishing the last measurement. Try again shortly.'
    : result?.status === 'checkpoint-update' ? 'Measure again after the checkpoint settings update.'
    : !measurement ? 'Storage has not been measured yet.'
    : incomplete ? 'Some storage could not be measured.' : 'Measurement complete.'
  const measuredAt = measurement ? new Date(measurement.measuredAt) : null

  return <section>
    <h2>Local storage</h2>
    <p className="settings-disclaimer">File sizes for the Desktop data below. Saved session metadata includes preferences stored in the same file.</p>
    <dl className="settings-definition-list">
      {rows.map(([key, label]) => {
        const size = measurement?.categories[key]
        return <div key={key}>
          <dt>{label}</dt><dd title={size?.bytes != null ? `${size.bytes.toLocaleString()} bytes` : undefined}>{displaySize(size)}</dd>
        </div>
      })}
      <div><dt>Total of measured items</dt><dd>{total ?? '—'}</dd></div>
    </dl>
    <p className="settings-disclaimer" role="status">
      {status}
      {measuredAt && <> Measured <time dateTime={measuredAt.toISOString()}>{measuredAt.toLocaleString()}</time>.</>}
    </p>
    <div className="settings-actions">
      <button type="button" disabled={measuring || savingCheckpoints} onClick={measure}>{result ? 'Refresh' : 'Measure'}</button>
    </div>
  </section>
}
