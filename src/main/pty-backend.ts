/**
 * Common shape both pty backends implement, so `PtySession` (pty-session.ts)
 * does not need to know whether it is driving a real pty or a plain piped
 * child process.
 */
export interface PtyLike {
  readonly pid: number | undefined
  /** The console asks the terminal itself, and waits for the answers. Whoever reads the output has to give them. */
  readonly passesQueries?: boolean | undefined
  onData(listener: (data: string) => void): void
  onExit(listener: (event: { exitCode: number; signal?: number | undefined }) => void): void
  write(data: string): void
  resize(cols: number, rows: number): void
  kill(signal?: string): void
  /** Stop the session tree and wait for the owner to finish cleanup. */
  stopTree?(): Promise<void>
  /** Normal console close, including the helper's acknowledgment. */
  readonly closed?: Promise<void> | undefined
  /** Release native/process handles after either natural exit or termination. */
  dispose?(): void
  /**
   * For a backend that learns only later whether the program started: settles when it has, or rejects with why it
   * could not (a missing program or folder). A backend whose spawn already failed or succeeded leaves it out.
   */
  readonly ready?: Promise<void>
}

export interface SpawnOptions {
  ruleCheckout?: import('./checkout-git.js').CheckoutContext
  worktreeTimeoutMinutes?: number | undefined
  /** The full commit a new `--worktree` starts from. Without it, that is the project's own `HEAD`. */
  worktreeStart?: string | undefined
  signal?: AbortSignal | undefined
  /** Use a console that lets the program ask the terminal questions, where there is a choice. */
  passQueries?: boolean | undefined
  cwd: string
  env: NodeJS.ProcessEnv
  cols: number
  rows: number
}

export type SpawnPtyFn = (file: string, args: string[], options: SpawnOptions) => PtyLike | Promise<PtyLike>
