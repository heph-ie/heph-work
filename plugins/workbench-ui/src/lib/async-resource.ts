import { useCallback, useEffect, useRef, useState } from "react"

type Resource<T> =
  | { status: "idle" | "loading"; data?: undefined; error?: undefined }
  | { status: "ready" | "refreshing"; data: T; error?: undefined }
  | { status: "failed"; data?: T; error: unknown }

/** Keep load stable until its resource identity changes. */
export function useAsyncResource<T>(load: () => Promise<T>) {
  const generation = useRef(0)
  const [state, setState] = useState<Resource<T>>({ status: "idle" })
  const refresh = useCallback(async () => {
    const id = ++generation.current
    setState((prev) =>
      prev.data === undefined
        ? { status: "loading" }
        : { status: "refreshing", data: prev.data },
    )
    try {
      const data = await load()
      if (id === generation.current) setState({ status: "ready", data })
    } catch (error) {
      if (id === generation.current)
        setState((prev) => ({ status: "failed", error, data: prev.data }))
    }
  }, [load])
  useEffect(() => {
    setState({ status: "idle" })
    void refresh()
    return () => {
      generation.current++
    }
  }, [refresh])
  return { ...state, refresh }
}

export function useKeyedMutation<K>() {
  const active = useRef(new Set<K>())
  const [pendingKeys, setPending] = useState<ReadonlySet<K>>(() => new Set())
  const run = useCallback(async <T>(key: K, fn: () => Promise<T>) => {
    const keys = active.current
    if (keys.has(key)) return
    keys.add(key)
    setPending(new Set(keys))
    try {
      return await fn()
    } finally {
      keys.delete(key)
      setPending(new Set(keys))
    }
  }, [])
  return { pendingKeys, isPending: (key: K) => pendingKeys.has(key), run }
}

export const TypedStorage = {
  get<T>(key: string, parse: (raw: string) => T, fallback: T): T {
    try {
      const raw = window.localStorage.getItem(key)
      return raw === null ? fallback : parse(raw)
    } catch {
      return fallback
    }
  },
  set(key: string, value: string) {
    try {
      window.localStorage.setItem(key, value)
    } catch {
      // Storage can be blocked or full. Keep the in-memory preference.
    }
  },
  remove(key: string) {
    try {
      window.localStorage.removeItem(key)
    } catch {
      // Storage can be blocked.
    }
  },
}
