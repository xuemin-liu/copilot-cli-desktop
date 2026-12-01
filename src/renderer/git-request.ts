import { createContext } from 'react'

/** Git requests from nested views belong to the parent panel's current project subscription. */
export const GitRequestContext = createContext({
  isCurrent: (): boolean => true,
  reportError: (_cause: unknown): boolean => false,
  readSucceeded: (): boolean => true,
})
