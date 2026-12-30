import { useCallback, useLayoutEffect, useRef, useState } from "react"

export function formatErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : String(error)
}

export type Resource<T> =
  | { status: "idle" | "loading"; data?: undefined; error?: undefined }
  | { status: "ready" | "refreshing"; data: T; error?: undefined }
  | { status: "failed"; data?: T; error: unknown }

interface ResourceOptions {
  key?: unknown
  pollMs?: number
  enabled?: boolean
}

/** Change key to select a new resource. Inline loaders use the latest closure. */
export function useAsyncResource<T>(
  load: (context: { signal: AbortSignal }) => Promise<T>,
  { key, pollMs, enabled = true }: ResourceOptions = {},
) {
  const identity = useRef(key)
  const loader = useRef(load)
  const request = useRef<() => Promise<void>>(undefined)
  const [state, setState] = useState<Resource<T>>({ status: "idle" })
  useLayoutEffect(() => {
    loader.current = load
  }, [load])

  useLayoutEffect(() => {
    if (!enabled || !Object.is(identity.current, key))
      setState({ status: "idle" })
    identity.current = key
    if (!enabled) return
    let generation = 0
    let controller: AbortController | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    let active: Promise<void> | undefined
    let queued: Promise<void> | undefined
    const polling = pollMs !== undefined && pollMs > 0

    async function fetchData(id: number, signal: AbortSignal) {
      setState((prev) =>
        prev.data === undefined
          ? { status: "loading" }
          : { status: "refreshing", data: prev.data },
      )
      try {
        const data = await loader.current({ signal })
        if (id === generation) setState({ status: "ready", data })
      } catch (error) {
        if (id === generation)
          setState((prev) => ({ status: "failed", error, data: prev.data }))
      }
    }

    function start(): Promise<void> {
      clearTimeout(timer)
      const id = ++generation
      controller?.abort()
      controller = new AbortController()
      active = fetchData(id, controller.signal).then(() => {
        if (id !== generation) return
        active = undefined
        if (polling) timer = setTimeout(start, pollMs)
      })
      return active
    }

    request.current = () => {
      if (!polling || !active) return start()
      // Coalesce refreshes during a poll and discard its pre-mutation result.
      if (!queued) {
        const id = ++generation
        queued = active.then(() => {
          queued = undefined
          if (id === generation) return start()
        })
      }
      return queued
    }
    void start()
    return () => {
      generation++
      clearTimeout(timer)
      request.current = undefined
      controller?.abort()
    }
  }, [enabled, key, pollMs])
  const refresh = useCallback(
    () => request.current?.() ?? Promise.resolve(),
    [],
  )
  const visible: Resource<T> =
    enabled && Object.is(identity.current, key) ? state : { status: "idle" }
  return { ...visible, refresh }
}

export function useKeyedMutation<K = string>() {
  const active = useRef(new Map<K, symbol>())
  const mounted = useRef(true)
  const [pendingKeys, setPending] = useState<ReadonlySet<K>>(() => new Set())
  const [error, setError] = useState<unknown>()
  useLayoutEffect(() => {
    mounted.current = true
    const keys = active.current
    return () => {
      mounted.current = false
      keys.clear()
    }
  }, [])
  const run = useCallback(async <T>(key: K, fn: () => Promise<T>) => {
    const keys = active.current
    if (!mounted.current || keys.has(key)) return
    const token = Symbol()
    keys.set(key, token)
    setPending(new Set(keys.keys()))
    setError(undefined)
    try {
      const result = await fn()
      if (keys.get(key) === token) return result
    } catch (reason) {
      if (keys.get(key) !== token) return
      setError(() => reason)
      throw reason
    } finally {
      if (keys.get(key) === token) {
        keys.delete(key)
        setPending(new Set(keys.keys()))
      }
    }
  }, [])
  return {
    pendingKeys,
    isPending: (key: K) => pendingKeys.has(key),
    run,
    error,
  }
}
