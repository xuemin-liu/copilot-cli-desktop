import { useEffect, useState } from 'react'
import type { AutoCliAnswer } from '../main/auto-cli.js'
import { sessionCliLabel } from '../main/session-cli.js'
import { errorMessage } from './errors.js'

type Ask = (profileId: string, wait: boolean) => Promise<AutoCliAnswer>

/** First what is known already, then, when some limits are missing or old, the answer with fresh ones. */
export function followAutoCli(profileId: string, ask: Ask, accept: (answer: AutoCliAnswer) => void): () => void {
  let stopped = false
  const take = (answer: AutoCliAnswer): void => { if (!stopped) accept(answer) }
  void (async () => {
    try {
      const known = await ask(profileId, false)
      take(known)
      if (!known.settled && !stopped) take(await ask(profileId, true))
    } catch (error) { take({ cli: null, reason: errorMessage(error), settled: true }) }
  })()
  return () => { stopped = true }
}

/** The CLI Auto stands for in this workspace, read again each time Auto is chosen. Null until the first answer. */
export function useAutoCli(profileId: string | null, policy = ''): AutoCliAnswer | null {
  const [answer, setAnswer] = useState<{ profileId: string; answer: AutoCliAnswer } | null>(null)
  useEffect(() => {
    setAnswer(null)
    if (profileId === null) return
    return followAutoCli(profileId, (id, wait) => window.copilotDesktop.autoCli(id, wait), next => setAnswer({ profileId, answer: next }))
  }, [profileId, policy])
  return answer && answer.profileId === profileId ? answer.answer : null
}

export function autoCliText(answer: AutoCliAnswer | null): string {
  if (!answer) return 'Checking what each CLI has left…'
  if (!answer.cli) return answer.reason
  const choice = `${sessionCliLabel(answer.cli)}, ${answer.reason}`
  return answer.settled ? `Auto → ${choice}` : `So far ${choice}. Checking what each CLI has left…`
}
