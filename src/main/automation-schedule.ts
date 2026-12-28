/** Desktop-wide settings. Convert seconds only at the scheduling boundary. */
export const DEFAULT_AUTOMATION_SCHEDULE = {
  automationRuleLimit: 20,
  automationDiscoverySeconds: 120,
  automationRetrySeconds: 120,
}
export type AutomationSchedule = typeof DEFAULT_AUTOMATION_SCHEDULE

export const AUTOMATION_FIELDS = [
  { key: 'automationRuleLimit', label: 'Rule limit across all projects', min: 1, max: 100 },
  { key: 'automationDiscoverySeconds', label: 'Discovery interval (seconds)', min: 60, max: 3600 },
  { key: 'automationRetrySeconds', label: 'Transient launch retry delay (seconds)', min: 30, max: 3600 },
] as const

export function validAutomationValue({ min, max }: typeof AUTOMATION_FIELDS[number], value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

/** Recover each preference independently when reading an older or damaged file. */
export function automationSchedule(values: Partial<Record<keyof AutomationSchedule, unknown>>): AutomationSchedule {
  const schedule = { ...DEFAULT_AUTOMATION_SCHEDULE }
  for (const field of AUTOMATION_FIELDS) {
    const value = values[field.key]
    if (validAutomationValue(field, value)) schedule[field.key] = value
  }
  return schedule
}
