import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ClientFrontendRuntime } from "@core/workbench-ui"
import { createHostContext } from "@heph/kernel"
import { openStore } from "@heph/store"
import type { Context } from "cordis"
import { expect, it, onTestFinished, vi } from "vitest"
import { LocaleRuntime } from "../../client/locale.js"
import { createScope } from "../../client/module-loader.js"
import { createSlots } from "../../client/slots.js"
import Schema from "../../host/peers/schemastery.js"
import { DshCompatPlugin, normalizeDshComponent } from "../../host-plugin.js"
import { createSettings } from "../../suites/settings/index.js"
import { settingsSchema } from "../../suites/settings/schema.js"

it("rehydrates Schemastery references, validates fields and edits drafts immutably", () => {
  const s = settingsSchema
  const root = s.rehydrate({
    uid: 1,
    refs: {
      1: { type: "object", dict: { rows: 2 } },
      2: { type: "array", inner: 3 },
      3: { type: "number" },
    },
  })
  expect(s.nodeAtPath(root, ["rows", "0"])?.type).toBe("number")
  expect(s.validate(root, { rows: [1] })).toBeUndefined()
  expect(s.validate(root, { rows: ["no"] })).toContain("rows")
  const first = s.setPath({}, ["rows", "0"], false)
  const next = s.setPath(first, ["rows", "1"], true)
  expect(first).toEqual({ rows: [false] })
  expect(s.hasPath(next, ["rows", "0"])).toBe(true)
  expect(s.getPath(next, ["rows", "0"])).toBe(false)
  expect(s.deletePath(next, ["rows", "0"])).toEqual({ rows: [true] })
  expect(() => s.setPath({}, ["__proto__", "x"], true)).toThrow()
  expect(() => s.rehydrate({ type: "transform" })).toThrow(
    expect.objectContaining({ code: "UNSUPPORTED_OPERATION" }),
  )
})

it("pairs settings panels with their own icons and tears down slot projections", () => {
  const load = createRequire(import.meta.resolve("@core/workbench-ui"))
  const scope = createScope()
  const runtime = { react: load("react") } as ClientFrontendRuntime
  const register = vi.fn()
  const slots = createSlots(
    runtime,
    { register },
    vi.fn(),
    new LocaleRuntime(),
  )(scope)
  const { settings } = createSettings({
    pluginId: "demo",
    client: { call: vi.fn() },
    slots,
    scope,
  })
  const icon = () => null
  settings.registerSection({ id: "demo", label: "Demo" }, () => null, icon)
  const close = vi.fn()
  expect(settings.renderSection({ id: "demo", close })).toMatchObject({
    props: { owner: { close }, opts: { only: "demo" } },
  })
  expect(settings.renderIcon("demo", 18, true)).toMatchObject({
    props: { owner: { size: 18, active: true } },
  })
  expect(settings.renderIcon("unknown", 18, true)).toBeNull()
  expect(settings.sections()).toMatchObject([{ id: "demo", icon }])
  expect(register).toHaveBeenLastCalledWith(
    "settingsPanel",
    expect.objectContaining({ id: "demo", iconMount: expect.any(Function) }),
  )
  expect(() => settings.openDocument()).toThrow(
    expect.objectContaining({ code: "UNSUPPORTED_OPERATION" }),
  )
  scope.dispose()
  expect(settings.sections()).toEqual([])
})

it("projects registered Host forms, queues writes and recovers stale revisions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "dsh-settings-"))
  const store = openStore(":memory:")
  writeFileSync(join(dir, "test.cordis.patch.yml"), "plugins: {}")
  const ctx = createHostContext({
    homeDir: dir,
    profilesDir: dir,
    profile: "test",
    store,
  })
  onTestFinished(async () => {
    await ctx.dispose()
    store.db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  await ctx.plugin(DshCompatPlugin, {})
  const pluginId = "@demo/plugin"
  await ctx.plugin(
    normalizeDshComponent(
      {
        inject: ["settings"],
        apply(c: Context) {
          c.settings.register(
            "editor",
            Schema.object({ size: Schema.number().required() }),
            { base: { size: 14 } },
          )
        },
      },
      pluginId,
    ),
  )
  const scope = createScope()
  const client = {
    call: async (method: string, params?: unknown) =>
      ctx.rpc.dispatch(method, params),
  }
  const { settings } = createSettings({ scope, client, pluginId })
  const form = settings.get("editor")
  expect(form).toBe(settings.get("editor"))
  const off = vi.fn()
  settings.whileServed(["editor"], () => off)
  await settings.describe().ensure()
  const schema = settingsSchema.rehydrate(form.getSnapshot().schema)
  expect(settingsSchema.validate(schema, {})).toContain("size")
  expect(form.getSnapshot()).toMatchObject({
    status: "ready",
    value: { size: 14 },
  })
  expect(settings.get("private").getSnapshot().status).toBe("unavailable")
  expect(await settings.get("private").set("size", 33)).toBe(false)
  const initial = form.getSnapshot().revision
  expect(
    await Promise.all([form.set("size", 17), form.set("size", 18)]),
  ).toEqual([true, true])
  expect(ctx.settings.get("editor")).toEqual({ size: 18 })
  expect(await form.set("size", "bad")).toBe(false)
  expect(await form.mutate([{ op: "unset", path: ["size"] }], initial)).toBe(
    false,
  )
  expect(form.getSnapshot().value).toEqual({ size: 18 })
  expect(await form.unset("size")).toBe(true)
  expect(form.getSnapshot()).toMatchObject({ value: { size: 14 }, user: {} })
  const listener = vi.fn()
  form.subscribe(listener)
  const pending = form.set("size", 30)
  scope.dispose()
  expect(await pending).toBe(false)
  expect(listener).not.toHaveBeenCalled()
  expect(off).toHaveBeenCalledOnce()
  expect(ctx.settings.get("editor")).toEqual({ size: 14 })
})
