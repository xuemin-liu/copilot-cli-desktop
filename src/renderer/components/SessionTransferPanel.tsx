import { useDisabledClis } from '../disabled-clis.js'
import { useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { describeOtherCliPermissions } from '../../main/agent-cli-settings.js'
import { PERMISSION_PRESET_INFO } from '../../main/permission-presets.js'
import { SESSION_CLIS, sessionCliLabel, type SessionCli, type SessionCliChoice } from '../../main/session-cli.js'
import { cleanTransferText, MAX_TRANSFER_CHARS, transferPrompt, transferSettings, type SessionTransfer } from '../../main/session-transfer-format.js'
import type { DesktopState, SessionWorktreeInfo, WorkspaceProfile } from '../../main/types.js'
import { workspaceIdentity, workspaceLabel } from '../../main/wsl-location.js'
import { errorMessage } from '../errors.js'
import { useShowImport } from './ImportedContext.js'

export interface TransferPreview {
  mode: 'import' | 'export'
  data: SessionTransfer
}

function permissions(profile: WorkspaceProfile, cli: SessionCli): string {
  if (cli === 'copilot') return PERMISSION_PRESET_INFO[profile.permissionPreset].label
  return describeOtherCliPermissions(cli, profile.otherCli?.[cli])
}

export function SessionTransferPanel({ preview, desktop, dialogProfileId, close }: {
  preview: TransferPreview
  desktop: DesktopState
  /** New session opens a modal for the chosen workspace. The Sessions dock stays inline. */
  dialogProfileId?: string
  close: (notice?: string, started?: boolean) => void
}): JSX.Element {
  const importing = preview.mode === 'import'
  const showImport = useShowImport()
  const { data } = preview
  const [text, setText] = useState(data.text)
  const [normalized, setNormalized] = useState(false)
  const blocked = useDisabledClis()
  const [cli, setCli] = useState(data.cli)
  const [available, setAvailable] = useState<{
    key: string
    choices: SessionCliChoice[]
    worktrees: SessionWorktreeInfo[]
    worktreeError?: string
  }>()
  const [startIn, setStartIn] = useState('folder')
  const [refresh, setRefresh] = useState(0)
  const [destination, setDestination] = useState(dialogProfileId ?? desktop.activeProfileId ?? '')
  const dialog = useRef<HTMLDialogElement>(null)
  const finishing = useRef(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [confirmed, setConfirmed] = useState<string | null>(null)
  const profile = desktop.profiles.find(item => item.id === destination)
  const access = profile && permissions(profile, cli)
  const key = profile && workspaceIdentity(profile)
  const loaded = available?.key === key ? available : undefined
  const selectedCli = loaded?.choices.find(choice => choice.cli === cli)
  const linked = loaded?.worktrees.find(tree => tree.path === startIn)
  const worktree = profile?.wsl && startIn === 'new' ? 'new' : linked ?? null
  const settings = profile && transferSettings(profile, cli)
  const review = JSON.stringify([settings, startIn, worktree])
  const ready = confirmed === review && !!text.trim() && !pending
  const canStart = !!profile && !!settings && (startIn === 'folder' || !!worktree)
    && selectedCli?.error === null && !blocked.includes(cli)

  useEffect(() => { setConfirmed(null) }, [review])

  useLayoutEffect(() => {
    const element = dialog.current
    if (!element) return
    element.showModal()
    return () => element.close()
  }, [])

  useEffect(() => {
    if (!importing || !key) return
    let stale = false
    setAvailable(undefined)
    setConfirmed(null)
    const api = window.copilotDesktop
    const trees = profile?.wsl
      ? api.listSessionWorktrees(destination).then(worktrees => ({ worktrees }), cause => ({ worktrees: [], worktreeError: errorMessage(cause) }))
      : Promise.resolve({ worktrees: [] })
    void Promise.all([api.listSessionClis(destination), trees]).then(([choices, result]) => {
      if (!stale) setAvailable({ key, choices, ...result })
    }, cause => { if (!stale) setError(errorMessage(cause)) })
    return () => { stale = true }
  }, [importing, key, destination, refresh])

  async function finish(start: boolean): Promise<void> {
    if (!ready || finishing.current || (start && !canStart)) return
    finishing.current = true
    setPending(true)
    setError('')
    let copied = false
    try {
      const edited = { ...data, text, partial: data.partial || text !== data.text }
      if (!importing) {
        if (await window.copilotDesktop.saveSessionTransfer(edited)) close('Transfer saved. Keep the JSON file private.')
        return
      }
      await window.copilotDesktop.copyText(transferPrompt(edited))
      copied = true
      if (start) {
        const tabId = await window.copilotDesktop.startSessionTransfer(destination, cli, edited, { settings: settings!, worktree })
        if (!tabId) throw new Error('The new session is no longer open.')
        showImport?.(tabId, edited)
        close('Context copied. Choose Paste into prompt in the new session when the CLI is ready.', true)
        return
      }
      close('Context copied. Paste it into a CLI prompt, add your next request and review before sending.')
    } catch (cause) {
      setError((copied ? 'Context copied, but the session could not start. ' : '') + errorMessage(cause))
      if (start) setConfirmed(null)
      if (start && worktree === 'new') {
        // Linux may have made the worktree before launch failed. Offer it on retry.
        setStartIn('folder')
        setRefresh(value => value + 1)
      }
    } finally {
      finishing.current = false
      setPending(false)
    }
  }

  const cancel = (): void => { if (!finishing.current) close() }
  const panel = <div className="session-transfer">
    <h3>{importing ? 'Import session' : 'Export session'} · {sessionCliLabel(data.cli)}</h3>
    {dialogProfileId && <p>Review the destination below. Cancel to return to your draft.</p>}
    {!data.text ? <p role="status">No verified text is available. Write a handoff with the goal, progress and next steps.</p>
      : data.partial && <p role="status">Partial conversation. Earlier or recent messages may be missing. Check the goal and latest progress.</p>}
    <p>{importing
      ? 'Only use files you trust. Remove unsafe instructions and secrets. Clipboard history may sync across devices.'
      : 'Review the saved conversation for secrets and paths. Automatic redaction can miss sensitive text. Anyone with the JSON file can read it.'}</p>
    <label>Conversation and notes
      <textarea autoFocus rows={12} value={text} maxLength={MAX_TRANSFER_CHARS} disabled={pending} spellCheck={false}
        onChange={event => {
          const clean = cleanTransferText(event.target.value)
          if (clean !== event.target.value) setNormalized(true)
          setText(clean)
          setConfirmed(null)
        }} />
    </label>
    {normalized && <p role="status">Hidden formatting or control characters were replaced with spaces. Check the edited text.</p>}
    <span className="desktop-session-details">{text.length} / {MAX_TRANSFER_CHARS} characters · 256 KiB file limit</span>
    {importing ? <>
      <label>Destination workspace
        <select value={profile?.id ?? ''} disabled={pending} onChange={event => {
          setDestination(event.target.value)
          setStartIn('folder')
          setConfirmed(null)
          setError('')
        }}>
          <option value="">Choose a workspace</option>
          {desktop.profiles.map(item => <option key={item.id} value={item.id}>
            {item.name}{item.wsl && ' · WSL · ' + item.wsl.name}
          </option>)}
        </select>
      </label>
      <label>Run
        <select value={cli} disabled={pending || !loaded} onChange={event => {
          setCli(event.target.value as SessionCli)
          setStartIn('folder')
          setConfirmed(null)
        }}>
          {SESSION_CLIS.map(value => {
            const choice = loaded?.choices.find(item => item.cli === value)
            return <option value={value} key={value} disabled={!choice || blocked.includes(value) || !!choice.error}>
              {sessionCliLabel(value)}{blocked.includes(value) ? ' (disabled)' : choice?.error ? ' (unavailable)' : ''}
            </option>
          })}
        </select>
      </label>
      {profile?.wsl && <label>Start in
        <select value={startIn} disabled={pending || !loaded} onChange={event => {
          setStartIn(event.target.value)
          setConfirmed(null)
        }}>
          <option value="folder">Workspace folder</option>
          <option value="new">New Git worktree</option>
          {loaded?.worktrees.map(tree => <option key={tree.path} value={tree.path}>
            {tree.branch ?? 'Detached'} · {tree.path}
          </option>)}
          {startIn.startsWith('/') && !linked && <option disabled value={startIn}>Worktree unavailable</option>}
        </select>
      </label>}
      {profile ? <p>{workspaceLabel(profile)}{linked && <><br />Worktree · {linked.path}</>}
        {worktree === 'new' && <><br />Desktop will create a new Git worktree in this distribution.</>}
        <br />Permissions · {access}
        {!loaded && !error && <><br />Checking installed CLIs…</>}
        {selectedCli?.error && <><br />{selectedCli.error}</>}
        {loaded?.worktreeError && <><br />Could not list linked worktrees. {loaded.worktreeError}</>}
        {(error || selectedCli?.error || loaded?.worktreeError) && <button type="button" disabled={pending}
          onClick={() => { setError(''); setConfirmed(null); setRefresh(value => value + 1) }}>Refresh destinations</button>}
      </p> : <p>Add or select a workspace to start a session.</p>}
      <p>The new session will show a preview. Choose Paste into prompt when the CLI is ready. Desktop sends nothing. Bring your code separately.</p>
    </> : <p>Transfers conversation text only. Import starts a fresh session. Files, tools and permissions stay here.</p>}
    <label className="transfer-confirm">
      <input type="checkbox" checked={confirmed === review} disabled={pending}
        onChange={event => setConfirmed(event.target.checked ? review : null)} />
      {importing ? 'I reviewed the text and destination settings.' : 'I reviewed the text for sensitive information.'}
    </label>
    {error && <p className="desktop-sessions-errors" role="alert">{error}</p>}
    <div className="transfer-actions">
      {importing && <button type="button" className="primary-button"
        disabled={!ready || !canStart}
        onClick={() => void finish(true)}>Copy &amp; start new session</button>}
      <button type="button" disabled={!ready} onClick={() => void finish(false)}>{importing ? 'Copy only' : 'Save transfer…'}</button>
      <button type="button" disabled={pending} onClick={cancel}>Cancel</button>
    </div>
  </div>
  if (!dialogProfileId) return panel
  // Repeated Escape can fire a non-cancelable native close. Keep errors visible until the operation settles.
  return <dialog className="session-import-dialog" aria-label="Import session" ref={dialog}
    closedby={pending ? 'none' : 'closerequest'}
    onCancel={event => { event.preventDefault(); cancel() }}>
    {panel}
  </dialog>
}
