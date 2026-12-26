import { localSessionTitle } from './session-title.js'

// Pairwise training data: a chosen goal and a less useful name from the same
// conversation (setup, acknowledgement, status check or routine follow-up).
// These are synthetic examples. No session text is used to train the model.
const preferences = [
  ['Build a searchable map', 'What are the options?'],
  ['Add calendar reminders', 'Show me all the features'],
  ['Implement resumable transfers', 'List the alternatives'],
  ['Draft a lease renewal', 'Thanks, that makes sense'],
  ['Translate the brochure', 'Looks great to me'],
  ['Fix the audio stutter', 'Try again'],
  ['Repair the checkout flow', 'Run the checks again'],
  ['Explain the billing discrepancy', 'What is the status?'],
  ['Investigate missing receipts', 'Any updates?'],
  ['Design a new invoice', 'Go ahead with it'],
  ['Compare regional sales', 'Give me an overview'],
  ['Review contract terms', 'Did it work?'],
  ['Update the navigation menu', 'Run the tests'],
  ['Migrate the analytics database', 'Keep going'],
  ['Write unit tests for caching', 'Are we done yet?'],
  ['Add payment details', 'Add unit tests'],
  ['Refactor file handling', 'Fix lint warnings'],
  ['Fix playback problems', 'Fix lint errors'],
  ['Fix calendar sync', 'Fix it'],
  ['Why does printing stop?', 'Try it again'],
  ['Write release notes', 'Write more tests'],
  ['Publish the report', 'Commit and push'],
  ['Fix receipt printing', 'Create a pull request'],
  ['Update event details', 'Publish the PR'],
  ['Adjust sound levels', 'Great, this works well now!'],
  ['Design a brochure', 'Thanks, the artwork looks good.'],
  ['Turn on captions', 'Check availability'],
  ['Export labels', 'Explain the options'],
  ['Publish release 42', 'Show the available versions'],
  ['Book flight 735', 'List all flights'],
  ['Cancel order 814', 'Check again please'],
  ['Rewrite chapter 6', 'That looks good'],
  ['Please reschedule appointment #27', 'Thanks for your help'],
  ['Could you translate this page?', 'Can you check the progress?'],
  ['Can you fix the slideshow?', 'Did you finish it?'],
  ['Encrypt backups', 'Please keep working on it'],
  ['Enable captions', 'How much longer will this take?'],
  ['Install fonts', 'Browse all the categories'],
  ['Use sandstone', 'Compare the different materials'],
  ['Move contacts to the phone', 'Review the existing setup'],
  ['Export photos', 'Give me a quick status update'],
  ['Choose route #37', 'Tell me about the routes'],
  ['Order supplies', 'All good now'],
  ['Make a poster', 'Please run this one more time'],
  ['Please adjust the contrast', 'What do you think?'],
  ['Improve page load speed', 'We have a large website.'],
  ['Organize my photos', 'I have a new phone.'],
  ['Schedule a meeting', 'Here is the background.'],
  ['Restore contacts', 'We have duplicate contacts.'],
  ['Mail the invitations', 'Thank you for putting this together.'],
  ['Replace the carpet', 'Great, this looks promising!'],
  ['File a return', 'Fantastic work, much appreciated!'],
  ['Align the columns', 'Nice, I like the result.'],
  ['Track the shipment', 'Sounds fine to me.'],
  ['Capture a snapshot', 'Excellent point, agreed.'],
  ['研究新方案', '谢谢你的耐心解释。'],
  ['修复支付失败', '列出所有选项'],
  ['添加夜间模式', '继续吧'],
  ['生成季度报告', '再检查一次'],
  ['修改第3节', '谢谢，辛苦了'],
  ['Actualizar el calendario', 'Muchas gracias'],
] as const

let segmenter: Intl.Segmenter | undefined
function features(text: string): Set<string> {
  segmenter ??= new Intl.Segmenter('en', { granularity: 'word' })
  const words = new Set<string>()
  const title = localSessionTitle(text) ?? ''
  for (const part of segmenter.segment(title.toLowerCase())) {
    if (part.isWordLike) words.add(part.segment)
    if (words.size === 12) break
  }
  const count = words.size
  // Two unfamiliar words alone give no reason to prefer a newer request.
  if (count < 2) words.add(':fragment')
  if (count >= 3) words.add(':detail')
  if (/\d/u.test(title)) words.add(':number')
  if (/^[^\n]*[?？](?:\n|$)/.test(text)) words.add(':question')
  // The opening word can signal an acknowledgement. The last word can
  // distinguish a generic follow-up from a task with its own subject,
  // even when that subject falls outside the three display words.
  let first = ''
  let last = ''
  for (const part of segmenter.segment(text.split('\n', 1)[0]!.toLowerCase())) {
    if (!part.isWordLike) continue
    first ||= part.segment
    last = part.segment
  }
  if (first) words.add(':lead=' + first)
  if (last) words.add(':end=' + last)
  return words
}

// Fit a small regularized logistic ranker once, on demand. Each sample is
// the difference between two feature vectors, so shared terms cancel out.
function train(): Map<string, number> {
  const pairs = preferences.map(([goal, other]) => {
    const diff = new Map<string, number>()
    for (const word of features(goal)) diff.set(word, 1)
    for (const word of features(other)) diff.set(word, (diff.get(word) ?? 0) - 1)
    return diff
  })
  const weights = new Map<string, number>()
  for (let epoch = 0; epoch < 32; epoch++) {
    const gradient = new Map<string, number>()
    for (const pair of pairs) {
      let margin = 0
      for (const [key, value] of pair) margin += (weights.get(key) ?? 0) * value
      const error = 1 / (1 + Math.exp(margin))
      for (const [key, value] of pair) gradient.set(key, (gradient.get(key) ?? 0) + error * value)
    }
    for (const [key, value] of gradient) weights.set(key, 0.9 * (weights.get(key) ?? 0) + 0.1 * value)
  }
  return weights
}

let weights: Map<string, number> | undefined
function score(text: string): number {
  weights ??= train()
  let total = 0
  for (const feature of features(text)) total += weights.get(feature) ?? 0
  return total
}

const positive = 0.2
const closeMargin = 0.3

// Within a single request a close call should preserve the original goal.
// Recency is useful across turns, but details often follow a specification.
export function clearlyStrongerGoal(candidate: string, opening: string): boolean {
  const next = score(candidate)
  return next >= positive && next - score(opening) > closeMargin
}

/** Keep the opening, strongest alternatives and last request in conversation
 * order. Prefer a recent goal on a close call only with positive evidence. */
export class TitleCandidates {
  private best: { text: string; score: number; order: number }[] = []
  private first = ''
  private last = ''
  private order = 0

  add(text: string): void {
    if (!text) return
    this.first ||= text
    this.last = text
    this.best = this.best.filter(item => item.text !== text)
    this.best.push({ text, score: score(text), order: ++this.order })
    this.best.sort((a, b) => b.score - a.score || (a.score < positive ? a.order - b.order : b.order - a.order))
    if (this.best.length > 4) this.best.pop()
  }

  get request(): string {
    const top = this.best[0]
    if (this.best.length < 2 || !top) return this.first
    if (top.score < positive) return top.score - score(this.first) < positive ? this.first : top.text
    const close = this.best.filter(item => item.score >= positive && top.score - item.score < closeMargin)
    return close.reduce((a, b) => b.order > a.order ? b : a).text
  }

  shortlist(): string[] {
    const ranked = [...this.best].sort((a, b) => a.order - b.order)
    return [...new Set([this.first, ...ranked.map(item => item.text), this.last])].filter(Boolean)
  }
}
