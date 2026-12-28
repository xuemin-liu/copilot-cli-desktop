import { ChevronDown, ChevronUp } from 'lucide-react'
import { useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { JSX, KeyboardEvent, ReactNode, RefObject } from 'react'
import { createPortal } from 'react-dom'
import type { NumberedDiffLine } from '../../main/git-diff-lines.js'
import { changeAtScroll, changeMarkers, contextHeight, diffChanges, markerTarget, selectedChange } from '../diff-navigation.js'
import type { ChangeBounds, ChangeMarker, ChangePosition, DiffChange } from '../diff-navigation.js'

export interface ChangeNavigation {
  toolbar: HTMLElement | null
  ready: boolean
}

type ScrollRef = RefObject<HTMLPreElement | null>

export function DiffViewport({ root, rows, navigation, truncated, children }: {
  root: ScrollRef; rows: NumberedDiffLine[]; navigation: ChangeNavigation | undefined; truncated: boolean; children: ReactNode
}): JSX.Element {
  const wholeFile = !!navigation
  const changes = useMemo(() => wholeFile ? diffChanges(rows) : [], [wholeFile, rows])
  const [content, setContent] = useState<HTMLSpanElement | null>(null)
  const lines = (
    <pre ref={root} tabIndex={-1} className="git-diff-lines" style={{ userSelect: 'text' }}>
      {wholeFile ? <span ref={setContent} className="git-diff-content">{children}</span> : children}
    </pre>
  )
  if (!navigation) return lines
  // Keep the same scroller and editors mounted even while revalidating, or if all changes fall past the cap.
  return (
    <div className="git-diff-viewport">
      {/* Put the overview before the per-line comment buttons in keyboard order. */}
      {changes.length > 0 && navigation.toolbar && content && (
        <GitDiffNavigation root={root} content={content} changes={changes} truncated={truncated}
          toolbar={navigation.toolbar} ready={navigation.ready} />
      )}
      {lines}
    </div>
  )
}

// Each row starts with the code line. Its inline notes and editors move later lines without extending this one.
function codeLine(content: HTMLElement, index: number): Element {
  return content.children[index]!.firstElementChild!
}

function highlight(content: HTMLElement, change: DiffChange, viewportBottom: number): () => void {
  // A new file can be one 4,000-line block. Animate only the lines in view and batch layout reads before writes.
  const lines: Element[] = []
  for (let i = change.start; i <= change.end; i++) {
    const line = codeLine(content, i)
    if (line.getBoundingClientRect().top >= viewportBottom) break
    lines.push(line)
  }
  for (const line of lines) line.setAttribute('data-jump', '')
  const clear = (): void => {
    window.clearTimeout(timer)
    for (const line of lines) line.removeAttribute('data-jump')
  }
  const timer = window.setTimeout(clear, 1000)
  return clear
}

/** The toolbar and rail share one selection. Scrolling re-renders neither GitPanel nor the thousands of diff rows. */
function GitDiffNavigation({ root, content, changes, toolbar, ready, truncated }: {
  root: ScrollRef; content: HTMLSpanElement; changes: DiffChange[]
  toolbar: HTMLElement; ready: boolean; truncated: boolean
}): JSX.Element {
  const id = useId()
  const rail = useRef<HTMLDivElement>(null)
  const position = useRef<ChangePosition | null>(null)
  const clearHighlight = useRef<(() => void) | null>(null)
  const [current, setCurrent] = useState(-1)
  const [layout, setLayout] = useState<{ changes: DiffChange[]; markers: ChangeMarker[] } | null>(null)

  useLayoutEffect(() => {
    const overview = rail.current
    const toggle = toolbar.previousElementSibling
    return () => {
      if (toggle instanceof HTMLElement && (toolbar.contains(document.activeElement) || overview?.contains(document.activeElement))) {
        toggle.focus({ preventScroll: true })
      }
    }
  }, [toolbar])

  useLayoutEffect(() => {
    const pre = root.current!
    let bounds: ChangeBounds[] = []
    let height = 0
    let total = 0
    position.current = null
    setCurrent(-1)
    const sync = (resize: boolean): void => {
      if (!pre.clientHeight || !pre.clientWidth || !pre.scrollHeight) return
      // Scroll anchoring can move the viewport before ResizeObserver reports a growing editor or late note.
      const resized = resize || height !== pre.clientHeight || total !== pre.scrollHeight
      if (resized) {
        height = pre.clientHeight
        total = pre.scrollHeight
        const origin = pre.getBoundingClientRect().top - pre.scrollTop
        bounds = changes.map(({ start, end }) => ({
          top: codeLine(content, start).getBoundingClientRect().top - origin,
          bottom: codeLine(content, end).getBoundingClientRect().bottom - origin,
        }))
        setLayout({ changes, markers: changeMarkers(bounds, pre) })
      }
      position.current = changeAtScroll(bounds, pre, position.current, resized)
      setCurrent(position.current.index)
    }
    const scroll = (): void => sync(false)
    const observer = new ResizeObserver(() => sync(true))
    observer.observe(pre)
    observer.observe(content)
    // A note or editor can move between rows without changing the height of the content as a whole.
    const moves = new MutationObserver(records => {
      if (records.some(({ target }) => target instanceof Element && target.matches('.git-diff-row, .git-diff-note'))) sync(true)
    })
    moves.observe(content, { childList: true, subtree: true })
    pre.addEventListener('scroll', scroll)
    sync(true)
    return () => {
      observer.disconnect()
      moves.disconnect()
      pre.removeEventListener('scroll', scroll)
      clearHighlight.current?.()
      clearHighlight.current = null
    }
  }, [changes, root, content])

  const count = changes.length
  const jump = (destination: number | 'previous' | 'next'): void => {
    const index = typeof destination === 'number' ? destination : position.current?.[destination] ?? (destination === 'next' ? 0 : count - 1)
    const pre = root.current
    const target = changes[index]
    if (!ready || !target || !pre?.clientHeight) return
    const top = pre.getBoundingClientRect().top
    const offset = codeLine(content, target.start).getBoundingClientRect().top - top
    pre.scrollTop += offset - contextHeight(pre.clientHeight)
    position.current = selectedChange(count, index, pre.scrollTop)
    setCurrent(index)
    clearHighlight.current?.()
    clearHighlight.current = highlight(content, target, top + pre.clientHeight)
  }
  const summary = `${count} ${count === 1 ? 'change' : 'changes'}${truncated ? ' shown' : ''}`
  const overviewKey = (event: KeyboardEvent<HTMLDivElement>): void => {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return
    let target: number | 'previous' | 'next'
    switch (event.key) {
      case 'ArrowUp': target = 'previous'; break
      case 'ArrowDown': target = 'next'; break
      case 'Home': target = 0; break
      case 'End': target = count - 1; break
      case 'Enter': case ' ': target = current < 0 ? 'next' : current; break
      default: return
    }
    event.preventDefault()
    event.stopPropagation()
    jump(target)
  }
  const markers = layout?.changes === changes ? layout.markers : []
  const active = markers.find(marker => marker.first <= current && current <= marker.last)
  return (
    <>
      {createPortal(<>
        <button type="button" aria-label="Previous change" title="Previous change" aria-disabled={!ready} onClick={() => jump('previous')}>
          <ChevronUp size={15} aria-hidden="true" />
        </button>
        <span className="git-change-count" role="status" aria-atomic="true" data-total={summary}>
          <span>{current < 0 ? summary : `${current + 1} of ${count}${truncated ? ' shown' : ''}`}</span>
        </span>
        <button type="button" aria-label="Next change" title="Next change" aria-disabled={!ready} onClick={() => jump('next')}>
          <ChevronDown size={15} aria-hidden="true" />
        </button>
      </>, toolbar)}
      <div className="git-change-overview" ref={rail} tabIndex={0} role="toolbar" aria-label="Change overview"
        aria-orientation="vertical" aria-disabled={!ready} aria-activedescendant={active && `${id}-${active.first}`}
        onKeyDown={overviewKey}>
        {markers.map(marker => {
          const { first, last, top, bottom } = marker
          const target = markerTarget(marker, current)
          const label = `Change ${target + 1}, ${changes[target]!.label}`
          const selected = marker === active ? `Selected change ${current + 1}, ${changes[current]!.label}. ` : ''
          const title = first === last ? label : `${last - first + 1} nearby changes. ${selected}Click to cycle to ${label}`
          const kinds = new Set(changes.slice(first, last + 1).map(change => change.kind))
          return (
            <button key={first} id={`${id}-${first}`} type="button" tabIndex={-1} className="git-change-marker"
              aria-current={marker === active ? 'true' : undefined} title={title} aria-label={title} aria-disabled={!ready}
              style={{ top, height: bottom - top }}
              onMouseDown={event => { event.preventDefault(); rail.current?.focus({ preventScroll: true }) }}
              onClick={() => jump(target)}>
              {[...kinds].map(kind => <span key={kind} className={`git-change-${kind}`} />)}
            </button>
          )
        })}
      </div>
    </>
  )
}
