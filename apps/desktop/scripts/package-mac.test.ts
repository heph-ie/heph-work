import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import { stageRuntime } from "./package-mac.mjs"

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
