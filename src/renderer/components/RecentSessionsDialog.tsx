import { useEffectEvent, useLayoutEffect, useRef, useState, type JSX } from 'react'
import { sessionCliLabel } from '../../main/session-cli.js'
import type { DesktopState } from '../../main/types.js'
import { workspaceLabel } from '../../main/wsl-location.js'
import { initialSelection, isRecentShortcut, pruneSelection, recentSessionIds, recordFocus, type RecentSelection } from '../recent-sessions.js'
import { tabShortcutOwner } from '../tab-shortcuts.js'

interface Picker extends RecentSelection {
  opener: HTMLElement | null
}

function restoreFocus(opener: HTMLElement | null): void {
  const pane = opener?.closest('.session-pane')
  if (opener?.isConnected && opener.getClientRects().length && !opener.matches(':disabled') && (!pane || pane.matches('.session-pane-focused'))) {
    opener.focus({ preventScroll: true })
    return
  }
  const focused = document.querySelector('.session-pane-focused')
  const target = focused?.querySelector<HTMLElement>('.session-stopped-notice button:enabled')
    ?? focused?.querySelector<HTMLElement>('.xterm-helper-textarea')
  target?.focus()
}

export function useRecentSessions(state: DesktopState, current: string | null, enabled: boolean, activate: (id: string) => void) {
  const visits = useRef<string[]>([])
  const [picker, setPicker] = useState<Picker | null>(null)
  const ids = recentSessionIds(state.tabs, state.multipleDocuments ? [] : state.poppedOutTabIds)
  useLayoutEffect(() => {
    visits.current = recordFocus(visits.current, ids, current)
  }, [state.tabs, state.poppedOutTabIds, current])

  if (picker && !enabled) setPicker(null)
  const selection = picker && enabled && pruneSelection(picker, ids)
  if (picker && selection && selection !== picker) setPicker({ ...picker, ...selection })

  function canOpen(): boolean {
    return enabled && !picker && !document.querySelector('dialog:modal, [aria-modal="true"]')
  }

  function open(opener: HTMLElement | null, reverse = false): void {
    if (!canOpen()) return
    setPicker({ ...initialSelection(visits.current, ids, current, reverse), opener })
  }

  // Capture before xterm. Holding Enter through a switch must not press Resume or send a line.
  const held = useRef(new Set<string>())
  const keydown = useEffectEvent((event: KeyboardEvent): void => {
    if (event.key === 'Enter' || event.key === 'Escape') {
      if (event.repeat && (picker || held.current.has(event.key))) {
        event.preventDefault()
        event.stopPropagation()
      } else if (picker) held.current.add(event.key)
      return
    }
    if (!isRecentShortcut(event) || tabShortcutOwner(event.target) === 'terminal' || !canOpen()) return
    event.preventDefault()
    event.stopPropagation()
    if (!event.repeat) open(document.activeElement instanceof HTMLElement ? document.activeElement : null, event.shiftKey)
  })
  useLayoutEffect(() => {
    const release = (event: KeyboardEvent): void => { held.current.delete(event.key) }
    const clear = (): void => held.current.clear()
    window.addEventListener('keydown', keydown, true)
    window.addEventListener('keyup', release, true)
    window.addEventListener('blur', clear)
    return () => {
      window.removeEventListener('keydown', keydown, true)
      window.removeEventListener('keyup', release, true)
      window.removeEventListener('blur', clear)
    }
  }, [])

  function finish(id?: string): void {
    if (!picker || (id !== undefined && !ids.includes(id))) return
    setPicker(null)
    if (id === undefined) restoreFocus(picker.opener)
    else {
      if (id === current) restoreFocus(null)
      activate(id)
    }
  }

  return {
    open,
    dialog: picker && enabled ? <RecentSessionsDialog state={state} picker={picker} current={current} finish={finish}
      choose={selected => setPicker({ ...picker, selected })} /> : null,
  }
}

function RecentSessionsDialog({ state, picker, current, finish, choose }: {
  state: DesktopState
  picker: Picker
  current: string | null
  finish: (id?: string) => void
  choose: (id: string) => void
}): JSX.Element {
  const dialog = useRef<HTMLDialogElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const { ids, selected } = picker
  const index = ids.findIndex(id => id === selected)
  useLayoutEffect(() => {
    const element = dialog.current!
    // Native close restores the last focused element. A stale split-pane opener would reactivate that pane.
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur()
    element.showModal()
    return () => element.close()
  }, [])
  useLayoutEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [selected, index])

  function close(id?: string): void {
    dialog.current?.close()
    finish(id)
  }
  return <dialog ref={dialog} className="input-dialog recent-sessions" aria-labelledby="recent-title"
    onCancel={event => { event.preventDefault(); close() }}
    onKeyDown={event => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return
      if (isRecentShortcut(event.nativeEvent) || event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault()
        event.stopPropagation()
        list.current?.focus()
        const backwards = event.key === 'ArrowUp' || (event.key === 'Tab' && event.shiftKey)
        if (ids.length) choose(ids[(index + (backwards ? -1 : 1) + ids.length) % ids.length]!)
      } else if (event.key === 'Escape' || (event.key === 'Enter' && !(event.target instanceof HTMLButtonElement))) {
        event.preventDefault()
        event.stopPropagation()
        if (event.key === 'Escape') close()
        else if (selected) close(selected)
      }
    }}>
    <h2 id="recent-title">Recent open sessions</h2>
    <div ref={list} role="listbox" tabIndex={0} aria-labelledby="recent-title"
      aria-activedescendant={selected ? 'recent-option-' + index : undefined}>
      {ids.map((id, i) => {
        const tab = state.tabs.find(item => item.id === id)!
        const profile = state.profiles.find(item => item.id === tab.workspaceProfileId)
        const worktree = tab.worktree ?? tab.wslWorktree
        const path = worktree?.path ?? tab.launchWorktreePath ?? tab.sessionCwd ?? (profile && workspaceLabel(profile))
        return <div key={id} id={'recent-option-' + i} role="option" aria-selected={id === selected}
          aria-current={id === current} onClick={() => close(id)}>
          <strong>{tab.title}</strong>
          <span>{[sessionCliLabel(tab.cli), tab.sideChat && 'Side chat', tab.reviewer && 'Reviewer',
            tab.status === 'dormant' && 'Dormant', id === current && 'Current'].filter(Boolean).join(' · ')}</span>
          <small>{[profile?.name, worktree?.branch, path].filter(Boolean).join(' · ')}</small>
        </div>
      })}
    </div>
    {!ids.length && <p role="status">No open sessions in this window.</p>}
    <footer><span>↑ ↓ to choose · Enter to switch</span><button type="button" onClick={() => close()}>Cancel</button></footer>
  </dialog>
}
