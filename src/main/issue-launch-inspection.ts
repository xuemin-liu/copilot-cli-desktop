import { diagnostic, type IssueAttempt } from './issue-launch-attempts.js'
import { worktreeNamePrefix } from './session-name.js'
import { parseGithubPullUrl, validGithubRepository, type GithubApi } from './workflow-github.js'
import type { DesktopSessionTab, RestoredTab, SessionHistoryEntry } from './types.js'
import type { WorkflowTask } from './workflow-types.js'
import type { WorkflowDelivery } from './workflow-deliveries.js'
import type { AutomationPreview } from './workflow-automations.js'

export interface IssueTarget {
  projectId: string
  repository: string
  number: number
  owner?: string
  key: string
  attempts: IssueAttempt[]
  workerPaths?: string[]
}
export interface IssueEvidence {
  blockers: string[]
  notes: string[]
  pulls: string[]
  tabs: string[]
  sessions: string[]
}
export interface IssueInspection extends IssueEvidence {
  history: ReturnType<typeof diagnostic>[]
  issueUrl: string
  legacy: boolean
  linuxProject?: string
  confirmation?: string
}
export function issueTarget(p: AutomationPreview, projectId: string, owner: string | undefined, attempts: IssueAttempt[]): IssueTarget {
  const match = /^github\/([^/]+\/[^/]+)\/issue\/([1-9]\d*)$/.exec(p.key)
  if (!match || !validGithubRepository(match[1]!) || !Number.isSafeInteger(Number(match[2]))) throw new Error('Invalid issue reference')
  return { projectId, repository: match[1]!, number: Number(match[2]), ...(owner ? { owner } : {}), key: p.key, attempts }
}

/** Match the exact number, or a Desktop slug (possibly truncated) followed by its random suffix. */
export function issueNameMatches(number: number, name: string) {
  const value = name.toLowerCase().replace(/^refs\/(?:heads|remotes\/origin)\//, '')
  if (new RegExp('(?:^|[/_-])issue[-_/]?' + number + '(?:$|[/_.-])').test(value)) return true
  return ['Fix issue #', 'Investigate issue #'].some(title =>
    value.replace(/-[0-9a-f]{6}$/, '') === worktreeNamePrefix(title + number))
}

export function inspectAttempts(report: IssueInspection, attempts: IssueAttempt[], invalid: boolean) {
  report.history = attempts.map(diagnostic)
  if (invalid) report.blockers.push('Launch evidence is damaged or incomplete.')
  else if (!attempts.length) report.blockers.push('This older record cannot show whether a prompt was sent.')
  for (const a of attempts) {
    if (!a.failure || a.stage === 'handoff') report.blockers.push('An earlier attempt may have delivered its prompt.')
    if (a.failure === 'indeterminate' || (a.failure === 'interrupted' && a.stage !== 'preflight'))
      report.blockers.push('An interrupted checkout or session might still be running.')
  }
}

interface IssueSessions {
  tabs: DesktopSessionTab[]
  saved: RestoredTab[]
  tasks: WorkflowTask[]
  journal: WorkflowDelivery[]
  history: Pick<SessionHistoryEntry, 'sessionId'|'cwd'>[]
}

/** A tab number is recycled after restart. Link only by recorded checkout or conversation in this project. */
export function inspectSessions(target: IssueTarget, report: IssueEvidence, data: IssueSessions) {
  const { attempts, number, projectId } = target
  const sessions = new Set(attempts.flatMap(a => a.sessionId ? [a.sessionId] : []))
  const exact = (path?: string | null) => !!path && (target.workerPaths?.includes(path) ||
    attempts.some(a => a.name && path.split(/[\\/]/).at(-1) === a.name))
  const possible = (path?: string | null) => !!path && issueNameMatches(number, path.split(/[\\/]/).at(-1)!)
  for (const row of data.journal) {
    if (row.source !== target.key && !attempts.some(a => a.deliveryId === row.id)) continue
    report.blockers.push('A prompt for this issue appears in the delivery journal.')
    sessions.add(row.sessionId)
  }
  for (const task of data.tasks) {
    if (task.projectId !== projectId) continue
    const known = attempts.some(a => a.taskId === task.id) || sessions.has(task.sessionId) || exact(task.worktreePath)
    if (known) sessions.add(task.sessionId)
    if (known || possible(task.worktreePath) || possible(task.branch)) report.blockers.push('Check the matching task in Tasks.')
  }
  for (const tab of [...data.tabs.filter(t => t.workspaceProfileId === projectId), ...data.saved]) {
    const path = tab.wslWorktree?.path ?? tab.launchWorktreePath ?? ('worktree' in tab ? tab.worktree?.path : undefined)
    const known = exact(path) || (!!tab.lastSessionId && sessions.has(tab.lastSessionId))
    if (known && 'id' in tab) report.tabs.push(tab.id)
    if (known || possible(path) || ['Fix issue #'+number, 'Investigate issue #'+number].includes(tab.title))
      report.blockers.push('A matching live or saved tab exists. Check the project’s sessions.')
  }
  // WSL has no native history catalog. Its task and delivery records identify the session to resume in Linux.
  if (target.owner) report.sessions.push(...sessions)
  for (const entry of data.history) {
    const known = sessions.has(entry.sessionId) || exact(entry.cwd)
    if (known) report.sessions.push(entry.sessionId)
    if (known || possible(entry.cwd)) report.blockers.push('A matching Copilot conversation exists in session history.')
  }
}

type Row = Record<string, unknown>
function record(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Incomplete response')
  return value as Row
}
function string(value: unknown) {
  if (typeof value !== 'string') throw new Error('Incomplete response')
  return value
}
const claim = /^(?:in[- ]progress|wip|claimed|in review|done)$/i
/** Never return GitHub bodies, credentials, command output or arbitrary URLs to the renderer. */
export async function inspectGithub(api: GithubApi, target: IssueTarget, report: IssueEvidence) {
  const { repository, number } = target
  const root = 'repos/' + repository
  const issue = root + '/issues/' + number
  const names = new Set(target.attempts.map(a => a.name))
  const matches = (name: string) => names.has(name) || issueNameMatches(number, name)
  async function pages(path: string) {
    const data = await api(path + 'per_page=100', true)
    if (!Array.isArray(data) || !data.length) throw new Error('Missing pages')
    return data.flatMap(page => {
      if (!Array.isArray(page)) throw new Error('Missing page')
      return page.map(record)
    })
  }
  const probe = async (what: string, run: () => Promise<void>) => {
    try { await run() } catch { report.blockers.push('Could not verify ' + what + ' on GitHub.') }
  }
  const checkUser = async () => {
    const viewer = record(await api('user')).id
    if (!Number.isSafeInteger(viewer) || target.attempts.some(a => a.viewer !== viewer)) throw new Error('Wrong viewer')
  }
  await checkUser()
  await probe('issue claims', async () => {
    const row = record(await api(issue))
    if (row.number !== number || 'pull_request' in row || string(row.repository_url).toLowerCase() !== 'https://api.github.com/' + root ||
        !Array.isArray(row.labels)) throw new Error('Wrong issue')
    if (row.state !== 'open') report.blockers.push('The issue is no longer open.')
    if (row.labels.some(label => claim.test(string(record(label).name)))) report.blockers.push('The issue has a claim or progress label.')
  })
  await probe('issue history', async () => {
    for (const row of await pages(issue + '/timeline?')) {
      const event = string(row.event)
      if (event === 'labeled' && claim.test(string(record(row.label).name))) report.notes.push('The issue previously received a progress label.')
      if (event === 'commented' && /\b(?:claim(?:ed|ing)?|working on|in[- ]progress)\b/i.test(string(row.body)))
        report.notes.push('A comment may indicate earlier work. Check the issue conversation.')
      if (event !== 'cross-referenced' && event !== 'connected') continue
      try {
        // A manual link carries a subject, whereas a mention carries source.issue.
        let url: string, state: unknown
        if (event === 'connected') {
          const subject = record(row.subject)
          if (subject.type === 'issue') continue
          const repo = string(record(subject.repository).full_name)
          if (subject.type !== 'pull_request' || !validGithubRepository(repo) ||
              !Number.isSafeInteger(subject.number) || Number(subject.number) < 1) throw new Error('Missing PR identity')
          url = 'https://github.com/' + repo + '/pull/' + subject.number
          state = subject.state
        } else {
          const source = record(row.source)
          if (source.type !== 'issue') continue
          const linked = record(source.issue)
          if (!linked.pull_request) continue
          const pull = parseGithubPullUrl(string(linked.html_url))
          url = 'https://github.com/' + pull.repository + '/pull/' + pull.number
          state = linked.state
        }
        report.pulls.push(url)
        if (state === 'closed' || state === 'merged') report.notes.push('A closed pull request references the issue. Check its outcome.')
        else if (state === 'open') report.blockers.push('An open pull request references this issue.')
        else throw new Error('Missing PR state')
      } catch {
        report.blockers.push('A GitHub link could not be verified. Check the issue timeline for linked pull requests.')
      }
    }
  })
  await probe('open pull requests', async () => {
    const reference = new RegExp('(?:#|/issues/)' + number + '(?![0-9])', 'i')
    for (const row of await pages(root + '/pulls?state=open&')) {
      if (!Number.isSafeInteger(row.number) || Number(row.number) < 1 || row.state !== 'open') throw new Error('Invalid pull request')
      if (matches(string(record(row.head).ref)) || reference.test(string(row.title)) || reference.test(string(row.body ?? ''))) {
        report.pulls.push('https://github.com/' + repository + '/pull/' + row.number)
        report.blockers.push('An open pull request may already cover this issue.')
      }
    }
  })
  await probe('repository branches', async () => {
    for (const row of await pages(root + '/branches?')) {
      if (matches(string(row.name))) report.blockers.push('A matching remote branch exists. Check GitHub branches.')
    }
  })
  await checkUser()
}
