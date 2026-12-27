import { execFile } from "node:child_process"
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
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
  protectedIds?: string[]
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

export interface PluginInstallResult extends PluginChangeResult {
  id: string
  dir?: string
  source: string
  version?: string
  enabled: boolean
}

export type PluginSpec =
  | { kind: "dir"; dir: string }
  | { kind: "git"; url: string; ref: string | undefined }
  | { kind: "npm"; pkg: string }
  | { kind: "id"; id: string }

export function parsePluginSpec(spec: string): PluginSpec {
  if (spec.startsWith("dir:") || /^(?:~|\.{1,2})?\//.test(spec)) {
    const dir = spec.replace(/^dir:/, "")
    if (!dir) throw new Error("Missing plugin directory")
    return {
      kind: "dir",
      dir:
        dir === "~"
          ? os.homedir()
          : dir.startsWith("~/")
            ? path.join(os.homedir(), dir.slice(2))
            : dir,
    }
  }
  if (spec.startsWith("npm:")) return { kind: "npm", pkg: spec.slice(4) }
  if (GIT_URL_RE.test(spec) || spec.startsWith("github:")) {
    const [remote, ref] = spec.split("#", 2)
    let url = remote
    if (remote.startsWith("github:")) {
      const slug = remote.slice(7).replace(/\.git$/, "")
      if (!/^[\w.-]+\/[\w.-]+$/.test(slug))
        throw new Error("Invalid GitHub repository")
      url = `https://github.com/${slug}.git`
    }
    return { kind: "git", url, ref: ref || undefined }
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
  private readonly protectedIds: string[]

  constructor(opts: PluginManagerOptions) {
    this.protectedIds = opts.protectedIds ?? []
    this.profilesDir = opts.profilesDir
    this.homeDir = path.resolve(opts.homeDir)
  }

  overlayPath(profile: string): string {
    return path.join(this.homeDir, "profiles", `${profile}.cordis.patch.yml`)
  }

  bundledPath(profile: string): string {
    return path.join(this.profilesDir, `${profile}.cordis.patch.yml`)
  }

  private checkId(id: string): void {
    if (!id.trim() || id === "__proto__") throw new Error("Invalid plugin id")
    if (this.protectedIds.includes(id)) {
      throw new Error("Core built-in plugins cannot be disabled or removed")
    }
  }

  listOverlay(profile: string): Record<string, PluginEntry> {
    return this.readOverlay(profile).plugins
  }

  async install(
    spec: string,
    profile: string,
    options: InstallOptions = {},
  ): Promise<PluginInstallResult> {
    const parsed = parsePluginSpec(spec)
    let dir: string | undefined
    let id: string
    let version: string | undefined
    if (parsed.kind === "id") {
      id = parsed.id
    } else {
      if (parsed.kind === "dir") {
        dir = path.resolve(parsed.dir)
      } else if (parsed.kind === "npm") {
        dir = await this.acquireNpm(parsed.pkg)
      } else {
        const repo = path.basename(parsed.url).replace(/\.git$/, "")
        if (!/^[\w.-]+$/.test(repo) || repo === "." || repo === "..") {
          throw new Error("Invalid git repository name")
        }
        dir = await this.acquireGit(parsed.url, parsed.ref, repo)
      }
      const manifest = JSON.parse(
        readFileSync(path.join(dir, "package.json"), "utf8"),
      )
      if (typeof manifest?.name !== "string")
        throw new Error(`Missing package name in ${dir}`)
      id = manifest.name
      if (typeof manifest.version === "string") version = manifest.version
    }
    this.checkId(id)
    const tree = this.readOverlay(profile)
    const existing = tree.plugins[id]
    let source = spec
    if (parsed.kind === "id") {
      if (typeof existing?.dir === "string") dir = existing.dir
      if (typeof existing?.version === "string") version = existing.version
      if (typeof existing?.source === "string") source = existing.source
    }
    const enabled = options.noEnable !== true
    tree.plugins[id] = {
      ...existing,
      ...(isPlainObject(options.config) ? options.config : {}),
      dir,
      source,
      version,
      enabled,
    }
    this.writeOverlay(profile, tree)
    return { id, dir, source, version, enabled, requiresRestart: true }
  }

  private managedRoot(): string {
    const root = path.join(this.homeDir, "plugins")
    mkdirSync(root, { recursive: true })
    if (lstatSync(root).isSymbolicLink())
      throw new Error("Unsafe plugins directory")
    return root
  }

  private async acquireNpm(pkg: string): Promise<string> {
    const name = /^((?:@[\w-][\w.-]*\/)?[\w][\w.-]*)(?:@[^@/]+)?$/.exec(
      pkg,
    )?.[1]
    if (!name) throw new Error("Invalid npm package spec")
    this.checkId(name)
    const target = mkdtempSync(
      path.join(this.managedRoot(), `${name.replace(/[@/]/g, "_")}-`),
    )
    try {
      await execFileAsync("npm", [
        "install",
        "--ignore-scripts",
        "--prefix",
        target,
        "--no-audit",
        "--no-fund",
        pkg,
      ])
      return path.join(target, "node_modules", name)
    } catch (error) {
      rmSync(target, { recursive: true, force: true })
      throw error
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
    const pluginsDir = this.managedRoot()
    const target = path.join(pluginsDir, repoName)
    if (existsSync(target) && lstatSync(target).isSymbolicLink())
      throw new Error("Unsafe plugin target")
    const marker = path.join(target, ".heph-ref")
    if (existsSync(marker)) {
      const recorded = readFileSync(marker, "utf8").trim()
      if (recorded === (ref ?? "")) {
        return target
      }
      rmSync(target, { recursive: true, force: true })
    }
    const args = ["clone", "--depth", "1"]
    if (ref !== undefined) {
      args.push("--branch", ref)
    }
    args.push(url, target)
    await execFileAsync("git", args, { cwd: os.tmpdir() })
    writeFileSync(marker, ref ?? "", { flag: "wx" })
    return target
  }

  setEnabled(
    id: string,
    enabled: boolean,
    profile: string,
  ): PluginChangeResult & { id: string; enabled: boolean } {
    this.checkId(id)
    const tree = this.readOverlay(profile)
    tree.plugins[id] = { ...tree.plugins[id], enabled }
    this.writeOverlay(profile, tree)
    return { id, enabled, requiresRestart: true }
  }

  remove(
    id: string,
    profile: string,
  ): PluginChangeResult & { id: string; removed: boolean } {
    this.checkId(id)
    const tree = this.readOverlay(profile)
    const entry = tree.plugins[id]
    delete tree.plugins[id]
    const bundledEntry = this.readBundled(profile).plugins[id]
    if (isPlainObject(bundledEntry) && bundledEntry.enabled !== false) {
      tree.plugins[id] = { enabled: false }
    }
    this.writeOverlay(profile, tree)
    if (entry) this.removeManagedDirectory(entry)
    return {
      id,
      removed: entry !== undefined || bundledEntry !== undefined,
      requiresRestart: true,
    }
  }

  private removeManagedDirectory({ dir, source }: PluginEntry): void {
    if (typeof dir !== "string" || !path.isAbsolute(dir) || !existsSync(dir))
      return
    const root = path.join(this.homeDir, "plugins")
    const relative = path.relative(root, dir)
    const parts = relative.split(path.sep)
    if (!relative || path.isAbsolute(relative) || parts[0] === "..") return
    // Never follow a link through the managed root or any child directory.
    if (
      !existsSync(root) ||
      lstatSync(root).isSymbolicLink() ||
      realpathSync(dir) !== path.join(realpathSync(root), relative)
    )
      return
    // npm installs have a private prefix containing dependencies alongside the plugin.
    const npm =
      typeof source === "string" &&
      source.startsWith("npm:") &&
      parts[1] === "node_modules"
    rmSync(npm ? path.join(root, parts[0]) : path.resolve(dir), {
      recursive: true,
      force: true,
    })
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
