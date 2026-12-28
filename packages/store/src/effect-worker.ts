export const EFFECT_LANES = ["control", "acp", "worktree", "mcp"] as const

export type EffectLane = (typeof EFFECT_LANES)[number]

/** Per-lane limits keyed as `${lane}Concurrency` (e.g. `acpConcurrency`). */
export type LaneConcurrency = Partial<
  Record<`${EffectLane}Concurrency`, number>
>

const DEFAULT_LANE_CONCURRENCY: Record<EffectLane, number> = {
  control: 8,
  acp: 2,
  worktree: 1,
  mcp: 2,
}

type LaneState = {
  concurrency: number
  queue: Array<{ start: () => void; reject: (error: Error) => void }>
  active: number
}

/**
 * Laned FIFO job runner. Each lane drains its own queue under its own
 * concurrency limit, so a stalled `acp` or `worktree` job can never delay
 * the `control` lane (Stop / cancel / gate resolution).
 */
export class EffectWorkerPool {
  private readonly lanes = new Map<EffectLane, LaneState>()
  private readonly inflight = new Set<Promise<void>>()

  private lifecycle: "accepting" | "draining" | "closed" = "accepting"
  private closing?: Promise<void>

  get state() {
    return this.lifecycle
  }

  shutdown(timeoutMs = 5000): Promise<void> {
    if (this.closing) return this.closing
    this.lifecycle = "draining"
    this.closing = this.drain(timeoutMs)
    return this.closing
  }

  private async drain(timeoutMs: number): Promise<void> {
    let timeout: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        this.idle(),
        new Promise<void>((resolve) => {
          timeout = setTimeout(resolve, timeoutMs)
        }),
      ])
    } finally {
      clearTimeout(timeout)
      this.lifecycle = "closed"
      for (const lane of this.lanes.values()) {
        for (const job of lane.queue.splice(0)) {
          job.reject(new Error("Effect worker pool closed"))
        }
      }
    }
  }

  constructor(laneConcurrency: LaneConcurrency = {}) {
    for (const lane of EFFECT_LANES) {
      this.lanes.set(lane, {
        concurrency:
          laneConcurrency[`${lane}Concurrency`] ??
          DEFAULT_LANE_CONCURRENCY[lane],
        queue: [],
        active: 0,
      })
    }
  }

  enqueue<T>(lane: EffectLane, job: () => Promise<T>): Promise<T> {
    if (this.lifecycle !== "accepting") {
      return Promise.reject(new Error(`Effect worker pool ${this.lifecycle}`))
    }
    const state = this.mustLane(lane)
    return new Promise<T>((resolve, reject) => {
      state.queue.push({
        reject,
        start: () => {
          const run = Promise.resolve()
            .then(job)
            .then(
              (value) => {
                // Release the lane slot before the caller's promise settles so
                // `pending()` reads 0 as soon as `await enqueue(...)` returns.
                this.release(state, lane, run)
                resolve(value)
              },
              (error) => {
                this.release(state, lane, run)
                reject(error)
              },
            )
          this.inflight.add(run)
        },
      })
      this.pump(lane)
    })
  }

  /** Outstanding (queued + running) jobs across one lane or all lanes. */
  pending(lane?: EffectLane): number {
    const states = lane ? [this.mustLane(lane)] : [...this.lanes.values()]
    return states.reduce(
      (total, state) => total + state.queue.length + state.active,
      0,
    )
  }

  /** Resolves once every enqueued job has settled. */
  async idle(): Promise<void> {
    while (this.inflight.size > 0) {
      await Promise.all([...this.inflight])
    }
  }

  private mustLane(lane: EffectLane): LaneState {
    const state = this.lanes.get(lane)
    if (!state) {
      throw new Error(`unknown effect lane: ${lane}`)
    }
    return state
  }

  private release(
    state: LaneState,
    lane: EffectLane,
    run: Promise<void>,
  ): void {
    state.active -= 1
    this.inflight.delete(run)
    this.pump(lane)
  }

  private pump(lane: EffectLane): void {
    const state = this.mustLane(lane)
    while (state.active < state.concurrency) {
      // Settles fulfilled: the settle callbacks above never throw, so the
      // chain cannot produce an unhandled rejection.
      const job = state.queue.shift()
      if (!job) {
        break
      }
      state.active += 1
      job.start()
    }
  }
}
