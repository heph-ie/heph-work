#!/usr/bin/env node
import { existsSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
  defaultProfilesDir,
  dumpConfig,
  loadPatchTree,
  type PluginEntry,
  PluginManager,
} from "@heph/kernel"
import type { Component } from "cordis"
import {
  resolvePluginComponent,
  workspacePluginsDir,
} from "./plugin-resolver.js"
import { startDaemon } from "./server.js"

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

/**
 * Core host plugin baseline (BF-1): the CLI enables the bundled core
 * plugins below every profile layer instead of shipping them inside the
 * pristine default profiles, so direct `startDaemon` callers (unit
 * tests, embedders) keep empty-profile behavior. Resolution is
 * DSH-agnostic — ids here are the same generic workspace packages any
 * overlay may enable.
 */
const CORE_BASELINE_PLUGINS: Record<string, PluginEntry> = {
  "@core/worktree": { enabled: true },
  "@core/acp-runtime": { enabled: true },
  "@core/channel-bus": { enabled: true },
}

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
async function resolveEnabledPlugins(
  homeDir: string,
  profile: string,
  profilesDir: string,
  pluginsDir?: string,
): Promise<Map<string, Component>> {
  const tree = loadPatchTree(
    path.join(profilesDir, `${profile}.cordis.patch.yml`),
    [],
    {},
    { homeDir, baselinePlugins: CORE_BASELINE_PLUGINS },
  )
  const components = new Map<string, Component>()
  for (const [id, entry] of Object.entries(tree.plugins)) {
    if (entry.enabled === false) {
      continue
    }
    const component = await resolvePluginComponent(id, {
      homeDir,
      workspaceDir: pluginsDir ?? workspacePluginsDir(),
    })
    if (!component) {
      throw new Error(
        `plugin "${id}" is enabled but no plugin package was found in the workspace or <homeDir>/plugins`,
      )
    }
    components.set(id, component)
  }
  return components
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
    const manager = new PluginManager({ profilesDir, homeDir })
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

  const components = await resolveEnabledPlugins(
    homeDir,
    profile,
    profilesDir,
    pluginsDir,
  )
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
    resolvePlugin: (id) => components.get(id),
    staticDir,
  })
  process.stdout.write(
    `heph-workd listening on ${handle.url} (token: ${path.join(homeDir, "daemon.token")})\n`,
  )
  return await new Promise<number>((resolve) => {
    const shutdown = () => {
      void handle.stop().then(() => {
        resolve(0)
      })
    }
    process.on("SIGINT", shutdown)
    process.on("SIGTERM", shutdown)
  })
}

const isDirectRun =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href

if (isDirectRun) {
  process.exitCode = await main(process.argv.slice(2))
}
