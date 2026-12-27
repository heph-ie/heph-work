import type {
  ReadonlyWorkbenchReader,
  ReadonlyWorkbenchSnapshot,
} from "@heph/plugin-sdk/client"
import type { Message, Turn, TurnEvent } from "@heph/protocol"
import type { Component, Context, Fiber } from "cordis"
import { Context as CordisContext, Service } from "cordis"
import {
  isSubagentThread,
  resolveActiveWorkspaceId,
} from "./lib/project-helpers.js"
import { LayoutState, NavService } from "./nav.js"
import type { HostPluginEntry } from "./rpc-client.js"
import type { MessageCard } from "./stores.js"
import {
  createWorkbenchStores,
  type Store,
  type WorkbenchStores,
} from "./stores.js"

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

export interface InspectorTabSpec extends LabeledSlot {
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

  constructor(ctx: Context) {
    super(ctx, "ui")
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
    return this.ctx.effect(
      () => () => {
        const current = this.slots.get(kind)
        if (current?.get(spec.id) !== spec) {
          return
        }
        current.delete(spec.id)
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
    // Freeze copies so that even nested arrays stay private to the host.
    snapshot = deepFreeze(
      structuredClone({
        locale: stores.localeStore.getSnapshot(),
        appearance: stores.themeStore.getSnapshot(),
        colorThemeId: stores.colorThemeStore.getSnapshot(),
        activeWorkspaceId:
          resolveActiveWorkspaceId(route, channels, workspaces) ?? null,
        activeChannelId,
        activeThreadId: selected?.id ?? requested ?? null,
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

declare module "cordis" {
  interface Context {
    workbench: ReadonlyWorkbenchReader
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

export interface ClientKernel {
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
  const ui = new UiService(ctx)
  const nav = new NavService(stores)
  ctx.provide("workbench", createWorkbenchReader(stores, nav))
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
    ctx,
    ui,
    nav,
    shellLayout: layout,
    start: ctx.start.bind(ctx),
    dispose: ctx.dispose.bind(ctx),
  }
}
