import { BROWSER_READ_COMMANDS, validateBrowserReadCommand } from '../cli/browser-read-command.js'
import { parseGitNotesRequest, type GitDiffNotesRequest } from './git-diff-notes.js'

type ToolCommand =
  | { kind: 'terminal'; request: Record<string, unknown> }
  | { kind: 'git-notes'; request: GitDiffNotesRequest }
  | { kind: 'browser'; command: string; args: string[]; plan?: unknown }

/** Treat the worker's input as untrusted even after the Linux session check. */
export function parseSessionCommand(value: unknown): ToolCommand {
  const invalid = () => new Error('Invalid WSL session command. Read the session helper guide and check the arguments.')
  const fields = (object: unknown, keys: string[]) => {
    if (!object || typeof object !== 'object' || Array.isArray(object)
      || Object.keys(object).some(key => !keys.includes(key))) throw invalid()
    return object as Record<string, unknown>
  }
  const tool = fields(value, ['tool']).tool
  const { kind } = tool as { kind?: unknown } ?? {}
  if (kind === 'terminal') {
    const request = fields(fields(tool, ['kind', 'request']).request, ['action', 'id', 'cursor', 'text'])
    const { action, id, cursor, text } = request
    if (action !== 'list' && action !== 'read' && action !== 'write' && action !== 'interrupt') {
      throw new Error('Session terminal access permits only list, read, write and interrupt.')
    }
    if ((action === 'list' ? id !== undefined : typeof id !== 'string' || !id || id.length > 128)
      || (action === 'write' ? typeof text !== 'string' || text.length > 64000 : text !== undefined)
      || (cursor !== undefined && (action !== 'read' || typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0))) throw invalid()
    return { kind, request }
  }
  if (kind === 'git-notes') {
    const raw = fields(tool, ['kind', 'request']).request
    return { kind, request: parseGitNotesRequest(raw) }
  }
  if (kind !== 'browser') throw invalid()
  const { command, args, plan } = fields(tool, ['kind', 'command', 'args', 'plan'])
  if (typeof command !== 'string' || !Array.isArray(args) || args.length > 5 || args.some(a => typeof a !== 'string' || a.length > 128)) throw invalid()
  if (command === 'test') {
    if (args.length || !plan) throw invalid()
    return { kind, command, args, plan }
  }
  if (plan !== undefined) throw invalid()
  if (command === 'recordings' || command === 'recording') throw new Error('Recording sharing is unavailable in WSL. Use snapshot or test-targets.')
  if (BROWSER_READ_COMMANDS.some(c => command === c)) validateBrowserReadCommand(command, args)
  else if (command === 'request' ? args.length !== 1 || !/^\d+$/.test(args[0]) : !['status', 'console', 'network'].includes(command) || args.length) throw invalid()
  return { kind, command, args }
}
