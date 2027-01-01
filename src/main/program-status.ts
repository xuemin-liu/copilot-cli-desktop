import type { ScreenActivity } from './types.js'

/**
 * OSC 7501: a program tells its terminal what it is doing. Claude Code does so from 2.1.295 on, once the terminal has answered
 * that it reads the reports. They are only shown. Anything that prints to the terminal can send the same bytes, so nothing is
 * typed, sent or approved because of one.
 */
export const PROGRAM_STATUS_OSC = 7501
export const PROGRAM_STATUS_ANSWER = '\x1b]7501;?\x1b\\'

const MAX_REPORT_CHARS = 4096
const STATES = new Map<string | undefined, ScreenActivity | null>([
  ['working', 'working'], ['blocked', 'approval-needed'], ['idle', 'idle'], ['done', 'idle'], ['error', 'idle'], ['clear', null],
])

/** What a report says, null when it withdraws the last one, or undefined when it is not one of Claude Code's. */
export function parseProgramStatus(report: string): ScreenActivity | null | undefined {
  if (report.length > MAX_REPORT_CHARS) return undefined
  const fields = new Map(report.split(':').map(field => {
    const [key = '', ...value] = field.split('=')
    return [key, value.join('=')]
  }))
  return (fields.get('app') ?? 'claude-code') === 'claude-code' ? STATES.get(fields.get('state')) : undefined
}

/** What to show for a tab: its own report is exact, and the screen has to be interpreted. */
export function shownScreenActivity(tab: { reportedActivity?: ScreenActivity; screenActivity?: ScreenActivity }): ScreenActivity | undefined {
  return tab.reportedActivity ?? tab.screenActivity
}

// The answers that a console passing a program's queries on waits for: what the terminal is, that it works, and where its cursor
// is. Modified F3 keys have the same bytes as some first-row positions, so only accept those from the parser.
const CONSOLE_ANSWER = /^(?:\x1b\[(?:[?>][\d;]*c|0n|\??\d+;\d+R))+$/
export function isConsoleAnswer(data: string, fromParser = false): boolean {
  return CONSOLE_ANSWER.test(data) && (fromParser || !/\x1b\[1;[2-8]R/.test(data))
}
