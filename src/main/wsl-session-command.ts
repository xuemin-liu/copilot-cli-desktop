import { BROWSER_READ_COMMANDS, validateBrowserReadCommand } from '../cli/browser-read-command.js'
import { parseGitNotesRequest, type GitDiffNotesRequest } from './git-diff-notes.js'
import { isFrameId, isWindowId, validateDesktopText } from './desktop-control-rules.js'
import { parseSettingsToolRequest, type SettingsToolRequest } from './settings-tools.js'

type ToolCommand =
  | { kind: 'desktop'; command: string; body: Record<string, unknown> }
  | { kind: 'terminal'; request: Record<string, unknown> }
  | { kind: 'git-notes'; request: GitDiffNotesRequest }
  | { kind: 'settings'; request: SettingsToolRequest }
  | { kind: 'browser'; command: string; args: string[]; plan?: unknown }

/** Treat the worker's input as untrusted even after the Linux session check. */
export function parseSessionCommand(value: unknown): ToolCommand {
  const invalid = () => new Error('Invalid WSL session command. Read the session helper guide and check the arguments.')
  const fields = (object: unknown, keys: string[]) => {
    if (!object || typeof object !== 'object' || Array.isArray(object)
      || Object.keys(object).some(key => !keys.includes(key))) throw invalid()
    return object as Record<string, unknown>
  }
  const { tool, caller } = fields(value, ['tool', 'caller'])
  const { kind } = tool as { kind?: unknown } ?? {}
  // Linux checked only the process of this caller, not its conversation. That is enough for notes and for nothing else.
  if (caller !== undefined && (caller !== 'process' || kind !== 'git-notes')) throw invalid()
  if (kind === 'desktop') {
    const { command, args, text } = fields(tool, ['kind', 'command', 'args', 'text'])
    if (typeof command !== 'string' || !Array.isArray(args) || args.length > 5
      || args.some(arg => typeof arg !== 'string' || arg.length > 128) || (command !== 'type' && text !== undefined)) throw invalid()
    return { kind, command, body: desktopArguments(command, args, text) }
  }
  if (kind === 'terminal') {
    const request = fields(fields(tool, ['kind', 'request']).request, ['action', 'id', 'cursor', 'text', 'generation'])
    const { action, id, cursor, text, generation } = request
    if (action !== 'list' && action !== 'read' && action !== 'write' && action !== 'interrupt') {
      throw new Error('Session terminal access permits only list, read, write and interrupt.')
    }
    if ((action === 'list' ? id !== undefined : typeof id !== 'string' || !id || id.length > 128)
      || (action === 'write' ? typeof text !== 'string' || text.length > 64000 : text !== undefined)
      || (generation !== undefined && (action !== 'read' || typeof generation !== 'string' || generation.length > 128))
      || (cursor !== undefined && (action !== 'read' || typeof cursor !== 'number' || !Number.isSafeInteger(cursor) || cursor < 0))) throw invalid()
    return { kind, request }
  }
  if (kind === 'git-notes') {
    const raw = fields(tool, ['kind', 'request']).request
    return { kind, request: parseGitNotesRequest(raw) }
  }
  if (kind === 'settings') {
    const raw = fields(tool, ['kind', 'request']).request
    return { kind, request: parseSettingsToolRequest(raw) }
  }
  if (kind !== 'browser') throw invalid()
  const { command, args, plan } = fields(tool, ['kind', 'command', 'args', 'plan'])
  if (typeof command !== 'string' || !Array.isArray(args) || args.length > 5 || args.some(a => typeof a !== 'string' || a.length > 128)) throw invalid()
  if (command === 'test') {
    if (args.length || !plan) throw invalid()
    return { kind, command, args, plan }
  }
  if (plan !== undefined) throw invalid()
  if (BROWSER_READ_COMMANDS.some(c => command === c)) validateBrowserReadCommand(command, args)
  else if (command === 'request' ? args.length !== 1 || !/^\d+$/.test(args[0]) : !['status', 'console', 'network'].includes(command) || args.length) throw invalid()
  return { kind, command, args }
}

// Construct the controller body on Windows. Neither file paths nor access decisions are wire fields.
function desktopArguments(command: string, args: string[], text: unknown): Record<string, unknown> {
  const [first, second, third, fourth, fifth] = args
  const invalid = () => new Error('Invalid desktop command or arguments. Read the WSL desktop control guide.')
  const number = (value: string | undefined) => {
    if (!value || !/^-?\d{1,6}(\.\d{1,3})?$/.test(value)) throw invalid()
    return Number(value)
  }
  if (command === 'status' || command === 'windows' || command === 'cancel') {
    if (args.length) throw invalid()
    return {}
  }
  if (command === 'acquire' || command === 'release') {
    if (!args.length) return {}
    if (args.length !== 1 || !first || !/^[a-f0-9]{24}$/.test(first)) throw invalid()
    return { ticket: first }
  }
  if (command === 'screenshot' && !args.length) return {}
  if (command === 'screenshot' || command === 'focus') {
    if (args.length !== 1 || !isWindowId(first)) throw invalid()
    return command === 'focus' ? { windowId: first } : { target: first }
  }
  if (!isFrameId(first)) throw invalid()
  if (command === 'type' && args.length === 1) return { frameId: first, text: validateDesktopText(text) }
  if (command === 'key' && args.length === 2 && second) return { frameId: first, chord: second }
  const point = { frameId: first, x: number(second), y: number(third) }
  if (command === 'move' && args.length === 3) return point
  if (command === 'drag' && args.length === 5) return { ...point, toX: number(fourth), toY: number(fifth) }
  if (command === 'scroll' && args.length >= 4) return { ...point, dy: number(fourth), dx: fifth === undefined ? 0 : number(fifth) }
  if (command === 'click') {
    const button = fourth === 'double' || fourth === undefined ? 'left' : fourth
    if (!['left', 'right', 'middle'].includes(button) || (fifth !== undefined && (fourth === 'double' || fifth !== 'double'))) throw invalid()
    return { ...point, button, double: fourth === 'double' || fifth === 'double' }
  }
  throw invalid()
}
