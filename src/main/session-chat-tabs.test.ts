import assert from 'node:assert/strict'
import test from 'node:test'
import {
  bindChatTabSelection, chatDraftOwner, chatDraftReducer, chatTabSelected, closeChatTab, dockToggleSendsTools,
  draftForChat, ownsChatTab, replayPendingDockShow, openChatTab, pruneChatTabs, setChatTabVisible, type ChatTabs,
} from '../renderer/session-chat-tabs.js'
import { swapSelectionRevision } from './tool-tabs.js'

test('reviewer choices stay with the draft across switches and failed starts, then reset after an answer', () => {
  const live = new Set(['A', 'B'])
  let drafts = chatDraftReducer({}, { type: 'reviewer', owner: 'A', chat: undefined, key: 'one' })
  assert.equal(drafts.B, undefined)
  assert.deepEqual(chatDraftReducer(drafts, { type: 'close', owner: 'A' }), {}, 'empty tab resets its pick')
  drafts = chatDraftReducer(drafts, { type: 'edit', owner: 'A', chat: undefined, text: 'question' })
  drafts = chatDraftReducer(drafts, { type: 'reviewer', owner: 'B', chat: undefined, key: 'two' })
  drafts = chatDraftReducer(drafts, { type: 'sync', live, owner: 'B', chat: undefined })
  drafts = chatDraftReducer(drafts, { type: 'close', owner: 'A' })
  assert.equal(drafts.A?.reviewer?.key, 'one')
  const first = drafts.A!.message!
  drafts = chatDraftReducer(drafts, { type: 'submit', owner: 'A', submitted: first, startId: 'attempt' })
  const failed = { id: 'FAIL', startId: 'attempt', messages: [] }
  drafts = chatDraftReducer(drafts, { type: 'sync', live, owner: 'A', chat: failed })
  drafts = chatDraftReducer(drafts, { type: 'settle', owner: 'A', submitted: first, success: true })
  assert.equal(drafts.A?.reviewer?.key, 'one', 'launch failed after IPC accepted the start')
  drafts = chatDraftReducer(drafts, { type: 'edit', owner: 'A', chat: failed, text: 'retry' })
  const submitted = drafts.A!.message!
  drafts = chatDraftReducer(drafts, { type: 'submit', owner: 'A', submitted, startId: 'retry' })
  const answered = { id: 'DONE', startId: 'retry', messages: [{ id: 2, kind: 'answer' as const, author: 'One', text: 'Hello' }] }
  drafts = chatDraftReducer(drafts, { type: 'sync', live, owner: 'A', chat: answered })
  drafts = chatDraftReducer(drafts, { type: 'settle', owner: 'A', submitted, success: true })
  assert.equal(drafts.A, undefined)
  assert.equal(drafts.B?.reviewer?.key, 'two')
  drafts = chatDraftReducer(drafts, { type: 'reviewer', owner: 'A', chat: answered, key: 'new' })
  assert.equal(chatDraftReducer(drafts, { type: 'sync', live, owner: 'A', chat: answered }), drafts, 'earlier answers do not reset a new pick')
})

test('an image stays in its own draft through edits and cannot be cleared by a stale send', () => {
  const file = new File(['fixture'], 'image.png', { type: 'image/png' })
  const chat = { id: 'Q001' }
  let drafts = chatDraftReducer({}, { type: 'image', owner: 'A', chat, image: file })
  const submitted = drafts.A!.message!
  assert.deepEqual(submitted, { text: '', image: file })
  drafts = chatDraftReducer(drafts, { type: 'submit', owner: 'A', submitted, startId: null })
  const finish = { type: 'settle', owner: 'A', submitted, success: true } as const
  assert.deepEqual(chatDraftReducer(drafts, finish), {})
  assert.equal(chatDraftReducer(drafts, { ...finish, success: false }).A?.message?.image, file)
  drafts = chatDraftReducer(drafts, { type: 'edit', owner: 'B', chat, text: 'other' })
  drafts = chatDraftReducer(drafts, { type: 'edit', owner: 'A', chat, text: 'question' })
  drafts = chatDraftReducer(drafts, finish)
  assert.equal(drafts.B?.message?.image, undefined)
  assert.equal(drafts.A?.message?.image, file)
  assert.equal(draftForChat(drafts.A, { id: 'Q002' }), undefined)
  const removed = chatDraftReducer(drafts, { type: 'image', owner: 'A', chat, image: null })
  assert.deepEqual(removed.A?.message, { text: 'question' })
  assert.equal(chatDraftReducer(drafts, { type: 'discard', owner: 'A' }).A, undefined)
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

test('only sessions owned by this window keep their Chat tabs and drafts', () => {
  assert.equal(ownsChatTab('A', undefined, ['B'], false), true)
  assert.equal(ownsChatTab('B', undefined, ['B'], false), false)
  assert.equal(ownsChatTab('A', undefined, [], true), false, 'document launcher')
  for (const documents of [true, false]) {
    assert.equal(ownsChatTab('A', 'A', ['A', 'B'], documents), true)
    assert.equal(ownsChatTab('B', 'A', ['A', 'B'], documents), false)
  }
})

const owner = chatDraftOwner({ id: 'a:b', workspaceProfileId: 'c', chatOwnerGeneration: 1 })!
const chat = { id: 'Q001' }
const live = new Set([owner])

test('a draft is tied to one exact workspace, tab and live CLI generation, even before first Send', () => {
  const other = chatDraftOwner({ id: 'b', workspaceProfileId: 'c:a', chatOwnerGeneration: 1 })!
  const replacement = chatDraftOwner({ id: 'a:b', workspaceProfileId: 'c', chatOwnerGeneration: 2 })!
  assert.notEqual(other, owner)
  assert.notEqual(replacement, owner)
  assert.equal(chatDraftOwner({ id: 'a:b', workspaceProfileId: 'c' }), null)
  const text = '  first\n\nsecond  \n'
  let drafts = chatDraftReducer({}, { type: 'edit', owner, text, chat: undefined })
  drafts = chatDraftReducer(drafts, { type: 'edit', owner: other, text: 'second workspace', chat })
  const both = new Set([owner, other])
  assert.equal(chatDraftReducer(drafts, { type: 'sync', live: both, owner, chat: undefined }), drafts)
  assert.equal(draftForChat(drafts[owner], undefined)?.message?.text, text)
  assert.equal(draftForChat(drafts[owner], chat), undefined, 'an unrelated chat appeared')
  assert.equal(draftForChat(drafts[other], chat)?.message?.text, 'second workspace')
  assert.equal(drafts[replacement], undefined)
  drafts = chatDraftReducer(drafts, { type: 'sync', live: new Set([replacement]), owner: replacement, chat: undefined })
  assert.deepEqual(drafts, {})
})

test('a stopped transcript aging out keeps the draft, a different chat never receives it', () => {
  let drafts = chatDraftReducer({}, { type: 'edit', owner, text: 'follow-up', chat })
  const background = chatDraftReducer(drafts, { type: 'sync', live, owner: null, chat: undefined })
  assert.equal(background, drafts)
  drafts = chatDraftReducer(background, { type: 'sync', live, owner, chat: undefined })
  assert.equal(draftForChat(drafts[owner], undefined)?.message?.text, 'follow-up')
  const replacement = { id: 'Q00I' }
  assert.equal(draftForChat(drafts[owner], replacement), undefined, 'synchronous access before pruning')
  assert.deepEqual(chatDraftReducer(drafts, { type: 'sync', live, owner, chat: replacement }), {})
})

test('a late send can clear only the exact submitted edit, even while the Chat tab is closed', () => {
  const text = 'follow-up'
  let drafts = chatDraftReducer({}, { type: 'edit', owner, text, chat })
  const submitted = drafts[owner]!.message!
  drafts = chatDraftReducer(drafts, { type: 'submit', owner, submitted, startId: null })
  assert.equal(draftForChat(drafts[owner], chat)?.pending, submitted)
  const finish = { type: 'settle', owner, submitted, success: true } as const
  assert.deepEqual(chatDraftReducer(drafts, finish), {})
  assert.equal(chatDraftReducer(drafts, { ...finish, success: false })[owner]?.message, submitted)
  const discarded = chatDraftReducer(drafts, { type: 'discard', owner })
  assert.equal(chatDraftReducer(discarded, finish), discarded)
  const empty = chatDraftReducer(drafts, { type: 'edit', owner, text: '', chat })
  assert.deepEqual(chatDraftReducer(empty, finish), {})
  const retyped = chatDraftReducer(empty, { type: 'edit', owner, text, chat })
  assert.notEqual(retyped[owner]?.message, submitted)
  assert.equal(chatDraftReducer(retyped, finish)[owner]?.message?.text, text)
  const newer = chatDraftReducer(drafts, { type: 'edit', owner, text: 'new', chat })
  assert.equal(chatDraftReducer(newer, finish)[owner]?.message?.text, 'new')
  const replaced = chatDraftReducer(drafts, { type: 'edit', owner, text: 'another chat', chat: { id: 'Q002' } })
  assert.equal(chatDraftReducer(replaced, finish), replaced)
})

test('only the requested start carries new edits from no chat or a closed chat, in either IPC order', () => {
  for (const previous of [undefined, chat]) {
    const started = { id: 'Q002', startId: 'request-1' }
    let drafts = chatDraftReducer({}, { type: 'edit', owner, text: 'question', chat: previous })
    const submitted = drafts[owner]!.message!
    drafts = chatDraftReducer(drafts, { type: 'submit', owner, submitted, startId: started.startId })
    const finish = { type: 'settle', owner, submitted, success: true } as const
    const broadcast = { type: 'sync', owner, live, chat: started } as const
    assert.equal(draftForChat(drafts[owner], { id: 'Q003', startId: 'unrelated' }), undefined)
    const failed = chatDraftReducer(drafts, { ...finish, success: false })
    assert.equal(failed[owner]?.message, submitted)
    assert.equal(draftForChat(failed[owner], started), undefined)
    for (const first of [finish, broadcast]) {
      let current = chatDraftReducer(drafts, first)
      const second = first === finish ? broadcast : finish
      assert.deepEqual(chatDraftReducer(current, second), {}, 'no resurrection of sent text')
      current = chatDraftReducer(current, { type: 'edit', owner, chat: first === finish ? previous : started, text: 'next' })
      current = chatDraftReducer(current, second)
      assert.equal(draftForChat(current[owner], started)?.message?.text, 'next')
      assert.equal(current[owner]?.pending, null)
      assert.equal(current[owner]?.startId, null)
      assert.equal(draftForChat(current[owner], { id: 'Q003' }), undefined)
      assert.equal(draftForChat(current[owner], { ...started, startId: 'another-start' }), undefined)
    }
    drafts = chatDraftReducer(drafts, { type: 'edit', owner, text: 'typed before both', chat: previous })
    assert.equal(chatDraftReducer(chatDraftReducer(drafts, broadcast), finish)[owner]?.message?.text, 'typed before both')
    const cleared = chatDraftReducer(chatDraftReducer(drafts, finish), { type: 'clear', owner })
    assert.equal(cleared[owner]?.message, null)
    const edited = chatDraftReducer(cleared, { type: 'edit', owner, text: 'after clearing', chat: previous })
    assert.equal(chatDraftReducer(edited, broadcast)[owner]?.message?.text, 'after clearing')
  }
})
