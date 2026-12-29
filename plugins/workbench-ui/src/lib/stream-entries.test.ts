import type { Message, Turn } from "@heph/protocol"
import { expect, it } from "vitest"
import { createWorkbenchStores } from "../stores.js"
import { projectTimeline } from "./stream-entries.js"

const human: Message = {
  id: "human",
  threadId: "thread",
  sequence: 1,
  authorType: "human",
  authorLabel: "User",
  body: "Test this",
  hopCount: 0,
  createdAt: "2026-12-29T12:00:00Z",
}
const reply: Message = {
  ...human,
  id: "result",
  sequence: 2,
  authorType: "agent",
  authorLabel: "Bo",
  agentProfileId: "b",
  body: "All tests passed",
}
const turn: Turn = {
  id: "turn",
  threadId: "thread",
  triggerMessageId: "human",
  triggerSequence: 1,
  agentProfileId: "b",
  memberSessionId: "s",
  status: "running",
  handedOff: false,
  createdAt: human.createdAt,
}

it("uses one stable semantic ID when the live turn receives a canonical reply", () => {
  const live = projectTimeline([human], [turn], [])
  expect(live.entries.map((e) => [e.id, e.reply, e.settled])).toEqual([
    ["human", false, true],
    ["turn", true, false],
  ])
  const final = projectTimeline(
    [reply, human],
    [{ ...turn, status: "completed" }],
    [],
  )
  expect(final.entries.map((e) => [e.id, e.reply, e.settled])).toEqual([
    ["human", false, true],
    ["turn", true, true],
  ])
  expect(final.entries[1]).toMatchObject({
    message: reply,
    turn: { id: "turn" },
    trigger: human,
  })
})

it("retains failed, cancelled and trailing turns without double-claiming a later reply", () => {
  const timeline = projectTimeline(
    [human, reply],
    [
      { ...turn, id: "failed", status: "failed" },
      { ...turn, id: "cancelled", status: "cancelled" },
      { ...turn, status: "completed" },
      {
        ...turn,
        id: "extra",
        triggerMessageId: "missing",
        triggerSequence: 3,
        status: "waiting_gate",
      },
    ],
    [],
  )
  expect(timeline.entries.map((e) => e.id)).toEqual([
    "human",
    "failed",
    "cancelled",
    "turn",
    "extra",
  ])
  expect(timeline.latestCompletedTurnId).toBe("turn")
  expect(timeline.entries.at(-1)?.settled).toBe(false)
})

it("keeps a command result and a handoff between speakers without treating the command as a reply", () => {
  const next = {
    ...reply,
    id: "next",
    sequence: 3,
    hopCount: 1,
    authorLabel: "Ada",
    agentProfileId: "a",
  }
  const command = {
    ...human,
    authorType: "system" as const,
    id: "local",
    sequence: 2,
    card: { kind: "command" as const, name: "version", payload: "ok" },
  }
  const timeline = projectTimeline([human, reply, next], [], [command])
  expect(timeline.entries.map((e) => e.id)).toEqual([
    "human",
    "result",
    "local",
    "next",
  ])
  expect(timeline.entries[2]).toMatchObject({ kind: "command", reply: false })
  expect(timeline.entries[3]).toMatchObject({
    kind: "assistant",
    source: reply,
  })
})

it("keeps unchanged turn event groups stable when token deltas arrive in another turn", () => {
  const stores = createWorkbenchStores()
  const event = {
    id: "event",
    turnId: "settled",
    sequence: 0,
    kind: "text_delta" as const,
    payload: { text: "Hello" },
    createdAt: human.createdAt,
  }
  stores.turnEvent.set(() => [event])
  const first = stores.turnEventsByTurnId.getSnapshot().get("settled")
  stores.turnEvent.set((prev) => [
    ...prev,
    { ...event, turnId: "live", id: "token" },
  ])
  expect(stores.turnEventsByTurnId.getSnapshot().get("settled")).toBe(first)
  stores.turnEvent.set((prev) =>
    prev.map((e) =>
      e.id === "event" ? { ...event, payload: { text: "Updated" } } : e,
    ),
  )
  const updated = stores.turnEventsByTurnId.getSnapshot().get("settled")
  expect(updated).not.toBe(first)
  expect(updated?.[0].payload).toEqual({ text: "Updated" })
  stores.resetEphemeral()
  expect(stores.turnEventsByTurnId.getSnapshot().size).toBe(0)
})
