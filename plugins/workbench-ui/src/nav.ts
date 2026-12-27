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

  setRoute(route: MainRoute | null): void {
    this.route.set(() => route)
  }

  /**
   * Navigate to a thread. DM channels collapse to the DM route; channel
   * routes carry the explicit thread (or its channel's first thread).
   * Unknown channels and channels without resolvable threads are no-ops.
   */
  openThread(input: { channelId: string; threadId?: string }): void {
    const channel = this.stores.channel
      .getSnapshot()
      .find((entry) => entry.id === input.channelId)
    if (channel === undefined) {
      return
    }
    if (channel.kind === "dm") {
      this.route.set(() => ({
        kind: "dm",
        channelId: channel.id,
        ...(input.threadId ? { threadId: input.threadId } : {}),
      }))
      return
    }
    const threadId =
      input.threadId ??
      this.stores.thread
        .getSnapshot()
        .find((thread) => thread.channelId === channel.id)?.id
    if (threadId === undefined) {
      return
    }
    this.route.set(() => ({
      kind: "channel",
      channelId: channel.id,
      threadId,
    }))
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
