export const DEFAULT_MAX_CONCURRENT_PER_PARENT = 4
export const INITIAL_BACKOFF_MS = 2_000
export const MAX_BACKOFF_MS = 30_000

const RATE_LIMIT_CODES = new Set([
  "429",
  "529",
  "api_error_529",
  "overloaded",
  "provider.rate-limit",
  "rate_limit",
  "serverOverloaded",
  "usage_limit",
])

const RATE_LIMIT_MESSAGE_PATTERN =
  /\b(?:429|529|too many requests|rate[_\s-]?limit(?:ed| exceeded)?|overloaded|usage[_\s-]?limit)\b/i

export interface DelegateLaunchLimiterOptions {
  maxConcurrentPerParent?: number
  initialBackoffMs?: number
  maxBackoffMs?: number
  now?: () => number
}

interface BackoffState {
  attempts: number
  blockedUntil: number
}

interface Waiter {
  wake: () => void
  reject: (error: Error) => void
  cleanup: () => void
}

function disposedError(): Error {
  return new Error("delegate launch limiter disposed")
}

function abortError(signal: AbortSignal): Error {
  const reason: unknown = signal.reason
  if (reason instanceof Error) return reason
  return new Error(
    typeof reason === "string" && reason.length > 0
      ? reason
      : "delegate launch aborted",
  )
}

/**
 * Recognizes provider pressure / rate-limit errors (429, 529, rate_limit,
 * overloaded, usage_limit) from structured fields or error message text.
 */
export function isRateLimitError(error: unknown): boolean {
  if (error === null || error === undefined) return false
  if (typeof error === "string") {
    return RATE_LIMIT_MESSAGE_PATTERN.test(error)
  }
  if (typeof error === "object") {
    const record = error as Record<string, unknown>
    const status = record.status ?? record.statusCode
    if (status === 429 || status === 529) return true
    if (typeof record.code === "string" && RATE_LIMIT_CODES.has(record.code)) {
      return true
    }
    if (
      typeof record.class === "string" &&
      RATE_LIMIT_CODES.has(record.class)
    ) {
      return true
    }
    if (
      typeof record.message === "string" &&
      RATE_LIMIT_MESSAGE_PATTERN.test(record.message)
    ) {
      return true
    }
    if (record.cause !== undefined && record.cause !== error) {
      return isRateLimitError(record.cause)
    }
  }
  return false
}

/**
 * Lightweight concurrency & adaptive backoff gate for background delegated
 * launches ONLY (foreground human turns never pass through this limiter).
 */
export class DelegateLaunchLimiter {
  private readonly maxConcurrentPerParent: number
  private readonly initialBackoffMs: number
  private readonly maxBackoffMs: number
  private readonly now: () => number
  private readonly activeByParent = new Map<string, number>()
  private readonly waitersByParent = new Map<string, Set<Waiter>>()
  private readonly backoffByProvider = new Map<string, BackoffState>()
  private readonly sleepWaiters = new Set<Waiter>()
  private readonly timers = new Set<ReturnType<typeof setTimeout>>()
  private disposed = false

  constructor(options: DelegateLaunchLimiterOptions = {}) {
    this.maxConcurrentPerParent = Math.max(
      1,
      options.maxConcurrentPerParent ?? DEFAULT_MAX_CONCURRENT_PER_PARENT,
    )
    this.initialBackoffMs = Math.max(
      1,
      options.initialBackoffMs ?? INITIAL_BACKOFF_MS,
    )
    this.maxBackoffMs = Math.max(
      this.initialBackoffMs,
      options.maxBackoffMs ?? MAX_BACKOFF_MS,
    )
    this.now = options.now ?? Date.now
  }

  activeCount(parentThreadId: string): number {
    return this.activeByParent.get(parentThreadId) ?? 0
  }

  getBackoffRemainingMs(providerId: string): number {
    const state = this.backoffByProvider.get(providerId)
    if (!state) return 0
    return Math.max(0, state.blockedUntil - this.now())
  }

  /**
   * Records a delegated launch error. Returns true and applies exponential
   * backoff (starting at 2s, capped at 30s) when the error signals rate
   * limiting or provider overload.
   */
  recordError(providerId: string, error: unknown): boolean {
    if (!isRateLimitError(error)) return false
    const now = this.now()
    const prev = this.backoffByProvider.get(providerId)
    const attempts = (prev?.attempts ?? 0) + 1
    const delay = Math.min(
      this.maxBackoffMs,
      this.initialBackoffMs * 2 ** (attempts - 1),
    )
    this.backoffByProvider.set(providerId, {
      attempts,
      blockedUntil: Math.max(prev?.blockedUntil ?? 0, now + delay),
    })
    return true
  }

  /**
   * Clears or relaxes backoff after a successful delegated launch completes
   * past any active pressure deadline.
   */
  recordSuccess(providerId: string): void {
    const state = this.backoffByProvider.get(providerId)
    if (!state) return
    if (this.now() < state.blockedUntil) return
    if (state.attempts <= 1) {
      this.backoffByProvider.delete(providerId)
    } else {
      this.backoffByProvider.set(providerId, {
        attempts: state.attempts - 1,
        blockedUntil: 0,
      })
    }
  }

  async acquire(
    parentThreadId: string,
    providerId: string,
    signal?: AbortSignal,
  ): Promise<() => void> {
    while (true) {
      if (this.disposed) throw disposedError()
      if (signal?.aborted) throw abortError(signal)

      const backoffMs = this.getBackoffRemainingMs(providerId)
      if (backoffMs > 0) {
        await this.sleep(backoffMs, signal)
        continue
      }

      const active = this.activeByParent.get(parentThreadId) ?? 0
      if (active >= this.maxConcurrentPerParent) {
        await this.waitForSlot(parentThreadId, signal)
        continue
      }

      this.activeByParent.set(parentThreadId, active + 1)
      let released = false
      return () => {
        if (released) return
        released = true
        const current = this.activeByParent.get(parentThreadId) ?? 0
        if (current <= 1) {
          this.activeByParent.delete(parentThreadId)
        } else {
          this.activeByParent.set(parentThreadId, current - 1)
        }
        this.wakeNextSlot(parentThreadId)
      }
    }
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    const error = disposedError()
    for (const timer of this.timers) {
      clearTimeout(timer)
    }
    this.timers.clear()
    for (const waiter of [...this.sleepWaiters]) {
      waiter.cleanup()
      waiter.reject(error)
    }
    this.sleepWaiters.clear()
    for (const waiters of this.waitersByParent.values()) {
      for (const waiter of [...waiters]) {
        waiter.cleanup()
        waiter.reject(error)
      }
    }
    this.waitersByParent.clear()
  }

  private wakeNextSlot(parentThreadId: string): void {
    const waiters = this.waitersByParent.get(parentThreadId)
    if (!waiters || waiters.size === 0) return
    const next = waiters.values().next().value
    if (!next) return
    waiters.delete(next)
    if (waiters.size === 0) this.waitersByParent.delete(parentThreadId)
    next.cleanup()
    next.wake()
  }

  private sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const onAbort = () => {
        cleanup()
        reject(signal ? abortError(signal) : new Error("aborted"))
      }
      const cleanup = () => {
        if (timer !== undefined) {
          clearTimeout(timer)
          this.timers.delete(timer)
          timer = undefined
        }
        signal?.removeEventListener("abort", onAbort)
        this.sleepWaiters.delete(waiter)
      }
      const waiter: Waiter = {
        wake: () => {
          cleanup()
          resolve()
        },
        reject: (error) => {
          cleanup()
          reject(error)
        },
        cleanup,
      }
      this.sleepWaiters.add(waiter)
      signal?.addEventListener("abort", onAbort, { once: true })
      timer = setTimeout(() => {
        cleanup()
        resolve()
      }, ms)
      timer.unref()
      this.timers.add(timer)
    })
  }

  private waitForSlot(
    parentThreadId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const waiters = this.waitersByParent.get(parentThreadId) ?? new Set()
      const onAbort = () => {
        cleanup()
        reject(signal ? abortError(signal) : new Error("aborted"))
      }
      const cleanup = () => {
        signal?.removeEventListener("abort", onAbort)
        waiters.delete(waiter)
        if (waiters.size === 0) this.waitersByParent.delete(parentThreadId)
      }
      const waiter: Waiter = {
        wake: () => {
          cleanup()
          resolve()
        },
        reject: (error) => {
          cleanup()
          reject(error)
        },
        cleanup,
      }
      waiters.add(waiter)
      this.waitersByParent.set(parentThreadId, waiters)
      signal?.addEventListener("abort", onAbort, { once: true })
    })
  }
}
