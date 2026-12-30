import {
  CliDisabledError,
  disabledCliReason,
  type SessionCli,
} from './session-cli.js'
import { desktopConfig } from './main-variables.js'

export function requireEnabledCli(cli: SessionCli = 'copilot'): void {
  if (desktopConfig.disabledClis.includes(cli)) throw new CliDisabledError(cli)
}

export function reviewerBlock(entries: Iterable<{ cli: SessionCli }>): string | null {
  for (const { cli } of entries) {
    if (desktopConfig.disabledClis.includes(cli)) return 'Review blocked. ' + disabledCliReason(cli)
  }
  return null
}

export function requireEnabledReviewers(entries: Iterable<{ cli: SessionCli }>): void {
  for (const { cli } of entries) requireEnabledCli(cli)
}
