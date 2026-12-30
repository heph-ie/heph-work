#!/usr/bin/env node
import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { parseArgs } from "node:util"
import {
  defaultProfilesDir,
  dumpConfig,
  loadPatchTree,
  PluginManager,
} from "@heph/kernel"
import { resolvePluginTree } from "./plugin-resolver.js"
import { CORE_PLUGIN_IDS, startDaemon } from "./server.js"

export function parseCliArgs(args: string[]) {
  const { values: flags, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      home: { type: "string" },
      owner: { type: "string" },
      "profiles-dir": { type: "string" },
      "plugins-dir": { type: "string" },
      profile: { type: "string" },
      "ui-dir": { type: "string" },
      config: { type: "string" },
      host: { type: "string" },
      port: { type: "string" },
      token: { type: "string" },
      db: { type: "string" },
      "dump-config": { type: "boolean" },
      "no-enable": { type: "boolean" },
      "allow-remote": { type: "boolean" },
      help: { type: "boolean" },
    },
  })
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
      "  --owner <kind>        standalone (default) or desktop-managed",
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
  return resolvePluginTree(tree.plugins, homeDir, pluginsDir)
}

export async function main(argv: string[]): Promise<number> {
  const { flags, positionals } = parseCliArgs(argv)
  if (flags.help) {
    printUsage()
    return 0
  }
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
      protectedIds: [...CORE_PLUGIN_IDS],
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

  const ownerKind = flags.owner ?? "standalone"
  if (ownerKind !== "standalone" && ownerKind !== "desktop-managed") {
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
    ownerKind,
    onShutdown: (completion) => {
      void completion.then(() => exit.resolve(0), exit.reject)
    },
    onRestart:
      ownerKind === "desktop-managed"
        ? undefined
        : async () => {
            await handle.stop()
            // Keep the renderer on the same origin even after an ephemeral bind.
            const args = process.argv.slice(1)
            if (!Number(flags.port))
              args.push("--port", new URL(handle.url).port)
            const replacement = spawn(process.execPath, args, {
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
