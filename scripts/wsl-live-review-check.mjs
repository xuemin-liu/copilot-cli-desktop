// Opt in after building on Windows. This uses the distribution's signed-in
// Copilot and starts two billable reviews. Only a generated project is shared.
// node scripts/wsl-live-review-check.mjs Rocky10 [--past-eleven]
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { GuestMailbox, guestDeliveryText, handleGuestRequest } from '../dist/src/main/meeting-guests.js'
import { MeetingHub, realMeetingTimers } from '../dist/src/main/meeting.js'
import { roundPaths } from '../dist/src/main/meeting-messages.js'
import { MeetingReviewerRegistry } from '../dist/src/main/meeting-reviewers.js'
import { WslClient } from '../dist/src/main/wsl-client.js'
import { LinuxReview, driveLinuxReviewer } from '../dist/src/main/wsl-local-review.js'
import { listWslDistributions, wslLaunch } from '../dist/src/main/wsl-process.js'
import { WslToolSelection } from '../dist/src/main/wsl-tool-settings.js'

const [name, option] = process.argv.slice(2)
assert.ok(process.platform === 'win32' && name && process.argv.length <= 4 && (!option || option === '--past-eleven'))
const distro = (await listWslDistributions()).find(d => d.name === name)
assert.ok(distro, 'Specify a registered WSL distribution')
const models = ['claude-opus-5.5', 'gemini-4-neon']
const roundTimeoutMinutes = 20
const delaySeconds = option ? 675 : 0
const log = message => console.log(new Date().toISOString(), message)

function linux(root, program, args, input) {
  const { file, args: argv, cwd, env } = wslLaunch({ ...distro, root }, program, args)
  return execFileSync(file, argv, { cwd, env, input, encoding: 'utf8', timeout: 30_000, windowsHide: true }).trim()
}

const temp = linux('/', 'mktemp', ['-d', '/tmp/live-review-XXXXXX'])
assert.match(temp, /^\/tmp\/live-review-[A-Za-z0-9]{6}$/)
const target = { ...distro, root: temp + '/repo' }
// No saved trust or changes to Desktop settings. Only this fresh repository.
const trust = { isTrusted: path => path === target.root }
const project = new WslClient('1234567890abcdef', target, { trust })
const clients = []
const controller = new AbortController()
const runs = []
let release
try {
  for (const file of ['local-review.mjs', 'local-review-snapshot.mjs']) {
    linux(temp, 'node', ['-e', "require('fs').writeFileSync(process.argv[1], require('fs').readFileSync(0))", file],
      readFileSync(new URL('../resources/pr-workflows/' + file, import.meta.url)))
  }
  // The optional delay happens inside a single worker invocation, before exec.
  // Never change the CLI's stdin, stdout, exit code or model response.
  linux(temp, 'sh', ['-eu', '-s'], `
    mkdir bin repo
    cat > bin/copilot <<'SH'
#!/bin/sh
PATH="$HOME/.local/bin:/usr/local/bin:/usr/bin:/bin"
case " $* " in *" --model gemini-4-neon "*) sleep ${delaySeconds} ;; esac
exec copilot "$@"
SH
    chmod 700 bin/copilot
    cd repo
    export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null
    git init -q --template=
    echo 'export const allowed = n => n <= 100' > cap.js
    git add cap.js
    git -c user.name=Test -c user.email=test@example.com commit -qm initial
    echo 'export const allowed = n => n < 100' > cap.js
    git add cap.js
    test -z "$(git remote)"
  `)
  const snapshot = () => JSON.parse(linux(target.root, 'node', ['../local-review.mjs', 'snapshot'])).snapshot
  const local = { snapshot: snapshot(), untracked: [] }
  const read = local => project.call({ op: 'local-pin', local })
  const pin = await read(local)
  // Like a real host session, hold the project connection between pin checks.
  release = project.retainSession(() => {})
  const changes = await project.call({ op: 'meeting-changes', localReview: local })
  const review = new LinuxReview(pin, local, () => !controller.signal.aborted, read)
  await review.validate(local, changes)
  const files = new Map()
  const box = new GuestMailbox(realMeetingTimers, () => {},
    (guest, item) => guestDeliveryText(guest, item, hub.folderOf(item.meetingId), 'guests'))
  const hub = new MeetingHub(() => 'meetings', {
    deliver: (id, item) => { if (item.kind !== 'add-dir') box.enqueue(id, { ...item, roundTimeoutMinutes }) },
    cancel: (meetingId, id) => box.cancel(meetingId, id),
    write: (_id, path, text) => files.set(path, text),
    changed() {}, notify() {}, sessionIdOf: id => id,
  }, () => ({ roundTimeoutMinutes, maxRounds: 1 }), realMeetingTimers, () => 'TEST')
  const host = box.invite('', 'Host', null, { kind: 'host', wsl: true }).seat
  review.host = host
  box.localReview.attach(host, local.snapshot)
  const { id } = hub.start({ tabId: host.id, title: host.name, folder: null }, {
    topic: 'Boundary check', changes,
    post: 'The maximum allowed value is inclusive. Review the staged change. Cite the file and the boundary value. Be concise.',
  })
  box.started(host, id)
  assert.ok(hub.hold(id))
  const registry = new MeetingReviewerRegistry()
  const group = registry.create({ meetingId: id, hostTabId: host.id, projectPath: target.root, profileId: project.profileId,
    allowAll: false, reviewers: models.map(model => ({ id: model, label: model, name: model,
      cli: 'copilot', launch: { model, reasoningEffort: 'high' }, permissionPreset: 'read-only' })) })
  group.commit = pin.head
  group.linuxReview = review
  group.stage = 'starting'
  const answers = new Map()
  const deps = {
    ready: () => true,
    isOpen: id => hub.isOpen(id),
    waitingOn: () => null,
    reviewRound: () => ({ group, view: hub.views()[0] }),
    material: async (id, name, round) => files.get(roundPaths(hub.folderOf(id), round)[name]) ?? null,
    turnCompleted: (seat, item, reply) => hub.turnCompleted(seat.id, item, reply),
  }
  const cli = linux('/', 'copilot', ['--version']).split('\n')[0]
  log(JSON.stringify({ name, cli, roundTimeoutMinutes, delaySeconds, snapshot: local.snapshot }))
  for (const seat of group.seats.values()) {
    const client = new WslClient('reviewer', target, { trust, toolSelection: new WslToolSelection(delaySeconds ? [temp + '/bin'] : []) })
    const entry = { client }
    clients.push(entry)
    const reviewer = { id: seat.id, cli: seat.cli, model: seat.id, reasoningEffort: 'high' }
    entry.path = await client.call({ op: 'reviewer-open', reviewer, pin, local })
    const guest = box.invite(id, seat.name, null, { managed: true, granted: true, wsl: true }).seat
    seat.guestSeatId = guest.id
    hub.join({ tabId: guest.id, title: seat.name, folder: null }, id)
    box.joined(guest)
    assert.ok(registry.seatJoined(guest.id))
    runs.push(driveLinuxReviewer(box, deps, guest, review, controller.signal, () => true, async (turn, minutes) => {
      const start = performance.now()
      assert.equal(minutes, roundTimeoutMinutes)
      log(seat.id + ' high effort started')
      const reply = await client.call({ op: 'reviewer-turn', turn, roundTimeoutMinutes: minutes })
      const seconds = (performance.now() - start) / 1000
      log(seat.id + ' replied after ' + seconds.toFixed(2) + ' s, ' + reply.length + ' chars')
      if (seat.id === 'gemini-4-neon') assert.ok(seconds >= delaySeconds)
      assert.match(reply, /cap\.js/)
      assert.match(reply, /\b100\b/)
      assert.doesNotMatch(reply, /END-[a-f0-9-]{36}/)
      answers.set(seat.id, reply)
      return reply
    }))
  }
  group.stage = 'active'
  hub.release(id)
  await Promise.race([...runs, box.wait(host.id, (roundTimeoutMinutes + 2) * 60_000, controller.signal)])
  const digest = await handleGuestRequest(box, deps, host, 'next', { wait: 1 }, controller.signal)
  assert.ok(digest.ok && box.given(host.id)?.kind === 'digest')
  assert.match(digest.message, /2 of 2 reviewers replied/)
  assert.doesNotMatch(digest.message, /Unavailable reviewers:/)
  const replies = await deps.material(id, 'replies', 1)
  for (const model of models) {
    assert.ok(answers.has(model) && replies.includes(answers.get(model)))
  }
  log('Host next received 2 of 2 reviews and both full answers matched the replies document')
  box.localReview.page(host, 1, changes, 0, changes.length)
  const result = box.localReview.verify(box, host, { group, view: hub.views()[0] }, 1, changes, local.snapshot)
  log(result.message)
  assert.ok(result.ok && JSON.parse(result.message).complete)
  assert.equal(snapshot(), local.snapshot)
  hub.end(host.id)
} finally {
  controller.abort()
  release?.()
  project.close()
  const closed = await Promise.allSettled(clients.map(async ({ client, path }) => {
    try {
      await client.call({ op: 'reviewer-close' })
      if (path) linux('/', '/usr/bin/test', ['!', '-e', path])
    } finally { client.close() }
  }))
  await Promise.allSettled(runs)
  linux('/', 'node', ['-e', "require('fs').rmSync(process.argv[1], {recursive:true})", temp])
  for (const item of closed) if (item.status === 'rejected') throw item.reason
  log('Cleaned up private checkouts and fixture')
}
log('PASS: both live replies reached the host and covered the same snapshot')
