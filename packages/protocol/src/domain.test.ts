import { expect, it } from "vitest"
import {
  isTurnExecuting,
  isTurnTerminal,
  isTurnUnsettled,
  normalizeWorkTodoAssignee,
  type Turn,
} from "./index.js"

it.each<[Turn["status"], boolean, boolean, boolean]>([
  ["queued", false, true, false],
  ["running", true, true, false],
  ["waiting_gate", true, true, false],
  ["completed", false, false, true],
  ["failed", false, false, true],
  ["cancelled", false, false, true],
])("classifies %s turns", (status, executing, unsettled, terminal) => {
  expect(isTurnExecuting(status)).toBe(executing)
  expect(isTurnUnsettled(status)).toBe(unsettled)
  expect(isTurnTerminal(status)).toBe(terminal)
})

it("infers assignment on creation and respects explicit choices", () => {
  expect(normalizeWorkTodoAssignee({})).toStrictEqual({
    assigneeKind: "unassigned",
    agentProfileId: undefined,
  })
  expect(normalizeWorkTodoAssignee({ agentProfileId: "a" })).toEqual({
    assigneeKind: "agent",
    agentProfileId: "a",
  })
  expect(
    normalizeWorkTodoAssignee({ assigneeKind: "human", agentProfileId: "a" }),
  ).toStrictEqual({
    assigneeKind: "human",
    agentProfileId: undefined,
  })
})

it("keeps patches sparse and clears stale agent IDs on reassignment", () => {
  expect(normalizeWorkTodoAssignee({}, "patch")).toStrictEqual({})
  expect(
    normalizeWorkTodoAssignee({ assigneeKind: "agent" }, "patch"),
  ).toStrictEqual({ assigneeKind: "agent" })
  expect(normalizeWorkTodoAssignee({ agentProfileId: null }, "patch")).toEqual({
    assigneeKind: "unassigned",
    agentProfileId: null,
  })
  expect(
    normalizeWorkTodoAssignee(
      { assigneeKind: "human", agentProfileId: "a" },
      "patch",
    ),
  ).toEqual({ assigneeKind: "human", agentProfileId: null })
})
