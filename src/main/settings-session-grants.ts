// Launch-bound, default-deny settings access grants for user-initiated interactive sessions.
// Kept pure (no Electron or main.ts imports) so unit tests exercise every grant lifecycle transition directly.

import type { SessionCli } from './session-cli.js'

export const SETTINGS_RESTART_MESSAGE = 'Restart this session to access Desktop settings.'
export const SETTINGS_DENIED_MESSAGE = 'Desktop settings access is only available in user-initiated interactive sessions.'

export interface SettingsGrantInit {
  tabId: string
  launchInstance: string
  workspaceProfileId: string
  cli: SessionCli
  isWsl: boolean
  /** Deterministic conversation ID known at launch, or null when discovered asynchronously later. */
  conversationId: string | null
}

export interface SettingsSessionGrant {
  readonly tabId: string
  readonly launchInstance: string
  readonly workspaceProfileId: string
  readonly cli: SessionCli
  readonly isWsl: boolean
  conversationId: string | null
  revoked: boolean
  revokeReason: string | null
}

export type SettingsGrantCheck =
  | { ok: true; grant: SettingsSessionGrant }
  | { ok: false; code: 'no-grant' | 'revoked' | 'stale-launch'; message: string }

/**
 * Tracks live per-launch settings grants keyed by `tabId`.
 * Grants are minted only after positive user-interactive launch provenance is established,
 * adopt the first observed conversation ID when launched with `conversationId: null`,
 * and revoke permanently on any subsequent conversation ID change in the same process.
 */
export class SettingsSessionGrants {
  private readonly grants = new Map<string, SettingsSessionGrant>()

  mint(init: SettingsGrantInit): SettingsSessionGrant {
    const previous = this.grants.get(init.tabId)
    if (previous) {
      previous.revoked = true
      previous.revokeReason = SETTINGS_RESTART_MESSAGE
    }
    const grant: SettingsSessionGrant = {
      tabId: init.tabId,
      launchInstance: init.launchInstance,
      workspaceProfileId: init.workspaceProfileId,
      cli: init.cli,
      isWsl: init.isWsl,
      conversationId: init.conversationId,
      revoked: false,
      revokeReason: null,
    }
    this.grants.set(init.tabId, grant)
    return grant
  }

  get(tabId: string): SettingsSessionGrant | undefined {
    return this.grants.get(tabId)
  }

  /**
   * True when `tabId` currently holds an unrevoked grant (optionally matching `launchInstance`).
   * Used for MCP discovery (`initialize`, `ping`, `tools/list`) so granted launches can discover
   * tools while `status === 'starting'`, while non-granted launches (e.g. Copilot plan mode) are rejected.
   */
  hasActiveGrant(tabId: string, launchInstance?: string): boolean {
    const grant = this.grants.get(tabId)
    if (!grant || grant.revoked) return false
    if (launchInstance !== undefined && grant.launchInstance !== launchInstance) return false
    return true
  }

  /**
   * Checks whether `tabId` + `launchInstance` is allowed to connect/discover `/settings/mcp` or `/settings`,
   * preserving the specific restart message when a grant was revoked or superseded.
   */
  checkDiscovery(tabId: string, launchInstance: string): { ok: true } | { ok: false; message: string } {
    const grant = this.grants.get(tabId)
    if (!grant) return { ok: false, message: SETTINGS_DENIED_MESSAGE }
    if (grant.launchInstance !== launchInstance) return { ok: false, message: SETTINGS_RESTART_MESSAGE }
    if (grant.revoked) return { ok: false, message: grant.revokeReason ?? SETTINGS_RESTART_MESSAGE }
    return { ok: true }
  }

  /**
   * Records a `session-id` emitted by the live process.
   * When `conversationId` was null at launch (Local Copilot worktree/fan-out/picker/continue or
   * Claude/Codex/Antigravity), adopts the first observed ID; any subsequent change revokes the grant.
   */
  observeConversationId(tabId: string, launchInstance: string, id: string | null): void {
    if (!id) return
    const grant = this.grants.get(tabId)
    if (!grant || grant.launchInstance !== launchInstance || grant.revoked) return
    if (grant.conversationId === null) {
      grant.conversationId = id
      return
    }
    if (grant.conversationId !== id) {
      grant.revoked = true
      grant.revokeReason = SETTINGS_RESTART_MESSAGE
    }
  }

  /**
   * Authorizes a tool call (`tools/call` or shell helper action) for a specific launch instance
   * and live conversation ID. Fails closed on missing, stale, or revoked grants.
   */
  verifyForCall(
    tabId: string,
    launchInstance: string,
    liveConversationId: string | null | undefined,
  ): SettingsGrantCheck {
    const grant = this.grants.get(tabId)
    if (!grant) {
      return { ok: false, code: 'no-grant', message: SETTINGS_DENIED_MESSAGE }
    }
    if (grant.launchInstance !== launchInstance) {
      return { ok: false, code: 'stale-launch', message: SETTINGS_RESTART_MESSAGE }
    }
    if (grant.revoked) {
      return { ok: false, code: 'revoked', message: grant.revokeReason ?? SETTINGS_RESTART_MESSAGE }
    }
    if (liveConversationId) {
      if (grant.conversationId === null) {
        grant.conversationId = liveConversationId
      } else if (grant.conversationId !== liveConversationId) {
        grant.revoked = true
        grant.revokeReason = SETTINGS_RESTART_MESSAGE
        return { ok: false, code: 'revoked', message: SETTINGS_RESTART_MESSAGE }
      }
    }
    return { ok: true, grant }
  }

  revoke(tabId: string, launchInstance?: string, reason = SETTINGS_RESTART_MESSAGE): void {
    const grant = this.grants.get(tabId)
    if (!grant) return
    if (launchInstance !== undefined && grant.launchInstance !== launchInstance) return
    grant.revoked = true
    grant.revokeReason = reason
  }

  dispose(tabId: string, launchInstance?: string): void {
    const grant = this.grants.get(tabId)
    if (!grant) return
    if (launchInstance !== undefined && grant.launchInstance !== launchInstance) return
    grant.revoked = true
    grant.revokeReason = SETTINGS_RESTART_MESSAGE
    this.grants.delete(tabId)
  }
}
