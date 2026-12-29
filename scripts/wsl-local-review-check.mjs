// node scripts/wsl-workspace-check.mjs Rocky10 --local-review
// Serialized into the Linux loopback server. Real Copilot runs the host and both
// reviewers. Only the model is scripted, with no credentials or external calls.
export function localReviewProvider() {
  // Run through the host's shell tool so the normal session binding, intent and
  // snapshot checks apply. All scratch files stay outside the Git fixture.
  function host() {
    const assert = require('node:assert/strict')
    const { execFileSync } = require('node:child_process')
    const { writeFileSync } = require('node:fs')
    const home = process.env.COPILOT_HOME
    const run = (command, ...args) => execFileSync(command, args, { encoding: 'utf8' }).trimEnd()
    const helper = (...args) => run('sh', process.env.COPILOT_DESKTOP_MEETING_HELPER, ...args)
    const untracked = ['selected.txt']
    const capture = () => JSON.parse(run(process.execPath, process.env.COPILOT_DESKTOP_PR_TOOLS + '/local-review.mjs', 'snapshot', ...untracked)).snapshot
    const next = () => {
      for (let i = 0; i < 4; i++) {
        const reply = helper('next')
        if (!reply.startsWith('Nothing yet.')) return reply
      }
      assert.fail('Missing host delivery')
    }
    assert.equal(run('git', 'remote'), '')
    const snapshot = capture()
    const file = home + '/descriptor.json'
    writeFileSync(file, JSON.stringify({ snapshot, untracked }))
    for (let i = 0; ; i++) {
      try {
        helper('start', '-Reviewers', '-RequireCode', '-Topic', 'wsl-local-review-check', '-File', home + '/wsl-opening', '-LocalReview', file)
        break
      } catch (error) {
        if (i >= 3 || !error.stderr.includes('Repeat the same command to finish')) throw error
      }
    }
    assert.ok(next().includes('Verified snapshot ' + snapshot), 'Host did not receive the reviewers’ digest')
    const changes = (...args) => helper('show', '-Name', 'changes', '-Round', '1', ...args)
    let page = changes()
    while (!page.endsWith('\n[end]')) {
      const offset = /-Offset (\d+)\]$/.exec(page)?.[1]
      assert.ok(offset)
      page = changes('-Offset', offset)
    }
    const receipt = JSON.parse(changes('-VerifySnapshot', snapshot))
    assert.equal(receipt.complete, true)
    assert.equal(receipt.reviewers.length, 2)
    helper('propose-close', '-File', home + '/wsl-agreed')
    assert.match(next(), /agreed/i)
    assert.equal(capture(), snapshot)
    writeFileSync(home + '/wsl-local.json', JSON.stringify(receipt))
    console.log('Both reviewers verified ' + snapshot)
  }

  const used = new Set()
  const model = createCheckModelServer({ reply(request) {
    const messages = request.messages ?? []
    const user = messages.findLastIndex(m => m.role === 'user')
    if (user < 0) return
    const tool = messages.slice(user + 1).find(m => m.role === 'tool')
    if (tool) {
      if (JSON.stringify(tool.content).includes('Both reviewers verified ')) {
        return { role: 'assistant', content: 'Both reviewers verified the full snapshot and voted to close. The original changes are intact.' }
      }
      return
    }
    const content = messages[user].content
    const text = Array.isArray(content) ? content.map(c => c.text).join('') : content
    if (text.includes('wsl-local-review-check') && request.tools?.some(t => t.function?.name === 'bash')) {
      const command = "node --input-type=commonjs <<'HOST'\n(" + host.toString() + ')()\nHOST'
      return { role: 'assistant', content: null, tool_calls: [{ id: 'local-check', type: 'function',
        function: { name: 'bash', arguments: JSON.stringify({ command, mode: 'sync', initial_wait: 120, description: 'Check the disposable local review' }) } }] }
    }
    // Copy the same labelled line that live reviewers return.
    const match = /\n(\{.*\})\n(Receipt: END-[\da-f-]{36})\s*$/.exec(text)
    if (!match || used.has(match[2])) return
    const turn = JSON.parse(match[1])
    const { changes, snapshot } = turn
    const hash = process.getBuiltinModule('node:crypto').createHash('sha256')
    if (!changes.startsWith('# Desktop local review v1 ' + snapshot + '\n')
        || hash.update(changes.slice(changes.indexOf('\n') + 1)).digest('hex') !== snapshot
        || Buffer.byteLength(changes) < 183_000 || !changes.includes('Staged 世界') || !changes.includes('Patch for review')
        || !changes.includes('Selected 世界') || changes.includes('outside.txt')) return
    used.add(match[2])
    const answer = turn.kind === 'vote' ? 'AGREE' : 'Verified snapshot ' + snapshot
    return { role: 'assistant', content: answer + '\n' + match[2] }
  } })
  model.listen(0, '127.0.0.1', () => console.log(model.address().port))
  process.stdin.resume().once('end', () => { model.closeAllConnections(); model.close() })
}
