import { randomUUID } from "node:crypto"
import { HARD_MAX_GIT_FILE_BYTES, readGitBlob } from "@heph/node-kit/git"
import type { HephHostContext, HttpRouteResponse } from "@heph/plugin-sdk/host"
import { imageSize } from "image-size"

const lifetime = 2 * 60_000
const maxHandles = 4096
const maxPixels = 32 * 1024 * 1024

interface ImageSide {
  oid: string
  mimeType: string
  sizeBytes: number
  width: number
  height: number
}

export interface ImageDiff {
  path: string
  handle: string
  expiresAt: number
  before?: ImageSide
  after?: ImageSide
}

function signature(bytes: Buffer) {
  if (bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a") return "png"
  if (bytes.subarray(0, 3).toString("hex") === "ffd8ff") return "jpg"
  if (/^GIF8[79]a$/.test(bytes.toString("latin1", 0, 6))) return "gif"
  if (
    bytes.toString("latin1", 0, 4) === "RIFF" &&
    bytes.toString("latin1", 8, 12) === "WEBP"
  )
    return "webp"
}

async function inspect(top: string, oid?: string) {
  if (!oid || /^0+$/.test(oid)) return
  try {
    const body = await readGitBlob(top, oid)
    if (body.length >= HARD_MAX_GIT_FILE_BYTES) return
    const format = signature(body)
    if (!format) return
    const { type, width, height } = imageSize(body)
    if (
      type !== format ||
      width < 1 ||
      height < 1 ||
      width * height > maxPixels
    )
      return
    const mimeType = format === "jpg" ? "image/jpeg" : `image/${format}`
    return {
      body,
      metadata: { oid, mimeType, width, height, sizeBytes: body.length },
    }
  } catch {
    // Malformed or unavailable blobs must not prevent reviewing the text diff.
    return
  }
}

// Even working files are pinned to scratch-index blobs. The endpoint never
// resolves an HTTP-supplied path or revision and retains no binary payloads.
export class ImageDiffStore {
  private readonly snapshots = new Map<
    string,
    { top: string; before?: string; after?: string; expiresAt: number }
  >()

  async capture(
    top: string,
    path: string,
    beforeOid?: string,
    afterOid?: string,
  ): Promise<ImageDiff | undefined> {
    if (/\.svgz?$/i.test(path)) return
    const before = (await inspect(top, beforeOid))?.metadata
    const after = (await inspect(top, afterOid))?.metadata
    if (!before && !after) return
    const now = Date.now()
    for (const [key, { expiresAt }] of this.snapshots) {
      if (expiresAt > now && this.snapshots.size < maxHandles) break
      this.snapshots.delete(key)
    }
    const image = {
      path,
      handle: randomUUID(),
      expiresAt: now + lifetime,
      before,
      after,
    }
    this.snapshots.set(image.handle, {
      top,
      before: before?.oid,
      after: after?.oid,
      expiresAt: image.expiresAt,
    })
    return image
  }

  async serve(url: string): Promise<HttpRouteResponse> {
    const params = new URL(url, "http://localhost").searchParams
    const side = params.get("side")
    if (side !== "before" && side !== "after") return { status: 400 }
    const handle = params.get("handle") ?? ""
    const snapshot = this.snapshots.get(handle)
    if (!snapshot || snapshot.expiresAt <= Date.now()) {
      this.snapshots.delete(handle)
      return { status: 404 }
    }
    const blob = await inspect(snapshot.top, snapshot[side])
    if (!blob) return { status: 404 }
    return {
      status: 200,
      body: blob.body,
      headers: {
        "content-type": blob.metadata.mimeType,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    }
  }
}

export function registerImageDiff(ctx: Pick<HephHostContext, "http">) {
  const images = new ImageDiffStore()
  ctx.http.register({
    method: "GET",
    path: "/api/git-image",
    handler: (req) => images.serve(req.url ?? "/"),
  })
  return images
}
