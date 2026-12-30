#!/usr/bin/env node
import { execFileSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

import { parse } from "yaml"
import { HephPluginManifestSchema } from "../../../packages/plugin-sdk/src/schema.ts"

const APP_NAME = "Heph Work"
const BUNDLE_ID = "ie.heph.heph-work"

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const desktopDir = path.resolve(scriptDir, "..")
const repoRoot = path.resolve(desktopDir, "../..")
const rootPkg = JSON.parse(
  readFileSync(path.join(repoRoot, "package.json"), "utf8"),
)
const APP_VERSION = rootPkg.version ?? "2.0.0"
const ARCH = process.arch === "arm64" ? "arm64" : "x64"

const releaseDir = path.join(desktopDir, "release")
const dmgName = `${APP_NAME}-${APP_VERSION}-${ARCH}.dmg`

function run(cmd, args, opts = {}) {
  execFileSync(cmd, args, { stdio: "inherit", ...opts })
}

function setPlistKey(plistPath, key, value) {
  try {
    execFileSync("/usr/libexec/PlistBuddy", [
      "-c",
      `Set :${key} "${value}"`,
      plistPath,
    ])
  } catch {
    execFileSync("/usr/libexec/PlistBuddy", [
      "-c",
      `Add :${key} string "${value}"`,
      plistPath,
    ])
  }
}

function generateIcns(pngSource, outputIcns) {
  const tmpDir = path.join(
    os.tmpdir(),
    `heph-work-icon-${process.pid}-${Date.now()}`,
  )
  const iconsetDir = path.join(tmpDir, "icon.iconset")
  mkdirSync(iconsetDir, { recursive: true })
  try {
    const sizes = [
      [16, "icon_16x16.png"],
      [32, "icon_16x16@2x.png"],
      [32, "icon_32x32.png"],
      [64, "icon_32x32@2x.png"],
      [128, "icon_128x128.png"],
      [256, "icon_128x128@2x.png"],
      [256, "icon_256x256.png"],
      [512, "icon_256x256@2x.png"],
      [512, "icon_512x512.png"],
      [1024, "icon_512x512@2x.png"],
    ]
    for (const [size, filename] of sizes) {
      execFileSync(
        "sips",
        [
          "-z",
          String(size),
          String(size),
          pngSource,
          "--out",
          path.join(iconsetDir, filename),
        ],
        { stdio: "ignore" },
      )
    }
    execFileSync("iconutil", ["-c", "icns", iconsetDir, "-o", outputIcns], {
      stdio: "inherit",
    })
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}

function resolveDependencyDir(fromDir, depName) {
  let dir = fromDir
  for (;;) {
    const candidate = path.join(dir, "node_modules", depName)
    if (existsSync(path.join(candidate, "package.json"))) {
      return realpathSync(candidate)
    }
    const parent = path.dirname(dir)
    if (parent === dir) return null
    dir = parent
  }
}

function parsePnpmStoreLocation(realDir, pnpmRoot) {
  const rel = path.relative(pnpmRoot, realDir)
  if (rel.startsWith("..") || path.isAbsolute(rel)) return null
  const parts = rel.split(path.sep)
  // Expected: <storeKey>/node_modules/<pkgName...>
  if (parts.length < 3 || parts[1] !== "node_modules") return null
  return {
    storeKey: parts[0],
    subPath: parts.slice(2).join(path.sep),
  }
}

function createRelativeSymlink(linkPath, targetPath) {
  mkdirSync(path.dirname(linkPath), { recursive: true })
  if (existsSync(linkPath)) {
    rmSync(linkPath, { recursive: true, force: true })
  }
  const rel = path.relative(path.dirname(linkPath), targetPath)
  symlinkSync(rel, linkPath, "dir")
}

export function stageRuntime(runtimeDir, workspaceRoot) {
  const pnpmRoot = realpathSync(
    path.join(workspaceRoot, "node_modules", ".pnpm"),
  )
  const workspacePackages = new Map() // pkgName -> { group, dirName, srcDir, stagedDir }

  for (const group of ["packages", "plugins"]) {
    const groupDir = path.join(workspaceRoot, group)
    if (!existsSync(groupDir)) continue
    for (const dirent of readdirSync(groupDir, { withFileTypes: true })) {
      if (!dirent.isDirectory()) continue
      const srcDir = realpathSync(path.join(groupDir, dirent.name))
      const manifestPath = path.join(srcDir, "package.json")
      if (!existsSync(manifestPath)) continue
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
      const stagedDir = path.join(runtimeDir, group, dirent.name)
      mkdirSync(stagedDir, { recursive: true })
      cpSync(manifestPath, path.join(stagedDir, "package.json"))
      const nativeManifest = path.join(srcDir, "heph-plugin.json")
      if (group === "plugins" && existsSync(nativeManifest)) {
        const stagedManifest = path.join(stagedDir, "heph-plugin.json")
        cpSync(nativeManifest, stagedManifest)
        if (!readFileSync(stagedManifest).equals(readFileSync(nativeManifest)))
          throw new Error(`Invalid staged manifest: ${stagedManifest}`)
      }
      const distDir = path.join(srcDir, "dist")
      if (existsSync(distDir)) {
        cpSync(distDir, path.join(stagedDir, "dist"), { recursive: true })
      }
      workspacePackages.set(manifest.name, {
        group,
        dirName: dirent.name,
        srcDir,
        stagedDir,
        manifest,
      })
    }
  }

  // Copy bundled Cordis profiles
  cpSync(
    path.join(workspaceRoot, "profiles"),
    path.join(runtimeDir, "profiles"),
    {
      recursive: true,
    },
  )

  // Walk production + optional dependency graph across all workspace packages
  const visitedRealDirs = new Set()
  const neededStoreKeys = new Set()
  const workspaceDepLinks = [] // { stagedPkgDir, depName, resolvedRealDir }

  function walkPackage(realDir, stagedPkgDir = null) {
    const manifestPath = path.join(realDir, "package.json")
    if (!existsSync(manifestPath)) return
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
    const deps = {
      ...(manifest.dependencies ?? {}),
      ...(manifest.optionalDependencies ?? {}),
    }

    for (const depName of Object.keys(deps)) {
      const resolved = resolveDependencyDir(realDir, depName)
      if (!resolved) {
        if (Object.hasOwn(manifest.optionalDependencies ?? {}, depName))
          continue
        throw new Error(
          `Cannot resolve required runtime dependency "${depName}" from ${manifestPath}`,
        )
      }
      if (stagedPkgDir !== null) {
        workspaceDepLinks.push({
          stagedPkgDir,
          depName,
          resolvedRealDir: resolved,
        })
      }
      const pnpmLoc = parsePnpmStoreLocation(resolved, pnpmRoot)
      if (pnpmLoc !== null) {
        neededStoreKeys.add(pnpmLoc.storeKey)
      }
      if (!visitedRealDirs.has(resolved)) {
        visitedRealDirs.add(resolved)
        walkPackage(resolved)
      }
    }
  }

  for (const pkg of workspacePackages.values()) {
    visitedRealDirs.add(pkg.srcDir)
    walkPackage(pkg.srcDir, pkg.stagedDir)
  }

  // Copy only the required .pnpm store entries verbatim (preserving relative symlinks & +x bits)
  const stagedPnpmRoot = path.join(runtimeDir, "node_modules", ".pnpm")
  mkdirSync(stagedPnpmRoot, { recursive: true })
  for (const storeKey of neededStoreKeys) {
    const srcEntry = path.join(pnpmRoot, storeKey)
    const dstEntry = path.join(stagedPnpmRoot, storeKey)
    cpSync(srcEntry, dstEntry, {
      recursive: true,
      verbatimSymlinks: true,
    })
  }

  // Prune any dangling symlinks inside staged .pnpm (e.g. optional dev/peer symlinks not needed at runtime)
  function pruneDanglingSymlinks(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      const stat = lstatSync(full)
      if (stat.isSymbolicLink()) {
        const target = path.resolve(path.dirname(full), readlinkSync(full))
        if (!existsSync(target)) {
          rmSync(full, { force: true })
        }
      } else if (stat.isDirectory()) {
        pruneDanglingSymlinks(full)
      }
    }
  }

  for (const storeKey of neededStoreKeys) {
    const nmDir = path.join(stagedPnpmRoot, storeKey, "node_modules")
    if (existsSync(nmDir)) {
      pruneDanglingSymlinks(nmDir)
    }
  }

  // Wire workspace packages into runtime/node_modules/
  for (const [pkgName, pkg] of workspacePackages.entries()) {
    createRelativeSymlink(
      path.join(runtimeDir, "node_modules", pkgName),
      pkg.stagedDir,
    )
  }

  // Wire each workspace package's direct dependencies into its own node_modules/
  for (const { stagedPkgDir, depName, resolvedRealDir } of workspaceDepLinks) {
    const wsTarget = [...workspacePackages.values()].find(
      (p) => p.srcDir === resolvedRealDir,
    )
    if (wsTarget) {
      createRelativeSymlink(
        path.join(stagedPkgDir, "node_modules", depName),
        wsTarget.stagedDir,
      )
      continue
    }
    const pnpmLoc = parsePnpmStoreLocation(resolvedRealDir, pnpmRoot)
    if (pnpmLoc) {
      const target = path.join(
        stagedPnpmRoot,
        pnpmLoc.storeKey,
        "node_modules",
        pnpmLoc.subPath,
      )
      createRelativeSymlink(
        path.join(stagedPkgDir, "node_modules", depName),
        target,
      )
    }
  }

  verifySymlinks(runtimeDir)
  console.log(
    `Staged runtime (${workspacePackages.size} workspace packages, ${neededStoreKeys.size} pnpm store entries)`,
  )
}

function verifySymlinks(runtimeDir) {
  const resolvedRuntime = realpathSync(runtimeDir)
  function verifyContainedSymlinks(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      const stat = lstatSync(full)
      if (stat.isSymbolicLink()) {
        const target = realpathSync(full)
        if (
          path.isAbsolute(readlinkSync(full)) ||
          (target !== resolvedRuntime &&
            !target.startsWith(`${resolvedRuntime}${path.sep}`))
        ) {
          throw new Error(
            `Symlink escapes packaged runtime: ${full} -> ${target}`,
          )
        }
      } else if (stat.isDirectory()) {
        verifyContainedSymlinks(full)
      }
    }
  }
  verifyContainedSymlinks(runtimeDir)
}

function requireFile(file) {
  if (!lstatSync(file, { throwIfNoEntry: false })?.isFile())
    throw new Error(`Missing staged file: ${file}`)
}

export function validateNativePlugin(dir) {
  const file = path.join(dir, "heph-plugin.json")
  requireFile(file)
  const raw = JSON.parse(readFileSync(file, "utf8"))
  delete raw.$schema
  const plugin = HephPluginManifestSchema.parse(raw)
  if (
    (plugin.kind === "hybrid" && !plugin.host) ||
    (["hybrid", "ui"].includes(plugin.kind) && !plugin.client)
  )
    throw new Error(`Incomplete plugin entries: ${file}`)
  for (const entry of [plugin.host, plugin.client, ...(plugin.styles ?? [])]) {
    if (entry) requireFile(path.join(dir, entry))
  }
  return plugin.id
}

export function validateBundle(bundle) {
  const resources = path.join(bundle, "Contents", "Resources")
  for (const file of ["main.js", "preload.cjs", "browser-guest.cjs"])
    requireFile(path.join(resources, "app/dist", file))
  requireFile(
    path.join(resources, "app/node_modules/@heph/node-kit/dist/index.js"),
  )
  const runtime = path.join(resources, "runtime")
  requireFile(path.join(runtime, "packages/daemon/dist/cli.js"))
  requireFile(path.join(runtime, "plugins/workbench-ui/dist/web/index.html"))
  for (const core of ["worktree", "acp-runtime", "channel-bus"]) {
    requireFile(path.join(runtime, "plugins", core, "dist/index.js"))
  }
  const native = new Set()
  for (const plugin of readdirSync(path.join(runtime, "plugins"))) {
    const dir = path.join(runtime, "plugins", plugin)
    if (existsSync(path.join(dir, "heph-plugin.json")))
      native.add(validateNativePlugin(dir))
  }
  for (const profile of ["desktop", "web", "headless"]) {
    const file = path.join(runtime, "profiles", `${profile}.cordis.patch.yml`)
    requireFile(file)
    const { plugins } = parse(readFileSync(file, "utf8"))
    for (const [id, config] of Object.entries(plugins)) {
      if (config.enabled && !native.has(id))
        throw new Error(`Missing staged plugin: ${id}`)
    }
  }
  verifySymlinks(bundle)
}

export function stageRelease(target, build) {
  const work = mkdtempSync(path.join(path.dirname(target), ".release-"))
  const staged = path.join(work, "new")
  const backup = path.join(work, "previous")
  try {
    mkdirSync(staged)
    build(staged)
    if (existsSync(target)) renameSync(target, backup)
    try {
      renameSync(staged, target)
    } catch (error) {
      if (existsSync(backup)) renameSync(backup, target)
      throw error
    }
    rmSync(backup, {
      recursive: true,
      force: true,
      maxRetries: 6,
      retryDelay: 100,
    })
  } finally {
    // Retain the backup for manual recovery if rollback itself failed.
    if (!existsSync(backup))
      rmSync(work, {
        recursive: true,
        force: true,
        maxRetries: 6,
        retryDelay: 100,
      })
  }
}

function packageMac() {
  if (process.platform !== "darwin") {
    throw new Error("package-mac.mjs only runs on macOS (darwin)")
  }

  const electronAppSrc = path.join(
    desktopDir,
    "node_modules",
    "electron",
    "dist",
    "Electron.app",
  )
  if (!existsSync(electronAppSrc)) {
    throw new Error(
      `Electron.app not found at ${electronAppSrc}. Run Electron's installer first.`,
    )
  }

  const desktopDist = path.join(desktopDir, "dist")
  if (!existsSync(path.join(desktopDist, "main.js"))) {
    throw new Error(
      `Desktop dist not found at ${desktopDist}. Run "pnpm build" first.`,
    )
  }

  const uiDist = path.join(repoRoot, "plugins", "workbench-ui", "dist", "web")
  if (!existsSync(path.join(uiDist, "index.html"))) {
    throw new Error(
      `Web UI build not found at ${uiDist}. Run "pnpm build" first.`,
    )
  }

  stageRelease(releaseDir, (staged) =>
    buildRelease(staged, electronAppSrc, desktopDist),
  )
  console.log(`\nPackaged successfully:`)
  console.log(`  App: ${path.join(releaseDir, `${APP_NAME}.app`)}`)
  console.log(`  DMG: ${path.join(releaseDir, dmgName)}`)
}

function buildRelease(stage, electronAppSrc, desktopDist) {
  const appBundlePath = path.join(stage, `${APP_NAME}.app`)
  const dmgPath = path.join(stage, dmgName)

  // 1. Clone Electron.app preserving frameworks and symlinks
  console.log(`Copying Electron.app -> ${appBundlePath}`)
  run("ditto", [electronAppSrc, appBundlePath])

  // 2. Rename main executable and brand Info.plist
  const macOsDir = path.join(appBundlePath, "Contents", "MacOS")
  renameSync(path.join(macOsDir, "Electron"), path.join(macOsDir, APP_NAME))

  const mainPlist = path.join(appBundlePath, "Contents", "Info.plist")
  setPlistKey(mainPlist, "CFBundleIdentifier", BUNDLE_ID)
  setPlistKey(mainPlist, "CFBundleName", APP_NAME)
  setPlistKey(mainPlist, "CFBundleDisplayName", APP_NAME)
  setPlistKey(mainPlist, "CFBundleExecutable", APP_NAME)
  setPlistKey(mainPlist, "CFBundleIconFile", "icon.icns")
  setPlistKey(mainPlist, "CFBundleShortVersionString", APP_VERSION)
  setPlistKey(mainPlist, "CFBundleVersion", APP_VERSION)

  // Re-brand helper bundle identifiers so LaunchServices isolates them under ie.heph.heph-work
  const frameworksDir = path.join(appBundlePath, "Contents", "Frameworks")
  if (existsSync(frameworksDir)) {
    for (const entry of readdirSync(frameworksDir)) {
      if (!entry.startsWith("Electron Helper") || !entry.endsWith(".app")) {
        continue
      }
      const helperPlist = path.join(
        frameworksDir,
        entry,
        "Contents",
        "Info.plist",
      )
      if (!existsSync(helperPlist)) continue
      const suffix = entry
        .replace(/^Electron Helper/, "")
        .replace(/\.app$/, "")
        .trim()
        .replace(/[()]/g, "")
        .toLowerCase()
        .replace(/\s+/g, "-")
      const helperId =
        suffix === "" ? `${BUNDLE_ID}.helper` : `${BUNDLE_ID}.helper.${suffix}`
      setPlistKey(helperPlist, "CFBundleIdentifier", helperId)
    }
  }

  // 3. Generate and install icon.icns
  const resourcesDir = path.join(appBundlePath, "Contents", "Resources")
  rmSync(path.join(resourcesDir, "electron.icns"), { force: true })
  rmSync(path.join(resourcesDir, "default_app.asar"), { force: true })
  generateIcns(
    path.join(repoRoot, "public", "icon-512x512.png"),
    path.join(resourcesDir, "icon.icns"),
  )

  // 4. Install Electron shell app entry (Contents/Resources/app)
  const appDir = path.join(resourcesDir, "app")
  mkdirSync(appDir, { recursive: true })
  writeFileSync(
    path.join(appDir, "package.json"),
    `${JSON.stringify(
      {
        name: "heph-work-desktop",
        productName: APP_NAME,
        version: APP_VERSION,
        type: "module",
        main: "./dist/main.js",
      },
      null,
      2,
    )}\n`,
  )
  cpSync(desktopDist, path.join(appDir, "dist"), { recursive: true })

  // 5. Stage self-contained daemon + plugins + web UI runtime
  stageRuntime(path.join(resourcesDir, "runtime"), repoRoot)

  createRelativeSymlink(
    path.join(appDir, "node_modules/@heph/node-kit"),
    path.join(resourcesDir, "runtime/packages/node-kit"),
  )
  validateBundle(appBundlePath)

  // 6. Ad-hoc sign the modified bundle (required on Apple Silicon)
  console.log("Signing app bundle (ad-hoc)...")
  run("codesign", ["--force", "--deep", "--sign", "-", appBundlePath])
  run("codesign", ["--verify", "--deep", "--strict", appBundlePath])

  // 7. Create compressed .dmg with Applications drag-install link
  const dmgStageDir = path.join(stage, ".dmg-stage")
  rmSync(dmgStageDir, { recursive: true, force: true })
  mkdirSync(dmgStageDir, { recursive: true })
  try {
    run("ditto", [appBundlePath, path.join(dmgStageDir, `${APP_NAME}.app`)])
    symlinkSync("/Applications", path.join(dmgStageDir, "Applications"))
    console.log(`Creating DMG -> ${dmgPath}`)
    run("hdiutil", [
      "create",
      "-volname",
      APP_NAME,
      "-srcfolder",
      dmgStageDir,
      "-ov",
      "-format",
      "UDZO",
      dmgPath,
    ])
  } finally {
    rmSync(dmgStageDir, { recursive: true, force: true })
  }

  requireFile(dmgPath)
}

if (import.meta.main) packageMac()
