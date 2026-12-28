import type { TurnEvent } from "@heph/protocol"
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
