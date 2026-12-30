import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createSandboxedHostContext,
  type HostContext,
  type RpcMethodSpec,
} from "@heph/kernel"
import type {
  AgentToolCallerContext,
  AgentToolSpec,
} from "@heph/plugin-sdk/host"
import { expect, it, vi } from "vitest"
import manifest from "../heph-plugin.json" with { type: "json" }
import skills from "./index.js"
import * as scanner from "./skills-scan.js"

it("lists user and thread skills through the RPC sandbox", async ({
  onTestFinished,
}) => {
  const home = mkdtempSync(join(tmpdir(), "skills-"))
  onTestFinished(() => {
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  })
  vi.stubEnv("HOME", home)
  const rootPath = join(home, "worktree")
  function install(root: string, name: string) {
    const dir = join(root, ".agents", "skills", name)
    mkdirSync(dir, { recursive: true })
    const path = join(dir, "SKILL.md")
    writeFileSync(
      path,
      `---\nname: "${name}"\ndescription: 'Demo: skill'\n---\n`,
    )
    return { name, path, description: "Demo: skill" }
  }
  const user = { ...install(home, "Local"), source: "user" }
  const shared = { ...install(home, "shared"), source: "user" }
  const override = { ...install(rootPath, "Shared"), source: "workspace" }
  const dispatch = vi.fn().mockResolvedValue({ rootPath })
  const register = vi.fn<(spec: RpcMethodSpec) => void>()
  const ctx = createSandboxedHostContext(
    {
      rpc: { register, dispatch },
      agentTools: { register: vi.fn() },
    } as unknown as HostContext,
    { pluginId: manifest.id, permissions: new Set(manifest.permissions) },
  )
  expect(ctx).not.toHaveProperty("store")
  await skills(ctx)
  const [spec] = register.mock.calls[0]
  expect(spec.method).toBe("skills.list")
  const list = (params?: unknown) =>
    spec.handler(spec.inputSchema?.parse(params))
  expect(() => list({ workspaceId: "" })).toThrow()
  expect(() => list({ threadId: "" })).toThrow()
  expect(await list()).toEqual([user, shared])
  expect(dispatch).not.toHaveBeenCalled()
  const params = { workspaceId: "w", threadId: "t" }
  expect(await list(params)).toEqual([user, override])
  expect(dispatch).toHaveBeenCalledWith("workspace.resolveRoot", params)
  dispatch.mockRejectedValueOnce(new Error("missing")).mockResolvedValueOnce([])
  expect(await list({ workspaceId: "w" })).toEqual([user, shared])
  dispatch.mockRejectedValueOnce({ code: "WORKSPACE_NOT_FOUND" })
  expect(await list(params)).toEqual([user, shared])
  dispatch
    .mockRejectedValueOnce(new Error("invalid thread"))
    .mockResolvedValueOnce([{ id: "w" }])
  await expect(list(params)).rejects.toThrow("invalid thread")
})

it("keeps the host independent of daemon and store", () => {
  for (const file of ["index.ts", "skills-scan.ts"]) {
    expect(readFileSync(new URL(file, import.meta.url), "utf8")).not.toMatch(
      /@heph\/(store|daemon)\b/,
    )
  }
})

it("scopes agent discovery and bounded reads to registered skills in the calling thread", async ({
  onTestFinished,
}) => {
  const home = mkdtempSync(join(tmpdir(), "skills-tools-"))
  onTestFinished(() => {
    vi.unstubAllEnvs()
    rmSync(home, { recursive: true, force: true })
  })
  vi.stubEnv("HOME", home)
  const project = join(home, "project")
  const other = join(home, "project-other")
  function install(root: string, folder: string, content: string) {
    const dir = join(root, ".agents", "skills", folder)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "SKILL.md"), content)
    return dir
  }
  const limit = 24 * 1024
  install(home, "Global", "g".repeat(limit))
  install(home, "Local", "shadowed")
  const header = "---\nname: Local\ndescription: Sample\n---\n"
  const prefix = header.padEnd(limit - 1, "x")
  install(project, "folder", `${prefix}界`)
  install(project, "invalid", "---\nname: ../bad\n---\n")
  const foreign = install(other, "Foreign", "private")
  symlinkSync(foreign, join(project, ".agents", "skills", "linked"), "junction")
  const dispatch = vi.fn().mockResolvedValue({ rootPath: project })
  const tools = new Map<string, AgentToolSpec>()
  await skills(
    createSandboxedHostContext(
      {
        rpc: { register: vi.fn(), dispatch },
        agentTools: {
          register(spec: AgentToolSpec) {
            tools.set(spec.name, spec)
          },
        },
      } as unknown as HostContext,
      { pluginId: manifest.id, permissions: new Set(manifest.permissions) },
    ),
  )
  const caller: AgentToolCallerContext = {
    workspaceId: "w",
    threadId: "t",
    channelId: "c",
    agentProfileId: "a",
    permissionPolicy: "readonly",
    isSubagent: true,
    signal: new AbortController().signal,
  }
  const list = tools.get("skills_list")
  const read = tools.get("skills_read")
  if (!list || !read) throw new Error("Missing agent tools")
  for (const tool of [list, read]) {
    expect(tool).toMatchObject({
      risk: "read",
      roleScope: "all",
      inputJsonSchema: { additionalProperties: false },
    })
    expect(() =>
      tool.parseInput?.({ name: "Local", workspaceId: "other" }),
    ).toThrow()
  }
  const global = { name: "Global", description: "", scope: "global" }
  const local = { name: "Local", description: "Sample", scope: "workspace" }
  expect(await list.handler({}, caller)).toEqual({
    _untrustedData: true,
    skills: [global, local],
  })
  expect(dispatch).toHaveBeenCalledWith("workspace.resolveRoot", {
    workspaceId: "w",
    threadId: "t",
  })
  await read.handler(
    { name: "Local" },
    { ...caller, threadWorkspaceId: "home" },
  )
  expect(dispatch).toHaveBeenLastCalledWith("workspace.resolveRoot", {
    workspaceId: "w",
    threadId: undefined,
  })
  const scan = vi.spyOn(scanner, "listInstalledSkills")
  const turn = { ...caller, turnId: "turn" }
  const fetch = (name: string) => read.handler({ name }, turn)
  expect(await fetch("local")).toEqual({
    _untrustedData: true,
    ...local,
    content: prefix,
    truncated: true,
  })
  expect(await fetch("Global")).toEqual({
    _untrustedData: true,
    ...global,
    content: "g".repeat(limit),
    truncated: false,
  })
  for (const invalid of ["Foreign", "linked", "folder"]) {
    await expect(fetch(invalid)).rejects.toThrow("Skill not found")
  }
  expect(scan).toHaveBeenCalledTimes(1)
  await read.handler({ name: "Global" }, { ...turn, workspaceId: "other" })
  await read.handler({ name: "Global" }, { ...turn, turnId: "next" })
  expect(scan).toHaveBeenCalledTimes(3)
  scan.mockRestore()
  const properties = read.inputJsonSchema.properties as {
    name: { type?: string; minLength?: number; pattern?: string }
  }
  expect(properties.name.type).toBe("string")
  expect(properties.name.minLength).toBe(1)
  expect(properties.name.pattern).toBeUndefined()
  for (const name of ["Local", " code-review ", "中文"]) {
    expect(read.parseInput?.({ name })).toEqual({ name: name.trim() })
  }
  for (const name of [
    "",
    " ",
    " . ",
    " .. ",
    ".",
    "..",
    "../bad",
    "..\\bad",
    foreign,
    "a/b",
    "a\0b",
  ]) {
    expect(() => read.parseInput?.({ name })).toThrow()
    await expect(fetch(name)).rejects.toThrow()
  }
  dispatch.mockRejectedValueOnce(new Error("invalid thread"))
  await expect(fetch("Local")).rejects.toThrow("invalid thread")
})
