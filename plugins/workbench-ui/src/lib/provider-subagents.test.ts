import type { ProviderSubagent, TurnEvent } from "@heph/protocol"
import { expect, it } from "vitest"
import { providerSubagents } from "./provider-subagents.js"

const started: ProviderSubagent = {
  id: "turn:task",
  origin: "provider",
  parentThreadId: "thread",
  parentTurnId: "turn",
  toolCallId: "task",
  title: "Explore",
  description: "Trace the watcher",
  status: "running",
  startedAt: "2026-12-29T12:00:00Z",
  updatedAt: "2026-12-29T12:00:00Z",
}
function event(sequence: number, providerSubagent: unknown): TurnEvent {
  return {
    id: String(sequence),
    sequence,
    turnId: "turn",
    kind: sequence === 1 ? "tool_call" : "tool_result",
    payload: { toolCallId: "task", providerSubagent },
    createdAt: started.startedAt,
  }
}

it("projects the last provider update exactly once across replay and out-of-order events", () => {
  const finished = {
    ...started,
    status: "completed",
    summary: "No changes needed",
    updatedAt: "2026-12-29T12:00:10Z",
  }
  const events = [event(2, finished), event(1, started), event(2, finished)]
  expect(providerSubagents(events, "thread")).toEqual([finished])
  expect(providerSubagents(events, "other-thread")).toEqual([])
  expect(
    providerSubagents(
      [
        event(1, started),
        event(2, { ...finished, updatedAt: started.updatedAt }),
      ],
      "thread",
    )[0].status,
  ).toBe("completed")
})

it("ignores ordinary tools and malformed or unrelated native task claims", () => {
  expect(
    providerSubagents(
      [
        event(1, null),
        event(2, { id: "bogus", status: "running" }),
        event(3, { ...started, origin: "heph" }),
        { ...event(4, started), kind: "text_delta" },
        { ...event(5, started), payload: { title: "Agent" } },
        event(6, { ...started, parentThreadId: "other-thread" }),
      ],
      "thread",
    ),
  ).toEqual([])
})

it("keeps reused native IDs separate across threads and turns on one snapshot", () => {
  const other = { ...started, parentThreadId: "other-thread" }
  const later = { ...started, parentTurnId: "later" }
  const events = [event(1, started), event(2, other), event(3, later)]
  expect(providerSubagents(events, "thread")).toEqual([started, later])
  expect(providerSubagents(events, "other-thread")).toEqual([other])
})
