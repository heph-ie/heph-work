import { expect, it } from "vitest"
import { DSH_CAPABILITY_CATALOG as catalog } from "../capabilities/catalog.js"
import { missingCapabilities } from "../capabilities/compatibility.js"
import {
  inspectDshCatalogEntry,
  inspectDshManifest,
} from "../capabilities/inspect.js"
import { checkDshPluginCompatibility } from "../incompat-check.js"
import { CONTRACT_REGISTRY, lookupContract } from "./registry.js"

it.each([
  "@deepseek-ai/some-future-pkg",
  "unknown/client",
  "@deepseek-ai/dsh-client-ui-dockkit/client",
])("rejects external %s", (id) => {
  const manifest = { name: "plugin", dsh: { client: { external: [id] } } }
  expect(missingCapabilities([], [], [id])).toEqual([id])
  expect(inspectDshManifest(manifest).level).toBe("unsupported")
  expect(checkDshPluginCompatibility(manifest).compatible).toBe(false)
})
it("grades declarations independently of package identity", () => {
  for (const name of ["dsh-synapse", "dsh-theme", "llm", "unknown"]) {
    for (const dsh of [undefined, {}, { client: { inject: [] } }])
      expect(inspectDshManifest({ name, dsh }).level).toBe("unverified")
    for (const [client, level] of [
      [{ inject: ["sessions"], external: ["react-dom/client"] }, "supported"],
      [{ inject: ["sessions", "workspaces"] }, "partial"],
      [{ external: ["zod/client"] }, "partial"],
      [{ inject: ["settings", "layout"] }, "unsupported"],
    ] as const)
      expect(inspectDshManifest({ name, dsh: { client } }).level).toBe(level)
  }
})
it("limits Discover evidence to a recorded version", () => {
  const id = "dsh-synapse"
  expect(inspectDshCatalogEntry({ id, version: "0.5.13" })).toMatchObject({
    verified: true,
    level: "unverified",
  })
  for (const version of [undefined, "0.5.14"])
    expect(inspectDshCatalogEntry({ id, version }).verified).toBeFalsy()
})

for (const descriptor of CONTRACT_REGISTRY) {
  const { side, kind, id, status, aliases = [], testId } = descriptor
  it(testId, () => {
    expect(testId).toBe(`${side}.${kind}.${id}`)
    for (const token of [id, ...aliases]) {
      expect(lookupContract(side, kind, token)).toBe(descriptor)
      if (kind === "slot") continue
      const dsh =
        side === "host"
          ? { inject: [token] }
          : {
              client:
                kind === "module" ? { external: [token] } : { inject: [token] },
            }
      const manifest = { name: "example", dsh }
      expect(inspectDshManifest(manifest).level).toBe(status)
      expect(checkDshPluginCompatibility(manifest).compatible).toBe(
        status !== "unsupported",
      )
    }
  })
}

it("projects every registry inventory without drift", () => {
  for (const [key, side, kind, unsupported] of [
    ["hostServices", "host", "service", false],
    ["clientServices", "client", "service", false],
    ["clientModules", "client", "module", false],
    ["clientSlots", "client", "slot", false],
    ["unsupportedHostServices", "host", "service", true],
    ["unsupportedClientModules", "client", "module", true],
  ] as const) {
    expect(catalog[key]).toEqual(
      CONTRACT_REGISTRY.filter(
        (c) =>
          c.side === side &&
          c.kind === kind &&
          (c.status === "unsupported") === unsupported,
      ).flatMap((c) => [c.id, ...(c.aliases ?? [])]),
    )
  }
  expect(catalog.readonlyHostServices).toEqual(
    CONTRACT_REGISTRY.filter((c) => c.readonly).map((c) => c.id),
  )
})

it.each([
  "remotes",
  "connection",
  "runtime",
  "renderer",
  "sidebar",
  "sidebarRight",
  "settings",
])("rejects both spellings of %s", (id) => {
  const service = lookupContract("client", "service", id)
  expect(service?.status).toBe("unsupported")
  expect(service?.aliases).toHaveLength(1)
  const tokens = [id, ...(service?.aliases ?? [])]
  expect(missingCapabilities([], tokens, [])).toEqual(tokens)
})
