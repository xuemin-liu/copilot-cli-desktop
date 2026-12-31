// Exercise the real Git panel, preload, Git reads, persisted notes and CLI requests.
// Only the terminal participant is simulated. Its response is deliberately deterministic.
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { GitCommitNotes } from '../dist/src/main/git-commit-notes.js'
import { GitDiffNotesService, gitDiffNotesStorePath } from '../dist/src/main/git-diff-notes.js'

function notesTarget(repo) {
  const target = /^([^@]+)(?:@([0-9a-f]{40}|[0-9a-f]{64}))?$/.exec(repo)
  assert.ok(target, 'expected a repository ID or repository ID with a commit')
  return { repoId: target[1], oid: target[2] ?? null }
}

async function seed(directory, profileId, repoFolder) {
  const createdAt = new Date().toISOString()
  const note = (line, quote) => ({
    id: 'n-' + String(line).padStart(8, '0'), side: 'new', startLine: line, endLine: line, quote, redacted: false,
    body: 'Explanation for ' + line, thread: [], createdAt, updatedAt: createdAt,
  })
  const notes = Array.from({ length: 37 }, (_, i) => note(80 + i, '+removed ' + i))
  for (let i = 0; i < 10; i++) {
    const id = 'q-0000000' + i
    notes[0].thread.push({ id, role: 'user', text: 'Why ' + i + '?', status: 'answered', createdAt },
      { id: 'r-0000000' + i, role: 'assistant', text: 'Reply ' + i + '. ' + 'Detailed explanation. '.repeat(12), replyToId: id, createdAt })
  }
  notes.push(note(1, ' bee'))
  const path = 'b.txt'
  await mkdir(join(directory, 'git-diff-notes'), { recursive: true })
  await writeFile(gitDiffNotesStorePath(directory, profileId), JSON.stringify({ version: 1, buckets: {
    [repoFolder + '\0staged\0' + path]: { repoFolder, path, staged: true, notes },
    [repoFolder + '\0working\0' + path]: { repoFolder, path, staged: false, notes: [note(200, '+working')] },
  } }))
}

export function registerRefreshCheck({ ipcMain, service, directory, window, profileId }) {
  // This test edits conversations only. Take both inspected views of the fixed staged
  // file once, so exercising each button doesn't launch another set of Git subprocesses.
  let status
  const views = new Map()
  const deps = {
    userData: directory,
    resolveTab: () => ({ ownerId: 'tab-1', detached: false }),
    canAccessSharedTab: () => true,
    sessionExists: () => true,
    tabOwner: () => ({ ownerId: 'tab-1' }),
    openReads: (profile, reader) => service.subscribe(reader, profile),
    closeReads: (profile, reader) => service.unsubscribe(reader, profile),
    resolveRepoFolder: async (profile, sender, repo) => ({ folder: service.repoFolder(sender, profile, repo), name: 'alpha' }),
    readRepoStatus: (profile, sender, repo) => status ??= service.getStatus(sender, profile, repo),
    readRepoDiff: (profile, sender, repo, entry, staged, whole) => {
      assert.equal(staged, true)
      if (!views.has(whole)) views.set(whole, service.getNotesDiff(sender, profile, repo, entry, staged, whole))
      return views.get(whole)
    },
    onChanged: payload => window.webContents.send('desktop:git-notes-changed', payload),
    readCommitDetails: (profile, sender, ...args) => service.getCommitDetails(sender, profile, ...args),
    readCommitDiff: (profile, sender, ...args) => service.getCommitNotesDiff(sender, profile, ...args),
  }
  const notes = new GitDiffNotesService(deps)
  const commits = new GitCommitNotes(deps, notes)
  // A slow read of all changes, so a click that waits for the pause between reads would show.
  const overview = { reads: 0, summary: { text: 'Names are in capitals.', savedAt: '', outdated: false }, reason: 'not-checked' }
  ipcMain.handle('desktop:git-notes-overview', async (_event, _profile, repo) => {
    if (notesTarget(repo).oid) return { repoFolder: '', files: [], moreFiles: 0, summary: null }
    overview.reads++
    const { summary, reason } = overview
    await new Promise(resolve => setTimeout(resolve, 3000))
    return { repoFolder: '', files: reason ? [{ path: 'b.txt', staged: true, changes: 0, explained: 0, missing: [], reason }] : [], moreFiles: 0, summary }
  })
  ipcMain.handle('desktop:git-notes-clear-summary', () => { overview.summary = null })
  let seeded, held = null, commitRead
  const readErrors = []
  ipcMain.handle('desktop:git-diff-context', (event, report, clearTarget) => {
    if (report === null) return commits.reportDiffContext(event.sender.id, null, clearTarget, null)
    const { repoId, oid } = notesTarget(report.repoId)
    commits.reportDiffContext(event.sender.id, { ...report, repoId }, report, oid)
  })
  const readNotes = async (event, profile, repo, ...args) => {
    const sender = event.sender.id
    const { repoId, oid } = notesTarget(repo)
    if (oid) {
      const [path, , , threadHash, displayedHash] = args
      const reader = threadHash === undefined
        ? await commits.prepare(profile, sender, repoId, oid, path)
        : commits.at(profile, oid)
      const file = await reader.getFileNotes(profile, sender, repoId, ...args)
      commitRead = { repoId, oid, displayedHash, file }
      return file
    }
    seeded ??= seed(directory, profileId, service.repoFolder(sender, profile, repoId))
    await seeded
    if (held) { held.waiting = true; await held.promise }
    return notes.getFileNotes(profile, sender, repoId, ...args)
  }
  ipcMain.handle('desktop:git-notes-get', (...args) => readNotes(...args).catch(error => {
    readErrors.push(error)
    throw error
  }))
  ipcMain.handle('desktop:git-notes-reattach', (event, ...args) => notes.reattachFromUi(event.sender.id, ...args))
  ipcMain.handle('desktop:git-notes-clear', (event, profile, ...args) => notes.clearFileNotesFromUi(profile, event.sender.id, ...args))
  ipcMain.handle('desktop:git-notes-conversations', (_event, profile) => notes.listConversations(profile))
  ipcMain.handle('desktop:git-notes-clear-conversations', (_event, ...args) => notes.clearConversations(...args))
  ipcMain.handle('desktop:git-notes-request', async (event, report, owner, refresh) => {
    const { scope } = await notes.prepareRefresh(event.sender.id, report, 'session', owner, refresh)
    const invoke = request => notes.handleCliRequest('session', profileId, owner, { ...request, contextId: scope.contextId })
    const list = await invoke({ action: 'list' })
    assert.match(list.diff, /addition 0/)
    const update = scope.mode === 'regenerate'
    const line = update ? 10 : 11
    await invoke({ action: 'add', notes: [{ side: 'new', startLine: line, endLine: line,
      body: update ? 'Fresh explanation' : 'Newly added code' }] })
    return { result: 'sent' }
  })

  return async ({ ui, until, click, clickByText, screenshot, replaceEditorText }) => {
    await until('!!document.querySelector(".git-group")', 'file list')
    // A click acts at once, however long the reads take.
    const within = async (expression, what) => {
      const started = Date.now()
      await until(expression, what)
      assert.ok(Date.now() - started < 2500, `${what} took ${Date.now() - started} ms`)
    }
    const button = text => `[...document.querySelectorAll('.git-notes-overview button')].some(node => node.textContent === '${text}')`
    await until(button('Remove summary') + ' && ' + button('Check again'), 'a summary, and files that were not looked at')
    await clickByText('.git-notes-overview button', 'Remove summary')
    await within('!document.querySelector(".git-notes-summary")', 'the summary goes')
    const { reads } = overview
    overview.reason = null
    await clickByText('.git-notes-overview button', 'Check again')
    await within(`!(${button('Check again')})`, 'a new read starts')
    assert.equal(overview.reads, reads + 1)
    await until('!document.querySelector(".git-notes-missing")', 'nothing is left to look at')
    await clickByText('.git-group[aria-label="Staged"] .git-entry', 'b.txt')
    await until('document.querySelectorAll(".git-diff-notes-unanchored summary").length === 3', 'three collapsed groups', 120_000)
    assert.equal(await ui('document.querySelectorAll(".git-diff-notes-unanchored details[open]").length'), 0)
    await clickByText('.git-diff-notes-unanchored summary', 'Archive · missing code (37)')
    await until('!!document.querySelector(".git-diff-notes-unanchored details[open]")', 'archive expanded')
    const thread = '[data-note-id="n-00000080"]'
    const messages = () => ui(`document.querySelectorAll('${thread} .git-diff-note-thread .git-diff-note-msg').length`)
    assert.equal(await messages(), 20)
    const sizes = []
    // The outer diff must fit without scrolling, including during confirmation.
    const checkBar = async count => {
      const layout = await ui(`(() => {
        const area = document.querySelector('.git-diff-area')
        const bar = area.querySelector('.git-diff-notes-bar')
        const frame = area.getBoundingClientRect(), bounds = bar.getBoundingClientRect()
        const buttons = [...bar.querySelectorAll('button')].map(button => {
          const r = button.getBoundingClientRect()
          const x = r.left + r.width / 2, y = r.top + r.height / 2
          const points = [[x, y], [r.left + 1, y], [r.right - 1, y], [x, r.top + 1], [x, r.bottom - 1]]
          const inside = r.left >= bounds.left && r.right <= bounds.right && r.top >= bounds.top && r.bottom <= bounds.bottom
          return { label: button.innerText, height: r.height, visible: inside && points.every(([x, y]) => button.contains(document.elementFromPoint(x, y))) }
        })
        return { width: innerWidth, buttons, overflow: area.scrollHeight - area.clientHeight,
          fits: bounds.left >= Math.max(0, frame.left) && bounds.right <= Math.min(innerWidth, frame.right) &&
            bounds.top >= Math.max(0, frame.top) && bounds.bottom <= Math.min(innerHeight, frame.bottom - 1) }
      })()`)
      assert.ok(layout.fits && layout.overflow === 0 && layout.buttons.length === count &&
        layout.buttons.every(button => button.visible && button.height >= 24), JSON.stringify(layout))
    }
    const checkLayout = async (width, height, view) => {
      window.setContentSize(width, height)
      await until(`innerWidth === ${width} && innerHeight === ${height}`, 'size updated')
      if (view === 'whole') {
        await until(`(() => {
          const top = document.querySelector('.git-diff-notes-unanchored').getBoundingClientRect().top
          const marker = document.querySelector('.git-change-marker')
          return marker && marker.getBoundingClientRect().bottom <= top + 1
        })()`, 'the change marker stays above the archive after resizing')
      }
      const size = await ui(`(() => {
        const code = document.querySelector('.git-diff-lines')
        const other = document.querySelector('.git-diff-notes-unanchored')
        const bar = document.querySelector('.git-diff-notes-bar')
        code.scrollTop = 30
        other.scrollTop = 500
        const a = code.getBoundingClientRect(), b = other.getBoundingClientRect(), c = bar.getBoundingClientRect()
        const within = (element, rect) => element.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.bottom - 2))
        return { code: a.height, notes: b.height, scroll: [code.scrollTop, other.scrollTop], footer: c.bottom,
          visible: within(code, a) && within(bar, c) && a.bottom <= b.top && b.bottom <= c.top }
      })()`)
      sizes.push({ view, width, ...size })
      await screenshot(view + '-' + width + '.png')
      assert.deepEqual(size.scroll, [30, 500])
      assert.ok(size.code >= 65 && size.code > size.notes && size.footer <= height && size.visible, JSON.stringify(size))
      await checkBar(3)
    }
    await checkLayout(460, 900, 'expanded')
    await checkLayout(320, 560, 'expanded')
    await checkLayout(360, 560, 'expanded')

    window.setContentSize(460, 900)
    await until('innerWidth === 460', 'width restored')
    await clickByText(thread + ' button', 'Reattach')
    await until('!!document.querySelector(".git-reattach input")', 'range editor')
    assert.equal(await ui('document.querySelector(".git-reattach button").disabled'), true)
    assert.equal(await ui('getComputedStyle(document.querySelector(".git-diff-add"), "::before").content'), '"10"')
    await ui('document.querySelector(".git-reattach input").select()')
    await window.webContents.insertText('10')
    await until('document.querySelector(".git-reattach-preview")?.textContent === "+buzz"', 'verified target preview')
    await clickByText('.git-reattach button', 'Confirm reattachment')
    await until(`!!document.querySelector('.git-diff-lines ${thread}')`, 'conversation moved inline')
    assert.equal(await messages(), 20)
    await clickByText(thread + ' button', 'Regenerate')
    await until('document.querySelector(".git-note-history") && document.querySelector(".git-diff-lines").innerText.includes("Fresh explanation")', 'updated in place')
    await click('.git-note-history button')
    await until('document.querySelector(".git-note-history").innerText.includes("Explanation for 80")', 'earlier explanation')
    assert.equal(await messages(), 20)
    await until('!document.querySelector(".git-refresh-notes").disabled', 'ready for next request')
    await click('.git-refresh-notes')
    await until('document.querySelector(".git-diff-lines").innerText.includes("Newly added code")', 'uncovered addition')
    assert.equal(await ui('document.querySelectorAll(".git-diff-lines .git-diff-note").length'), 2)

    await clickByText(thread + ' button', 'Ask follow-up')
    await until('!!document.querySelector(".git-diff-comment-input")', 'question editor')
    await replaceEditorText('Keep this draft')
    await clickByText('.git-diff-notes-unanchored summary', 'Outside this view')
    await clickByText('[data-note-id="n-00000001"] button', 'Show in Whole file')
    await until('document.activeElement.dataset.noteId === "n-00000001"', 'focus original location')
    assert.equal(await ui('localStorage.getItem("git-diff-whole-file")'), null)
    assert.equal(await ui('document.querySelector(".git-diff-comment-input")?.value'), 'Keep this draft')
    const next = '[aria-label="Next change"]'
    await until(`document.querySelector('${next}')?.ariaDisabled === 'false' && !!document.querySelector('.git-change-marker')`, 'whole file navigation ready')
    if (!await ui('document.querySelector("[data-note-id=n-00000081]").closest("details").open')) {
      await clickByText('.git-diff-notes-unanchored summary', 'Archive · missing code (36)')
    }
    await checkLayout(460, 900, 'whole')
    await checkLayout(320, 560, 'whole')
    for (const [action, prompt] of [
      ['Clear notes and questions', 'Clear 39 current threads'],
      ['Clear working tree notes (1)', 'Clear 1 working tree thread'],
    ]) {
      await clickByText('.git-diff-notes-bar button', action)
      await until(`document.querySelector('.git-diff-notes-bar').innerText.includes('${prompt}')`, 'confirm the intended threads')
      await checkBar(2)
      await clickByText('.git-diff-notes-bar button', 'Cancel')
      await until('!!document.querySelector(".git-refresh-notes")', 'notes actions restored')
      assert.equal(await ui('document.querySelector(".git-diff-comment-input")?.value'), 'Keep this draft')
      await checkBar(3)
    }

    // A shorter count can fit a clear action beside Refresh and leave the other on its own row.
    const store = gitDiffNotesStorePath(directory, profileId)
    const original = await readFile(store, 'utf8')
    const small = JSON.parse(original)
    const staged = Object.values(small.buckets).find(bucket => bucket.staged)
    staged.notes = staged.notes.filter(note => ['n-00000001', 'n-00000080', 'n-00000081'].includes(note.id))
    const question = staged.notes.find(note => note.id === 'n-00000081')
    question.kind = 'question'
    question.body = ''
    question.thread = [{ id: 'q-00000099', role: 'user', text: 'Why?', status: 'answered', createdAt: question.createdAt }]
    const showNotes = async (contents, label) => {
      await writeFile(store, contents)
      notes.invalidateWorkspace(profileId)
      window.webContents.send('desktop:git-notes-changed', { profileId, repoFolder: staged.repoFolder, path: 'b.txt', staged: true })
      await until(`document.querySelector('.git-diff-notes-count')?.textContent === '${label}'`, label)
    }
    await showNotes(JSON.stringify(small), '4 threads')
    for (const width of [328, 330, 364]) {
      window.setContentSize(width, 560)
      await until(`innerWidth === ${width} && innerHeight === 560`, 'short thread count layout')
      await checkBar(3)
    }
    await showNotes(original, '40 AI notes')
    assert.equal(await ui('document.querySelector(".git-diff-comment-input")?.value'), 'Keep this draft')
    await checkLayout(360, 560, 'whole')
    await click(next)
    await until(`document.querySelector('.git-change-count')?.innerText === '1 of 1' &&
      document.querySelector('.git-diff-lines').scrollTop > 30`, 'navigate to the change with the conversation')
    assert.equal(await messages(), 20)
    assert.equal(await ui('document.querySelector(".git-diff-comment-input")?.value'), 'Keep this draft')
    await click('.git-diff-whole-file')
    await until('!!document.querySelector(".git-diff-notes-unanchored [data-note-id=n-00000001]") && !document.querySelector(".git-refresh-notes").disabled', 'changes view restored')
    assert.equal(await ui('!!document.querySelector(".git-change-overview, .git-change-count")'), false)
    assert.equal(await ui('document.querySelector(".git-diff-comment-input")?.value'), 'Keep this draft')
    await clickByText('.git-diff-notes-bar button', 'Clear notes and questions')
    await until('document.querySelector(".git-diff-notes-bar").innerText.includes("Clear 39 current threads")', 'count before clearing')
    await clickByText('.git-diff-notes-bar button', 'Cancel')
    await until('document.querySelector(".git-diff-notes-bar").innerText.includes("Clear working tree notes (1)")', 'choices restored')
    await clickByText('.git-diff-notes-bar button', 'Clear working tree notes (1)')
    await clickByText('.git-diff-notes-bar button', 'Confirm clear')
    await until('!document.querySelector(".git-diff-notes-bar").innerText.includes("working tree")', 'cleared only leftovers')
    assert.equal(await messages(), 20)
    assert.equal(await ui('document.querySelectorAll(".git-diff-note").length'), 39)

    // Five other files fill the workspace with conversations. Clearing one of them makes room, and the panel says so at once.
    const saved = JSON.parse(await readFile(store, 'utf8'))
    const { repoFolder } = Object.values(saved.buckets)[0]

    // Reading only the notes, a change in another file leaves the reader where they were, also while the notes are read again.
    await click('.git-diff-area .git-diff-notes-only')
    await until('document.querySelectorAll(".git-reading .git-reading-block").length === 2', 'only the notes')
    window.setContentSize(460, 560)
    await until('innerWidth === 460 && innerHeight === 560', 'notes reader at 460×560')
    await ui('document.querySelector(".git-reading-block:last-child .git-reading-code summary").click()')
    await until('!!document.querySelector(".git-reading-code .git-diff-lines")', 'the code of a note')
    const place = () => ui(`(() => {
      const area = document.querySelector('.git-reading')
      return { top: area?.scrollTop, open: !!area?.querySelector('details.git-reading-code[open] .git-diff-lines'), blocks: area?.querySelectorAll('.git-reading-block').length }
    })()`)
    await ui('document.querySelector(".git-reading").scrollTop = 120')
    const before = await place()
    assert.equal(before.top, 120)
    let release
    held = { promise: new Promise(resolve => { release = resolve }), waiting: false }
    const reading = held
    await writeFile(join(repoFolder, 'later.txt'), 'Changed meanwhile\n')
    service.requestRefresh(profileId)
    for (const end = Date.now() + 30_000; !reading.waiting; await new Promise(resolve => setTimeout(resolve, 100))) {
      assert.ok(Date.now() < end, 'the notes are read again after a change in another file')
    }
    await until('document.querySelector(".git-refresh-notes")?.disabled', 'actions wait for the notes')
    assert.deepEqual(await place(), before)
    held = null
    release()
    await until('document.querySelector(".git-refresh-notes")?.disabled === false', 'the notes are current again')
    assert.deepEqual(await place(), before)
    // The choice is the same in a commit, and changing it there changes it here.
    await ui('[...document.querySelectorAll(".git-panel [role=tab]")].find(node => /history/i.test(node.textContent)).click()')
    await until('!!document.querySelector(".git-log-subject")', 'the history')
    await click('.git-log-subject')
    await until('!!document.querySelector(".git-commit-file")', 'the files of the commit')
    await clickByText('.git-commit-file', 'a.txt')
    await until('document.querySelector(".git-commit-details .git-diff-notes-only")?.ariaPressed === "true"', 'only the notes in a commit')
    await until('!!document.querySelector(".git-commit-details .git-reading .git-diff-notice, .git-commit-details .git-message-error, .git-commit-details .git-diff-note")', 'commit notes loaded')
    assert.equal(await ui('document.querySelector(".git-commit-details .git-message-error")?.innerText'), undefined)
    assert.ok(commitRead, 'the commit requested its own notes')
    const { repoId, summary } = await status
    assert.equal(commitRead.repoId, repoId)
    assert.equal(commitRead.oid, summary.headOid)
    assert.match(commitRead.displayedHash, /^[0-9a-f]{64}$/)
    assert.deepEqual(commitRead.file, { repoFolder, path: 'a.txt', staged: false, withheldReason: null, notes: [] })
    assert.equal(await ui('document.querySelector(".git-commit-details .git-message, .git-commit-details .git-diff-note")?.innerText'), undefined)
    assert.equal(await ui('document.querySelector(".git-commit-details .git-reading .git-diff-notice").innerText'), 'No note explains this file yet.')
    assert.equal(await ui('document.querySelectorAll(".git-commit-details .git-reading .git-reading-missing").length'), 1)
    await click('.git-commit-details .git-diff-notes-only')
    await until(`document.querySelector(".git-commit-details .git-diff-notes-only")?.ariaPressed === "false" &&
      !!document.querySelector(".git-commit-details .git-diff-lines") && !document.querySelector(".git-commit-details .git-reading")`, 'the code in the commit')
    await ui('[...document.querySelectorAll(".git-panel [role=tab]")].find(node => /changes/i.test(node.textContent)).click()')
    await until(`!!document.querySelector('.git-diff-area .git-diff-lines ${thread}') && !document.querySelector('.git-reading')`, 'the code is back in Changes')
    assert.equal(await messages(), 20)
    assert.equal(await ui('document.querySelectorAll(".git-diff-area .git-diff-note").length'), 39)
    assert.equal(await ui('document.querySelector(".git-diff-comment-input")?.value'), 'Keep this draft')
    window.setContentSize(460, 900)
    await until('innerHeight === 900', 'height restored')

    const createdAt = new Date().toISOString()
    for (let file = 1; file <= 5; file++) {
      const path = 'other' + file + '.txt'
      saved.buckets[repoFolder + '\0working\0' + path] = { repoFolder, path, staged: false, notes: Array.from({ length: 95 }, (_, i) => ({
        id: 'n-' + file + String(i).padStart(7, '0'), side: 'new', startLine: i + 1, endLine: i + 1, quote: '+x', redacted: false, body: 'Explanation',
        createdAt, updatedAt: createdAt, thread: [{ id: 'q-' + file + String(i).padStart(7, '0'), role: 'user', text: 'Why?', status: 'answered', createdAt }] })) }
    }
    await writeFile(store, JSON.stringify(saved))
    notes.invalidateWorkspace(profileId)
    window.webContents.send('desktop:git-notes-changed', { profileId, repoFolder, path: 'b.txt', staged: true })
    await until('!!document.querySelector(".git-notes-limit")', 'the workspace is full')
    await clickByText('.git-notes-limit button', 'Review conversations')
    await until('document.querySelectorAll(".git-notes-limit details").length >= 5', 'conversations of the other files')
    const limitButton = text => `[...document.querySelectorAll('.git-notes-limit details[open] button')].some(button => button.textContent === '${text}')`
    await ui('[...document.querySelectorAll(".git-notes-limit details")].find(node => node.textContent.includes("other1.txt")).open = true')
    await until(limitButton('Clear these conversations'), 'one file opened')
    await clickByText('.git-notes-limit details[open] button', 'Clear these conversations')
    await until(limitButton('Confirm clear'), 'confirmation')
    await clickByText('.git-notes-limit details[open] button', 'Confirm clear')
    await until('!document.querySelector(".git-notes-limit")', 'the message goes away once there is room')
    assert.equal(await messages(), 20, 'the open file keeps its conversation')
    assert.deepEqual(readErrors, [], 'all file notes requests succeeded')
    return sizes
  }
}
