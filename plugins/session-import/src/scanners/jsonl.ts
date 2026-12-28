import { readdir } from "node:fs/promises"
import path from "node:path"
import * as zlib from "node:zlib"
import { containedUnder } from "../scope.js"
import type { Message, ScanProgress, TranscriptCoverage } from "../types.js"

export async function* files(
  root: string,
  pattern: RegExp,
  depth: number,
  preferred = new Set<string>(),
  progress?: ScanProgress,
): AsyncGenerator<string> {
  const entries = await readdir(root, { withFileTypes: true }).catch(
    (error) => {
      if (progress && (progress.available || error.code !== "ENOENT"))
        progress.skippedCount++
      return undefined
    },
  )
  if (!entries) return
  if (progress) progress.available = true
  entries.sort(
    (a, b) => Number(preferred.has(b.name)) - Number(preferred.has(a.name)),
  )
  for (const entry of entries) {
    const name = path.join(root, entry.name)
    if (entry.isDirectory() && depth > 0)
      yield* files(name, pattern, depth - 1, undefined, progress)
    else if (entry.isFile() && pattern.test(name)) yield name
  }
}

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {}
}
export function str(value: unknown) {
  return typeof value === "string" ? value.trim() : ""
}
export function content(value: unknown) {
  return Array.isArray(value)
    ? value
        .map((part) => str(record(part).text))
        .filter(Boolean)
        .join("\n")
    : str(value)
}

export async function* lines(
  root: string,
  name: string,
  mode: "scan" | "import" | "validate" | { remaining: number; mtimeMs: number },
  turns?: Turns,
) {
  const compressed = name.endsWith(".zst")
  if (compressed && !zlib.createZstdDecompress)
    throw new Error("Unsupported compression")
  const file = await containedUnder(root, name)
  try {
    const budget = typeof mode === "object" ? mode : undefined
    if (budget) {
      const stat = await file.stat()
      if (stat.size > budget.remaining) turns?.skip()
      budget.mtimeMs = Math.max(budget.mtimeMs, stat.mtimeMs)
    }
    const input = file.createReadStream({
      autoClose: false,
      end: budget ? budget.remaining - 1 : undefined,
    })
    const stream = compressed ? input.pipe(zlib.createZstdDecompress()) : input
    if (compressed) input.on("error", (err) => stream.destroy(err))
    try {
      let remaining = mode === "scan" ? 16 * 1024 * 1024 : Infinity
      let partial = ""
      let bytes = 0
      let oversized = false
      stream.setEncoding("utf8")
      for await (const chunk of stream) {
        if (budget) budget.remaining -= Buffer.byteLength(chunk)
        const length = Buffer.byteLength(chunk)
        // Limit decompressed bytes before parsing. At EOF exactly on the
        // boundary, an unterminated final record is still complete.
        const text =
          length > remaining
            ? Buffer.from(chunk).subarray(0, remaining).toString()
            : String(chunk)
        const parts = text.split("\n")
        for (const [i, part] of parts.entries()) {
          if (!oversized) partial += part
          bytes += Buffer.byteLength(part)
          if (!oversized && bytes > 1024 * 1024) {
            if (mode === "validate")
              throw new Error("Cannot verify oversized record")
            turns?.skip()
            oversized = true
          }
          if (i === parts.length - 1) break
          if (!oversized && partial.trim()) {
            try {
              yield record(JSON.parse(partial))
            } catch {
              turns?.skip()
            }
          }
          bytes = 0
          partial = ""
          oversized = false
        }
        remaining -= length
        if (remaining < 0) {
          turns?.skip()
          return
        }
      }
      if (!oversized && partial.trim()) {
        try {
          yield record(JSON.parse(partial))
        } catch {
          turns?.skip()
        }
      }
    } finally {
      stream.destroy()
      input.destroy()
    }
  } finally {
    await file.close()
  }
}

export class Turns {
  messages: Message[] = []
  private bytes = 0
  private window: { size: number; role: Message["role"] }[] = []
  private skipped = 0
  skip() {
    this.skipped++
  }
  get coverage(): TranscriptCoverage {
    return {
      status: this.skipped ? "partial" : "ok",
      skippedCount: this.skipped,
    }
  }
  count = 0
  firstUser = ""
  constructor(private scan: boolean) {}
  add(role: Message["role"], body: string) {
    if (!body) return
    if (role === "user" && !this.firstUser)
      this.firstUser = body.split("\n", 1)[0].slice(0, 100)
    this.count++
    const size = Buffer.byteLength(body)
    const limit = 16 * 1024 * 1024
    if (
      size > limit ||
      (this.window[0]?.role === "user" && size + this.window[0].size > limit)
    ) {
      this.skip()
      return
    }
    this.window.push({ size, role })
    if (!this.scan) this.messages.push({ role, body })
    this.bytes += size
    while (this.window.length > 500 || this.bytes > limit) {
      const index =
        this.window.length > 1 && this.window[0].role === "user" ? 1 : 0
      this.bytes -= this.window.splice(index, 1)[0].size
      if (!this.scan) this.messages.splice(index, 1)
      this.skip()
    }
  }
}

export function timestamp(value: unknown) {
  const ms = typeof value === "number" ? value : Date.parse(str(value))
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? ms : 0
}
