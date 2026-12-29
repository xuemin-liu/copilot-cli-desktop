/**
 * window.copilotDesktop, the skills part. Its calls are answered in src/main/main-ipc-skills.ts.
 *
 * A call is defined here once: its type in the interface, and below that the function the page calls, which names
 * the channel. To add one, add both here and the handler there; an event goes with the calls it belongs to.
 * src/main/ipc-channels.test.ts fails when a channel here has no handler, or a handler has no entry in these files.
 */
import type {
  PrWorkflowSkillName,
  SkillInsertDecision,
} from '../main/bundled-skills.js'
import type {
  SkillPackList,
  SkillPackPreview,
} from '../main/skill-pack-format.js'
import type { DesktopBridgeParts } from './parts.js'

export interface SkillsBridge {
  copyWslSkills(tabId: string): Promise<string | null>
  skillPacks(tabId: string): Promise<SkillPackList & { key: string }>
  previewSkillPack(tabId: string, key: string): Promise<SkillPackPreview | null>
  changeSkillPack(tabId: string, action: 'install' | 'remove' | 'forget', token: string, key: string): Promise<boolean>
  /** Put a bundled skill's invocation in the session's prompt box, never submitting it; or say why not. */
  /** `promptConfirmed`: the person saw the CLI's prompt showing, so a refusal that is `overridable` is set aside. */
  insertSkill(tabId: string, skill: PrWorkflowSkillName, promptConfirmed?: boolean): Promise<SkillInsertDecision>
}

export const skillsBridge = ({ ipcRenderer }: DesktopBridgeParts): SkillsBridge => ({
  copyWslSkills: tabId => ipcRenderer.invoke('desktop:copy-wsl-skills', tabId),
  skillPacks: tabId => ipcRenderer.invoke('desktop:skill-packs', tabId),
  previewSkillPack: (tabId, key) => ipcRenderer.invoke('desktop:preview-skill-pack', tabId, key),
  changeSkillPack: (tabId, action, token, key) => ipcRenderer.invoke('desktop:change-skill-pack', tabId, action, token, key),
  insertSkill: (tabId, skill, promptConfirmed) => ipcRenderer.invoke('desktop:insert-skill', tabId, skill, promptConfirmed === true),
})
