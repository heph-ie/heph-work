import { canonicalizeExistingAncestor as lockKey } from "@heph/node-kit/fs"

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
    return this.acquireKey(lockKey(targetPath), ownerId)
  }

  private async acquireKey(key: string, ownerId: string) {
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

  /** Snapshot all keys before waiting. Re-resolving an alias mid-acquire
   * could change the order or acquire a key already held by this caller. */
  async withWriteLocks<T>(
    targetPaths: readonly string[],
    ownerId: string,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    const paths = targetPaths.map(lockKey)
    const releases: (() => void)[] = []
    try {
      for (const key of [...new Set(paths)].sort()) {
        releases.push(await this.acquireKey(key, ownerId))
      }
      if (targetPaths.some((path, i) => lockKey(path) !== paths[i]))
        throw new Error("Write lock target changed")
      return await fn()
    } finally {
      for (const release of releases.reverse()) release()
    }
  }

  isLocked(targetPath: string) {
    return this.queues.has(lockKey(targetPath))
  }

  async withWriteLock<T>(
    targetPath: string,
    ownerId: string,
    fn: () => Promise<T> | T,
  ): Promise<T> {
    const release = await this.acquire(targetPath, ownerId)
    try {
      return await fn()
    } finally {
      release()
    }
  }

  /** Owner currently holding the lock for `targetPath`, if any. */
  describe(targetPath: string): string | undefined {
    return this.holders.get(lockKey(targetPath))
  }
}
