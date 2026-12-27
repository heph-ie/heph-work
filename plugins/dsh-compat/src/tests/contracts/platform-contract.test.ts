// @vitest-environment jsdom
import { createRequire } from "node:module"
import path from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { LocaleRuntime } from "../../client/locale.js"
import { createTheme } from "../../client/theme.js"
import { Context, Fiber, ForkScope } from "../../host/peers/cordis.js"
import home from "../../host/peers/dsh-home-paths.js"
import {
  installSettingsSection,
  settingsNamespace,
} from "../../host/peers/dsh-settings.js"
import Schema, { z } from "../../host/peers/schemastery.js"

function store(value: string) {
  const listeners = new Set<() => void>()
  return {
    listeners,
    getSnapshot: () => value,
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    emit(next: string) {
      value = next
      for (const fn of listeners) fn()
    },
  }
}

afterEach(() => {
  vi.unstubAllEnvs()
  document.documentElement.removeAttribute("lang")
  document.body.removeAttribute("data-ds-dark-theme")
})

it("publishes stable locale revisions and restores the host language", () => {
  const root = document.documentElement
  root.lang = "fr"
  const source = store("zh-CN")
  const locale = new LocaleRuntime(source)
  const unmount = locale.mount()
  const listener = vi.fn()
  const off = locale.subscribe(listener)
  const first = locale.getSnapshot()
  expect(first).toEqual({
    active: "zh",
    locales: [
      { id: "zh", label: "中文", fallback: "en" },
      { id: "en", label: "English" },
    ],
    revision: 0,
  })
  expect(root.lang).toBe("zh-CN")
  source.emit("zh")
  expect(locale.getSnapshot()).toBe(first)
  expect(listener).not.toHaveBeenCalled()
  const t = locale.bind("page")
  const common = locale.register("common", {
    zh: { title: "共用", cancel: "取消" },
    en: { save: "Save" },
  })
  expect(locale.getSnapshot().revision).toBe(1)
  const remove = locale.register("page", {
    zh: { greet: "你好 {name}" },
    en: { title: "Title", greet: "Hi {name}" },
  })
  expect(locale.getSnapshot().revision).toBe(2)
  expect(locale.bind("page")).toBe(t)
  expect(t("greet", { name: "Li" })).toBe("你好 Li")
  expect(t("title")).toBe("Title")
  expect(t("cancel")).toBe("取消")
  expect(t("save")).toBe("Save")
  expect(t("missing")).toBe("missing")
  expect(locale.resolveText("plain")).toBe("plain")
  expect(locale.resolveText({ zh: "", en: "English" })).toBe("")
  expect(locale.resolveText({ en: "English" })).toBe("English")
  source.emit("en")
  expect(root.lang).toBe("en")
  expect(locale.getLocale()).toBe("en")
  expect(locale.getSnapshot().revision).toBe(3)
  expect(t("greet", { name: "Li" })).toBe("Hi Li")
  expect(t("cancel")).toBe("cancel")
  off()
  remove()
  remove()
  common()
  expect(t("title")).toBe("title")
  expect(t("save")).toBe("save")
  expect(locale.getSnapshot().revision).toBe(5)
  expect(listener).toHaveBeenCalledTimes(3)
  unmount()
  source.emit("zh")
  expect(source.listeners.size).toBe(0)
  expect(root.lang).toBe("fr")
})

it.each([null, "host"])(
  "restores the original dark attribute %s",
  (previous) => {
    const attr = "data-ds-dark-theme"
    if (previous !== null) document.body.setAttribute(attr, previous)
    const source = store("light")
    const { theme, mount } = createTheme(source)
    const unmount = mount()
    expect(theme).not.toHaveProperty("setTheme")
    const listener = vi.fn()
    const off = theme.subscribe(listener)
    const initial = theme.getSnapshot()
    expect(initial).toEqual({ mode: "light", resolved: "light", dark: false })
    expect(document.body.hasAttribute(attr)).toBe(false)
    source.emit("light")
    expect(theme.getSnapshot()).toBe(initial)
    source.emit("dark")
    const dark = theme.getSnapshot()
    expect(dark).toEqual({ mode: "dark", resolved: "dark", dark: true })
    expect(Object.isFrozen(dark)).toBe(true)
    expect(theme.getSnapshot()).toBe(dark)
    expect(document.body.hasAttribute(attr)).toBe(true)
    off()
    source.emit("light")
    expect(listener).toHaveBeenCalledOnce()
    unmount()
    source.emit("dark")
    expect(source.listeners.size).toBe(0)
    expect(document.body.getAttribute(attr)).toBe(previous)
  },
)

it("provides Cordis lifecycle and callable schema peers", () => {
  expect(ForkScope).toBe(Fiber)
  const ctx = new Context()
  const cleanup = vi.fn()
  const dispose = ctx.effect(() => cleanup)
  dispose()
  expect(cleanup).toHaveBeenCalledOnce()
  expect(z).toBe(Schema)
  const field = Schema.boolean().default(true).description("Enabled")
  expect(field.meta.description).toBe("Enabled")
  const schema = Schema.object({ enabled: field })
  expect(schema({ enabled: false })).toEqual({ enabled: false })
  expect(field(undefined)).toBe(true)
  expect(() => schema({ enabled: 1 })).toThrow()
})

it("adopts settings updates and resets the section on disposal", () => {
  expect(() => settingsNamespace("bad/name")).toThrow()
  let value = 1
  let update: () => void = vi.fn()
  let dispose: () => void = vi.fn()
  const schema = Schema.number()
  const read = installSettingsSection<number>(
    {
      inject(keys, callback) {
        expect(keys).toEqual(["settings"])
        callback({
          settings: {
            register(name, rule, options) {
              expect([name, rule, options]).toEqual([
                "sample-section",
                schema,
                { base: 0 },
              ])
              return {
                get: () => value,
                watch(fn) {
                  update = fn
                },
              }
            },
          },
          effect(setup) {
            dispose = setup()
          },
        })
      },
    },
    { namespace: "sample-section", schema, base: 0 },
  )
  expect(read()).toBe(1)
  value = 2
  update()
  expect(read()).toBe(2)
  dispose()
  expect(read()).toBe(0)
})

it("resolves home paths under the configured host directory", () => {
  vi.stubEnv("HEPH_HOME", " ./example-home ")
  expect(home.getDshHomeDir()).toBe(path.resolve("example-home"))
  expect(home.dshHomePath("a", "b")).toBe(
    path.resolve("example-home", "a", "b"),
  )
})

it("loads all host peers without a DeepSeek package dependency", () => {
  const manifest = createRequire(import.meta.url)("../../../package.json")
  const packages = Object.keys({
    ...manifest.dependencies,
    ...manifest.devDependencies,
    ...manifest.peerDependencies,
    ...manifest.optionalDependencies,
  })
  expect(packages.filter((name) => name.startsWith("@deepseek-ai/"))).toEqual(
    [],
  )
})
