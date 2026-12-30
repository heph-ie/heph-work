import path from "node:path"
import { isDeepStrictEqual } from "node:util"
import type { HostContext, HostPluginInfo, Logger } from "@heph/kernel"
import {
  defaultProfilesDir,
  initialPluginHealth,
  PluginManager,
  readNativeManifest,
} from "@heph/kernel"
import type { ResolvedPluginTheme } from "@heph/plugin-sdk/schema"
import { z } from "zod"
import { PluginDiscovery } from "./discover.js"
import { CORE_PLUGIN_IDS, packageDirs } from "./plugin-resolver.js"
import type { StartDaemonOptions } from "./server.js"
import { loadPluginMetadataAndThemes } from "./theme-loader.js"
import type { WsHub } from "./ws-hub.js"

const corePluginMetadata = new Map([
  [
    "@core/worktree",
    {
      name: "Git Worktree",
      nameZh: "Git Worktree",
      description:
        "Manages isolated Git worktrees, write locks, and checkpoints.",
      descriptionZh: "管理独立 Git Worktree 写隔离、路径写锁与检查点。",
    },
  ],
  [
    "@core/acp-runtime",
    {
      name: "ACP Runtime",
      nameZh: "ACP 运行时",
      description: "Runs and pools ACP agent connections and CLI presets.",
      descriptionZh: "托管 ACP Agent 连接池、外部 CLI 预设与权限策略。",
    },
  ],
  [
    "@core/channel-bus",
    {
      name: "Channel Bus",
      nameZh: "协作总线",
      description:
        "Routes DM and channel threads, @handoffs, and decision gates.",
      descriptionZh: "路由单聊与频道消息、@接力协作与人工决策门。",
    },
  ],
])

export function registerPluginManagement(
  ctx: HostContext,
  opts: Pick<
    StartDaemonOptions,
    "homeDir" | "profile" | "profilesDir" | "onRestart" | "fetchImpl"
  >,
  logger: Logger,
  hub: WsHub,
  daemonInstanceId: string,
) {
  const { profile, homeDir, onRestart } = opts
  const manager = new PluginManager({
    homeDir,
    profilesDir: opts.profilesDir ?? defaultProfilesDir(),
    protectedIds: [...CORE_PLUGIN_IDS],
  })
  // Keep the original overlay separate from the effective tree, which also
  // includes bundled defaults and extra patches.
  const initial = manager.listOverlay(profile)
  const boot = new Map(ctx.plugins?.map((info) => [info.id, info]))
  const managed = path.join(homeDir, "plugins")
  const known = new Set(
    [...boot.values(), ...Object.values(initial)].flatMap(({ dir }) =>
      typeof dir === "string"
        ? [path.relative(managed, dir).split(path.sep)[0]]
        : [],
    ),
  )
  for (const dir of packageDirs(managed)) {
    const id = path.basename(dir)
    if (known.has(id) || boot.has(id)) continue
    try {
      readNativeManifest(dir)
    } catch (cause) {
      const error = `Invalid native plugin manifest: ${cause}`
      boot.set(id, {
        id,
        dir,
        enabled: false,
        status: "error",
        error,
        health: { ...initialPluginHealth(), host: "failed", error },
      })
    }
  }
  function listPlugins(
    current = manager.listOverlay(profile),
    themes: ResolvedPluginTheme[] = [],
  ) {
    const ids = new Set([...boot.keys(), ...Object.keys(current)])
    const clients = new Set(ctx.clientPlugins.list().map((entry) => entry.id))
    return Array.from(ids, (id) => {
      const running = boot.get(id)
      const entry = Object.hasOwn(current, id) ? current[id] : undefined
      const before = Object.hasOwn(initial, id) ? initial[id] : undefined
      // Toggling back to a profile default may leave an explicit
      // enabled flag where there was previously no overlay.
      const changed = entry
        ? !isDeepStrictEqual(
            { enabled: running?.enabled, ...before },
            { enabled: true, ...entry },
          )
        : before !== undefined
      const info: HostPluginInfo = running
        ? { ...running }
        : {
            id,
            enabled: false,
            status: "disabled",
            health: initialPluginHealth(),
          }
      if (info.health.hostOnly === undefined && info.enabled) {
        const client =
          clients.has(id) && info.health.client === "absent"
            ? "pending"
            : info.health.client
        info.health = { ...info.health, client, hostOnly: client === "absent" }
      }
      if (changed || !running) {
        info.enabled = entry !== undefined && entry.enabled !== false
        for (const key of ["dir", "version", "source"] as const) {
          if (typeof entry?.[key] === "string") info[key] = entry[key]
        }
      }
      const core = corePluginMetadata.get(id)
      if (core) {
        Object.assign(info, core)
        info.kind = "host"
        info.version ??= "2.0.0"
      }
      const pendingRestart = loadPluginMetadataAndThemes(
        info,
        !running || changed,
        themes,
      )
      return { ...info, pendingRestart }
    })
  }
  ctx.rpc.register({
    method: "plugin.list",
    handler: async () => listPlugins(),
  })
  ctx.rpc.register({
    method: "theme.list",
    handler: async () => {
      const themes: ResolvedPluginTheme[] = []
      listPlugins(manager.listOverlay(profile), themes)
      return { themes }
    },
  })
  const discovery = new PluginDiscovery({
    homeDir,
    fetchImpl: opts.fetchImpl,
    listInstalled: () => {
      const current = manager.listOverlay(profile)
      // A removed plugin can still be running until the next restart.
      return listPlugins(current).filter(
        ({ id, bundled }) =>
          bundled || !Object.hasOwn(initial, id) || Object.hasOwn(current, id),
      )
    },
  })
  const id = z.string().trim().min(1)
  const refresh = z.boolean().optional()
  ctx.rpc.register({
    method: "plugin.sources.list",
    handler: async () => discovery.listSources(),
  })
  ctx.rpc.register({
    method: "plugin.sources.add",
    handler: async (params) =>
      discovery.addSource(z.object({ name: id, url: id }).parse(params)),
  })
  ctx.rpc.register({
    method: "plugin.sources.remove",
    handler: async (params) =>
      discovery.removeSource(z.object({ id }).parse(params).id),
  })
  ctx.rpc.register({
    method: "plugin.discover",
    handler: async (params) =>
      discovery.discover(
        z
          .object({
            refresh,
            query: z.string().optional(),
            category: z.string().optional(),
          })
          .parse(params ?? {}),
      ),
  })
  ctx.rpc.register({
    method: "plugin.inspectRemote",
    handler: async (params) =>
      discovery.inspectRemote(
        z
          .object({
            id: id.optional(),
            npm: id.optional(),
            repo: id.optional(),
            ref: id.optional(),
            path: id.optional(),
            refresh,
          })
          .parse(params),
      ),
  })
  const install = z.object({
    spec: id.optional(),
    repo: id.optional(),
    ref: id.optional(),
    path: id.optional(),
    config: z.record(z.string(), z.unknown()).optional(),
    noEnable: z.boolean().optional(),
  })
  function changed<T extends { id: string; requiresRestart: boolean }>(
    result: T,
  ) {
    if (!result.requiresRestart) {
      if ("removed" in result) boot.delete(result.id)
      hub.publish({ type: "plugins.themesChanged" })
    }
    return result
  }
  ctx.rpc.register({
    method: "plugin.install",
    handler: async (params) => {
      const { spec, ...options } = install.parse(params)
      return changed(
        await manager.install(id.parse(spec ?? options.repo), profile, options),
      )
    },
  })
  ctx.rpc.register({
    method: "plugin.setEnabled",
    handler: async (params) => {
      const input = z.object({ id, enabled: z.boolean() }).parse(params)
      return changed(manager.setEnabled(input.id, input.enabled, profile))
    },
  })
  ctx.rpc.register({
    method: "plugin.remove",
    handler: async (params) =>
      changed(manager.remove(z.object({ id }).parse(params).id, profile)),
  })
  let restarting = false
  ctx.rpc.register({
    method: "daemon.restart",
    handler: async () => {
      if (!onRestart)
        return {
          ok: false,
          restarting: false,
          reason: "manual_restart_required",
        }
      if (!restarting) {
        restarting = true
        setTimeout(() => {
          void Promise.resolve()
            .then(onRestart)
            .catch((error) => {
              restarting = false
              logger("Daemon restart failed", error)
            })
        }, 50)
      }
      return { ok: true, restarting: true, pid: process.pid, daemonInstanceId }
    },
  })
}
