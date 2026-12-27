import { StrictMode } from "react"
import { createRoot } from "react-dom/client"
import "./styles/tokens.css"
import { AppProvider } from "./app-context.js"
import {
  type DaemonBootstrap,
  persistEndpoint,
  resolveBootstrap,
} from "./bootstrap.js"
import { type ClientKernel, createClientKernel } from "./client-kernel.js"
import { hydrateStores } from "./hydration.js"
import { detectLocale } from "./i18n/index.js"
import {
  findWorkspaceChannels,
  mainRootThreadId,
} from "./lib/project-helpers.js"
import { DaemonRpcClient } from "./rpc-client.js"
import {
  createStore,
  createWorkbenchStores,
  type WorkbenchStores,
} from "./stores.js"
import { WorkbenchShell } from "./views/WorkbenchShell.js"

interface ClientPluginEntryDto {
  id: string
  url: string
  config?: unknown
}

/**
 * Discover and mount browser client plugin entries (BF-4). Entries come
 * from the daemon's generic registry; each module is imported over the
 * authenticated URL and mounted as a Cordis component on the shared
 * client kernel, receiving the workbench client/stores/nav/layout via
 * its plugin config. Failures isolate per entry and never break the
 * shell. Plugin ids and URLs are opaque here.
 */
export async function loadClientPlugins(
  kernel: ClientKernel,
  client: DaemonRpcClient,
  stores: WorkbenchStores,
  isCurrent: () => boolean,
): Promise<void> {
  stores.clientPluginErrors.set(() => ({}))
  let entries: ClientPluginEntryDto[]
  try {
    entries = await client.call<ClientPluginEntryDto[]>("plugin.clientEntries")
  } catch {
    return
  }
  const { endpoint } = stores.daemon.getSnapshot()
  if (!isCurrent() || endpoint === null) return
  for (const entry of entries) {
    function report(error: unknown) {
      if (!isCurrent()) return
      // Browser import errors can include the authenticated module URL.
      const message = (
        error instanceof Error ? error.message : String(error)
      ).replace(/([?&]token=)[^&#\s]*/gi, "$1[redacted]")
      console.error(`client plugin "${entry.id}" failed to mount`, message)
      stores.clientPluginErrors.set((prev) => ({
        ...prev,
        [entry.id]: message,
      }))
    }
    try {
      // Fully dynamic: the daemon decides what loads; Vite must leave
      // the specifier untouched.
      const mod = (await import(
        /* @vite-ignore */
        client.resourceUrl(entry.url)
      )) as {
        default?: unknown
        apply?: unknown
      }
      if (!isCurrent()) return
      const apply =
        typeof mod.default === "function"
          ? mod.default
          : ((mod.default as { apply?: unknown } | undefined)?.apply ??
            mod.apply)
      if (typeof apply !== "function") {
        throw new Error(`client plugin "${entry.id}" exposes no apply()`)
      }
      const config = {
        ...(typeof entry.config === "object" && entry.config !== null
          ? entry.config
          : {}),
        client,
        stores,
        nav: kernel.nav,
        shellLayout: kernel.shellLayout,
      }
      const fiber = kernel.ctx.plugin(
        {
          name: entry.id,
          apply: apply as (ctx: unknown, config: unknown) => unknown,
        },
        config,
      )
      void Promise.resolve(fiber).catch(report)
    } catch (error) {
      report(error)
    }
  }
}

/**
 * Mount the production workbench. Returns the client kernel so embedders
 * (and tests) can drive the same `ctx.nav` / `ctx.shellLayout` state the
 * React shell subscribes to.
 */
export function mountWorkbench(target: HTMLElement): ClientKernel {
  // Stores FIRST (Guardrail G2): the kernel's nav and every mounted
  // client plugin must share this hydrated instance, or openThread/
  // openSession resolve against an empty projection.
  const stores = createWorkbenchStores()
  const hydratedStore = createStore(false)
  const kernel = createClientKernel(stores)
  void kernel.start()
  const locale = detectLocale()
  const bootstrap: DaemonBootstrap | null = resolveBootstrap()

  // Hydrate once per endpoint as soon as the event stream is online.
  let hydratedUrl: string | null = null
  let hydrating = false
  let hydrateGen = 0
  let lastState: string | null = null

  const client = new DaemonRpcClient({
    endpoint: bootstrap ?? { url: "http://127.0.0.1:0", token: "" },
    daemonStore: stores.daemon,
    onEnvelope: (envelope) => stores.applyEnvelope(envelope),
    onSwitch: () => {
      hydrateGen += 1
      hydratedUrl = null
      hydrating = false
      lastState = null
      hydratedStore.set(() => false)
      stores.resetEphemeral()
    },
    // BF-6: a daemon switch (DaemonSwitcher / command palette) persists
    // so a refresh reconnects without re-entering the token.
    onEndpointSwitch: (endpoint) => persistEndpoint(endpoint),
  })

  stores.daemon.subscribe(() => {
    const { endpoint, state } = stores.daemon.getSnapshot()
    if (
      state === "online" &&
      endpoint !== null &&
      lastState !== "online" &&
      hydratedUrl !== endpoint.url &&
      !hydrating
    ) {
      const gen = ++hydrateGen
      hydratedUrl = endpoint.url
      hydrating = true
      hydratedStore.set(() => false)
      void hydrateStores(client, stores, () => gen === hydrateGen)
        .then(() => {
          if (gen !== hydrateGen) return
          hydratedStore.set(() => true)
          // Auto-land on `✦ Main` of the first workspace after initial
          // hydration so the workbench never opens to a blank sheet.
          if (kernel.nav.route.getSnapshot() === null) {
            const workspaces = stores.workspace.getSnapshot()
            const channels = stores.channel.getSnapshot()
            const threads = stores.thread.getSnapshot()
            const firstWorkspace = workspaces[0]
            const mainChannel = firstWorkspace
              ? findWorkspaceChannels(channels, firstWorkspace.id).mainChannel
              : channels.find((ch) => ch.kind === "channel")
            if (mainChannel) {
              kernel.nav.setRoute({
                kind: "channel",
                channelId: mainChannel.id,
                threadId: mainRootThreadId(threads, mainChannel.id),
              })
            } else {
              const firstDm = channels.find((ch) => ch.kind === "dm")
              if (firstDm) {
                kernel.nav.setRoute({ kind: "dm", channelId: firstDm.id })
              }
            }
          }
          return loadClientPlugins(
            kernel,
            client,
            stores,
            () => gen === hydrateGen,
          )
        })
        .catch(() => {
          if (gen !== hydrateGen) return
          hydratedUrl = null
        })
        .finally(() => {
          if (gen !== hydrateGen) return
          hydrating = false
        })
    }
    lastState = state
  })

  if (bootstrap) {
    client.connect()
  }

  createRoot(target).render(
    <StrictMode>
      <AppProvider
        client={client}
        hydratedStore={hydratedStore}
        initialLocale={locale}
        nav={kernel.nav}
        shellLayout={kernel.shellLayout}
        stores={stores}
        ui={kernel.ui}
      >
        <WorkbenchShell />
      </AppProvider>
    </StrictMode>,
  )
  return kernel
}

const container = document.getElementById("root")
if (container) {
  mountWorkbench(container)
}
