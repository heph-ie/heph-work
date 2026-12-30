import type { MainRoute } from "./routes.js"
import { createStore, type Store, type WorkbenchStores } from "./stores.js"

/**
 * Generic client navigation state (extension seam 5). React-free by
 * design: the React shell subscribes to the same stores, and
 * framework-agnostic plugins drive navigation through the methods.
 */
export class NavService {
  readonly route: Store<MainRoute | null>
  readonly mainView: Store<string | null>

  constructor(private readonly stores: WorkbenchStores) {
    this.route = createStore<MainRoute | null>(null)
    this.mainView = createStore<string | null>(null)
  }

  setRoute(route: MainRoute | LegacyRoute | null): void {
    if (route?.kind === "dm") {
      this.route.set(() => ({
        kind: "channel",
        channelId: route.channelId,
        threadId: route.threadId ?? this.defaultThread(route.channelId) ?? "",
      }))
      return
    }
    if (route && isLegacySection(route)) {
      this.route.set(() => settingsRoute(route.kind))
      return
    }
    this.route.set(() => route)
  }

  private defaultThread(channelId: string) {
    return this.stores.thread
      .getSnapshot()
      .find((thread) => thread.channelId === channelId)?.id
  }

  openThread(input: { channelId: string; threadId?: string }): void {
    const channel = this.stores.channel
      .getSnapshot()
      .find((entry) => entry.id === input.channelId)
    if (channel === undefined) {
      return
    }
    const threadId = input.threadId ?? this.defaultThread(channel.id)
    if (threadId === undefined) {
      return
    }
    this.route.set(() => ({
      kind: "channel",
      channelId: channel.id,
      threadId,
    }))
  }

  // Bot chats share the channel route, so inbox links, plugin navigation,
  // history hydration and the inspector all resolve the same conversation.
  private botChat(threadId: string) {
    const thread = this.stores.thread
      .getSnapshot()
      .find((t) => t.id === threadId)
    if (!thread || thread.parentThreadId) return
    const home = this.stores.workspace
      .getSnapshot()
      .find((w) => w.id === thread.workspaceId && w.kind === "bot_home")
    if (
      home &&
      this.stores.agent
        .getSnapshot()
        .some((a) => a.id === home.botAgentId && !a.archivedAt)
    )
      return thread
  }

  rememberBotChat(endpoint: string) {
    const route = this.route.getSnapshot()
    const key = `heph.botChat.${endpoint}`
    try {
      if (route?.kind === "channel" && this.botChat(route.threadId)) {
        sessionStorage.setItem(key, route.threadId)
      } else {
        sessionStorage.removeItem(key)
      }
    } catch {
      // Browsers may disable storage.
    }
  }

  restoreBotChat(endpoint: string) {
    let id: string | null
    try {
      id = sessionStorage.getItem(`heph.botChat.${endpoint}`)
    } catch {
      return
    }
    const thread = id && this.botChat(id)
    if (thread)
      this.openThread({ channelId: thread.channelId, threadId: thread.id })
  }

  openNeedsYou(): void {
    this.route.set(() => ({ kind: "needs-you" }))
  }

  setMainView(id: string): void {
    this.mainView.set(() => id)
  }

  /** Close any plugin main view, returning to the chat projection. */
  closeMainView(): void {
    this.mainView.set(() => null)
  }
}

/** Generic layout state, shared React ↔ plugins. */
export class LayoutState {
  readonly sidebarCollapsed: Store<boolean>

  readonly chromeMode = createStore<"default" | "shared-compact">("default")

  setChromeMode(mode: "default" | "shared-compact"): void {
    this.chromeMode.set(() => mode)
  }

  constructor() {
    this.sidebarCollapsed = createStore(false)
  }

  toggleSidebar(): void {
    this.sidebarCollapsed.set((prev) => !prev)
  }
}

const settingsAliases = {
  appearance: { kind: "settings-preferences" },
  preferences: { kind: "settings-preferences" },
  chat: { kind: "settings-preferences" },
  notifications: { kind: "settings-preferences" },
  agents: { kind: "settings-agents" },
  "acp-agents": { kind: "settings-acp-agents" },
  roles: { kind: "settings-agents" },
  permissions: { kind: "settings-acp-agents" },
  workspaces: { kind: "settings-workspaces" },
  plugins: { kind: "settings-plugins" },
  mcp: { kind: "settings-plugins", initialTab: "mcp" },
  system: { kind: "settings-daemon" },
  daemon: { kind: "settings-daemon" },
} as const satisfies Record<string, MainRoute>

type Section = keyof typeof settingsAliases
type LegacyRoute =
  { kind: "dm"; channelId: string; threadId?: string } | LegacySection

type LegacySection = {
  kind: Exclude<Section | `settings-${Section}`, MainRoute["kind"]>
}

function isLegacySection(
  route: MainRoute | LegacySection,
): route is LegacySection {
  const normalized = settingsRoute(route.kind)
  return normalized !== null && normalized.kind !== route.kind
}

export function settingsRoute(id: string) {
  const section = id.replace(/^settings-/, "")
  return Object.hasOwn(settingsAliases, section)
    ? settingsAliases[section as Section]
    : null
}

export function initialRoute(url: URL): MainRoute | LegacyRoute | null {
  const params = url.searchParams
  const target =
    params.get("settings") ??
    params.get("section") ??
    params.get("kind") ??
    params.get("route") ??
    (url.hash.slice(1).replace(/^\/?settings\//, "") || null)
  const channelId = params.get("channelId")
  if (target === "dm" && channelId)
    return {
      kind: "dm",
      channelId,
      threadId: params.get("threadId") ?? undefined,
    }
  return target ? settingsRoute(target) : null
}
