import path from "node:path"
import {
  defineHostPlugin,
  type HephHostContext,
  type HttpRouteResponse,
} from "@heph/plugin-sdk/host"
import type { WorkspaceFileContent } from "@heph/protocol"
import { z } from "zod"
import { listWorkspaceDir, listWorkspaceFiles } from "./fs-walk.js"
import { openRegularFile } from "./path-safety.js"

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

const scopeSchema = z.object({
  workspaceId: z.string().min(1),
  threadId: z.string().min(1).optional(),
})
const fileSchema = scopeSchema.extend({
  path: z
    .string()
    .min(1)
    .refine((value) => !value.includes("\0")),
})
const directorySchema = scopeSchema.extend({ path: z.string().optional() })
const quickOpenSchema = scopeSchema.extend({
  query: z.string().max(1024).optional(),
  limit: z.number().int().positive().optional(),
})
const searchSchema = scopeSchema.extend({
  query: z.string().optional(),
  limit: z.number().int().min(1).max(100).optional(),
})

async function readWorkspaceFile(
  root: string,
  scope: z.infer<typeof fileSchema>,
): Promise<WorkspaceFileContent> {
  const relPath = path
    .relative(root, path.resolve(root, scope.path))
    .split(path.sep)
    .join("/")
  const { file, size } = await openRegularFile(root, scope.path)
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
    const binary: WorkspaceFileContent = {
      ...meta,
      kind: "binary",
      mimeType,
      previewUrl,
    }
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
      previewUrl,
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

export default defineHostPlugin((ctx: HephHostContext) => {
  async function resolveRoot({
    workspaceId,
    threadId,
  }: z.infer<typeof scopeSchema>) {
    const result = await ctx.rpc.dispatch("workspace.resolveRoot", {
      workspaceId,
      threadId,
    })
    return z
      .object({ rootPath: z.string().refine(path.isAbsolute) })
      .parse(result).rootPath
  }
  ctx.rpc.register({
    method: "workspace.listDir",
    handler: async (raw) => {
      const input = directorySchema.parse(raw)
      return listWorkspaceDir(await resolveRoot(input), input.path)
    },
  })
  ctx.rpc.register({
    method: "workspace.listFiles",
    handler: async (raw) => {
      const input = searchSchema.parse(raw)
      return listWorkspaceFiles(
        await resolveRoot(input),
        input.query,
        input.limit,
      )
    },
  })
  ctx.rpc.register({
    method: "workspace.searchFiles",
    handler: async (raw) => {
      const input = quickOpenSchema.parse(raw)
      const files = await listWorkspaceFiles(
        await resolveRoot(input),
        input.query,
        Math.min(input.limit ?? 50, 50),
        "fuzzy",
      )
      return files.map((file) => ({
        ...file,
        dir: path.posix.parse(file.path).dir,
      }))
    },
  })
  ctx.rpc.register({
    method: "workspace.readFile",
    handler: async (raw) => {
      const input = fileSchema.parse(raw)
      return readWorkspaceFile(await resolveRoot(input), input)
    },
  })
  ctx.http.register({
    method: "GET",
    path: "/api/workspace-file",
    handler: async (req): Promise<HttpRouteResponse> => {
      const query = new URL(req.url ?? "/", "http://localhost").searchParams
      const input = fileSchema.safeParse(Object.fromEntries(query))
      if (!input.success) return { status: 400 }
      const root = await resolveRoot(input.data).catch(() => null)
      if (!root) return { status: 404 }
      try {
        const ext = path.extname(input.data.path).toLowerCase()
        const headers: Record<string, string> = {
          "content-type":
            images[ext] ?? binaries[ext] ?? "application/octet-stream",
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
        }
        if (ext === ".svg")
          headers["content-security-policy"] = "default-src 'none'; sandbox"
        const { file } = await openRegularFile(root, input.data.path)
        return { status: 200, headers, fileHandle: file }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        return { status: code === "ENOENT" || code === "ENOTDIR" ? 404 : 403 }
      }
    },
  })
})
