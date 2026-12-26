import { randomBytes } from "node:crypto"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"

export const AVATAR_MAX_BYTES = 512 * 1024
export const AVATAR_ID_PATTERN = /^[a-f0-9]{32}$/
export const AVATAR_SECURITY_HEADERS = {
  "content-security-policy": "sandbox; default-src 'none'",
  "x-content-type-options": "nosniff",
  "cache-control": "private, max-age=31536000, immutable",
} as const

export const AVATAR_MIME_TO_EXT = {
  "image/png": ".png",
  "image/jpeg": ".jpg",
  "image/webp": ".webp",
  "image/svg+xml": ".svg",
} as const

export type AvatarMimeType = keyof typeof AVATAR_MIME_TO_EXT

const AVATAR_ENTRIES = Object.entries(AVATAR_MIME_TO_EXT) as Array<
  [AvatarMimeType, (typeof AVATAR_MIME_TO_EXT)[AvatarMimeType]]
>

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff])
const RIFF_MAGIC = Buffer.from("RIFF", "ascii")
const WEBP_MAGIC = Buffer.from("WEBP", "ascii")

const XML_DECL_RE = /^<\?xml\s[^?]*\?>/i
const XML_COMMENT_RE = /^<!--[\s\S]*?-->/
const SVG_DOCTYPE_RE = /^<!doctype\s+svg(?:\s+[^[>]+)?\s*>/i
const SVG_SELF_CLOSING_RE = /^<svg(?:\s[^<>]*)?\/>$/
const SVG_OPEN_RE = /^<svg(?:\s|>)/
const SVG_CLOSE_RE = /<\/svg\s*>$/

export class AvatarError extends Error {
  constructor(
    public readonly status: 400 | 413,
    message: string,
  ) {
    super(message)
    this.name = "AvatarError"
  }
}

export interface StoredAvatar {
  avatarId: string
  mimeType: AvatarMimeType
  size: number
}

export interface LoadedAvatar {
  mimeType: AvatarMimeType
  data: Buffer
}

export function normalizeMimeType(header: string | undefined): string | null {
  if (!header) {
    return null
  }
  const semi = header.indexOf(";")
  const value = (semi >= 0 ? header.slice(0, semi) : header)
    .trim()
    .toLowerCase()
  return value.length > 0 ? value : null
}

function isAvatarMimeType(value: string | null): value is AvatarMimeType {
  return value !== null && Object.hasOwn(AVATAR_MIME_TO_EXT, value)
}

function stripLeadingComments(input: string): string {
  let rest = input.trimStart()
  while (rest.startsWith("<!--")) {
    const match = XML_COMMENT_RE.exec(rest)
    if (!match) {
      break
    }
    rest = rest.slice(match[0].length).trimStart()
  }
  return rest
}

function stripTrailingComments(input: string): string {
  let rest = input.trimEnd()
  while (rest.endsWith("-->")) {
    const start = rest.lastIndexOf("<!--")
    if (start < 0) {
      break
    }
    rest = rest.slice(0, start).trimEnd()
  }
  return rest
}

function isValidSvgXml(data: Buffer): boolean {
  if (data.length === 0 || data.includes(0)) {
    return false
  }
  let text: string
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data)
  } catch {
    return false
  }
  if (/<!entity/i.test(text)) {
    return false
  }
  let rest = text.replace(/^\uFEFF/, "").trimStart()
  const decl = XML_DECL_RE.exec(rest)
  if (decl) {
    rest = rest.slice(decl[0].length)
  }
  rest = stripLeadingComments(rest)
  const doctype = SVG_DOCTYPE_RE.exec(rest)
  if (doctype) {
    rest = stripLeadingComments(rest.slice(doctype[0].length))
  }
  const body = stripTrailingComments(rest)
  if (body.length === 0) {
    return false
  }
  if (SVG_SELF_CLOSING_RE.test(body)) {
    return true
  }
  return SVG_OPEN_RE.test(body) && SVG_CLOSE_RE.test(body)
}

export function isValidAvatarPayload(
  mimeType: AvatarMimeType,
  data: Buffer,
): boolean {
  switch (mimeType) {
    case "image/png":
      return (
        data.length >= PNG_MAGIC.length &&
        data.subarray(0, PNG_MAGIC.length).equals(PNG_MAGIC)
      )
    case "image/jpeg":
      return (
        data.length >= JPEG_MAGIC.length &&
        data.subarray(0, JPEG_MAGIC.length).equals(JPEG_MAGIC)
      )
    case "image/webp":
      return (
        data.length >= 12 &&
        data.subarray(0, 4).equals(RIFF_MAGIC) &&
        data.subarray(8, 12).equals(WEBP_MAGIC)
      )
    case "image/svg+xml":
      return isValidSvgXml(data)
  }
}

export async function saveAvatar(
  homeDir: string,
  mimeType: string | null,
  data: Buffer,
): Promise<StoredAvatar> {
  if (data.length > AVATAR_MAX_BYTES) {
    throw new AvatarError(413, `avatar exceeds ${AVATAR_MAX_BYTES} bytes`)
  }
  if (!isAvatarMimeType(mimeType)) {
    throw new AvatarError(400, "unsupported avatar MIME type")
  }
  if (data.length === 0 || !isValidAvatarPayload(mimeType, data)) {
    throw new AvatarError(400, "avatar content does not match declared MIME")
  }
  const avatarId = randomBytes(16).toString("hex")
  const ext = AVATAR_MIME_TO_EXT[mimeType]
  const dir = path.resolve(homeDir, "avatars")
  const target = path.resolve(dir, `${avatarId}${ext}`)
  if (!target.startsWith(`${dir}${path.sep}`)) {
    throw new AvatarError(400, "invalid avatar path")
  }
  await mkdir(dir, { recursive: true })
  await writeFile(target, data)
  return { avatarId, mimeType, size: data.length }
}

export async function loadAvatar(
  homeDir: string,
  rawId: string,
): Promise<LoadedAvatar | null> {
  if (!AVATAR_ID_PATTERN.test(rawId)) {
    throw new AvatarError(400, "invalid avatar id")
  }
  const dir = path.resolve(homeDir, "avatars")
  for (const [mimeType, ext] of AVATAR_ENTRIES) {
    const target = path.resolve(dir, `${rawId}${ext}`)
    if (!target.startsWith(`${dir}${path.sep}`)) {
      continue
    }
    try {
      const data = await readFile(target)
      return { mimeType, data }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        continue
      }
      throw error
    }
  }
  return null
}
