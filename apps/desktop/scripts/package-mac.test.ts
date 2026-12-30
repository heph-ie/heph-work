import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import {
  stageRelease,
  stageRuntime,
  validateBundle,
  validateNativePlugin,
} from "./package-mac.mjs"

let root: string
let manifest: string

beforeEach(() => {
  root = mkdtempSync(join(realpathSync(tmpdir()), "heph-staging-"))
  for (const dir of ["node_modules/.pnpm", "packages/demo", "profiles"]) {
    mkdirSync(join(root, dir), { recursive: true })
  }
  manifest = join(root, "packages/demo/package.json")
})

afterEach(() => rmSync(root, { recursive: true, force: true }))

it("identifies the missing runtime dependency and requiring package", () => {
  writeFileSync(
    manifest,
    JSON.stringify({
      name: "demo",
      dependencies: { "missing-heph-runtime": "*" },
    }),
  )
  expect(() => stageRuntime(join(root, "runtime"), root)).toThrow(
    `Cannot resolve required runtime dependency "missing-heph-runtime" from ${manifest}`,
  )
})

it("skips unavailable optional binaries even when also listed in dependencies", () => {
  writeFileSync(
    manifest,
    JSON.stringify({
      name: "demo",
      dependencies: { "missing-heph-binary": "*" },
      optionalDependencies: {
        "missing-heph-binary": "*",
        "missing-heph-native": "*",
      },
    }),
  )
  expect(() => stageRuntime(join(root, "runtime"), root)).not.toThrow()
})

it("retains the previous release when staged validation fails", () => {
  const release = join(root, "release")
  mkdirSync(release)
  writeFileSync(join(release, "good"), "previous")
  expect(() =>
    stageRelease(release, (stage: string) => {
      writeFileSync(join(stage, "partial"), "bad")
      validateBundle(join(stage, "Heph Work.app"))
    }),
  ).toThrow(/main\.js/)
  expect(readdirSync(release)).toEqual(["good"])
  expect(
    readdirSync(root).filter((name) => name.startsWith(".release-")),
  ).toEqual([])
  stageRelease(release, (stage: string) =>
    writeFileSync(join(stage, "new"), "ok"),
  )
  expect(readdirSync(release)).toEqual(["new"])
})

it("checks both native entrypoints before packaging", () => {
  const plugin = join(root, "plugins/demo")
  mkdirSync(plugin, { recursive: true })
  writeFileSync(
    join(plugin, "heph-plugin.json"),
    JSON.stringify({
      id: "demo",
      name: "Demo",
      version: "1.0.0",
      apiVersion: 1,
      kind: "hybrid",
      host: "host.js",
      client: "client.js",
    }),
  )
  writeFileSync(join(plugin, "host.js"), "ok")
  expect(() => validateNativePlugin(plugin)).toThrow(/client\.js/)
  writeFileSync(join(plugin, "client.js"), "ok")
  expect(() => validateNativePlugin(plugin)).not.toThrow()
})

it("validates core hosts and rejects symlinks escaping the bundle", () => {
  const bundle = join(root, "Heph Work.app")
  const files = [
    "app/dist/main.js",
    "app/node_modules/@heph/node-kit/dist/index.js",
    "app/dist/preload.cjs",
    "app/dist/browser-guest.cjs",
    "runtime/packages/daemon/dist/cli.js",
    "runtime/plugins/workbench-ui/dist/web/index.html",
    "runtime/plugins/acp-runtime/dist/index.js",
    "runtime/plugins/channel-bus/dist/index.js",
    "runtime/profiles/desktop.cordis.patch.yml",
    "runtime/profiles/web.cordis.patch.yml",
    "runtime/profiles/headless.cordis.patch.yml",
  ]
  const resources = join(bundle, "Contents/Resources")
  for (const name of files) {
    const file = join(resources, name)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, name.endsWith(".yml") ? "plugins: {}" : "ok")
  }
  expect(() => validateBundle(bundle)).toThrow(/worktree/)
  const host = join(resources, "runtime/plugins/worktree/dist/index.js")
  mkdirSync(dirname(host), { recursive: true })
  writeFileSync(host, "ok")
  expect(() => validateBundle(bundle)).not.toThrow()
  symlinkSync("..", join(bundle, "leak"))
  expect(() => validateBundle(bundle)).toThrow(/Symlink escapes/)
})
