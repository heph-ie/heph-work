import { describe, expect, it } from "vitest"
import {
  checkDependencyBoundaries,
  checkSourceImports,
  collectSourceEntries,
  collectWorkspaceManifests,
  runCli,
} from "../scripts/check-dep-boundaries.mjs"

describe("checkDependencyBoundaries", () => {
  it("forbids core packages and non-compat plugins from depending on dsh-compat or @deepseek-ai/*", () => {
    const violations = checkDependencyBoundaries([
      {
        name: "@heph/kernel",
        dependencies: { "@core/dsh-compat": "workspace:*" },
      },
      {
        name: "@core/channel-bus",
        dependencies: { "@deepseek-ai/dsh-api-session-controller": "^0.1.0" },
      },
      {
        name: "@core/dsh-compat",
        dependencies: { "@deepseek-ai/dsh-api-session-controller": "^0.1.0" },
      },
    ])
    expect(violations).toEqual([
      "@heph/kernel -> @core/dsh-compat",
      "@core/channel-bus -> @deepseek-ai/dsh-api-session-controller",
    ])
  })

  it("checks dependencies, devDependencies, peerDependencies, and optionalDependencies", () => {
    const violations = checkDependencyBoundaries([
      {
        name: "@heph/store",
        dependencies: { "@core/dsh-compat": "workspace:*" },
        devDependencies: { "@core/dsh-compat": "workspace:*" },
        peerDependencies: { "@deepseek-ai/dsh-api-session": "*" },
        optionalDependencies: { "@deepseek-ai/dsh-client-ui": "*" },
      },
    ])
    expect(violations).toEqual([
      "@heph/store -> @core/dsh-compat",
      "@heph/store -> @core/dsh-compat",
      "@heph/store -> @deepseek-ai/dsh-api-session",
      "@heph/store -> @deepseek-ai/dsh-client-ui",
    ])
  })

  it("treats any @deepseek-ai/* package as forbidden for protected consumers", () => {
    const violations = checkDependencyBoundaries([
      {
        name: "@heph/protocol",
        dependencies: { "@deepseek-ai/anything": "1.0.0" },
      },
    ])
    expect(violations).toEqual(["@heph/protocol -> @deepseek-ai/anything"])
  })

  it("ignores unprotected consumers", () => {
    const violations = checkDependencyBoundaries([
      { name: "some-external-tool", dependencies: { "@core/dsh-compat": "*" } },
    ])
    expect(violations).toEqual([])
  })

  it("fails closed on a missing or blank package name", () => {
    const violations = checkDependencyBoundaries([
      { dependencies: { zod: "^3.0.0" }, path: "packages/store" },
      { name: "   ", path: "plugins/acp-runtime" },
    ])
    expect(violations).toEqual([
      "packages/store: manifest missing package name",
      "plugins/acp-runtime: manifest missing package name",
    ])
  })

  it("reports invalid manifests", () => {
    const violations = checkDependencyBoundaries([
      { path: "packages/broken", error: "Unexpected token" },
    ])
    expect(violations).toHaveLength(1)
    expect(
      violations[0]?.startsWith("packages/broken: invalid package.json"),
    ).toBe(true)
  })

  it("exempts @core/dsh-compat only when name and path agree", () => {
    const goodCompat = {
      name: "@core/dsh-compat",
      path: "plugins/dsh-compat",
      dependencies: { "@deepseek-ai/dsh-api-session-controller": "*" },
    }
    expect(checkDependencyBoundaries([goodCompat])).toEqual([])

    const misplaced = { ...goodCompat, path: "plugins/channel-bus" }
    expect(checkDependencyBoundaries([misplaced])).toEqual([
      "@core/dsh-compat: misplaced manifest (must live in plugins/dsh-compat, found plugins/channel-bus)",
    ])

    const impostor = { name: "@core/channel-bus", path: "plugins/dsh-compat" }
    expect(checkDependencyBoundaries([impostor])).toEqual([
      "@core/channel-bus: plugins/dsh-compat is reserved for @core/dsh-compat",
    ])
  })

  it("keeps the name-only exemption when manifests omit path", () => {
    const violations = checkDependencyBoundaries([
      {
        name: "@core/dsh-compat",
        dependencies: { "@deepseek-ai/dsh-api": "*" },
      },
    ])
    expect(violations).toEqual([])
  })
})

describe("checkSourceImports", () => {
  it("flags direct @core/dsh-compat and @deepseek-ai/* imports in protected sources", () => {
    const violations = checkSourceImports([
      {
        packageName: "@heph/kernel",
        filePath: "packages/kernel/src/context.ts",
        text: `import { dsh } from "@core/dsh-compat"
export const x = dsh`,
      },
      {
        packageName: "@core/channel-bus",
        filePath: "plugins/channel-bus/src/gate.ts",
        text: `const controller = require("@deepseek-ai/dsh-api-session-controller")`,
      },
    ])
    expect(violations).toEqual([
      "@heph/kernel: packages/kernel/src/context.ts imports @core/dsh-compat",
      "@core/channel-bus: plugins/channel-bus/src/gate.ts imports @deepseek-ai/dsh-api-session-controller",
    ])
  })

  it("flags dynamic imports and side-effect imports", () => {
    const violations = checkSourceImports([
      {
        packageName: "@heph/store",
        filePath: "packages/store/src/db.ts",
        text: `export async function load() {
  return import("@deepseek-ai/dsh-api-workspace-controller")
}
import "@core/dsh-compat/register"`,
      },
    ])
    expect(violations).toEqual([
      "@heph/store: packages/store/src/db.ts imports @core/dsh-compat/register",
      "@heph/store: packages/store/src/db.ts imports @deepseek-ai/dsh-api-workspace-controller",
    ])
  })

  it("flags relative imports crossing into plugins/dsh-compat", () => {
    const violations = checkSourceImports([
      {
        packageName: "@core/channel-bus",
        filePath: "plugins/channel-bus/src/deep.ts",
        text: `import { shim } from "../../../plugins/dsh-compat/index.js"
export const use = shim`,
      },
    ])
    expect(violations).toEqual([
      "@core/channel-bus: plugins/channel-bus/src/deep.ts imports ../../../plugins/dsh-compat/index.js",
    ])
  })

  it("ignores imports inside comments and strings that are not imports", () => {
    const violations = checkSourceImports([
      {
        packageName: "@heph/kernel",
        filePath: "packages/kernel/src/notes.ts",
        text: `// import "@core/dsh-compat"
/*
  const x = require("@deepseek-ai/dsh-api")
*/
const url = "https://example.com/@core/dsh-compat"
export const ok = url`,
      },
    ])
    expect(violations).toEqual([])
  })

  it("exempts source files that live inside plugins/dsh-compat", () => {
    const violations = checkSourceImports([
      {
        packageName: "@core/dsh-compat",
        filePath: "plugins/dsh-compat/src/index.ts",
        text: `import { createController } from "@deepseek-ai/dsh-api-workspace-controller"
export const create = createController`,
      },
    ])
    expect(violations).toEqual([])
  })
})

describe("workspace scan", () => {
  const fixtureRoot = "tests/fixtures/boundaries"

  it("collects manifests with their workspace-relative paths", () => {
    const manifests = collectWorkspaceManifests(fixtureRoot)
    const names = manifests
      .map((m) => m.name)
      .filter((n) => typeof n === "string")
      .sort()
    expect(names).toEqual([
      "@core/channel-bus",
      "@core/dsh-compat",
      "@heph/desktop",
      "@heph/store",
    ])
    expect(manifests.some((m) => m.path === "packages/broken")).toBe(true)
  })

  it("finds dependency and source violations across the fixture workspace", () => {
    const manifestViolations = checkDependencyBoundaries(
      collectWorkspaceManifests(fixtureRoot),
    )
    expect(manifestViolations).toContain("@heph/store -> @core/dsh-compat")
    expect(manifestViolations).toContain(
      "@core/channel-bus -> @deepseek-ai/dsh-api-session-controller",
    )
    expect(
      manifestViolations.some((v) =>
        v.startsWith("packages/broken: invalid package.json"),
      ),
    ).toBe(true)
    expect(manifestViolations).toHaveLength(3)

    const sourceViolations = checkSourceImports(
      collectSourceEntries(fixtureRoot),
    )
    expect(sourceViolations).toEqual([
      "@heph/store: packages/store/src/db.ts imports @core/dsh-compat",
      "@core/channel-bus: plugins/channel-bus/src/deep.ts imports ../../../plugins/dsh-compat/index.js",
      "@core/channel-bus: plugins/channel-bus/src/index.ts imports @deepseek-ai/dsh-api-session-controller",
    ])
  })

  it("reports exit code 1 with violations for the fixture root", () => {
    const { code, message } = runCli(["--root", fixtureRoot])
    expect(code).toBe(1)
    expect(message).toContain("6 violation(s)")
  })

  it("reports exit code 0 on an empty workspace", () => {
    const { code, message } = runCli([
      "--root",
      "tests/fixtures/boundaries-empty",
    ])
    expect(code).toBe(0)
    expect(message).toContain(
      "0 packages checked, 0 source files scanned, 0 violations",
    )
  })
})
