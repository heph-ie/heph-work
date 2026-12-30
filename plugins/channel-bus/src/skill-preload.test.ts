import { expect, it, vi } from "vitest"
import { admitSkills } from "./skill-preload.js"

it("accounts for UTF-8 bytes and fences without reading omitted skills", async () => {
  const read = vi.fn(async (name: string) => ({
    content: name === "one" ? "文" : "界".repeat(100),
  }))
  const { admissions, text } = await admitSkills(
    ["one", "two", "three"],
    read,
    () => true,
    160,
  )
  expect(admissions).toEqual([
    { kind: "loaded", name: "one", bytes: 3 },
    { kind: "truncated", name: "two" },
    { kind: "omitted", name: "three", reason: "budget" },
  ])
  expect(read).toHaveBeenCalledTimes(2)
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(160)
  expect(text).toContain("界")
  expect(text).not.toContain("�")
  expect(text).toMatch(/<\/preloaded_skill>\n<\/preloaded_skills>$/)
})

it("reports upstream truncation, unavailable reads and cancellation during a read", async () => {
  let running = true
  const { admissions, text } = await admitSkills(
    ["short", "missing", "cancelled"],
    async (name) => {
      if (name === "missing") throw new Error("private")
      if (name === "cancelled") running = false
      return { content: name, truncated: true }
    },
    () => running,
  )
  expect(admissions).toEqual([
    { kind: "truncated", name: "short" },
    { kind: "unavailable", name: "missing" },
    { kind: "omitted", name: "cancelled", reason: "interrupted" },
  ])
  expect(text).not.toMatch(/private|cancelled/)
})
