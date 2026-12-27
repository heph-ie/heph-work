import type { createRequire } from "./module-registry.js"
import type { ClientRuntimePluginSpec } from "./types.js"

type Factory = (require: ReturnType<typeof createRequire>) => unknown
interface Loader {
  load(registration: { id: string; factory: Factory }): void
  take(id: string): Factory | undefined
}

export function installModuleLoader() {
  const win = window as Window & { __ModuleLoader__?: Loader }
  const factories = new Map<string, Factory>()
  const loader: Loader = win.__ModuleLoader__ ?? {
    load({ id, factory }) {
      factories.set(id, factory)
    },
    take(id) {
      const factory = factories.get(id)
      factories.delete(id)
      return factory
    },
  }
  win.__ModuleLoader__ = loader
  return loader
}

export function createScope() {
  const cleanups = new Set<() => void>()
  let disposed = false
  function cleanup(fn: () => unknown) {
    try {
      const result = fn()
      if (result instanceof Promise)
        result.catch((error) => console.error("DSH cleanup failed", error))
    } catch (error) {
      console.error("DSH cleanup failed", error)
    }
  }
  function track(fn: () => void) {
    if (disposed) cleanup(fn)
    else cleanups.add(fn)
    return () => {
      if (cleanups.delete(fn)) cleanup(fn)
    }
  }
  function dispose() {
    disposed = true
    for (const fn of [...cleanups].reverse()) {
      cleanups.delete(fn)
      cleanup(fn)
    }
  }
  function own(result: unknown) {
    if (typeof result === "function") return track(() => result())
    if (result instanceof Promise) {
      const child = createScope()
      const off = track(child.dispose)
      result.then(child.own).catch((error) => {
        off()
        console.error("DSH effect failed", error)
      })
      return off
    }
  }
  return {
    own,
    track,
    dispose,
    get disposed() {
      return disposed
    },
  }
}
export type Scope = ReturnType<typeof createScope>

export async function loadModule(
  loader: Loader,
  spec: ClientRuntimePluginSpec,
  url: string,
  require: ReturnType<typeof createRequire>,
  scope: Scope,
) {
  const script = document.createElement("script")
  script.src = url
  const existing = new Set(Array.from(document.querySelectorAll("style")))
  const styles = new Set<HTMLStyleElement>()
  const collect = () => {
    for (const style of Array.from(
      document.querySelectorAll<HTMLStyleElement>("style[data-plugin]"),
    )) {
      if (!existing.has(style) && style.dataset.plugin === spec.id)
        styles.add(style)
    }
  }
  scope.track(() => {
    collect()
    for (const style of styles) style.remove()
    script.remove()
    loader.take(spec.id)
  })
  await new Promise<void>((resolve, reject) => {
    script.onload = () => resolve()
    script.onerror = () =>
      reject(new Error(`client module failed to load: ${spec.id}`))
    scope.track(resolve)
    document.head.append(script)
  })
  if (scope.disposed) return
  const factory = loader.take(spec.id)
  if (!factory) throw new Error(`client module "${spec.id}" never registered`)
  const before = new Set(Array.from(document.querySelectorAll("style")))
  let result: unknown
  try {
    result = factory(require)
  } finally {
    // Only synchronous additions can be attributed without a plugin tag.
    for (const style of Array.from(document.querySelectorAll("style")))
      if (!before.has(style)) styles.add(style)
    collect()
  }
  const exported = (await result) as
    | {
        apply?: (ctx: unknown) => unknown
        default?: { apply?: (ctx: unknown) => unknown }
      }
    | undefined
  const plugin = exported?.apply ? exported : exported?.default
  if (typeof plugin?.apply !== "function")
    throw new Error(`client module "${spec.id}" exposes no apply()`)
  return plugin.apply
}
