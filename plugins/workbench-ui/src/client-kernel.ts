import type {
  BottomPanelSpec,
  ClientCommandSpec,
  ClientSlashCommandSpec,
  HephClientContext,
  InspectorTabSpec,
  KeybindingSpec,
  ProjectMenuItemSpec,
  ReadonlyWorkbenchReader,
  ReadonlyWorkbenchSnapshot,
  RightEdgeActionSpec,
} from "@heph/plugin-sdk/client"

import type { ResolvedPluginTheme } from "@heph/plugin-sdk/schema"
import type { Message, Turn, TurnEvent } from "@heph/protocol"
import { resolveTerminalTheme } from "@heph/ui/theme"
import type { Component, Context, Fiber } from "cordis"
import { Context as CordisContext, Service } from "cordis"
import { type DevicePreferences, readPreferences } from "./lib/preferences.js"
import {
  isSubagentThread,
  resolveActiveWorkspaceId,
} from "./lib/project-helpers.js"
import {
  createActionBus,
  pluginActions,
  resolveInspectorTab,
} from "./lib/resource-registry.js"
import { LayoutState, NavService } from "./nav.js"
import { createToastController } from "./primitives/Toaster.js"
import type { HostPluginEntry } from "./rpc-client.js"
import type { MessageCard } from "./stores.js"
import {
  createStore,
  createWorkbenchStores,
  type Store,
  type WorkbenchStores,
} from "./stores.js"

export type {
  BottomPanelSpec,
  ClientCommandSpec,
  ClientSlashCommandSpec,
  InspectorTabSpec,
  KeybindingSpec,
  ProjectMenuItemSpec,
  RightEdgeActionSpec,
}

/**
 * Mounts into a layout slot; returns an optional unmount cleanup. The
 * leading `void` is deliberate: a mount with nothing to clean up just
 * returns nothing.
 */
// biome-ignore lint/suspicious/noConfusingVoidType: cleanup is optional by design
export type UiMount = (container: HTMLElement) => void | (() => void)

export interface UiSlotBase {
  /** Unique within its slot kind; duplicates throw. */
  id: string
  /** Stable sort key within the kind; ties keep registration order. */
  order?: number
}

interface LabeledSlot extends UiSlotBase {
  iconMount?: UiMount
  getLabel?: () => string
}

export interface OverlaySpec extends UiSlotBase {
  chromeMode?: "shared-compact" | "full-bleed"
  active?: Store<boolean>
  mount: UiMount
}

export type SidebarItemSpec = LabeledSlot & {
  title: string
  icon?: string
  onSelect?: () => void
  mainViewId?: string
  mount?: UiMount
} & ({ mount: UiMount } | { mainViewId: string } | { onSelect: () => void })

export interface TopbarPillSpec extends UiSlotBase {
  label: string
  active?: boolean
  onToggle?: () => void
}

export interface MainViewSpec extends LabeledSlot {
  title: string
  mount: UiMount
}

/**
 * Composer tray action (extra button beside `+` / `Ask approval` in the
 * `ChatComposer` upper tray). `mount` renders into a small inline node.
 */
export interface ComposerActionSpec extends UiSlotBase {
  title: string
  mount: UiMount
}

/**
 * Renders an agent body or a result card in the thread. A card carries
 * the command payload, summarized tool call, or artifact reference.
 */
export interface MessageRendererSpec extends UiSlotBase {
  /** Matches `Message.authorLabel`-scoped agents or `"*"` for any. */
  agentId?: string
  match?: Pick<MessageCard, "kind" | "name"> | { agentId: string }
  render(
    container: HTMLElement,
    message: Message & { card?: MessageCard },
  ): ReturnType<UiMount>
}

/**
 * Plugin-owned settings panel mounted on a dedicated Settings page.
 * Plugins provide a namespace to key their settings.
 */
export interface SettingsPanelSpec extends LabeledSlot {
  pluginId?: string
  namespace: string
  title: string
  description?: string
  mount: UiMount
}

interface PluginManagerContribution extends UiSlotBase {
  pluginId: string
}

interface PluginManagerAction extends PluginManagerContribution {
  label?: string
  getLabel?: () => string
  render(): React.ReactNode
}

interface PluginManagerTab extends PluginManagerAction {
  label: string
  icon?: React.ReactNode
}

interface PluginManagerDetailSection extends PluginManagerContribution {
  render(plugin: HostPluginEntry): React.ReactNode
}

/**
 * Slot-kind registry. Plugins that need new surfaces (T12
 * `composerAction` / `messageRenderer`) extend this
 * interface via module augmentation instead of changing the service.
 */
export interface UiSlotRegistry {
  pluginManagerTab: PluginManagerTab
  pluginManagerDetailSection: PluginManagerDetailSection
  pluginManagerAction: PluginManagerAction
  overlay: OverlaySpec
  settingsPanel: SettingsPanelSpec
  sidebarItem: SidebarItemSpec
  topbarPill: TopbarPillSpec
  mainView: MainViewSpec
  inspectorTab: InspectorTabSpec
  bottomPanel: BottomPanelSpec
  rightEdgeAction: RightEdgeActionSpec
  projectMenuItem: ProjectMenuItemSpec
  command: ClientCommandSpec
  keybinding: KeybindingSpec
  slashCommand: ClientSlashCommandSpec
  composerAction: ComposerActionSpec
  turnTail: UiSlotBase & {
    component: (props: {
      turn: Readonly<
        Pick<
          Turn,
          "id" | "threadId" | "status" | "triggerSequence" | "agentProfileId"
        >
      >
      events: readonly Readonly<TurnEvent>[]
    }) => React.ReactNode
  }
  messageRenderer: MessageRendererSpec
}

export type UiSlotKind = keyof UiSlotRegistry & string

const EMPTY_SNAPSHOT: readonly unknown[] = Object.freeze([])

type PanelParams = Record<string, unknown>
type PanelState = { panelId: string; params?: PanelParams } | null

function createBottomPanelController() {
  const state = createStore<PanelState>(null)
  const close = () => state.set(() => null)
  const open = (panelId: string, params?: PanelParams) =>
    state.set(() => ({ panelId, params }))
  const isOpen = (panelId?: string) => {
    const current = state.getSnapshot()
    return (
      current !== null && (panelId === undefined || current.panelId === panelId)
    )
  }
  return {
    getState: state.getSnapshot,
    subscribe: state.subscribe,
    open,
    close,
    isOpen,
    toggle(panelId: string, params?: PanelParams) {
      if (isOpen(panelId)) close()
      else open(panelId, params)
    },
  } satisfies HephClientContext["bottomPanel"] & { getState(): PanelState }
}

function createInspectorController(
  tabs: (kind?: string) => readonly InspectorTabSpec[],
) {
  type Inspector = HephClientContext["inspector"]
  type Selection = NonNullable<ReturnType<Inspector["getState"]>> & {
    requestedKind?: string
  }
  const state = createStore<Selection | null>(null)
  const close = () => state.set(() => null)
  function open(params?: Selection["params"], requestedKind?: string) {
    const uri = typeof params?.uri === "string" ? params.uri : ""
    const tab = resolveInspectorTab(tabs(requestedKind), uri, requestedKind)
    if (!tab) return false
    state.set(() => ({ tabId: tab.id, params, requestedKind }))
    return true
  }
  return {
    getState: state.getSnapshot,
    subscribe: state.subscribe,
    close,
    openTab(kind, params?: Selection["params"]) {
      open(params, kind)
    },
    openResource(uri, params?: Selection["params"]) {
      return open({ ...params, uri })
    },
    registered(kind?: string) {
      const active = state.getSnapshot()
      if (kind && active?.requestedKind === kind) open(active.params, kind)
    },
    reconcile(removedId) {
      const active = state.getSnapshot()
      if (
        active?.tabId === removedId &&
        !open(active.params, active.requestedKind)
      )
        close()
    },
  } satisfies Inspector & {
    registered(kind?: string): void
    reconcile(removedId: string): void
  }
}

interface Presentation {
  preferences: DevicePreferences
  theme?: ResolvedPluginTheme["terminal"]
}

/**
 * Browser-side Cordis layout-slot service (extension seam 5). Every
 * registration is a reversible `ctx.effect`: disposing the plugin fork
 * that registered a slot unregisters it, mirroring the host kernel's
 * `ctx.http` registry.
 */
export class UiService extends Service {
  private readonly slots = new Map<UiSlotKind, Map<string, unknown>>()
  private readonly snapshots = new Map<UiSlotKind, readonly unknown[]>()
  private readonly listeners = new Set<() => void>()

  readonly actions = createActionBus(() => this.notify())
  readonly pluginActions = pluginActions(this.actions)
  readonly toast = createToastController()
  readonly bottomPanel = createBottomPanelController()
  // Resource ties use insertion order, independent of the visual slot order.
  private inspectorTabs() {
    return [
      ...(this.slots.get("inspectorTab")?.values() ?? []),
    ] as InspectorTabSpec[]
  }

  visibleInspectorTabs() {
    const snapshot = this.workbench.getSnapshot()
    return this.inspectorTabs().filter(
      (tab) => tab.isVisible?.(snapshot) !== false,
    )
  }
  readonly inspector = createInspectorController((kind) =>
    kind ? this.visibleInspectorTabs() : this.inspectorTabs(),
  )
  readonly workbench: ReadonlyWorkbenchReader
  private readonly presentation = createStore<Presentation>({
    preferences: readPreferences(),
  })

  constructor(ctx: Context, stores: WorkbenchStores, nav: NavService) {
    super(ctx, "ui")
    this.workbench = createWorkbenchReader(stores, nav, this.presentation)
  }

  updatePresentation(
    preferences: DevicePreferences,
    theme: ResolvedPluginTheme["terminal"],
  ) {
    this.presentation.set((prev) =>
      prev.preferences === preferences && prev.theme === theme
        ? prev
        : { preferences, theme },
    )
  }

  register<K extends UiSlotKind>(kind: K, spec: UiSlotRegistry[K]): void {
    this.registerSlot(kind, spec)
  }

  registerPluginManagerTab(spec: PluginManagerTab): () => void {
    return this.registerSlot("pluginManagerTab", spec)
  }

  registerPluginManagerDetailSection(
    spec: PluginManagerDetailSection,
  ): () => void {
    return this.registerSlot("pluginManagerDetailSection", spec)
  }

  registerPluginManagerAction(spec: PluginManagerAction): () => void {
    return this.registerSlot("pluginManagerAction", spec)
  }

  private registerSlot<K extends UiSlotKind>(kind: K, spec: UiSlotRegistry[K]) {
    let byId = this.slots.get(kind)
    if (!byId) {
      byId = new Map()
      this.slots.set(kind, byId)
    }
    if (byId.has(spec.id)) {
      throw new Error(`duplicate ${kind} slot "${spec.id}"`)
    }
    byId.set(spec.id, spec)
    this.invalidate(kind)
    if (kind === "inspectorTab")
      this.inspector.registered((spec as InspectorTabSpec).kind)
    return this.ctx.effect(
      () => () => {
        const current = this.slots.get(kind)
        if (current?.get(spec.id) !== spec) {
          return
        }
        current.delete(spec.id)
        if (kind === "bottomPanel" && this.bottomPanel.isOpen(spec.id))
          this.bottomPanel.close()
        if (kind === "inspectorTab") this.inspector.reconcile(spec.id)
        this.invalidate(kind)
      },
      `ui.register(${kind}:${spec.id})`,
    )
  }

  /**
   * Frozen, referentially stable snapshot for `useSyncExternalStore` —
   * a new array identity is only produced when the kind actually changes.
   */
  get<K extends UiSlotKind>(kind: K): readonly UiSlotRegistry[K][] {
    const snapshot = this.snapshots.get(kind) ?? EMPTY_SNAPSHOT
    return snapshot as readonly UiSlotRegistry[K][]
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private invalidate(kind: UiSlotKind): void {
    const byId = this.slots.get(kind)
    const specs = byId ? [...byId.values()] : []
    specs.sort(
      (a, b) => ((a as UiSlotBase).order ?? 0) - ((b as UiSlotBase).order ?? 0),
    )
    this.snapshots.set(kind, Object.freeze(specs))
    this.notify()
  }

  private readonly mounts = new Map<string, Set<symbol>>()
  private mountedClientPlugins: readonly string[] = Object.freeze([])

  getMountedClientPlugins(): readonly string[] {
    return this.mountedClientPlugins
  }

  markClientPluginMounted(pluginId: string): () => void {
    const token = Symbol()
    const owners = this.mounts.get(pluginId) ?? new Set<symbol>()
    owners.add(token)
    if (owners.size === 1) {
      this.mounts.set(pluginId, owners)
      this.publishMounts()
    }
    return () => {
      if (
        !owners.delete(token) ||
        owners.size ||
        this.mounts.get(pluginId) !== owners
      )
        return
      this.mounts.delete(pluginId)
      this.publishMounts()
    }
  }

  clearMountedClientPlugins(): void {
    if (!this.mounts.size) return
    this.mounts.clear()
    this.publishMounts()
  }

  private publishMounts(): void {
    this.mountedClientPlugins = Object.freeze([...this.mounts.keys()])
    this.notify()
  }

  private notify(): void {
    for (const listener of [...this.listeners]) {
      listener()
    }
  }
}

function deepFreeze<T>(value: T): T {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child)
    Object.freeze(value)
  }
  return value
}

function createWorkbenchReader(
  stores: WorkbenchStores,
  nav: NavService,
  presentation: Store<Presentation>,
): ReadonlyWorkbenchReader {
  let snapshot: ReadonlyWorkbenchSnapshot | undefined
  const listeners = new Set<() => void>()
  function invalidate() {
    snapshot = undefined
    for (const listener of [...listeners]) listener()
  }
  for (const source of [
    nav.route,
    stores.localeStore,
    stores.themeStore,
    stores.colorThemeStore,
    stores.workspace,
    stores.channel,
    stores.thread,
    stores.turn,
    stores.agent,
    stores.worktree,
    stores.daemon,
    presentation,
  ])
    source.subscribe(invalidate)

  function getSnapshot(): ReadonlyWorkbenchSnapshot {
    if (snapshot) return snapshot
    const route = nav.route.getSnapshot()
    const workspaces = stores.workspace.getSnapshot()
    const channels = stores.channel.getSnapshot()
    const activeChannelId =
      route && "channelId" in route ? route.channelId : null
    const threads = activeChannelId
      ? stores.thread
          .getSnapshot()
          .filter((thread) => thread.channelId === activeChannelId)
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      : []
    const requested = route && "threadId" in route ? route.threadId : undefined
    const selected =
      threads.find((thread) => thread.id === requested) ??
      (route?.kind === "channel"
        ? threads.findLast((thread) => !isSubagentThread(thread))
        : undefined) ??
      threads.at(-1)
    const activeTurns = stores.turn
      .getSnapshot()
      .filter(
        (turn) =>
          turn.status === "queued" ||
          turn.status === "running" ||
          turn.status === "waiting_gate",
      )
    const { preferences, theme } = presentation.getSnapshot()
    const { monoFontSize, terminalShell, density } = preferences
    const daemon = stores.daemon.getSnapshot()
    const appearance = stores.themeStore.getSnapshot()
    const worktree = selected?.worktreeId
      ? stores.worktree
          .getSnapshot()
          .find((item) => item.id === selected.worktreeId)
      : undefined
    // Freeze copies so that even nested arrays stay private to the host.
    snapshot = deepFreeze(
      structuredClone({
        locale: stores.localeStore.getSnapshot(),
        appearance,
        colorThemeId: stores.colorThemeStore.getSnapshot(),
        activeWorkspaceId:
          resolveActiveWorkspaceId(route, channels, workspaces) ?? null,
        activeChannelId,
        activeThreadId: selected?.id ?? requested ?? null,
        activeThread: selected
          ? {
              id: selected.id,
              channelId: selected.channelId,
              title: selected.title,
              repoPath: selected.repoPath,
              worktreeId: selected.worktreeId,
            }
          : null,
        activeWorktreePath: worktree?.path ?? null,
        agents: stores.agent.getSnapshot(),
        preferences: { monoFontSize, terminalShell, density },
        activeTerminalTheme: { ...resolveTerminalTheme(appearance), ...theme },
        daemon: { state: daemon.state, url: daemon.endpoint?.url ?? "" },
        channels,
        workspaces,
        activeTurns,
      }),
    )
    return snapshot
  }
  return Object.freeze({
    getSnapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  })
}

type ClientServices = Pick<
  UiService,
  "workbench" | "inspector" | "actions" | "bottomPanel" | "toast"
>

declare module "cordis" {
  interface Context extends ClientServices {
    ui: UiService
    nav: NavService
    shellLayout: LayoutState
  }
}

interface ClientContext extends Context {
  ui: UiService
  nav: NavService
  shellLayout: LayoutState
  start(): Promise<void>
  dispose(): Promise<void>
  plugin(component: Component, ...args: unknown[]): Fiber
}

export interface ClientKernel extends ClientServices {
  ctx: ClientContext
  ui: UiService
  nav: NavService
  shellLayout: LayoutState
  /** Awaits every plugin fiber applied so far (host `ctx.start` mirror). */
  start(): Promise<void>
  /** Disposes every plugin fiber applied so far. */
  dispose(): Promise<void>
}

/**
 * Browser Cordis kernel: a plain `cordis` Context with the `ctx.ui`
 * layout-slot service plus the generic `ctx.nav` / `ctx.shellLayout` state
 * services installed, tracking applied plugin fibers so
 * `start()`/`dispose()` mirror the host kernel's lifecycle helpers.
 */
export function createClientKernel(
  stores = createWorkbenchStores(),
): ClientKernel {
  const ctx = new CordisContext() as ClientContext
  const nav = new NavService(stores)
  const ui = new UiService(ctx, stores, nav)
  const services = {
    workbench: ui.workbench,
    inspector: ui.inspector,
    actions: ui.actions,
    bottomPanel: ui.bottomPanel,
    toast: ui.toast,
  }
  for (const [key, value] of Object.entries(services)) ctx.provide(key, value)
  const layout = new LayoutState()
  ctx.provide("nav", nav)
  ctx.provide("shellLayout", layout)
  const fibers: Fiber[] = []
  const originalPlugin = ctx.plugin.bind(ctx)
  ctx.plugin = ((component: Component, ...args: unknown[]) => {
    const fiber = originalPlugin(component, ...(args as never[]))
    fibers.push(fiber)
    return fiber
  }) as ClientContext["plugin"]
  ctx.start = async () => {
    await Promise.all([...fibers])
  }
  ctx.dispose = async () => {
    const pending = fibers.splice(0)
    await Promise.all(pending.map((fiber) => fiber.dispose()))
  }
  return {
    ...services,
    ctx,
    ui,
    nav,
    shellLayout: layout,
    start: ctx.start.bind(ctx),
    dispose: ctx.dispose.bind(ctx),
  }
}
