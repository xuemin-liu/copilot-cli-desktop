export interface LocalReview {
  snapshot: string
  untracked: string[]
}

export function captureLocalReview(
  folder: string,
  output: (args: readonly string[], what: string, okCodes?: readonly number[]) => Promise<string>,
  selection: string[],
): Promise<{ snapshot: string; patch: string; manifest: {
  head: string
  files: Array<{ path: string }>
  layers: Array<{ name: string; paths: string[] }>
} }>
export function localSnapshotId(text: string): string | null
