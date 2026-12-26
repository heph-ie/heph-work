import { useStore } from "../hooks.js"
import { createStore, type Store } from "../stores.js"

export type ToastTone = "neutral" | "done" | "warn" | "fail"

export interface ToastItem {
  id: string
  title: string
  description?: string
  tone?: ToastTone
}

export interface ToastController {
  show(input: Omit<ToastItem, "id"> & { durationMs?: number }): string
  dismiss(id: string): void
  clear(): void
  store: Store<ToastItem[]>
}

const DEFAULT_DURATION_MS = 2800

const TONE_DOT: Record<ToastTone, string> = {
  neutral: "bg-[var(--status-idle-dot)]",
  done: "bg-[var(--status-done-dot)]",
  warn: "bg-[var(--status-warn-dot)]",
  fail: "bg-[var(--status-fail-dot)]",
}

export function createToastController(): ToastController {
  const store = createStore<ToastItem[]>([])
  const timers = new Map<string, ReturnType<typeof setTimeout>>()
  let seq = 0

  function dismiss(id: string): void {
    const timer = timers.get(id)
    if (timer !== undefined) {
      clearTimeout(timer)
      timers.delete(id)
    }
    store.set((prev) => {
      const next = prev.filter((item) => item.id !== id)
      return next.length === prev.length ? prev : next
    })
  }

  function show(
    input: Omit<ToastItem, "id"> & { durationMs?: number },
  ): string {
    seq += 1
    const id = `toast-${seq}`
    const item: ToastItem = {
      id,
      title: input.title,
      description: input.description,
      tone: input.tone ?? "neutral",
    }
    store.set((prev) => [...prev, item])
    const durationMs = input.durationMs ?? DEFAULT_DURATION_MS
    if (durationMs > 0 && Number.isFinite(durationMs)) {
      const timer = setTimeout(() => {
        timers.delete(id)
        dismiss(id)
      }, durationMs)
      timers.set(id, timer)
    }
    return id
  }

  function clear(): void {
    for (const timer of timers.values()) {
      clearTimeout(timer)
    }
    timers.clear()
    store.set((prev) => (prev.length === 0 ? prev : []))
  }

  return {
    show,
    dismiss,
    clear,
    store,
  }
}

/**
 * Toaster: bottom-right floating stack of hairline
 * surface cards with Morandi status dot, title, optional description,
 * and close button.
 */
export function Toaster({ controller }: { controller: ToastController }) {
  const items = useStore(controller.store)

  if (items.length === 0) {
    return null
  }

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed right-4 bottom-4 z-50 flex w-[320px] max-w-[calc(100vw-2rem)] flex-col gap-2"
      data-testid="toaster"
    >
      {items.map((item) => {
        const tone = item.tone ?? "neutral"
        return (
          <div
            className="pointer-events-auto flex animate-[heph-toast-in_180ms_var(--ease-out)] items-start gap-2.5 rounded-[var(--r-md)] bg-surface px-3 py-2.5 shadow-[var(--shadow-popover)]"
            data-toast-id={item.id}
            data-tone={tone}
            key={item.id}
            role="status"
          >
            <span
              aria-hidden="true"
              className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${TONE_DOT[tone]}`}
            />
            <div className="min-w-0 flex-1">
              <div className="text-[13px] font-medium leading-snug text-ink-primary">
                {item.title}
              </div>
              {item.description ? (
                <div className="mt-0.5 text-[12px] leading-snug text-ink-secondary">
                  {item.description}
                </div>
              ) : null}
            </div>
            <button
              aria-label="Dismiss"
              className="inline-flex h-5 w-5 shrink-0 cursor-pointer items-center justify-center rounded-[var(--r-sm)] text-[14px] leading-none text-ink-muted transition-colors duration-[var(--t-fast)] hover:bg-hover hover:text-ink-primary"
              onClick={() => controller.dismiss(item.id)}
              type="button"
            >
              ×
            </button>
          </div>
        )
      })}
    </div>
  )
}
