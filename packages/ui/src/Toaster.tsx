import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from "lucide-react"
import { useSyncExternalStore } from "react"
import { createPortal } from "react-dom"
import { Button } from "./Button.js"

export interface SubscribableStore<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
  set(updater: (prev: T) => T): void
}

function createStore<T>(initial: T): SubscribableStore<T> {
  let snapshot = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(updater) {
      const next = updater(snapshot)
      if (Object.is(next, snapshot)) return
      snapshot = next
      for (const listener of [...listeners]) listener()
    },
  }
}

export type ToastTone = "neutral" | "done" | "warn" | "fail"

export interface ToastItem {
  action?: { label: string; onClick: () => void }
  id: string
  title: string
  description?: string
  tone?: ToastTone
}

type ToastInput = Omit<ToastItem, "id"> & { id?: string; durationMs?: number }
type PauseReason = "hover" | "focus"

interface ToastTimer {
  handle?: ReturnType<typeof setTimeout>
  remaining: number
  started: number
  paused: Set<PauseReason>
}

export interface ToastController {
  show(input: ToastInput): string
  setPaused(id: string, reason: PauseReason, paused: boolean): void
  dismiss(id: string): void
  clear(): void
  store: SubscribableStore<ToastItem[]>
}

const TONES = {
  neutral: { Icon: Info, color: "var(--status-idle-dot)" },
  done: { Icon: CheckCircle2, color: "var(--status-done-dot)" },
  warn: { Icon: AlertTriangle, color: "var(--status-warn-dot)" },
  fail: { Icon: AlertCircle, color: "var(--status-fail-dot)" },
}

export function createToastController(): ToastController {
  const store = createStore<ToastItem[]>([])
  const timers = new Map<string, ToastTimer>()
  let seq = 0

  function dismiss(id: string): void {
    if (!timers.has(id)) return
    clearTimeout(timers.get(id)?.handle)
    timers.delete(id)
    store.set((prev) => prev.filter((item) => item.id !== id))
  }

  function start(id: string, timer: ToastTimer) {
    if (timer.paused.size || !Number.isFinite(timer.remaining)) return
    timer.started = performance.now()
    timer.handle = setTimeout(() => dismiss(id), timer.remaining)
  }

  function setPaused(id: string, reason: PauseReason, paused: boolean) {
    const timer = timers.get(id)
    if (!timer) return
    if (paused) {
      timer.paused.add(reason)
      if (timer.handle !== undefined) {
        clearTimeout(timer.handle)
        timer.handle = undefined
        timer.remaining -= performance.now() - timer.started
      }
    } else if (timer.paused.delete(reason)) {
      start(id, timer)
    }
  }

  function show(input: ToastInput): string {
    let id = input.id
    if (id === undefined) {
      do {
        id = `toast-${++seq}`
      } while (timers.has(id))
    }
    const { title, description, tone = "neutral", durationMs = 2800 } = input
    const item = { id, title, description, tone, action: input.action }
    const previous = timers.get(id)
    clearTimeout(previous?.handle)
    const timer: ToastTimer = {
      remaining: durationMs > 0 ? durationMs : Infinity,
      started: 0,
      paused: previous?.paused ?? new Set(),
    }
    timers.set(id, timer)
    start(id, timer)
    store.set((prev) =>
      previous
        ? prev.map((entry) => (entry.id === id ? item : entry))
        : [...prev, item],
    )
    return id
  }

  function clear(): void {
    for (const timer of timers.values()) clearTimeout(timer.handle)
    timers.clear()
    store.set((prev) => (prev.length === 0 ? prev : []))
  }

  return { show, setPaused, dismiss, clear, store }
}

export function Toaster({
  controller,
  dismissLabel = "Dismiss",
}: {
  controller: ToastController
  dismissLabel?: string
}) {
  const { subscribe, getSnapshot } = controller.store
  const items = useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  if (typeof document === "undefined" || items.length === 0) {
    return null
  }

  return createPortal(
    <div
      aria-live="polite"
      className="pointer-events-none fixed right-4 bottom-4 z-[70] flex max-w-[calc(100vw-2rem)] flex-col items-end gap-2"
      data-testid="toaster"
    >
      {items.map((item) => {
        const tone = item.tone ?? "neutral"
        const { Icon, color } = TONES[tone]
        return (
          <div
            className="pointer-events-auto flex w-auto min-w-[160px] max-w-[340px] animate-[heph-toast-in_180ms_var(--ease-out)] items-start gap-2.5 rounded-[var(--r-md)] border border-hairline bg-surface px-3 py-2.5 shadow-[var(--shadow-popover)]"
            data-toast-id={item.id}
            data-tone={tone}
            key={item.id}
            onMouseEnter={() => controller.setPaused(item.id, "hover", true)}
            onMouseLeave={() => controller.setPaused(item.id, "hover", false)}
            onFocus={() => controller.setPaused(item.id, "focus", true)}
            onBlur={() => controller.setPaused(item.id, "focus", false)}
            role="status"
          >
            <Icon
              aria-hidden="true"
              className="mt-0.5 shrink-0"
              color={color}
              size={15}
              strokeWidth={1.9}
            />
            <div className="min-w-0 flex-auto wrap-anywhere">
              <div className="text-ui font-medium leading-snug text-ink-primary">
                {item.title}
              </div>
              {item.description ? (
                <div className="mt-0.5 text-label leading-snug text-ink-secondary">
                  {item.description}
                </div>
              ) : null}
            </div>
            {item.action && (
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  controller.dismiss(item.id)
                  item.action?.onClick()
                }}
              >
                {item.action.label}
              </Button>
            )}
            <button
              aria-label={dismissLabel}
              className="inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[var(--r-sm)] text-body leading-none text-ink-muted transition-colors duration-[var(--t-fast)] hover:bg-hover hover:text-ink-primary"
              onClick={() => controller.dismiss(item.id)}
              type="button"
            >
              <X aria-hidden="true" size={13} strokeWidth={1.9} />
            </button>
          </div>
        )
      })}
    </div>,
    document.body,
  )
}
