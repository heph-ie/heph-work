import { useSyncExternalStore } from "react"
import type { Store } from "./stores.js"

/** Binds a framework-agnostic store snapshot into React. */
export function useStore<T>(store: Store<T>): T {
  return useSyncExternalStore(store.subscribe, store.getSnapshot)
}
