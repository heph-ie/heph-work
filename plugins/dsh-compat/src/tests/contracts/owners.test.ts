// @vitest-environment jsdom
import { createRequire } from "node:module"
import type {
  ClientFrontendRuntime,
  MessageRendererSpec,
  UiMount,
} from "@core/workbench-ui"
import { afterEach, expect, it, vi } from "vitest"
import { LocaleRuntime } from "../../client/locale.js"
import { createScope } from "../../client/module-loader.js"
import { createSlots } from "../../client/slots.js"
import { createOwners } from "../../suites/owners/index.js"
import { createFrameAdapter } from "../../suites/shell/index.js"

const load = createRequire(import.meta.resolve("@core/workbench-ui"))
const runtime: ClientFrontendRuntime = {
  react: load("react"),
  reactDOM: load("react-dom"),
  reactDOMClient: load("react-dom/client"),
  jsxRuntime: load("react/jsx-runtime"),
  icons: load("lucide-react"),
  ui: load("../node_modules/@heph/ui/dist/index.js"),
}
const { act, createElement: h } = runtime.react
const rejection = expect.objectContaining({ code: "UNSUPPORTED_OPERATION" })
afterEach(() => vi.unstubAllGlobals())
function setup() {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true)
  const scope = createScope()
  const locale = new LocaleRuntime()
  const setMainView = vi.fn()
  const frame = createFrameAdapter({
    nav: { setMainView, closeMainView: vi.fn() },
  })
  scope.track(frame.dispose)
  const mounts = new Map<string, UiMount>()
  const panels = new Set<string>()
  const renderers = new Map<string, MessageRendererSpec>()
  const slotsFor = createSlots(
    runtime,
    {
      register(kind, spec) {
        if (kind === "sidebarItem") panels.add(spec.id)
        if ("mount" in spec && spec.mount) mounts.set(spec.id, spec.mount)
        if ("render" in spec) renderers.set(spec.id, spec)
        return () => {
          mounts.delete(spec.id)
          panels.delete(spec.id)
          renderers.delete(spec.id)
        }
      },
    },
    frame.layout.selectPanel,
    locale,
  )
  const owners = (scope: ReturnType<typeof createScope>) =>
    createOwners({
      scope,
      locale,
      layout: frame.layout,
      slots: slotsFor(scope),
    })
  return {
    ...owners(scope),
    owners,
    scope,
    setMainView,
    panels,
    mounts,
    renderers,
  }
}

it("renders live scoped keyed entries with injected props and rejects root takeover", async () => {
  const { renderer, scope } = setup()
  const container = document.createElement("div")
  const root = runtime.reactDOMClient.createRoot(container)
  const name = "settings.section.icon"
  await act(async () =>
    root.render(
      renderer.renderSlot(
        name,
        { size: 18 },
        { entryKey: "chat", fallback: "missing" },
      ),
    ),
  )
  expect(container.textContent).toBe("missing")
  let off: (() => void) | undefined
  await act(async () => {
    renderer.register({ name, key: "other" }, () => h("span", null, "other"))
    off = renderer.register(
      { name, key: "chat", inject: ({ size }) => ({ label: `icon-${size}` }) },
      ({ label }) => h("span", null, String(label)),
    )
  })
  expect(container.textContent).toBe("icon-18")
  expect(renderer.getVersion(name)).toBe(2)
  await act(async () => off?.())
  expect(container.textContent).toBe("missing")
  expect(renderer.mount).toThrow(rejection)
  expect(() => renderer.register({ name: "root" }, () => null)).toThrow(
    rejection,
  )
  expect(() => renderer.renderSlot("root", {})).toThrow(rejection)
  await act(async () => root.unmount())
  scope.dispose()
  expect(renderer.entries()).toHaveLength(0)
})

it("updates ordered panel metadata, pin projections and layout selection", () => {
  const { sidebar, scope, panels, setMainView } = setup()
  sidebar.registerPanel(
    { id: "chat", order: 3, label: () => "Chat" },
    () => null,
  )
  sidebar.registerPanel({ id: "plugins" }, () => null)
  expect(sidebar.panels.getSnapshot().map((p) => p.label)).toEqual([
    "plugins",
    "Chat",
  ])
  sidebar.setPinned("plugins", false)
  sidebar.setPinned("chat", false)
  expect(sidebar.entryPins.getSnapshot()).toEqual(["chat"])
  expect([...panels]).toEqual(["plugins"])
  sidebar.setPinned("chat", true)
  expect(panels.has("chat")).toBe(true)
  sidebar.selectPanel("chat")
  expect(setMainView).toHaveBeenCalledWith("chat")
  expect(sidebar.replaceRoot).toThrow(rejection)
  scope.dispose()
  expect(panels.size).toBe(0)
})

it("shares tab types and selection across scopes, tracks inspector mounts and releases retired tabs", async () => {
  const { sidebarRight, owners, mounts, scope } = setup()
  const child = createScope()
  const { sidebarRightTabs, sidebarRight: provider } = owners(child)
  sidebarRightTabs.register({ kind: "doc", title: () => "Document" })
  provider.registerTab("doc", () => h("span", null, "doc"))
  const container = document.createElement("div")
  let unmount: ReturnType<UiMount>
  await act(async () => {
    unmount = mounts.get("doc")?.(container)
  })
  expect(sidebarRight.active()).toMatchObject({
    kind: "doc",
    title: "Document",
    contentId: "sidebar://doc",
  })
  await act(async () => unmount?.())
  expect(sidebarRight.isExpanded()).toBe(false)
  sidebarRight.openTab("doc")
  expect(sidebarRight.isExpanded()).toBe(true)
  sidebarRight.close("doc")
  expect(sidebarRight.active()).toBeUndefined()
  sidebarRight.openTab("doc")
  expect(sidebarRight.split).toThrow(rejection)
  expect(sidebarRightTabs.claim).toThrow(rejection)
  child.dispose()
  expect(sidebarRight.tabs.entries()).toEqual([])
  expect(sidebarRight.active()).toBeUndefined()
  expect(mounts.size).toBe(0)
  scope.dispose()
})

it("elects keyed tool views and translates workbench trace cards into result props", async () => {
  const { toolUi, scope, renderers } = setup()
  const component = vi.fn((_props: Record<string, unknown>) => null)
  toolUi.registerToolView("translate", component)
  const off = toolUi.registerToolView("translate", () => null, { priority: -1 })
  expect(toolUi.getToolView("translate")).not.toBe(component)
  off?.()
  expect(toolUi.getToolView("translate")).toBe(component)
  const render = renderers.get("tool.call.toolview:translate")
  expect(render?.match).toEqual({ kind: "tool", name: "translate" })
  await act(async () => {
    render?.render(document.createElement("div"), {
      id: "m",
      threadId: "s",
      authorType: "agent",
      authorLabel: "test",
      body: "",
      createdAt: "2026-10-10",
      sequence: 1,
      hopCount: 0,
      card: {
        kind: "tool",
        name: "translate",
        payload: {
          id: "t",
          status: "completed",
          rawInputPreview: '{"language":"en"}',
          resultDetail: "hello",
        },
      },
    })
  })
  const [props] = component.mock.calls[0]
  expect(props).toMatchObject({
    toolName: "translate",
    callId: "t",
    phase: "result",
    block: { kind: "tool-result", content: [{ type: "text", text: "hello" }] },
  })
  const block = props.block as { args: { text: (key: string) => string } }
  expect(block.args.text("language")).toBe("en")
  expect(toolUi.executeTool).toThrow(rejection)
  await act(async () => scope.dispose())
  expect(renderers.size).toBe(0)
  expect(toolUi.getToolView("translate")).toBeUndefined()
})

it("owns yielded slot registrations and denies undeclared child rendering", async () => {
  const { renderer, scope, mounts } = setup()
  const parent = vi.fn((_props: Record<string, unknown>) => null)
  const off = renderer.inject("main", function* () {
    yield renderer.register(
      {
        name: "main",
        key: "owner",
        children: { "settings.section.icon": { kind: "keyed" } },
      },
      parent,
    )
    yield renderer.register(
      { name: "settings.section.icon", key: "icon" },
      () => null,
    )
  })
  await act(async () => {
    mounts.get("owner")?.(document.createElement("div"))
  })
  const renderSlot = parent.mock.calls[0][0].renderSlot as (
    key: string,
    owner: object,
  ) => unknown
  expect(renderSlot("settings.section.icon", {})).toBeTruthy()
  expect(() => renderSlot("sidebar.panellist", {})).toThrow(rejection)
  await act(async () => off?.())
  expect(renderer.entries()).toHaveLength(0)
  expect(() => renderSlot("settings.section.icon", {})).toThrow(rejection)
  scope.dispose()
})
