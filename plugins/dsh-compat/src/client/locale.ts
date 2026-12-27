import type { Listenable } from "./types.js"

type Dictionaries = Record<string, Record<string, string>>
type Translate = (key: string, ...args: unknown[]) => string

export interface LocaleSnapshot {
  readonly active: string
  readonly locales: readonly {
    readonly id: string
    readonly label: string
    readonly fallback?: string
  }[]
  readonly revision: number
}

const locales = Object.freeze([
  Object.freeze({ id: "zh", label: "中文", fallback: "en" }),
  Object.freeze({ id: "en", label: "English" }),
])

export class LocaleRuntime {
  private dictionaries = new Map<string, Dictionaries>()
  private bound = new Map<string, Translate>()
  private listeners = new Set<() => void>()
  private snapshot: LocaleSnapshot
  constructor(private store?: Listenable<string>) {
    this.snapshot = Object.freeze({ active: this.read(), locales, revision: 0 })
  }
  private read = () =>
    this.store?.getSnapshot().startsWith("zh") ? "zh" : "en"
  getLocale = () => this.snapshot.active
  getSnapshot = () => this.snapshot
  subscribe = (fn: () => void) => {
    this.listeners.add(fn)
    return () => {
      this.listeners.delete(fn)
    }
  }
  private publish(active = this.snapshot.active) {
    this.snapshot = Object.freeze({
      active,
      locales,
      revision: this.snapshot.revision + 1,
    })
    for (const fn of [...this.listeners]) fn()
  }
  mount = () => {
    const root = globalThis.document?.documentElement
    const previous = root?.getAttribute("lang")
    const sync = () => {
      const active = this.read()
      if (root) root.lang = active === "zh" ? "zh-CN" : active
      if (active !== this.snapshot.active) this.publish(active)
    }
    const off = this.store?.subscribe(sync)
    sync()
    return () => {
      off?.()
      if (previous == null) root?.removeAttribute("lang")
      else root?.setAttribute("lang", previous)
    }
  }
  register = (ns: string, dicts: Dictionaries) => {
    const registry: Dictionaries =
      this.dictionaries.get(ns) ?? Object.create(null)
    const entries = Object.entries(dicts)
    for (const [id] of entries) {
      if (Object.hasOwn(registry, id))
        throw new Error(`Duplicate locale ${ns}/${id}`)
    }
    for (const [id, dict] of entries) registry[id] = dict
    this.dictionaries.set(ns, registry)
    this.publish()
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      for (const [id] of entries) delete registry[id]
      if (
        this.dictionaries.get(ns) === registry &&
        !Object.keys(registry).length
      )
        this.dictionaries.delete(ns)
      this.publish()
    }
  }
  private lookup(ns: string, key: string) {
    const dict = this.dictionaries.get(ns)
    const active = dict?.[this.getLocale()]
    if (active && Object.hasOwn(active, key)) return active[key]
    if (dict?.en && Object.hasOwn(dict.en, key)) return dict.en[key]
    return undefined
  }
  bind = (ns: string): Translate => {
    const cached = this.bound.get(ns)
    if (cached) return cached
    const translate: Translate = (key, ...args) => {
      const text = this.lookup(ns, key) ?? this.lookup("common", key) ?? key
      return text.replace(/\{(\w+)\}/g, (original, token: string) => {
        const arg = args[0]
        const params = arg && typeof arg === "object" ? arg : args
        if (!Object.hasOwn(params, token)) return original
        const value = (params as Record<string, unknown>)[token]
        return value == null ? original : String(value)
      })
    }
    this.bound.set(ns, translate)
    return translate
  }
  resolveText = (text: unknown): string => {
    if (typeof text === "function") return this.resolveText(text())
    if (text && typeof text === "object") {
      const localized = text as Record<string, unknown>
      if (typeof localized.key === "string")
        return this.bind(String(localized.ns ?? localized.namespace ?? ""))(
          localized.key,
        )
      return String(localized[this.getLocale()] ?? localized.en ?? "")
    }
    return String(text ?? "")
  }
}
