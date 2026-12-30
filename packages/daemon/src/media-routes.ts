import { randomBytes } from "node:crypto"
import { constants } from "node:fs"
import { open, rm } from "node:fs/promises"
import type { IncomingMessage, ServerResponse } from "node:http"
import path from "node:path"
import { Readable } from "node:stream"
import { pipeline } from "node:stream/promises"
import { fileURLToPath, pathToFileURL } from "node:url"
import { MIMEType } from "node:util"
import type { HostContext, HttpRouteResponse } from "@heph/kernel"
import { readVerifiedRegularFile, writeFileAtomic } from "@heph/node-kit/fs"
import type { HephStore } from "@heph/store"
import mime from "mime-types"
import parseRange from "range-parser"
import {
  AVATAR_MAX_BYTES,
  AVATAR_SECURITY_HEADERS,
  AvatarError,
  loadAvatar,
  normalizeMimeType,
  saveAvatar,
} from "./avatars.js"
import { PayloadTooLargeError, readBody, sendJson } from "./http-io.js"

const DEFAULT_ATTACHMENT_LIMIT = 25 * 1024 * 1024
const MULTIPART_OVERHEAD_LIMIT = 64 * 1024
const rasterTypes = new Map<string, string | false>(
  ["png", "jpg", "jpeg", "webp", "gif", "avif"].map(
    (ext) => [`.${ext}`, mime.lookup(ext)] as const,
  ),
)

export function localPath(uri: string) {
  try {
    const file = uri.startsWith("file://") ? fileURLToPath(uri) : uri
    if (path.isAbsolute(file) && !file.includes("\0")) return file
  } catch {
    return undefined
  }
}

function artifactType(file: string, metadata: unknown) {
  const ext = path.extname(file).toLowerCase()
  if (ext === ".svg") return "image/svg+xml"
  const raster = rasterTypes.get(ext)
  if (raster) return raster
  if (metadata && typeof metadata === "object" && "mimeType" in metadata) {
    for (const type of rasterTypes.values()) {
      if (type && metadata.mimeType === type) return type
    }
  }
  return "application/octet-stream"
}

function byteRange(header: string, size: number) {
  if (!/^bytes=\d*-\d*$/i.test(header)) return
  // range-parser rejects oversized suffixes. HTTP serves the full file.
  const ranges = parseRange(
    size,
    header[6] === "-" && Number(header.slice(7)) > size ? "bytes=0-" : header,
  )
  if (Array.isArray(ranges) && ranges.length === 1) return ranges[0]
}

export async function sendPluginResponse(
  req: IncomingMessage,
  res: ServerResponse,
  response: HttpRouteResponse,
) {
  const { status, headers, body, stream, filePath } = response
  let file = response.fileHandle
  if (!file) {
    if (filePath === undefined) {
      res.writeHead(status, headers)
      if (stream) {
        const source =
          stream instanceof Readable ? stream : Readable.from(stream)
        await pipeline(source, res)
      } else {
        res.end(body)
      }
      return
    }

    try {
      file = await open(
        filePath,
        constants.O_RDONLY |
          (constants.O_NOFOLLOW ?? 0) |
          (constants.O_NONBLOCK ?? 0),
      )
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code === "ELOOP") return sendJson(res, 403, { error: "forbidden" })
      if (code === "ENOENT" || code === "ENOTDIR")
        return sendJson(res, 404, { error: "file not found" })
      throw error
    }
  }
  try {
    const info = await file.stat()
    if (!info.isFile()) return sendJson(res, 404, { error: "not a file" })
    const { size } = info
    for (const [name, value] of Object.entries(headers ?? {})) {
      res.setHeader(name, value)
    }
    res.setHeader("Accept-Ranges", "bytes")
    const header =
      status === 200 && req.method === "GET" ? req.headers.range : undefined
    const range = header === undefined ? undefined : byteRange(header, size)
    if (header !== undefined && !range) {
      res.setHeader("Content-Range", `bytes */${size}`)
      res.setHeader("Content-Length", 0)
      res.writeHead(416)
      res.end()
      return
    }
    const source =
      size === 0 || req.method === "HEAD"
        ? undefined
        : file.createReadStream(range ?? { start: 0, end: size - 1 })
    if (range) {
      res.setHeader(
        "Content-Range",
        `bytes ${range.start}-${range.end}/${size}`,
      )
    }
    res.setHeader("Content-Length", range ? range.end - range.start + 1 : size)
    res.statusCode = range ? 206 : status
    if (!source) {
      res.end()
      return
    }
    await pipeline(source, res)
  } finally {
    await file.close()
  }
}

async function serveMedia(
  res: ServerResponse,
  file: string,
  type: string,
  limit: number,
  maxAge: number,
) {
  let data: Buffer
  try {
    data = await readVerifiedRegularFile(
      path.dirname(file),
      path.basename(file),
      limit,
      "attachment_file",
    )
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EFBIG")
      return sendJson(res, 413, { error: "file too large" })
    return sendJson(res, 404, { error: "file not found" })
  }
  if (type === "image/svg+xml")
    res.setHeader("content-security-policy", "sandbox")
  if (type === "application/octet-stream")
    res.setHeader("content-disposition", "attachment")
  res.writeHead(200, {
    "content-type": type,
    "content-length": data.length,
    "x-content-type-options": "nosniff",
    "cache-control": `private, max-age=${maxAge}`,
  })
  res.end(data)
}

const AVATAR_PATH_PREFIX = "/api/avatars/"

// Undici scans for the delimiter anywhere in the payload. If a token
// occurs inside binary data, give only the delimiter lines a fresh name.
function multipartResponse(body: Buffer, contentType: string) {
  const type = new MIMEType(contentType)
  const boundary = type.params.get("boundary")
  if (!boundary || /[\r\n]/.test(boundary))
    throw new TypeError("Invalid boundary")
  const token = Buffer.from(`--${boundary}`)
  const positions: number[] = []
  let collision = false
  for (
    let i = body.indexOf(token);
    i >= 0;
    i = body.indexOf(token, i + token.length)
  ) {
    const end = i + token.length
    if (
      (i === 0 || (body[i - 2] === 13 && body[i - 1] === 10)) &&
      ((body[end] === 13 && body[end + 1] === 10) ||
        (body[end] === 45 && body[end + 1] === 45))
    )
      positions.push(i)
    else collision = true
  }
  if (collision) {
    const next = randomBytes(24).toString("hex")
    type.params.set("boundary", next)
    const replacement = Buffer.from(`--${next}`)
    const chunks: Buffer[] = []
    let start = 0
    for (const i of positions) {
      chunks.push(body.subarray(start, i), replacement)
      start = i + token.length
    }
    body = Buffer.concat([...chunks, body.subarray(start)])
    contentType = type.toString()
  }
  return new Response(new Uint8Array(body), {
    headers: { "content-type": contentType },
  })
}

async function uploadForm(body: Buffer, contentType: string) {
  try {
    const form = await multipartResponse(body, contentType).formData()
    const fields: Record<string, string> = Object.create(null)
    let file: File | undefined
    form.forEach((value, key) => {
      if (typeof value === "string") fields[key] = value
      else file = value
    })
    if (file)
      return {
        fields,
        filename: file.name || null,
        contentType: file.type,
        data: Buffer.from(await file.arrayBuffer()),
      }
  } catch {
    return undefined
  }
}

function safeExtension(filename: string | null): string {
  if (filename === null) {
    return ".bin"
  }
  const ext = path.extname(filename).toLowerCase()
  return /^[.a-z0-9]{1,13}$/.test(ext) ? ext : ".bin"
}

export function createMediaRoutes(
  ctx: HostContext,
  store: HephStore,
  opts: { homeDir: string; attachmentSizeLimit?: number },
) {
  const attachmentLimit = opts.attachmentSizeLimit ?? DEFAULT_ATTACHMENT_LIMIT

  return function handleMedia(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> | undefined {
    if (req.method === "POST") {
      if (url.pathname === "/api/attachments")
        return handleAttachment(req, res, url)
      if (url.pathname === "/api/avatars") return handleAvatarUpload(req, res)
    }
    if (req.method !== "GET") return
    if (url.pathname.startsWith(AVATAR_PATH_PREFIX))
      return handleAvatarGet(res, url)
    const match = /^\/api\/artifacts\/([^/]+)\/content$/.exec(url.pathname)
    if (match) return handleArtifact(res, match[1])
    if (url.pathname === "/api/local-image") return handleLocalImage(res, url)
  }

  async function handleArtifact(res: ServerResponse, rawId: string) {
    let id: string
    try {
      id = decodeURIComponent(rawId)
    } catch {
      return sendJson(res, 400, { error: "invalid artifact id" })
    }
    const artifact = store.artifacts.get(id)
    if (!artifact) return sendJson(res, 404, { error: "artifact not found" })
    const file = localPath(artifact.uri)
    if (!file)
      return sendJson(res, 404, { error: "artifact has no local file" })
    return serveMedia(
      res,
      file,
      artifactType(file, artifact.metadata),
      attachmentLimit,
      3600,
    )
  }

  async function handleLocalImage(res: ServerResponse, url: URL) {
    const rawPath = url.searchParams.get("path")?.trim()
    const file = rawPath && !rawPath.includes("\0") && localPath(rawPath)
    if (!file) return sendJson(res, 400, { error: "invalid image path" })
    const type = rasterTypes.get(path.extname(file).toLowerCase())
    if (!type) return sendJson(res, 403, { error: "unsupported image type" })
    return serveMedia(res, file, type, attachmentLimit, 300)
  }
  async function handleAttachment(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<void> {
    const contentType = req.headers["content-type"] ?? ""
    let body: Buffer
    try {
      body = await readBody(req, attachmentLimit)
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: error.message })
        return
      }
      throw error
    }
    let filename: string | null = null
    let mimeType = normalizeMimeType(contentType)
    let data = body
    const fields: Record<string, string> = Object.create(null)
    for (const key of ["workspaceId", "threadId", "kind", "label"]) {
      const value = url.searchParams.get(key)
      if (value !== null) {
        fields[key] = value
      }
    }
    if (contentType.toLowerCase().startsWith("multipart/form-data")) {
      const parsed = await uploadForm(body, contentType)
      if (!parsed)
        return sendJson(res, 400, { error: "invalid multipart upload" })
      Object.assign(fields, parsed.fields)
      filename = parsed.filename
      mimeType = normalizeMimeType(parsed.contentType)
      data = parsed.data
    }
    for (const key of ["workspaceId", "threadId", "kind", "label"]) {
      if (!fields[key]) {
        sendJson(res, 400, { error: `missing "${key}"` })
        return
      }
    }
    const dir = path.join(opts.homeDir, "attachments")
    const name = `${randomBytes(16).toString("hex")}${safeExtension(filename)}`
    const filePath = path.join(dir, name)
    await writeFileAtomic(filePath, data)
    let artifact: ReturnType<typeof ctx.artifacts.attach>
    try {
      artifact = ctx.artifacts.attach({
        workspaceId: fields.workspaceId,
        threadId: fields.threadId,
        kind: fields.kind,
        label: fields.label,
        uri: pathToFileURL(filePath).href,
        metadata: {
          size: data.length,
          filename,
          ...(fields.kind === "image" && mimeType?.startsWith("image/")
            ? { mimeType }
            : {}),
        },
      })
    } catch (error) {
      await rm(filePath, { force: true })
      throw error
    }
    sendJson(res, 201, artifact)
  }

  async function handleAvatarUpload(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    const rawContentType = req.headers["content-type"] ?? ""
    const isMultipart = rawContentType
      .toLowerCase()
      .startsWith("multipart/form-data")
    const readLimit = isMultipart
      ? AVATAR_MAX_BYTES + MULTIPART_OVERHEAD_LIMIT
      : AVATAR_MAX_BYTES
    let body: Buffer
    try {
      body = await readBody(req, readLimit)
    } catch (error) {
      if (error instanceof PayloadTooLargeError) {
        sendJson(res, 413, { error: error.message })
        return
      }
      throw error
    }
    let mimeType: string | null
    let data: Buffer
    if (isMultipart) {
      const parsed = await uploadForm(body, rawContentType)
      if (!parsed) return sendJson(res, 400, { error: "missing avatar file" })
      mimeType = normalizeMimeType(parsed.contentType)
      data = parsed.data
    } else {
      mimeType = normalizeMimeType(rawContentType)
      data = body
    }
    try {
      const stored = await saveAvatar(opts.homeDir, mimeType, data)
      sendJson(res, 201, stored)
    } catch (error) {
      if (error instanceof AvatarError) {
        sendJson(res, error.status, { error: error.message })
        return
      }
      throw error
    }
  }

  async function handleAvatarGet(res: ServerResponse, url: URL): Promise<void> {
    const rawId = url.pathname.slice(AVATAR_PATH_PREFIX.length)
    try {
      const avatar = await loadAvatar(opts.homeDir, rawId)
      if (avatar === null) {
        sendJson(res, 404, { error: "avatar not found" })
        return
      }
      res.writeHead(200, {
        "content-type": avatar.mimeType,
        "content-length": String(avatar.data.length),
        ...AVATAR_SECURITY_HEADERS,
      })
      res.end(avatar.data)
    } catch (error) {
      if (error instanceof AvatarError) {
        sendJson(res, error.status, { error: error.message })
        return
      }
      throw error
    }
  }
}
