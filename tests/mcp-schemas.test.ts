/// <reference path="../packages/daemon/src/http-deps.d.ts" />
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RE2 } from "re2-wasm"
import { expect, it } from "vitest"
import { DaemonClient } from "../packages/daemon/src/client-connection.js"
import { createOutsideMcpHandler } from "../packages/daemon/src/outside-mcp.js"
import { CORE_PLUGIN_IDS, startDaemon } from "../packages/daemon/src/server.js"
import manifest from "../packages/plugin-sdk/schemas/heph-plugin.v1.schema.json" with {
  type: "json",
}
import { COLLAB_TOOL_INPUT_SCHEMAS } from "../plugins/channel-bus/src/collab-mcp.js"

function checkSchema(value: unknown, path: string) {
  if (!value || typeof value !== "object") return
  for (const [key, child] of Object.entries(value)) {
    const location = `${path}.${key}`
    expect(key, location).not.toBe("$schema")
    if (key === "pattern" && typeof child === "string")
      expect(() => new RE2(child, "u"), location).not.toThrow()
    if (key === "patternProperties")
      for (const pattern of Object.keys(child))
        expect(() => new RE2(pattern, "u"), location).not.toThrow()
    checkSchema(child, location)
  }
}

it("exports only RE2-compatible manifest patterns", () => {
  const { $schema, ...body } = manifest
  checkSchema(body, "manifest")
})

it("checks every registered plugin, collaboration and outside MCP input schema", {
  timeout: 30_000,
}, async () => {
  const homeDir = mkdtempSync(join(tmpdir(), "heph-schema-"))
  const token = "schema-test-token"
  try {
    const daemon = await startDaemon({
      homeDir,
      token,
      profile: "desktop",
      baselinePlugins: Object.fromEntries(
        CORE_PLUGIN_IDS.map((id) => [id, { enabled: true }]),
      ),
      dbPath: ":memory:",
    })
    try {
      const tools = daemon.ctx.agentTools.list()
      expect([...new Set(tools.map((tool) => tool.pluginId))]).toEqual(
        expect.arrayContaining([
          "@core/channel-bus",
          "heph.automations",
          "heph.git-diff",
          "heph.skills",
          "heph.terminal",
          "heph.todos",
          "heph.usage",
        ]),
      )
      for (const tool of tools) checkSchema(tool.inputJsonSchema, tool.name)
      for (const [name, schema] of Object.entries(COLLAB_TOOL_INPUT_SCHEMAS))
        checkSchema(schema, name)
      const handle = createOutsideMcpHandler(
        new DaemonClient({ url: daemon.url, token }),
      )
      const { result } = (await handle({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/list",
        params: {},
      })) as { result: { tools: { name: string; inputSchema: object }[] } }
      expect(result.tools.length).toBeGreaterThan(0)
      for (const tool of result.tools) checkSchema(tool.inputSchema, tool.name)
    } finally {
      await daemon.stop()
    }
  } finally {
    rmSync(homeDir, { recursive: true, force: true })
  }
})
