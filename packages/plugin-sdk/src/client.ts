import type {
  AgentProfile,
  Channel,
  Message,
  PluginRuntimeHealth,
  StoreDomainEvent,
  Turn,
  TurnEvent,
  Workspace,
} from "@heph/protocol"
import type { InstalledPluginMetadata } from "./schema.js"
export interface ReadonlyWorkbenchSnapshot {
  readonly locale: "en" | "zh-CN"
  readonly appearance: "light" | "dark"
  readonly colorThemeId: string
  readonly activeWorkspaceId: string | null
  readonly activeChannelId: string | null
  readonly activeThreadId: string | null
  readonly activeThread: Readonly<{
    id: string
    channelId: string
    title?: string
    repoPath?: string
    worktreeId?: string
  }> | null
  readonly activeWorktreePath: string | null
  readonly agents: readonly Readonly<AgentProfile>[]
  readonly preferences: Readonly<{
    monoFontSize: number
    terminalShell: string
    density: string
  }>
  readonly activeTerminalTheme: Readonly<Record<string, string>>
  readonly daemon: Readonly<{ state: string; url: string }>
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
export interface HostPluginEntry extends InstalledPluginMetadata {
  id: string
  enabled: boolean
  bundled?: boolean
  status?: "active" | "blocked" | "disabled" | "error"
  health?: PluginRuntimeHealth
  error?: string
  dir?: string
  source?: string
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

export type ResourcePriority = "extension" | "builtin" | "fallback"

type PanelMount = (
  container: HTMLElement,
  params?: Record<string, unknown>,
) => ReturnType<UiMount>

export interface InspectorTabSpec extends LabeledSlot {
  title: string
  kind?: string
  keepAlive?: boolean
  customHeader?: boolean
  patterns?: readonly string[]
  priority?: ResourcePriority
  canOpen?: (uri: string) => boolean
  isVisible?: (snapshot: ReadonlyWorkbenchSnapshot) => boolean
  hasDot?: (snapshot: ReadonlyWorkbenchSnapshot) => boolean
  mount: PanelMount
}

export interface FileActionTarget {
  workspaceId: string
  threadId?: string
  path?: string
  compact?: boolean
  testId?: string
}

export interface FileActionSpec extends UiSlotBase {
  mount: (
    container: HTMLElement,
    target: FileActionTarget,
  ) => ReturnType<UiMount>
}

export interface FilePreviewTarget {
  workspaceId: string
  threadId?: string
  path: string
  line?: number
  file: {
    kind: "text" | "image" | "binary"
    mimeType?: string
    language?: string
    content?: string
    size: number
    truncated?: boolean
    previewUrl?: string
  }
}

export interface FilePreviewerSpec extends UiSlotBase {
  patterns?: readonly string[]
  priority?: ResourcePriority
  canPreview?: (target: FilePreviewTarget) => boolean
  mount: (
    container: HTMLElement,
    target: FilePreviewTarget,
  ) => ReturnType<UiMount>
}

export interface BottomPanelSpec extends UiSlotBase {
  title: string
  defaultHeight?: number
  minHeight?: number
  maxHeight?: number
  keepAlive?: boolean
  visibleWhen?: "thread" | "always"
  mount: PanelMount
}

export interface RightEdgeActionSpec extends LabeledSlot {
  title: string
  testId?: string
  iconMount: UiMount
  getActive?: () => boolean
  isVisible?: (snapshot: ReadonlyWorkbenchSnapshot) => boolean
  onClick: () => void
}

export interface ProjectMenuItemSpec extends UiSlotBase {
  getItems: (ctx: {
    workspaceId: string
    threadId?: string
    rootPath?: string
  }) => readonly {
    id: string
    label: string
    description?: string
    disabled?: boolean
    onSelect: () => void | Promise<void>
  }[]
}

export interface ClientCommandSpec extends UiSlotBase {
  label: string
  description?: string
  shortcut?: string
  keywords?: readonly string[]
  when?: (snapshot: ReadonlyWorkbenchSnapshot) => boolean
  run: () => void | Promise<void>
}

export interface KeybindingSpec extends UiSlotBase {
  chord: string
  when?: "always" | "thread"
  allowInInput?: boolean
  run: () => void | Promise<void>
}

export interface ClientSlashCommandSpec extends UiSlotBase {
  name: string
  description: string
  usage?: string
  run: (input: {
    args: string
    workspaceId: string | null
    channelId: string | null
    threadId: string | null
  }) => void | Promise<void>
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
  fileAction: FileActionSpec
  filePreviewer: FilePreviewerSpec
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
    }) => unknown
  }
  messageRenderer: MessageRendererSpec
}

export type UiSlotKind = keyof UiSlotRegistry & string

export interface ComposerContextInput {
  target?: { workspaceId: string; threadId?: string }
  title: string
  subtitle?: string
  kind?: "element" | "pdf" | "file" | "generic"
  text: string
  note?: string
  files?: File[]
  submit?: boolean
}

export interface BrowserState {
  url: string
  title: string
  canGoBack: boolean
  canGoForward: boolean
  loading: boolean
}

export interface ElementSelectionItem {
  tagName: string
  selector: string
  componentName?: string
  source?: { file: string; line?: number; column?: number }
  htmlPreview?: string
  styles?: Record<string, string>
}

export interface ElementSelection extends ElementSelectionItem {
  pageUrl: string
  pageTitle?: string
  screenshot?: Blob
  comment?: string
  action?: "attach" | "send" | "copy"
  elements?: ElementSelectionItem[]
}

export interface PickElementOptions {
  locale?: "en" | "zh-CN"
  theme?: "light" | "dark"
  canSend?: boolean
}

export interface ProfileMigrationResult {
  status: "completed" | "cancelled" | "unsupported"
  browser?: string
  importedCount?: number
}

export interface DesktopBrowserView {
  navigate(url: string): Promise<void>
  back(): Promise<void>
  forward(): Promise<void>
  reload(): Promise<void>
  stop(): Promise<void>
  clearCookies?(): Promise<void>
  setVisible(visible: boolean): void
  subscribe(listener: (state: BrowserState) => void): () => void
  pickElement(options?: PickElementOptions): Promise<ElementSelection | null>
  cancelPickElement?(): void
  dispose(): void
}

export interface DesktopBrowserService {
  mount(
    container: HTMLElement,
    options?: {
      profileId?: string
      persistent?: boolean
      userAgentMode?: "default" | "chromium"
    },
  ): Promise<DesktopBrowserView>
  requestProfileMigration(
    profileId: string,
    options?: { siteHost?: string },
  ): Promise<ProfileMigrationResult>
  clearProfile(profileId: string): Promise<void>
}

export interface HephClientContext {
  readonly desktop?: { readonly browser?: DesktopBrowserService }
  ui: {
    register<K extends UiSlotKind>(kind: K, spec: UiSlotRegistry[K]): void
    list<K extends UiSlotKind>(kind: K): readonly UiSlotRegistry[K][]
    subscribe(listener: () => void): () => void
  }
  workbench: ReadonlyWorkbenchReader
  rpc: { call<T = unknown>(method: string, params?: unknown): Promise<T> }
  inspector: {
    openTab(tabIdOrKind: string, params?: Record<string, unknown>): void
    openResource(uri: string, params?: Record<string, unknown>): boolean
    close(): void
    getState(): { tabId: string; params?: Record<string, unknown> } | null
    subscribe(listener: () => void): () => void
  }
  bottomPanel: {
    open(panelId: string, params?: Record<string, unknown>): void
    toggle(panelId: string, params?: Record<string, unknown>): void
    close(): void
    isOpen(panelId?: string): boolean
    subscribe(listener: () => void): () => void
  }
  actions: {
    register(
      name: string,
      handler: (payload?: unknown) => unknown | Promise<unknown>,
    ): () => void
    invoke<T = unknown>(name: string, payload?: unknown): Promise<T | undefined>
  }
  ws: { open(path: string, query?: Record<string, string>): WebSocket }
  resourceUrl(path: string): string
  events: { subscribe(listener: (event: StoreDomainEvent) => void): () => void }
  toast: {
    show(input: {
      title: string
      description?: string
      tone?: "info" | "done" | "warn" | "fail"
    }): void
  }
  nav: {
    openThread(channelId: string, threadId?: string): void
    openStart(): void
    openSettings(page?: string): void
  }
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
