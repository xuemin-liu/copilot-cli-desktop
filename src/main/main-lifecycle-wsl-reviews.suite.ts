import { canOpenSessionChat } from '../renderer/session-chat-tabs.js'
import assert from 'node:assert/strict'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
} from './desktop-config.js'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import { findGitForTests } from './fixtures/git-fixture.js'
import { WslReviewIntent } from './wsl-review-intent.js'
import {
  fixture,
  FORK,
} from './main-lifecycle.harness.suite.js'
import {
  meetingProject,
  pause,
  SOURCE,
  waitFor,
  worktreeRepository,
} from './main-lifecycle.helpers.suite.js'

for (const cli of ['copilot', 'codex', 'claude', 'antigravity'] as const) test('WSL reviewer Chat owns the live Linux checkout for ' + cli, async () => fixture(async h => {
  const profile = meetingProject()
  const feature = { name: 'topic', path: '/home/u/repo.worktrees/topic', branch: 'topic' }
  const worktree = cli === 'copilot'
  const root = worktree ? feature.path : profile.wsl!.root
  const config = { ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [profile], activeProfileId: profile.id,
    reviewerEntries: [{ id: 'one', cli: 'codex' as const }], reviewerAllowAll: true }
  h.configure(config, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  const head = 'd'.repeat(40)
  let revision = head
  h.stubWsl((_id, request, path) => {
    if (request.op === 'worktrees') return [feature]
    assert.equal(request.op, 'code-pin')
    assert.equal(path ?? profile.wsl!.root, root)
    return { head: revision, identity: 'c'.repeat(64) }
  }, path => path)
  const calls = h.mockChatReviewers()
  const tab = worktree ? await h.createWslCopilot(profile.id, undefined, feature) : await h.createWslCli(profile.id, cli)
  const state = () => h.request('desktop:get-state')
  const chat = async () => (await state()).sessionChats?.[0]
  const endpoint = h.connectWslMeeting(tab)
  const owner = (await state()).tabs.find(t => t.id === tab)!
  const availability = owner.wslChat
  assert.ok(availability && 'target' in availability)
  assert.ok(owner.chatOwnerGeneration)
  const start = (wslTarget: string, ownerGeneration = owner.chatOwnerGeneration) => h.request('desktop:session-chat-action', tab, {
    type: 'start', text: 'First question', wslTarget, startId: 'first-send', ownerGeneration,
  })
  await assert.rejects(start('stale'), /changed/)
  await assert.rejects(h.request('desktop:session-chat-action', tab, {
    type: 'start', text: '', wslTarget: availability.target, image: new Uint8Array(1),
  }), /unavailable in WSL Chat/)
  await start(availability.target)
  const first = await waitFor(chat, result => result?.stage === 'ready', 'first Linux answer')
  assert.ok(first)
  assert.equal(first.startId, 'first-send')
  assert.ok(first.messages.some(m => m.text === 'Linux answer 1'))
  assert.equal(calls[0]?.root, root)
  assert.equal(calls[0]?.code?.head, head)
  assert.equal((await state()).meetings?.some(m => m.id === first.id), false)
  await assert.rejects(h.request('desktop:meeting-action', first.id, 'stop'), /Chat dialog/)
  await h.requestSettings('desktop-settings:update-preferences', { disabledClis: ['codex'] })
  const blocked = (await state()).tabs.find(t => t.id === tab)!.wslChat
  assert.ok(blocked && 'problem' in blocked)
  assert.match(blocked.problem, /Codex CLI is disabled/)
  await assert.rejects(start(availability.target), /Codex CLI is disabled/)
  assert.equal(canOpenSessionChat(false, await chat()), true)
  assert.equal(canOpenSessionChat(false, { ...first, stage: 'closed' }), false)
  assert.equal(canOpenSessionChat(false, { ...first, stage: 'closed' }, true), true, 'an existing draft remains reachable')
  revision = 'e'.repeat(40)
  await assert.rejects(h.request('desktop:session-chat-action', tab, {
    type: 'send', text: 'Image', round: 1, chatId: first.id, image: new Uint8Array(1),
  }), /unavailable in WSL Chat/)
  await h.request('desktop:session-chat-action', tab, { type: 'send', text: 'Second question', round: 1, chatId: first.id })
  await waitFor(chat, result => result?.stage === 'ready' && result.round === 2, 'follow-up Linux answer')
  const request = calls.filter(c => c.op === 'reviewer-turn').at(-1)
  assert.ok(request && !('roundTimeoutMinutes' in request))
  const turn = request.turn
  assert.equal(turn?.mode, 'chat')
  assert.equal(turn.hostHead, revision)
  assert.equal(turn.changes, '')
  assert.match(turn.transcript!, /First question[\s\S]*Linux answer 1[\s\S]*Second question/)
  if (worktree) h.updateSessionId(tab, FORK)
  else endpoint.close()
  assert.equal((await chat())?.stage, 'closed')
  await waitFor(() => calls.some(c => c.op === 'reviewer-close'), Boolean, 'Linux reviewer cleanup')
  const current = (await state()).tabs.find(t => t.id === tab)!
  if (worktree) {
    assert.notEqual(current.chatOwnerGeneration, owner.chatOwnerGeneration)
    await assert.rejects(start(availability.target), /session changed/)
  } else assert.equal(current.chatOwnerGeneration, owner.chatOwnerGeneration, 'a relay disconnect alone does not replace the owner')
  await assert.rejects(start(availability.target, current.chatOwnerGeneration), /helper/)
}))

test('WSL reviewer Chat starts just the picked workspace reviewer and keeps it for follow-ups', async () => fixture(async h => {
  const profile = meetingProject()
  profile.reviewerOverride = true
  profile.reviewerEntries = [{ id: 'one', cli: 'claude' }, { id: 'two', cli: 'codex', model: 'picked' }]
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [profile], activeProfileId: profile.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  const tab = await h.createWslCopilot(profile.id)
  h.connectWslMeeting(tab)
  h.stubWsl(() => ({ head: 'a'.repeat(40), identity: 'f'.repeat(64) }), path => path)
  const calls = h.mockChatReviewers()
  const state = () => h.request('desktop:get-state')
  const initial = await state()
  const availability = initial.tabs.find(t => t.id === tab)!.wslChat!
  assert.ok('target' in availability)
  const reviewerKey = initial.sessionChatReviewers![1]!.key
  const start = (key: string) => h.request('desktop:session-chat-action', tab, { type: 'start', text: 'Hello', wslTarget: availability.target, reviewerKey: key })
  await assert.rejects(start('unknown'), /no longer available/)
  await h.requestSettings('desktop-settings:update-preferences', { disabledClis: ['claude'] })
  await assert.rejects(start(reviewerKey), /disabled/)
  assert.deepEqual((await state()).sessionChats, [])
  await h.requestSettings('desktop-settings:update-preferences', { disabledClis: [] })
  await start(reviewerKey)
  const chat = async () => (await state()).sessionChats?.[0]
  const first = await waitFor(chat, view => view?.stage === 'ready', 'solo answer')
  assert.ok(first)
  const seats = (await state()).tempReviewerGroups?.find(group => group.meetingId === first.id)?.seats
  assert.equal(seats?.length, 1)
  assert.match(seats![0]!.label, /picked/)
  const send = { type: 'send', text: 'Again', chatId: first.id, round: 1 }
  await assert.rejects(h.request('desktop:session-chat-action', tab, { ...send, reviewerKey }), /Invalid chat reviewer/)
  await h.request('desktop:session-chat-action', tab, send)
  await waitFor(chat, view => view?.stage === 'ready' && view.round === 2, 'solo follow-up')
  assert.equal(calls.filter(c => c.op === 'reviewer-open').length, 1)
  assert.equal(calls.filter(c => c.op === 'reviewer-turn').length, 2)
  await h.request('desktop:session-chat-action', tab, { type: 'stop', chatId: first.id })
}))

for (const change of ['stop', 'edit']) test('WSL reviewer Chat cancels a single pick during HEAD verification on ' + change, async () => fixture(async h => {
  const project = meetingProject()
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [project], activeProfileId: project.id,
    reviewerEntries: [{ id: 'one', cli: 'codex' }] }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  const tab = await h.createWslCopilot(project.id)
  h.connectWslMeeting(tab)
  const calls = h.mockChatReviewers()
  let release: (() => void) | undefined
  h.stubWsl(() => new Promise(resolve => { release = () => resolve({ head: 'a'.repeat(40), identity: 'f'.repeat(64) }) }), path => path)
  const state = () => h.request('desktop:get-state')
  const availability = (await state()).tabs.find(t => t.id === tab)!.wslChat
  assert.ok(availability && 'target' in availability)
  const reviewerKey = (await state()).sessionChatReviewers![0]!.key
  await h.request('desktop:session-chat-action', tab, { type: 'start', text: 'Hi', wslTarget: availability.target, reviewerKey })
  await waitFor(() => release, Boolean, 'pin requested')
  const chat = (await state()).sessionChats![0]!
  if (change === 'stop') await h.request('desktop:session-chat-action', tab, { type: 'stop', chatId: chat.id })
  else await h.requestSettings('desktop-settings:update-preferences', { reviewerEntries: [{ id: 'one', cli: 'claude' }] })
  release!()
  const closed = await waitFor(async () => (await state()).sessionChats![0], view => view?.stage === 'closed', 'cancelled start')
  if (change === 'edit') assert.match(closed!.closeReason!, /settings changed/)
  else await pause(50)
  assert.equal(calls.length, 0)
}))

test('WSL reviewer Chat explains a missing roster and closes a failed checkout without launching reviewers', async () => fixture(async h => {
  const project = meetingProject()
  const config = { ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id }
  h.configure({ ...config, reviewerEntries: [] }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  const id = await h.createWslCopilot(project.id)
  h.connectWslMeeting(id)
  const state = () => h.request('desktop:get-state')
  const destination = async () => (await state()).tabs.find(t => t.id === id)!.wslChat!
  const unavailable = await destination()
  assert.ok('problem' in unavailable && unavailable.problem.includes('reviewer'))
  h.configure({ ...config, reviewerEntries: [{ id: 'one', cli: 'codex' }] }, EMPTY_COPILOT_CAPABILITIES)
  h.stubWsl(() => { throw new Error('Trust the Linux repository in the Git panel.') }, path => path)
  const calls = h.mockChatReviewers()
  const eligible = await destination()
  assert.ok('target' in eligible)
  await h.request('desktop:session-chat-action', id, { type: 'start', text: 'Question', wslTarget: eligible.target })
  const result = await waitFor(async () => (await state()).sessionChats?.[0], chat => chat?.stage === 'closed', 'checkout failure')
  assert.match(result!.closeReason!, /Trust the Linux repository/)
  assert.equal(calls.length, 0)
}))

test('clearing manual grants leaves configured WSL reviewers running before and after joining', async () => {
  for (const joined of [false, true]) await fixture(async h => {
    const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
    h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id,
      meetingRoundTimeoutMinutes: 20, reviewerEntries: [{ id: 'one', cli: 'copilot' }] }, EMPTY_COPILOT_CAPABILITIES)
    h.createTestWindow()
    h.windowFor().emit('show')
    h.stubWsl(() => ({ problem: 'origin' }), path => path)
    h.answerMessageBoxes(1)
    const tabId = await h.createWslCopilot(project.id)
    const review = await h.startWslReviewer(project.id, tabId)
    try {
      await waitFor(review.state, s => s.stage === 'starting' && s.lifecycle === 'starting', 'Linux reviewer started')
      if (joined) {
        review.join()
        await waitFor(review.state, s => s.lifecycle === 'joined' && s.roundTimeoutMinutes === 20, 'Linux reviewer received round timeout')
      }
      const before = review.state()
      await h.requestSettings('desktop-settings:clear-meeting-permissions')
      assert.deepEqual(review.state(), before)
    } finally { review.close() }
  })
})

test('private WSL startup retains a connection failure and skips cleanup for a request never sent', async () => fixture(async h => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id,
    reviewerEntries: [{ id: 'one', cli: 'codex' }] }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  const pin = { head: 'a'.repeat(40), index: 'b'.repeat(64), identity: 'c'.repeat(64) }
  const body = JSON.stringify({ ...pin, layers: [{}, {}, {}, { name: 'selected', paths: [] }] }) + '\n'
  const { createHash } = await import('node:crypto')
  const snapshot = createHash('sha256').update(body).digest('hex')
  h.stubWsl((_id, request) => request.op === 'local-pin' ? pin : '# Desktop local review v1 ' + snapshot + '\n' + body, path => path)
  const review = await h.startWslReviewer(project.id, await h.createWslCopilot(project.id), snapshot)
  try {
    await waitFor(review.state, state => state.stage === 'active', 'reviewer connection failed')
    assert.equal(h.concurrentReviewerHelpersForTest().slotsInUse(), 0, 'the connection failed before sending a launch')
    assert.match(review.state().error!, /Install Linux Node/)
    assert.doesNotMatch(review.state().notice ?? '', /cleanup/)
  } finally { review.close() }
}))

test('private WSL startup Retry rechecks the Linux snapshot, intent and roster without a Windows project', async () => fixture(async h => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project], activeProfileId: project.id,
    reviewerEntries: [{ id: 'one', cli: 'codex' }] }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.windowFor().emit('show')
  let reads = 0
  h.stubWsl((_id, request) => {
    assert.equal(request.op, 'local-pin')
    if (++reads !== 2) throw new Error('Linux Git unavailable')
    return { head: 'a'.repeat(40), index: 'b'.repeat(64), identity: 'c'.repeat(64) }
  }, path => path)
  const intent = new WslReviewIntent()
  const tabId = await h.createWslCopilot(project.id, intent)
  h.updateSessionId(tabId, null)
  const host = h.wslHost(project.id, tabId, undefined, intent)
  const start = { command: 'start', text: 'Check', topic: 'Review', coWork: false, reviewers: true, changes: false,
    prompt: { intent: 'review-and-fix-local', offset: 42 }, requireCode: true, localReview: { snapshot: 'd'.repeat(64), untracked: [] } } as const
  const request = { ...start, localReview: { ...start.localReview, untracked: [] } }
  let waiting = true
  const boxes = h.answerMessageBoxes(1, () => {
    waiting = false // the helper returned pending while the dialog was open
    if (reads > 1) intent.invalidate()
  })
  assert.equal(await host.approve(request, () => true, () => waiting), true)
  const consent = host.reviewConsent!(request)!
  h.updateSessionId(tabId, SOURCE)
  assert.equal(consent.current(), true, 'first discovery keeps the launch')
  h.updateSessionId(tabId, FORK)
  assert.equal(consent.current(), false, 'switching conversations revokes it')
  assert.equal(reads, 2)
  assert.deepEqual(boxes[0]?.buttons, ['Cancel', 'Retry'])
  assert.match(boxes[0]!.detail, /Linux Git unavailable/)
  assert.notEqual(await host.approve(request, () => true), true)
  assert.equal(reads, 3, 'no read after the submission changed')
  assert.equal(await host.approve(request, () => true, () => false), 'busy')
  assert.equal(boxes.length, 2, 'an absent caller cannot open a new dialog')
  assert.equal(host.reviewConsent!(request), undefined)
}))

test('configured WSL reviews share source, later changes and selected files without setup at root and worktree', async t => {
  const git = await findGitForTests()
  if (!git) return t.skip('Git unavailable')
  await fixture(async (h, directory) => {
    const { repo, plain } = await worktreeRepository(directory, git.path)
    const repository = 'https://example.invalid/owner/project'
    plain(repo, 'remote', 'add', 'origin', repository + '.git')
    plain(repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
    const head = plain(repo, 'rev-parse', 'HEAD').trim()
    const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
    const windows = createWorkspaceProfile(repo, 'default')
    const config = { ...structuredClone(DEFAULT_DESKTOP_CONFIG), profiles: [project, windows], activeProfileId: project.id,
      reviewerEntries: [{ id: 'one', cli: 'copilot' as const }], reviewerAllowAll: true }
    h.configure(config, EMPTY_COPILOT_CAPABILITIES)
    h.createTestWindow()
    h.windowFor().emit('show')
    const feature = { path: '/home/u/repo.worktrees/login', name: 'login', branch: 'login' }
    let revision = { repository, head }
    let worktrees = [feature]
    h.stubWsl((_id, request) => {
      if (request.op === 'local-pin') return { head, identity: 'f'.repeat(64), index: 'b'.repeat(64) }
      if (request.op === 'code-pin') return { head: revision.head, identity: 'f'.repeat(64) }
      if (request.op === 'worktrees') return worktrees
      throw new Error('Unexpected Linux operation')
    }, path => path)
    const intent = new WslReviewIntent()
    const tabId = await h.createWslCopilot(project.id, intent)
    const host = h.wslHost(project.id, tabId)
    const copilot = h.wslHost(project.id, tabId, undefined, intent)
    const featureId = await h.createWslCopilot(project.id, new WslReviewIntent(), feature)
    const tree = h.wslHost(project.id, featureId, feature.path)
    const start = { command: 'start', text: 'Plan', topic: 'Review', coWork: false, reviewers: true, changes: false,
      prompt: { intent: 'confirm', offset: 42 } } as const
    const local = { ...start, requireCode: true, localReview: { snapshot: 'a'.repeat(64), untracked: ['new.txt'] } }
    const live = () => true
    const prompts = h.answerMessageBoxes(0)
    assert.equal(await host.approve(start, live), true)
    assert.equal(host.reviewConsent!(start)?.share, true)
    assert.equal(await host.approve(local, live), true)
    const ordinary = { ...start, changes: true, prompt: { intent: 'review-meeting', offset: 43 } as const }
    assert.equal(await copilot.approve(ordinary, live), true)
    assert.equal(copilot.reviewConsent!(ordinary)?.share, true)
    const active = copilot.reviewConsent!(ordinary)!
    await h.requestSettings('desktop-settings:clear-meeting-permissions')
    assert.equal(active.current(), true)
    assert.equal(host.reviewConsent!(local)?.share, true)
    assert.equal(host.reviewConsent!({ ...local, text: 'Other' }), undefined)
    assert.equal(await tree.approve(local, live), true)
    assert.equal(tree.reviewConsent!(local)?.share, true)
    worktrees = []
    await assert.rejects(tree.changes(undefined, local.localReview), /worktree/)
    revision = { repository: repository + 'Other', head }
    assert.equal(await host.approve(local, live), true, 'local approval is independent of Windows and the origin')
    assert.equal(await host.approve({ ...start, requireCode: true }, live), true, 'ordinary reviews pin Linux HEAD independently of origin')
    assert.equal(await host.approve(start, live), true)
    assert.equal(host.reviewConsent!(start)?.share, true)
    assert.equal(prompts.length, 0)
    assert.equal(await h.reviewerTrust('once', true), 1)
    assert.equal(await h.reviewerTrust('once', false), 0)
    await assert.rejects(h.reviewerTrust('peek', true), /one-time/)
  })
})
