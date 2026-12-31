import { wslKey, type WslLocation } from './wsl-location.js'

/** Explicit consent for this workspace only. Never a launch default or an inherited setting. */
export interface WslHistoryModel {
  location: string
  title: boolean
  summary: boolean
  model: string
  auth: 'copilot' | 'gh-cli'
  host: string
  login: string
}

export type HistoryAction = 'title' | 'summary'
export type HistoryTitleNotice = { source: 'model' } | { source: 'local'; reason: HistoryModelFailure }
export type HistoryModelReply = { text: string } | { reason: HistoryModelFailure }
export type HistoryModelFailure = keyof typeof historyModelFailures

export const historyModelFailures = {
  account: 'Check the selected Linux sign-in and GitHub account.',
  policy: 'This Copilot configuration cannot be used for history.',
  unavailable: 'Check Linux Copilot, the model ID and available quota.',
  timeout: 'Linux Copilot took too long.',
  changed: 'The session or history settings changed.',
}

export function explicitModelId(value: unknown): string | null {
  return typeof value === 'string' && /^[a-z0-9][a-z0-9._:/@-]{0,199}$/i.test(value)
    && !['auto', 'default', 'synthetic'].includes(value.toLowerCase()) ? value : null
}

export function validHistoryModel(value: unknown): value is WslHistoryModel {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const { location, title, summary, model, auth, host, login } = value as WslHistoryModel
  return typeof location === 'string' && typeof title === 'boolean' && typeof summary === 'boolean' && (title || summary)
    && (model === 'auto' || !!explicitModelId(model)) && (auth === 'copilot' || auth === 'gh-cli')
    && typeof host === 'string' && /^(github\.com|[a-z0-9-]{1,63}\.ghe\.com)$/i.test(host)
    && typeof login === 'string' && /^[a-z0-9_-]{1,100}$/i.test(login)
}

/** Whitelist stored fields and bind the grant to both the folder and the distribution registration. */
export function readHistoryModel(value: unknown, target: WslLocation | undefined): WslHistoryModel | undefined {
  if (!target || !validHistoryModel(value) || value.location !== wslKey(target)) return
  const { location, title, summary, model, auth, host, login } = value
  return { location, title, summary, model, auth, host, login }
}
