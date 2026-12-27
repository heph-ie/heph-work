import { constants, realpathSync, statSync } from "node:fs"
import { open } from "node:fs/promises"
import type { ServerResponse } from "node:http"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import type { HephStore } from "@heph/store"

const images: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
}
const binaries: Record<string, string> = {
  ".pdf": "application/pdf",
  ".zip": "application/zip",
  ".wasm": "application/wasm",
  ".dmg": "application/x-apple-diskimage",
}
const languages: Record<string, string> = {
  ".ts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".jsx": "jsx",
  ".py": "python",
  ".md": "markdown",
  ".rs": "rust",
  ".go": "go",
  ".sh": "shell",
  ".yml": "yaml",
}
const maxText = 512 * 1024

function inside(root: string, target: string, allowRoot: boolean) {
  const rel = path.relative(root, target)
  if (
    (!allowRoot && !rel) ||
    path.isAbsolute(rel) ||
    rel.split(path.sep)[0] === ".."
  )
    throw new Error("Path outside root")
}

export function containedPath(root: string, input: string, allowRoot = false) {
  if (!input || input.split(/[\\/]/).includes(".."))
    throw new Error("Invalid path")
  const target = path.resolve(root, input)
  inside(root, target, allowRoot)
  const real = realpathSync(target)
  inside(realpathSync(root), real, allowRoot)
  return real
}

export function workspaceTarget(
  store: HephStore,
  id: string,
  input: string,
  allowRoot = false,
) {
  const workspace = store.workspaces.get(id)
  if (!workspace) throw new Error("Workspace not found")
  const root = workspace.rootPath
  const target = containedPath(root, input, allowRoot)
  return {
    target,
    relPath: path
      .relative(root, path.resolve(root, input))
      .split(path.sep)
      .join("/"),
  }
}

export async function openRegularFile(target: string) {
  const expected = statSync(target)
  if (!expected.isFile()) throw new Error("Expected regular file")
  const file = await open(
    target,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  )
  try {
    const actual = await file.stat()
    if (
      !actual.isFile() ||
      actual.dev !== expected.dev ||
      actual.ino !== expected.ino
    )
      throw new Error("File changed")
    return { file, size: actual.size, mtimeMs: actual.mtimeMs }
  } catch (error) {
    await file.close()
    throw error
  }
}

export async function readWorkspaceFile(
  store: HephStore,
  workspaceId: string,
  input: string,
) {
  const { target, relPath } = workspaceTarget(store, workspaceId, input)
  const { file, size } = await openRegularFile(target)
  try {
    const ext = path.extname(relPath).toLowerCase()
    const meta = { path: relPath, size }
    const mimeType = images[ext] ?? binaries[ext] ?? "application/octet-stream"
    const previewUrl =
      "/api/workspace-file?" +
      new URLSearchParams({ workspaceId, path: relPath })
    if (images[ext]) return { ...meta, kind: "image", mimeType, previewUrl }
    const binary = { ...meta, kind: "binary", mimeType, previewUrl }
    if (binaries[ext]) return binary
    const data = Buffer.alloc(Math.min(size, maxText))
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await file.read(
        data,
        offset,
        data.length - offset,
        offset,
      )
      if (!bytesRead) break
      offset += bytesRead
    }
    if (data.subarray(0, Math.min(offset, 8192)).includes(0)) return binary
    const truncated = size > maxText
    return {
      ...meta,
      kind: "text",
      language: languages[ext] || ext.slice(1) || "plaintext",
      content: new TextDecoder().decode(data.subarray(0, offset), {
        stream: truncated,
      }),
      truncated,
    }
  } finally {
    await file.close()
  }
}

export async function serveWorkspaceFile(
  store: HephStore,
  res: ServerResponse,
  query: URLSearchParams,
) {
  const { target, relPath } = workspaceTarget(
    store,
    query.get("workspaceId") ?? "",
    query.get("path") ?? "",
  )
  const ext = path.extname(relPath).toLowerCase()
  const { file } = await openRegularFile(target)
  try {
    res.setHeader(
      "content-type",
      images[ext] ??
        (ext === ".pdf" ? "application/pdf" : "application/octet-stream"),
    )
    res.setHeader("x-content-type-options", "nosniff")
    res.setHeader("cache-control", "private, no-store")
    if (ext === ".svg")
      res.setHeader("content-security-policy", "default-src 'none'; sandbox")
    await pipeline(file.createReadStream(), res)
  } finally {
    await file.close()
  }
}
