import { useEffect, useLayoutEffect, useRef, useState, type JSX } from 'react'
import type { SkillPackList, SkillPackPreview } from '../../main/skill-pack-format.js'
import { sessionCliLabel } from '../../main/session-cli.js'
import type { DesktopSessionTab } from '../../main/types.js'
import { errorMessage } from '../errors.js'

export function SkillPacksDialog({ tab, close }: { tab: DesktopSessionTab; close: () => void }): JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null)
  const [list, setList] = useState<SkillPackList & { key: string }>()
  const [preview, setPreview] = useState<SkillPackPreview | null>(null)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const label = sessionCliLabel(tab.cli)
  const prefix = tab.cli === 'codex' ? '$' : '/'
  const api = window.copilotDesktop

  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])

  useEffect(() => {
    void api.skillPacks(tab.id).then(setList, cause => setError(errorMessage(cause)))
  }, [tab.id])

  async function run(work: () => Promise<void>): Promise<void> {
    setPending(true)
    setError('')
    setNotice('')
    try { await work() }
    catch (cause) { setError(errorMessage(cause)) }
    finally { setPending(false) }
  }

  function change(action: 'install' | 'remove' | 'forget', token: string): void {
    void run(async () => {
      if (!list || !await api.changeSkillPack(tab.id, action, token, list.key)) return
      setPreview(null)
      setList(undefined)
      setNotice(action === 'forget' ? 'Desktop stopped tracking this pack. Its files are still in place.'
        : (action === 'install' ? 'Pack installed.' : 'Pack removed.') + ' If needed, reload skills or start a new session.')
      setList(await api.skillPacks(tab.id))
    })
  }

  return (
    <dialog ref={dialog} className="input-dialog skill-packs" aria-label="Desktop skill packs"
      onCancel={event => { event.preventDefault(); if (!pending) close() }}>
      <h2>Skill packs · {label}{tab.wslDistro && ' · ' + tab.wslDistro}</h2>
      <p>Skills apply to all projects for this CLI and may become active immediately.</p>
      {list && <p><code>{list.target}</code></p>}
      {list?.unreadable.map(file => <p key={file} role="alert">Cannot read pack record <bdi>{file}</bdi>. Check the file in .copilot-desktop-skill-packs.</p>)}
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {preview ? <>
        <h3>{preview.id} · {preview.version}</h3>
        <p>From <bdi>{preview.source}</bdi></p>
        <p>Review every instruction. Agents may use these skills automatically and follow their instructions to run commands.
          Names can shadow other skills or commands.</p>
        <div className="skill-pack-files" tabIndex={0} aria-label="Skill file preview">
          {preview.skills.map(skill => <section key={skill.name}>
            <strong>{prefix}{skill.name}</strong>
            <pre>{skill.markdown}</pre>
          </section>)}
        </div>
        <div className="input-dialog-actions">
          <button disabled={pending} onClick={() => { setPreview(null); setError('') }}>Back</button>
          <button className="primary-button" disabled={pending} onClick={() => change('install', preview.token)}>Install pack…</button>
        </div>
      </> : <>
        {list?.packs.map(pack => <section key={pack.id}>
          <strong>{pack.id} · {pack.version}</strong>
          <p><code>{pack.names.map(name => prefix + name).join(', ')}</code></p>
          {pack.problems.map(problem => <p key={problem} role="alert">{problem}</p>)}
          <button disabled={pending || !pack.canRemove} onClick={() => change('remove', pack.token)}>Remove…</button>
          <button disabled={pending} onClick={() => change('forget', pack.token)}>Forget and keep files…</button>
        </section>)}
        {list && !list.packs.length && !list.unreadable.length && <p>No packs installed. To share your own skills, use <code>{prefix}create-desktop-skill-pack</code>.</p>}
        <div className="input-dialog-actions">
          <button disabled={pending} onClick={close}>Close</button>
          <button className="primary-button" disabled={pending || !list}
            onClick={() => list && void run(async () => setPreview(await api.previewSkillPack(tab.id, list.key)))}>Choose pack…</button>
        </div>
      </>}
    </dialog>)
}
