export interface LiveRevision {
  head: string
  base: string
  headRef: string
  baseRef: string
  reportedBase: string
  mergeable: boolean | null
}
export function forgeMergeable(forge: string, pull: Record<string, unknown>): boolean | null
export function readLiveRevision(
  endpoint: { forge: string; repoPath: string; prNumber: number },
  pull: Record<string, unknown>,
  get: (path: string) => Promise<unknown>,
): Promise<LiveRevision>
