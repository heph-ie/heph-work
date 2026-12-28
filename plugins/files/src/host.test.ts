import { execFileSync } from "node:child_process"
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { open } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { text } from "node:stream/consumers"
import type {
  HephHostContext,
  HttpRequest,
  RpcMethodSpec,
} from "@heph/plugin-sdk/host"
import { afterEach, expect, it, vi } from "vitest"
import register from "./host.js"
import { openRegularFile } from "./path-safety.js"

vi.mock(import("node:fs/promises"), async (importOriginal) => {
  const fs = await importOriginal()
  return { ...fs, open: vi.fn(fs.open) }
})

const scope = { workspaceId: "w", threadId: "t" }
const dirs: string[] = []
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

function fixture() {
  const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "files-host-")))
  dirs.push(dir)
  const rootPath = path.join(dir, "repo")
  mkdirSync(rootPath)
  for (const name of ["src", "node_modules"])
    mkdirSync(path.join(rootPath, name))
  for (const name of [
    "f10.ts",
    "f2.ts",
    "src/f.ts",
    ".DS_Store",
    "image.png",
    "doc.pdf",
  ])
    writeFileSync(path.join(rootPath, name), "hello")
  writeFileSync(path.join(dir, "private"), "secret")
  symlinkSync(dir, path.join(rootPath, "outside"), "dir")
  symlinkSync("f2.ts", path.join(rootPath, "link"))
  const methods = new Map<string, RpcMethodSpec>()
  const dispatch = vi.fn(async () => ({ rootPath }))
  type Route = Parameters<HephHostContext["http"]["register"]>[0]
  let route: Route
  register({
    rpc: {
      dispatch,
      register: (spec: RpcMethodSpec) => methods.set(spec.method, spec),
    },
    http: {
      register: (spec: Route) => {
        route = spec
      },
    },
  } as unknown as HephHostContext)
  function get(file: string) {
    if (route.kind === "ws") throw new Error("Unexpected WS")
    expect(route).toMatchObject({ method: "GET", path: "/api/workspace-file" })
    return route.handler({
      url: `${route.path}?${new URLSearchParams({ ...scope, path: file })}`,
    } as HttpRequest)
  }
  async function call(name: string, extra = {}) {
    const spec = methods.get(`workspace.${name}`)
    if (!spec) throw new Error(name)
    return spec.handler({ ...scope, ...extra })
  }
  return { rootPath, get, call, dispatch }
}

it("lists directories first in natural order and ranks bounded search results", async () => {
  const { call, dispatch } = fixture()
  expect(await call("listDir")).toEqual(
    ["src", "doc.pdf", "f2.ts", "f10.ts", "image.png"].map((name) => ({
      name,
      path: name,
      kind: name === "src" ? "dir" : "file",
    })),
  )
  expect(await call("listFiles", { query: "f.ts", limit: 1 })).toEqual([
    { path: "src/f.ts", name: "f.ts" },
  ])
  expect(dispatch).toHaveBeenCalledWith("workspace.resolveRoot", scope)
})

it("uses git exclusions and filters indexed symlinks", async () => {
  const { call, rootPath } = fixture()
  execFileSync("git", ["init", "-q"], { cwd: rootPath })
  writeFileSync(path.join(rootPath, ".gitignore"), "f10.ts\n")
  execFileSync("git", ["add", "link"], { cwd: rootPath })
  expect(await call("listFiles", { query: "f10" })).toEqual([])
  expect(await call("listFiles", { query: "link" })).toEqual([])
  expect(await call("listFiles", { query: "f2" })).toHaveLength(1)
})

it("quick opens scoped files by exact name, prefix, substring, fuzzy name then path", async () => {
  const { call, rootPath, dispatch } = fixture()
  execFileSync("git", ["init", "-q"], { cwd: rootPath })
  mkdirSync(path.join(rootPath, "abc"))
  for (const file of ["src/abc", "abc.ts", "myABC.ts", "a_b_c", "abc/index.ts"])
    writeFileSync(path.join(rootPath, file), "")
  execFileSync("git", ["add", "abc.ts"], { cwd: rootPath })
  expect(await call("searchFiles", { query: "ABC" })).toEqual([
    { path: "src/abc", name: "abc", dir: "src" },
    { path: "abc.ts", name: "abc.ts", dir: "" },
    { path: "myABC.ts", name: "myABC.ts", dir: "" },
    { path: "a_b_c", name: "a_b_c", dir: "" },
    { path: "abc/index.ts", name: "index.ts", dir: "abc" },
  ])
  expect(dispatch).toHaveBeenCalledWith("workspace.resolveRoot", scope)
  expect(await call("searchFiles", { query: "src abc", limit: 1 })).toEqual([
    { path: "src/abc", name: "abc", dir: "src" },
  ])
})

it.each([true, false])(
  "respects nested ignores and excludes dependency trees and links (Git %s)",
  async (git) => {
    const { call, rootPath } = fixture()
    if (git) execFileSync("git", ["init", "-q"], { cwd: rootPath })
    writeFileSync(path.join(rootPath, ".gitignore"), "private*\n")
    writeFileSync(path.join(rootPath, "src/.gitignore"), "*.env\n")
    for (const file of [
      "private-hit",
      "src/hit.env",
      "node_modules/hit",
      "src/hit.ts",
    ])
      writeFileSync(path.join(rootPath, file), "")
    symlinkSync("f2.ts", path.join(rootPath, "hit-link"))
    if (git) writeFileSync(path.join(rootPath, ".git/hit"), "")
    expect(await call("searchFiles", { query: "hit" })).toEqual([
      { path: "src/hit.ts", name: "hit.ts", dir: "src" },
    ])
  },
)

it("caps quick open even for an empty query or an oversized limit", async () => {
  const { call, rootPath } = fixture()
  for (let i = 0; i < 60; i++) writeFileSync(path.join(rootPath, String(i)), "")
  expect(await call("searchFiles", { limit: 999 })).toHaveLength(50)
  expect(await call("searchFiles")).toHaveLength(50)
})

it("reads text, images and binary files with scoped preview URLs", async () => {
  const { call } = fixture()
  expect(await call("readFile", { path: "f2.ts" })).toMatchObject({
    kind: "text",
    language: "typescript",
    content: "hello",
    truncated: false,
  })
  expect(await call("readFile", { path: "image.png" })).toMatchObject({
    kind: "image",
    mimeType: "image/png",
  })
  expect(await call("readFile", { path: "doc.pdf" })).toMatchObject({
    kind: "binary",
    previewUrl: "/api/workspace-file?workspaceId=w&path=doc.pdf&threadId=t",
  })
})

it("delegates range streaming to the daemon with an open handle", async () => {
  const { rootPath, get } = fixture()
  const response = await get("doc.pdf")
  const file = response.fileHandle
  if (!file) throw new Error("Expected file handle")
  try {
    expect(response).toEqual({
      status: 200,
      fileHandle: file,
      headers: {
        "content-type": "application/pdf",
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    })
    const target = path.join(rootPath, "doc.pdf")
    renameSync(target, `${target}.old`)
    writeFileSync(target, "replacement")
    expect(await text(file.createReadStream())).toBe("hello")
  } finally {
    await file.close()
  }
  expect(await get("")).toEqual({ status: 400 })
  expect(await get("missing")).toEqual({ status: 404 })
})
it("rejects traversal, symlinks and non-regular files", async () => {
  const { call, get } = fixture()
  await expect(call("listDir", { path: "outside" })).rejects.toThrow()
  for (const file of ["../private", "outside/private", "link", "src"]) {
    await expect(call("readFile", { path: file })).rejects.toThrow()
    expect(await get(file)).toEqual({ status: 403 })
  }
})

it("rejects absolute paths even inside the workspace", async () => {
  const { rootPath, get, call } = fixture()
  const file = path.join(rootPath, "src/f.ts")
  await expect(call("listDir", { path: path.dirname(file) })).rejects.toThrow()
  await expect(call("readFile", { path: file })).rejects.toThrow()
  expect(await get(file)).toEqual({ status: 403 })
})

it("rejects a different inode at the verified path during open", async () => {
  const { rootPath } = fixture()
  const file = await open(path.join(rootPath, "f2.ts"))
  vi.mocked(open).mockResolvedValueOnce(file)
  const pending = openRegularFile(rootPath, "f2.ts")
  renameSync(path.join(rootPath, "f10.ts"), path.join(rootPath, "f2.ts"))
  await expect(pending).rejects.toMatchObject({ code: "EACCES" })
  expect(file.fd).toBe(-1)
})

it("rejects an intermediate symlink swap even with the same inode", async () => {
  const { rootPath } = fixture()
  const source = path.join(rootPath, "src")
  const moved = path.join(rootPath, "../moved")
  const file = await open(path.join(source, "f.ts"))
  vi.mocked(open).mockResolvedValueOnce(file)
  const pending = openRegularFile(rootPath, "src/f.ts")
  renameSync(source, moved)
  symlinkSync(moved, source, "dir")
  await expect(pending).rejects.toMatchObject({ code: "EACCES" })
  expect(file.fd).toBe(-1)
})

it("closes a descriptor that differs from the expected inode", async () => {
  const { rootPath } = fixture()
  const file = await open(path.join(rootPath, "f10.ts"))
  vi.mocked(open).mockResolvedValueOnce(file)
  await expect(openRegularFile(rootPath, "f2.ts")).rejects.toMatchObject({
    code: "EACCES",
  })
  expect(file.fd).toBe(-1)
})

it("does not expose ignored files when the Git index is corrupt", async () => {
  const { call, rootPath } = fixture()
  execFileSync("git", ["init", "-q"], { cwd: rootPath })
  writeFileSync(path.join(rootPath, ".gitignore"), "f10.ts\n")
  writeFileSync(path.join(rootPath, ".git/index"), "broken")
  await expect(call("searchFiles", { query: "f10" })).rejects.toThrow(
    "git ls-files failed",
  )
  await expect(call("listFiles", { query: "f10" })).rejects.toThrow(
    "git ls-files failed",
  )
})

it("rejects a swapped directory even if the symlink stays inside the root", async () => {
  const { rootPath } = fixture()
  const source = path.join(rootPath, "src")
  const moved = path.join(rootPath, "moved")
  const file = await open(path.join(source, "f.ts"))
  vi.mocked(open).mockResolvedValueOnce(file)
  const pending = openRegularFile(rootPath, "src/f.ts")
  renameSync(source, moved)
  symlinkSync(moved, source, "dir")
  try {
    await expect(pending).rejects.toMatchObject({ code: "EACCES" })
    expect(file.fd).toBe(-1)
  } finally {
    await file.close()
  }
})

it("fails closed when a damaged .git directory prevents discovery", async () => {
  const { call, rootPath } = fixture()
  mkdirSync(path.join(rootPath, ".git"))
  writeFileSync(path.join(rootPath, ".gitignore"), "f10.ts\n")
  await expect(call("searchFiles", { query: "f10" })).rejects.toThrow(
    "git ls-files failed",
  )
  await expect(call("listFiles", { query: "f10" })).rejects.toThrow(
    "git ls-files failed",
  )
})
