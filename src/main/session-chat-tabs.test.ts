import assert from 'node:assert/strict'
import test from 'node:test'
import { bindChatTabSelection, editChatDraft, editChatImage, chatTabSelected, closeChatTab, dockToggleSendsTools, replayPendingDockShow, openChatTab, pruneChatTabs, resetAnsweredChatReviewer, selectChatReviewer, setChatTabVisible, type ChatTabs } from '../renderer/session-chat-tabs.js'
import { swapSelectionRevision } from './tool-tabs.js'

test('reviewer choices stay with the draft across switches and failed starts, then reset after an answer', () => {
  let tabs = selectChatReviewer(openChatTab({}, 'A', 1), 'A', 'one')
  tabs = openChatTab(tabs, 'B', 2)
  assert.equal(tabs.B?.reviewer, undefined)
  tabs = selectChatReviewer(tabs, 'B', 'two')
  tabs = openChatTab(tabs, 'A', 3)
  const failed = { id: 'FAIL', ownerTabId: 'A', stage: 'closed' as const, messages: [], round: 1, earlierMessages: false, closeReason: 'Checkout failed' }
  tabs = resetAnsweredChatReviewer(tabs, failed)
  assert.equal(tabs.A?.reviewer?.key, 'one')
  const answered = { ...failed, id: 'DONE', messages: [{ id: 2, kind: 'answer' as const, author: 'One', text: 'Hello' }] }
  tabs = resetAnsweredChatReviewer(tabs, answered)
  assert.equal(tabs.A?.reviewer, undefined)
  assert.equal(tabs.B?.reviewer?.key, 'two')
  tabs = selectChatReviewer(tabs, 'A', 'new', answered.id)
  assert.equal(resetAnsweredChatReviewer(tabs, answered), tabs)
  assert.equal(openChatTab(closeChatTab(tabs, 'A'), 'A', 4).A?.reviewer, undefined)
})

test('an image stays in its own draft through edits and cannot be cleared by a stale send', () => {
  const file = new File(['fixture'], 'image.png', { type: 'image/png' })
  let tabs = editChatImage(openChatTab({}, 'A', 1), 'A', file)
  const first = tabs.A?.draft
  tabs = editChatDraft(openChatTab(tabs, 'B', 2), 'A', 'question')
  assert.equal(tabs.B?.draft, undefined)
  assert.equal(tabs.A?.draft?.image, file)
  assert.equal(editChatDraft(tabs, 'A', '', first), tabs)
  assert.deepEqual(editChatImage(tabs, 'A', null).A?.draft, { text: 'question' })
  assert.deepEqual(editChatDraft(tabs, 'A', '', tabs.A?.draft).A?.draft, { text: '' })
  assert.equal(closeChatTab(tabs, 'A').A, undefined)
})

test('opening, hiding and closing a Chat tab change only that session', () => {
  let tabs: ChatTabs = openChatTab(openChatTab({}, 'A', 1), 'B', 2)
  tabs = setChatTabVisible(tabs, 'A', false)
  assert.deepEqual(tabs, { A: { selectedAfter: 1, visible: false }, B: { selectedAfter: 2, visible: true } })
  tabs = openChatTab(tabs, 'A', 3)
  assert.deepEqual(tabs.A, { selectedAfter: 3, visible: true })
  tabs = closeChatTab(tabs, 'A')
  assert.deepEqual(tabs, { B: { selectedAfter: 2, visible: true } })
})

test('Chat tab updates that change nothing return the same record', () => {
  const tabs: ChatTabs = openChatTab({}, 'A', 1)
  assert.equal(openChatTab(tabs, 'A', 1), tabs)
  assert.equal(setChatTabVisible(tabs, 'A', true), tabs)
  assert.equal(setChatTabVisible(tabs, 'missing', false), tabs)
  assert.equal(closeChatTab(tabs, 'missing'), tabs)
  assert.equal(pruneChatTabs(tabs, new Set(['A', 'B'])), tabs)
})

test('pruning drops the Chat tabs of closed and popped-out sessions', () => {
  const tabs: ChatTabs = openChatTab(openChatTab(openChatTab({}, 'A', 1), 'B', 2), 'C', 3)
  // B closed; C is popped out, so it is not live in the main window.
  assert.deepEqual(pruneChatTabs(tabs, new Set(['A'])), { A: { selectedAfter: 1, visible: true } })
})

test('Chat is selected unless a tool was selected after it', () => {
  const entry = { selectedAfter: 4, visible: true }
  assert.equal(chatTabSelected(undefined, null), false)
  // No tools panel here (a detached session window, or before the main window has its tools): Chat shows.
  assert.equal(chatTabSelected(entry, null), true)
  assert.equal(chatTabSelected(entry, { selection: 4, hasDockedTools: true }), true)
  assert.equal(chatTabSelected(entry, { selection: 6, hasDockedTools: true }), false)
  // Chat takes over again when it is the last docked tab.
  assert.equal(chatTabSelected(entry, { selection: 6, hasDockedTools: false }), true)
})

test("Chat selected before the session's tools arrive stays selected and binds to the stamp they bring", () => {
  // Back on A, its state arrived before its tools: a Chat click cannot know A's stamp yet.
  let tabs: ChatTabs = openChatTab({}, 'A', null)
  assert.equal(chatTabSelected(tabs.A, { selection: 9, hasDockedTools: true }), true)
  // A's tools arrive with the stamp of a tool A selected earlier: Chat, clicked after it, keeps the dock.
  tabs = bindChatTabSelection(tabs, 'A', 9)
  assert.deepEqual(tabs.A, { selectedAfter: 9, visible: true })
  assert.equal(chatTabSelected(tabs.A, { selection: 9, hasDockedTools: true }), true)
  // Bound once: later tools do not rebind it, and a later tool selection takes over.
  assert.equal(bindChatTabSelection(tabs, 'A', 10), tabs)
  assert.equal(chatTabSelected(tabs.A, { selection: 10, hasDockedTools: true }), false)
  assert.equal(bindChatTabSelection(tabs, 'missing', 10), tabs)
})

test('a dock selection in one session leaves the stamp another session comes back to', () => {
  const revisions: Record<string, number> = Object.create(null)
  let stamp = 0
  // A selects a tool (stamp 1) and opens Chat after it.
  let current = ++stamp
  const chatOnA = openChatTab({}, 'A', current).A
  // Switch A -> B: B has no stamp yet; B selects a tool.
  current = swapSelectionRevision(revisions, current, 'A', 'B')
  assert.equal(current, 0)
  current = ++stamp
  // Back to A: A's stamp, so its Chat is still selected.
  current = swapSelectionRevision(revisions, current, 'B', 'A')
  assert.equal(current, 1)
  assert.equal(chatTabSelected(chatOnA, { selection: current, hasDockedTools: true }), true)
  // A tool added for A while B is in front stamps A, and takes over from A's Chat when A comes back.
  current = swapSelectionRevision(revisions, current, 'A', 'B')
  revisions.A = ++stamp
  current = swapSelectionRevision(revisions, current, 'B', 'A')
  assert.equal(chatTabSelected(chatOnA, { selection: current, hasDockedTools: true }), false)
})

test("a Show/Hide tabs click while Chat is shown from another session's tools reaches Chat and that session's panel", () => {
  const click = (extra: Partial<Parameters<typeof dockToggleSendsTools>[0]>): boolean =>
    dockToggleSendsTools({ chatSelected: true, toolsSkewed: false, panelVisible: true, hasDockedTools: true, visible: false, ...extra })
  // Back on A, its tools not here yet: Chat is shown from A's cached selection, and A's panel and tools are not known.
  // Hide tabs goes to main as well, which hides A's panel if it was open.
  assert.equal(click({ toolsSkewed: true, panelVisible: false }), true)
  // Show tabs waits for A's own tools, whatever A had when last seen...
  assert.equal(click({ toolsSkewed: true, panelVisible: false, visible: true }), false)
  assert.equal(click({ toolsSkewed: true, panelVisible: false, visible: true, hasDockedTools: false }), false)
  // ...and is decided again with them: a tool shared into the workspace while A was away is shown when Chat closes,
  // while a workspace whose only tool is in its own window keeps the dock closed.
  assert.equal(click({ panelVisible: false, visible: true, hasDockedTools: true }), true)
  assert.equal(click({ panelVisible: false, visible: true, hasDockedTools: false }), false)
  // The waiting Show is replayed as the click on Chat it was (chatSelected: true), even when Chat closed meanwhile, so
  // these two decisions hold after Chat closes too: shared docked tool shown, detached-only dock kept closed.
  let tabs: ChatTabs = openChatTab({}, 'A', 3)
  tabs = setChatTabVisible(tabs, 'A', false)
  assert.equal(tabs.A?.visible, false)
  // The tools that arrive later do not reopen it: Chat is still selected, and its own visibility decides.
  assert.equal(chatTabSelected(tabs.A, { selection: 3, hasDockedTools: true }), true)
  // With A's own tools, the click also goes to main when the panel is open, or when there is a tool to show.
  assert.equal(click({}), true)
  assert.equal(click({ panelVisible: false }), false)
  assert.equal(click({ panelVisible: false, visible: true }), true)
  assert.equal(click({ panelVisible: false, visible: true, hasDockedTools: false }), false)
  // A tool is selected: the click is the tools panel's.
  assert.equal(click({ chatSelected: false, toolsSkewed: true }), true)
})

test("a Show tabs click that waited for the session's tools is replayed as a Chat click, even after Chat closed", () => {
  const tools = (hasDockedTools: boolean, matchesOwner = true) => ({ matchesOwner, panelVisible: false, hasDockedTools })
  // Nothing waits, the tools are still another session's, or another session is in front now: nothing to replay yet.
  assert.equal(replayPendingDockShow(null, 'A', tools(true)), null)
  assert.equal(replayPendingDockShow('A', 'A', tools(true, false)), null)
  assert.equal(replayPendingDockShow('A', 'B', tools(true)), null)
  // Show tabs, then Chat closed, then A's tools arrive. Nothing about Chat is passed in: closing it cannot change the
  // outcome. Only a docked tool opens the dock; a workspace whose only tool is in its own window stays closed.
  assert.equal(replayPendingDockShow('A', 'A', tools(true)), true)
  assert.equal(replayPendingDockShow('A', 'A', tools(false)), false)
})

test('each Chat tab keeps its draft until sent or closed, even if a previous send finishes late', () => {
  let tabs = editChatDraft(openChatTab({}, 'A', 1), 'A', 'first')
  const submitted = tabs.A?.draft
  tabs = editChatDraft(openChatTab(tabs, 'B', 2), 'B', 'second')
  tabs = openChatTab(tabs, 'A', 3)
  assert.equal(tabs.A?.draft?.text, 'first')
  assert.equal(tabs.B?.draft?.text, 'second')
  assert.equal(editChatDraft(tabs, 'A', '', submitted).A?.draft?.text, '')
  tabs = editChatDraft(tabs, 'A', 'edited')
  assert.equal(editChatDraft(tabs, 'A', '', submitted), tabs)
  tabs = closeChatTab(tabs, 'A')
  assert.equal(editChatDraft(tabs, 'A', '', submitted), tabs)
})
