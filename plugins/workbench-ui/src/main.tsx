import * as sdk from "@heph/plugin-sdk/client"
import { isProjectWorkspace } from "@heph/protocol"
import * as ui from "@heph/ui"
import { formatErrorMessage } from "@heph/ui"
import * as icons from "lucide-react"
import * as react from "react"
import * as jsxRuntime from "react/jsx-runtime"
import * as reactDOM from "react-dom"
import * as reactDOMClient from "react-dom/client"
import { desktopServices } from "./lib/desktop-browser.js"

import "./styles/tokens.css"
import { AppProvider, initialTheme } from "./app-context.js"
import {
  type DaemonBootstrap,
  persistEndpoint,
  resolveBootstrap,
} from "./bootstrap.js"
import { type ClientKernel, createClientKernel } from "./client-kernel.js"
import { DesktopCloseDialog } from "./components/DesktopCloseDialog.js"
import { hydrateStores, watchSynchronization } from "./hydration.js"
import { detectLocale } from "./i18n/index.js"
import {
  findWorkspaceChannels,
  mainRootThreadId,
} from "./lib/project-helpers.js"
import { initialRoute, settingsRoute } from "./nav.js"
import { consumePluginRestart } from "./plugin-restart.js"
import { AgentAvatar } from "./primitives/AgentAvatar.js"
import { createScopedRpcClient, DaemonRpcClient } from "./rpc-client.js"
import {
  createStore,
  createWorkbenchStores,
  type WorkbenchStores,
} from "./stores.js"
import { WorkbenchShell } from "./views/WorkbenchShell.js"

export interface ClientFrontendRuntime {
  readonly sdk: typeof sdk
  readonly icons: typeof icons
  readonly react: typeof import("react")
  readonly jsxRuntime: typeof import("react/jsx-runtime")
  readonly reactDOM: typeof import("react-dom")
  readonly reactDOMClient: typeof import("react-dom/client")
  readonly ui: typeof import("@heph/ui")
}

const frontendRuntime: ClientFrontendRuntime = Object.freeze({
  react,
  jsxRuntime,
  reactDOM,
  reactDOMClient,
  icons,
  ui,
  sdk,
})

Object.assign(globalThis, { __HEPH_RUNTIME__: frontendRuntime })

const browserBridge = window.hephDesktop?.consumeBrowser()

interface ClientPluginEntryDto {
  permissions?: readonly string[]
  id: string
  url: string
  styles?: string[]
  config?: unknown
}

export async function loadClientPlugins(
  kernel: ClientKernel,
  client: DaemonRpcClient,
  stores: WorkbenchStores,
  isMounted: () => boolean,
  timeoutMs = 10_000,
): Promise<void> {
  const generation = client.endpointGeneration
  const isCurrent = () =>
    generation === client.endpointGeneration && isMounted()
  if (!isCurrent()) return
  kernel.ui.clearMountedClientPlugins()
  stores.clientPluginErrors.set(() => ({}))
  let entries: ClientPluginEntryDto[]
  try {
    entries = await client.call<ClientPluginEntryDto[]>("plugin.clientEntries")
  } catch {
    return
  }
  const { endpoint } = stores.daemon.getSnapshot()
  if (!isCurrent() || endpoint === null) return
  const { nav, workbench, inspector, bottomPanel, actions } = kernel
  await kernel.ctx.plugin((ctx) => {
    ctx.effect(() =>
      actions.register("workbench.hydrate", async () => {
        if (isCurrent()) await hydrateStores(client, stores, isCurrent)
      }),
    )
  })
  const services = {
    runtime: frontendRuntime,
    toast: {
      show: (input) =>
        isCurrent() &&
        kernel.toast.show({
          ...input,
          tone: input.tone === "info" ? "neutral" : input.tone,
        }),
    },
    nav: {
      openThread(channelId, threadId) {
        if (!isCurrent()) return
        nav.closeMainView()
        nav.openThread({ channelId, threadId })
      },
      openStart() {
        if (!isCurrent()) return
        nav.closeMainView()
        nav.setRoute({ kind: "start" })
      },
      openSettings(page) {
        if (!isCurrent()) return
        nav.closeMainView()
        const panel = page
          ? kernel.ui
              .get("settingsPanel")
              .find(
                (item) =>
                  item.id === page ||
                  item.pluginId === page ||
                  item.namespace === page,
              )
          : undefined
        nav.setRoute(
          settingsRoute(page ?? "preferences") ??
            (panel
              ? { kind: "settings-plugin-panel", panelId: panel.id }
              : { kind: "settings-preferences" }),
        )
      },
    },
  } satisfies Pick<sdk.HephClientContext, "runtime" | "toast" | "nav">
  await Promise.allSettled(
    entries.map(async (entry) => {
      if (!isCurrent()) return
      const canBrowse = entry.permissions?.includes("desktop.browser")
      const canInspect =
        entry.permissions?.includes("desktop.browser.inspect") ?? false
      function report(error: unknown, id = entry.id) {
        if (!isCurrent()) return
        // Browser import errors can include the authenticated module URL.
        const message = formatErrorMessage(error).replace(
          /([?&]token=)[^&#\s]*/gi,
          "$1[redacted]",
        )
        console.warn(`client plugin "${id}" failed to mount`, message)
        stores.clientPluginErrors.set((prev) => ({
          ...prev,
          [id]: message,
        }))
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      const deadline = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(new Error(`Plugin loading timed out after ${timeoutMs}ms`)),
          timeoutMs,
        )
      })
      try {
        // Fully dynamic: the daemon decides what loads; Vite must leave
        // the specifier untouched.
        const mod = (await Promise.race([
          deadline,
          import(
            /* @vite-ignore */
            client.resourceUrl(entry.url)
          ),
        ])) as {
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
        const fiber = kernel.ctx.plugin({
          name: entry.id,
          apply(ctx) {
            if (!isCurrent()) return
            const { active, check, rpc, revoke } = createScopedRpcClient(
              client,
              isCurrent,
            )
            ctx.effect(() => revoke)
            for (const path of entry.styles ?? []) {
              const link = document.createElement("link")
              link.rel = "stylesheet"
              link.href = client.resourceUrl(path)
              link.dataset.hephPluginStyle = entry.id
              ctx.effect(() => {
                document.head.append(link)
                return () => link.remove()
              })
            }
            // Subscriptions can race fiber disposal during an asynchronous unmount.
            const own = (subscribe: () => () => void) =>
              active() ? ctx.effect(subscribe) : () => {}
            const scoped = <
              T extends Pick<sdk.ReadonlyWorkbenchReader, "subscribe">,
            >(
              service: T,
            ) => ({
              ...service,
              subscribe: (listener: () => void) =>
                own(() =>
                  service.subscribe(() => {
                    if (active()) listener()
                  }),
                ),
            })
            const capabilities: Required<sdk.ActionCapabilities> = {
              hasAction: (name) => active() && actions.hasAction(name),
              async invokeActionResult<T>(name: string, payload?: unknown) {
                if (!active()) return { status: "unsupported" }
                return actions.invokeActionResult<T>(name, payload)
              },
            }
            const slots = ctx.ui as Pick<
              sdk.HephClientContext["ui"],
              "register"
            >
            const context: sdk.HephClientContext = {
              ...services,
              ...capabilities,
              rpc,
              resourceUrl(path) {
                check()
                return client.resourceUrl(path)
              },
              ws: {
                open(path, query) {
                  check()
                  const socket = client.openWebSocket(path, query)
                  const close = () => socket.close()
                  rpc.signal.addEventListener("abort", close, { once: true })
                  socket.addEventListener(
                    "close",
                    () => rpc.signal.removeEventListener("abort", close),
                    { once: true },
                  )
                  return socket
                },
              },
              desktop: canBrowse
                ? desktopServices(
                    browserBridge,
                    canInspect,
                    (cleanup) => ctx.effect(() => cleanup),
                    entry.permissions,
                  )
                : undefined,
              inspector: scoped(inspector),
              bottomPanel: scoped(bottomPanel),
              workbench: Object.freeze(scoped(workbench)),
              ui: {
                agentAvatar: (agent) => {
                  check()
                  return (
                    <span aria-hidden="true" className="inline-flex">
                      <AgentAvatar
                        {...agent}
                        size="sm"
                        uploadedAvatarUrl={
                          agent.avatar?.kind === "uploaded"
                            ? client.avatarUrl(agent.avatar.avatarId)
                            : undefined
                        }
                      />
                    </span>
                  )
                },
                list: (kind) => ctx.ui.get(kind),
                subscribe: (listener) =>
                  own(() =>
                    ctx.ui.subscribe(() => {
                      if (active()) listener()
                    }),
                  ),
                register(kind, spec) {
                  if (active()) slots.register(kind, spec)
                },
              },
              events: {
                subscribe: (listener, onResync) =>
                  own(() =>
                    client.subscribeEvents(
                      (event) => {
                        if (active()) listener(event)
                      },
                      () => {
                        if (active()) onResync?.()
                      },
                    ),
                  ),
              },
              actions: {
                register: (name, handler) =>
                  own(() =>
                    kernel.ui.pluginActions.register(name, (payload) =>
                      active() ? handler(payload) : undefined,
                    ),
                  ),
                async invoke<T>(name: string, payload?: unknown) {
                  if (active()) return actions.invoke<T>(name, payload)
                },
                ...capabilities,
              },
            }
            return Promise.race([deadline, apply(context, entry.config)])
          },
        })
        try {
          await fiber
          if (isCurrent() && fiber.isLive) {
            fiber.effect(() => kernel.ui.markClientPluginMounted(entry.id))
          }
        } catch (error) {
          await fiber.dispose()
          throw error
        }
      } catch (error) {
        report(error)
      } finally {
        clearTimeout(timer)
      }
    }),
  )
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
  kernel.nav.setRoute(initialRoute(new URL(window.location.href)))
  void kernel.start()
  const locale = detectLocale()
  stores.localeStore.set(() => locale)
  stores.themeStore.set(initialTheme)
  const bootstrap: DaemonBootstrap | null = resolveBootstrap()

  // Initialize plugins once per endpoint and refresh projections on reconnect.
  let hydratedUrl: string | null = null
  kernel.nav.route.subscribe(() => {
    if (hydratedUrl) kernel.nav.rememberBotChat(hydratedUrl)
  })
  let disposing = Promise.resolve()
  let hydrateGen = 0

  const client = new DaemonRpcClient({
    endpoint: bootstrap ?? { url: "http://127.0.0.1:0", token: "" },
    daemonStore: stores.daemon,
    onEnvelope: (envelope) => stores.applyEnvelope(envelope),
    onSwitch: () => {
      hydrateGen += 1
      kernel.toast.clear()
      const cleanup = kernel.dispose().catch((error) => {
        console.error("Failed to dispose client plugins", error)
      })
      disposing = Promise.all([disposing, cleanup]).then(() => {})
      kernel.shellLayout.setChromeMode("default")
      hydratedUrl = null
      hydratedStore.set(() => false)
      stores.resetEphemeral()
    },
    // BF-6: a daemon switch (System settings) persists
    // so a refresh reconnects without re-entering the token.
    onEndpointSwitch: (endpoint) => persistEndpoint(endpoint),
  })

  watchSynchronization(stores, (url, newSocket) => {
    if (newSocket) stores.themeRevision.set((revision) => revision + 1)
    // Keep plugin registrations, navigation and drafts alive on resync.
    if (hydratedUrl === url) {
      const gen = hydrateGen
      void hydrateStores(
        client,
        stores,
        () => gen === hydrateGen,
        newSocket,
      ).catch((error) => console.error("Workbench resync failed", error))
      return
    }
    const gen = ++hydrateGen
    hydratedStore.set(() => false)
    void Promise.all([
      disposing,
      hydrateStores(client, stores, () => gen === hydrateGen, newSocket),
    ])
      .then(() => {
        if (gen !== hydrateGen) return
        hydratedUrl = url
        const restart = consumePluginRestart(url)
        if (restart) kernel.nav.setRoute({ kind: "settings-plugins", restart })
        if (kernel.nav.route.getSnapshot() === null)
          kernel.nav.restoreBotChat(url)
        // Auto-land on `✦ Main` of the first workspace after initial
        // hydration so the workbench never opens to a blank sheet.
        if (kernel.nav.route.getSnapshot() === null) {
          const workspaces = stores.workspace.getSnapshot()
          const channels = stores.channel.getSnapshot()
          const threads = stores.thread.getSnapshot()
          const firstWorkspace = workspaces.find(isProjectWorkspace)
          const mainChannel = firstWorkspace
            ? findWorkspaceChannels(channels, firstWorkspace.id).mainChannel
            : undefined
          if (mainChannel) {
            kernel.nav.setRoute({
              kind: "channel",
              channelId: mainChannel.id,
              threadId: mainRootThreadId(threads, mainChannel.id),
            })
          } else {
            const firstDm = channels.find(
              (ch) =>
                ch.kind === "dm" &&
                workspaces.some(
                  (ws) => ws.id === ch.workspaceId && isProjectWorkspace(ws),
                ),
            )
            if (firstDm) {
              kernel.nav.openThread({ channelId: firstDm.id })
            }
          }
        }
        return loadClientPlugins(
          kernel,
          client,
          stores,
          () => gen === hydrateGen,
        ).finally(() => {
          if (gen === hydrateGen) hydratedStore.set(() => true)
        })
      })
      .catch((error) => {
        if (gen !== hydrateGen) return
        hydratedUrl = null
        console.error("Workbench initialization failed", error)
      })
  })

  if (bootstrap) {
    client.connect()
  }

  reactDOMClient.createRoot(target).render(
    <react.StrictMode>
      <AppProvider
        client={client}
        hydratedStore={hydratedStore}
        initialLocale={locale}
        nav={kernel.nav}
        shellLayout={kernel.shellLayout}
        stores={stores}
        toast={kernel.toast}
        ui={kernel.ui}
      >
        <WorkbenchShell />
        <DesktopCloseDialog />
      </AppProvider>
    </react.StrictMode>,
  )
  return kernel
}

const container = document.getElementById("root")
if (container) {
  mountWorkbench(container)
}
