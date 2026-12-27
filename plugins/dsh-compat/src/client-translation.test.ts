// @vitest-environment jsdom

import { createRequire } from "node:module"
import { fileURLToPath } from "node:url"
import {
  type ClientFrontendRuntime,
  createClientKernel,
  createWorkbenchStores,
} from "@core/workbench-ui"
import { afterEach, beforeEach, expect, it, vi } from "vitest"

import {
  lookupContract,
  supportedClientModuleIds,
  supportedClientServiceTokens,
} from "./contracts/registry.js"

// Resolve the workbench's own dependencies to exercise the production singleton.
const load = createRequire(import.meta.resolve("@core/workbench-ui"))
const frontendRuntime: ClientFrontendRuntime = {
  icons: load("lucide-react"),
  react: load("react"),
  jsxRuntime: load("react/jsx-runtime"),
  reactDOM: load("react-dom"),
  reactDOMClient: load("react-dom/client"),
  ui: load("../node_modules/@heph/ui/dist/index.js"),
}
const { react, reactDOMClient } = frontendRuntime
const { act, createElement: h } = react
type ElementNode = ReturnType<typeof h>
type Require = ((id: string) => unknown) & {
  async(id: string): Promise<unknown>
}
type Components = Record<
  string,
  (props: Record<string, unknown>) => ElementNode
>
type Factory = (require: Require) => unknown
interface PluginContext {
  effect(setup: () => unknown): void
  slots: {
    inject(name: string, cb: () => void): void
    register(
      meta: Record<string, unknown>,
      component: () => ElementNode,
    ): () => void
    entries(): unknown[]
    entriesOfSlot(name: string): unknown[]
    subscribe(cb: () => void): () => void
  }
  locale: {
    register(ns: string, dicts: unknown): () => void
    bind(ns: string): (key: string, ...args: unknown[]) => string
    getLocale(): string
    getSnapshot(): { active: string }
    resolveText(value: unknown): string
  }
  theme: { getSnapshot(): unknown }
  inject(
    keys: string[],
    cb: (ctx: PluginContext) => void,
  ): (() => void) | undefined
  on(event: string, cb: () => void): void
  layout: {
    selectPanel(id: string | null): void
    panelInfo: { getSnapshot(): { selectedPanelId: string | null } }
  }
}
let kernel: ReturnType<typeof createClientKernel>
let root: ReturnType<typeof reactDOMClient.createRoot>
let container: HTMLElement
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  vi.stubGlobal("__HEPH_DESKTOP__", { platform: "darwin" })
  container = document.createElement("div")
  document.body.append(container)
  root = reactDOMClient.createRoot(container)
  kernel = createClientKernel()
})
afterEach(async () => {
  await act(async () => {
    root.unmount()
    await kernel.dispose()
  })
  document.body.replaceChildren()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

async function mount(extra: Record<string, Factory> = {}) {
  const { clientRuntimeComponent } = await import("./client-runtime.js")
  let requireModule!: Require
  let ctx!: PluginContext
  const factories: Record<string, Factory> = {
    ...extra,
    healthy(require) {
      requireModule = require
      return {
        apply(context: PluginContext) {
          ctx = context
        },
      }
    },
  }
  const stores = createWorkbenchStores()
  const resourceUrl = vi.fn(
    (url: string) => `https://remote.example${url}?token=test`,
  )
  const append = document.head.append.bind(document.head)
  vi.spyOn(document.head, "append").mockImplementation((...nodes) => {
    append(...nodes)
    for (const script of nodes)
      if (script instanceof HTMLScriptElement) {
        const id = new URL(script.src).pathname.slice(1)
        expect(script.src).toBe(`https://remote.example/${id}?token=test`)
        const loader = (
          window as unknown as {
            __ModuleLoader__: {
              load(spec: { id: string; factory: Factory }): void
            }
          }
        ).__ModuleLoader__
        loader.load({ id, factory: factories[id] })
        script.dispatchEvent(new Event("load"))
      }
  })
  const config = {
    reportPluginError: vi.fn(),
    client: { call: vi.fn(async () => []) },
    stores,
    nav: kernel.nav,
    shellLayout: kernel.shellLayout,
    frontendRuntime,
    localeStore: stores.localeStore,
    themeStore: stores.themeStore,
    resourceUrl,
    plugins: Object.keys(factories).map((id) => ({ id, scriptUrl: `/${id}` })),
  }
  await kernel.ctx.plugin((sub) => clientRuntimeComponent.apply(sub, config))
  expect(ctx).toBeDefined()
  const ui = requireModule(
    "@deepseek-ai/dsh-client-ui-primitives",
  ) as Components
  return { ctx, requireModule, ui, ...config }
}

it("loads the workbench's React 19 and supported modules, isolating incompatible factories", async () => {
  const dockkit = "@deepseek-ai/dsh-client-ui-dockkit"
  const { requireModule, resourceUrl, reportPluginError } = await mount({
    asyncFactory: (r) => r.async("unknown"),
    asyncApply: (r) => ({ apply: () => r.async("unknown") }),
    broken: (r) => r(dockkit),
  })
  expect(resourceUrl).toHaveBeenCalledWith("/healthy")
  for (const id of ["asyncFactory", "asyncApply"])
    expect(reportPluginError).toHaveBeenCalledWith(
      id,
      expect.objectContaining({ code: "UNSUPPORTED_DSH_ASYNC_REQUIRE" }),
    )
  expect(reportPluginError).toHaveBeenCalledWith(
    "broken",
    expect.objectContaining({ code: "UNSUPPORTED_DSH_CLIENT_MODULE" }),
  )
  for (const id of supportedClientModuleIds())
    expect(requireModule(id), id).toBeDefined()
  expect(() => requireModule("@deepseek-ai/some-future-pkg")).toThrow(
    /Unsupported DSH client module/,
  )
  expect(react.version).toMatch(/^19\./)
  for (const [id, value] of Object.entries({
    react,
    "react-dom": frontendRuntime.reactDOM,
    "react/jsx-runtime": frontendRuntime.jsxRuntime,
    "react-dom/client": reactDOMClient,
  })) {
    expect(requireModule(id)).toBe(value)
    if (id !== "react-dom") expect(requireModule(`${id}/client`)).toBe(value)
  }
  expect(requireModule("@deepseek-ai/cordis")).toMatchObject({
    Context: expect.any(Function),
    Service: expect.any(Function),
  })
  expect(requireModule("zod")).toHaveProperty("z")
  expect(requireModule("@tanstack/react-virtual")).toHaveProperty(
    "useVirtualizer",
  )
  expect(requireModule("@deepseek-ai/dsh-client-store")).toMatchObject({
    Store: expect.any(Function),
    useStore: expect.any(Function),
  })
  expect(requireModule("@deepseek-ai/dsh-client-ui-slots")).toBeDefined()
  expect(() => requireModule(dockkit)).toThrow(
    `Unsupported DSH client module "${dockkit}"`,
  )
  await expect(requireModule.async("react")).rejects.toThrow(/async/)
})

it("serves a self-contained browser module without static or dynamic dependencies", async () => {
  const { preProcessFile } = await import("typescript")
  const { build } = await import("vite")
  const result = await build({
    configFile: fileURLToPath(
      new URL(
        "../vite.client.config.ts",
        import.meta.resolve("@core/dsh-compat"),
      ),
    ),
    logLevel: "silent",
    build: { write: false },
  })
  const [output] = Array.isArray(result) ? result : [result]
  if (!("output" in output)) throw new Error("Expected a single build")
  expect(output.output).toHaveLength(1)
  const [chunk] = output.output
  if (chunk.type !== "chunk") throw new Error("Expected ESM chunk")
  expect(chunk.fileName).toBe("client-runtime.js")
  expect(
    Object.keys(chunk.modules).filter((id) =>
      /node_modules\/(react|react-dom)\//.test(id),
    ),
  ).toEqual([])
  expect(window).not.toHaveProperty("frontendRuntime")
  const bundle = chunk.code
  expect(bundle).toContain("clientRuntimeComponent")
  expect(bundle).not.toContain(["dsh", "synapse", "overlay"].join("-"))
  expect(chunk.imports).toEqual([])
  expect(chunk.dynamicImports).toEqual([])
  expect(preProcessFile(bundle, true, true).importedFiles).toEqual([])
})

it("removes factory styles, scoped tokens and macOS chrome when disposed", async () => {
  const own = document.createElement("style")
  const tagged = document.createElement("style")
  tagged.dataset.plugin = "styles"
  const unrelated = document.createElement("style")
  unrelated.dataset.plugin = "styles"
  document.head.append(unrelated)
  const { shellLayout, ctx } = await mount({
    styles: () => {
      document.head.append(own)
      return {
        apply() {
          document.head.append(tagged)
        },
      }
    },
  })
  const styles = document.querySelectorAll("style[data-dsh-compat-tokens]")
  expect(styles).toHaveLength(1)
  const css = styles[0].textContent ?? ""
  expect(css).toContain("[data-compat-surface]")
  expect(css).toContain("[data-compat-portal]")
  expect(new Set(css.match(/--dsw-[\w-]+(?=\s*:)/g)).size).toBe(32)
  const frame = document.documentElement.style
  expect(frame.getPropertyValue("--dsh-frame-chrome-top")).toBe("54px")
  expect(frame.getPropertyValue("--dsh-frame-top-clearance")).toBe("48px")
  expect(document.documentElement.dataset.platform).toBe("darwin")
  ctx.slots.register(
    { name: "shell.overlay", id: "example", chromeMode: "shared-compact" },
    () => h("div", null, "Overlay"),
  )
  expect(shellLayout.chromeMode.getSnapshot()).toBe("default")
  await act(() => {
    kernel.ui.get("overlay")[0].mount(container)
  })
  expect(shellLayout.chromeMode.getSnapshot()).toBe("shared-compact")
  await act(() => kernel.dispose())
  expect(document.documentElement.dataset.platform).toBeUndefined()
  expect(shellLayout.chromeMode.getSnapshot()).toBe("default")
  expect(frame.getPropertyValue("--dsh-frame-chrome-top")).toBe("")
  for (const node of [own, tagged, styles[0]])
    expect(node.isConnected).toBe(false)
  expect(unrelated.isConnected).toBe(true)
  unrelated.remove()
  expect(document.querySelector("[data-compat-portal]")).toBeNull()
})

it("withholds arbitrary RPC and unsupported services", async () => {
  const { ctx } = await mount()
  const available = vi.fn()
  for (const token of supportedClientServiceTokens()) {
    const contract = lookupContract("client", "service", token)
    if (!contract) throw new Error(`Unknown service ${token}`)
    expect(Reflect.get(ctx, token), token).toBe(Reflect.get(ctx, contract.id))
  }
  ctx.inject([...supportedClientServiceTokens()], available)
  expect(available).toHaveBeenCalledOnce()
  const blocked = vi.fn()
  for (const token of [
    "client",
    "call",
    "remotes",
    "runtime",
    "gateway",
    "@deepseek-ai/dsh-api-remotes",
    "@deepseek-ai/dsh-client-runtime",
    "@deepseek-ai/dsh-client-ui-dockkit",
  ]) {
    expect(Object.hasOwn(ctx, token), token).toBe(false)
    ctx.inject([token], blocked)
  }
  expect(blocked).not.toHaveBeenCalled()
  const loaded = vi.fn()
  ctx.inject(
    [
      "@deepseek-ai/dsh-client-store",
      "@deepseek-ai/dsh-client-ui-primitives",
      "@deepseek-ai/dsh-client-ui-slots",
    ],
    loaded,
  )
  expect(loaded).toHaveBeenCalledOnce()
})

it("reflects host locale, theme and navigation and gates nested service injection", async () => {
  const { ctx, localeStore, themeStore, nav } = await mount()
  const localeChange = vi.fn(),
    themeChange = vi.fn(),
    missing = vi.fn()
  ctx.on("locale/change", localeChange)
  ctx.on("theme/change", themeChange)
  const available = vi.fn()
  ctx.inject(["sessions"], (scoped) => {
    scoped.inject(["layout"], available)
    scoped.inject(["missing"], missing)
  })
  expect(available).toHaveBeenCalledOnce()
  expect(missing).not.toHaveBeenCalled()
  const unregister = ctx.locale.register("example", {
    zh: { title: "你好 {0}" },
    en: { title: "Hello {0}" },
  })
  const t = ctx.locale.bind("example")
  localeStore.set(() => "zh-CN")
  expect(ctx.locale.getLocale()).toBe("zh")
  expect(t("title", "Li")).toBe("你好 Li")
  localeStore.set(() => "en")
  expect(ctx.locale.getSnapshot().active).toBe("en")
  expect(t("title", "Li")).toBe("Hello Li")
  expect(localeChange).toHaveBeenCalled()
  unregister()
  expect(ctx.theme).not.toHaveProperty("setTheme")
  themeStore.set(() => "dark")
  expect(document.body.hasAttribute("data-ds-dark-theme")).toBe(true)
  themeStore.set(() => "light")
  expect(document.body.hasAttribute("data-ds-dark-theme")).toBe(false)
  expect(themeChange).toHaveBeenCalled()
  ctx.layout.selectPanel("panel")
  expect(nav.mainView.getSnapshot()).toBe("panel")
  expect(ctx.layout.panelInfo.getSnapshot().selectedPanelId).toBe("panel")
  ctx.layout.selectPanel(null)
  expect(nav.mainView.getSnapshot()).toBeNull()
})

it("maps ten slots, pairs icons, arbitrates sidebar rows and tears down mounted roots", async () => {
  const {
    ctx: { slots },
    nav,
  } = await mount()
  const changed = vi.fn(),
    unsupported = vi.fn()
  const off = slots.subscribe(changed)
  slots.inject("settings.plugin.item", unsupported)
  expect(unsupported).not.toHaveBeenCalled()
  const names = [
    "settings.section",
    "settings.section.icon",
    "sidebar.panellist",
    "main",
    "shell.overlay",
    "sidebar.right.pane.tab",
    "conversation.chat.commandview",
    "tool.call.toolview",
    "conversation.input.dock",
    "conversation.chat.node",
  ]
  const component = () => {
    const [value] = react.useState("hook")
    return h("span", null, value)
  }
  const injected = vi.fn()
  for (const name of names) {
    slots.inject(name, () => {
      injected(name)
      slots.register(
        {
          name,
          id: "record",
          key: "record",
          priority: 5,
          order: 20,
          label: "first",
        },
        component,
      )
    })
  }
  expect(injected).toHaveBeenCalledTimes(10)
  expect(changed).toHaveBeenCalled()
  off()
  expect(Array.from(slots.entries())).toHaveLength(10)
  expect(Array.from(slots.entriesOfSlot("main"))).toHaveLength(1)
  const { ui } = kernel
  for (const kind of [
    "settingsPanel",
    "sidebarItem",
    "overlay",
    "mainView",
    "inspectorTab",
    "composerAction",
  ] as const)
    expect(ui.get(kind)).toHaveLength(1)
  expect(ui.get("settingsPanel")[0].iconMount).toBeTypeOf("function")
  const renderers = ui.get("messageRenderer")
  expect(renderers).toHaveLength(3)
  expect(renderers.map((spec) => spec.match)).toEqual(
    expect.arrayContaining([
      { kind: "command", name: "record" },
      { kind: "tool", name: "record" },
    ]),
  )
  const removeWinner = slots.register(
    {
      name: "sidebar.panellist",
      id: "record",
      priority: 1,
      order: 15,
      label: "winner",
    },
    component,
  )
  slots.register(
    { name: "sidebar.panellist", id: "earlier", order: 10, label: "earlier" },
    component,
  )
  expect(ui.get("sidebarItem").map((item) => item.title)).toEqual([
    "earlier",
    "winner",
  ])
  removeWinner()
  expect(ui.get("sidebarItem").map((item) => item.title)).toEqual([
    "earlier",
    "first",
  ])
  ui.get("sidebarItem")[1].onSelect?.()
  expect(nav.mainView.getSnapshot()).toBe("record")
  const target = document.createElement("div")
  await act(() => {
    ui.get("mainView")[0].mount(target)
  })
  expect(target.querySelector("[data-compat-surface]")?.textContent).toBe(
    "hook",
  )
  await act(() => kernel.dispose())
  expect(target.textContent).toBe("")
  expect(ui.get("mainView")).toHaveLength(0)
})

async function render(tree: ElementNode) {
  await act(() => {
    root.render(tree)
  })
}
async function press(key: string, options: KeyboardEventInit = {}) {
  await act(() => {
    document.activeElement?.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        bubbles: true,
        cancelable: true,
        ...options,
      }),
    )
  })
}
it("renders all icon aliases and reserves unknown Icon names for empty placeholders", async () => {
  const { ui } = await mount()
  const small = [
    "ChevronDownOutline",
    "ChevronLeftOutline",
    "ChevronRightOutline",
    "ChevronUpOutline",
    "CordisPluginOutline",
    "LinkOutline",
    "QuestionOutline",
    "RefreshOutline",
  ]
  const large = [
    "CheckOutline",
    "CloseOutline",
    "CodeOutline",
    "CopyOutline",
    "DownloadOutline",
    "FolderOpen",
    "FullscreenOutline",
    "LoadingOutline",
    "SearchOutline",
    "Sparkle",
    "WarningOutline",
  ]
  const aliases = [...small, ...large].flatMap((name) =>
    ["Regular", small.includes(name) ? "14" : "16"].map(
      (suffix) => `Icon${name}${suffix}`,
    ),
  )
  await render(
    h(
      "div",
      null,
      ...aliases.map((name) => h(ui[name], { size: 21, key: name })),
    ),
  )
  expect(
    container.querySelectorAll(
      'svg.lucide[stroke="currentColor"][stroke-width="1.75"][width="21"]',
    ),
  ).toHaveLength(38)
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
  await render(h(ui.IconUnknown, {}))
  expect(container.querySelector("path")).toBeNull()
  expect(warn).toHaveBeenCalled()
  expect(ui.Unknown).toBeUndefined()
})

it("renders host controls, guards IME enter and exposes a keyboard-focus tooltip", async () => {
  const { ui } = await mount()
  const keyDown = vi.fn(),
    toggle = vi.fn(),
    change = vi.fn()
  await render(
    h(
      "div",
      null,
      h(ui.Button, { variant: "outline" }, "Button"),
      h(ui.Pill, { active: true }, "Pill"),
      h(ui.Tag, { tone: "success" }, "Tag"),
      h(ui.StateDot, { state: "done" }),
      h(ui.Switch, { label: "Toggle", checked: false, onChange: change }),
      h(ui.Checkbox, { label: "Check", checked: false, onChange: change }),
      h(ui.MenuItemButton, { onSelect: change }, "Action"),
      h(
        ui.DisclosureRow,
        { title: "Details", open: true, expandable: true, onToggle: toggle },
        "Content",
      ),
      h(ui.Input, { onKeyDown: keyDown }),
      h(
        ui.Tooltip,
        { label: () => "Helpful", delayMs: 0 },
        h("button", { id: "help" }, "Help"),
      ),
    ),
  )
  expect(container.textContent).toContain("Content")
  const query = (selector: string) =>
    container.querySelector<HTMLElement>(selector)
  expect(query("[aria-pressed=true]")?.textContent).toBe("Pill")
  expect(query("[data-state=done]")).toBeTruthy()
  await act(() => {
    for (const selector of [
      "[aria-expanded=true]",
      "[role=switch]",
      "input[type=checkbox]",
      "[role=menuitem]",
    ])
      query(selector)?.click()
    query("input:not([type=checkbox])")?.focus()
  })
  expect(toggle).toHaveBeenCalledOnce()
  expect(change).toHaveBeenCalledTimes(3)
  await press("Enter", { isComposing: true })
  await press("Enter", { keyCode: 229 })
  await press("Process")
  expect(keyDown).not.toHaveBeenCalled()
  await press("Enter")
  expect(keyDown).toHaveBeenCalledOnce()
  await act(() => {
    query("#help")?.focus()
  })
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5))
  })
  expect(document.querySelector("[role=tooltip]")?.textContent).toBe("Helpful")
})

it("mounts dialog and toast content in scoped portals", async () => {
  const { ui } = await mount()
  const close = vi.fn()
  await render(
    h(
      "div",
      null,
      h(ui.Modal, { open: true, title: "Example", onClose: close }, "Body"),
      h(ui.Toast, { text: "Ready", onDone: vi.fn() }),
    ),
  )
  expect(
    document.querySelector("[data-compat-portal] [role=dialog]")?.textContent,
  ).toContain("Body")
  expect(
    document.querySelector("[data-compat-portal] [role=status]")?.textContent,
  ).toBe("Ready")
  await press("Escape")
  expect(close).toHaveBeenCalledOnce()
})

it("navigates controlled menu groups, submenu and footer with multi-select", async () => {
  const { ui } = await mount()
  const select = vi.fn(),
    close = vi.fn()
  await render(
    h(ui.Menu, {
      open: true,
      anchor: h("button", null, "Menu"),
      portal: true,
      onSelect: select,
      onClose: close,
      selectedIds: ["one"],
      items: [
        { type: "label", id: "title", text: "Title" },
        {
          type: "group",
          id: "group",
          items: [
            { id: "one", label: "One" },
            { id: "skip", label: "Disabled", disabled: true },
          ],
        },
        { type: "separator", id: "divider" },
        {
          id: "more",
          label: "More",
          submenu: [{ id: "nested", label: "Nested" }],
        },
      ],
      footer: [{ id: "footer", label: "Footer" }],
    }),
  )
  const panel = document.querySelector("[data-compat-portal] [role=menu]")
  expect(panel?.textContent).toContain("Title")
  expect(document.activeElement?.getAttribute("aria-checked")).toBe("true")
  await press("ArrowDown")
  expect(document.activeElement?.textContent).toContain("More")
  await press("ArrowRight")
  await press("End")
  await press("Enter")
  expect(select).toHaveBeenCalledWith("nested")
  await press("ArrowLeft")
  await press("End")
  await press("Enter")
  expect(select).toHaveBeenCalledWith("footer")
  expect(close).not.toHaveBeenCalled()
  await press("Escape")
  expect(close).toHaveBeenCalledOnce()
})

it("keeps a sibling slot and its store subscription live when one render throws", async () => {
  const { ctx, requireModule } = await mount()
  interface Counter {
    set(value: number): void
  }
  const { Store, useStore } = requireModule(
    "@deepseek-ai/dsh-client-store",
  ) as {
    Store: new (value: number) => Counter
    useStore(store: Counter): number
  }
  const store = new Store(1)
  const failure = vi.spyOn(console, "error").mockImplementation(() => {})
  ctx.slots.register({ name: "main", key: "broken" }, () => {
    throw new Error("render failed")
  })
  const remove = ctx.slots.register({ name: "main", key: "working" }, () =>
    h("strong", null, useStore(store)),
  )
  const broken = document.createElement("div"),
    working = document.createElement("div")
  await act(() => {
    const [a, b] = kernel.ui.get("mainView")
    a.mount(broken)
    b.mount(working)
  })
  expect(failure).toHaveBeenCalled()
  expect(working.textContent).toBe("1")
  await act(() => store.set(2))
  expect(working.textContent).toBe("2")
  await act(remove)
  expect(working.textContent).toBe("")
})

it("owns asynchronous cleanups and observes rejected plugin effects", async () => {
  const error = vi.spyOn(console, "error").mockImplementation(() => {})
  const { ctx } = await mount()
  const cleanup = vi.fn()
  const failure = new Error("effect rejected")
  ctx.effect(async () => cleanup)
  ctx.inject(["theme"], async () => {
    throw failure
  })
  ctx.slots.inject("main", async () => cleanup)
  await kernel.dispose()
  await Promise.resolve()
  expect(error).toHaveBeenCalledWith("DSH effect failed", failure)
  expect(cleanup).toHaveBeenCalledTimes(2)
})

it("shares the command catalog across module scopes and withdraws failed plugins", async () => {
  const action = {
    name: "help-local",
    available: () => true,
    ui: { kind: "action" as const, run: vi.fn() },
  }
  type Commands = ReturnType<
    ReturnType<typeof import("./suites/foundation/commands.js").createCommands>
  >
  const { ctx, reportPluginError } = await mount({
    broken: () => ({
      apply({ commandUi }: { commandUi: Commands }) {
        commandUi.register(action)
        throw new Error("fixture failed")
      },
    }),
  })
  expect(reportPluginError).toHaveBeenCalledWith("broken", expect.any(Error))
  const commands = Reflect.get(ctx, "commandUi") as Commands
  expect(await commands.list("t")).toEqual([])
  const off = ctx.inject(["commandUi"], (child) => {
    Reflect.get(child, "commandUi").register(action)
  })
  await commands.execute("t", "/help-local")
  expect(action.ui.run).toHaveBeenCalledWith({ sessionId: "t" })
  off?.()
  expect(await commands.list("t")).toEqual([])
})
