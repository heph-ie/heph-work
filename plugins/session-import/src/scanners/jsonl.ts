import { readdir } from "node:fs/promises"
import path from "node:path"
import * as zlib from "node:zlib"
import { containedUnder } from "../scope.js"
import type { Message } from "../types.js"

export async function* files(
  root: string,
  pattern: RegExp,
  depth: number,
  preferred = new Set<string>(),
): AsyncGenerator<string> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => [])
  entries.sort(
    (a, b) => Number(preferred.has(b.name)) - Number(preferred.has(a.name)),
  )
  for (const entry of entries) {
    const name = path.join(root, entry.name)
    if (entry.isDirectory() && depth > 0) yield* files(name, pattern, depth - 1)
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
) {
  const compressed = name.endsWith(".zst")
  if (compressed && !zlib.createZstdDecompress) return
  const file = await containedUnder(root, name)
  try {
    const budget = typeof mode === "object" ? mode : undefined
    if (budget) {
      const stat = await file.stat()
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
        const parts = String(chunk).split("\n")
        for (const [i, part] of parts.entries()) {
          if (!oversized) partial += part
          bytes += Buffer.byteLength(part)
          if (bytes > 1024 * 1024) {
            if (mode === "validate")
              throw new Error("Cannot verify oversized record")
            oversized = true
          }
          if (i === parts.length - 1) break
          if (!oversized && partial.trim()) {
            try {
              yield record(JSON.parse(partial))
            } catch {
              /* Ignore corrupt lines. */
            }
          }
          bytes = 0
          partial = ""
          oversized = false
        }
        remaining -= Buffer.byteLength(chunk)
        if (remaining <= 0) return
      }
      if (!oversized && partial.trim()) {
        try {
          yield record(JSON.parse(partial))
        } catch {
          /* Incomplete final line. */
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
  count = 0
  firstUser = ""
  constructor(private scan: boolean) {}
  add(role: Message["role"], body: string) {
    if (!body) return
    if (role === "user" && !this.firstUser)
      this.firstUser = body.split("\n", 1)[0].slice(0, 100)
    this.count++
    if (this.scan) return
    this.messages.push({ role, body })
    this.bytes += Buffer.byteLength(body)
    while (
      this.messages.length > 500 ||
      (this.messages.length > 2 && this.bytes > 16 * 1024 * 1024)
    ) {
      const [removed] = this.messages.splice(
        this.messages[0].role === "user" ? 1 : 0,
        1,
      )
      this.bytes -= Buffer.byteLength(removed.body)
    }
  }
}

export function timestamp(value: unknown) {
  const ms = typeof value === "number" ? value : Date.parse(str(value))
  return Number.isFinite(ms) && Math.abs(ms) <= 8.64e15 ? ms : 0
}
