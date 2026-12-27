#!/usr/bin/env node
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  defaultProfilesDir,
  dumpConfig,
  type HostPluginMeta,
  loadPatchTree,
  PluginManager,
} from "@heph/kernel"
import {
  discoverPluginAdapters,
  resolvePluginComponent,
  resolvePluginDir,
  workspacePluginsDir,
} from "./plugin-resolver.js"
import { CORE_PLUGIN_IDS, startDaemon } from "./server.js"

interface ParsedArgs {
  flags: Record<string, string | boolean>
  positionals: string[]
}

function parseArgs(argv: string[]): ParsedArgs {
  const flags: Record<string, string | boolean> = {}
  const positionals: string[] = []
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg.startsWith("--")) {
      const name = arg.slice(2)
      const next = argv[i + 1]
      if (next !== undefined && !next.startsWith("--")) {
        flags[name] = next
        i += 1
      } else {
        flags[name] = true
      }
      continue
    }
    positionals.push(arg)
  }
  return { flags, positionals }
}

function printUsage(): void {
  process.stderr.write(
    [
      "usage: heph-workd [options]",
      "       heph-workd --dump-config [--profile <name>]",
      "       heph-workd plugin <add|remove> <spec>",
      "options:",
      "  --profile <name>      profile name (default: headless)",
      "  --port <port>         listen port (default: 0 = ephemeral)",
      "  --host <host>         bind host (default: 127.0.0.1)",
      "  --token <token>       Bearer token (default: generated + persisted)",
      "  --db <path>           SQLite database path",
      "  --home <dir>          daemon home dir (default: ~/.heph or $HEPH_HOME)",
      "  --profiles-dir <dir>  bundled profiles dir (default: <repo>/profiles)",
      "  --plugins-dir <dir>   bundled plugins dir (default: <repo>/plugins)",
      "  --ui-dir <dir>        static web UI dir (default: bundled workbench-ui build when present)",
      "  --dump-config         print the resolved patch tree and exit",
      "plugin add flags:",
      "  --config <json>       merge a JSON object into the plugin's overlay entry",
      "  --no-enable           acquire the plugin without enabling it",
      "",
    ].join("\n"),
  )
}

/**
 * Bundled web UI default: the workbench-ui Vite build output, discovered
 * relative to the workspace root. Discovery lives in the CLI only —
 * programmatic `startDaemon` callers pass `staticDir` explicitly.
 */
function defaultUiDir(): string | undefined {
  const candidate = fileURLToPath(
    new URL("../../../plugins/workbench-ui/dist/web/", import.meta.url),
  )
  return existsSync(candidate) ? candidate : undefined
}

const CORE_BASELINE_PLUGINS = Object.fromEntries(
  CORE_PLUGIN_IDS.map((id) => [id, { enabled: true }]),
)

export function defaultDaemonHomeDir(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const override = env.HEPH_HOME?.trim()
  if (override !== undefined && override !== "") {
    return path.resolve(override)
  }
  return path.join(os.homedir(), ".heph")
}

/**
 * Pre-resolve every enabled plugin id in the patch tree to a Cordis
 * component (BF-1 / cycle-free assembly). The daemon never statically
 * depends on plugin packages; each id goes through the generic
 * file-URL resolver.
 */
export async function resolveEnabledPlugins(
  homeDir: string,
  profile: string,
  profilesDir: string,
  pluginsDir?: string,
) {
  const tree = loadPatchTree(
    path.join(profilesDir, `${profile}.cordis.patch.yml`),
    [],
    {},
    { homeDir, baselinePlugins: CORE_BASELINE_PLUGINS },
  )
  const workspaceDir = path.resolve(pluginsDir ?? workspacePluginsDir())
  const adapters = await discoverPluginAdapters(workspaceDir)
  for (const adapter of adapters) {
    try {
      adapter.registerRuntimeHooks?.()
    } catch (error) {
      console.warn(
        `Adapter ${adapter.id} failed to register runtime hooks`,
        error,
      )
    }
  }
  const plugins = new Map<string, HostPluginMeta>()
  const autoPlugins: Record<
    string,
    { enabled: true; adoptedPlugins: Array<{ id: string; dir: string }> }
  > = Object.create(null)
  for (const [id, entry] of Object.entries(tree.plugins)) {
    if (entry.enabled === false) continue
    const explicit = typeof entry.dir === "string" ? entry.dir : undefined
    const info: HostPluginMeta = {}
    plugins.set(id, info)
    try {
      const dir = resolvePluginDir(id, { homeDir, workspaceDir, dir: explicit })
      if (!dir) continue
      info.bundled = path.dirname(dir) === workspaceDir
      info.dir = dir
      // A foreign module may also export apply() and a browser entry.
      // Let adapters identify it before importing it as a native plugin.
      for (const adapter of info.bundled && !explicit ? [] : adapters) {
        if (adapter.id === id) continue
        try {
          if (!adapter.canAdoptPlugin(dir)) continue
        } catch (error) {
          console.warn(`Adapter ${adapter.id} failed to inspect ${id}`, error)
          continue
        }
        plugins.set(id, { dir, adoptedBy: adapter.id })
        autoPlugins[adapter.id] ??= { enabled: true, adoptedPlugins: [] }
        autoPlugins[adapter.id].adoptedPlugins.push({ id, dir })
        break
      }
      if (plugins.get(id)?.adoptedBy) continue
      info.component = await resolvePluginComponent(id, {
        homeDir,
        workspaceDir,
        dir,
      })
    } catch (error) {
      info.error = error instanceof Error ? error.message : String(error)
    }
  }
  for (const adapter of adapters) {
    if (Object.hasOwn(autoPlugins, adapter.id)) {
      plugins.set(adapter.id, { component: adapter.component, bundled: true })
    }
  }
  return {
    adapters,
    autoPlugins,
    resolvePluginMeta: (id: string) => plugins.get(id),
  }
}

export async function main(argv: string[]): Promise<number> {
  const { flags, positionals } = parseArgs(argv)
  const homeDir =
    typeof flags.home === "string"
      ? path.resolve(flags.home)
      : defaultDaemonHomeDir()
  const profilesDir =
    typeof flags["profiles-dir"] === "string"
      ? flags["profiles-dir"]
      : defaultProfilesDir()
  const pluginsDir =
    typeof flags["plugins-dir"] === "string" ? flags["plugins-dir"] : undefined
  const profile = typeof flags.profile === "string" ? flags.profile : "headless"
  const staticDir =
    typeof flags["ui-dir"] === "string" ? flags["ui-dir"] : defaultUiDir()

  if (flags["dump-config"] === true) {
    const tree = loadPatchTree(
      path.join(profilesDir, `${profile}.cordis.patch.yml`),
      [],
      {},
      { homeDir, baselinePlugins: CORE_BASELINE_PLUGINS },
    )
    process.stdout.write(`${dumpConfig(tree)}\n`)
    return 0
  }

  if (positionals[0] === "plugin") {
    const action = positionals[1]
    const spec = positionals[2]
    if ((action !== "add" && action !== "remove") || spec === undefined) {
      printUsage()
      return 2
    }
    let config: unknown
    if (typeof flags.config === "string") {
      try {
        config = JSON.parse(flags.config) as unknown
      } catch {
        process.stderr.write("--config is not valid JSON\n")
        return 2
      }
    }
    const manager = new PluginManager({
      profilesDir,
      homeDir,
      protectedIds: CORE_PLUGIN_IDS,
    })
    const result =
      action === "add"
        ? await manager.install(spec, profile, {
            ...(config !== undefined ? { config } : {}),
            noEnable: flags["no-enable"] === true,
          })
        : manager.remove(spec, profile)
    process.stdout.write(`${JSON.stringify(result)}\n`)
    return 0
  }

  if (positionals.length > 0) {
    printUsage()
    return 2
  }

  const resolved = await resolveEnabledPlugins(
    homeDir,
    profile,
    profilesDir,
    pluginsDir,
  )
  const exit = Promise.withResolvers<number>()
  const handle = await startDaemon({
    host: typeof flags.host === "string" ? flags.host : "127.0.0.1",
    port: typeof flags.port === "string" ? Number(flags.port) : 0,
    token: typeof flags.token === "string" ? flags.token : undefined,
    dbPath:
      typeof flags.db === "string"
        ? flags.db
        : path.join(homeDir, "heph-work.db"),
    profile,
    homeDir,
    profilesDir,
    baselinePlugins: CORE_BASELINE_PLUGINS,
    ...resolved,
    pluginsDir,
    async onRestart() {
      await handle.stop()
      const replacement = spawn(process.execPath, process.argv.slice(1), {
        detached: true,
        stdio: "ignore",
      })
      replacement.once("error", (error) => {
        console.error("Failed to restart daemon", error)
        exit.resolve(1)
      })
      replacement.once("spawn", () => {
        replacement.unref()
        exit.resolve(0)
      })
    },
    staticDir,
  })
  process.stdout.write(
    `heph-workd listening on ${handle.url} (token: ${path.join(homeDir, "daemon.token")})\n`,
  )
  const shutdown = () => {
    void handle.stop().then(() => exit.resolve(0), exit.reject)
  }
  process.on("SIGINT", shutdown)
  process.on("SIGTERM", shutdown)
  try {
    return await exit.promise
  } finally {
    process.off("SIGINT", shutdown)
    process.off("SIGTERM", shutdown)
  }
}

const isDirectRun =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href

if (isDirectRun) {
  process.exitCode = await main(process.argv.slice(2))
}
