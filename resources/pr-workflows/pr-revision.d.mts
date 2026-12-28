export interface LiveRevision {
  head: string
  base: string
  headRef: string
  baseRef: string
  reportedBase: string
}
export function readLiveRevision(
  endpoint: { forge: string; repoPath: string; prNumber: number },
  pull: Record<string, unknown>,
  get: (path: string) => Promise<unknown>,
): Promise<LiveRevision>
