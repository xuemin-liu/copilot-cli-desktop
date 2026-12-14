import { useState, type JSX } from 'react'
import type { CollectionAction, SessionCollection } from '../../main/session-collections.js'

interface Props {
  collections: SessionCollection[]
  selected: SessionCollection | undefined
  disabled: boolean
  select(id: string | null): void
  edit(action: CollectionAction): Promise<boolean>
}

export function SessionCollections({ collections, selected, disabled, select, edit }: Props): JSX.Element {
  const [form, setForm] = useState<'create' | 'rename' | 'delete' | null>(null)
  const [name, setName] = useState('')
  const pinned = collections.filter(item => item.pinned)
  const submit = async (): Promise<void> => {
    if (!form || disabled) return
    const action: CollectionAction = form === 'create' ? { type: 'create', name }
      : form === 'delete' ? { type: 'delete', id: selected!.id } : { type: 'rename', id: selected!.id, name }
    if (await edit(action)) setForm(null)
  }
  return <fieldset className="session-collections" disabled={disabled && !form} aria-label="Collections">
    {form ? <form onSubmit={event => { event.preventDefault(); void submit() }}>
      {form === 'delete' ? <p>Delete “{selected?.name}”? All sessions will be kept.</p> :
        <input autoFocus aria-label="Collection name" placeholder="Collection name" maxLength={80} required value={name}
          onChange={event => setName(event.target.value)} />}
      <button type="submit" disabled={disabled || (form !== 'delete' && !name.trim())}>{form === 'delete' ? 'Delete collection' : 'Save'}</button>
      <button type="button" onClick={() => setForm(null)}>Cancel</button>
    </form> : <>
      {pinned.length > 0 && <div className="pinned-collections" role="group" aria-label="Pinned collections">
        {pinned.map(item => <button key={item.id} title={item.name} aria-pressed={selected?.id === item.id}
          onClick={() => select(selected?.id === item.id ? null : item.id)}>{item.name}</button>)}
      </div>}
      <div>
        <select aria-label="Filter by collection" value={selected?.id ?? ''} onChange={event => select(event.target.value || null)}>
          <option value="">All sessions</option>
          {collections.map(item => <option key={item.id} value={item.id}>{item.name} ({item.sessionIds.length})</option>)}
        </select>
        <button onClick={() => { setName(''); setForm('create') }}>New collection</button>
      </div>
      {selected && <div>
        <button onClick={() => void edit({ type: 'pin', id: selected.id, pinned: !selected.pinned })}>{selected.pinned ? 'Unpin' : 'Pin'}</button>
        <button onClick={() => { setName(selected.name); setForm('rename') }}>Rename</button>
        <button onClick={() => setForm('delete')}>Delete</button>
      </div>}
    </>}
  </fieldset>
}

export function SessionMembership({ collections, selected, disabled, edit, id, title }:
  Omit<Props, 'select'> & { id: string; title: string }): JSX.Element | null {
  if (!collections.length) return null
  if (selected) return <button className="desktop-session-edit" disabled={disabled}
    aria-label={'Remove ' + title + ' from ' + selected.name}
    onClick={() => void edit({ type: 'remove', id: selected.id, sessionId: id })}>Remove from collection</button>
  return <select className="session-membership" aria-label={'Collections for ' + title} disabled={disabled} value=""
    onChange={event => {
      const item = collections.find(collection => collection.id === event.target.value)
      if (item) void edit({ type: item.sessionIds.includes(id) ? 'remove' : 'add', id: item.id, sessionId: id })
    }}>
    <option disabled value="">Collections…</option>
    {collections.map(item => <option key={item.id} value={item.id}>
      {item.sessionIds.includes(id) ? 'Remove from ' : 'Add to '}{item.name}
    </option>)}
  </select>
}
