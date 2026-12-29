import {
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, beforeEach, expect, it } from "vitest"
import {
  AgentConfigStore,
  readNativeConfig,
  writeNativeConfig,
} from "./agent-config-store.js"
import { type AcpPreset, probePresets, resolvePreset } from "./presets.js"

let home: string
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "acp-config-"))
})
afterEach(() => rmSync(home, { recursive: true, force: true }))
const agent = {
  id: "custom-demo",
  label: "Demo",
  enabled: true,
  command: process.execPath,
  args: ["--version"],
}
it("persists private overrides and custom agents", () => {
  const store = new AgentConfigStore(home)
  const overrides = { pi: { enabled: false, env: { DEMO: "1" } } }
  store.save({ overrides, customAgents: [] })
  store.add(agent)
  expect(statSync(join(home, "acp-agents.json")).mode & 0o777).toBe(0o600)
  expect(new AgentConfigStore(home).load()).toEqual({
    overrides,
    customAgents: [agent],
  })
  expect(() => store.add(agent)).toThrow()
  expect(() => store.delete("pi")).toThrow(/built-in/)
  store.delete(agent.id)
  expect(store.load()).toEqual({ overrides, customAgents: [] })
})
it("requires an explicit host policy before enabling host tools", () => {
  writeFileSync(
    join(home, "acp-agents.json"),
    JSON.stringify({
      overrides: {
        pi: { hostToolsPolicy: "host_tools" },
        codex: { hostToolsPolicy: "host" },
      },
      customAgents: [{ ...agent, hostToolsPolicy: "host_tools" }],
    }),
  )
  const config = new AgentConfigStore(home).load()
  expect(config.overrides.pi?.hostToolsPolicy).toBe("agent")
  expect(config.overrides.codex?.hostToolsPolicy).toBe("host")
  expect(config.customAgents[0]?.hostToolsPolicy).toBe("agent")
})
it("validates JSON before changing either file", () => {
  const path = join(home, "nested", "agent.json")
  const agents = [{ ...agent, nativeConfigPath: path }]
  const write = (value: string) => writeNativeConfig(agent.id, value, agents)
  expect(readNativeConfig(agent.id, agents).exists).toBe(false)
  expect(write("{}").backedUp).toBe(false)
  expect(write("[]").backedUp).toBe(true)
  for (const invalid of ["{", "null", "1"])
    expect(() => write(invalid)).toThrow(/JSON/)
  expect(readFileSync(`${path}.bak`, "utf8")).toBe("{}")
  expect(readNativeConfig(agent.id, agents).content).toBe("[]")
})
it("rejects unfinished TOML", () => {
  const agents = [{ ...agent, nativeConfigPath: join(home, "agent.toml") }]
  for (const value of ["[section", 'key = "unfinished', "key = [1"])
    expect(() => writeNativeConfig(agent.id, value, agents)).toThrow(/TOML/)
  writeNativeConfig(agent.id, '[section]\nkey = "value"', agents)
})
it("probes custom channels and applies overrides", async () => {
  const custom: AcpPreset = {
    ...agent,
    channels: [{ ...agent, kind: "binary" }],
  }
  const opts = { customPresets: [custom] }
  const overrides = {
    pi: { command: process.execPath },
    [agent.id]: { command: "", args: ["-v"] },
  }
  const probes = await probePresets(overrides, opts)
  expect(probes.find((p) => p.id === agent.id)).toMatchObject({
    isCustom: true,
    enabled: true,
    resolvedPath: process.execPath,
  })
  expect(await resolvePreset(agent.id, overrides, opts)).toMatchObject({
    command: process.execPath,
    args: ["-v"],
  })
  expect(await resolvePreset("pi", overrides)).toMatchObject({
    command: process.execPath,
    args: [],
  })
  await expect(resolvePreset("pi", { pi: { enabled: false } })).rejects.toThrow(
    /Disabled/,
  )
})
it("attaches environment overrides on ResolvedPreset without leaking them into argv", async () => {
  const { execFileSync } = await import("node:child_process")
  const preset = await resolvePreset("pi", {
    pi: {
      command: process.execPath,
      args: ["-p", "process.env.HEPH_AGENT_TEST_VAR"],
      env: { HEPH_AGENT_TEST_VAR: "test value" },
    },
  })
  expect(preset.command).toBe(process.execPath)
  expect(preset.env).toEqual({ HEPH_AGENT_TEST_VAR: "test value" })
  expect(
    execFileSync(preset.command, preset.args, {
      encoding: "utf8",
      env: { ...process.env, ...preset.env },
    }).trim(),
  ).toBe("test value")
  expect(process.env.HEPH_AGENT_TEST_VAR).toBeUndefined()
})
