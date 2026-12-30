import type { TurnEventInput } from "@core/acp-runtime"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { TurnStreamBuffer } from "./turn-stream-buffer.js"

function setup() {
  const rows: TurnEventInput[] = []
  const stream = new TurnStreamBuffer((event) => rows.push(event))
  return { stream, rows }
}

function delta(text: string, author = "a", parentId = "p"): TurnEventInput {
  return { kind: "text_delta", payload: { text, author }, parentId }
}

function thought(text: string, messageId = "m"): TurnEventInput {
  return {
    kind: "thinking",
    payload: {
      content: { type: "text", text },
      messageId,
      sessionUpdate: "agent_thought_chunk",
    },
  }
}

describe("TurnStreamBuffer", () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  it("bounds latency from the first chunk across independent turns", () => {
    const { stream, rows } = setup()
    const other = setup()
    stream.push(delta("你"))
    vi.advanceTimersByTime(74)
    stream.push(delta(" 好\n"))
    other.stream.push(thought("later"))
    expect(rows).toEqual([])
    vi.advanceTimersByTime(1)
    expect(rows).toEqual([delta("你 好\n")])
    expect(other.rows).toEqual([])
    other.stream.dispose()
    other.stream.push(thought("after cancellation"))
    expect(other.rows).toEqual([thought("later")])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("retains a failed timer write until the next boundary", () => {
    const rows: TurnEventInput[] = []
    let first = true
    const stream = new TurnStreamBuffer((event) => {
      if (first) {
        first = false
        throw new Error("busy")
      }
      rows.push(event)
    })
    stream.push(delta("a"))
    vi.advanceTimersByTime(75)
    expect(stream.peek()).toEqual(delta("a"))
    stream.push(thought("b"))
    stream.dispose()
    expect(rows).toEqual([delta("a"), thought("b")])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("flushes at 16 KiB of UTF-8 and handles oversized chunks", () => {
    const { stream, rows } = setup()
    const body = "🦊".repeat(4095)
    stream.push(thought(body))
    expect(rows).toEqual([])
    stream.push(thought("🦊"))
    stream.push(delta(`${body}12345`))
    expect(rows).toEqual([thought(`${body}🦊`), delta(`${body}12345`)])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("preserves kind, parent, author, message and payload boundaries", () => {
    const { stream, rows } = setup()
    stream.push(delta("one"))
    stream.push(delta(" two"))
    stream.push(delta("three", "b"))
    stream.push(delta("four", "b", "q"))
    stream.push(thought("A"))
    stream.push(thought(" B"))
    stream.push(thought("C", "n"))
    for (const text of ["D", "E"])
      stream.push({ kind: "thinking", payload: { text, speakerId: "x" } })
    stream.push({ kind: "thinking", payload: { text: "F", speakerId: "y" } })
    stream.flush()
    expect(rows).toEqual([
      delta("one two"),
      delta("three", "b"),
      delta("four", "b", "q"),
      thought("A B"),
      thought("C", "n"),
      { kind: "thinking", payload: { text: "DE", speakerId: "x" } },
      { kind: "thinking", payload: { text: "F", speakerId: "y" } },
    ])
    expect(vi.getTimerCount()).toBe(0)
  })

  it("writes every structural or opaque event immediately and in order", () => {
    const { stream, rows } = setup()
    const events: TurnEventInput[] = [
      { kind: "tool_call", payload: {} },
      { kind: "tool_result", payload: {} },
      { kind: "diff", payload: {} },
      { kind: "plan_step", payload: {} },
      { kind: "error", payload: {} },
      { kind: "thinking", payload: { content: { type: "image", text: "x" } } },
      { kind: "text_delta", payload: { text: "x", notice: true } },
    ]
    for (const event of events) {
      stream.push(delta("before"))
      stream.push(event)
      expect(rows.slice(-2)).toEqual([delta("before"), event])
      expect(vi.getTimerCount()).toBe(0)
    }
  })
})
