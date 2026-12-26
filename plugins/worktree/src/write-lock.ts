import { resolve } from "node:path"

function once(fn: () => void): () => void {
  let called = false
  return () => {
    if (called) {
      return
    }
    called = true
    fn()
  }
}

/**
 * In-process FIFO write lock keyed by normalized absolute path. It
 * serializes concurrent writers that share a worktree or a non-Git
 * workspace directory (architecture Red Line #3). Scope is the current
 * daemon process — under the single-user, single-daemon local-first model
 * this is the only writer that matters in v1.
 */
export class PathWriteLock {
  /** Per-key chain resolving when every previously issued holder released. */
  private readonly queues = new Map<string, Promise<void>>()
  /** Current holder per key (debugging aid surfaced by `describe`). */
  private readonly holders = new Map<string, string>()

  async acquire(targetPath: string, ownerId: string): Promise<() => void> {
    const key = resolve(targetPath)
    const previous = this.queues.get(key) ?? Promise.resolve()
    let open!: () => void
    const gate = new Promise<void>((releaseGate) => {
      open = once(() => releaseGate())
    })
    const chained = previous.then(() => gate)
    this.queues.set(key, chained)
    await previous
    this.holders.set(key, ownerId)
    return once(() => {
      open()
      if (this.holders.get(key) === ownerId) {
        this.holders.delete(key)
      }
      if (this.queues.get(key) === chained) {
        this.queues.delete(key)
      }
    })
  }

  /** Owner currently holding the lock for `targetPath`, if any. */
  describe(targetPath: string): string | undefined {
    return this.holders.get(resolve(targetPath))
  }
}
