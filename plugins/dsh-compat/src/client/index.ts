import {
  lookupContract,
  supportedClientModuleIds,
} from "../contracts/registry.js"
import type { DshSessionController } from "../dsh-types.js"
import { createUiConversation } from "../suites/conversation/index.js"
import { createCommands } from "../suites/foundation/commands.js"
import { createConnection } from "../suites/foundation/connection.js"
import { createOwners } from "../suites/owners/index.js"
import { SessionRegistry } from "../suites/sessions/index.js"
import { createSettings } from "../suites/settings/index.js"
import { createFrameAdapter } from "../suites/shell/index.js"
import { createWorkspaceSuite } from "../suites/workspace/index.js"
import { LocaleRuntime } from "./locale.js"
import {
  createScope,
  installModuleLoader,
  loadModule,
  type Scope,
} from "./module-loader.js"
import { createRequire } from "./module-registry.js"
import { createSlots } from "./slots.js"
import { createTheme } from "./theme.js"
import { mountTokens } from "./tokens.js"
import type { ClientRuntimeConfig, RuntimeContext } from "./types.js"

function clientServiceBindings(services: Record<string, unknown>) {
  const bindings: Record<string, unknown> = {}
  for (const [name, service] of Object.entries(services)) {
    const contract = lookupContract("client", "service", name)
    if (!contract || contract.status === "unsupported" || service == null)
      continue
    bindings[contract.id] = service
    for (const alias of contract.aliases ?? []) bindings[alias] = service
  }
  return bindings
}

function moduleContext(
  scope: Scope,
  services: Record<string, unknown>,
  locale: LocaleRuntime,
  theme: ReturnType<typeof createTheme>["theme"],
  slotsFor: ReturnType<typeof createSlots> | undefined,
  scoped: (
    scope: Scope,
    slots?: ReturnType<ReturnType<typeof createSlots>>,
  ) => Record<string, unknown>,
  modules: Record<string, unknown>,
) {
  const slots = slotsFor?.(scope)
  const scopedLocale = {
    getLocale: locale.getLocale,
    getSnapshot: locale.getSnapshot,
    resolveText: locale.resolveText,
    bind: locale.bind,
    register: (...args: Parameters<typeof locale.register>) =>
      scope.track(locale.register(...args)),
    subscribe: (listener: () => void) =>
      scope.track(locale.subscribe(listener)),
  }
  const scopedTheme = Object.freeze({
    getSnapshot: theme.getSnapshot,
    subscribe: (listener: () => void) => scope.track(theme.subscribe(listener)),
  })
  const available = clientServiceBindings({
    ...services,
    ...scoped(scope, slots),
    locale: scopedLocale,
    theme: scopedTheme,
    slots,
  })
  for (const [id, value] of Object.entries(modules)) {
    available[id] ??= value
    if (!Object.hasOwn(modules, `${id}/client`))
      available[`${id}/client`] ??= value
  }
  return {
    ...available,
    effect(setup: () => unknown) {
      if (!scope.disposed) return scope.own(setup())
    },
    on(name: string, listener: (value: unknown) => void) {
      const source =
        name === "locale/change"
          ? locale
          : name === "theme/change"
            ? theme
            : null
      if (!source) return () => {}
      return scope.track(
        source.subscribe(() => {
          try {
            Promise.resolve(listener(source.getSnapshot())).catch((error) =>
              console.error("DSH event failed", name, error),
            )
          } catch (error) {
            console.error("DSH event failed", name, error)
          }
        }),
      )
    },
    inject(names: string[] | string, callback: (ctx: unknown) => unknown) {
      const keys = typeof names === "string" ? [names] : names
      if (
        scope.disposed ||
        !keys.every(
          (key) => Object.hasOwn(available, key) && available[key] != null,
        )
      )
        return
      const child = createScope()
      const off = scope.track(child.dispose)
      try {
        const result = callback(
          moduleContext(
            child,
            services,
            locale,
            theme,
            slotsFor,
            scoped,
            modules,
          ),
        )
        child.own(result)
        return off
      } catch (error) {
        off()
        throw error
      }
    },
  }
}

export const clientRuntimeComponent = {
  name: "@core/dsh-compat/client",
  async apply(ctx: RuntimeContext, config: ClientRuntimeConfig) {
    const loader = installModuleLoader()
    const lifecycle = createScope()
    ctx.effect(() => lifecycle.dispose, "dsh-compat.plugins")
    ctx.effect(mountTokens, "dsh-compat.tokens")
    const locale = new LocaleRuntime(config.localeStore)
    ctx.effect(locale.mount, "dsh-compat.locale")
    const { theme, mount } = createTheme(config.themeStore)
    ctx.effect(mount, "dsh-compat.theme")
    const registry = new SessionRegistry(config)
    lifecycle.track(() => registry.dispose())
    await registry.ready
    if (lifecycle.disposed) return
    const sessions: DshSessionController = {
      list: registry.list,
      retain: registry.retain.bind(registry),
      binding: registry.binding.bind(registry),
      create: registry.create.bind(registry),
      fork: registry.fork.bind(registry),
    }
    const conversation = createUiConversation({
      registry,
      stores: config.stores,
    })
    lifecycle.track(conversation.dispose)
    const workspace = createWorkspaceSuite(config)
    lifecycle.track(workspace.dispose)
    const frame = createFrameAdapter(config)
    lifecycle.track(frame.dispose)
    const services = {
      sessions,
      workspaces: workspace.workspaces,
      uiWorkspace: workspace.uiWorkspace,
      uiConversation: { binding: conversation.binding },
      layout: frame.layout,
    }
    for (const [name, service] of Object.entries(
      clientServiceBindings(services),
    )) {
      ctx.provide(name, service)
    }
    if (lifecycle.disposed) return
    const runtime = config.frontendRuntime
    const slotsFor = runtime
      ? createSlots(
          runtime,
          ctx.ui,
          frame.layout.selectPanel,
          locale,
          ctx,
          frame,
        )
      : undefined
    const portal = document.createElement("div")
    portal.dataset.compatPortal = ""
    document.body.append(portal)
    lifecycle.track(() => portal.remove())
    const require = createRequire(runtime, portal)
    const commandsFor = createCommands(config, lifecycle)
    const modules: Record<string, unknown> = {}
    if (runtime)
      for (const id of supportedClientModuleIds()) modules[id] = require(id)
    for (const spec of config.plugins ?? []) {
      if (lifecycle.disposed) return
      const scope = createScope()
      const dispose = lifecycle.track(scope.dispose)
      try {
        const url = config.resourceUrl?.(spec.scriptUrl) ?? spec.scriptUrl
        const apply = await loadModule(loader, spec, url, require, scope)
        if (!apply || scope.disposed) continue
        const existing = new Set(
          Array.from(document.querySelectorAll("iframe")),
        )
        const scoped = (
          scope: Scope,
          slots?: ReturnType<ReturnType<typeof createSlots>>,
        ) => ({
          ...(slots &&
            createOwners({ slots, layout: frame.layout, scope, locale })),
          ...createSettings({
            client: config.client,
            scope,
            slots,
            pluginId: spec.id,
          }),
          connection: createConnection(
            scope,
            config.stores.daemon,
            config.resourceUrl,
          ),
          commandUi: commandsFor(scope),
        })
        const pending = apply(
          moduleContext(
            scope,
            services,
            locale,
            theme,
            slotsFor,
            scoped,
            modules,
          ),
        )
        scope.track(frame.observeMountedFrames(spec.id, existing))
        const result = await pending
        if (typeof result === "function") scope.track(() => result())
      } catch (error) {
        dispose()
        if (config.reportPluginError) {
          config.reportPluginError(spec.id, error)
          continue
        }
        if (config.plugins.length === 1) throw error
        const message = error instanceof Error ? error.message : String(error)
        console.error(
          `DSH client "${spec.id}" failed`,
          message.replace(/([?&]token=)[^&#\s]*/gi, "$1[redacted]"),
        )
      }
    }
  },
}
export default clientRuntimeComponent
