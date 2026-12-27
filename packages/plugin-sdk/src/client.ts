import type {
  Channel,
  Message,
  PluginRuntimeHealth,
  Turn,
  TurnEvent,
  Workspace,
} from "@heph/protocol"
export interface ReadonlyWorkbenchSnapshot {
  readonly locale: "en" | "zh-CN"
  readonly appearance: "light" | "dark"
  readonly colorThemeId: string
  readonly activeWorkspaceId: string | null
  readonly activeChannelId: string | null
  readonly activeThreadId: string | null
  readonly workspaces: readonly Readonly<Workspace>[]
  readonly channels: readonly Readonly<Channel>[]
  readonly activeTurns: readonly Readonly<Turn>[]
}
export interface ReadonlyWorkbenchReader {
  getSnapshot(): ReadonlyWorkbenchSnapshot
  subscribe(listener: () => void): () => void
}
export interface Store<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
  set(updater: (prev: T) => T): void
}
export interface MessageCard {
  kind: "command" | "tool" | "artifact"
  name: string
  payload: unknown
}
export interface HostPluginEntry {
  id: string
  enabled: boolean
  bundled?: boolean
  status?: "active" | "blocked" | "disabled" | "error"
  health?: PluginRuntimeHealth
  error?: string
  dir?: string
  source?: string
  version?: string
  adoptedBy?: string
  pendingRestart?: boolean
}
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
  render(): unknown
}

interface PluginManagerTab extends PluginManagerAction {
  label: string
  icon?: unknown
}

interface PluginManagerDetailSection extends PluginManagerContribution {
  render(plugin: HostPluginEntry): unknown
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
    }) => unknown
  }
  messageRenderer: MessageRendererSpec
}

export type UiSlotKind = keyof UiSlotRegistry & string

export interface HephClientContext {
  ui: { register<K extends UiSlotKind>(kind: K, spec: UiSlotRegistry[K]): void }
  workbench: ReadonlyWorkbenchReader
  rpc: { call<T = unknown>(method: string, params?: unknown): Promise<T> }
  readonly runtime: Readonly<
    Record<
      "react" | "jsxRuntime" | "reactDOM" | "reactDOMClient" | "ui" | "icons",
      Readonly<Record<string, unknown>>
    >
  >
}
type ClientApply = (
  ctx: HephClientContext,
  config?: unknown,
) => void | Promise<void>
export type HephClientPlugin =
  ClientApply | { name?: string; apply: ClientApply }
export function defineClientPlugin<T extends HephClientPlugin>(plugin: T): T {
  return plugin
}
