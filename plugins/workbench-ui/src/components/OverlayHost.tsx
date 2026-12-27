import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useSyncExternalStore,
} from "react"
import { useApp } from "../app-context.js"
import type { OverlaySpec } from "../client-kernel.js"
import { useStore, useUiSlots } from "../hooks.js"
import { createStore } from "../stores.js"
import { SlotMount } from "./SlotMount.js"

export const CompactChrome = createContext(false)

const alwaysActive = createStore(true)

function Overlay({ slot }: { slot: OverlaySpec }) {
  const compact = useContext(CompactChrome)
  const active = useStore(slot.active ?? alwaysActive)
  if (!active) return null
  // Clip fixed-position plugin children below the 8px inset and 46px header.
  return (
    <SlotMount
      mount={slot.mount}
      className={`absolute inset-x-0 bottom-0 [&>*]:pointer-events-auto ${compact ? "top-[54px] [clip-path:inset(0)]" : "top-0"}`}
    />
  )
}

export function OverlayHost({ children }: { children: ReactNode }) {
  const { ui, shellLayout, sidebarMode } = useApp()
  const slots = useUiSlots(ui, "overlay")
  const subscribe = useCallback(
    (notify: () => void) => {
      const unsubscribers = [
        shellLayout?.chromeMode.subscribe(notify),
        ...slots.map((slot) => slot.active?.subscribe(notify)),
      ]
      return () => {
        for (const unsubscribe of unsubscribers) unsubscribe?.()
      }
    },
    [slots, shellLayout],
  )
  const compact = useSyncExternalStore(
    subscribe,
    () =>
      shellLayout?.chromeMode.getSnapshot() === "shared-compact" ||
      slots.some(
        (slot) =>
          slot.chromeMode === "shared-compact" &&
          (slot.active?.getSnapshot() ?? true),
      ),
  )
  return (
    <CompactChrome value={compact}>
      {children}
      {slots.length > 0 && (
        <div
          className="pointer-events-none fixed inset-0 z-20"
          data-testid="overlay-host"
          hidden={sidebarMode === "settings"}
        >
          {slots.map((slot) => (
            <Overlay key={slot.id} slot={slot} />
          ))}
        </div>
      )}
    </CompactChrome>
  )
}
