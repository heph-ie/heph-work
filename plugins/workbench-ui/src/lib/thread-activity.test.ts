import type {
  DecisionGate,
  DelegatedQuestion,
  DelegatedTask,
  MemberSession,
  MessageDelivery,
  Thread,
  ThreadRuntimeHold,
  Turn,
} from "@heph/protocol"
import { expect, it } from "vitest"
import {
  type ActivityInput,
  homeThreadIds,
  indexActivity,
  selectThreadActivity,
} from "./thread-activity.js"

const threadId = "root"
const turn = (status: Turn["status"]) =>
  ({ status, threadId, triggerSequence: 5, memberSessionId: "s" }) as Turn
const hold = { threadId, backgroundTaskCount: 3 } as ThreadRuntimeHold
const queued = { threadId, status: "queued", kind: "queue" } as MessageDelivery
const gate = {
  threadId,
  id: "g",
  kind: "permission",
  status: "pending",
} as DecisionGate
const empty: ActivityInput = {
  threads: [],
  tasks: [],
  turns: [],
  messages: [],
  gates: [],
  questions: [],
  holds: [],
  deliveries: [],
}
function project(input: Partial<ActivityInput>) {
  return selectThreadActivity(indexActivity({ ...empty, ...input }), threadId)
}
it("selects each tier in priority order while preserving lower priority work", () => {
  const rows = {
    gates: [gate],
    turns: [turn("failed"), turn("running"), turn("completed")],
    holds: [hold],
    deliveries: [queued],
  }
  expect(project(rows)).toMatchObject({
    status: "needs_you",
    busy: true,
    unread: true,
    backgroundCount: 3,
  })
  rows.gates.pop()
  expect(project(rows).status).toBe("unseen_failed")
  rows.turns.shift()
  expect(project(rows).status).toBe("running")
  rows.turns.shift()
  expect(project(rows).status).toBe("held")
  rows.holds.pop()
  expect(project(rows).status).toBe("waiting")
  rows.deliveries.pop()
  expect(project(rows).status).toBe("unread_done")
  rows.turns.pop()
  expect(project(rows).status).toBe("idle")
})
it("deduplicates cycles and pending questions across a grandchild and great-grandchild", () => {
  const threads = ["root", "a", "b", "c"].map(
    (id, i, ids) => ({ id, parentThreadId: ids.at(i - 1) }) as Thread,
  )
  const questions = [
    {
      id: "q",
      status: "pending",
      parentThreadId: "b",
      childThreadId: "c",
    } as DelegatedQuestion,
  ]
  expect(project({ threads, questions })).toMatchObject({
    status: "waiting",
    askParentCount: 1,
    humanGateCount: 0,
  })
  expect(
    project({
      threads,
      questions,
      gates: [
        { ...gate, threadId: "c", kind: "question" },
        { ...gate, threadId: "b", status: "resolved" },
      ],
    }),
  ).toMatchObject({ status: "needs_you", askParentCount: 1, humanGateCount: 1 })
})
it("follows active task chains for Stop and leaves independent forks untouched", () => {
  const tasks = ["a", "b", "c"].map(
    (childThreadId, i, ids) =>
      ({
        parentThreadId: ids[i - 1] ?? threadId,
        childThreadId,
        status: "running",
      }) as DelegatedTask,
  )
  const index = indexActivity({
    ...empty,
    tasks,
    threads: [{ id: "fork", parentThreadId: threadId } as Thread],
    gates: [{ ...gate, threadId: "c" }],
    deliveries: [{ ...queued, threadId: "fork" }],
  })
  expect(selectThreadActivity(index, threadId).queued).toHaveLength(1)
  expect(selectThreadActivity(index, threadId, "stop")).toMatchObject({
    humanGateCount: 1,
    backgroundCount: 3,
    queued: [],
  })
})
it("keeps cancelled turns and deliveries idle, clears read failures, and preserves history", () => {
  const failed = turn("failed")
  expect(
    project({
      turns: [turn("cancelled"), failed],
      threads: [{ id: threadId, lastReadSeq: 5 } as Thread],
      deliveries: [{ ...queued, status: "cancelled" }],
    }),
  ).toMatchObject({ status: "idle", busy: false })
  expect(failed.status).toBe("failed")
})
it("shows a pending lock or parent as waiting instead of a human gate", () => {
  expect(
    project({
      turns: [turn("running")],
      sessions: [{ id: "s", status: "idle" } as MemberSession],
    }).status,
  ).toBe("waiting")
  expect(project({ turns: [turn("waiting_gate")] }).status).toBe("waiting")
  expect(
    project({ deliveries: [{ ...queued, status: "paused" }] }),
  ).toMatchObject({ status: "waiting", busy: true })
})

it("aggregates the Bot's chats and cross-project work without unrelated project gates", () => {
  const threads = [
    { id: "main", workspaceId: "home" },
    { id: "side", workspaceId: "home" },
    { id: "other", workspaceId: "project" },
    { id: "child", workspaceId: "project", parentThreadId: "side" },
  ] as Thread[]
  const activity = indexActivity({
    ...empty,
    threads,
    tasks: [
      {
        parentThreadId: "side",
        childThreadId: "child",
        status: "running",
      } as DelegatedTask,
    ],
    gates: ["child", "other"].map((id) => ({ ...gate, id, threadId: id })),
  })
  const roots = homeThreadIds(activity, "home")
  expect(roots).toEqual(["main", "side"])
  const summary = selectThreadActivity(activity, roots)
  expect(summary.humanGates.map((g) => g.id)).toEqual(["child"])
  expect(summary.activeTasks).toHaveLength(1)
  expect(summary.busy).toBe(true)
})
