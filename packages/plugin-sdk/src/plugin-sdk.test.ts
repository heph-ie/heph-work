import { expect, expectTypeOf, it } from "vitest"
import { z } from "zod"
import jsonSchema from "../schemas/heph-plugin.v1.schema.json" with {
  type: "json",
}
import { bindDesktopControls, type DesktopControlBridge } from "./client.js"
import {
  type AgentToolCallerContext,
  type AgentToolSpec,
  ALLOWED_THEME_CSS_TOKENS,
  type ClientPluginEntry,
  type ComposerContextInput,
  type DesktopBrowserService,
  type DesktopBrowserView,
  defineAgentTool,
  defineClientPlugin,
  defineHostPlugin,
  type ElementSelection,
  type ElementSelectionItem,
  type FileActionSpec,
  type FileActionTarget,
  type FilePreviewerSpec,
  type FilePreviewTarget,
  type HephClientContext,
  type HephHostContext,
  type HttpRouteResponse,
  type PickElementOptions,
  type RegisteredAgentTool,
  type ResourcePriority,
  type UiMount,
} from "./index.js"
import {
  ALLOWED_TERMINAL_THEME_KEYS,
  HephCatalogSchema as catalog,
  HephPluginManifestSchema as manifest,
  isSafeCssTokenValue as safe,
  HephThemeFileSchema as theme,
} from "./schema.js"

const base = { id: "sample.plugin", name: "Example", version: "1.0.0" }
const declaration = {
  id: "sample-dark",
  label: "Dark",
  appearance: "dark",
  path: "./themes/dark.json",
}
const host = "./dist/host.js"
const client = "./client.js"
const entries = [
  { kind: "theme", themes: [declaration] },
  { kind: "ui", client },
  { kind: "host", host },
  { kind: "mcp", host, permissions: ["mcp"] },
  { kind: "hybrid", host, client },
]
const plugin = { ...base, apiVersion: 1 }
it.each(entries)("accepts $kind", (entry) => {
  const value = { ...plugin, ...entry }
  expect(manifest.parse(value)).toEqual(value)
})
it("accepts the import permission for host plugins", () => {
  const value = { ...plugin, kind: "host", host, permissions: ["import"] }
  expect(manifest.parse(value)).toEqual(value)
})
it("accepts registration-only Git credential providers", () => {
  const value = {
    ...plugin,
    kind: "host",
    host,
    permissions: ["gitCredentials"],
  }
  expect(manifest.parse(value)).toEqual(value)
  expectTypeOf<
    keyof HephHostContext["gitCredentials"]
  >().toEqualTypeOf<"register">()
})
it("exposes plain JSON schemas and host-stamped agent tools", () => {
  const value = { ...plugin, kind: "host", host, permissions: ["agentTools"] }
  expect(manifest.parse(value)).toEqual(value)
  type Tools = HephHostContext["agentTools"]
  expectTypeOf<Tools["register"]>().parameters.toEqualTypeOf<[AgentToolSpec]>()
  expectTypeOf<AgentToolSpec["inputJsonSchema"]>().toEqualTypeOf<
    Record<string, unknown>
  >()
  expectTypeOf<Tools["list"]>().returns.toEqualTypeOf<
    readonly RegisteredAgentTool[]
  >()
  expectTypeOf<Tools["get"]>().returns.toEqualTypeOf<
    RegisteredAgentTool | undefined
  >()
})
it("keeps the published schema synchronized", () =>
  expect(z.toJSONSchema(manifest)).toEqual(jsonSchema))
it.each([
  { apiVersion: 2 },
  { id: "Bad/Id" },
  { id: "bad..id" },
  { kind: "theme" },
  { kind: "theme", themes: [] },
  { kind: "host" },
  { kind: "mcp" },
  { permissions: ["root"] },
])("rejects invalid metadata %j", (patch) => {
  expect(manifest.safeParse({ ...plugin, kind: "ui", ...patch }).success).toBe(
    false,
  )
})
it.each([
  "../x.js",
  "./a/../../b",
  "/absolute",
  "C:/x",
  "..\\x",
  "\\\\server",
  "%2e%2e/x",
  "https://example.org",
  "",
])("rejects unsafe path %s", (path) => {
  for (const entry of [
    { host: path },
    { client: path },
    { themes: [{ ...declaration, path }] },
  ]) {
    expect(
      manifest.safeParse({ ...plugin, kind: "hybrid", ...entry }).success,
    ).toBe(false)
  }
})
const file = {
  schemaVersion: 1,
  id: declaration.id,
  appearance: "dark",
  tokens: { "--bg-canvas": "#abc" },
}
it.each([
  "#abc",
  "#abcd",
  "#001122",
  "#001122ff",
  "rgb(1, 2, 3)",
  "rgba(0,0,0,.2)",
  "rgb(10% 20% 30% / 80%)",
  "hsl(30deg 50% 70%)",
  "hsla(1,2%,3%,.5)",
  "oklch(65% 0.2 120 / .6)",
  "light-dark(rgb(1,2,3), #fff)",
])("accepts %s", (color) => {
  expect(safe(color)).toBe(true)
  theme.parse({
    ...file,
    tokens: { "--accent-bg": color },
    terminal: Object.fromEntries(
      ALLOWED_TERMINAL_THEME_KEYS.map((k) => [k, color]),
    ),
  })
})
it.each([
  "url(x)",
  "@import",
  "}; body{",
  "#abc;",
  "expression(1)",
  "var(--x)",
  "rgb(1 2 3/*x*/)",
  "#abc\n",
  "<style>",
  "rgb(1,2)",
  "rgb(1 2 3) url(x)",
  "light-dark(#abc,var(--x))",
  "light-dark(#aaa,#bbb,#ccc)",
  "#12345",
  "red",
  "oklch(foo)",
])("rejects %j", (value) => {
  expect(safe(value)).toBe(false)
  expect(
    theme.safeParse({ ...file, tokens: { "--bg-canvas": value } }).success,
  ).toBe(false)
  expect(theme.safeParse({ ...file, terminal: { red: value } }).success).toBe(
    false,
  )
})
it.each([
  { tokens: { "--unknown": "#abc" } },
  { terminal: { unknown: "#fff" } },
  { schemaVersion: 2 },
  { appearance: "system" },
])("rejects invalid theme %j", (patch) =>
  expect(theme.safeParse({ ...file, ...patch }).success).toBe(false),
)
it("checks catalog version, paths and swatches", () => {
  const entry = {
    ...base,
    kind: "theme",
    repo: "owner/repo",
    ref: "main",
    path: "themes/sample",
    previewColors: ["#abc"],
  }
  const value = { version: 1, plugins: [entry] }
  expect(catalog.parse(value)).toEqual(value)
  expect(catalog.safeParse({ ...value, version: 2 }).success).toBe(false)
  for (const patch of [
    { path: "../bad" },
    { kind: "invalid" },
    { previewColors: ["url(x)"] },
  ])
    expect(
      catalog.safeParse({ ...value, plugins: [{ ...entry, ...patch }] })
        .success,
    ).toBe(false)
})

it("limits token sets to the v1 surface", () => {
  expect(new Set(ALLOWED_THEME_CSS_TOKENS).size).toBe(43)
  expect(new Set(ALLOWED_TERMINAL_THEME_KEYS).size).toBe(22)
})
it("preserves typed plugin entry points without executing them", () => {
  const host = defineHostPlugin({
    name: "test",
    apply(ctx) {
      expectTypeOf(ctx.locks.withWriteLock(".", "test", () => 1)).toEqualTypeOf<
        Promise<number>
      >()
      expectTypeOf(
        ctx.locks.withWriteLock(".", "test", async () => "ok"),
      ).toEqualTypeOf<Promise<string>>()
      ctx.storage.writeJson("state", {})
    },
  })
  const client = defineClientPlugin((ctx) =>
    ctx.ui.register("topbarPill", {
      id: "test",
      label: ctx.workbench.getSnapshot().locale,
    }),
  )
  expect(host.name).toBe("test")
  expect(client).toBeTypeOf("function")
})

const hybrid = { ...plugin, kind: "hybrid", host, client }
it("preserves stylesheet order and accepts ws with other permissions", () => {
  const value = {
    ...hybrid,
    styles: ["dist/client.css", "./themes/base.css"],
    permissions: ["rpc", "ws", "ui", "locks"],
  }
  expect(manifest.parse(value)).toEqual(value)
  expect(
    manifest.safeParse({ ...value, permissions: ["ws", "unknown"] }).success,
  ).toBe(false)
})
it.each([
  "",
  "../escape.css",
  "dist/../escape.css",
  "/absolute.css",
  "C:/absolute.css",
  "..\\escape.css",
  "%2e%2e/escape.css",
])("rejects unsafe stylesheet %j", (path) => {
  expect(
    manifest.safeParse({ ...hybrid, styles: ["valid.css", path] }).success,
  ).toBe(false)
})
it("exposes v1.1 host and client contracts through the package entry", () => {
  expectTypeOf<HttpRouteResponse["body"]>().toEqualTypeOf<
    string | Uint8Array | undefined
  >()
  expectTypeOf<HttpRouteResponse["stream"]>().toEqualTypeOf<
    AsyncIterable<Uint8Array> | undefined
  >()
  expectTypeOf<HttpRouteResponse["filePath"]>().toEqualTypeOf<
    string | undefined
  >()
  expectTypeOf<ClientPluginEntry["styles"]>().toEqualTypeOf<
    string[] | undefined
  >()
  expectTypeOf<ResourcePriority>().toEqualTypeOf<
    "extension" | "builtin" | "fallback"
  >()
  defineClientPlugin((ctx) => {
    const mount: UiMount = () => {}
    const run = () => ctx.nav.openStart()
    ctx.ui.register("fileAction", {
      id: "open",
      mount(node, target) {
        expectTypeOf(target).toEqualTypeOf<FileActionTarget>()
        node.title = target.path ?? target.workspaceId
      },
    })
    ctx.ui.register("filePreviewer", {
      id: "text",
      patterns: ["*.txt"],
      priority: "extension",
      canPreview: (target) => target.file.kind === "text",
      mount(node, target) {
        expectTypeOf(target).toEqualTypeOf<FilePreviewTarget>()
        node.textContent = target.file.content ?? target.path
      },
    })
    expectTypeOf(ctx.ui.list("fileAction")).toEqualTypeOf<
      readonly FileActionSpec[]
    >()
    expectTypeOf(ctx.ui.list("filePreviewer")).toEqualTypeOf<
      readonly FilePreviewerSpec[]
    >()
    expectTypeOf(ctx.ui.subscribe).toEqualTypeOf<
      (listener: () => void) => () => void
    >()
    ctx.ui.register("inspectorTab", {
      id: "files",
      title: "Files",
      priority: "builtin",
      patterns: ["*.md"],
      canOpen: (uri) => uri.endsWith(".md"),
      hasDot: (s) => s.agents.length > 0,
      mount,
    })
    ctx.ui.register("bottomPanel", {
      id: "logs",
      title: "Logs",
      visibleWhen: "thread",
      mount(node, params) {
        node.title = String(params?.title)
      },
    })
    ctx.ui.register("rightEdgeAction", {
      id: "toggle",
      title: "Toggle",
      iconMount: mount,
      onClick: () => ctx.bottomPanel.toggle("logs"),
    })
    ctx.ui.register("projectMenuItem", {
      id: "project",
      getItems: ({ workspaceId }) => [
        { id: workspaceId, label: "Start", onSelect: run },
      ],
    })
    ctx.ui.register("command", {
      id: "start",
      label: "Start",
      when: (s) => !!s.activeThread,
      run,
    })
    ctx.ui.register("keybinding", {
      id: "start",
      chord: "Mod+j",
      when: "thread",
      run,
    })
    ctx.ui.register("slashCommand", {
      id: "open",
      name: "open",
      description: "Open",
      run: ({ args }) => {
        expectTypeOf(ctx.inspector.openResource(args)).toEqualTypeOf<boolean>()
      },
    })
    expectTypeOf(ctx.ws.open("/logs", { id: "1" })).toEqualTypeOf<WebSocket>()
    expectTypeOf(ctx.actions.invoke<string>("read")).toEqualTypeOf<
      Promise<string | undefined>
    >()
    const s = ctx.workbench.getSnapshot()
    expectTypeOf(s.activeWorktreePath).toEqualTypeOf<string | null>()
    ctx.events.subscribe((event) =>
      ctx.toast.show({
        title: event.type,
        description: ctx.resourceUrl("/logs"),
      }),
    )
  })
})

it("accepts desktop browser permissions and exposes optional client services", () => {
  const permissions = [
    "desktop.browser",
    "desktop.browser.inspect",
    "desktop.browser.control",
  ]
  expect(
    manifest.parse({ ...base, kind: "ui", apiVersion: 1, client, permissions })
      .permissions,
  ).toEqual(permissions)
  expectTypeOf<
    NonNullable<HephClientContext["desktop"]>["browser"]
  >().toEqualTypeOf<DesktopBrowserService | undefined>()
  expectTypeOf<DesktopBrowserService["mount"]>().returns.toEqualTypeOf<
    Promise<DesktopBrowserView>
  >()
  expectTypeOf<
    Parameters<NonNullable<DesktopBrowserView["type"]>>[0]
  >().toExtend<{
    generation: string
    ref: string
    text: string
  }>()
  expectTypeOf<DesktopBrowserView["pickElement"]>().returns.toEqualTypeOf<
    Promise<ElementSelection | null>
  >()
  expectTypeOf<DesktopBrowserView["pickElement"]>().parameters.toEqualTypeOf<
    [options?: PickElementOptions]
  >()
  expectTypeOf<DesktopBrowserView["cancelPickElement"]>().toEqualTypeOf<
    ((requestId?: string) => void) | undefined
  >()
  expectTypeOf<PickElementOptions>().toEqualTypeOf<{
    requestId?: string
    navigationGeneration?: number
    locale?: "en" | "zh-CN"
    theme?: "light" | "dark"
    canSend?: boolean
  }>()
  expectTypeOf<ElementSelection>().toExtend<ElementSelectionItem>()
  expectTypeOf<ElementSelection["elements"]>().toEqualTypeOf<
    ElementSelectionItem[] | undefined
  >()
  expectTypeOf<ElementSelection["action"]>().toEqualTypeOf<
    "attach" | "send" | "copy" | undefined
  >()
  expectTypeOf<ElementSelection["comment"]>().toEqualTypeOf<
    string | undefined
  >()
  expectTypeOf<ElementSelection["screenshot"]>().toEqualTypeOf<
    Blob | undefined
  >()
  expectTypeOf<ComposerContextInput>().toEqualTypeOf<{
    title: string
    text: string
    note?: string
    files?: File[]
    subtitle?: string
    kind?: "element" | "pdf" | "file" | "generic"
    submit?: boolean
    target?: { workspaceId: string; threadId?: string }
  }>()
})

it("binds controls only to a browser with explicit control permission", async () => {
  const bridge = {
    async click(id, { ref }) {
      return { ok: id === "view" && ref === "2" }
    },
  } as DesktopControlBridge
  const base = ["desktop.browser", "desktop.browser.inspect"]
  expect(bindDesktopControls(bridge, "view", base)).toEqual({})
  expect(
    bindDesktopControls(bridge, "view", ["desktop.browser.control"]),
  ).toEqual({})
  const allowed = bindDesktopControls(bridge, "view", [
    ...base,
    "desktop.browser.control",
  ])
  expect(Object.keys(allowed)).toEqual([
    "snapshot",
    "consoleMessages",
    "screenshot",
    "click",
    "type",
    "pressKey",
  ])
  expect(await allowed.click?.({ ref: "2", generation: "g" })).toEqual({
    ok: true,
  })
})

it("passes one transformed input to every agent tool callback", async () => {
  let calls = 0
  const tool = defineAgentTool({
    name: "sample_tool",
    description: "Read a number",
    risk: "read",
    inputJsonSchema: z.toJSONSchema(z.string()),
    parseInput(raw) {
      calls++
      return z.string().transform(Number).parse(raw)
    },
    confirmSummary(input) {
      expectTypeOf(input).toEqualTypeOf<number>()
      return { title: input.toFixed(1) }
    },
    prepare(input) {
      expectTypeOf(input).toEqualTypeOf<number>()
      return { execute: () => input + 1 }
    },
    handler(input) {
      expectTypeOf(input).toEqualTypeOf<number>()
      return input + 2
    },
  })
  const caller = {} as AgentToolCallerContext
  expect(tool.inputJsonSchema).toEqual({ type: "string" })
  const parsed = tool.parseInput("10")
  expectTypeOf(parsed).toEqualTypeOf<number>()
  expect(await tool.confirmSummary?.(parsed, caller)).toEqual({ title: "10.0" })
  expect((await tool.prepare?.(parsed, caller))?.execute?.()).toBe(11)
  expect(await tool.handler(parsed, caller)).toBe(12)
  expect(calls).toBe(1)
  expect(() => tool.parseInput(10)).toThrow()
})
