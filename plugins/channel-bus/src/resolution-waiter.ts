interface Listener<T> {
  resolve(value: T): void
  reject(error: unknown): void
}

/** Notifications fan out by key. Each caller owns its deadline and cancellation. */
export class ResolutionWaiter<T> {
  private readonly pending = new Map<string, Set<Listener<T>>>()
  private disposed = false

  constructor(
    private readonly disposalError: (id: string) => Error = () =>
      new Error("waiter disposed"),
  ) {}

  wait(
    id: string,
    { signal, timeoutMs }: { signal?: AbortSignal; timeoutMs?: number } = {},
  ): Promise<T> {
    if (this.disposed) return Promise.reject(this.disposalError(id))
    if (signal?.aborted) return Promise.reject(signal.reason)
    return new Promise<T>((resolve, reject) => {
      const listeners = this.pending.get(id) ?? new Set<Listener<T>>()
      let timer: ReturnType<typeof setTimeout> | undefined
      const abort = () => listener.reject(signal?.reason)
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer)
        signal?.removeEventListener("abort", abort)
        listeners.delete(listener)
        if (!listeners.size) this.pending.delete(id)
      }
      const listener: Listener<T> = {
        resolve(value) {
          cleanup()
          resolve(value)
        },
        reject(error) {
          cleanup()
          reject(error)
        },
      }
      listeners.add(listener)
      this.pending.set(id, listeners)
      signal?.addEventListener("abort", abort, { once: true })
      if (timeoutMs !== undefined) {
        timer = setTimeout(
          () =>
            listener.reject(new DOMException("Wait timed out", "TimeoutError")),
          timeoutMs,
        )
        timer.unref()
      }
    })
  }

  resolve(id: string, value: T): boolean {
    const listeners = this.pending.get(id)
    if (!listeners) return false
    for (const listener of listeners) listener.resolve(value)
    return true
  }

  reject(id: string, error: unknown): void {
    const listeners = this.pending.get(id)
    if (listeners) for (const listener of listeners) listener.reject(error)
  }

  dispose(): void {
    this.disposed = true
    for (const id of this.pending.keys())
      this.reject(id, this.disposalError(id))
  }
}
