import { useAsyncResource as useResource } from "@heph/ui"

export { useKeyedMutation } from "@heph/ui"

// Workbench callers identify resources by their memoized loader.
export function useAsyncResource<T>(load: () => Promise<T>) {
  return useResource(load, { key: load })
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
