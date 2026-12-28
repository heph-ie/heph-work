import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { expect, it } from "vitest"
import { lines, Turns } from "./jsonl.js"

it("caps aggregate UTF-8 bytes even for one or two messages", () => {
  const turns = new Turns(false)
  const limit = 16 * 1024 * 1024
  turns.add("user", "question")
  turns.add("assistant", "é".repeat(limit / 2))
  expect(turns.messages.map((m) => m.role)).toEqual(["user"])
  turns.add("assistant", "x".repeat(limit + 1))
  expect(turns.messages.map((m) => m.role)).toEqual(["user"])
  turns.add("assistant", "answer")
  expect(turns.messages.map((m) => m.body)).toEqual(["question", "answer"])
})

it("accepts an unterminated JSONL record exactly at the scan byte limit", async () => {
  const dir = await mkdtemp(join(tmpdir(), "scan-limit-"))
  try {
    const path = join(dir, "rollout.jsonl")
    await writeFile(
      path,
      "\n".padStart(65536).repeat(255) + "{}".padStart(65536),
    )
    const turns = new Turns(true)
    const rows = []
    for await (const row of lines(dir, path, "scan", turns)) rows.push(row)
    expect(rows).toEqual([{}])
    expect(turns.coverage).toEqual({ status: "ok", skippedCount: 0 })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
