import { describe, expect, it } from "vitest"
import { type StreamBlock, streamSpacing } from "./stream-spacing.js"

const human: StreamBlock = { kind: "prose", speaker: "human" }
const lead: StreamBlock = { kind: "prose", speaker: "agent:lead" }
const work: StreamBlock = { kind: "work" }
const intervention: StreamBlock = { kind: "intervention" }

describe("stream rhythm", () => {
  it("gives a new speaker or an intervention a full exchange gap", () => {
    expect(streamSpacing(null, human)).toBe(0)
    for (const previous of [
      human,
      intervention,
      { ...lead, speaker: "writer" },
    ])
      expect(streamSpacing(previous, lead)).toBe(22)
    expect(streamSpacing(lead, human)).toBe(22)
    expect(streamSpacing(lead, intervention)).toBe(22)
  })

  it("keeps same-author follow-ups close without merging unrelated speakers", () => {
    expect(streamSpacing(lead, { ...lead })).toBe(6)
    expect(streamSpacing(human, human)).toBe(6)
    expect(streamSpacing(intervention, intervention)).toBe(22)
  })

  it("separates prose and work more than adjacent work rows", () => {
    expect(streamSpacing(lead, work)).toBe(8)
    expect(streamSpacing(work, lead)).toBe(8)
    expect(streamSpacing(work, work)).toBe(2)
    expect(streamSpacing(work, intervention)).toBe(22)
  })
})
