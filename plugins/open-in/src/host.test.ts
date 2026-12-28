import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { HephHostContext, RpcMethodSpec } from "@heph/plugin-sdk/host"
import { afterEach, expect, it, vi } from "vitest"
import { createOpenIn } from "./host.js"

const temporary: string[] = []
afterEach(() => {
  for (const dir of temporary.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const temp = realpathSync(mkdtempSync(join(tmpdir(), "open-in-")))
  temporary.push(temp)
  const rootPath = join(temp, "project")
  mkdirSync(rootPath)
  writeFileSync(join(rootPath, "file.txt"), "test")
  const launch = vi.fn(async () => {})
  const dispatch = vi.fn(async () => ({ rootPath }))
  const methods: Record<string, RpcMethodSpec["handler"]> = {}
  createOpenIn(launch)({
    rpc: {
      dispatch,
      register({ method, handler }: RpcMethodSpec) {
        methods[method] = handler
      },
    },
  } as unknown as HephHostContext)
  const open = (params: Record<string, unknown>) =>
    methods["workspace.openIn"]({
      workspaceId: "w",
      threadId: "t",
      app: "finder",
      ...params,
    })
  return { launch, dispatch, methods, rootPath, open, temp }
}

it("lists supported apps and launches the resolved thread root or file", async () => {
  const { methods, open, dispatch, launch, rootPath } = fixture()
  const presets = [
    ["finder", expect.stringMatching(/^(Finder|Explorer|Files)$/)],
    ["terminal", "Terminal"],
    ["zed", "Zed"],
    ["vscode", "VS Code"],
    ["cursor", "Cursor"],
  ] as const
  expect(await methods["workspace.listExternalApps"]({})).toEqual(
    presets.map(([id, label]) => ({
      id,
      label,
      available: expect.any(Boolean),
    })),
  )
  await expect(open({})).resolves.toEqual({ ok: true })
  expect(dispatch).toHaveBeenCalledWith("workspace.resolveRoot", {
    workspaceId: "w",
    threadId: "t",
  })
  expect(launch).toHaveBeenCalledWith("finder", rootPath)
  for (const [app] of presets) {
    await open({ app, path: "file.txt" })
    expect(launch).toHaveBeenLastCalledWith(app, join(rootPath, "file.txt"))
  }
})

it("rejects unknown app ids, traversal, absolute and escaping symlink paths", async () => {
  const { open, launch, temp, rootPath } = fixture()
  symlinkSync(temp, join(rootPath, "escape"), "junction")
  await expect(open({ app: "sh" })).rejects.toThrow()
  for (const path of ["../", temp, "escape"])
    await expect(open({ path })).rejects.toThrow()
  expect(launch).not.toHaveBeenCalled()
})

it("rejects a null byte with a stable path error", async () => {
  const { open, launch } = fixture()
  await expect(open({ path: "file.txt\0" })).rejects.toMatchObject({
    code: "EACCES",
  })
  expect(launch).not.toHaveBeenCalled()
})
