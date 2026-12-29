import { expect, it } from "vitest"
import {
  boundSerializedJson,
  boundUtf8Envelope,
  utf8Prefix,
  utf8Suffix,
} from "./utf8.js"

it("keeps the longest complete prefix and suffix at every byte boundary", () => {
  const text = "A你好🙂🚀!"
  const points = Array.from(text)
  for (let budget = 0; budget <= Buffer.byteLength(text); budget++) {
    for (const [cut, reversed] of [
      [utf8Prefix, false],
      [utf8Suffix, true],
    ] as const) {
      const ordered = reversed ? [...points].reverse() : points
      let expected = ""
      for (const point of ordered) {
        if (Buffer.byteLength(expected + point) > budget) break
        expected = reversed ? point + expected : expected + point
      }
      expect(cut(text, budget)).toBe(expected)
    }
  }
})

it("bounds escaped previews and keeps JSON valid down to a single byte", () => {
  const text = JSON.stringify({ text: '中🙂"\n'.repeat(40) })
  expect(boundSerializedJson(text, 0)).toBe("")
  for (let budget = 1; budget < 120; budget++) {
    const result = boundSerializedJson(text, budget)
    expect(Buffer.byteLength(result)).toBeLessThanOrEqual(budget)
    const parsed = JSON.parse(result)
    if (budget < 4) expect(parsed).toBe(0)
    else if (budget < 20) expect(parsed).toBeNull()
    else if (budget > 70) {
      expect(parsed.truncated).toBe(true)
      expect(parsed.originalBytes).toBe(Buffer.byteLength(text))
      expect(text.startsWith(parsed.preview)).toBe(true)
      expect(parsed.preview.isWellFormed()).toBe(true)
    }
  }
  expect(boundSerializedJson(text, Buffer.byteLength(text))).toBe(text)
  expect(boundUtf8Envelope("中", 20, (part) => ({ part }))).toBe(
    '{"part":"中"}',
  )
})

it("fits the final fragment when dropping continuation metadata", () => {
  const text = "中🙂"
  const result = boundUtf8Envelope(text, 24, (preview) => ({
    preview,
    continuation: preview === text ? undefined : { offset: preview.length },
  }))
  expect(JSON.parse(result)).toEqual({ preview: text })
})
