import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { JSX, KeyboardEvent, MouseEvent as ReactMouseEvent } from 'react'
import type { FileViewResult } from '../../main/file-view.js'
import type { ToolTab } from '../../main/tool-tabs.js'
import { errorMessage } from '../errors.js'
import { findRanges, formatFileSize, loadViewer, type PdfHandle, type TextViewer } from '../file-viewers.js'
import { convertOffice, guessDelimiter, parseDelimited, sheetHtml, type OfficeProblem, type SheetData } from '../file-documents.js'
import { selectedSource, sourceLines, type FileQuote } from '../../main/source-selection.js'
import { sourceSelection } from '../source-quote.js'
import { sourceWindow } from '../file-source-lines.js'
import { FileEmail } from './FileEmail.js'

type Shown = Extract<FileViewResult, { status: 'ok' }>
const escapeHtml = (text: string): string => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

/** Watch requests of one tab reach the main process in the order they were made, so a quick hide and show ends watching. */
const watchQueue = new Map<string, Promise<void>>()
function setWatching(profileId: string, tabId: string, on: boolean): void {
  const next = (watchQueue.get(tabId) ?? Promise.resolve()).then(() => window.copilotDesktop.fileWatch(profileId, tabId, on)).catch(() => undefined)
  watchQueue.set(tabId, next)
  void next.then(() => { if (watchQueue.get(tabId) === next) watchQueue.delete(tabId) })
}

/** Different pictures one Markdown file may load, and how many are read at the same time. */
const MARKDOWN_PICTURES = 200
const MARKDOWN_PICTURE_READS = 3

const PDF_PROBLEM = {
  password: 'This document is protected with a password, so it is not shown here.',
  invalid: 'This file is not a readable PDF.',
  'too-large': 'This document has too many pages to show here.',
  failed: 'This document could not be shown.',
} as const
const NO_BYTES = new Uint8Array(0)
const OFFICE_PROBLEM: Record<OfficeProblem, string> = {
  invalid: 'This file could not be read as a document of its kind.',
  'too-large': 'This document is too large, or took too long, to show here.',
  protected: 'This document is protected with a password, so it is not shown here.',
  failed: 'This document could not be shown.',
}
/** What a Word or Excel file became: HTML for a document, sheets for a workbook, or why it could not be read. */
type OfficeView = { html: string } | { sheets: SheetData[] } | { problem: OfficeProblem }

const CARD_REASON = {
  unsupported: 'There is no viewer for this kind of file.',
  binary: 'This file is not text, so it is not shown.',
  'too-large': 'This file is too large to show here.',
} as const
const GONE = {
  missing: 'This file no longer exists.',
  'root-missing': 'The folder this file was in is no longer part of this workspace.',
  outside: 'This file is outside the workspace, so it is not shown.',
  directory: 'This is a folder, not a file.',
} as const

interface Props { quoteTarget?: FileQuote['target'] | null; profileId: string; tab: ToolTab; active: boolean; onClose(): void; onBackToFolder?(): void }

export interface FileTabReadDeps {
  fileLocation: string
  force: boolean
  poll?: boolean
  reading?: { current: boolean }
  wslVisible?: () => boolean
  request: { current: number }
  retryRead: { current: ReturnType<typeof setTimeout> | undefined }
  lastReadLocation: { current: string | null }
  shown: { current: string | null }
  fileRead(known: string | null, reload: boolean): Promise<FileViewResult>
  onCopyableChange?(copyable: boolean): void
  onResult(result: Exclude<FileViewResult, { status: 'busy' | 'unchanged' }>): void
  setFailure(message: string | null): void
}

export async function runFileTabRead(deps: FileTabReadDeps, reload = deps.force): Promise<void> {
  if (deps.poll && (deps.reading?.current || deps.retryRead.current !== undefined)) return
  clearTimeout(deps.retryRead.current)
  deps.retryRead.current = undefined
  if (deps.reading) deps.reading.current = true
  const current = ++deps.request.current
  try {
    const result = await deps.fileRead(deps.force || deps.lastReadLocation.current !== deps.fileLocation ? null : deps.shown.current, reload)
    // A read that finishes after a newer one started would put old content back or clear a newer error.
    if (current !== deps.request.current) return
    if (result.status === 'unchanged') {
      if (result.copyable !== undefined) deps.onCopyableChange?.(result.copyable)
      deps.setFailure(null)
      return
    }
    if (result.status === 'busy') {
      if (deps.wslVisible) deps.setFailure('Waiting for the email preview.')
      deps.retryRead.current = setTimeout(() => {
        if (current !== deps.request.current) return
        deps.retryRead.current = undefined
        if (!deps.wslVisible || deps.wslVisible()) void runFileTabRead(deps, false)
      }, 250)
      return
    }
    deps.lastReadLocation.current = deps.fileLocation
    deps.shown.current = result.status === 'ok' ? result.revision : null
    deps.onResult(result)
    deps.setFailure(null)
  } catch (error) {
    if (current === deps.request.current) deps.setFailure(errorMessage(error))
  } finally {
    if (deps.reading && current === deps.request.current) deps.reading.current = false
  }
}

/** The active File tab may be docked, in a session document, or in its own window. */
export function watchWslPreview(page: Pick<Document, 'hidden' | 'addEventListener' | 'removeEventListener'>, check: () => void): () => void {
  const tick = () => { if (!page.hidden) check() }
  const timer = setInterval(tick, 2_000)
  page.addEventListener('visibilitychange', tick)
  return () => {
    clearInterval(timer)
    page.removeEventListener('visibilitychange', tick)
  }
}

/** Shows one file in the right panel: rendered Markdown, colored code, a picture, or a card for anything else. */
export function FilePanel({ quoteTarget, profileId, tab, active, onClose, onBackToFolder }: Props): JSX.Element {
  const [view, setView] = useState<Exclude<FileViewResult, { status: 'busy' | 'unchanged' }> | null>(null)
  const [failure, setFailure] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [source, setSource] = useState(false)
  const [wrap, setWrap] = useState(false)
  const [actualSize, setActualSize] = useState(false)
  const [viewer, setViewer] = useState<TextViewer | null>(() => window.copilotFileViewers?.text ?? null)
  const [finding, setFinding] = useState(false)
  const [query, setQuery] = useState('')
  const [match, setMatch] = useState({ index: 0, count: 0 })
  const request = useRef(0)
  const reading = useRef(false)
  const retryRead = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const shown = useRef<string | null>(null)
  const body = useRef<HTMLDivElement>(null)
  const findInput = useRef<HTMLInputElement>(null)
  const ranges = useRef<Range[]>([])
  const [pdfPage, setPdfPage] = useState<{ current: number; total: number } | null>(null)
  const [pdfProblem, setPdfProblem] = useState<keyof typeof PDF_PROBLEM | null>(null)
  // A PDF's bytes are kept out of React state: they are handed to the viewer once and not held twice.
  const pdfBytes = useRef<Uint8Array | null>(null)
  // Counts accepted reads of a PDF. The view is opened once for each, so Reload opens the fresh bytes even when the
  // file's time and size are what they were, and a view that failed to open is tried again.
  const [pdfRead, setPdfRead] = useState(0)
  // Counts views that became ready. An open find is run again in each new view, which starts with no matches.
  const [pdfReady, setPdfReady] = useState(0)
  const [office, setOffice] = useState<OfficeView | null>(null)
  const [sheet, setSheet] = useState(0)
  const pdfBox = useRef<HTMLDivElement>(null)
  const pdfView = useRef<PdfHandle | null>(null)
  const jumped = useRef(0)
  const fileLocation = JSON.stringify([tab.file?.root, tab.file?.path])
  const wsl = tab.file?.root.startsWith('wsl:') === true
  const lastReadLocation = useRef<string | null>(null)

  const load = useCallback((force: boolean, poll = false): Promise<void> => runFileTabRead({
    fileLocation,
    force,
    poll,
    reading,
    ...(wsl ? { wslVisible: () => !document.hidden } : {}),
    request,
    retryRead,
    lastReadLocation,
    shown,
    fileRead: (known, reload) => window.copilotDesktop.fileRead(profileId, tab.id, known, reload, poll),
    onCopyableChange: copyable => setView(current => current?.status === 'ok' && current.copyable !== copyable
      ? { ...current, copyable } : current),
    onResult: result => {
      if (result.status === 'ok' && (result.kind === 'pdf' || result.kind === 'docx' || result.kind === 'xlsx')) { pdfBytes.current = result.bytes; setPdfRead(count => count + 1); setView({ ...result, bytes: NO_BYTES }) }
      else { pdfBytes.current = null; setView(result) }
    },
    setFailure,
  }), [profileId, tab.id, fileLocation, wsl])

  // Read when shown, and again every time the tab is shown: nothing watches the file while it is hidden.
  useEffect(() => {
    if (!active) return
    if (!wsl || !document.hidden) void load(false)
    const cancel = () => {
      request.current++
      reading.current = false
      clearTimeout(retryRead.current)
      retryRead.current = undefined
    }
    if (wsl) {
      const stop = watchWslPreview(document, () => { void load(false, true) })
      return () => { cancel(); stop() }
    }
    setWatching(profileId, tab.id, true)
    // Told to read again: also ask to be watched again. A change of Settings > File links can have stopped the watch of
    // this tab while it stayed on screen; the main process watches only a file it allows, and the same path is kept as is.
    const stop = window.copilotDesktop.onFileChanged(id => { if (id === tab.id) { void load(false); setWatching(profileId, tab.id, true) } })
    return () => {
      cancel()
      stop()
      setWatching(profileId, tab.id, false)
    }
  }, [active, load, profileId, tab.id, wsl])

  const file = view?.status === 'ok' && (!wsl || lastReadLocation.current === fileLocation) ? view : null
  const stale = wsl && !!failure && !!file
  const email = file?.kind === 'eml' ? file : null
  const text = file && 'text' in file ? file : null
  // Markdown, CSV and notebooks have a rendered view and their text as the Source view.
  const rendered = text !== null && text.kind !== 'text' && text.kind !== 'eml' && !source
  const emailPreview = source ? null : email?.email ?? null
  const showCode = text !== null && !rendered && !emailPreview
  const binary = file && (file.kind === 'docx' || file.kind === 'xlsx') ? file : null
  const officeRevision = binary?.revision ?? null
  const officeKind = binary?.kind ?? null

  // Word and Excel files are read in a worker, once for each read of the file. Leaving the tab, or a newer read, ends
  // the worker whatever it is doing.
  useEffect(() => {
    const bytes = pdfBytes.current
    if (!officeRevision || !officeKind) { setOffice(null); return }
    if (!bytes) return
    pdfBytes.current = null
    let current = true
    const job = convertOffice(officeKind, bytes)
    void job.result.then(reply => {
      if (!current) return
      setOffice(reply.ok ? reply.kind === 'docx' ? { html: reply.html } : { sheets: reply.sheets } : { problem: reply.problem })
      if (reply.ok && reply.kind === 'xlsx') setSheet(shown => Math.min(shown, Math.max(0, reply.sheets.length - 1)))
    })
    return () => { current = false; job.cancel() }
  }, [officeRevision, officeKind, pdfRead])
  const pdf = file?.kind === 'pdf' ? file : null
  const pdfRevision = pdf?.revision ?? null

  // Open the document when it is first read and again whenever the file changes, staying on the page in view.
  useEffect(() => {
    const container = pdfBox.current, bytes = pdfBytes.current
    if (!pdfRevision) { pdfView.current?.close(); pdfView.current = null; setPdfPage(null); setPdfProblem(null); return }
    if (!container || !bytes) return
    pdfBytes.current = null
    let current = true
    loadViewer('pdf').then(loaded => {
      if (!current) return
      const page = pdfView.current?.page ?? 1
      pdfView.current?.close()
      setPdfProblem(null)
      // The old view's matches belong to the old document.
      setMatch({ index: 0, count: 0 })
      pdfView.current = loaded.open(container, bytes, {
        ready: () => { if (current) setPdfReady(count => count + 1) },
        page: (now, total) => { if (current) setPdfPage({ current: now, total }) },
        found: (now, total) => { if (current) setMatch({ index: Math.max(0, now - 1), count: total }) },
        failed: reason => { if (current) { setPdfProblem(reason); setPdfPage(null) } },
      }, page)
    }, error => { if (current) { setPdfProblem('failed'); setNotice(errorMessage(error)) } })
    return () => { current = false }
  }, [pdfRevision, pdfRead])
  useEffect(() => () => { pdfView.current?.close(); pdfView.current = null }, [])
  // Pages cannot be laid out while the tab is hidden; do it when the tab is shown.
  useEffect(() => { if (active) pdfView.current?.shown() }, [active])
  useEffect(() => {
    if ((!text && officeKind !== 'docx') || viewer) return
    let current = true
    loadViewer('text').then(loaded => { if (current) setViewer(loaded) }, error => { if (current) setNotice(errorMessage(error)) })
    return () => { current = false }
  }, [text, officeKind, viewer])

  // A click on a path with a line shows that line, in the source view; clicking the same line again shows it again.
  const jump = tab.file?.jump ?? 0, line = tab.file?.line
  const target = jump > 0 ? line : undefined
  useEffect(() => { if (jump > 0 && line) setSource(true) }, [jump, line])
  const codeHtml = useMemo(() => {
    if (!text || !showCode) return ''
    const lines = viewer ? viewer.highlight(text.text, text.language) : sourceLines(text.text).map(escapeHtml)
    // A very long file is drawn in part: see `sourceWindow`. Line numbers stay the file's own.
    const shown = sourceWindow(lines.length, target)
    const note = shown.note ? `<div class="file-line-note" role="status">${escapeHtml(shown.note)}</div>` : ''
    // The line a click pointed at is marked in the HTML itself, so it is still marked after the file is read again.
    return note + '<div class="file-source-rows">' + lines.slice(shown.start, shown.end).map((line, offset) => {
      const number = shown.start + offset + 1
      // A highlighted blank line may contain empty spans. Keep its break in native selections.
      const content = line.replace(/<[^>]*>/g, '') ? line : '<br>'
      return `<div class="file-line${number === target ? ' file-line-target' : ''}"><span class="file-ln" aria-hidden="true" data-line="${number}"></span><span class="file-lc">${content}</span></div>`
    }).join('') + '</div>' + note
  }, [text, showCode, viewer, target])
  const sourceMarkup = useMemo(() => ({ __html: codeHtml }), [codeHtml])
  const quotable = active && quoteTarget !== undefined && showCode && (text?.kind === 'text' || text?.kind === 'markdown')
    && lastReadLocation.current === fileLocation && !failure
  const [selected, setSelected] = useState(false)
  const [quoting, setQuoting] = useState(false)
  const targetKey = JSON.stringify(quoteTarget)
  const hasSelection = useRef(false)
  useLayoutEffect(() => {
    if (hasSelection.current) {
      hasSelection.current = false
      setSelected(false)
      setNotice('The file or session changed. Select the text again.')
      if (sourceSelection(body.current)) window.getSelection()?.removeAllRanges()
    }
    if (!quotable) return
    const changed = (): void => {
      const valid = !!sourceSelection(body.current)
      if (valid && !hasSelection.current) setNotice(null)
      hasSelection.current = valid
      setSelected(valid)
    }
    document.addEventListener('selectionchange', changed)
    return () => document.removeEventListener('selectionchange', changed)
  }, [quotable, targetKey, text, sourceMarkup, fileLocation])

  const quote = async (): Promise<void> => {
    if (!quotable || quoting || !text || !tab.file) return
    const selection = sourceSelection(body.current)
    if (!selection || !hasSelection.current) return setNotice('Select the text again.')
    if (!quoteTarget) return setNotice(wsl ? 'Select a running session in this Linux checkout, then select the text again.'
      : 'Select a local session in this window, then select the text again.')
    const excerpt = selectedSource(sourceLines(text.text), selection)
    if (!excerpt || excerpt.length > 11_000) return setNotice('Select between 1 and 11,000 characters.')
    setQuoting(true)
    try {
      const message = await window.copilotDesktop.fileQuote(profileId, tab.id, {
        target: quoteTarget, path: tab.file.path, root: tab.file.root, revision: text.revision, selection, excerpt,
      })
      setNotice(message || null)
    } catch (error) { setNotice(errorMessage(error)) }
    finally { setQuoting(false) }
  }

  // The rendered view as HTML; null while it is not ready. A notebook that cannot be rendered is shown as its source.
  const [renderProblem, setRenderProblem] = useState<string | null>(null)
  const sheets = office && 'sheets' in office ? office.sheets : null
  // A notebook is rendered once for each read of its text: its HTML, or why it could not be rendered.
  const notebookView = useMemo(() => {
    if (!viewer || text?.kind !== 'notebook') return null
    try { return { html: viewer.notebook(text.text), problem: null } } catch (error) { return { html: null, problem: errorMessage(error) } }
  }, [viewer, text])
  const markdownHtml = useMemo(() => {
    if (office && !('problem' in office)) return 'html' in office ? viewer ? viewer.document(office.html) : null : sheetHtml(office.sheets[sheet] ?? office.sheets[0]!, false)
    if (!rendered || !text) return null
    if (text.kind === 'csv') return sheetHtml(parseDelimited(text.text, /\.(?:tsv|tab)$/i.test(text.name) ? '\t' : guessDelimiter(text.text)), true)
    if (text.kind === 'notebook') return notebookView?.html ?? null
    return viewer ? viewer.markdown(text.text) : null
  }, [rendered, viewer, text, office, sheet, notebookView])
  // A notebook that cannot be rendered (not JSON, not a notebook, too large) is shown as its text, with the reason.
  useEffect(() => {
    const problem = notebookView?.problem ?? null
    setRenderProblem(problem ? `${problem} Showing its source.` : null)
    if (problem) setSource(true)
  }, [notebookView])

  // Pictures in Markdown: local ones come through the main process; remote ones are never fetched.
  useEffect(() => {
    const root = body.current
    if (markdownHtml === null || !root) return
    let current = true
    const wanted = new Map<string, ((dataUrl: string | null) => void)[]>()
    for (const image of root.querySelectorAll<HTMLImageElement>('img[data-file-src]')) {
      const href = image.dataset.fileSrc ?? ''
      const remote = /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)
      const replace = (label: string): void => {
        const note = document.createElement(remote && /^https?:/i.test(href) ? 'a' : 'span')
        note.className = 'file-image-note'
        note.textContent = `${image.alt || 'Picture'} (${label})`
        if (note instanceof HTMLAnchorElement) note.href = href
        image.replaceWith(note)
      }
      if (remote) { replace('picture on the web, not loaded'); continue }
      const show = (dataUrl: string | null): void => {
        if (!image.isConnected) return
        if (dataUrl) image.src = dataUrl
        else replace(wsl ? 'use a local raster image up to 2 MiB without links' : 'picture not found')
      }
      const waiting = wanted.get(href)
      if (waiting) waiting.push(show)
      else if (wanted.size < MARKDOWN_PICTURES) wanted.set(href, [show])
      else replace('picture not loaded: too many in this file')
    }
    // Each picture is read once however often the file shows it, and only a few are read at a time: every read holds
    // the whole picture in memory in both processes.
    const queue = [...wanted]
    const next = (): void => {
      const entry = current ? queue.shift() : undefined
      if (!entry) return
      const [href, shows] = entry
      void window.copilotDesktop.fileAsset(profileId, tab.id, href).catch(() => null).then(dataUrl => {
        if (current) for (const show of shows) show(dataUrl)
        next()
      })
    }
    for (let reader = 0; reader < MARKDOWN_PICTURE_READS; reader++) next()
    return () => { current = false }
  }, [markdownHtml, profileId, tab.id, fileLocation, wsl])

  // Scroll once for each click. A refresh after an edit keeps the mark but leaves the view where it is.
  useEffect(() => {
    if (!codeHtml || !active || jump === 0 || jumped.current === jump) return
    const marked = body.current?.querySelector('.file-line-target')
    if (!marked) return
    marked.scrollIntoView({ block: 'center' })
    jumped.current = jump
  }, [codeHtml, jump, active])

  // Find: marks are drawn with the CSS highlight registry, so the file's own HTML is never changed.
  const richView = rendered || (office !== null && !('problem' in office))
  const findable = showCode || richView || (pdf !== null && !pdfProblem)
  const content = richView ? markdownHtml : codeHtml
  useEffect(() => {
    const root = body.current
    const registry = typeof CSS === 'undefined' ? undefined : CSS.highlights
    // A PDF marks its own matches, in its text layer.
    if (!registry || pdfRevision) return
    // Every File tab draws with the same two names, so only the tab that is shown may touch them: a hidden tab with its
    // own find open would otherwise wipe the marks the shown tab has just drawn.
    if (!active) { ranges.current = []; setMatch({ index: 0, count: 0 }); return }
    registry.delete('file-find'); registry.delete('file-find-current')
    ranges.current = []
    if (!root || !finding || !query || !content) { setMatch({ index: 0, count: 0 }); return }
    const found = findRanges(richView ? [root] : root.querySelectorAll('.file-lc'), query, '.file-ln, .file-row-number')
    ranges.current = found
    if (found.length) registry.set('file-find', new Highlight(...found))
    setMatch({ index: 0, count: found.length })
    return () => { registry.delete('file-find'); registry.delete('file-find-current') }
  }, [active, finding, query, content, richView, pdfRevision, fileLocation])
  useEffect(() => {
    if (!pdfRevision || pdfProblem) return
    const timer = setTimeout(() => pdfView.current?.find(finding ? query : ''), 150)
    return () => clearTimeout(timer)
  }, [pdfRevision, pdfProblem, pdfReady, finding, query])
  useEffect(() => {
    const registry = typeof CSS === 'undefined' ? undefined : CSS.highlights
    const range = ranges.current[match.index]
    if (!registry || pdfRevision || !active) return
    registry.delete('file-find-current')
    if (!range || !finding) return
    registry.set('file-find-current', new Highlight(range))
    range.startContainer.parentElement?.scrollIntoView({ block: 'center', inline: 'nearest' })
  }, [match, finding, pdfRevision, active])
  const step = (by: number): void => pdfRevision ? pdfView.current?.find(query, by < 0) : setMatch(current => current.count ? { ...current, index: (current.index + by + current.count) % current.count } : current)
  const openFind = (): void => { setFinding(true); requestAnimationFrame(() => { findInput.current?.focus(); findInput.current?.select() }) }
  const onKeyDown = (event: KeyboardEvent): void => {
    if ((event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 'f' && findable) { event.preventDefault(); event.stopPropagation(); openFind() }
    else if (event.key === 'Escape' && finding) { event.preventDefault(); setFinding(false); (pdf ? pdfBox : body).current?.focus() }
  }

  const commandId = useRef(0)
  useEffect(() => () => { commandId.current++ }, [active, fileLocation, file?.revision])
  const copyDisabled = wsl && !file?.copyable ? 'Copy file requires a Windows-compatible WSL path and a file up to 50 MiB.'
    : !file?.copyable ? 'Copy file requires a local workspace file without links.'
    : failure || lastReadLocation.current !== fileLocation ? 'Reload the file before copying.' : null
  const command = (name: 'reveal' | 'open' | 'copy-path' | 'copy-file'): void => {
    const id = ++commandId.current
    setNotice(null)
    void window.copilotDesktop.fileCommand(profileId, tab.id, name, name === 'copy-file' || wsl ? file?.revision : undefined).then(() => {
      if (id !== commandId.current) return
      if (name === 'copy-path') setNotice('Path copied')
      if (name === 'copy-file') setNotice('File copied')
    }, error => { if (id === commandId.current) setNotice(errorMessage(error)) })
  }
  const openAttachment = async (index: number): Promise<void> => {
    if (!email) return
    setNotice(null)
    try { await window.copilotDesktop.fileOpenEmailAttachment(profileId, tab.id, email.digest, index) }
    catch (error) { setNotice(errorMessage(error)) }
  }
  // Links never navigate this window: web links go to the system browser, links to other files open in a File tab.
  const onLink = (event: ReactMouseEvent): void => {
    const anchor = (event.target as Element).closest?.('a')
    if (!anchor) return
    event.preventDefault()
    const href = anchor.getAttribute('href') ?? ''
    if (event.type !== 'click' || !href) return
    if (href.startsWith('#')) {
      let id = href.slice(1)
      try { id = decodeURIComponent(id) } catch { /* Keep the raw anchor. */ }
      body.current?.querySelector(`#${CSS.escape(`user-content-${id}`)}`)?.scrollIntoView({ block: 'start' })
    } else if (/^https?:/i.test(href)) void window.copilotDesktop.openExternalUrl(href).catch(error => setNotice(errorMessage(error)))
    else if (!/^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(href)) {
      let path = href.split(/[?#]/)[0] ?? ''
      try { path = decodeURIComponent(path) } catch { /* Keep the raw path. */ }
      if (!path) return
      void window.copilotDesktop.openFile({ profileId, fileTabId: tab.id }, path).then(result => {
        if (!result.ok) setNotice(result.reason === 'missing' ? `File not found: ${path}` : result.reason === 'limit' ? result.message ?? 'Too many files are open.' : `Only files in the workspace can be opened: ${path}`)
      }, error => setNotice(errorMessage(error)))
    }
  }

  const path = tab.file?.path ?? tab.title
  const emailProblem = email && !email.email ? 'This email could not be read. Showing its source.' : null
  const viewerActions = file && <>
    <button type="button" disabled={stale || !!file.windowsPathError} title={file.windowsPathError}
      onClick={() => command('reveal')}>{wsl ? 'Reveal in Explorer' : 'Reveal in folder'}</button>
    {file.openable && <button type="button" disabled={stale} onClick={() => command('open')}>Open with default app</button>}
  </>
  const problem = stale ? `This preview may be out of date. ${failure} Choose Reload to check again.` : failure
  const message = problem ?? notice ?? renderProblem ?? emailProblem ?? file?.windowsPathError
  return <div className="file-panel" onKeyDown={onKeyDown}>
    <div className="file-panel-header">
      <div className="file-panel-title" title={file?.path ?? path}>
        <strong>{tab.title}</strong>
        <span>{path}{file ? ` · ${formatFileSize(file.size)}` : ''}{pdf && pdfPage ? ` · page ${pdfPage.current} of ${pdfPage.total}` : ''}</span>
      </div>
      <div className="file-panel-actions">
        {onBackToFolder && <button type="button" onClick={onBackToFolder}>Back to folder</button>}
        {text && text.kind !== 'text' && !renderProblem && !emailProblem && <button type="button" aria-pressed={source} title={source ? 'Show the rendered view' : 'Show the text of the file'} onClick={() => setSource(value => !value)}>{source ? text.kind === 'csv' ? 'Table' : 'Rendered' : 'Source'}</button>}
        {quotable && <button type="button" disabled={!selected || quoting} title="Add selected source to the current draft without sending"
          onMouseDown={event => event.preventDefault()} onClick={() => void quote()}>Quote in prompt</button>}
        {showCode && <button type="button" aria-pressed={wrap} title="Wrap long lines" onClick={() => setWrap(value => !value)}>Wrap</button>}
        {file?.kind === 'image' && <button type="button" aria-pressed={actualSize} title={actualSize ? 'Fit the picture to the panel' : 'Show the picture at its own size'} onClick={() => setActualSize(value => !value)}>{actualSize ? 'Fit' : 'Actual size'}</button>}
        {pdf && !pdfProblem && <>
          <button type="button" aria-label="Zoom out" title="Zoom out" onClick={() => pdfView.current?.zoom(-1)}>−</button>
          <button type="button" aria-label="Zoom in" title="Zoom in" onClick={() => pdfView.current?.zoom(1)}>+</button>
          <button type="button" title="Fit the page to the panel's width" onClick={() => pdfView.current?.zoom(0)}>Fit width</button>
        </>}
        {findable && <button type="button" title="Find in this file (Ctrl+F)" onClick={openFind}>Find</button>}
        <button type="button" title="Read the file again" onClick={() => { setNotice(null); void load(true) }}>Reload</button>
        {file && <button type="button" title={file.path} onClick={() => command('copy-path')}>Copy path</button>}
        {file && <button type="button" disabled={!!copyDisabled} title={copyDisabled ?? (wsl ? 'Copy a reference to this WSL file. Pasting may start the distribution.' : 'Copy this file for pasting into another app')}
          aria-description={copyDisabled ?? undefined}
          onMouseDown={event => event.preventDefault()} onClick={() => command('copy-file')}>Copy file</button>}
        {viewerActions}
      </div>
    </div>
    {finding && findable && <div className="file-find" role="search">
      <input ref={findInput} aria-label="Find in file" placeholder="Find" value={query} onChange={event => setQuery(event.target.value)}
        onKeyDown={event => { if (event.key === 'Enter') { event.preventDefault(); step(event.shiftKey ? -1 : 1) } }} />
      <span role="status">{query ? match.count ? `${match.index + 1} of ${match.count}${match.count >= 2_000 ? '+' : ''}` : 'No results' : ''}</span>
      <button type="button" aria-label="Previous match" title="Previous (Shift+Enter)" disabled={!match.count} onClick={() => step(-1)}>↑</button>
      <button type="button" aria-label="Next match" title="Next (Enter)" disabled={!match.count} onClick={() => step(1)}>↓</button>
      <button type="button" aria-label="Close find" onClick={() => setFinding(false)}>×</button>
    </div>}
    {message && <div className="file-panel-notice" role="status">{message}</div>}
    {view === null && !failure && <div className="file-panel-status" role="status">Opening…</div>}
    {view && view.status !== 'ok' && <div className="file-panel-status" role="status">
      <p>{wsl && view.status === 'missing' ? 'This file was moved, deleted or is no longer accessible.' : GONE[view.status]}</p><p className="file-panel-path">{path}</p>
      <div><button type="button" onClick={() => { void load(true) }}>Try again</button><button type="button" onClick={onClose}>Close tab</button></div>
    </div>}
    {file?.kind === 'other' && <div className="file-card">
      <strong>{file.name}</strong>
      <dl><dt>Size</dt><dd>{formatFileSize(file.size)}</dd><dt>Changed</dt><dd>{new Date(file.mtimeMs).toLocaleString()}</dd></dl>
      <p>{wsl && file.reason === 'too-large'
        ? 'WSL previews are limited to 2 MiB. Copy file and supported default apps accept up to 50 MiB. Use Explorer for larger files or Copy path to work in Linux.'
        : CARD_REASON[file.reason]}</p>
      <div>{viewerActions}</div>
    </div>}
    {binary && office === null && <div className="file-panel-status" role="status">Opening…</div>}
    {binary && office && 'problem' in office && <div className="file-card">
      <strong>{binary.name}</strong>
      <p>{OFFICE_PROBLEM[office.problem]}</p>
      <div>{viewerActions}</div>
    </div>}
    {sheets && sheets.length > 1 && <div className="file-sheet-tabs" role="tablist" aria-label="Sheets">
      {sheets.map((entry, index) => <button type="button" role="tab" key={index} aria-selected={index === sheet} onClick={() => setSheet(index)}>{entry.name}</button>)}
    </div>}
    {binary && office && !('problem' in office) && (markdownHtml === null
      ? <div className="file-panel-status" role="status">Opening…</div>
      : <div key={fileLocation} className={`file-markdown ${sheets ? 'file-table-view' : 'file-document'}`} tabIndex={0} ref={body} onClick={onLink} onAuxClick={onLink} dangerouslySetInnerHTML={{ __html: markdownHtml }} />)}
    {pdf && pdfProblem && <div className="file-card">
      <strong>{pdf.name}</strong>
      <p>{PDF_PROBLEM[pdfProblem]}</p>
      <div>{viewerActions}</div>
    </div>}
    {pdf && <div className="file-pdf" hidden={pdfProblem !== null}>
      <div className="file-pdf-pages" ref={pdfBox} tabIndex={0} role="region" aria-label={`Pages of ${tab.title}`} />
    </div>}
    {file?.kind === 'image' && <div className={`file-image${actualSize ? ' file-image-actual' : ''}`} tabIndex={0} ref={body}>
      <img src={file.dataUrl} alt={file.name} draggable={false} />
    </div>}
    {text && rendered && (markdownHtml === null
      ? <div className="file-panel-status" role="status">Opening…</div>
      : <div key={fileLocation} className={`file-markdown${text.kind === 'csv' ? ' file-table-view' : text.kind === 'notebook' ? ' file-notebook' : ''}`} tabIndex={0} ref={body} onClick={onLink} onAuxClick={onLink} dangerouslySetInnerHTML={{ __html: markdownHtml }} />)}
    {emailPreview && <FileEmail email={emailPreview} viewer={viewer} disabled={stale} openAttachment={openAttachment} />}
    {showCode && <div className={`file-code${wrap ? ' file-code-wrap' : ''}`} tabIndex={0} ref={body} role="region" aria-label={`Contents of ${tab.title}`}
      onKeyDown={event => {
        if ((event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'a') {
          const rows = event.currentTarget.querySelector('.file-source-rows')
          if (!rows) return
          event.preventDefault()
          event.stopPropagation()
          window.getSelection()?.selectAllChildren(rows)
        }
      }}
      dangerouslySetInnerHTML={sourceMarkup} />}
  </div>
}
