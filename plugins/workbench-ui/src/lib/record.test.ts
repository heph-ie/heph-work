import { expect, it } from "vitest"
import { asRecord, firstNonEmpty, isRecord } from "./record.js"

it("reads payload fields only on records and trims nonempty display text", () => {
  const metadata = { checkpointId: "  checkpoint-1 " }
  expect(asRecord(metadata)).toBe(metadata)
  for (const other of [null, [metadata], false, undefined, "string"]) {
    expect(isRecord(other)).toBe(false)
    expect(asRecord(other)).toEqual({})
  }
  expect(firstNonEmpty(" ", null, 1, metadata.checkpointId, "name")).toBe(
    "checkpoint-1",
  )
  expect(firstNonEmpty(" ", [], {})).toBeUndefined()
})
