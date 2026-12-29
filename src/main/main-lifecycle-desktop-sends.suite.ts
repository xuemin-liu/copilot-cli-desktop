import assert from 'node:assert/strict'
import { shardedTest as test } from './fixtures/sharded-test.js'
import {
  createWorkspaceProfile,
  DEFAULT_DESKTOP_CONFIG,
} from './desktop-config.js'
import { EMPTY_COPILOT_CAPABILITIES } from './copilot-command.js'
import { fixture } from './main-lifecycle.harness.suite.js'
import {
  passTime,
  pause,
  waitFor,
} from './main-lifecycle.helpers.suite.js'

for (const action of ['empty Enter', 'double Enter', 'cancelled /resume', 'double Esc', '/usage', 'cleared command', 'erased draft', 'retained draft',
  'manual quick', 'manual quick approval words', 'manual quick approval menu',
  'manual slow', 'manual abort', 'manual double', 'manual double sampled', 'manual caret', 'manual recalled', 'manual read gap',
  'manual double caret', 'manual double recall', 'manual double skill', 'manual triple',
  'manual double completed skill', 'manual double polled skill', 'manual double cleared edit', 'completed usage', 'unknown control',
  'manual double repeat caret', 'manual double repeat recalled', 'manual double repeat polled',
  'queued draft hints', 'queued transcript hints', 'answer cursor queue',
  'manual after shell approval', 'manual after shell key', 'unlisted approval', 'unlisted keep going',
  'queued after key approval', 'queued after enter approval', 'panel transcript recall', 'panel transcript idle',
  'answer boxed choice', 'answer boxed twice', 'answer boxed number', 'answer boxed typed', 'manual after two shells',
  'answer boxed numbers', 'answer boxed down number', 'answer boxed down cancel', 'answer boxed other',
  'erased unknown draft', 'unrelated echo', 'partial echo', 'collapsed echo', 'probe timeout', 'echo changed during probe',
  'delivery suffix', 'delivery suffix takeover', 'delivery tall', 'delivery lost paste', 'delivery lost Enter', 'delivery erased insertion',
  'delivery filename', 'delivery filename takeover', 'delivery joined', 'delivery multiline', 'delivery newline',
  'delivery approval words', 'delivery approval menu', 'delivery missing interaction',
  'delivery loop choice', 'delivery loop navigation', 'delivery loop interrupt', 'delivery loop manual',
  'delivery capped', 'delivery capped filename', 'delivery below cap',
  'delivery approval takeover', 'queued approval words', 'idle approval words',
  'queued approval words immediate', 'queued approval words synchronized',
  'queued recall immediate', 'queued recall synchronized', 'queued recall settled',
  'delivery quoted reply retained', 'delivery quoted reply ambiguous', 'delivery quoted reply unbadged',
  'delivery quoted wrapped retained', 'delivery quoted question retained', 'delivery quoted earlier retained',
  'delivery quoted interrupt retained', 'delivery quoted elapsed retained', 'delivery quoted progress',
  'delivery skill picker',
  'delivery wait after Enter', 'delivery wait after busy',
  'delivery combining accent',
  'delivery quoted reply', 'delivery quoted reply typing', 'delivery quoted reply still working', 'delivery visible approval',
  'delivery split ID takeover', 'delivery split filename', 'delivery short marker takeover', 'delivery unsized marker',
  'answer boxed other number', 'answer boxed multiline', 'answer unknown layout', 'answer unknown keep going',
  'answer before poll', 'answer read gap', 'answer two steps', '/rename New name', '/changelog', '/undo', '/login', '/statusline',
  'answer choice', 'answer typed', 'answer then queue', 'queued while working', 'first quick', 'first abort', 'first missing',
  '/compact', '/mcp', '/diff', '/session',
  'manual after command', 'manual skill', 'manual after autocomplete', 'manual after picker', 'manual after shell', 'manual after dropped prompt',
  'skill after command', 'project skill',
  'model selected', 'model sub-menu', 'model navigation', 'open picker', 'stale echo', 'changed recipient', '/clear', '/new']) {
  test('WSL desktop sends use the real terminal tracker after ' + action, async () => fixture(async h => {
    const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
    h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
    h.createTestWindow()
    h.stubWsl(() => { throw new Error('Must not launch Linux') }, path => path)
    const tab = await h.createWslCopilot(project.id)
    const spawn = h.spawns.at(-1)!
    const first = action.startsWith('first ')
    let userMessages = first ? 0 : 1
    let idle = true
    const { WslPromptRelay } = await import('./wsl-desktop-send.js')
    let unavailable = false
    let delayProbe = false, releaseProbe: (() => void) | undefined
    let interrupted = false
    const control = h.simulateLinuxPrompt(tab, async () => {
      if (delayProbe) await new Promise<void>(resolve => { releaseProbe = resolve })
      if (unavailable) throw new Error('Temporary read gap')
      return { identity: '1'.repeat(64), offset: 12, userMessages, version: null, mode: null,
        ...(interrupted ? { interrupted: true as const } : {}),
        ...((action.startsWith('manual after ') || action.startsWith('manual double repeat')) && userMessages === 2 ? { manualMatch: true as const } : {}),
        idle, end: null, tool: false, done: false, takeover: false, recorded: interrupted }
    }, true, first || action.endsWith('read gap') || action === 'probe timeout' || action.includes('approval words')
      || action.startsWith('queued recall') || action.startsWith('delivery wait')
      || action.startsWith('delivery quoted') || action === 'delivery visible approval' || action === 'manual quick approval menu' ? WslPromptRelay : undefined)
    const frame = (text = '', footer = 'Interactive · Manual Approval · / commands') =>
      spawn.emitData('\x1b[?2004h\x1b[2J\x1b[H────────\r\n❯ ' + text + '\r\n────────\r\n' + footer)
    const write = (data: string) => h.request('desktop:write-tab', tab, data)
    const pasted = () => spawn.written.filter(chunk => chunk.includes('Copilot CLI Desktop'))
    frame()
    if (first) {
      assert.equal(control.recipient, null)
      await write('first question\r')
      if (action === 'first abort') await write('\x1b')
      if (action !== 'first missing') userMessages++
      frame()
    }
    h.desktopSendTick()
    await pause(250)
    const schedule = (text: string) => h.request('desktop:schedule-create', tab, { recipient: control.recipient, text, kind: 'once', at: Date.now() })
    const longText = 'Do not run the release job until all of the following checks have completed and the person has confirmed.'
    if (action === 'delivery skill picker') {
      await h.request('desktop:keep-going-set', tab, true, { recipient: control.recipient })
      const insert = (confirmed: boolean) => h.request<{ ok: boolean; overridable?: boolean }>('desktop:insert-skill', tab, 'review-pr', confirmed)
      const reason = async () => (await h.request('desktop:get-state')).keepGoing![0]!.stopReason
      const before = spawn.written.length
      assert.equal((await insert(false)).overridable, true)
      assert.equal(await reason(), null)
      assert.equal(spawn.written.length, before)
      assert.equal((await insert(true)).ok, true)
      assert.deepEqual(spawn.written.slice(before), ['\x1b[200~/review-pr \x1b[201~'])
      assert.equal(await reason(), 'person-typed')
      return
    }
    if (action.startsWith('delivery wait')) {
      const due = async () => (await h.request('desktop:get-state')).keepGoing![0]!.dueAt
      const tick = async () => { h.desktopSendTick(); await pause(100) }
      if (action.endsWith('Enter')) await write('original question\r')
      await h.request('desktop:keep-going-set', tab, true, { recipient: control.recipient, delaySeconds: 20 })
      await tick()
      if (action.endsWith('Enter')) assert.equal(await due(), null, 'a missing receipt cannot start the timer')
      else assert.ok((await due())! > Date.now() + 15_000)
      idle = false
      userMessages++
      frame('', '● Working esc esc edit prompt')
      await pause(200)
      await tick()
      assert.equal(await due(), null, 'busy Linux turns reset any earlier countdown')
      idle = true
      frame()
      await pause(250)
      const completed = Date.now()
      await tick()
      assert.ok((await due())! >= completed + 20_000)
      assert.deepEqual(pasted(), [])
      return
    }
    if (action.startsWith('delivery quoted') || action === 'delivery visible approval') {
      idle = false
      frame('', '● Working esc esc edit prompt')
      h.desktopSendTick()
      await pause(250)
      const typing = action.endsWith('typing')
      if (typing) await h.request('desktop:keep-going-set', tab, true, { recipient: control.recipient })
      else await schedule('Check CI')
      idle = !action.endsWith('still working')
      // A CSI immediately before the question can hide the raw word boundary.
      const examples: Record<string, string> = {
        'delivery quoted reply ambiguous': ' Do you want to continue?',
        'delivery quoted reply unbadged': 'Do you want to continue?',
        'delivery quoted wrapped retained': 'The label says Do you want to continue in the docs,\r\nand opens settings.',
        'delivery quoted question retained': 'The dialog now says "Do you want to continue?" and has two buttons.',
        'delivery quoted earlier retained': 'Does the release policy allow a merge today?\r\nYes, it does.',
        'delivery quoted interrupt retained': 'The guide says to press Esc to interrupt the command.',
        'delivery quoted elapsed retained': 'CI completed (21s · 41 checks).',
        'delivery quoted progress': '● Working (21s · esc to interrupt)',
      }
      const quote = examples[action] ?? 'The label says Do you want to continue in the docs.'
      const quoted = (text = '') => spawn.emitData('\x1b[2J\x1b[H' + quote + '\r\n────────\r\n❯ ' + text + '\r\n────────\r\nInteractive · Manual Approval · / commands')
      quoted()
      const state = async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === tab)
      const expected = /unbadged|interrupt retained|elapsed retained|progress/.test(action) ? 'running' : 'approval-needed'
      await waitFor(state, t => t?.status === expected && t.screenActivity === 'idle', 'completed reply with approval wording')
      if (action === 'delivery visible approval') spawn.emitData('\x1b[2J\x1b[HAllow this command?\r\n❯ 1. Yes\r\n2. No')
      else if (!action.endsWith('retained') && !examples[action]) frame()
      if (typing) {
        await pause(200)
        assert.equal((await state())?.status, 'approval-needed')
        await write('x')
        assert.equal((await h.request('desktop:get-state')).keepGoing![0]!.stopReason, 'person-typed')
        return
      }
      await passTime(2150)
      for (let i = 0; i < 3; i++) { h.desktopSendTick(); await pause(80) }
      if (action !== 'delivery quoted reply' && !action.endsWith('retained')) {
        assert.deepEqual(pasted(), [])
        assert.deepEqual((await h.request('desktop:get-state')).workflowDeliveries, [])
        assert.equal((await state())?.status, expected)
        return
      }
      assert.equal((await state())?.status, 'running')
      assert.equal(pasted().length, 1)
      const inputs = spawn.written.length
      spawn.emitData('\x1b[?25l')
      const echo = pasted()[0]!.slice(6, -6).replace(/\n/g, '\r\n  ')
      if (action.endsWith('retained')) quoted(echo)
      else frame(echo)
      await waitFor(() => spawn.written.slice(inputs), keys => keys.includes('\r'), 'submission after stale badge clears')
      return
    }
    if (action.startsWith('delivery loop')) {
      await h.request('desktop:keep-going-set', tab, true, { recipient: control.recipient })
      if (action !== 'delivery loop manual') {
        spawn.emitData('\x1b[2J\x1b[HAllow this command?\r\n❯ 1. Yes\r\n2. No')
        await waitFor(async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === tab)?.screenActivity,
          value => value === 'approval-needed', 'visible approval menu')
      }
      if (action.endsWith('navigation')) { await write('\x1b[B'); await write('\r') }
      else await write(action.endsWith('interrupt') ? '\x03' : '1')
      const loop = (await h.request('desktop:get-state')).keepGoing![0]!
      assert.equal(loop.state === 'stopped', action.endsWith('interrupt') || action.endsWith('manual'))
      return
    }
    if (!action.endsWith('keep going')) await schedule(action === 'delivery combining accent' ? 'Check cafe\u0301' :
      action.startsWith('delivery suffix') ? longText :
      action.startsWith('delivery filename') || action.startsWith('delivery split') ? 'Check the file "release notes.md"' :
      action.includes('marker') || action === 'collapsed echo' ? Array.from({ length: 20 }, (_, i) => 'Item ' + i).join('\n') :
      action.startsWith('delivery approval') ? 'Find the string Do you want to continue in the docs' :
      ['delivery capped', 'delivery capped filename', 'delivery below cap'].includes(action)
        ? 'Check each test report. '.repeat(60) + 'Read "release notes.md".' :
      action === 'delivery tall' ? 'Check each test report. '.repeat(48).trim() : 'Check CI')
    if (action === 'manual read gap') {
      unavailable = true
      h.desktopSendTick()
      await pause(60)
      unavailable = false
    }
    if (action === 'manual after command') { await write('/usage'); await write('\r'); frame() }
    if (action === 'manual after autocomplete') { await write('/usa'); await write('\t'); await write('\r'); frame() }
    if (action === 'completed usage') {
      await write('/usa'); await write('\t'); frame('/usage'); await pause(200)
    }
    if (action === 'unknown control') await write('/unknown-control')
    const hintFrame = (draft = '') => spawn.emitData('\x1b[2J\x1b[HThe help should say Enter to select · Esc to cancel\r\n────────\r\n❯ ' + draft + '\r\n────────\r\nInteractive · Manual Approval · / commands')
    if (action.startsWith('panel transcript')) {
      await write('/usage\r')
      hintFrame()
      await pause(200)
      if (action === 'panel transcript recall') {
        await write('\x1b[A')
        hintFrame('recalled question')
        await pause(200)
      }
    }
    if (action.startsWith('unlisted ')) { await write('/unlisted\r'); frame(); await write('real prompt') }
    if (action === 'manual after picker') { await write('/model\r'); await write('opus\r'); frame() }
    if (action.startsWith('manual after shell')) { await write('!ls\r'); frame() }
    if (action === 'manual after two shells') { await write('!ls\r'); frame(); await write('!pwd\r'); frame() }
    if (action === 'manual after dropped prompt') { await write('queued\r'); await write('\x1b'); frame() }
    if (action === 'skill after command') {
      await write('/usage\r')
      frame()
      await pause(250)
      await write('/review-pr 5')
    }
    if (action === 'project skill') await write('/my-project-skill 5')
    if (action.startsWith('answer ') || action.startsWith('queued ')) {
      await write('original question\r')
      userMessages++
      idle = false
      frame('', '● Working esc esc edit prompt')
      unavailable = action === 'answer read gap'
      if (action !== 'answer before poll') h.desktopSendTick()
      await pause(300)
      if (action.endsWith(' approval') && action.startsWith('queued ')) {
        const screen = async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === tab)?.screenActivity
        spawn.emitData('\x1b[2J\x1b[HAllow this command?\r\n❯ 1. Yes\r\n2. No')
        await waitFor(screen, value => value === 'approval-needed', 'approval before queued question')
        await write(action === 'queued after key approval' ? '1' : '\r')
        frame('', '● Working esc esc edit prompt')
        await waitFor(screen, value => value === 'working', 'return to the ordinary composer')
        await write('queued question')
      } else if (action.startsWith('answer unknown ')) {
        spawn.emitData('\x1b[2J\x1b[HUnknown dialog')
        await pause(200)
        await write('answer')
        await write('\x13')
      } else if (action.startsWith('answer boxed ')) {
        const other = action.startsWith('answer boxed other')
        const typed = action === 'answer boxed typed' || action === 'answer boxed multiline'
        const dialog = async (question: string, editor = typed) => {
          const instructions = (other ? '↑/↓ to select · ' : '') + 'enter to add new line · ctrl+enter to submit · ctrl+s to submit (fallback) · ctrl+g to edit in editor · esc to cancel'
          const lines = ['Question', '─'.repeat(74), question, ...(editor
            ? ['❯', ...instructions.match(/.{1,74}(?:\s|$)/g)!.map(line => line.trim())]
            : ['❯ 1. Yes', '  2. No', '  3. Other (type your answer)', '↑/↓ to select · enter to confirm · esc to cancel'])]
          spawn.emitData('\x1b[2J\x1b[H' + ['╭' + '─'.repeat(76) + '╮',
            ...lines.map(line => '│ ' + line.padEnd(74) + ' │'), '╰' + '─'.repeat(76) + '╯'].join('\r\n'))
          await pause(200)
        }
        await dialog('Check the build?')
        if (action === 'answer boxed twice' || action === 'answer boxed numbers') {
          if (action === 'answer boxed numbers') await write('2')
          else { await write('\x1b[B'); await write('\r') }
          await dialog('Check the tests?')
        }
        if (other) {
          await write(action.endsWith('number') ? '3' : '\x1b[A')
          await dialog('Check the build?', true)
        }
        if (typed || other) {
          await write('my answer')
          if (action.endsWith('multiline')) { await write('\n'); await write('second line') }
          await write('\x13')
        } else {
          if (action.includes('down')) await write('\x1b[B')
          if (action.endsWith('cancel')) await write('\x1b')
          else if (action.includes('number')) await write('2')
          else { await write('\x1b[B'); await write('\r') }
        }
      } else if (action.startsWith('answer ')) {
        frame('', 'Enter to select · Esc to cancel')
        await pause(200)
        await write(action === 'answer choice' ? '\x1b[B' : 'my answer')
      } else if (action.startsWith('queued recall')) {
        spawn.emitData('\x1b[2J\x1b[HThe label says Do you want to continue in the docs.\r\n────────\r\n❯ \r\n────────\r\n● Working esc esc edit prompt')
        await pause(200)
        await write('\x1b[A')
        if (action.endsWith('synchronized')) spawn.emitData('\x1b[?2026h')
        frame('recalled question', '● Working esc esc edit prompt')
        if (!action.endsWith('immediate')) await pause(action.endsWith('synchronized') ? 35 : 200)
      } else if (action.startsWith('queued approval words')) {
        const text = 'Find the string Do you want to continue in the docs'
        await write(text)
        if (action.endsWith('synchronized')) spawn.emitData('\x1b[?2026h')
        frame(text, '● Working esc esc edit prompt')
        if (!action.endsWith('immediate')) await pause(action.endsWith('synchronized') ? 35 : 200)
      } else if (action === 'queued draft hints' || action === 'queued transcript hints') {
        const text = action === 'queued draft hints' ? 'Show Enter to select in the UI' : 'queued question'
        await write(text)
        const above = action === 'queued transcript hints' ? 'Enter to select · Esc to cancel\r\n' : ''
        spawn.emitData('\x1b[2J\x1b[H' + above + '────────\r\n❯ ' + text + '\r\n────────\r\n● Working esc esc edit prompt')
        await pause(200)
      } else await write('queued question')
    }
    if (action === 'idle approval words') {
      const text = 'Find the string Do you want to continue in the docs'
      await write(text)
      frame(text)
      await pause(200)
    }
    if (action === 'manual double completed skill' || action === 'manual double polled skill') {
      await write('/my-pro'); await write('\t'); frame('/my-project-skill'); await pause(200)
    } else if (action === 'manual double skill') await write('/my-project-skill 5')
    else if (action === 'manual skill') await write('/review-pr 5')
    else if (action === 'manual recalled' || action === 'manual double recall' || action === 'manual double repeat recalled') await write('\x1b[A')
    else if (action === 'stale echo' || action.startsWith('manual')) await write('real prompt')
    if (action === 'manual caret' || action === 'manual double caret' || action === 'manual double repeat caret' || action === 'manual double repeat polled') {
      await write('\x1b[D'); await write('\x1b[C')
    }
    if (action.startsWith('/') && !['/usage', '/clear', '/new'].includes(action)) await write(action)
    if (action === '/usage' || (action.endsWith('draft') && action !== 'erased unknown draft') || action === 'cleared command') await write('/usage')
    if (action === '/clear' || action === '/new') await write(action)
    if (action.startsWith('model')) await write('/model')
    if (['cancelled /resume', 'double Esc', 'open picker'].includes(action)) await write('/resume')
    if (!first && !action.startsWith('delivery ') && !['panel transcript idle', 'erased unknown draft'].includes(action) && !/^answer (boxed|unknown) /.test(action)) await write('\r')
    if (action.endsWith('synchronized')) spawn.emitData('\x1b[?2026l')
    if (action === 'answer two steps') {
      frame('Other', 'Enter to confirm · Esc to cancel')
      h.desktopSendTick()
      await pause(200)
      await write('typed answer\r')
    }
    if (action === 'answer then queue') await write('queued question\r')
    if (action === 'answer cursor queue') {
      spawn.emitData('\x1b[?25h')
      await pause(150)
      await write('queued question\r')
    }
    unavailable = false
    idle = true
    if (action === '/diff') await write('\x1b')
    if (action === 'double Enter') await write('\r')
    if (action === 'manual after shell approval' || action === 'manual after shell key' || action.startsWith('unlisted ')) {
      idle = false
      frame('', '● Working esc esc edit prompt')
      await pause(250)
      if (action !== 'unlisted keep going') {
        spawn.emitData('\x1b[2J\x1b[HAllow this command?\r\n❯ 1. Yes\r\n2. No')
        await waitFor(async () => (await h.request('desktop:get-state')).tabs.find(t => t.id === tab)?.screenActivity,
          value => value === 'approval-needed', 'approval before the end of the turn')
        await write(action === 'manual after shell key' ? '1' : '\r')
      }
      if (action.startsWith('unlisted ')) userMessages++
      idle = true
    }
    if (action === 'cleared command') { await write('x'); await write('\x03') }
    if (action.startsWith('manual')) {
      if (action === 'manual double cleared edit') { await write('x'); await write('\x03') }
      if (action === 'manual double polled skill') {
        userMessages++; idle = false; h.desktopSendTick(); await pause(150); idle = true
      }
      if (action.startsWith('manual double repeat')) {
        frame('', '● Working esc esc edit prompt')
        await pause(250)
        await write('\x1b')
        userMessages++
        if (action === 'manual double repeat polled') { h.desktopSendTick(); await pause(150) }
        await write('real prompt\r')
      } else if (action.startsWith('manual double')) await write('second prompt\r')
      if (action === 'manual triple') { await write('second prompt\r'); await write('third prompt\r'); userMessages++ }
      if (action === 'manual abort' || action === 'manual skill') await write('\x1b')
      else if (!action.startsWith('manual after shell ')) frame('', '● Working esc esc edit prompt')
      if (action === 'manual slow' || action.startsWith('manual double ') || action === 'manual triple' || action.startsWith('manual after')) await pause(300)
      if (action !== 'manual double polled skill' && !action.startsWith('manual double repeat')) userMessages++
    }
    if (['cancelled /resume', 'double Esc', 'open picker'].includes(action) || action.startsWith('model')) {
      frame('', 'Enter to select · Esc to cancel')
      await pause(180)
      if (action === 'cancelled /resume' || action === 'double Esc') await write('\x1b')
      if (action === 'double Esc') await write('\x1b')
      if (action.startsWith('model')) await write('\r')
      if (action === 'model sub-menu') await write('\r')
      if (action === 'model navigation') {
        frame('', 'Enter to select · Esc to cancel')
        await pause(180)
        await write('\x1b[B')
        await write('\r')
      }
    }
    if (action === 'changed recipient') control.recipient = 'wsl:' + 'b'.repeat(64)
    if (action === 'manual quick approval words') {
      spawn.emitData('\x1b[2J\x1b[HThe label says Do you want to continue in the docs.\r\n────────\r\n❯ \r\n────────\r\nInteractive · Manual Approval · / commands')
    } else if (action === 'manual quick approval menu') {
      spawn.emitData('\x1b[2J\x1b[HDo you want to allow this command?\r\n❯ 1. Yes\r\n2. No')
    } else if (action !== 'open picker' && action !== 'panel transcript idle') frame()
    if (action === 'delivery erased insertion') {
      await write('a')
      h.insertDesktopText(tab, ' example.txt')
      await write('\x15')
      frame()
    }
    if (action === 'delivery multiline' || action === 'delivery newline') {
      await write('a')
      await write(action === 'delivery multiline' ? '\x1b[200~b\rc\x1b[201~' : '\x1b\r')
      await write('\x7f\x7f\x7f\x7f')
      frame()
    }
    if (action === 'manual quick') await write('\x1b[I') // A focus report is not an edit.
    if (action.endsWith('draft')) {
      await pause(200)
      await write('x')
      frame('x')
      if (action === 'erased draft') {
        await write('\x7f')
        frame()
      } else if (action === 'erased unknown draft') {
        await write('y')
        await write('\x1b[D')
        await write('\x1b[C')
        await write('\x7f\x7f')
        frame()
      }
    }
    await passTime(2150)
    for (let tick = 0; tick < 3; tick++) { h.desktopSendTick(); await pause(60) }
    if (action === 'skill after command' || action === 'project skill') {
      assert.equal(pasted().length, 0, 'an unlogged skill still owns the composer')
      userMessages++
      for (let tick = 0; tick < 3; tick++) { h.desktopSendTick(); await pause(60) }
    }
    if (action.endsWith('keep going')) {
      const enable = (confirmation?: string) => h.request('desktop:keep-going-set', tab, true, { recipient: control.recipient, confirmation })
      await enable()
      h.expireReceiptWait(tab)
      h.desktopSendTick()
      const state = await h.request('desktop:get-state')
      assert.equal(state.keepGoing![0]!.stopReason, 'receipt')
      assert.equal(state.keepGoing![0]!.needsAttention, true)
      await assert.rejects(async () => enable(), /last input/)
      const token = state.desktopSendAvailability![tab]!.confirmation
      assert.ok(token)
      await enable(token)
      h.keepGoingDue(tab)
      h.desktopSendTick()
      await waitFor(pasted, messages => messages.length === 1, 'confirmed restart can nudge again')
      return
    }
    if (['unknown control', 'unlisted approval', 'answer unknown layout', 'erased unknown draft', 'delivery erased insertion',
      'delivery multiline', 'delivery newline'].includes(action)) {
      assert.deepEqual(pasted(), [])
      h.expireReceiptWait(tab)
      h.desktopSendTick()
      const held = (await h.request('desktop:get-state')).schedules![0]!.pending!
      assert.equal(held.hold, 'receipt')
      const confirmation = () => h.request('desktop:schedule-recipient', held.id) as Promise<{ unconfirmed: boolean; token: string }>
      const before = await confirmation()
      assert.equal(before.unconfirmed, true)
      await assert.rejects(async () => h.request('desktop:schedule-occurrence', held.id, 'send-now'), /Confirm/)
      frame()
      await passTime(1700) // Wait for the redrawn prompt to settle before the next delivery tick.
      await assert.rejects(async () => h.request('desktop:schedule-occurrence', held.id, 'send-now-here', before.token), /changed again/)
      assert.deepEqual(pasted(), [])
      await h.request('desktop:schedule-occurrence', held.id, 'send-now-here', (await confirmation()).token)
      await waitFor(pasted, messages => messages.length === 1, 'the person confirmed the last input')
    }
    if (action.startsWith('manual double') || action.startsWith('queued ') || ['idle approval words', 'panel transcript recall', 'manual triple', 'answer then queue', 'answer cursor queue', 'first missing'].includes(action)) {
      assert.deepEqual(pasted(), [], 'the last submission still needs its own receipt')
      userMessages++
      for (let tick = 0; tick < 3; tick++) { h.desktopSendTick(); await pause(60) }
    }
    if (['open picker', 'manual quick approval menu', 'stale echo', 'changed recipient', 'retained draft', '/clear', '/new'].includes(action)) {
      assert.deepEqual(pasted(), [])
      return
    }
    assert.equal(pasted().length, 1)
    const inputs = spawn.written.length
    const echo = pasted()[0]!.slice(6, -6).replace(/\n/g, '\r\n  ')
    if (action === 'delivery combining accent') {
      frame(echo)
      spawn.emitData('\x1b[3;13H\x1b[?25h')
      await waitFor(() => spawn.written.slice(inputs), keys => keys.includes('\r'), 'visible cursor after combining accent')
      assert.deepEqual(spawn.written.slice(inputs), ['\r'])
      return
    }
    delayProbe = action === 'probe timeout' || action === 'echo changed during probe' || action === 'delivery approval takeover'
    spawn.emitData('\x1b[?25l')
    if (action.startsWith('delivery suffix') || action.startsWith('delivery filename') || action === 'delivery joined'
        || action === 'delivery approval menu' || action.startsWith('delivery split') || action.includes('marker')) {
      if (action === 'delivery approval menu') spawn.emitData('\x1b[2J\x1b[HDo you want to allow this command?\r\n❯ 1. Yes\r\n2. No')
      else if (action.startsWith('delivery split ID')) frame(echo.replace('Desktop', 'Desk\r\n  top'))
      else if (action === 'delivery split filename') frame(echo.replace('release notes', 'release\r\n  notes'))
      else if (action.includes('marker')) frame(action.endsWith('takeover') ? '[Paste #1 - 20 lines]' : '[Paste #1]')
      else frame(action === 'delivery joined' ? echo.replace('\r\n  ', ' ') :
        action.startsWith('delivery filename') ? echo.replace('release notes', 'releasenotes') : longText.slice(7))
      if (action.endsWith('takeover')) await write('x')
      await pause(2000)
      assert.deepEqual(spawn.written.slice(inputs), [], 'mismatched prompts and approvals are never submitted or cleared')
      if (action.endsWith('takeover')) assert.equal(await h.request<string>('desktop:unsent-input', tab), 'x')
      return
    }
    if (action.startsWith('delivery lost')) {
      if (action.endsWith('Enter')) {
        frame(echo)
        await waitFor(() => spawn.written.slice(inputs).includes('\r'), Boolean, 'first Enter')
        frame()
        h.expireDesktopSend(tab)
      }
      const uncertain = async () => (await h.request('desktop:get-state')).workflowDeliveries!.find(row => row.state === 'uncertain')
      await waitFor(uncertain, Boolean, 'uncertain handoff')
      await h.request('desktop:delivery-action', (await uncertain())!.id, 'discard')
      frame()
      await schedule('Next prompt')
      await passTime(2150)
      for (let i = 0; i < 3; i++) { h.desktopSendTick(); await pause(80) }
      assert.equal(pasted().length, 1)
      h.expireReceiptWait(tab)
      h.desktopSendTick()
      const held = (await h.request('desktop:get-state')).schedules!.find(row => row.pending?.hold === 'receipt')?.pending
      assert.ok(held)
      const confirmation = await h.request<{ token: string }>('desktop:schedule-recipient', held.id)
      await h.request('desktop:schedule-occurrence', held.id, 'send-now-here', confirmation.token)
      await waitFor(pasted, messages => messages.length === 2, 'the next prompt can proceed after confirmation')
      assert.ok(pasted()[1]!.includes('Next prompt'))
      return
    }
    if (action === 'unrelated echo' || action === 'partial echo') {
      frame(action === 'unrelated echo' ? 'unrelated draft' : echo.split('\r\n')[0]!)
      await pause(1900)
      assert.deepEqual(spawn.written.slice(inputs), [], 'neither submit nor clear an unverified paste')
      return
    }
    if (action.startsWith('delivery capped') || action === 'delivery below cap') {
      const height = Math.max(3, Math.floor((spawn.rows - 4) / 2))
      const rows = [...Array<string>(20).fill('Check each test report. '.repeat(3).trim()), 'Read "release notes.md".']
      assert.ok(rows.length > height)
      const suffix = rows.slice(action === 'delivery below cap' ? 1 - height : -height).join('\r\n  ')
      assert.ok(suffix.includes('release notes.md'))
      frame(action.endsWith('filename') ? suffix.replace('release notes', 'releasenotes') : suffix)
      if (action !== 'delivery capped') {
        await pause(1900)
        assert.deepEqual(spawn.written.slice(inputs), [], 'only an intact height-limited suffix is accepted')
        return
      }
    } else frame(action === 'collapsed echo' ? '[Paste #1 - 21 lines]' : action === 'delivery tall'
      ? [echo.split('\r\n')[0]!, ...Array<string>(16).fill('Check each test report. '.repeat(3).padEnd(75))].join('\r\n  ') : echo)
    if (action === 'delivery missing interaction') {
      await waitFor(() => spawn.written.slice(inputs).includes('\r'), Boolean, 'submitted once')
      userMessages++
      interrupted = true
      frame()
      h.desktopSendTick()
      const handoff = async () => (await h.request('desktop:get-state')).workflowDeliveries!.find(row => row.state === 'uncertain')
      await waitFor(handoff, Boolean, 'turn without an ID is uncertain')
      await h.request('desktop:delivery-action', (await handoff())!.id, 'discard')
      assert.equal((await h.request('desktop:get-state')).schedules![0]!.sent, 1)
      assert.equal(pasted().length, 1)
      return
    }
    if (delayProbe) {
      await waitFor(() => !!releaseProbe, Boolean, 'probe pending after the matching echo')
      await write('my unsaved question')
      if (action === 'delivery approval takeover') {
        delayProbe = false
        releaseProbe!()
        await waitFor(() => spawn.written.at(-1), value => value === 'my unsaved question', 'takeover text replayed')
        assert.deepEqual(spawn.written.slice(inputs), ['\x03', 'my unsaved question'])
        return
      }
      if (action === 'probe timeout') unavailable = true
      else { frame('some other draft'); await pause(200) }
      delayProbe = false
      releaseProbe!()
      await waitFor(() => h.request<string>('desktop:unsent-input', tab), value => value === 'my unsaved question', 'buffered text saved')
      assert.deepEqual(spawn.written.slice(inputs), [], 'no replay or clearing at an unverified prompt')
      return
    }
    await waitFor(() => spawn.written.slice(inputs).filter(key => key === '\r').length, count => count === 1, 'the verified paste is submitted once')
  }))
}

for (const interveningInput of ['none', 'submitted before', 'submitted after', 'erased before', 'erased after', 'buffered manual', 'schedule during countdown']) {
  test('WSL desktop sends after a brief working frame respect intervening input = ' + interveningInput, async () => fixture(async h => {
    const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
    h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
    h.createTestWindow()
    h.stubWsl(() => { throw new Error('Must not launch Linux') }, path => path)
    const tab = await h.createWslCopilot(project.id)
    const spawn = h.spawns.at(-1)!
    const status: import('./wsl-protocol.js').WslPromptStatus = { identity: '1'.repeat(64), offset: 12, version: null, mode: null,
      idle: true, end: null, tool: false, done: false, takeover: false, recorded: false }
    status.userMessages = 1
    const control = h.simulateLinuxPrompt(tab, async () => ({ ...status }), true)
    const frame = (text = '', footer = 'Interactive · Manual Approval · / commands') =>
      '\x1b[?2004h\x1b[2J\x1b[H────────\r\n❯ ' + text + '\r\n────────\r\n' + footer
    const pasted = () => spawn.written.filter(chunk => chunk.includes('Copilot CLI Desktop'))
    const tick = async () => { h.desktopSendTick(); await pause(60) }
    const schedule = (text: string) => h.request('desktop:schedule-create', tab, { recipient: control.recipient, text, kind: 'once', at: Date.now() })
    spawn.emitData(frame())
    await tick()
    await passTime(1650)
    const countdown = interveningInput === 'schedule during countdown'
    const due = async () => (await h.request('desktop:get-state')).keepGoing![0]!.dueAt
    if (countdown) {
      await h.request('desktop:keep-going-set', tab, true, { recipient: control.recipient, delaySeconds: 20 })
      await tick()
      assert.ok((await due())! > Date.now())
    }
    await schedule('First')
    if (!countdown) await schedule('Second')
    await tick()
    await waitFor(pasted, messages => messages.length === 1, 'first paste')
    const echo = () => spawn.emitData('\x1b[?25l' + frame(pasted().at(-1)!.slice(6, -6).replace(/\n/g, '\r\n  ')))
    echo()
    if (interveningInput === 'buffered manual') {
      await h.request('desktop:write-tab', tab, 'hello')
      await h.request('desktop:write-tab', tab, '\r')
      await waitFor(() => spawn.written.includes('\r'), Boolean, 'buffered manual Enter')
      assert.deepEqual(spawn.written.slice(-3), ['\x03', 'hello', '\r'])
      spawn.emitData(frame('', '● Working esc esc edit prompt') + frame())
      await passTime(2150)
      for (let i = 0; i < 3; i++) await tick()
      assert.equal(pasted().length, 1, 'unlogged manual input stays protected')
      status.userMessages = 2
      for (let i = 0; i < 3; i++) await tick()
      assert.equal(pasted().length, 2)
      echo()
      await waitFor(() => spawn.written.filter(key => key === '\r').length, count => count === 2, 'second Enter')
      return
    }
    await waitFor(() => spawn.written.includes('\r'), Boolean, 'first Enter')
    if (countdown) {
      status.userMessages = 2
      status.idle = false
      status.recorded = true
      spawn.emitData(frame('', '● Working esc esc edit prompt'))
      await pause(200)
      await tick()
      assert.equal(await due(), null)
      status.idle = true
      status.end = 'final'
      spawn.emitData(frame())
      await pause(200)
      const finished = Date.now()
      await tick()
      assert.ok((await due())! >= finished + 20_000, 'a scheduled turn starts a fresh full delay')
      assert.equal(pasted().length, 1)
      return
    }
    spawn.emitData(frame('', '● Working esc esc edit prompt') + frame())
    status.userMessages = 2
    status.recorded = true
    status.end = 'final'
    if (interveningInput.endsWith('after')) await tick()
    if (interveningInput.startsWith('submitted')) {
      await h.request('desktop:write-tab', tab, 'manual\r')
      spawn.emitData(frame())
    } else if (interveningInput.startsWith('erased')) {
      await h.request('desktop:write-tab', tab, 'x')
      spawn.emitData(frame('x'))
      await h.request('desktop:write-tab', tab, '\x7f')
      spawn.emitData(frame())
    }
    if (!interveningInput.endsWith('after')) await tick()
    assert.equal((await h.request('desktop:get-state')).schedules!.filter(row => row.state === 'ended').length, 1)
    status.recorded = false
    status.end = null
    await passTime(2150)
    for (let i = 0; i < 3; i++) await tick()
    if (interveningInput.startsWith('submitted')) {
      assert.equal(pasted().length, 1, 'the scheduled receipt cannot also acknowledge the manual Enter')
      status.userMessages = 3
      for (let i = 0; i < 3; i++) await tick()
    }
    assert.equal(pasted().length, 2)
    echo()
    await waitFor(() => spawn.written.filter(key => key === '\r').length, count => count === 2, 'second Enter')
  }))
}

test('WSL desktop sends retry one unanswered check while due and while recorded without losing or duplicating the turn', async () => fixture(async h => {
  const { WslPromptRelay } = await import('./wsl-desktop-send.js')
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.stubWsl(() => { throw new Error('Must not launch Linux') }, path => path)
  const tab = await h.createWslCopilot(project.id)
  const spawn = h.spawns.at(-1)!
  const status: import('./wsl-protocol.js').WslPromptStatus = { identity: '1'.repeat(64), offset: 12, version: null, mode: null,
    idle: true, end: null, tool: false, done: false, takeover: false, recorded: false }
  let rejectNext = false
  const control = h.simulateLinuxPrompt(tab, async () => {
    if (rejectNext) { rejectNext = false; throw new Error('Read timeout') }
    return { ...status }
  }, false, WslPromptRelay)
  const tick = async () => { h.desktopSendTick(); await pause(60) }
  const state = () => h.request('desktop:get-state')
  const pasted = () => spawn.written.filter(chunk => chunk.includes('Copilot CLI Desktop'))
  await tick()
  await h.request('desktop:schedule-create', tab, { recipient: control.recipient, text: 'Check CI', kind: 'once', at: Date.now() })
  rejectNext = true
  await tick()
  assert.equal(rejectNext, false)
  assert.equal(pasted().length, 0)
  await tick()
  assert.equal((await state()).schedules![0]!.pending!.hold, null)
  await tick()
  await waitFor(pasted, messages => messages.length === 1, 'the recovered schedule is pasted')
  control.screen = 'draft'
  await waitFor(() => spawn.written.includes('\r'), Boolean, 'verified Enter')
  status.idle = false
  status.recorded = true
  await tick()
  rejectNext = true
  await tick()
  assert.equal(rejectNext, false)
  assert.equal((await state()).workflowDeliveries!.some(row => row.state === 'uncertain'), false)
  status.idle = true
  status.end = 'final'
  await tick()
  assert.equal((await state()).schedules![0]!.state, 'ended')
  assert.equal(pasted().length, 1)
}))

test('WSL desktop sends recheck the recipient after paste, cancel on manual input and hold when disconnected', async () => fixture(async h => {
  const project = createWorkspaceProfile({ name: 'Ubuntu', guid: '11111111-2222-3333-4444-555555555555', root: '/home/u/repo' }, 'default', 'continue')
  h.configure({ ...structuredClone(DEFAULT_DESKTOP_CONFIG), trayEnabled: false, profiles: [project], activeProfileId: project.id }, EMPTY_COPILOT_CAPABILITIES)
  h.createTestWindow()
  h.stubWsl(() => { throw new Error('Must not launch Linux') }, path => path)
  const tab = await h.createWslCopilot(project.id)
  const spawn = h.spawns.at(-1)!
  let resume: (() => void) | undefined
  let defer = false
  const status: import('./wsl-protocol.js').WslPromptStatus = { identity: '1'.repeat(64), offset: 12, version: null, mode: null,
    userMessages: 0, idle: true, end: null, tool: false, done: false, takeover: false, recorded: false }
  const control = h.simulateLinuxPrompt(tab, async () => {
    if (defer) await new Promise<void>(resolve => { resume = resolve })
    return status
  })
  const state = () => h.request('desktop:get-state')
  h.desktopSendTick()
  await pause(50)
  const { recipient } = control
  assert.equal((await state()).desktopSendAvailability![tab]!.start, null)
  await h.request('desktop:keep-going-set', tab, true, { recipient })
  const pasted = () => spawn.written.filter(chunk => chunk.includes('Copilot CLI Desktop'))
  for (const screen of ['draft', 'approval']) {
    control.screen = screen
    h.keepGoingDue(tab)
    h.desktopSendTick()
    await pause(30)
    assert.equal(pasted().length, 0)
  }
  control.screen = 'empty'
  h.keepGoingDue(tab)
  h.desktopSendTick()
  await waitFor(pasted, messages => messages.length === 1, 'one nudge reaches the WSL terminal')
  control.screen = 'draft'
  defer = true
  await waitFor(() => !!resume, Boolean, 'the second Linux check is pending')
  await h.request('desktop:write-tab', tab, 'x')
  resume!()
  await pause(80)
  assert.equal(spawn.written.includes('\r'), false)
  assert.equal(spawn.written.at(-1), 'x')
  assert.equal((await state()).keepGoing![0]?.state, 'stopped')
  defer = false
  await h.request('desktop:schedule-create', tab, { recipient, text: 'Check CI', kind: 'once', at: Date.now() + 60000 })
  const id = (await state()).schedules![0]!.id
  const edit = await h.request('desktop:schedule-edit', tab, id) as import('./workflow-schedules.js').ScheduleEdit
  await h.request('desktop:schedule-create', tab, { recipient, editId: id, revision: edit.revision, text: 'Check tests', kind: 'once', at: Date.now() })
  control.expired = true
  h.desktopSendTick()
  await pause(30)
  assert.equal(control.expired, false, 'wake triggers fresh verification')
  assert.equal((await state()).schedules![0]!.pending!.hold, null, 'an expired cache alone does not hold an on-time prompt')
  control.connected = false
  h.desktopSendTick()
  const held = (await state()).schedules![0]!.pending!
  assert.equal(held.hold, 'target')
  await assert.rejects(async () => h.request('desktop:schedule-occurrence', held.id, 'send-now'), /Restart/)
  assert.equal(pasted().length, 1)
  control.connected = true
  control.screen = 'empty'
  await h.request('desktop:write-tab', tab, '\x03')
  await h.request('desktop:write-tab', tab, '\x1b[A')
  await h.request('desktop:write-tab', tab, '\r')
  const priorInputs = spawn.written.length
  await passTime(2100) // PromptDraft requires two seconds without input.
  h.desktopSendTick()
  await pause(50)
  assert.equal(pasted().length, 1, 'the recalled prompt is still unacknowledged')
  status.userMessages = 1
  h.desktopSendTick()
  await pause(50)
  await h.request('desktop:schedule-occurrence', held.id, 'send-now')
  h.desktopSendTick()
  await waitFor(pasted, messages => messages.length === 2, 'the edited prompt is sent once')
  assert.match(pasted()[1]!, /Check tests/)
  control.screen = 'draft'
  await waitFor(() => spawn.written.slice(priorInputs).includes('\r'), Boolean, 'verified enter')
  status.recorded = true
  status.idle = false
  h.desktopSendTick()
  await pause(30)
  h.expireDesktopSend(tab)
  assert.equal((await state()).schedules![0]!.sent, 1)
  control.partial = true
  h.desktopSendTick()
  await pause(30)
  assert.equal((await state()).workflowDeliveries!.some(row => row.state === 'uncertain'), false)
  control.partial = false
  status.idle = true
  status.end = 'final'
  h.desktopSendTick()
  await pause(30)
  assert.equal((await state()).schedules![0]!.state, 'ended')
  assert.equal(pasted().length, 2)
}))
