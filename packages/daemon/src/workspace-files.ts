import {
  constants,
  type Dirent,
  realpathSync,
  type Stats,
  statSync,
} from "node:fs"
import { open, readdir, stat } from "node:fs/promises"
import type { ServerResponse } from "node:http"
import path from "node:path"
import { pipeline } from "node:stream/promises"
import type { HephStore } from "@heph/store"
import { IGNORED_DIRS } from "./fs-browse.js"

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

export function resolveWorkspaceRoot(
  store: HephStore,
  workspaceId: string,
  threadId?: string,
) {
  const workspace = store.workspaces.get(workspaceId)
  if (!workspace) throw new Error(`workspace ${workspaceId} not found`)
  if (!threadId) return workspace.rootPath
  const thread = store.threads.get(threadId)
  if (!thread || thread.workspaceId !== workspaceId) {
    throw new Error(`thread ${threadId} not found in workspace ${workspaceId}`)
  }
  const worktree = thread.worktreeId && store.worktrees.get(thread.worktreeId)
  if (
    worktree &&
    worktree.status === "active" &&
    worktree.workspaceId === workspaceId
  ) {
    return worktree.path
  }
  return thread.repoPath || workspace.rootPath
}

export async function listWorkspaceDir(rootDir: string, relPath?: string) {
  const input = relPath?.trim() ? relPath : "."
  const targetDir = containedPath(rootDir, input, true)
  // Preserve the visible path when navigating through an in-root symlink.
  const parent = path.relative(rootDir, path.resolve(rootDir, input))
  const entries = await readdir(targetDir, { withFileTypes: true })
  const result: Array<{ name: string; path: string; kind: "dir" | "file" }> = []
  for (const entry of entries) {
    const { name } = entry
    if (name === ".git" || name === ".DS_Store" || name === "Thumbs.db")
      continue
    const child = path.join(parent, name)
    let info: Dirent | Stats = entry
    if (entry.isSymbolicLink()) {
      try {
        info = await stat(containedPath(rootDir, child))
      } catch {
        continue
      }
    }
    if (info.isDirectory() ? IGNORED_DIRS.has(name) : !info.isFile()) continue
    result.push({
      name,
      path: child.split(path.sep).join("/"),
      kind: info.isDirectory() ? "dir" : "file",
    })
  }
  const collator = new Intl.Collator(undefined, {
    sensitivity: "base",
    numeric: true,
  })
  return result.sort((a, b) =>
    a.kind === b.kind
      ? collator.compare(a.name, b.name)
      : a.kind === "dir"
        ? -1
        : 1,
  )
}

interface WorkspaceScope {
  workspaceId: string
  threadId?: string
}

export function workspaceTarget(
  store: HephStore,
  { workspaceId, threadId }: WorkspaceScope,
  input: string,
  allowRoot = false,
) {
  const root = resolveWorkspaceRoot(store, workspaceId, threadId)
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
  scope: WorkspaceScope,
  input: string,
) {
  const { target, relPath } = workspaceTarget(store, scope, input)
  const { file, size } = await openRegularFile(target)
  try {
    const ext = path.extname(relPath).toLowerCase()
    const meta = { path: relPath, size }
    const mimeType = images[ext] ?? binaries[ext] ?? "application/octet-stream"
    const query = new URLSearchParams({
      workspaceId: scope.workspaceId,
      path: relPath,
    })
    if (scope.threadId) query.set("threadId", scope.threadId)
    const previewUrl = `/api/workspace-file?${query}`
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
    {
      workspaceId: query.get("workspaceId") ?? "",
      threadId: query.get("threadId") ?? undefined,
    },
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
