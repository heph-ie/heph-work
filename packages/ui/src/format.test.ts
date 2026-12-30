import { expect, it } from "vitest"
import { formatByteSize, formatCompactCount } from "./format.js"

it("uses compact counts with optional fixed decimals for metrics", () => {
  expect(formatCompactCount(999)).toBe("999")
  expect(formatCompactCount(1_000)).toBe("1k")
  expect(formatCompactCount(62_400)).toBe("62.4k")
  expect(formatCompactCount(1_000_000)).toBe("1M")
  expect(formatCompactCount(1_234_000)).toBe("1.23M")
  expect(formatCompactCount(2_000, "fixed")).toBe("2.0k")
  expect(formatCompactCount(1_234_000, "fixed")).toBe("1.2M")
})

it("formats file sizes in bytes and binary kilobytes", () => {
  expect(formatByteSize(1023)).toBe("1023 B")
  expect(formatByteSize(1024)).toBe("1.0 KB")
  expect(formatByteSize(1536)).toBe("1.5 KB")
})
