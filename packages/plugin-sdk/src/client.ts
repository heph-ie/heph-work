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

interface PluginManagerAction<Node> extends PluginManagerContribution {
  label?: string
  getLabel?: () => string
  render(): Node
}

interface PluginManagerTab<Node> extends PluginManagerAction<Node> {
  label: string
  icon?: Node
}

interface PluginManagerDetailSection<Node> extends PluginManagerContribution {
  render(plugin: HostPluginEntry): Node
}

/**
 * Slot-kind registry. Plugins that need new surfaces (T12
 * `composerAction` / `messageRenderer`) extend this
 * interface via module augmentation instead of changing the service.
 */
export interface UiSlotRegistry<Node = unknown> {
  pluginManagerTab: PluginManagerTab<Node>
  pluginManagerDetailSection: PluginManagerDetailSection<Node>
  pluginManagerAction: PluginManagerAction<Node>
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
    }) => Node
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

export interface ComposerContextTarget {
  workspaceId: string
  threadId: string
}

export interface ComposerMetadata {
  url?: string
  path?: string
  line?: number
  page?: number
}

/** Whitelist fields and avoid sharing credentials, queries or fragments. */
export function sanitizeComposerMetadata(
  input: ComposerMetadata,
): ComposerMetadata {
  const result: ComposerMetadata = {}
  if (typeof input.url === "string") {
    const url = URL.parse(input.url)
    if (url && (url.protocol === "https:" || url.protocol === "http:")) {
      result.url = url.origin + url.pathname
    }
  }
  if (typeof input.path === "string") result.path = input.path
  for (const key of ["line", "page"] as const) {
    const value = input[key]
    if (value !== undefined && Number.isSafeInteger(value) && value > 0)
      result[key] = value
  }
  return result
}

export interface ComposerContextPayload extends ComposerContextInput {
  target: ComposerContextTarget
  kind: "element" | "pdf" | "file"
  /** Pass through sanitizeComposerMetadata before sharing. */
  metadata?: ComposerMetadata
}

interface BrowserLifecycle {
  status?: "mounting" | "ready" | "crashed" | "disposed"
  crashedReason?: string
  migrationSupported?: boolean
}

interface BrowserRequest {
  requestId?: string
  navigationGeneration?: number
}

export interface BrowserState extends BrowserLifecycle, BrowserRequest {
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

export interface ElementSelection extends ElementSelectionItem, BrowserRequest {
  pageUrl: string
  pageTitle?: string
  screenshot?: Blob
  comment?: string
  action?: "attach" | "send" | "copy"
  elements?: ElementSelectionItem[]
}

export interface PickElementOptions extends BrowserRequest {
  locale?: "en" | "zh-CN"
  theme?: "light" | "dark"
  canSend?: boolean
}

export interface ProfileMigrationResult {
  status: "completed" | "cancelled" | "unsupported"
  browser?: string
  importedCount?: number
}

/** Pin agent requests to the origin at which the user granted consent. */
interface BrowserControlOptions {
  expectedOrigin?: string
}

interface BrowserTarget extends BrowserControlOptions {
  ref: string
  generation: string
}

type BrowserActionResult = { ok: boolean; error?: string }

export interface DesktopBrowserControl {
  snapshot(options?: BrowserControlOptions & { maxChars?: number }): Promise<{
    generation: string
    url: string
    title: string
    tree: string
    truncated: boolean
  }>
  consoleMessages(
    options?: BrowserControlOptions & {
      limit?: number
      minLevel?: "debug" | "log" | "info" | "warn" | "error"
      since?: number
    },
  ): Promise<{
    messages: Array<{
      seq: number
      level: string
      text: string
      url?: string
      line?: number
      timestamp: number
    }>
    nextSince: number
  }>
  screenshot(options?: BrowserControlOptions & { maxWidth?: number }): Promise<{
    pngBase64: string
    width: number
    height: number
  }>
  click(
    options: BrowserTarget & {
      button?: "left" | "right"
      doubleClick?: boolean
    },
  ): Promise<BrowserActionResult>
  type(
    options: BrowserTarget & {
      text: string
      submit?: boolean
    },
  ): Promise<BrowserActionResult>
  pressKey(
    options: BrowserControlOptions & {
      generation: string
      key: string
      ref?: string
    },
  ): Promise<BrowserActionResult>
}

export type DesktopControlBridge = {
  [K in keyof DesktopBrowserControl]: (
    id: string,
    ...args: Parameters<DesktopBrowserControl[K]>
  ) => ReturnType<DesktopBrowserControl[K]>
}

/** Bind the trusted preload bridge to one view without exposing its id. */
export function bindDesktopControls(
  bridge: DesktopControlBridge,
  id: string,
  permissions: readonly string[] = [],
): Partial<DesktopBrowserControl> {
  if (
    !permissions.includes("desktop.browser") ||
    !permissions.includes("desktop.browser.control")
  )
    return {}
  return {
    snapshot: (options) => bridge.snapshot(id, options),
    consoleMessages: (options) => bridge.consoleMessages(id, options),
    screenshot: (options) => bridge.screenshot(id, options),
    click: (options) => bridge.click(id, options),
    type: (options) => bridge.type(id, options),
    pressKey: (options) => bridge.pressKey(id, options),
  }
}

/** Control methods are available only with desktop.browser.control. */
export interface DesktopBrowserView
  extends BrowserLifecycle,
    Partial<DesktopBrowserControl> {
  navigate(url: string, expectedOrigin?: string): Promise<void>
  back(): Promise<void>
  forward(): Promise<void>
  reload(): Promise<void>
  stop(): Promise<void>
  clearCookies?(): Promise<void>
  setVisible(visible: boolean): void
  subscribe(listener: (state: BrowserState) => void): () => void
  pickElement(options?: PickElementOptions): Promise<ElementSelection | null>
  cancelPickElement?(requestId?: string): void
  dispose(): void
}

export interface DesktopBrowserService
  extends BrowserLifecycle,
    BrowserRequest {
  mount(
    container: HTMLElement,
    options?: {
      requestId?: string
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

export type ActionResult<T> =
  | { status: "ok"; value: T }
  | { status: "unsupported" }
  | { status: "rejected"; code: string; message?: string }
  | { status: "failed"; code: string; message?: string }

export interface ActionCapabilities {
  hasAction?(id: string): boolean
  invokeActionResult?<T = unknown>(
    id: string,
    payload?: unknown,
  ): Promise<ActionResult<T>>
}

export interface HephClientContext extends ActionCapabilities {
  readonly desktop?: { readonly browser?: DesktopBrowserService }
  ui: {
    /** Host-rendered React node for a client slot, sharing workbench identity. */
    agentAvatar(
      agent: Pick<AgentProfile, "name" | "providerId" | "kind" | "avatar">,
    ): unknown
    register<K extends UiSlotKind>(kind: K, spec: UiSlotRegistry[K]): void
    list<K extends UiSlotKind>(kind: K): readonly UiSlotRegistry[K][]
    subscribe(listener: () => void): () => void
  }
  workbench: ReadonlyWorkbenchReader
  rpc: {
    /** Aborted when this plugin is disposed or its daemon is replaced. */
    readonly signal?: AbortSignal
    call<T = unknown>(method: string, params?: unknown): Promise<T>
  }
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
  actions: ActionCapabilities & {
    register(
      name: string,
      handler: (payload?: unknown) => unknown | Promise<unknown>,
    ): () => void
    invoke<T = unknown>(name: string, payload?: unknown): Promise<T | undefined>
  }
  ws: { open(path: string, query?: Record<string, string>): WebSocket }
  resourceUrl(path: string): string
  events: {
    /** Reload RPC-backed projections on socket open or a sequence gap. */
    subscribe(
      listener: (event: StoreDomainEvent) => void,
      onResync?: () => void,
    ): () => void
  }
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
      | "react"
      | "jsxRuntime"
      | "reactDOM"
      | "reactDOMClient"
      | "ui"
      | "icons"
      | "sdk",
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

export type WorkspaceFileTarget = Pick<
  FilePreviewTarget,
  "workspaceId" | "threadId" | "path" | "line"
>

const filePrefix = "heph://file/"

export function encodeWorkspaceFileUri({
  workspaceId,
  path,
  threadId,
  line,
}: WorkspaceFileTarget): string {
  if (
    !workspaceId ||
    !path ||
    threadId === "" ||
    (line !== undefined && (!Number.isSafeInteger(line) || line < 1))
  ) {
    throw new TypeError("Invalid workspace file target")
  }
  const query = new URLSearchParams({ workspaceId })
  if (threadId !== undefined) query.set("threadId", threadId)
  if (line !== undefined) query.set("line", String(line))
  const encodedPath = path.split("/").map(encodeURIComponent).join("/")
  return `${filePrefix}${encodedPath}?${query}`
}

export function decodeWorkspaceFileUri(
  uri: string,
): WorkspaceFileTarget | null {
  if (!uri.startsWith(filePrefix) || uri.includes("#")) return null
  const separator = uri.indexOf("?")
  if (separator <= filePrefix.length) return null
  const rawQuery = uri.slice(separator + 1)
  try {
    // URLSearchParams alone silently replaces malformed escapes.
    decodeURIComponent(rawQuery)
    const query = new URLSearchParams(rawQuery)
    const workspaceId = query.get("workspaceId")
    const threadId = query.get("threadId")
    const line = query.get("line")
    if (
      !workspaceId ||
      threadId === "" ||
      ["workspaceId", "threadId", "line"].some(
        (key) => query.getAll(key).length > 1,
      )
    )
      return null
    const result: WorkspaceFileTarget = {
      workspaceId,
      path: decodeURIComponent(uri.slice(filePrefix.length, separator)),
    }
    if (threadId !== null) result.threadId = threadId
    if (line !== null) {
      if (!/^[1-9]\d*$/.test(line) || !Number.isSafeInteger(Number(line)))
        return null
      result.line = Number(line)
    }
    return result
  } catch {
    return null
  }
}

export async function openThread(
  ctx: HephClientContext,
  item: { channelId?: string; threadId?: string },
) {
  if (!item.channelId || !item.threadId) return
  try {
    await ctx.actions.invoke("workbench.hydrate")
    ctx.nav.openThread(item.channelId, item.threadId)
  } catch (e) {
    ctx.toast.show({ tone: "fail", title: String(e) })
  }
}
