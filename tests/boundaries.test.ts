import path from "node:path"
import { expect, it } from "vitest"
import {
  checkDependencyBoundaries,
  checkSourceImports,
  collectSourceEntries,
  runCli,
} from "../scripts/check-dep-boundaries.mjs"

const root = path.join(import.meta.dirname, "fixtures/boundaries")
const retired = [
  `@core/${["d", "sh-compat"].join("")}`,
  ["@deep", "seek-ai/api"].join(""),
]
const sdk = "packages/plugin-sdk"
const shared = [
  "@core/channel-bus/sub",
  "@heph/desktop",
  "apps/desktop",
  "../../../plugins/workbench-ui",
  "../../../apps/desktop/main",
]
const restricted = [
  "@heph/store",
  "@heph/daemon/api",
  "../../store/src/db",
  "../../daemon",
]

it.each([
  [sdk, [...shared, ...restricted, ...retired]],
  ["packages/kernel", [...shared, ...retired]],
  ["plugins/sample", retired],
  ["apps/desktop", retired],
  ["scripts", retired],
] as const)("checks imports and manifests under %s", (dir, deps) => {
  for (const dep of deps) {
    const entry = { packageName: "example", filePath: `${dir}/src/index.ts` }
    for (const text of [
      `import "${dep}"`,
      `export * from "${dep}"`,
      `import('${dep}')`,
      `require("${dep}")`,
    ]) {
      expect(checkSourceImports([{ ...entry, text }]), text).toHaveLength(1)
    }
    for (const field of [
      "dependencies",
      "devDependencies",
      "peerDependencies",
      "optionalDependencies",
    ]) {
      const key = dep.startsWith(".") ? dep.slice(3) : dep
      expect(
        checkDependencyBoundaries([
          { name: "example", path: dir, [field]: { [key]: "*" } },
        ]),
        key,
      ).toHaveLength(1)
    }
  }
})
it("rejects retired manifests and dependency aliases without exemptions", () => {
  for (const name of retired) {
    expect(checkDependencyBoundaries([{ name }])).toHaveLength(1)
    expect(
      checkDependencyBoundaries([
        { name: "example", dependencies: { alias: `npm:${name}@1` } },
      ]),
    ).toHaveLength(1)
  }
  expect(checkDependencyBoundaries([{}, { name: " " }])).toHaveLength(2)
})
it("allows native dependencies and ignores comments and string examples", () => {
  expect(
    checkSourceImports([
      {
        packageName: "@heph/plugin-sdk",
        filePath: `${sdk}/index.ts`,
        text: `import "@heph/protocol"
// import "@core/example"
const example = 'import "@heph/store"'`,
      },
    ]),
  ).toEqual([])
  expect(
    checkDependencyBoundaries([
      { name: "@heph/kernel", dependencies: { "@heph/store": "*" } },
    ]),
  ).toEqual([])
})
it("scans applications and resolves workspace names in the CLI", () => {
  expect(
    collectSourceEntries(root).some((e) => e.filePath.startsWith("apps/")),
  ).toBe(true)
  const result = runCli(["--root", root])
  expect(result.code).toBe(1)
  for (const fragment of [
    "invalid package.json",
    "@heph/plugin-sdk -> @heph/store",
    "@heph/store -> @core/channel-bus",
    "imports @example/shell/main",
    "imports ../../daemon/src/index.js",
    "5 violation(s)",
  ])
    expect(result.message).toContain(fragment)
  expect(runCli([], path.join(root, "empty")).code).toBe(0)
})

it("checks local dependency values against the manifest directory", () => {
  for (const alias of [
    "../../apps/desktop",
    "file:../../plugins/worktree",
    "link:../store",
    "workspace:../daemon",
  ]) {
    expect(
      checkDependencyBoundaries([
        { name: "@heph/plugin-sdk", path: sdk, dependencies: { alias } },
      ]),
      alias,
    ).toHaveLength(1)
  }
})
