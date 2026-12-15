import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { JSX, KeyboardEvent } from 'react'
import type { DesktopSessionTab } from '../../main/types.js'
import {
  BUNDLED_SKILL_INFO,
  PR_WORKFLOW_SKILL_NAMES,
  bundledSkillsUnavailableReason,
  skillUsageExample,
  type PrWorkflowSkillName,
} from '../../main/bundled-skills.js'
import { sessionCliLabel } from '../../main/session-cli.js'
import { SkillPacksDialog } from './SkillPacksDialog.js'
import { focusPrompt } from '../prompt-insert.js'

const MENU_WIDTH = 440

/**
 * The session header's list of Desktop's bundled skills. Choosing one puts its invocation in this session's own prompt box
 * through main, which checks the session again and never presses Enter; anything already typed stays.
 */
export function BundledSkillsMenu({ tab }: { tab: DesktopSessionTab }): JSX.Element {
  const [packs, setPacks] = useState(false)
  const [open, setOpen] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  // A refusal that rests only on what Desktop cannot see: the skill the person may insert anyway once they have looked.
  const [overridable, setOverridable] = useState<PrWorkflowSkillName | null>(null)
  const [pending, setPending] = useState(false)
  const [placement, setPlacement] = useState<{ top: number; left: number; width: number; maxHeight: number } | null>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const buttonRef = useRef<HTMLButtonElement>(null)
  const menuId = useId()
  const unavailable = bundledSkillsUnavailableReason(tab)
  const cliLabel = sessionCliLabel(tab.cli)

  useEffect(() => {
    if (!open) return
    const close = (event: PointerEvent): void => {
      if (!rootRef.current?.contains(event.target as Node)) setOpen(false)
    }
    document.addEventListener('pointerdown', close, true)
    return () => document.removeEventListener('pointerdown', close, true)
  }, [open])

  // Placed against the window, not the pane: a narrow pop-out or a squeezed pane must not clip the labels.
  useLayoutEffect(() => {
    if (!open) return
    const place = (): void => {
      const button = buttonRef.current?.getBoundingClientRect()
      if (!button) return
      const margin = 8
      const width = Math.max(0, Math.min(MENU_WIDTH, window.innerWidth - 2 * margin))
      const left = Math.min(Math.max(margin, button.right - width), Math.max(margin, window.innerWidth - width - margin))
      const top = button.bottom + 4
      setPlacement({ top, left, width, maxHeight: Math.max(120, window.innerHeight - top - margin) })
    }
    place()
    window.addEventListener('resize', place)
    return () => {
      window.removeEventListener('resize', place)
      // Opened again, the menu stays hidden until it is placed afresh, and takes focus only then.
      setPlacement(null)
    }
  }, [open])

  // A hidden element cannot take focus: wait for the placement that shows the menu.
  const placed = placement !== null
  useEffect(() => {
    if (!open || !placed) return
    const root = rootRef.current
    const target = root?.querySelector<HTMLButtonElement>('.bundled-skills-item:enabled')
      ?? root?.querySelector<HTMLButtonElement>('[role="menuitem"]:not([disabled])')
      ?? root?.querySelector<HTMLDivElement>('[role="menu"]')
    target?.focus()
  }, [open, placed])

  const choose = (name: PrWorkflowSkillName, promptConfirmed = false): void => {
    if (pending) return
    setPending(true)
    setNotice(null)
    setOverridable(null)
    void window.copilotDesktop.insertSkill(tab.id, name, promptConfirmed).then((result) => {
      if (!result.ok) {
        setNotice(result.reason)
        if (result.overridable) setOverridable(name)
        return
      }
      setOpen(false)
      focusPrompt(tab.id)
    }, (error: unknown) => setNotice(`Could not insert the skill: ${String(error)}`)).finally(() => setPending(false))
  }

  // On the wrapper, so the keys work from the Skills button too while the menu is open.
  const onMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (!open) return
    if (event.key === 'Escape') {
      event.preventDefault()
      setOpen(false)
      buttonRef.current?.focus()
      return
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp' && event.key !== 'Home' && event.key !== 'End') return
    const items = [...(rootRef.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled])') ?? [])]
    if (items.length === 0) return
    event.preventDefault()
    const at = items.indexOf(document.activeElement as HTMLButtonElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : (at + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
    items[next]?.focus()
  }

  return (
    <div className="bundled-skills" ref={rootRef} onKeyDown={onMenuKeyDown}>
      <button type="button" ref={buttonRef} className="bundled-skills-toggle" aria-haspopup="menu" aria-expanded={open}
        aria-controls={open ? menuId : undefined} title="Insert a bundled skill or manage skill packs"
        onClick={() => { setNotice(null); setOverridable(null); setOpen(value => !value) }}>Skills ▾</button>
      {packs && <SkillPacksDialog key={tab.id + tab.cli} tab={tab} close={() => { setPacks(false); buttonRef.current?.focus() }} />}
      {open && (
        <div className="bundled-skills-menu" id={menuId} role="menu" aria-label={`Bundled skills for ${tab.title}`} tabIndex={-1}
          style={placement ? { top: placement.top, left: placement.left, width: placement.width, maxHeight: placement.maxHeight } : { visibility: 'hidden' }}>
          <button type="button" role="menuitem" className="manage-skill-packs" disabled={pending} aria-haspopup="dialog"
            onClick={() => { setOpen(false); setPacks(true) }}>Manage skill packs…</button>
          <p className="bundled-skills-intro">
            Inserts the skill into this {cliLabel} prompt without sending it. Add your input, then press Enter.
          </p>
          {unavailable && <p className="bundled-skills-notice" role="note">{unavailable}</p>}
          {PR_WORKFLOW_SKILL_NAMES.map((name) => {
            const info = BUNDLED_SKILL_INFO[name]
            return (
              <button type="button" role="menuitem" key={name} className="bundled-skills-item" disabled={unavailable !== null || pending}
                onClick={() => choose(name)}>
                <span className="bundled-skills-name">{name}</span>
                <span className="bundled-skills-summary">{info.summary}</span>
                <span className="bundled-skills-example">Example: <code>{skillUsageExample(tab.cli, name)}</code></span>
                <span className="bundled-skills-input">You supply: {info.argument.hint}</span>
              </button>
            )
          })}
          {notice && <p className="bundled-skills-notice" role="alert">{notice}</p>}
          {notice && overridable && (
            <button type="button" className="bundled-skills-override" disabled={pending} onClick={() => choose(overridable, true)}>
              Insert: the {cliLabel} prompt is showing
            </button>
          )}
        </div>
      )}
    </div>
  )
}
