import type { Listenable } from "./types.js"

export interface ThemeSnapshot {
  readonly mode: "light" | "dark"
  readonly resolved: "light" | "dark"
  readonly dark: boolean
}

function snapshot(mode: ThemeSnapshot["mode"]): ThemeSnapshot {
  return Object.freeze({ mode, resolved: mode, dark: mode === "dark" })
}

export function createTheme(store?: Listenable<string>) {
  const root = document.documentElement
  const media = window.matchMedia?.("(prefers-color-scheme: dark)")
  const listeners = new Set<() => void>()
  const read = () => {
    const mode = store?.getSnapshot() ?? root.dataset.theme
    if (mode === "dark" || mode === "light") return mode
    return root.classList.contains("dark") || media?.matches ? "dark" : "light"
  }
  let current = snapshot(read())
  const theme = Object.freeze({
    getSnapshot: () => current,
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
  })
  function mount() {
    const attr = "data-ds-dark-theme"
    const previous = document.body.getAttribute(attr)
    const sync = () => {
      const next = read()
      document.body.toggleAttribute(attr, next === "dark")
      if (next === current.mode) return
      current = snapshot(next)
      for (const fn of [...listeners]) fn()
    }
    sync()
    const observer = new MutationObserver(sync)
    if (!store) {
      observer.observe(root, { attributeFilter: ["class", "data-theme"] })
      media?.addEventListener("change", sync)
    }
    const off = store?.subscribe(sync)
    return () => {
      off?.()
      observer.disconnect()
      media?.removeEventListener("change", sync)
      if (previous === null) document.body.removeAttribute(attr)
      else document.body.setAttribute(attr, previous)
    }
  }
  return { theme, mount }
}
