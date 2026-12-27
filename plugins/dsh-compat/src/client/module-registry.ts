import type { ClientFrontendRuntime } from "@core/workbench-ui"
import { Context, Service } from "cordis"
import * as zod from "zod"
import { resolveClientModule } from "../contracts/registry.js"
import { CommandDirectory } from "../suites/foundation/commands.js"
import { unsupported } from "../suites/unsupported.js"
import { createPrimitives } from "./primitives.js"
import type { Listenable } from "./types.js"

export type FrontendRuntime = ClientFrontendRuntime

class Store<T> {
  private listeners = new Set<() => void>()
  constructor(private value: T) {}
  getSnapshot = () => this.value
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }
  set = (next: T | ((previous: T) => T)) => {
    const value =
      typeof next === "function"
        ? (next as (previous: T) => T)(this.value)
        : next
    if (Object.is(value, this.value)) return
    this.value = value
    for (const fn of [...this.listeners]) fn()
  }
  setSnapshot = this.set
}

interface VirtualOptions {
  count: number
  estimateSize: (index: number) => number
  getScrollElement: () => HTMLElement | null
  getItemKey?: (index: number) => string | number
  overscan?: number
  horizontal?: boolean
}

function virtualizer(react: FrontendRuntime["react"]) {
  return function useVirtualizer(options: VirtualOptions) {
    const {
      count,
      estimateSize,
      getScrollElement,
      getItemKey,
      overscan = 1,
      horizontal,
    } = options
    const [range, setRange] = react.useState({ offset: 0, size: 0 })
    react.useLayoutEffect(() => {
      const el = getScrollElement()
      if (!el) return
      function update() {
        if (!el) return
        const offset = horizontal ? el.scrollLeft : el.scrollTop
        const size = horizontal ? el.clientWidth : el.clientHeight
        setRange((prev) =>
          prev.offset === offset && prev.size === size
            ? prev
            : { offset, size },
        )
      }
      update()
      el.addEventListener("scroll", update)
      const observer =
        typeof ResizeObserver === "function" ? new ResizeObserver(update) : null
      observer?.observe(el)
      return () => {
        el.removeEventListener("scroll", update)
        observer?.disconnect()
      }
    }, [getScrollElement, horizontal])
    let total = 0
    const items = Array.from({ length: count }, (_, index) => {
      const start = total
      const size = estimateSize(index)
      total += size
      return {
        index,
        key: getItemKey?.(index) ?? index,
        start,
        size,
        end: total,
        lane: 0,
      }
    })
    const first = items.findIndex((item) => item.end > range.offset)
    const last = items.findIndex(
      (item) => item.start >= range.offset + range.size,
    )
    const scrollToOffset = (offset: number) => {
      const el = getScrollElement()
      if (!el) return
      if (horizontal) el.scrollLeft = offset
      else el.scrollTop = offset
    }
    return {
      getTotalSize: () => total,
      getVirtualItems: () =>
        items.slice(
          Math.max(0, first - overscan),
          last < 0 ? count : last + overscan,
        ),
      scrollToOffset,
      scrollToIndex: (index: number) =>
        scrollToOffset(items[index]?.start ?? 0),
    }
  }
}

export function createRequire(
  runtime: FrontendRuntime | undefined,
  portal: HTMLElement,
) {
  const modules = new Map<string, unknown>([
    ["@deepseek-ai/cordis", { Context, Service }],
    ["zod", zod],
    [
      "@deepseek-ai/dsh-client-ui-commands",
      { CommandDirectory, apply: () => unsupported("commandUi.apply") },
    ],
    [
      "@deepseek-ai/dsh-client-connection",
      {
        RpcId(id: string) {
          if (typeof id !== "string") throw new TypeError("Expected RPC id")
          return id
        },
        transportError(error: unknown) {
          return {
            ok: false,
            error: {
              code: "gateway/internal",
              message: error instanceof Error ? error.message : String(error),
              details: {},
            },
          }
        },
        installConnection: () => unsupported("connection.installConnection"),
      },
    ],
    ["@deepseek-ai/dsh-client-ui-slots", { defineSlot: <T>(meta: T) => meta }],
  ])
  if (runtime) {
    const { react, reactDOM, jsxRuntime, reactDOMClient } = runtime
    modules.set("react", react)
    modules.set("react/jsx-runtime", jsxRuntime)
    modules.set("react-dom", reactDOM)
    modules.set("react-dom/client", reactDOMClient)
    modules.set(
      "@deepseek-ai/dsh-client-ui-primitives",
      createPrimitives(runtime, portal),
    )
    modules.set("@tanstack/react-virtual", {
      useVirtualizer: virtualizer(react),
    })
    modules.set("@deepseek-ai/dsh-client-store", {
      Store,
      useStore<T>(store: Listenable<T>, selector?: (snapshot: T) => unknown) {
        const snapshot = react.useSyncExternalStore(
          (fn) => store.subscribe(fn),
          () => store.getSnapshot(),
        )
        return selector ? selector(snapshot) : snapshot
      },
    })
  }
  function require(id: string) {
    const descriptor = resolveClientModule(id)
    if (
      descriptor &&
      descriptor.status !== "unsupported" &&
      modules.has(descriptor.id)
    )
      return modules.get(descriptor.id)
    throw Object.assign(new Error(`Unsupported DSH client module "${id}"`), {
      code: "UNSUPPORTED_DSH_CLIENT_MODULE",
      moduleId: id,
    })
  }
  require.async = async (id: string) => {
    throw Object.assign(new Error(`Unsupported DSH require.async("${id}")`), {
      code: "UNSUPPORTED_DSH_ASYNC_REQUIRE",
      moduleId: id,
    })
  }
  return require
}
