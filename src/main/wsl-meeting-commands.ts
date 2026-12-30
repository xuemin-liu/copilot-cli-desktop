// Runs in the per-launch Linux relay. Never send a filename to the Desktop command handler.
import { validateReviewerOverrides } from './reviewer-settings.js'
import { validVerification, validWslLocalReview } from './wsl-local-review.js'
import { realpath, statfs } from 'node:fs/promises'
import { resolve, sep } from 'node:path'
import { MAX_MEETING_POST_CHARS, MAX_MEETING_REPLY_CHARS } from './meeting-messages.js'
import { readRegularFile, readSlice } from './session-transfer-file.js'
import { validLinuxRoot } from './wsl-location.js'
import type { WslHostPrompt, WslMeetingRequest } from './wsl-protocol.js'

export class WslCommandError extends Error {}

async function post(root: string, file: string | undefined): Promise<string> {
  if (!file) throw new WslCommandError('Pass -File with a Markdown file in your project or /tmp.')
  const path = resolve(root, file)
  if (!validLinuxRoot(path) || /^\/mnt\/[a-z]\//i.test(path)
    || (!path.startsWith('/tmp/') && !path.startsWith(root === '/' ? '/' : root + sep))) {
    throw new WslCommandError('Use a regular Linux file in this project or /tmp.')
  }
  try {
    if (await realpath(path) !== path || (await statfs(path)).type === 0x01021997) throw new Error()
    return await readRegularFile(path, async (handle, size) => {
      const info = await handle.stat()
      if (info.uid !== process.getuid?.() || info.nlink !== 1 || size > MAX_MEETING_POST_CHARS * 4) throw new Error()
      const text = new TextDecoder('utf-8', { fatal: true }).decode(await readSlice(handle, 0, size))
      if (!text.trim() || text.length > MAX_MEETING_POST_CHARS || text.includes('\0')) throw new Error()
      return text
    })
  } catch {
    throw new WslCommandError('Use a regular UTF-8 file you own, without links, up to ' + MAX_MEETING_POST_CHARS + ' characters.')
  }
}

async function reviewerOptions(root: string, options: Map<string, string>) {
  const file = options.get('-ReviewersFile')
  if (!file) return {}
  const contents = await post(root, file)
  try { return { reviewerOverrides: validateReviewerOverrides(JSON.parse(contents)) } }
  catch (error) {
    throw new WslCommandError(error instanceof SyntaxError ? 'Invalid JSON in -ReviewersFile.' : (error as Error).message)
  }
}

async function descriptor(root: string, file: string) {
  const contents = await post(root, file)
  try {
    const value: unknown = JSON.parse(contents)
    if (validWslLocalReview(value)) return value
  } catch { /* report a single error without exposing file contents */ }
  throw new WslCommandError('Expected only a snapshot ID and distinct, safe untracked paths in -LocalReview JSON.')
}

// The grammar is the same as the native helper. Reject duplicates, extra operands and flags for a different command.
function flags(args: string[], values: string[], switches: string[] = []) {
  const result = new Map<string, string>()
  for (let i = 1; i < args.length; i++) {
    const key = args[i]!
    if (result.has(key)) throw new WslCommandError('Repeated meeting option.')
    if (switches.includes(key)) result.set(key, '1')
    else if (values.includes(key) && args[i + 1]) result.set(key, args[++i]!)
    else throw new WslCommandError('Unexpected meeting option or missing value.')
  }
  return result
}

export async function parseWslMeetingCommand(root: string, args: string[], text: unknown, prompt: WslHostPrompt | null): Promise<WslMeetingRequest> {
  const [command] = args
  if (command === 'pr-start' && args.length === 1 && prompt?.loop && prompt.intent === 'other')
    return { command, offset: prompt.offset, loop: prompt.loop }
  if (command === 'join' && prompt?.intent === 'confirm') {
    if (!args[1]) throw new WslCommandError('Pass the meeting ID after join, for example join K7QF.')
    const options = flags(args.slice(1), ['-Role'])
    return { command, id: args[1].toUpperCase(), role: options.get('-Role') ?? null, offset: 0 }
  }
  if (command === 'pr-reviewers' && args[1] === '-Action') {
    const action = args[2]
    const params = args.slice(2)
    if (action === 'before-push' && prompt && params.length === 1) return { command, action, prompt }
    if (action === 'start' && prompt) {
      const options = flags(params, ['-Pr', '-Head', '-Base', '-RetryOf', '-ReviewersFile'])
      const retryOf = options.get('-RetryOf')
      return { command, action, ...await reviewerOptions(root, options), pr: options.get('-Pr') ?? '', head: options.get('-Head') ?? '', base: options.get('-Base') ?? '', prompt,
        ...(retryOf !== undefined ? { retryOf } : {}) }
    }
    if (action === 'round') {
      const options = flags(params, ['-File', '-Head', '-Base'])
      return { command, action, head: options.get('-Head') ?? '', base: options.get('-Base') ?? '', text: await post(root, options.get('-File')) }
    }
    if (action === 'round-limit') {
      const options = flags(params, ['-RecordId', '-BlockingHead'])
      const blockingHead = options.get('-BlockingHead')
      return { command, action, recordId: options.get('-RecordId') ?? '', ...(blockingHead !== undefined ? { blockingHead } : {}) }
    }
    if (action === 'wait') {
      const seconds = flags(params, ['-Wait']).get('-Wait') ?? '45'
      if (/^(?:[1-9]|[1-3]\d|4[0-5])$/.test(seconds)) return { command, action, seconds: Number(seconds) }
    }
    if (params.length === 1 && (action === 'status' || action === 'stop' || action === 'finish')) return { command, action }
  }
  if (args.length === 1) {
    if (command === 'next' || command === 'status' || command === 'leave' || command === 'end') return { command }
    if (command === 'reply' && typeof text === 'string' && text.trim() && text.length <= MAX_MEETING_REPLY_CHARS) return { command, text }
  }
  if (command === 'show') {
    const options = flags(args, ['-Name', '-Round', '-Offset', '-VerifySnapshot'])
    const number = (key: string, fallback: string) => {
      const value = options.get(key) ?? fallback
      if (!/^\d{1,10}$/.test(value)) throw new WslCommandError('Expected a number.')
      return Number(value)
    }
    const name = options.get('-Name') ?? ''
    const offset = number('-Offset', '0')
    const verifySnapshot = options.get('-VerifySnapshot')
    if (verifySnapshot && !validVerification(name, offset, verifySnapshot)) {
      throw new WslCommandError('Use -VerifySnapshot with a snapshot ID on changes at offset zero.')
    }
    return { command, name, round: number('-Round', '1'), offset, ...(verifySnapshot ? { verifySnapshot } : {}) }
  }
  if (command === 'start' && prompt) {
    const options = flags(args, ['-File', '-Topic', '-LocalReview', '-ReviewersFile'], ['-Changes', '-Reviewers', '-CoWork', '-RequireCode'])
    if (options.has('-ReviewersFile') && (!options.has('-Reviewers') || options.has('-CoWork'))) {
      throw new WslCommandError('Use -ReviewersFile only with start -Reviewers or pr-reviewers -Action start.')
    }
    if (options.has('-RequireCode') && (!options.has('-Reviewers') || options.has('-CoWork') || prompt.intent === 'deliver-pr')) {
      throw new WslCommandError('Use -RequireCode only with -Reviewers for a review meeting.')
    }
    const file = options.get('-LocalReview')
    if (file && (!options.has('-RequireCode') || options.has('-Changes')
      || (prompt.intent !== 'confirm' && prompt.intent !== 'review-and-fix-local'))) {
      throw new WslCommandError('Invoke review-and-fix-local explicitly. Use -Reviewers -RequireCode -LocalReview without -Changes.')
    }
    if (!file && prompt.intent === 'review-and-fix-local') throw new WslCommandError('This review requires -LocalReview.')
    return { command, ...await reviewerOptions(root, options), ...(file ? { localReview: await descriptor(root, file) } : {}), topic: options.get('-Topic') ?? '', text: await post(root, options.get('-File')),
      ...(options.has('-RequireCode') ? { requireCode: true } : {}),
      reviewers: options.has('-Reviewers'), changes: options.has('-Changes'), coWork: options.has('-CoWork'), prompt }
  }
  if (command === 'round' || command === 'propose-close') {
    const options = flags(args, command === 'round' ? ['-File', '-LocalReview'] : ['-File'], command === 'round' ? ['-Changes'] : [])
    const file = options.get('-LocalReview')
    if (file && options.has('-Changes')) throw new WslCommandError('Use -LocalReview without -Changes.')
    return { command, ...(file ? { localReview: await descriptor(root, file) } : {}), text: await post(root, options.get('-File')), changes: options.has('-Changes') }
  }
  if (command === 'retry-reviewer' && args.length === 3 && args[1] === '-SeatId' && args[2]) {
    return { command, seatId: args[2] }
  }
  throw new WslCommandError('Check the meeting command and its arguments.')
}
