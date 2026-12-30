import { createContext, useContext } from 'react'
import type { SessionCli } from '../main/session-cli.js'

export const DisabledClis = createContext<readonly SessionCli[]>([])
export const useDisabledClis = () => useContext(DisabledClis)
