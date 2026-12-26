import { execFile } from "node:child_process"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { stringify } from "yaml"
import {
  normalizeTree,
  type PluginEntry,
  parsePatchRaw,
} from "./patch-loader.js"

const execFileAsync = promisify(execFile)

export interface PluginManagerOptions {
  /** Directory holding the bundled default profile patches. */
  profilesDir: string
  /** User home dir; overlays are written to `<homeDir>/profiles/`. */
  homeDir: string
}

export interface PluginChangeResult {
  /** Host Cordis loads plugins at startup; changes need a daemon restart. */
  requiresRestart: true
}

export interface InstallOptions {
  /** JSON object merged into the plugin's overlay entry. */
  config?: unknown
  /** Acquire the plugin without enabling it (record-only install). */
  noEnable?: boolean
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

const GIT_URL_RE = /^(https?:\/\/|git@).+/

/**
 * A `plugin add` spec: `dir:<path>` (local package dir) or a git URL
 * with an optional `#<ref>` fragment (tag, branch, or commit). Anything
 * else is treated as a plain plugin id.
 */
export type PluginSpec =
  | { kind: "dir"; dir: string }
  | { kind: "git"; url: string; ref: string | undefined }
  | { kind: "id"; id: string }

export function parsePluginSpec(spec: string): PluginSpec {
  if (spec.startsWith("dir:")) {
    return { kind: "dir", dir: spec.slice(4) }
  }
  if (GIT_URL_RE.test(spec)) {
    const hashIndex = spec.indexOf("#")
    if (hashIndex >= 0) {
      return {
        kind: "git",
        url: spec.slice(0, hashIndex),
        ref: spec.slice(hashIndex + 1) || undefined,
      }
    }
    return { kind: "git", url: spec, ref: undefined }
  }
  return { kind: "id", id: spec }
}

/**
 * Installs/removes plugin entries in the user-home overlay patch file
 * `<homeDir>/profiles/<profile>.cordis.patch.yml`, keeping the bundled
 * default profiles pristine. Changes take effect on daemon restart.
 */
export class PluginManager {
  private readonly profilesDir: string
  private readonly homeDir: string

  constructor(opts: PluginManagerOptions) {
    this.profilesDir = opts.profilesDir
    this.homeDir = opts.homeDir
  }

  overlayPath(profile: string): string {
    return path.join(this.homeDir, "profiles", `${profile}.cordis.patch.yml`)
  }

  bundledPath(profile: string): string {
    return path.join(this.profilesDir, `${profile}.cordis.patch.yml`)
  }

  /**
   * Install a plugin spec into the user-home overlay. `dir:` specs use
   * the package in place; git specs are shallow-cloned at the pinned
   * ref into `<homeDir>/plugins/<repo>/` (reused when the recorded ref
   * matches, re-cloned otherwise). The overlay entry is keyed by the
   * plugin's package name and carries `enabled` plus any `--config`
   * object.
   */
  async install(
    spec: string,
    profile: string,
    options: InstallOptions = {},
  ): Promise<PluginChangeResult> {
    const parsed = parsePluginSpec(spec)
    let pluginDir: string | undefined
    let pluginId: string | undefined
    if (parsed.kind === "dir") {
      pluginDir = path.resolve(parsed.dir)
      pluginId = this.readPackageName(pluginDir)
      if (pluginId === undefined) {
        throw new Error(`dir spec has no readable package.json: ${pluginDir}`)
      }
    } else if (parsed.kind === "git") {
      const repoName = parsed.url
        .replace(/\.git$/, "")
        .split("/")
        .at(-1)
      if (repoName === undefined || repoName === "") {
        throw new Error(`git spec has no repository name: ${parsed.url}`)
      }
      pluginDir = await this.acquireGit(parsed.url, parsed.ref, repoName)
      pluginId = this.readPackageName(pluginDir) ?? repoName
    } else {
      pluginId = parsed.id
    }
    const tree = this.readOverlay(profile)
    const existing = tree.plugins[pluginId]
    tree.plugins[pluginId] = {
      ...(isPlainObject(existing) ? existing : {}),
      ...(isPlainObject(options.config) ? options.config : {}),
      enabled: options.noEnable !== true,
    }
    this.writeOverlay(profile, tree)
    return { requiresRestart: true }
  }

  /** Package `name` from a plugin dir, when readable. */
  private readPackageName(pluginDir: string): string | undefined {
    try {
      const manifest = JSON.parse(
        readFileSync(path.join(pluginDir, "package.json"), "utf8"),
      ) as { name?: unknown }
      return typeof manifest.name === "string" && manifest.name !== ""
        ? manifest.name
        : undefined
    } catch {
      return undefined
    }
  }

  /**
   * Shallow-clone a git plugin at a pinned ref into
   * `<homeDir>/plugins/<repo>/`. An existing clone whose `.heph-ref`
   * marker matches is reused as-is (offline cache); any other state is
   * replaced with a fresh clone.
   */
  private async acquireGit(
    url: string,
    ref: string | undefined,
    repoName: string,
  ): Promise<string> {
    const pluginsDir = path.join(this.homeDir, "plugins")
    const target = path.join(pluginsDir, repoName)
    const marker = path.join(target, ".heph-ref")
    if (existsSync(marker)) {
      const recorded = readFileSync(marker, "utf8").trim()
      if (recorded === (ref ?? "")) {
        return target
      }
      rmSync(target, { recursive: true, force: true })
    }
    mkdirSync(pluginsDir, { recursive: true })
    const args = ["clone", "--depth", "1"]
    if (ref !== undefined) {
      args.push("--branch", ref)
    }
    args.push(url, target)
    await execFileAsync("git", args, { cwd: os.tmpdir() })
    writeFileSync(marker, ref ?? "", "utf8")
    return target
  }

  remove(id: string, profile: string): PluginChangeResult {
    const tree = this.readOverlay(profile)
    if (id in tree.plugins) {
      delete tree.plugins[id]
    }
    const bundled = this.readBundled(profile)
    const bundledEntry = bundled.plugins[id]
    if (isPlainObject(bundledEntry) && bundledEntry.enabled !== false) {
      tree.plugins[id] = { enabled: false }
    }
    this.writeOverlay(profile, tree)
    return { requiresRestart: true }
  }

  private readOverlay(profile: string): {
    plugins: Record<string, PluginEntry>
  } {
    const file = this.overlayPath(profile)
    if (!existsSync(file)) {
      return { plugins: {} }
    }
    return normalizeTree(parsePatchRaw(readFileSync(file, "utf8")))
  }

  private readBundled(profile: string): {
    plugins: Record<string, PluginEntry>
  } {
    const file = this.bundledPath(profile)
    if (!existsSync(file)) {
      return { plugins: {} }
    }
    return normalizeTree(parsePatchRaw(readFileSync(file, "utf8")))
  }

  private writeOverlay(
    profile: string,
    tree: { plugins: Record<string, PluginEntry> },
  ): void {
    const file = this.overlayPath(profile)
    mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.${process.pid}.tmp`
    writeFileSync(tmp, stringify(tree, { lineWidth: 0 }), "utf8")
    renameSync(tmp, file)
  }
}
