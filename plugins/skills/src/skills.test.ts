import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  createSandboxedHostContext,
  type HostContext,
  type RpcMethodSpec,
} from "@heph/kernel"
import { expect, it, vi } from "vitest"
import manifest from "../heph-plugin.json" with { type: "json" }
import skills from "./index.js"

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
    { rpc: { register, dispatch } } as unknown as HostContext,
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
