import { useCallback, useSyncExternalStore } from "react"
import type { UiService, UiSlotKind, UiSlotRegistry } from "./client-kernel.js"
import type { Store } from "./stores.js"

/** Binds a framework-agnostic store snapshot into React. */
export function useStore<T>(
  store: Pick<Store<T>, "getSnapshot" | "subscribe">,
): T {
  return useSyncExternalStore(store.subscribe, store.getSnapshot)
}

const emptySlots: readonly never[] = []

export function useUiSlots<K extends UiSlotKind>(
  ui: UiService | undefined,
  kind: K,
): readonly UiSlotRegistry[K][] {
  const subscribe = useCallback(
    (notify: () => void) => ui?.subscribe(notify) ?? (() => {}),
    [ui],
  )
  return useSyncExternalStore(subscribe, () => ui?.get(kind) ?? emptySlots)
}
