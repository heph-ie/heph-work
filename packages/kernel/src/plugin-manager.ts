import { execFile } from "node:child_process"
import { randomUUID } from "node:crypto"
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { resolveContainedPath, writeFileAtomicSync } from "@heph/node-kit/fs"
import { stringify } from "yaml"
import { isPureTheme, readNativeManifest } from "./native-manifest.js"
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
  requiresRestart: boolean
}

export interface InstallOptions {
  repo?: string
  ref?: string
  path?: string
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
  | { kind: "git"; url: string; ref: string | undefined; path?: string }
  | { kind: "npm"; pkg: string }
  | { kind: "id"; id: string }

function validateSubdir(subdir: string): string {
  if (
    !/^[\w.-]+(?:\/[\w.-]+)*$/.test(subdir) ||
    subdir.split("/").some((part) => part === ".." || part === ".")
  )
    throw new Error("Invalid plugin subdirectory")
  return subdir
}

function requiresRestart(dir: unknown): boolean {
  if (typeof dir === "string") {
    try {
      return !isPureTheme(readNativeManifest(dir))
    } catch {
      /* Invalid or missing installations can still be removed. */
    }
  }
  return true
}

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
  if (spec.startsWith("github:")) {
    const match =
      /^github:([\w-]+)\/([\w.-]+)(?:\/([^@#]+))?(?:[@#]([^@#]+))?$/.exec(spec)
    if (!match || !/[\w-]/.test(match[2]))
      throw new Error("Invalid GitHub repository")
    const [, owner, repo, subdir, ref] = match
    return {
      kind: "git",
      url: `https://github.com/${owner}/${repo.replace(/\.git$/, "")}.git`,
      ref,
      ...(subdir ? { path: validateSubdir(subdir) } : {}),
    }
  }
  if (GIT_URL_RE.test(spec)) {
    const [url, ref] = spec.split("#", 2)
    return { kind: "git", url, ref: ref || undefined }
  }
  return { kind: "id", id: spec }
}

/**
 * Installs/removes plugin entries in the user-home overlay patch file
 * `<homeDir>/profiles/<profile>.cordis.patch.yml`, keeping the bundled
 * default profiles pristine.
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
    const parsed = parsePluginSpec(
      options.repo
        ? "github:" +
            options.repo
              .replace(/^(?:https:\/\/github\.com\/|github:)/, "")
              .replace(/\/$/, "")
        : spec,
    )
    if (options.path !== undefined && parsed.kind !== "git")
      throw new Error("Plugin subdirectory requires a git repository")
    if (parsed.kind === "id") return this.record(spec, profile, options)
    if (parsed.kind === "dir") {
      const dir = path.resolve(parsed.dir)
      return this.record(spec, profile, options, {
        dir,
        manifest: readNativeManifest(dir),
      })
    }

    const root = this.managedRoot()
    const temp = mkdtempSync(path.join(root, ".install-"))
    const stage = path.join(temp, "plugin")
    try {
      const relative =
        parsed.kind === "npm"
          ? await this.acquireNpm(parsed.pkg, stage)
          : await this.acquireGit(
              parsed.url,
              stage,
              options.ref ?? parsed.ref,
              options.path ?? parsed.path,
            )
      const dir = path.join(stage, relative)
      if (realpathSync(dir) !== path.join(realpathSync(stage), relative))
        throw new Error("Unsafe plugin directory")
      const manifest = readNativeManifest(dir)
      this.checkId(manifest.id)
      for (const entry of [
        manifest.host,
        manifest.client,
        ...(manifest.styles ?? []),
        ...(manifest.themes?.map((theme) => theme.path) ?? []),
      ]) {
        if (entry) resolveContainedPath(dir, entry, "workspace_regular_file")
      }

      // Publish a complete, immutable revision before switching the profile.
      const target = path.join(root, `.revision-${randomUUID()}`)
      renameSync(stage, target)
      try {
        return this.record(spec, profile, options, {
          dir: path.join(target, relative),
          manifest,
        })
      } catch (error) {
        rmSync(target, { recursive: true, force: true })
        throw error
      }
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }

  private record(
    spec: string,
    profile: string,
    options: InstallOptions,
    acquired?: { dir: string; manifest: ReturnType<typeof readNativeManifest> },
  ): PluginInstallResult {
    const id = acquired?.manifest.id ?? spec
    this.checkId(id)
    const tree = this.readOverlay(profile)
    const existing = tree.plugins[id]
    const dir =
      acquired?.dir ??
      (typeof existing?.dir === "string" ? existing.dir : undefined)
    const version =
      acquired?.manifest.version ??
      (typeof existing?.version === "string" ? existing.version : undefined)
    const source =
      !acquired && typeof existing?.source === "string" ? existing.source : spec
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
    if (existing && existing.dir !== dir) this.collectUnused(existing)
    return {
      id,
      dir,
      source,
      version,
      enabled,
      requiresRestart: acquired
        ? !isPureTheme(acquired.manifest)
        : requiresRestart(dir),
    }
  }

  private managedRoot(): string {
    const root = path.join(this.homeDir, "plugins")
    mkdirSync(root, { recursive: true })
    if (lstatSync(root).isSymbolicLink())
      throw new Error("Unsafe plugins directory")
    return root
  }

  private async acquireNpm(pkg: string, target: string) {
    const name = /^((?:@[\w-][\w.-]*\/)?[\w][\w.-]*)(?:@[^@/]+)?$/.exec(
      pkg,
    )?.[1]
    if (!name) throw new Error("Invalid npm package spec")
    this.checkId(name)
    mkdirSync(target)
    await execFileAsync("npm", [
      "install",
      "--ignore-scripts",
      "--prefix",
      target,
      "--no-audit",
      "--no-fund",
      pkg,
    ])
    return path.join("node_modules", name)
  }

  private async acquireGit(
    url: string,
    stage: string,
    ref?: string,
    subdir?: string,
  ) {
    if (subdir !== undefined) validateSubdir(subdir)
    const temp = path.dirname(stage)
    const clone = path.join(temp, "repo")
    const args = ["clone", "--depth", "1"]
    if (ref) args.push("--branch", ref)
    await execFileAsync("git", [...args, url, clone], { cwd: temp })
    const src = path.join(clone, subdir ?? "")
    if (realpathSync(src) !== path.join(realpathSync(clone), subdir ?? ""))
      throw new Error("Unsafe plugin subdirectory")
    const manifest = readNativeManifest(src)
    this.checkId(manifest.id)

    cpSync(src, stage, {
      recursive: true,
      filter(file) {
        if (path.basename(file) === ".git") return false
        if (lstatSync(file).isSymbolicLink())
          throw new Error("Unsafe symbolic link in plugin")
        return true
      },
    })
    const pkg = path.join(stage, "package.json")
    if (manifest.kind !== "theme" && existsSync(pkg)) {
      const { dependencies } = JSON.parse(readFileSync(pkg, "utf8"))
      if (isPlainObject(dependencies) && Object.keys(dependencies).length)
        await execFileAsync(
          "npm",
          ["install", "--ignore-scripts", "--no-audit", "--no-fund"],
          { cwd: stage },
        )
    }
    return ""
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
    return {
      id,
      enabled,
      requiresRestart: requiresRestart(
        tree.plugins[id].dir ?? this.readBundled(profile).plugins[id]?.dir,
      ),
    }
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
    const restart = requiresRestart(entry?.dir ?? bundledEntry?.dir)
    if (entry) this.collectUnused(entry)
    return {
      id,
      removed: entry !== undefined || bundledEntry !== undefined,
      requiresRestart: restart,
    }
  }

  private collectUnused(entry: PluginEntry): void {
    try {
      this.removeManagedDirectory(entry)
    } catch {
      // The profile switch already committed. Keep the files if another
      // profile cannot be inspected or the old revision is still in use.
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
    const target =
      npm || parts[0].startsWith(".revision-")
        ? path.join(root, parts[0])
        : path.resolve(dir)
    const canonical = realpathSync(target)
    for (const folder of [
      path.join(this.homeDir, "profiles"),
      this.profilesDir,
    ]) {
      if (!existsSync(folder)) continue
      for (const file of readdirSync(folder)) {
        if (!file.endsWith(".cordis.patch.yml")) continue
        const tree = normalizeTree(
          parsePatchRaw(readFileSync(path.join(folder, file), "utf8")),
        )
        for (const plugin of Object.values(tree.plugins)) {
          if (typeof plugin?.dir !== "string" || !existsSync(plugin.dir))
            continue
          const retained = realpathSync(plugin.dir)
          if (
            retained === canonical ||
            retained.startsWith(canonical + path.sep)
          )
            return
        }
      }
    }
    rmSync(target, {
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
    writeFileAtomicSync(file, stringify(tree, { lineWidth: 0 }))
  }
}
