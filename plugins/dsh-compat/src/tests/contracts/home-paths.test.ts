import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { constants, runInThisContext } from "node:vm"
import { expect, it, onTestFinished } from "vitest"
import { lookupContract } from "../../contracts/registry.js"
import { registerDshEsmPeerHook } from "../../host/esm-peer-hook.js"
import paths, { createHomePaths } from "../../host/peers/dsh-home-paths.js"

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "dsh-home-"))
  onTestFinished(() => rmSync(root, { recursive: true, force: true }))
  return root
}

it("declares the plugin-scoped peer and both host injection tokens", () => {
  const id = "@deepseek-ai/dsh-home-paths"
  expect(lookupContract("host", "service", id)).toMatchObject({
    id: "homePaths",
    status: "partial",
  })
  expect(lookupContract("host", "module", id)?.status).toBe("partial")
  expect(lookupContract("client", "module", id)).toBeUndefined()
})

it("uses symbolic defaults, configured Heph roots and both cache overloads without creating files", () => {
  const root = fixture()
  expect(paths.expandHomePath("~\\config")).toBe(join(homedir(), "config"))
  expect(
    paths.resolveDshHome(undefined, { HEPH_HOME: " ", DSH_HOME: root }),
  ).toBe(join(homedir(), ".heph"))
  expect(paths.dshHomeDisplay(paths.defaultDshHome())).toBe("~/.heph")
  expect(paths.agentsHomeDisplay(paths.defaultAgentsHome())).toBe(
    "~/.heph/.agents",
  )
  const home = createHomePaths("test", root)
  const base = join(root, "plugin-data", "test")
  expect(home.dshHomeDisplay(home.resolveDshHome())).toBe("$HEPH_HOME")
  expect(home.resolveAgentsHome(undefined, {})).toBe(join(base, ".agents"))
  expect(home.dshPath("data", "index")).toBe(join(base, "data", "index"))
  expect(home.dshCachePath("a", "b")).toBe(join(base, "cache", "a", "b"))
  expect(home.dshCachePath({ dshHome: join(base, "custom") }, "a")).toBe(
    join(base, "custom", "cache", "a"),
  )
  expect(existsSync(base)).toBe(false)
})

it("canonicalizes missing watch targets and rejects overrides, traversal and symlink escapes", async () => {
  const root = fixture()
  const home = createHomePaths("test", root)
  mkdirSync(home.dshHomePath(), { recursive: true })
  const link = home.dshHomePath("link")
  symlinkSync(root, link, "junction")
  for (const op of [
    () => home.dshHomePath("../other"),
    () => home.dshHomePath("..\\other"),
    () => home.dshPath("state", root),
    () => home.dshCachePath({ dshHome: root }),
    () => home.resolveAgentsHome(root),
    () => home.dshHomePath("link", "escape"),
  ])
    expect(op).toThrow(
      expect.objectContaining({ code: "UNSUPPORTED_OPERATION" }),
    )
  await expect(home.canonicalizeWatchPath(link)).rejects.toMatchObject({
    code: "UNSUPPORTED_OPERATION",
  })
  expect(
    await home.canonicalizeWatchPath(home.dshPath("config", "nested")),
  ).toBe(join(realpathSync(home.dshHomePath()), "config", "nested"))
})

it("binds native peer imports to individual plugin roots until release", async () => {
  const root = fixture()
  const nativeImport = runInThisContext("(url) => import(url)", {
    importModuleDynamically: constants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
  })
  for (const pluginId of ["one", "@scope/two"]) {
    const dir = join(root, pluginId)
    mkdirSync(dir, { recursive: true })
    const file = join(dir, "plugin.mjs")
    writeFileSync(
      file,
      'export { dshPath, resolveDshHome } from "@deepseek-ai/dsh-home-paths"',
    )
    const url = pathToFileURL(file).href
    const release = registerDshEsmPeerHook([dir], { pluginId, homeDir: root })
    try {
      expect(() =>
        registerDshEsmPeerHook([dir], { pluginId: "other", homeDir: root }),
      ).toThrow(/Conflicting/)
      const peer = await nativeImport(url)
      expect(peer.dshPath("backup")).toBe(
        join(root, "plugin-data", encodeURIComponent(pluginId), "backup"),
      )
      expect(() => peer.resolveDshHome(root)).toThrow(
        expect.objectContaining({ code: "UNSUPPORTED_OPERATION" }),
      )
    } finally {
      release()
    }
    await expect(nativeImport(`${url}?released`)).rejects.toMatchObject({
      code: "ERR_MODULE_NOT_FOUND",
    })
  }
})
