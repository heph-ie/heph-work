import type { DecisionGate, TurnEvent } from "@heph/protocol"
import { expect, it } from "vitest"
import { summarizeToolTrace } from "./turn-event-format.js"
import {
  classifyToolIcon,
  groupConsecutiveTools,
  projectTurnSegments,
} from "./turn-segments.js"

function event(
  sequence: number,
  kind: TurnEvent["kind"],
  payload: unknown,
): TurnEvent {
  return {
    id: String(sequence),
    turnId: "turn",
    sequence,
    kind,
    payload,
    createdAt: "2026-12-28T00:00:00Z",
  }
}

it("projects sorted activity, prose and errors without reordering the input", () => {
  const events = Object.freeze([
    event(7, "error", { message: "failed" }),
    event(6, "tool_call", { tool: "edit" }),
    event(5, "text_delta", { text: "done\n" }),
    event(4, "text_delta", { text: "  almost " }),
    event(3, "tool_result", { toolCallId: "a", summary: "ok" }),
    event(2, "tool_call", { toolCallId: "a", tool: "read" }),
    event(1, "thinking", { content: { text: "plan" } }),
  ])
  expect(projectTurnSegments(events)).toMatchObject([
    {
      kind: "activity",
      id: "1",
      isTail: false,
      thinkingText: "plan",
      tools: [{ id: "a", status: "completed", resultDetail: "ok" }],
    },
    { kind: "prose", id: "4", text: "  almost done\n" },
    { kind: "activity", id: "6", isTail: false, tools: [{ name: "edit" }] },
    { kind: "error", id: "7", message: "failed" },
  ])
})

it("only marks a trailing visible activity as live", () => {
  const events = [
    event(1, "thinking", { text: "one" }),
    event(2, "text_delta", { text: " \n" }),
    event(3, "thinking", { text: " two" }),
    event(4, "plan_step", {}),
  ]
  expect(projectTurnSegments([])).toEqual([])
  expect(projectTurnSegments(events)).toMatchObject([
    { kind: "activity", thinkingText: "one two", isTail: true },
  ])
  expect(
    projectTurnSegments([
      ...events,
      event(5, "text_delta", { text: "answer" }),
    ]),
  ).toMatchObject([{ kind: "activity", isTail: false }, { kind: "prose" }])
})

it.each([
  ["ReadFile", "file"],
  ["read_file", "file"],
  ["Edit", "edit"],
  ["apply_patch", "edit"],
  ["Bash", "terminal"],
  ["PowerShell", "terminal"],
  ["exec_command", "terminal"],
  ["ShellCommand", "terminal"],
  ["Grep", "search"],
  ["Glob", "search"],
  ["WebSearch", "web"],
  ["web_fetch", "web"],
  ["mcp__docs__search", "mcp"],
  ["other", "tool"],
])("classifies %s as %s", (name, kind) =>
  expect(classifyToolIcon(name)).toBe(kind),
)

it("groups adjacent completed reads or searches and preserves each other call", () => {
  const names = [
    "Read",
    "Read",
    "Read",
    "Read",
    "Read",
    "Grep",
    "Glob",
    "Edit",
    "Edit",
    "Bash",
    "Bash",
  ]
  const tools = summarizeToolTrace(
    names.map((tool, index) =>
      event(index, "tool_call", {
        tool,
        status:
          index === 2 ? "failed" : index === 3 ? "in_progress" : "completed",
      }),
    ),
  )
  const groups = groupConsecutiveTools(tools)
  expect(groups.map((group) => group.kind)).toEqual([
    "file",
    "single",
    "single",
    "single",
    "search",
    "single",
    "single",
    "single",
    "single",
  ])
  expect(groups.flatMap((group) => group.tools)).toEqual(tools)
})

function read(id: number, payload: object = {}) {
  return {
    ...event(id, "tool_call", {
      toolCallId: String(id),
      title: "Read",
      status: "completed",
      ...payload,
    }),
    createdAt: `2026-12-28T00:00:0${id}Z`,
  }
}

function toolIds(
  events: TurnEvent[],
  options?: Parameters<typeof projectTurnSegments>[1],
) {
  return projectTurnSegments(events, options)
    .filter((s) => s.kind === "activity")
    .map((s) => s.tools.map((tool) => tool.id))
}

it.each([
  { title: "Write" },
  { title: "Read", kind: "delete" },
  { status: "failed" },
  { status: "blocked" },
  { status: "cancelled" },
  { kind: "execute", rawOutput: { exitCode: 1 } },
  { _meta: { toolName: "AskUserQuestion" } },
  { title: "ask_human_gate" },
  { title: "mcp__heph-collab__ask_parent" },
  { title: "heph-collab · context_handoff" },
  { title: "fork_thread" },
])("isolates mutations, questions and failed calls %o", (payload) => {
  expect(toolIds([read(1), read(2, payload), read(3)])).toEqual([
    ["1"],
    ["2"],
    ["3"],
  ])
})

it("keeps provider subagents, plugin cards, and compaction out of read groups", () => {
  const provider = {
    origin: "provider",
    id: "turn:2",
    parentThreadId: "thread",
    parentTurnId: "turn",
    toolCallId: "2",
    title: "Review",
    status: "running",
    startedAt: read(2).createdAt,
    updatedAt: read(2).createdAt,
  }
  const events = [
    read(1),
    read(2, { providerSubagent: provider }),
    read(3),
    read(4, { title: "ReadCustom" }),
    read(5),
    event(6, "plan_step", { notice: { kind: "context_handoff" } }),
    read(7),
    event(8, "tool_result", { toolCallId: "2" }),
    read(9),
  ]
  expect(toolIds(events, { pluginToolNames: new Set(["ReadCustom"]) })).toEqual(
    [["1"], ["3"], ["5"], ["7"], ["9"]],
  )
})

it("keeps ordinary tool evidence when provider metadata is malformed", () => {
  const events = [read(1, { providerSubagent: { id: "unrelated" } })]
  expect(toolIds(events)).toEqual([["1"]])
  expect(summarizeToolTrace(events)).toMatchObject([{ id: "1" }])
})

it("masks secrets split across thinking chunks and in the final error", () => {
  const segments = projectTurnSegments([
    event(1, "thinking", { text: "Inspect API_" }),
    event(2, "thinking", { text: "TOKEN=hidden" }),
    event(3, "error", { message: "Failed --token secret" }),
  ])
  expect(
    JSON.stringify(
      segments.map((s) => (s.kind === "activity" ? s.thinkingText : s)),
    ),
  ).not.toMatch(/hidden|secret/)
})

it("keeps real handoff, fork and speaker boundaries even for adjacent reads", () => {
  expect(
    toolIds(
      [
        read(1),
        read(2),
        read(3),
        read(4, { agentProfileId: "codex" }),
        read(5, { agentProfileId: "claude" }),
      ],
      { boundaries: [read(2).createdAt, read(3).createdAt] },
    ),
  ).toEqual([["1"], ["2"], ["3", "4"], ["5"]])
})

it.each(["permission", "question"] as const)(
  "cuts across a %s gate and merges late ACP updates once",
  (kind) => {
    const gate: DecisionGate = {
      id: "gate",
      kind,
      status: "resolved",
      title: "Review",
      workspaceId: "ws",
      threadId: "th",
      turnId: "turn",
      createdAt: read(3).createdAt,
      resolvedAt: read(5).createdAt,
      payload: { request: { raw: { toolCall: { toolCallId: "2" } } } },
    }
    const segments = projectTurnSegments(
      [
        read(1),
        read(2, { status: "pending" }),
        read(3),
        read(4, { toolCallId: "2", status: "completed" }),
        read(5),
      ],
      { gates: [gate] },
    )
    expect(segments).toMatchObject([
      { tools: [{ id: "1" }] },
      { tools: [{ id: "2", status: "completed" }] },
      { tools: [{ id: "3" }] },
      { tools: [{ id: "5" }], isTail: true },
    ])
  },
)

it("groups adjacent completed fetches but leaves running and blocked ones visible", () => {
  const segments = projectTurnSegments([
    read(1, { kind: "fetch", title: "Open docs" }),
    read(2, { title: "web_fetch" }),
    read(3, { title: "web_fetch", status: "in_progress" }),
  ])
  const segment = segments[0]
  if (segment.kind !== "activity") throw new Error("Expected activity")
  expect(groupConsecutiveTools(segment.tools).map((g) => g.kind)).toEqual([
    "web",
    "single",
  ])
})
